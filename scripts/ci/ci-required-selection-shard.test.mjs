// Split from ci-required-selection.test.mjs (task 09841669): --shard, shard-plan and shard-seconds tests of ci-required-selection.mjs. Shared fixtures: ci-required-selection-fixtures.mjs.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SELECT_ALL, SUITES, SUITE_COMMANDS, expandArgv, readReport, executeSuite, selectSuites, runSelected } from './ci-required-selection.mjs';
import * as selection from './ci-required-selection.mjs';
import reporterStream from './ci-test-failures-reporter.mjs';
import { ROOT, asQuarantine, candidateSelector, childEnv, fixtureBase, fixtureWrite, log, packedCommand, withListedFiles } from './ci-required-selection-fixtures.mjs';

// --shard i/n (PLAN-hosted-windows-speed-20261123 block 3, V2). Every suite this file has runs through the real runSelected
// and executeSuite with a recording spawn: the shards of each n together run the unsharded plan's units, each exactly once
// (a test file operand of a listing command, or a whole command), in its order; 1/1 runs today's plan command for command.
const shardRecord = (calls) => (command, args, options) => {
  // The reporter's destination is a fresh temporary directory per command: not part of the plan.
  calls.push({ cwd: path.relative(ROOT, options.cwd).replaceAll('\\', '/'),
    argv: [command, ...args].filter((arg) => !arg.startsWith('--test-reporter')) });
  return { status: 0 };
};

const isBuild = ({ argv }) => argv.join(' ') === 'npm run build';

function shardUnits(calls) {
  const units = [];
  for (const { cwd, argv } of calls.filter((call) => !isBuild(call))) {
    const testAt = argv.indexOf('--test');
    const unittestAt = argv.findIndex((arg, i) => arg === 'unittest' && argv[i - 1] === '-m');
    const anchor = testAt >= 0 ? testAt : unittestAt >= 0 && argv[unittestAt + 1] !== 'discover' ? unittestAt : -1;
    const operands = anchor < 0 ? [] : argv.filter((arg, i) => i > anchor && !arg.startsWith('-'));
    if (operands.length === 0) {
      units.push(JSON.stringify([cwd, argv]));
      continue;
    }
    const switches = argv.filter((arg, i) => i <= anchor || arg.startsWith('-'));
    for (const file of operands) units.push(JSON.stringify([cwd, switches, file]));
  }
  return units;
}

async function shardRun(suites, shard, env, options = {}) {
  const calls = [];
  const run = (id, options) => executeSuite(id, { ...options, spawn: shardRecord(calls), platform: 'linux', known: {},
    readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }) });
  assert.equal(await runSelected(suites, { root: ROOT, env, log, run, ...(shard ? { shard } : {}), ...options }), 0);
  return calls;
}

test('--shard: heavy files in different commands stay below the modeled shard limit', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-binpack-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const id = 'retrigger-counter';
  const original = SUITE_COMMANDS[id];
  t.after(() => { SUITE_COMMANDS[id] = original; });
  // Files the checkout has (a listed file it lacks fails the suite, f44b11aa); the spawn only records.
  const [first, second, light] = ['scripts/ci/ci-required-selection-lanes.test.mjs', 'scripts/ci/ci-required-selection-timeout.test.mjs',
    'scripts/ci/retrigger-counter.test.mjs'];
  SUITE_COMMANDS[id] = [
    { cwd: '.', argv: ['node', '--test', first, light] },
    { cwd: '.', argv: ['node', '--test', second] },
  ];
  const weights = { [first]: 100, [second]: 100, [light]: 1 };
  const shardSecondsFile = path.join(temp, 'table.json');
  writeFileSync(shardSecondsFile, JSON.stringify(weights));
  const loads = [];
  for (const index of [1, 2]) {
    const calls = [];
    const run = (suite, options) => executeSuite(suite, { ...options, platform: 'linux', known: {},
      shardSecondsFile, spawn: shardRecord(calls) });
    assert.equal(await runSelected([id], { root: ROOT, env: { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp }, log, run,
      check: 'ci-suites', platform: 'linux', shardSecondsFile, shard: { index, total: 2 } }), 0);
    loads.push(calls.flatMap(({ argv }) => argv).reduce((sum, arg) => sum + (weights[arg] ?? 0), 0));
  }
  assert.deepEqual(loads.sort((a, b) => a - b), [100, 101]);
});

test('--shard: both clued-cloud shards build before their tests', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-cloud-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp };
  for (const index of [1, 2]) {
    const calls = await shardRun(['clued-cloud'], { index, total: 2 }, env, { check: 'clued-cloud-tests', platform: 'linux' });
    const build = calls.findIndex(isBuild);
    const tests = calls.findIndex(({ argv }) => argv.includes('scripts/run-tests.mjs'));
    assert.ok(build >= 0 && build < tests, `shard ${index}: build at ${build}, unit tests at ${tests}`);
    assert.equal(calls.filter(isBuild).length, 1, `shard ${index} builds once`);
  }
});

// Task 73ec65dd: 构建命令在检出目录里留下未忽略的文件时，这一条要自己红，别把脏树交给 pre-deploy 门（生产上一次
// apps/clued-cloud/.vinext/ 就这么过了构建、卡在门里）。构建前后各看一次工作树，只把新冒出来的路径判红。
test('构建新留下未忽略路径即判构建失败并列出路径，构建前已有的改动不算', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-build-residue-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const id = 'retrigger-counter';
  const original = SUITE_COMMANDS[id];
  t.after(() => { SUITE_COMMANDS[id] = original; });
  SUITE_COMMANDS[id] = [{ cwd: 'apps/clued-cloud', argv: ['npm', 'run', 'build'] }];
  const runBuild = (snapshots) => {
    const lines = [];
    const queue = [...snapshots];
    const status = executeSuite(id, { root: ROOT, env: { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp },
      platform: 'linux', known: {}, log: (line) => lines.push(line),
      worktree: () => queue.shift() ?? [], spawn: () => ({ status: 0 }) });
    return { status, lines };
  };
  const before = ['M src/already-dirty.ts'];
  const dirty = runBuild([before, [...before, '?? .vinext/']]);
  assert.equal(dirty.status, 1, dirty.lines.join('\n'));
  const said = dirty.lines.filter((line) => line.includes('构建在检出目录里留下未忽略的文件'));
  assert.equal(said.length, 1, dirty.lines.join('\n'));
  assert.ok(said[0].includes('.vinext/'), said[0]);
  assert.ok(!said[0].includes('src/already-dirty.ts'), `构建前已有的改动不算：${said[0]}`);
  assert.match(said[0], /把它加进 \.gitignore 或改输出目录/);
  const clean = runBuild([before, [...before]]);
  assert.equal(clean.status, 0, clean.lines.join('\n'));
});

// 审查（任务 73ec65dd 返修）：git status 读失败时不能折叠成“空”，否则构建后读不到就静默放过、构建前读不到就把
// 构建前已有的改动当成新残留误红。两种情况都只记一行“读不到工作树，这一次不判构建残留”，不判红、也不报残留。
test('构建前或构建后读不到工作树时，这一次不判构建残留', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-build-residue-unreadable-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const id = 'retrigger-counter';
  const original = SUITE_COMMANDS[id];
  t.after(() => { SUITE_COMMANDS[id] = original; });
  SUITE_COMMANDS[id] = [{ cwd: 'apps/clued-cloud', argv: ['npm', 'run', 'build'] }];
  const runBuild = (snapshots) => {
    const lines = [];
    const queue = [...snapshots];
    const status = executeSuite(id, { root: ROOT, env: { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp },
      platform: 'linux', known: {}, log: (line) => lines.push(line),
      worktree: () => (queue.length > 0 ? queue.shift() : null), spawn: () => ({ status: 0 }) });
    return { status, lines };
  };
  const said = (lines) => lines.filter((line) => line.includes('读不到工作树，这一次不判构建残留'));
  const residue = (lines) => lines.filter((line) => line.includes('构建在检出目录里留下未忽略的文件'));
  const before = ['M src/already-dirty.ts'];
  // 构建前读不到：构建前已有的改动不许被当成新残留。
  const beforeUnreadable = runBuild([null, [...before, '?? .vinext/']]);
  assert.equal(beforeUnreadable.status, 0, beforeUnreadable.lines.join('\n'));
  assert.equal(said(beforeUnreadable.lines).length, 1, beforeUnreadable.lines.join('\n'));
  assert.equal(residue(beforeUnreadable.lines).length, 0, beforeUnreadable.lines.join('\n'));
  // 构建后读不到：也不许静默地按“没残留”算，同样记一行、不判红。
  const afterUnreadable = runBuild([before, null]);
  assert.equal(afterUnreadable.status, 0, afterUnreadable.lines.join('\n'));
  assert.equal(said(afterUnreadable.lines).length, 1, afterUnreadable.lines.join('\n'));
  assert.equal(residue(afterUnreadable.lines).length, 0, afterUnreadable.lines.join('\n'));
});

// 审查（任务 73ec65dd 返修）：残留判定不能抢在构建自己的失败前面。构建非零退出时保留它原本的失败输出与退出码，
// 半成品路径不另报残留那一句（构建都已经失败了，归因必须是构建）。
test('构建非零退出时日志带原退出码，不报残留', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-build-residue-failed-build-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const id = 'retrigger-counter';
  const original = SUITE_COMMANDS[id];
  t.after(() => { SUITE_COMMANDS[id] = original; });
  SUITE_COMMANDS[id] = [{ cwd: 'apps/clued-cloud', argv: ['npm', 'run', 'build'] }];
  const lines = [];
  const queue = [['M src/already-dirty.ts'], ['M src/already-dirty.ts', '?? .vinext/']];
  const status = executeSuite(id, { root: ROOT, env: { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp },
    platform: 'linux', known: {}, log: (line) => lines.push(line),
    worktree: () => (queue.length > 0 ? queue.shift() : null), spawn: () => ({ status: 2 }) });
  assert.equal(status, 2, `原退出码要保留：${lines.join('\n')}`);
  assert.ok(lines.some((line) => line.includes('exited 2')), lines.join('\n'));
  assert.equal(lines.filter((line) => line.includes('构建在检出目录里留下未忽略的文件')).length, 0,
    lines.join('\n'));
});

async function assertShardsRunPlanOnce(suites, totals, env, options = {}) {
  const plan = await shardRun(suites, null, env);
  const planUnits = shardUnits(plan);
  for (const total of totals) {
    const shards = [];
    for (let index = 1; index <= total; index += 1) shards.push(await shardRun(suites, { index, total }, env, options));
    if (total === 1) assert.deepEqual(shards[0], plan, `1/1 runs today's plan command for command (${suites.join(' ')})`);
    const units = shards.map(shardUnits);
    // Each unit once: no shard leaves one out, no two shards run the same one.
    assert.deepEqual(units.flat().sort(), [...planUnits].sort(), `the ${total} shards of ${suites.join(' ')} run the plan's units once`);
    for (const part of units) {
      let at = 0;
      for (const unit of part) {
        while (at < planUnits.length && planUnits[at] !== unit) at += 1;
        assert.ok(at < planUnits.length, `a shard runs ${unit} out of the plan's order`);
        at += 1;
      }
    }
    if (options.check && planUnits.length >= total * 4) {
      const sizes = units.map((part) => part.length);
      assert.ok(Math.min(...sizes) > 0, `every one of ${total} shards runs something: ${sizes}`);
    }
  }
}

test('--shard i/n: the shards together run every unit of the plan once, in its order; 1/1 is the plan as it runs today', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp };
  const all = Object.keys(SUITE_COMMANDS);
  // Any selection: every suite, one suite, and orders that put the listing suites at other places.
  const selections = [all, ['resident-node'], [...all].reverse(), all.filter((id, i) => i % 3 !== 1),
    ['offline-drill', 'selection', 'retrigger-counter']];
  for (const suites of selections) await assertShardsRunPlanOnce(suites, [1, 2, 3, 4, 7], env);
});

const hostedPlans = [['migration-verify', 'linux', 4], ['ci-suites', 'linux', 4], ['ci-suites', 'win32', 7], ['clued-cloud-tests', 'linux', 2]];

test('--shard: the hosted plans at their matrix counts run every partitioned unit once', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp };
  for (const [check, platform, total] of hostedPlans) {
    const { suites } = selectSuites(check, null, platform);
    assert.ok(suites.length > 0, `${check} on ${platform} selects something`);
    if (check === 'migration-verify') assert.deepEqual(suites, ['production-schema']);
    await assertShardsRunPlanOnce(suites, [total], env, { check, platform });
  }
});

test('--shard: a listing command runs its shard\'s files with its own switches; its known failures are those files\'', () => {
  const command = { cwd: 'apps/clued-cloud', known: 'clued-cloud', argv: [] };
  const argv = ['node', 'scripts/run-tests.mjs', '--test', '--test-concurrency=2', 'tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs'];
  const only = (file) => ['node', 'scripts/run-tests.mjs', '--test', '--test-concurrency=2', file];
  const listed = new Set(['apps/clued-cloud/tests/a.test.mjs', 'apps/clued-cloud/tests/b.test.mjs', 'apps/clued-cloud/tests/c.test.mjs']);
  assert.deepEqual(selection.shardPart(packedCommand(command, argv, 2), 2),
    { argv: only('tests/b.test.mjs'), units: 3, files: new Set(['apps/clued-cloud/tests/b.test.mjs']), listed });
  const step = packedCommand(command, argv, 4);
  assert.deepEqual(selection.shardPart(step, 4), { argv: null, units: 3, files: null });
  // Not a list of test files: the command is one unit.
  const discover = ['python', '-m', 'unittest', 'discover', '-s', 'test', '-p', 'test_*.py'];
  const whole = packedCommand({ cwd: '.', argv: discover }, discover, 3);
  assert.deepEqual(selection.shardPart(whole, 1), { argv: discover, units: 1, files: null });
  assert.deepEqual(selection.shardPart(whole, 2), { argv: null, units: 1, files: null });

  // The heavier first file takes the first shard, the second file takes the second shard.
  const [first, second] = SUITE_COMMANDS['admission-self-tests'][0].argv.slice(2);
  const firstShard = 1;
  const known = { 'admission-self-tests': [{ file: first, path: ['a'], fingerprint: 'a'.repeat(16), reason: 'r' },
    { file: second, path: ['b'], fingerprint: 'b'.repeat(16), reason: 'r' }] };
  // Its own table, not the repository's: the first file the heaviest and the second the next, so by the packing rule (heaviest first
  // into the lightest shard) they are in different shards whatever seconds the real table has.
  const tableDir = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-seconds-'));
  const shardSecondsFile = path.join(tableDir, 'ci-shard-seconds.json');
  writeFileSync(shardSecondsFile, JSON.stringify({ [first]: 1000, [second]: 999 }));
  const summary = { type: 'summary', counts: {}, success: false };
  const shardOf = (index, events, status) => {
    const lines = [];
    let ran;
    const code = executeSuite('admission-self-tests', { root: ROOT, env: { RUNNER_TEMP: os.tmpdir() }, quarantine: asQuarantine(known), log: (line) => lines.push(line),
      spawn: (command, args) => { ran = args; return { status }; }, shard: { index, total: 2 }, shardSecondsFile,
      readReportFile: () => [...events, summary].map((event) => JSON.stringify(event)).join('\n') });
    return { code, lines: lines.join('\n'), ran };
  };
  const one = shardOf(firstShard, [], 0);
  assert.equal(one.code, 0);
  assert.ok(one.ran.includes(first) && !one.ran.includes(second));
  assert.match(one.lines, new RegExp(`known failure no longer runs::${first} :: a`));
  assert.doesNotMatch(one.lines, new RegExp(second), 'the other shard\'s known failure is not this shard\'s');
  const two = shardOf(3 - firstShard, [{ type: 'fail', file: path.join(ROOT, second), path: ['b'], fingerprint: 'b'.repeat(16) }], 1);
  assert.equal(two.code, 0);
  assert.ok(two.ran.includes(second) && !two.ran.includes(first));
  assert.match(two.lines, new RegExp(`known failure::${second} :: b`));
  assert.doesNotMatch(two.lines, new RegExp(`${first} :: a`), 'the other shard\'s known failure is not this shard\'s');
  rmSync(tableDir, { recursive: true, force: true });
});

test('--shard takes i/n with 1 <= i <= n, splits --run-selected only and runs only in a CI job', async () => {
  assert.deepEqual(selection.parseShard('2/4'), { index: 2, total: 4 });
  assert.deepEqual(selection.parseShard('1/1'), { index: 1, total: 1 });
  for (const bad of ['0/4', '5/4', '1/0', '04/4', '1', '1/2/3', 'a/b', '', undefined]) {
    assert.throws(() => selection.parseShard(bad), /--shard takes i\/n/, String(bad));
  }
  const lines = [];
  const shard = { index: 1, total: 2 };
  assert.equal(await selection.runSuite('retrigger-counter', { root: ROOT, env: {}, log: (line) => lines.push(line), shard }), 2);
  assert.match(lines.join('\n'), /--shard runs only in a CI job/);
  assert.throws(() => executeSuite('retrigger-counter', { root: ROOT, env: {}, log, files: ['scripts/ci/retrigger-counter.test.mjs'], shard }),
    /--shard splits a suite run/);
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '' } });
  for (const [args, message] of [[['--run-selected', 'ci-suites', '--shard', '3/2'], /--shard takes i\/n/],
    [['--run', 'retrigger-counter', '--shard', '1/2'], /--shard runs only in a CI job/],
    [['--run-selected', 'ci-suites', '--shard', '1/2'], /--shard runs only in a CI job/]]) {
    const result = cli(...args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, message);
  }
  // PLAN-affected-whole-suite-timeout-20261203 §二 2：上车门的整跑项用 --run <suite> --shard i/n 拆开跑。CI 作业里它过了 --shard 的
  // 入口检查，停在后面的基线检查（这里不给 CI_BASE_SHA），不再报 --shard 只配 --run-selected。
  const ciEnv = { ...process.env, GITHUB_ACTIONS: 'true' };
  delete ciEnv.CI_BASE_SHA;
  const inCi = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), '--run', 'retrigger-counter', '--shard', '1/2'],
    { encoding: 'utf8', env: ciEnv });
  assert.equal(inCi.status, 2, `${inCi.stdout}${inCi.stderr}`);
  assert.doesNotMatch(inCi.stdout + inCi.stderr, /goes with --run-selected only/);
  assert.match(inCi.stdout, /CI_BASE_SHA/);
});

// Review of f574bab16 (REVIEW-hosted-speed-b3-20261124). Each shard selects on its own: one whose list of changed files
// cannot be read runs every suite, the others the real selection. A suite's units go to the same shards whatever else a
// shard selected, so each unit of the real selection still runs exactly once (H1: 39 of 157 files left out, 39 twice).
async function shardRunById(suites, shard, env, { fail = () => false, summary = () => {}, check, platform } = {}) {
  const calls = [];
  const run = (id, options) => executeSuite(id, { ...options, platform: 'linux', known: {},
    spawn: (command, args, opts) => {
      const call = { id, cwd: path.relative(ROOT, opts.cwd).replaceAll('\\', '/'),
        argv: [command, ...args].filter((arg) => !arg.startsWith('--test-reporter')) };
      calls.push(call);
      return { status: fail(call) ? 1 : 0 };
    },
    readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }) });
  const status = await runSelected(suites, { root: ROOT, env, log, run, summary, check, platform, ...(shard ? { shard } : {}) });
  return { status, calls };
}

const unitsOf = (calls) => shardUnits(calls.map(({ cwd, argv }) => ({ cwd, argv })));

test('--shard: shards that select differently (one runs every suite) still run each unit of the real selection once', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp };
  for (const [check, platform, total] of hostedPlans.filter(([name]) => name !== 'migration-verify')) {
    const all = selectSuites(check, null, platform).suites;
    const selections = check === 'clued-cloud-tests' ? [all] : [['resident-node'], all.filter((id) => ['selection', 'source-v2-node'].includes(id))];
    const options = { check, platform };
    for (const real of selections) {
      const plan = unitsOf((await shardRunById(real, null, env)).calls);
      const expected = await Promise.all(Array.from({ length: total }, (_, at) => shardRunById(real, { index: at + 1, total }, env, options)));
      for (let fallback = 1; fallback <= total; fallback += 1) {
        const { status, calls } = await shardRunById(all, { index: fallback, total }, env, options);
        assert.equal(status, 0);
        const fallbackCalls = calls.filter((call) => real.includes(call.id));
        assert.deepEqual(fallbackCalls, expected[fallback - 1].calls, 'selection does not change the assigned commands');
        const ran = expected.flatMap(({ calls }, at) => at + 1 === fallback ? fallbackCalls : calls);
        assert.deepEqual(unitsOf(ran).sort(), [...plan].sort(),
          `${real.join(' ')}, ${total} shards, shard ${fallback} runs every suite: each unit of the selection once`);
      }
    }
  }
});

test('--shard: a python -m unittest command with an operand that is not a file runs whole, in one shard', () => {
  const argv = ['python', '-m', 'unittest', 'tests/test_a.py', 'tests'];
  for (const total of [2, 3]) {
    const packed = packedCommand({ cwd: '.', argv }, argv, total);
    const parts = Array.from({ length: total }, (_, at) => selection.shardPart(packed, at + 1));
    const runs = parts.filter((part) => part.argv);
    assert.equal(runs.length, 1, `one of ${total} shards runs it`);
    assert.deepEqual(runs[0].argv, argv, 'the package operand is not dropped');
    assert.ok(parts.every((part) => part.units === 1));
  }
  // Every operand a file: split by file as before.
  const files = ['python', '-m', 'unittest', 'tests/test_a.py', 'tests.test_b'];
  assert.deepEqual(selection.shardPart(packedCommand({ cwd: '.', argv: files }, files, 2), 2).argv, ['python', '-m', 'unittest', 'tests.test_b']);
});

test('--shard: the summary tells a suite this shard ran no unit of from one it ran and passed', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp };
  const texts = [];
  for (let index = 1; index <= 2; index += 1) {
    const lines = [];
    const { status, calls } = await shardRunById(['retrigger-counter'], { index, total: 2 }, env, { summary: (text) => lines.push(text) });
    assert.equal(status, 0);
    texts.push({ ran: calls.length, text: lines.join('') });
  }
  const idle = texts.find((part) => part.ran === 0);
  const busy = texts.find((part) => part.ran === 1);
  assert.ok(idle && busy, 'retrigger-counter is one unit: one shard runs it');
  assert.doesNotMatch(idle.text, /retrigger-counter`: passed/);
  assert.match(idle.text, /retrigger-counter`: not run in this shard \(0 of 1 units?\b/);
  assert.match(busy.text, /retrigger-counter`: passed \(1 of 1 units? in this shard\)/);
});

test('--shard: a known failure of a file no longer in its command is reported by exactly one shard, as without --shard', () => {
  const [first] = SUITE_COMMANDS['admission-self-tests'][0].argv.slice(2);
  const gone = 'scripts/ci/gone-from-the-command.test.mjs';
  const known = { 'admission-self-tests': [{ file: gone, path: ['g'], fingerprint: 'c'.repeat(16), reason: 'r' },
    { file: first, path: ['a'], fingerprint: 'a'.repeat(16), reason: 'r' }] };
  const warned = (shard) => {
    const lines = [];
    const code = executeSuite('admission-self-tests', { root: ROOT, env: { RUNNER_TEMP: os.tmpdir() }, quarantine: asQuarantine(known), log: (line) => lines.push(line),
      spawn: () => ({ status: 0 }), ...(shard ? { shard } : {}),
      readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }) });
    assert.equal(code, 0);
    return lines.filter((line) => line.includes(`known failure no longer runs::${gone}`)).length;
  };
  assert.equal(warned(null), 1);
  for (const total of [1, 2, 3]) {
    let count = 0;
    for (let index = 1; index <= total; index += 1) count += warned({ index, total });
    assert.equal(count, 1, `${total} shards: one warning`);
  }
});

test('--shard is written --shard i/n, once: --shard=i/n and a second --shard exit 2', () => {
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_EVENT_NAME: '', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' } });
  for (const [args, message] of [[['--check', 'ci-suites', '--shard=1/2'], /--shard takes i\/n as its own argument/],
    [['--check', 'ci-suites', '--shard', '1/2', '--shard', '2/2'], /--shard is given once/],
    [['--run-selected', 'ci-suites', '--shard', '1/2', '--shard', '2/2'], /--shard is given once/]]) {
    const result = cli(...args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, message);
  }
});

test('--shard: the changed files are those of the event\'s head; any doubt runs every suite (null)', async () => {
  const event = { pull_request: { number: 7, head: { sha: 'b'.repeat(40) } } };
  const env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r' };
  const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
  const fetcher = (head, { files = 200 } = {}) => async (url) => {
    if (/\/pulls\/7\/files/.test(url)) return files === 'throw' ? Promise.reject(new Error('reset')) : reply(files, [{ filename: 'a.mjs' }]);
    if (/\/pulls\/7$/.test(url)) return head === 'throw' ? Promise.reject(new Error('reset')) : reply(head ? 200 : 502, { head: { sha: head } });
    throw new Error(url);
  };
  assert.deepEqual(await selection.shardChangedFiles({ event, env, fetchImpl: fetcher('b'.repeat(40)) }), ['a.mjs']);
  assert.equal(await selection.shardChangedFiles({ event, env, fetchImpl: fetcher('c'.repeat(40)) }), null, 'a newer push');
  assert.equal(await selection.shardChangedFiles({ event, env, fetchImpl: fetcher(null) }), null, 'the head cannot be read');
  assert.equal(await selection.shardChangedFiles({ event, env, fetchImpl: fetcher('throw') }), null);
  assert.equal(await selection.shardChangedFiles({ event, env, fetchImpl: fetcher('b'.repeat(40), { files: 502 }) }), null);
  assert.equal(await selection.shardChangedFiles({ event: { pull_request: { number: 7 } }, env, fetchImpl: fetcher('b'.repeat(40)) }), null);
});

// L5: a shard that stops early, and a command the pull request adds.
test('--shard: a shard that stops at a failure stops only that suite there; every other assignment is unchanged', async (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp };
  const suites = ['components', 'retrigger-counter', 'selection'];
  const total = 3;
  const clean = [];
  for (let index = 1; index <= total; index += 1) clean.push((await shardRunById(suites, { index, total }, env)).calls);
  const stopping = clean.findIndex((calls) => calls.filter((call) => call.id === 'components').length >= 2);
  assert.ok(stopping >= 0, 'a shard runs two components commands');
  const target = JSON.stringify(clean[stopping].find((call) => call.id === 'components'));
  for (let index = 1; index <= total; index += 1) {
    const { status, calls } = await shardRunById(suites, { index, total }, env, { fail: (call) => JSON.stringify(call) === target });
    if (index - 1 !== stopping) {
      assert.equal(status, 0);
      assert.deepEqual(calls, clean[index - 1]);
      continue;
    }
    assert.equal(status, 1, 'the stopped shard fails');
    assert.deepEqual(calls.filter((call) => call.id === 'components').map((call) => JSON.stringify(call)), [target]);
    assert.deepEqual(calls.filter((call) => call.id !== 'components'), clean[index - 1].filter((call) => call.id !== 'components'),
      'the next suites run their own units as before');
  }
});

test('--shard: the test files and the command a pull request adds to a suite are split as the trusted ones are', async (t) => {
  const { root, change } = candidateSelector(t);
  const baseline = SUITE_COMMANDS['retrigger-counter'];
  withListedFiles(root, baseline);
  change('retrigger-counter', [{ cwd: '.', argv: [...baseline[0].argv, 'scripts/ci/extra-a.test.mjs', 'scripts/ci/extra-b.test.mjs',
    'scripts/ci/extra-c.test.mjs'] }, { cwd: 'scripts/ci', argv: ['node', '-e', 'process.exit(0)'] }]);
  const commands = [...selection.requiredCommands('retrigger-counter', root)];
  assert.ok(commands.some((command) => command.files) && commands.some((command) => command.expanded), 'both kinds of addition');
  const env = { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: root };
  const record = (calls) => (command, args, opts) => {
    calls.push({ cwd: path.relative(root, opts.cwd).replaceAll('\\', '/'), argv: [command, ...args].filter((arg) => !arg.startsWith('--test-reporter')) });
    return { status: 0 };
  };
  const plan = [];
  assert.equal(executeSuite('retrigger-counter', { root, env, log, spawn: record(plan), platform: 'linux', known: {} }), 0);
  assert.equal(plan.length, 3);
  for (const total of [1, 2, 3, 4]) {
    const ran = [];
    for (let index = 1; index <= total; index += 1) {
      assert.equal(executeSuite('retrigger-counter', { root, env, log, spawn: record(ran), platform: 'linux', known: {}, shard: { index, total } }), 0);
    }
    if (total === 1) assert.deepEqual(ran, plan);
    assert.deepEqual(shardUnits(ran).sort(), shardUnits(plan).sort(), `${total} shards`);
  }
});

test('a candidate addition uses spare load without moving any trusted unit', () => {
  const step = (file, expanded = false) => {
    const argv = ['node', '--test', file];
    return { id: 'fixture', command: { cwd: '.', argv, expanded }, argv };
  };
  const trusted = [step('first.test.mjs'), step('second.test.mjs')];
  const added = step('added.test.mjs', true);
  const seconds = new Map([['first.test.mjs', 11], ['second.test.mjs', 8], ['added.test.mjs', 100]]);
  const options = { total: 2, seconds };
  const plan = selection.packShards(trusted, options);
  const combined = selection.packShards([...trusted, added], options);
  assert.deepEqual(combined.slice(0, 2), plan);
  assert.equal(combined[2].units[0].shard, 2);
});

// The table only moves files between shards: each file still runs in exactly one.
const bySeconds = (files, total, seconds = {}) => {
  const argv = ['node', '--test', '--test-concurrency=2', ...files];
  const step = packedCommand({ cwd: '.', argv }, argv, total, new Map(Object.entries(seconds)));
  const parts = [];
  for (let index = 1; index <= total; index += 1) {
    const part = selection.shardPart(step, index);
    assert.equal(part.units, files.length);
    parts.push({ argv: part.argv, files: part.files ? [...part.files] : [] });
  }
  return parts;
};

test('--shard by seconds: two heavy files whose numbers agree mod n land in different shards (block 5 root cause)', () => {
  const files = 'abcdefgh'.split('').map((letter) => `t/${letter}.test.mjs`);
  const weights = [100, 1, 1, 1, 100, 1, 1, 1];
  const seconds = Object.fromEntries(files.map((file, i) => [file, weights[i]]));
  const sum = weights.reduce((a, b) => a + b, 0);
  const parts = bySeconds(files, 4, seconds);
  const loads = parts.map((part) => part.files.reduce((total, file) => total + seconds[file], 0));
  const heavy = parts.find((part) => part.files.includes(files[0]));
  assert.ok(!heavy.files.includes(files[4]), `the two 100-second files share a shard (${loads})`);
  assert.ok(Math.max(...loads) <= Math.max(1.15 * (sum / 4), Math.max(...weights)), `shards ${loads}`);
});

test('--shard by seconds: any table, any n, the shards split the command\'s files: disjoint, all of them, in order', () => {
  let seed = 0x3435f8bf;
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list) => list[Math.floor(random() * list.length)];
  for (let trial = 0; trial < 300; trial += 1) {
    const count = 1 + Math.floor(random() * 24);
    const files = Array.from({ length: count }, (_, i) => `d${i % 3}/f${String(i).padStart(2, '0')}.test.mjs`);
    // Empty, keys missing, ties, huge values, values that are no seconds at all (they weigh 1), keys of other commands.
    const seconds = {};
    const kind = trial % 4;
    for (const file of files) {
      if (kind === 0 || random() < 0.3) continue;
      seconds[file] = kind === 1 ? pick([3, 3, 7]) : kind === 2 ? pick([3, 50, 1e9, Number.MAX_SAFE_INTEGER]) : pick([4, 0, -5, 2.5, '9', null, 12]);
    }
    seconds['elsewhere/x.test.mjs'] = 999;
    const total = 1 + (trial % 8);
    const parts = bySeconds(files, total, seconds);
    const ran = parts.flatMap((part) => part.files);
    assert.deepEqual([...ran].sort(), [...files].sort(), `trial ${trial}: every file once`);
    for (const part of parts) {
      assert.deepEqual(part.files, files.filter((file) => part.files.includes(file)), `trial ${trial}: a shard keeps the command's order`);
      if (part.files.length === 0) assert.equal(part.argv, null);
      else assert.deepEqual(part.argv, ['node', '--test', '--test-concurrency=2', ...part.files], `trial ${trial}: its own switches`);
    }
    if (total === 1) assert.deepEqual(parts[0].argv, ['node', '--test', '--test-concurrency=2', ...files], 'n = 1: the command as it is');
  }
});

test('--shard by seconds: ties follow plan order and use the lowest numbered lightest shard', () => {
  for (let count = 1; count <= 12; count += 1) {
    const files = Array.from({ length: count }, (_, i) => `t/f${String(i).padStart(2, '0')}.test.mjs`);
    for (let total = 1; total <= 8; total += 1) {
      for (const seconds of [undefined, {}, { 'elsewhere/x.test.mjs': 300 }]) {
        const parts = bySeconds(files, total, seconds);
        parts.forEach((part, i) => assert.deepEqual(part.files, files.filter((file, unit) => unit % total === i),
          `${count} files, ${total} shards, table ${JSON.stringify(seconds)}`));
      }
    }
  }
});

test('--shard by seconds: the checked-in table spreads resident-node over 4 shards (heaviest within 1.15 of the mean or one file)', () => {
  const { table, problem } = selection.readShardSeconds();
  assert.equal(problem, null, 'the checked-in table reads');
  const [command] = SUITE_COMMANDS['resident-node'];
  const argv = expandArgv(command.argv, { cwd: path.join(ROOT, command.cwd), root: ROOT, base: 'a'.repeat(40), report: '' });
  const step = packedCommand(command, argv, 4, table);
  const loads = [];
  const ran = [];
  let listed = null;
  for (let index = 1; index <= 4; index += 1) {
    const part = selection.shardPart(step, index);
    listed ??= part.listed;
    const mine = part.files ? [...part.files] : [];
    ran.push(...mine);
    loads.push(mine.reduce((total, file) => total + (table.get(file) ?? 0), 0));
  }
  // PR-A (53326f79) removed the old resident road: resident-node now lists about 84 test files (was 194).
  assert.ok(listed && listed.size > 50, 'resident-node lists its files');
  assert.deepEqual(ran.sort(), [...listed].sort(), 'every resident-node file once');
  const weights = [...listed].map((file) => table.get(file) ?? 0);
  const bound = Math.max(1.15 * (weights.reduce((a, b) => a + b, 0) / 4), ...weights);
  assert.ok(Math.max(...loads) <= bound, `table seconds per shard ${loads}, bound ${bound}`);
});

test('ci-shard-seconds.json is the writer\'s output: repository path -> whole seconds >= 1, keys sorted', () => {
  const text = readFileSync(selection.SHARD_SECONDS_PATH, 'utf8');
  const data = JSON.parse(text);
  assert.ok(data && typeof data === 'object' && !Array.isArray(data));
  const keys = Object.keys(data);
  assert.deepEqual(keys, [...keys].sort(), 'keys sorted');
  for (const [file, seconds] of Object.entries(data)) {
    assert.match(file, /^(?!\/)[^\\]+$/, `${file}: a repository path with forward slashes`);
    assert.ok(Number.isSafeInteger(seconds) && seconds >= 1, `${file}: ${seconds}`);
  }
  assert.equal(text, `${JSON.stringify(data, null, 2)}\n`, 'written as --write-shard-seconds writes it');
  // It is read only by --shard: neither every-suite selection nor the local selector files name it.
  assert.ok(!SELECT_ALL.includes('scripts/ci/ci-shard-seconds.json'));
  assert.ok(SUITES['ci-suites'].selection.includes('scripts/ci/ci-shard-seconds.json'), 'a change to the table runs its tests');
});

test('--shard by seconds: a missing or broken table is an empty one, with a notice; the shard still runs', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-seconds-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const write = (name, text) => { const file = path.join(temp, name); writeFileSync(file, text); return file; };
  const bad = [path.join(temp, 'missing.json'), write('corrupt.json', '{"a":'), write('array.json', '[1]'), write('null.json', 'null'),
    write('negative.json', '{"t/a.test.mjs":-3}'), write('fraction.json', '{"t/a.test.mjs":3.5}'), write('text.json', '{"t/a.test.mjs":"9"}'),
    write('backslash.json', JSON.stringify({ 't\\a.test.mjs': 9 })), write('absolute.json', '{"/t/a.test.mjs":9}')];
  for (const file of bad) {
    const { table, problem } = selection.readShardSeconds(file);
    assert.equal(table.size, 0, file);
    assert.ok(problem, `${file}: says why`);
  }
  assert.deepEqual([...selection.readShardSeconds(write('good.json', '{"t/a.test.mjs":9}')).table], [['t/a.test.mjs', 9]]);
  for (const file of bad.slice(0, 2)) {
    const lines = [];
    let ran = null;
    const code = executeSuite('retrigger-counter', { root: ROOT, env: { RUNNER_TEMP: temp }, log: (line) => lines.push(line), platform: 'linux',
      known: {}, spawn: (command, args) => { ran = args; return { status: 0 }; }, shard: { index: 1, total: 1 }, shardSecondsFile: file,
      readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }) });
    assert.equal(code, 0);
    assert.ok(ran.includes('scripts/ci/retrigger-counter.test.mjs'));
    assert.match(lines.join('\n'), /::notice title=retrigger-counter shard seconds::/);
    assert.match(lines.join('\n'), /按秒数分片，表里命中 0 \/ 本命令 1 个文件/);
  }
});

test('--shard by seconds: a listing command says how much of the table it hit and logs each of its files\' seconds', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-seconds-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const files = SUITE_COMMANDS['admission-self-tests'][0].argv.slice(2);
  const table = path.join(temp, 'table.json');
  writeFileSync(table, `${JSON.stringify({ [files[0]]: 40, [files[1]]: 7, 'elsewhere/x.test.mjs': 5 })}\n`);
  const at = (file) => path.join(ROOT, file);
  const events = [{ type: 'pass', file: at(files[0]), path: ['a'], ms: 1500 }, { type: 'pass', file: at(files[0]), path: ['a', 'inner'] },
    { type: 'fail', file: at(files[1]), path: ['b'], fingerprint: 'b'.repeat(16), ms: 2049 }, { type: 'pass', file: at(files[0]), path: ['c'], ms: 250 },
    { type: 'summary', counts: {}, success: false }];
  const known = { 'admission-self-tests': [{ file: files[1], path: ['b'], fingerprint: 'b'.repeat(16), reason: 'r' }] };
  const lines = [];
  const code = executeSuite('admission-self-tests', { root: ROOT, env: { RUNNER_TEMP: temp }, quarantine: asQuarantine(known), log: (line) => lines.push(line),
    platform: 'linux', spawn: () => ({ status: 1 }), shard: { index: 1, total: 1 }, shardSecondsFile: table,
    readReportFile: () => events.map((event) => JSON.stringify(event)).join('\n') });
  assert.equal(code, 0);
  const text = lines.join('\n');
  assert.match(text, new RegExp(`admission-self-tests: 按秒数分片，表里命中 2 / 本命令 ${files.length} 个文件`));
  const logged = lines.filter((line) => line.startsWith('admission-self-tests: file-seconds '));
  assert.equal(logged.length, 1);
  assert.equal(logged[0], `admission-self-tests: file-seconds ${JSON.stringify({ [files[0]]: 1.8, [files[1]]: 2 })} metronome null`);
  // The suite's first line names the table it read, so the shards' logs show they read the same one.
  assert.match(lines[0], /^admission-self-tests: shard 1\/1; 按秒数分片，表 3 条（[0-9a-f]{12}）$/);
});

test('--write-shard-seconds: the median of each file\'s samples in the shard logs, at least 1 second, keys sorted', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-seconds-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const one = path.join(temp, 'shard-1.log');
  const two = path.join(temp, 'shard-2.log');
  writeFileSync(one, ['2026-11-24T02:00:00.0000000Z resident-node: shard 1/4, units numbered from 3; 按秒数分片，表 0 条（e3b0c44298fc）',
    '2026-11-24T02:03:00.0000000Z resident-node: shard-seconds {"w/z.test.mjs":10,"w/b.test.mjs":2,"w/d.test.mjs":4}',
    'some other line: shard-seconds are fun', '2026-11-24T02:04:00.0000000Z selection: shard-seconds {"s/c.test.mjs":3.4}'].join('\r\n'));
  writeFileSync(two, ['resident-node: file-seconds {"w/z.test.mjs":30,"w/b.test.mjs":2.9,"w/d.test.mjs":5} metronome 25.5',
    'resident-node: shard-seconds {"w/z.test.mjs":20}'].join('\n'));
  const out = path.join(temp, 'table.json');
  writeFileSync(out, '{"old/gone.test.mjs":50}\n');
  const expected = '{\n  "s/c.test.mjs": 3,\n  "w/b.test.mjs": 2,\n  "w/d.test.mjs": 5,\n  "w/z.test.mjs": 20\n}\n';
  const lines = [];
  assert.equal(selection.writeShardSeconds([one, two], { file: out, log: (line) => lines.push(line) }), 0);
  assert.equal(readFileSync(out, 'utf8'), expected);
  assert.match(lines.join('\n'), /4 keys written/);
  // Nothing to write from (no shard-seconds line, an unreadable log, no log): the table stays as it was.
  const none = path.join(temp, 'none.log');
  writeFileSync(none, 'resident-node: shard 1/4\n');
  for (const logs of [[none], [one, path.join(temp, 'missing.log')], []]) {
    assert.notEqual(selection.writeShardSeconds(logs, { file: out, log: () => {} }), 0, logs.join(' '));
    assert.equal(readFileSync(out, 'utf8'), expected);
  }
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), '--write-shard-seconds'],
    { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '' } });
  assert.equal(cli.status, 2, `${cli.stdout}${cli.stderr}`);
  assert.match(cli.stderr, /--write-shard-seconds <log>/);
});

test('the reporter gives a top-level test its whole milliseconds (ms), a nested one none', async () => {
  const file = path.join(ROOT, 'x.test.mjs');
  async function* source() {
    yield { type: 'test:start', data: { file, nesting: 0, name: 'top' } };
    yield { type: 'test:start', data: { file, nesting: 1, name: 'inner' } };
    yield { type: 'test:pass', data: { file, nesting: 1, name: 'inner', details: { duration_ms: 12.6 } } };
    yield { type: 'test:pass', data: { file, nesting: 0, name: 'top', details: { duration_ms: 1234.4 } } };
    yield { type: 'test:start', data: { file, nesting: 0, name: 'bad' } };
    yield { type: 'test:fail', data: { file, nesting: 0, name: 'bad', details: { duration_ms: 99.5, error: new Error('x') } } };
    yield { type: 'test:start', data: { file, nesting: 0, name: 'skipped' } };
    yield { type: 'test:pass', data: { file, nesting: 0, name: 'skipped', skip: true, details: { duration_ms: 0.2 } } };
  }
  const lines = [];
  for await (const line of reporterStream(source())) {
    const event = JSON.parse(line);
    if (event.type === 'pass' || event.type === 'fail') lines.push(event);
  }
  assert.deepEqual(lines.map(({ path: at, ms }) => [at.join(' > '), ms]),
    [['top > inner', undefined], ['top', 1234], ['bad', 100], ['skipped', 0]]);
});

test('the reporter uses the file wall clock ahead of the sum of its tests', async () => {
  const file = path.join(ROOT, 'shard-timing.test.mjs');
  const source = [
    { type: 'test:pass', data: { file, nesting: 0, name: 'case', details: { duration_ms: 1000 } } },
    { type: 'test:complete', data: { file, nesting: 0, name: 'case', details: { duration_ms: 1000 } } },
    { type: 'test:complete', data: { nesting: 0, name: file, details: { duration_ms: 5000 } } },
  ];
  const lines = [];
  for await (const line of reporterStream(source)) lines.push(line);
  const report = readReport(lines.join(''), ROOT);
  assert.equal(selection.shardSecondsOf(report, new Set(['shard-timing.test.mjs']))['shard-timing.test.mjs'], 5);
  assert.equal(report.events.find((event) => event.wallFile === 'shard-timing.test.mjs').ms, 5000);
});

test('--write-shard-seconds takes the median of three whole-command samples', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-whole-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  // The key spells the interpreter python on every host; the step below declares python3 (the Linux spelling).
  const key = 'runner-budget-policy (.) python scripts/ci/validate_runner_budget_policy.py';
  const logs = [8, 40, 12].map((seconds, index) => {
    const file = path.join(temp, `round-${index}.log`);
    writeFileSync(file, `runner-budget-policy: whole-seconds ${JSON.stringify({ [key]: seconds })}\n`);
    return file;
  });
  const file = path.join(temp, 'table.json');
  assert.equal(selection.writeShardSeconds(logs, { file, log }), 0);
  const { table } = selection.readShardSeconds(file);
  assert.deepEqual([...table], [[key, 12]]);
  const files = ['node', '--test', 'a.test.mjs', 'b.test.mjs'];
  const whole = ['python3', 'scripts/ci/validate_runner_budget_policy.py'];
  const steps = [{ id: 'fixture', command: { cwd: '.', argv: files }, argv: files },
    { id: 'runner-budget-policy', command: { cwd: '.', argv: whole }, argv: whole }];
  const weights = new Map([['a.test.mjs', 9], ['b.test.mjs', 8], ...table]);
  const packed = selection.packShards(steps, { total: 2, seconds: weights });
  assert.equal(packed[1].units[0].weight, 12);
  assert.deepEqual(packed.map(({ units }) => units.map(({ shard }) => shard)), [[2, 2], [1]]);
});

// 任务 666dd26a（PLAN-666dd26a-shard-packing-20261211 §三）：hosted Windows 的 ci-suites 分片墙钟均衡。
// 夹具：total=3、parallelism=2、monoSeconds=200；C1 单文件 huge=300，C2 四文件各 150，C3 四文件各 140。
// 墙钟估计器：wall(片) = Σ命令 max(该片该命令子集最长文件, 子集秒数和/P)，命令间串行。
const SHARD_FIXTURE_PARALLELISM = 2;

function shardFixtureSteps() {
  const step = (id, files) => {
    const argv = ['node', '--test', ...files];
    return { id, command: { cwd: '.', argv }, argv };
  };
  return [
    step('c1', ['huge.test.mjs']),
    step('c2', ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs']),
    step('c3', ['e.test.mjs', 'f.test.mjs', 'g.test.mjs', 'h.test.mjs']),
  ];
}

function shardFixtureSeconds() {
  return new Map([['huge.test.mjs', 300], ['a.test.mjs', 150], ['b.test.mjs', 150], ['c.test.mjs', 150], ['d.test.mjs', 150],
    ['e.test.mjs', 140], ['f.test.mjs', 140], ['g.test.mjs', 140], ['h.test.mjs', 140]]);
}

// 最慢片的墙钟估计（命令间串行；命令内文件按并行度折算成 子集和/P）。
function slowestShardWall(packed, parallelism = SHARD_FIXTURE_PARALLELISM) {
  const walls = new Array(Math.max(...packed.flatMap(({ units }) => units.map(({ shard }) => shard)), 0)).fill(0);
  for (const step of packed) {
    for (let at = 0; at < walls.length; at += 1) {
      const subset = step.units.filter((unit) => unit.shard === at + 1);
      if (subset.length === 0) continue;
      const longest = Math.max(...subset.map((unit) => unit.weight));
      const sum = subset.reduce((acc, unit) => acc + unit.weight, 0);
      walls[at] += Math.max(longest, sum / parallelism);
    }
  }
  return Math.max(...walls);
}

test('monoSeconds 让超长文件独占一片，最慢片墙钟估计不超过旧分配的 0.75 倍（任务 666dd26a）', () => {
  const steps = shardFixtureSteps();
  const seconds = shardFixtureSeconds();
  const old = selection.packShards(steps, { total: 3, seconds });
  const slowestOld = slowestShardWall(old);
  assert.equal(slowestOld, 440, '旧分配（LPT、并列取小下标）的最慢片估计：S1={300,140,140} → 300+140');
  const packed = selection.packShards(steps, { total: 3, seconds, monoSeconds: 200 });
  const slowestNew = slowestShardWall(packed);
  assert.ok(slowestNew <= 0.75 * slowestOld, `新最慢估计 ${slowestNew} 应 ≤ 0.75 × 旧最慢估计 ${slowestOld}`);
  const units = packed.flatMap((step) => step.units);
  const huge = units.find((unit) => unit.key === 'huge.test.mjs');
  assert.equal(huge.weight, 300);
  // huge 独占一片：该片只有它一个单元，其余 8 个单元摊进另外两片。
  assert.equal(units.filter((unit) => unit.shard === huge.shard).length, 1);
  const others = [1, 2, 3].filter((shard) => shard !== huge.shard);
  for (const shard of others) {
    assert.equal(units.filter((unit) => unit.shard === shard).length, 4, `片 ${shard} 应分到 4 个单元`);
  }
});

test('回归：不传 monoSeconds 时 packShards 的分配与旧实现（LPT、并列取小下标）逐单元一致（任务 666dd26a）', () => {
  // 旧算法对该夹具的分配（手算，独立于实现）：300→S1；150×4 依次 S2,S3,S2,S3；140×4 负载并列取小下标 S1,S2,S3,S1。
  const packed = selection.packShards(shardFixtureSteps(), { total: 3, seconds: shardFixtureSeconds() });
  assert.deepEqual(packed.flatMap((step) => step.units.map((unit) => [unit.key, unit.shard])), [
    ['huge.test.mjs', 1], ['a.test.mjs', 2], ['b.test.mjs', 3], ['c.test.mjs', 2], ['d.test.mjs', 3],
    ['e.test.mjs', 1], ['f.test.mjs', 2], ['g.test.mjs', 3], ['h.test.mjs', 1]]);
});

// 666dd26a 审查须改 1–3：monoSecondsFor 只认 GitHub 托管 runner；locked 集合跨两批共享；并列取单元数最少与锁片全满兜底。
test('monoSecondsFor：仅 GitHub 托管 + win32 返回 200，其余一律 null（666dd26a 审查须改 1）', () => {
  assert.equal(selection.monoSecondsFor({ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }, 'win32'), 200);
  assert.equal(selection.monoSecondsFor({ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' }, 'win32'), null,
    '自托管 runner 不独占片');
  assert.equal(selection.monoSecondsFor({ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }, 'linux'), null);
  assert.equal(selection.monoSecondsFor({}, 'win32'), null, '无 RUNNER_ENVIRONMENT 不独占片');
});

test('monoSeconds：候选新增单元不得挤进超长文件独占的片（666dd26a 审查须改 2）', () => {
  const step = (id, files, expanded = false) => {
    const argv = ['node', '--test', ...files];
    return { id, command: { cwd: '.', argv, expanded }, argv };
  };
  const steps = [
    step('c1', ['huge.test.mjs']),
    step('c2', ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs']),
    step('add', ['e.test.mjs'], true),
  ];
  const seconds = new Map([['huge.test.mjs', 300], ['a.test.mjs', 190], ['b.test.mjs', 190],
    ['c.test.mjs', 190], ['d.test.mjs', 190], ['e.test.mjs', 40]]);
  const packed = selection.packShards(steps, { total: 3, seconds, monoSeconds: 200 });
  const units = packed.flatMap((s) => s.units);
  const huge = units.find((unit) => unit.key === 'huge.test.mjs');
  const e = units.find((unit) => unit.key === 'e.test.mjs');
  assert.equal(huge.shard, 1, 'huge 独占片 1');
  assert.notEqual(e.shard, huge.shard, '候选新增的 e 不得进入 huge 独占的片（locked 集合须跨批共享）');
});

test('monoSeconds：负载并列时取单元数最少的片（666dd26a 审查须改 3）', () => {
  const weights = [300, 50, 1, 40, 60, 300, 20, 10];
  const files = weights.map((_, at) => `u${at}.test.mjs`);
  const argv = ['node', '--test', ...files];
  const steps = [{ id: 'fixture', command: { cwd: '.', argv }, argv }];
  const seconds = new Map(files.map((file, at) => [file, weights[at]]));
  const packed = selection.packShards(steps, { total: 4, seconds, monoSeconds: 200 });
  // 两个 300 独占片 1、2（下标 0、1）；其余按 LPT，负载并列时取单元数最少的片。
  // 删掉选片里的单元数比较条件会得到 [0, 3, 2, 3, 2, 1, 2, 2]（weight 1 的单元落错片）。
  assert.deepEqual(packed[0].units.map((unit) => unit.shard - 1), [0, 3, 3, 3, 2, 1, 2, 2]);
});

test('monoSeconds：锁片全满兜底——第三超长单元及其余单元照普通 LPT 分到全部片，不抛错（666dd26a 审查须改 3）', () => {
  const weights = [300, 250, 220, 10, 5, 7];
  const files = weights.map((_, at) => `w${at}.test.mjs`);
  const argv = ['node', '--test', ...files];
  const steps = [{ id: 'fixture', command: { cwd: '.', argv }, argv }];
  const seconds = new Map(files.map((file, at) => [file, weights[at]]));
  const packed = selection.packShards(steps, { total: 2, seconds, monoSeconds: 200 });
  const units = packed[0].units;
  assert.equal(units[0].shard, 1, '第一个超长单元独占片 1');
  assert.equal(units[1].shard, 2, '第二个超长单元独占片 2');
  for (const unit of units) {
    assert.ok(unit.shard === 1 || unit.shard === 2, `${unit.key} 落在某一片，不抛错`);
  }
});

// 任务 33670baf 块 A（修前必红用例 1）：上车门的整跑项 --run <suite> --shard i/n 按 WHIMWREN_SHARD_SECONDS_JSON 分片，
// 与 affected-plan 装份用的是同一张表；修前 --run 不读它，按仓库表分，跑的文件集不同。
test('--run --shard packs by WHIMWREN_SHARD_SECONDS_JSON, the table the plan packed by', async (t) => {
  const { root, dir, change } = candidateSelector(t);
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const files = names.map((name) => `scripts/ci/shard-env-${name}.test.mjs`);
  for (const file of files) writeFileSync(path.join(root, file), `console.log('ran ${path.posix.basename(file)}');\n`);
  // The fixture's selector is the entry itself (no candidate pass); its suite is the six files.
  change('retrigger-counter', [{ cwd: '.', argv: ['node', '--test', ...files] }]);
  const table = Object.fromEntries(files.map((file, at) => [file, [100, 90, 10, 10, 10, 10][at]]));
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-env-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const tableFile = path.join(temp, 'ci-shard-seconds.json');
  writeFileSync(tableFile, JSON.stringify(table));
  // The plan's side: the same selector's shard plan with that table.
  const entry = await import(`${pathToFileURL(path.join(dir, 'ci-required-selection.mjs')).href}?t=${randomUUID()}`);
  const planned = (shardSecondsFile) => {
    let ran = [];
    entry.executeSuite('retrigger-counter', { root, env: { RUNNER_TEMP: temp, CI_BASE_SHA: 'f'.repeat(40) }, log, known: {}, platform: process.platform,
      spawn: (command, args) => { ran = args.filter((arg) => files.includes(arg.replaceAll(path.sep, '/'))); return { status: 0 }; },
      readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }),
      shard: { index: 1, total: 2 }, ...(shardSecondsFile ? { shardSecondsFile } : {}) });
    return ran.map((file) => path.posix.basename(file)).sort();
  };
  const expected = planned(tableFile);
  assert.notDeepEqual(expected, planned(null), 'the fixture table must pack differently from the checked-in one');
  const run = spawnSync(process.execPath, [path.join(dir, 'ci-required-selection.mjs'), '--run', 'retrigger-counter', '--root', root, '--shard', '1/2'],
    { env: { ...childEnv(), GITHUB_ACTIONS: 'true', CI_BASE_SHA: 'f'.repeat(40), RUNNER_TEMP: temp, WHIMWREN_SHARD_SECONDS_JSON: JSON.stringify(table) },
      encoding: 'utf8', cwd: root });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const ran = [...run.stdout.matchAll(/^ran (shard-env-[a-f]\.test\.mjs)\r?$/gm)].map((match) => match[1]).sort();
  assert.deepEqual(ran, expected, run.stdout);
});

// 任务 493d9237：套件声明 soloShard，托管 Windows 上该套件的单元独占一片，不论秒数表有没有它的键。
test('soloShard：空秒数表也独占一片，无别的单元同片（任务 493d9237）', () => {
  const solo = ['node', '--test', 'new-e2e.test.mjs'];
  const plain = ['node', '--test', 'a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'];
  const steps = [
    { id: 'plain', command: { cwd: '.', argv: plain }, argv: plain },
    { id: 'solo', command: { cwd: '.', soloShard: true, argv: solo }, argv: solo },
  ];
  const packed = selection.packShards(steps, { total: 3, seconds: new Map(), monoSeconds: 200 });
  const units = packed.flatMap((step) => step.units);
  const mine = units.find((unit) => unit.key === 'new-e2e.test.mjs');
  assert.equal(units.filter((unit) => unit.shard === mine.shard).length, 1, '独占一片');
  const without = selection.packShards(steps, { total: 3, seconds: new Map() }).flatMap((step) => step.units);
  assert.ok(without.every((unit) => unit.solo === true || !unit.solo), '不传 monoSeconds 照旧装箱，不抛错');
});

test('soloShard：多于分片数时退回普通装箱，不抛错（任务 493d9237）', () => {
  const mk = (name) => ({ id: name, command: { cwd: '.', soloShard: true, argv: ['node', '--test', `${name}.test.mjs`] }, argv: ['node', '--test', `${name}.test.mjs`] });
  const packed = selection.packShards([mk('s1'), mk('s2'), mk('s3')], { total: 2, seconds: new Map(), monoSeconds: 200 });
  const shards = packed.flatMap((step) => step.units.map((unit) => unit.shard));
  assert.equal(shards.length, 3);
  assert.ok(shards.every((shard) => shard === 1 || shard === 2));
  assert.equal(new Set(shards.slice(0, 2)).size, 2, '前两个各独占一片');
});

test('每个 soloShard 套件的文件键都在仓库秒数表中（任务 493d9237）', () => {
  const { table } = selection.readShardSeconds();
  const missing = [];
  for (const [id, commands] of Object.entries(SUITE_COMMANDS)) {
    for (const command of commands) {
      if (!command.soloShard) continue;
      const at = command.argv.indexOf('--test');
      for (const file of command.argv.slice(at + 1)) {
        const key = path.posix.normalize(`${command.cwd}/${file}`);
        if (!table.has(key)) missing.push(`${id}: ${key}`);
      }
    }
  }
  assert.deepEqual(missing, []);
  assert.ok(Object.values(SUITE_COMMANDS).flat().some((command) => command.soloShard), 'fleet-publish-chain 声明了 soloShard');
});

test('shardSecondsFileFromEnv：WHIMWREN_SHARD_SECONDS_JSON 为空时也打印来源与键数一行（任务 493d9237）', () => {
  for (const value of [undefined, '', '  ']) {
    const lines = [];
    assert.equal(selection.shardSecondsFileFromEnv({ WHIMWREN_SHARD_SECONDS_JSON: value }, os.tmpdir(), (line) => lines.push(line)), selection.SHARD_SECONDS_PATH);
    assert.equal(lines.length, 1, String(value));
    assert.match(lines[0], /^shard seconds: 来源=仓库表, 键数=\d+$/);
  }
});

// Plan §6 item 4: a candidate entry's shard (--run <suite> --shard i/n --shard-plan <check>) gets only shard.check, no plan. The
// shards of the real ci-suites on win32 (hosted, so the solo shard applies) run the full plan's units once each, and the file
// the solo rule gives a shard of its own (prereq cache) shares it with no other unit.
test('--shard-plan 的候选路径（只给 shard.check）：8 片合起来是整份计划各一次，prereq-cache 独占一片（win32，托管）', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-check-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { CI_BASE_SHA: 'a'.repeat(40), RUNNER_TEMP: temp, RUNNER_ENVIRONMENT: 'github-hosted' };
  const suites = selectSuites('ci-suites', null, 'win32').suites;
  const unitsOf = (id, shard) => {
    const calls = [];
    const status = executeSuite(id, { root: ROOT, env, log, platform: 'win32', known: {}, ...(shard ? { shard } : {}),
      spawn: (command, args, opts) => {
        calls.push({ cwd: path.relative(ROOT, opts.cwd).replaceAll('\\', '/'), argv: [command, ...args].filter((arg) => !arg.startsWith('--test-reporter')) });
        return { status: 0 };
      },
      readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }) });
    assert.equal(status, 0, `${id} ${shard ? `shard ${shard.index}/${shard.total}` : 'whole'}`);
    return shardUnits(calls).map((unit) => `${id} ${unit}`);
  };
  const whole = suites.flatMap((id) => unitsOf(id, null));
  const total = 8;
  const shards = Array.from({ length: total }, (unused, at) => suites.flatMap((id) => unitsOf(id, { index: at + 1, total, check: 'ci-suites' })));
  assert.deepEqual(shards.flat().sort(), [...whole].sort(), 'the 8 shards run the full plan\'s units, each once');
  const home = shards.findIndex((units) => units.some((unit) => unit.includes('fleet-publish-prereq-cache')));
  assert.notEqual(home, -1, 'the prereq cache file is in some shard');
  assert.deepEqual(shards[home].filter((unit) => !unit.includes('fleet-publish-prereq-cache')), [],
    `shard ${home + 1} runs the prereq cache file alone`);
});

// Plan §6 item 8: without --shard-plan (affected-plan's --run --shard) a shard packs the suite on its own, and each shard's load
// is what suiteShardSeconds says it is.
test('--run --shard 不带 --shard-plan：每片负载与 suiteShardSeconds 一致', async (t) => {
  const { root, dir, change } = candidateSelector(t);
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const files = names.map((name) => `scripts/ci/shard-plain-${name}.test.mjs`);
  for (const file of files) writeFileSync(path.join(root, file), `console.log('ran ${path.posix.basename(file)}');\n`);
  change('retrigger-counter', [{ cwd: '.', argv: ['node', '--test', ...files] }]);
  const table = Object.fromEntries(files.map((file, at) => [file, [100, 90, 40, 30, 20, 10][at]]));
  const temp = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-plain-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const tableFile = path.join(temp, 'ci-shard-seconds.json');
  writeFileSync(tableFile, JSON.stringify(table));
  const entry = await import(`${pathToFileURL(path.join(dir, 'ci-required-selection.mjs')).href}?t=${randomUUID()}`);
  const env = { RUNNER_TEMP: temp, CI_BASE_SHA: 'f'.repeat(40) };
  const total = 3;
  const { loads } = entry.suiteShardSeconds('retrigger-counter', { root, env, total, seconds: new Map(Object.entries(table)), untimed: 1 });
  for (let index = 1; index <= total; index += 1) {
    const ran = [];
    const status = entry.executeSuite('retrigger-counter', { root, env, log, known: {}, platform: 'linux', shard: { index, total }, shardSecondsFile: tableFile,
      spawn: (command, args) => { ran.push(...args.map((arg) => arg.replaceAll(path.sep, '/')).filter((arg) => files.includes(arg))); return { status: 0 }; },
      readReportFile: () => JSON.stringify({ type: 'summary', counts: {}, success: true }) });
    assert.equal(status, 0, `shard ${index}`);
    assert.equal(ran.reduce((sum, file) => sum + table[file], 0), loads[index - 1], `shard ${index} of ${total}: its load`);
  }
});

// Plan §6 item 9: --shard-plan is taken only as --run <suite> --shard i/n --shard-plan <check>; otherwise it exits 2, never ignored.
test('--shard-plan：缺值、以旗标作值、重复、写成 --shard-plan=、不与 --run 加 --shard 同用，都退出 2', (t) => {
  const empty = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-plan-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const cli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: 'true', CI_BASE_SHA: 'f'.repeat(40), GITHUB_EVENT_NAME: '', GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' } });
  const run = ['--run', 'retrigger-counter', '--root', empty];
  const bad = [
    [...run, '--shard', '1/2', '--shard-plan'],
    [...run, '--shard', '1/2', '--shard-plan', '--only-named'],
    [...run, '--shard', '1/2', '--shard-plan', 'ci-suites', '--shard-plan', 'ci-suites'],
    [...run, '--shard', '1/2', '--shard-plan=ci-suites'],
    ['--run-selected', 'ci-suites', '--root', empty, '--shard', '1/2', '--shard-plan', 'ci-suites'],
    [...run, '--shard-plan', 'ci-suites'],
    ['--run', '--shard-plan', 'ci-suites', '--root', empty, '--shard', '1/2'],
  ];
  for (const args of bad) {
    const result = cli(args);
    assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout + result.stderr, /--shard-plan/, args.join(' '));
  }
});
