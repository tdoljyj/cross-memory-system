// scripts/ci/affected-plan.mjs 的测试（PLAN-pr-to-merge-latency-20261202 §2 A1 选测规则 1–8、修前必红的用例、§3 K7a）。
// 规则用例通过 deps 注入替身；CLI 用例起真脚本的子进程验证输出形状；时钟清单用例建一个 git 夹具走真实计划器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { affectedPlan, hitsSelectAll, suitesFor, pack } from './affected-plan.mjs';
// parseArgs 经命名空间取：它在修前不导出，这样修前只红新用例，不拖垮同文件的老用例。
import * as affectedPlanModule from './affected-plan.mjs';
import { selectSuites as realSelectSuites, requiredCommands, commandArgv, filterCommand, readShardSeconds, SUITE_COMMANDS, SUITES } from './ci-required-selection.mjs';

const SRC = 'apps/clued-cloud/src/a.mjs';
const TEST_FILE = 'apps/clued-cloud/test/a.test.mjs';
const noSuites = () => ({ suites: [], reason: 'test' });
const oneSuite = (suite) => () => ({ suites: [suite], reason: 'test' });
const targetedPlan = (suite) => ({
  graphMs: 5,
  groups: [{ suite, files: [TEST_FILE], reasons: [] }],
  matches: [{ suite, file: TEST_FILE, chain: [SRC, TEST_FILE] }],
});

// 选测规则 7（只改文档、不在任何套件路径下）：计划为空，判绿。
test('只改 docs/x.md：mode=empty，parts 为空', async () => {
  const plan = await affectedPlan({ files: ['docs/x.md'], platform: 'linux', seconds: {}, deps: { selectSuites: noSuites } });
  assert.equal(plan.mode, 'empty');
  assert.deepEqual(plan.parts, []);
});

// 选测规则 1/2：改 clued-cloud 源文件，定向跑它反向闭包里的测试，不整跑套件。
test('改 apps/clued-cloud/src/a.mjs：mode=targeted，组的 files 不为 null', async () => {
  const ids = suitesFor([SRC], 'linux', realSelectSuites);
  assert.ok(ids.includes('clued-cloud'), '真实 SUITES 归属应含 clued-cloud，实际：' + ids.join(','));
  const deps = {
    selectSuites: realSelectSuites,
    planTargetedFiles: async (root, suite) => targetedPlan(suite),
  };
  const plan = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  assert.equal(plan.mode, 'targeted');
  const group = plan.groups.find((entry) => entry.files !== null);
  assert.ok(group, '定向组的 files 不为 null');
  assert.deepEqual(group.files, [TEST_FILE]);
  assert.ok(plan.parts.length > 0);
  assert.equal(plan.graphMs, 5);
});

// 计划器给的整跑组：reasons 非空即整跑，files 落为 null。
test('整跑组：reasons 非空时 files 为 null', async () => {
  const deps = {
    selectSuites: oneSuite('clued-cloud'),
    planTargetedFiles: async () => ({
      graphMs: 1,
      groups: [{ suite: 'clued-cloud', files: [TEST_FILE], reasons: ['x 的命令只能整条执行'] }],
      matches: [],
    }),
  };
  const plan = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  assert.equal(plan.mode, 'targeted');
  assert.deepEqual(plan.groups, [{ suite: 'clued-cloud', files: null, reasons: ['x 的命令只能整条执行'] }]);
});

// 选测规则 5：改到 SELECT_ALL 全局文件，全部套件整跑。
test('改 scripts/ci/ci-required-selection.mjs：mode=all，所有组 files === null', async () => {
  const file = 'scripts/ci/ci-required-selection.mjs';
  assert.equal(hitsSelectAll(file), true);
  assert.equal(hitsSelectAll('scripts/ci/affected-plan.mjs'), false);
  const plan = await affectedPlan({ files: [file], platform: 'linux', seconds: {}, deps: {} });
  assert.equal(plan.mode, 'all');
  assert.ok(plan.groups.length > 0);
  for (const group of plan.groups) assert.equal(group.files, null);
  assert.ok(plan.parts.length > 0);
});

// 选测规则 6：覆盖未确定时退回 selectSuites 整跑，不判空。
test('替身 plan 抛“覆盖未确定：x”：mode=fallback，groups 非空', async () => {
  const deps = {
    selectSuites: oneSuite('clued-cloud'),
    planTargetedFiles: async () => { throw new Error('覆盖未确定：x'); },
  };
  const plan = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  assert.equal(plan.mode, 'fallback');
  assert.ok(plan.groups.length > 0);
  for (const group of plan.groups) {
    assert.equal(group.files, null);
    assert.ok(group.reasons[0].startsWith('兜底：'), group.reasons[0]);
  }
  assert.ok(plan.parts.length > 0);
});

// 选测规则 6：计划器任意异常也得到非空计划（绝不判空、绝不跳过）。
test('替身 plan 抛任意错：结果非空', async () => {
  const deps = {
    selectSuites: oneSuite('clued-cloud'),
    planTargetedFiles: async () => { throw new Error('boom'); },
  };
  const plan = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  assert.notEqual(plan.mode, 'empty');
  assert.ok(plan.groups.length > 0 && plan.parts.length > 0);
});

// 转换后 groups 为空但套件非空：按 fallback 处理，绝不返回空计划。
test('定向计划为空组：退回 fallback，非空', async () => {
  const deps = {
    selectSuites: oneSuite('clued-cloud'),
    planTargetedFiles: async () => ({ graphMs: 1, groups: [{ suite: 'clued-cloud', files: [], reasons: [] }], matches: [] }),
  };
  const plan = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  assert.equal(plan.mode, 'fallback');
  assert.ok(plan.groups.length > 0 && plan.parts.length > 0);
  for (const group of plan.groups) assert.equal(group.files, null);
});

// 分份：份数 min(maxParts, ceil(总秒/300))；大量整跑组打满上限也不越界。
test('大量整跑组：linux 份数 ≤ 8，win32 份数 ≤ 4', async () => {
  const ids = Array.from({ length: 20 }, (unused, at) => 'suite-' + at);
  const groups = ids.map((suite) => ({ suite, files: ['t.test.mjs'], reasons: ['只能整条执行'] }));
  const deps = {
    selectSuites: () => ({ suites: ids, reason: 'test' }),
    planTargetedFiles: async () => ({ graphMs: 1, groups, matches: [] }),
  };
  const linux = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  assert.ok(linux.parts.length > 0 && linux.parts.length <= 8);
  const win = await affectedPlan({ files: [SRC], platform: 'win32', seconds: {}, deps });
  assert.ok(win.parts.length > 0 && win.parts.length <= 4);
  // 20 个整跑项 × 600 秒 = 12000 秒，ceil(12000/300)=40，被 maxParts=8 压住。
  assert.equal(pack(ids.map((suite) => ({ suite, files: null })), { seconds: {}, maxParts: 8 }).length, 8);
  assert.equal(pack(ids.map((suite) => ({ suite, files: null })), { seconds: {}, maxParts: 4 }).length, 4);
});

// 选中的每个文件至少一条 reasons：依赖边或套件规则。
test('每个入选文件都有 reasons', async () => {
  const deps = {
    selectSuites: oneSuite('clued-cloud'),
    planTargetedFiles: async (root, suite) => targetedPlan(suite),
  };
  const plan = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  const selected = new Set([SRC, ...plan.groups.flatMap((group) => group.files ?? [])]);
  assert.ok(selected.size >= 2);
  for (const file of selected) {
    assert.ok(plan.reasons.some((entry) => entry.file === file), file + ' 缺 reasons');
  }
  assert.ok(plan.reasons.some((entry) => entry.file === TEST_FILE && entry.why === '依赖边：' + SRC + ' -> ' + TEST_FILE));
  assert.ok(plan.reasons.some((entry) => entry.file === SRC && entry.why === '套件规则'));
});

// CLI：--files-from 命中 SELECT_ALL，stdout 一行 JSON，files 为 null 写 "*"。
test('CLI：--files-from 输出 mode=all 的一行 JSON', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'affected-plan-'));
  try {
    const list = path.join(dir, 'files.txt');
    writeFileSync(list, 'scripts/ci/ci-required-selection.mjs\n');
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'affected-plan.mjs');
    const out = execFileSync(process.execPath, [script, '--platform', 'linux', '--files-from', list], { encoding: 'utf8' }).trim();
    const line = out.split('\n').at(-1);
    const json = JSON.parse(line);
    assert.equal(json.mode, 'all');
    assert.ok(json.matrix.include.length > 0);
    for (const entry of json.matrix.include) {
      assert.equal(entry.files, '*');
      assert.equal(typeof entry.suite, 'string');
      assert.equal(typeof entry.part, 'number');
    }
    assert.ok(json.reasons.some((entry) => entry.file === 'scripts/ci/ci-required-selection.mjs'));
    assert.equal(typeof json.graphMs, 'number');
    console.log('CLI 输出：' + line);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --root：指定被计划的候选工作树（工作流里可信副本对候选树出计划）。
// 修前必红：parseArgs 未导出，也没有 --root 分支。
test('parseArgs：--root 解析为绝对路径，--platform 仍生效', () => {
  const options = affectedPlanModule.parseArgs(['--root', 'x', '--platform', 'win32']);
  assert.equal(options.root, path.resolve('x'));
  assert.equal(options.platform, 'win32');
});

// 不带 --root 时 root 为 null，main 再退回脚本所在的仓库根。
test('parseArgs：不带 --root 时 root 为 null', () => {
  const options = affectedPlanModule.parseArgs(['--platform', 'linux']);
  assert.equal(options.root, null);
  assert.equal(options.platform, 'linux');
});

// 回归：加了 --root 分支之后，未知参数仍抛“未知参数”。
test('parseArgs：未知参数仍抛“未知参数”', () => {
  assert.throws(() => affectedPlanModule.parseArgs(['--bogus']), /未知参数/);
});
// 上车门整跑分片超时（PLAN-affected-whole-suite-timeout-20261203 §四）：#1499 的改动清单（git diff --name-only 98d6cf78...HEAD，
// 55 个路径）命中 SELECT_ALL。用真实选择器、真实工作树和仓库里的秒数表出计划，预计秒数由本测试自己算，只用修前就有的导出：
// 每个非 every 命令取 accepts，没有就取整命令键；表里有取表值，没有取 30；带 shard 的项按该套件 n 片 LPT 后那片求和。
const PR_1499_FILES = [
  '.github/actions/ci-temporary-storage/coverage.json',
  '.github/workflows/clued-ci-usage-report.yml',
  '.github/workflows/clued-merge-executor.yml',
  '.github/workflows/clued-merge-slot-ci.yml',
  '.github/workflows/clued-work-admission-dispatch.yml',
  '.github/workflows/clued-work-admission-reverify.yml',
  '.github/workflows/clued-work-admission.yml',
  'apps/clued-cloud/tests/production-publisher-source.test.mjs',
  'apps/clued-cloud/tests/stage6-contract.test.mjs',
  'apps/clued-cloud/worker/generated/components.ts',
  'config/clued-components.json',
  'config/clued-mechanical-files.json',
  'docs/maintenance/production-publisher-admission.md',
  'scripts/ci/activity-conflict-caller.test.mjs',
  'scripts/ci/check-pinned-registries.mjs',
  'scripts/ci/check-pinned-registries.test.mjs',
  'scripts/ci/check-tests-covered.mjs',
  'scripts/ci/ci-base.test.mjs',
  'scripts/ci/ci-required-selection.mjs',
  'scripts/ci/ci-required-selection.test.mjs',
  'scripts/ci/ci-usage-report.mjs',
  'scripts/ci/ci-usage-report.test.mjs',
  'scripts/ci/clued-control-workflow-reconcile-source.test.mjs',
  'scripts/ci/clued-control-workflow-source.mjs',
  'scripts/ci/clued-control-workflow-source.test.mjs',
  'scripts/ci/clued-handover-external-source-check.mjs',
  'scripts/ci/clued-handover-external-source-check.test.mjs',
  'scripts/ci/clued-merge-executor.test.mjs',
  'scripts/ci/clued-merge-slot-ci.test.mjs',
  'scripts/ci/clued-source-only-workflow.test.mjs',
  'scripts/ci/clued-work-admission.test.mjs',
  'scripts/ci/component-version-integration.py',
  'scripts/ci/main-entry-legacy.json',
  'scripts/ci/merge-admission-clock-bootstrap.mjs',
  'scripts/ci/merge-admission-clock-bootstrap.test.mjs',
  'scripts/ci/merge-admission-four-sources.mjs',
  'scripts/ci/merge-admission-four-sources.test.mjs',
  'scripts/ci/merge-admission-native-activity.mjs',
  'scripts/ci/merge-admission-native-population.mjs',
  'scripts/ci/merge-admission-natural-frame.mjs',
  'scripts/ci/merge-admission-natural-frame.test.mjs',
  'scripts/ci/merge-admission-natural-intake.mjs',
  'scripts/ci/merge-admission-policy-file.test.mjs',
  'scripts/ci/merge-admission-r9-checkout-tree.test.mjs',
  'scripts/ci/merge-admission-r9-collector.mjs',
  'scripts/ci/merge-admission-r9-collector.test.mjs',
  'scripts/ci/merge-admission-r9-reregister.mjs',
  'scripts/ci/merge-admission-r9-reregister.test.mjs',
  'scripts/ci/merge-admission-r9-runtime-inputs.mjs',
  'scripts/ci/merge-admission-r9-source.json',
  'scripts/ci/merge-admission-source-producer.test.mjs',
  'scripts/ci/nonpush-seal-caller.test.mjs',
  'scripts/ci/test_validate_runner_budget_policy.py',
  'scripts/ci/validate_runner_budget_policy.py',
  'tests/test_ci_health.py',
];
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ESTIMATE_TABLE = readShardSeconds(path.join(ROOT, 'scripts/ci/ci-shard-seconds.json')).table;
const ESTIMATE_ENV = { ...process.env, CI_BASE_SHA: process.env.CI_BASE_SHA || 'base' };
const estimateUnits = new Map();
function suiteUnitSeconds(suite) {
  if (estimateUnits.has(suite)) return estimateUnits.get(suite);
  const report = path.join(os.tmpdir(), `${suite}-estimate-report.json`);
  const units = [];
  for (const command of requiredCommands(suite, ROOT, { env: ESTIMATE_ENV, report, log: () => {} })) {
    if (command.every) continue;
    const argv = commandArgv(command, { root: ROOT, base: ESTIMATE_ENV.CI_BASE_SHA, report, cwd: path.join(ROOT, command.cwd), seconds: ESTIMATE_TABLE });
    const { accepts } = filterCommand(command, argv, new Set());
    const keys = accepts.length > 0 ? accepts : [`${suite} (${command.cwd}) ${command.argv.join(' ')}`];
    for (const key of keys) units.push(ESTIMATE_TABLE.get(key) ?? 30);
  }
  estimateUnits.set(suite, units);
  return units;
}
const sum = (values) => values.reduce((total, value) => total + value, 0);
function entrySeconds(entry) {
  if (entry.files !== null) return sum(entry.files.map((file) => ESTIMATE_TABLE.get(file) ?? 30));
  const units = suiteUnitSeconds(entry.suite);
  if (!entry.shard) return sum(units);
  const [index, total] = entry.shard.split('/').map(Number);
  const loads = new Array(total).fill(0);
  for (const seconds of [...units].sort((a, b) => b - a)) {
    let lightest = 0;
    for (let at = 1; at < total; at += 1) if (loads[at] < loads[lightest]) lightest = at;
    loads[lightest] += seconds;
  }
  return loads[index - 1];
}
const pr1499Plans = new Map();
const pr1499Plan = (platform) => {
  if (!pr1499Plans.has(platform)) pr1499Plans.set(platform, affectedPlan({ files: PR_1499_FILES, platform, root: ROOT }));
  return pr1499Plans.get(platform);
};

// 用例 1：修前整跑项一律按 600 秒计重，最重的几个套件挤进同一份（linux 第 4 份 resident-node + admission-self-tests +
// production-schema）。每份预计秒数 ≤ 2 × max(300, 总秒/份数)。
for (const platform of ['linux', 'win32']) {
  test(`#1499 改动清单（${platform}）：每份预计秒数 ≤ 2 × max(300, 总秒/份数)`, async () => {
    assert.equal(PR_1499_FILES.length, 55);
    const plan = await pr1499Plan(platform);
    assert.equal(plan.mode, 'all');
    const loads = plan.parts.map((part) => sum(part.map(entrySeconds)));
    const limit = 2 * Math.max(300, sum(loads) / loads.length);
    const shown = plan.parts.map((part, at) => `第 ${at + 1} 份 ${loads[at]} 秒：`
      + part.map((entry) => entry.suite + (entry.shard ? '#' + entry.shard : '')).join(',')).join('\n');
    for (const load of loads) assert.ok(load <= limit, `上限 ${Math.round(limit)} 秒\n${shown}`);
  });
}

// 用例 2：超预算的整跑套件拆成多项 --shard i/n：production-schema 与 resident-node 各至少 2 项，同一套件片号 1..n 齐全不重复，
// 且不全在同一份。
test('#1499 改动清单（linux）：production-schema 与 resident-node 按 --shard 拆成多项，片号齐全且分在不同份', async () => {
  const plan = await pr1499Plan('linux');
  for (const suite of ['production-schema', 'resident-node']) {
    const entries = plan.parts.flatMap((part, at) => part.filter((entry) => entry.suite === suite).map((entry) => ({ ...entry, part: at })));
    assert.ok(entries.length >= 2, `${suite} 只有 ${entries.length} 项：${JSON.stringify(entries)}`);
    for (const entry of entries) {
      assert.equal(entry.files, null, `${suite} 是整跑项`);
      assert.match(String(entry.shard), /^[1-9]\d*\/[1-9]\d*$/, `${suite} 每项带 shard`);
    }
    const totals = new Set(entries.map((entry) => entry.shard.split('/')[1]));
    assert.equal(totals.size, 1, `${suite} 片数一致`);
    const total = Number([...totals][0]);
    const indexes = entries.map((entry) => Number(entry.shard.split('/')[0])).sort((a, b) => a - b);
    assert.deepEqual(indexes, Array.from({ length: total }, (unused, at) => at + 1), `${suite} 片号 1..${total} 齐全不重复`);
    assert.ok(new Set(entries.map((entry) => entry.part)).size > 1, `${suite} 不全在同一份`);
  }
});

// 40a31cc0 B 的 git 夹具：每个套件命令收集的目录里放一个测试，命令才都能展开（同 check-tests-covered.test.mjs cliCheckout）；
// files 是基准提交里另有的文件。返回 put、git 和工作树根；基准已提交并记为 origin/main。
function clockCheckout(t, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'affected-plan-clock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file, text = '') => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8' });
  for (const command of Object.values(SUITE_COMMANDS).flat()) {
    for (const arg of command.argv) {
      const dir = /^\{tests:(.+)\}$/.exec(arg)?.[1];
      if (dir) put(path.posix.join(command.cwd, dir, 'a.test.mjs'));
      if (arg === '{unit-tests}') {
        for (const script of ['select-tests.mjs', 'run-tests.mjs']) {
          put(path.posix.join(command.cwd, 'scripts', script), readFileSync(path.join(ROOT, 'apps/clued-cloud/scripts', script), 'utf8'));
        }
        put(path.posix.join(command.cwd, 'tests/u.test.mjs'));
      }
      if (arg === '{ci-script-tests}') put('scripts/ci/s.test.mjs');
    }
  }
  // 候选自己的选择器，不添套件（候选检出有 scripts/ci 时 candidateSuites 要读它）。
  put('scripts/ci/ci-required-selection.mjs', 'export const SUITE_COMMANDS = {};\n');
  for (const [file, text] of Object.entries(files)) put(file, text);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  return { root, put, git };
}

// 40a31cc0 B（PLAN-resident-flaky-selectall-20261205 §2 B）：删一个欠账测试必然删它的欠账清单行（清单只许减少）。
// 清单的一行只影响它点名的文件，这样的改动只选删掉的测试本身会选的套件，不整跑全部套件。修前：清单在 SELECT_ALL 里，mode=all。
test('删欠账测试并删它的清单行：不整跑，不选与它无关的套件', async (t) => {
  const gone = 'scripts/ci/retrigger-counter.test.mjs';
  const kept = 'scripts/ci/check-cron-budget.test.mjs';
  const { root, put, git } = clockCheckout(t, { [gone]: '', [kept]: '', 'config/test-clock-debt.txt': kept + '\n' + gone + '\n' });
  git('rm', '-q', gone);
  put('config/test-clock-debt.txt', kept + '\n');
  const files = [gone, 'config/test-clock-debt.txt'];
  const own = suitesFor([gone], 'linux', realSelectSuites);
  const plan = await affectedPlan({ files, platform: 'linux', root, seconds: {} });
  assert.notEqual(plan.mode, 'all', JSON.stringify(plan.groups));
  assert.equal(plan.mode, 'targeted', '真实计划器给出计划，不是异常兜底：' + JSON.stringify(plan.groups));
  assert.ok(plan.groups.length > 0, '绝不空计划');
  const extra = plan.groups.map((group) => group.suite).filter((suite) => !own.includes(suite));
  assert.deepEqual(extra, [], '只选删掉的测试本身会选的套件（' + own.join(', ') + '）');
  assert.ok(!plan.groups.some((group) => group.files?.includes(kept)), kept + ' 的清单行没动，不选');
});

// 40a31cc0 B：只删一个仍存在的 Windows 用例的清单行。清单不在任何 win32 套件的路径表里（clued-cloud 只在 linux），
// 但被点名的文件变严了，win32 也要按行定向选出它，不能判 empty。修前：suitesFor 为空即 empty，不调计划器。
test('只删 companion-qualify-evidence 的清单行：win32 计划选出 resident-node 里的这一个文件', async (t) => {
  const named = 'work/independent-ci-resident-v1/test/companion-qualify-evidence.test.mjs';
  const kept = 'work/independent-ci-resident-v1/test/companion-headless.test.mjs';
  const { root, put } = clockCheckout(t, { [named]: '', [kept]: '', 'config/test-clock-debt.txt': kept + '\n' + named + '\n' });
  put('config/test-clock-debt.txt', kept + '\n');
  const plan = await affectedPlan({ files: ['config/test-clock-debt.txt'], platform: 'win32', root, seconds: {} });
  assert.equal(plan.mode, 'targeted', JSON.stringify(plan.groups));
  assert.deepEqual(plan.groups, [{ suite: 'resident-node', files: [named], reasons: [] }]);
});

// 40a31cc0 B 返修：改动含时钟清单时，计划器出错就整跑本平台全部套件。按路径选中的套件不够：清单点名的测试可能在别的套件里
// （linux 上 clued-cloud 的 '**' 总能选中，同改别的文件时 win32 也选得出套件）。修前：只有 ids 为空才全选，其余只跑按路径选中的。
const everySuite = (platform) => [...new Set(Object.keys(SUITES).flatMap((check) => realSelectSuites(check, null, platform).suites))].sort();
for (const [label, files, platform] of [
  ['只改欠账清单，linux', ['config/test-clock-debt.txt'], 'linux'],
  ['欠账清单加一个 wrangler 文件，win32', ['config/test-clock-debt.txt', 'apps/clued-cloud/wrangler.jsonc'], 'win32'],
]) {
  test('时钟清单改动、计划器出错：整跑本平台全部套件（' + label + '）', async () => {
    const deps = { selectSuites: realSelectSuites, planTargetedFiles: async () => { throw new Error('boom'); } };
    const plan = await affectedPlan({ files, platform, seconds: {}, deps });
    assert.equal(plan.mode, 'fallback');
    assert.deepEqual(plan.groups.map((group) => group.suite).sort(), everySuite(platform));
    for (const group of plan.groups) assert.deepEqual([group.files, group.reasons], [null, ['兜底：boom']]);
  });
}

// 40a31cc0 B：只改清单、本平台选不出套件，计划器跑完没有用例（点名的文件在本平台没有测试）：判 empty，不整跑。
test('只改欠账清单、win32 计划器跑完无用例：mode=empty，不整跑', async () => {
  assert.deepEqual(suitesFor(['config/test-clock-debt.txt'], 'win32', realSelectSuites), []);
  const deps = {
    selectSuites: realSelectSuites,
    planTargetedFiles: async (root, suite) => ({ graphMs: 1, groups: [{ suite, files: [], reasons: [] }], matches: [] }),
  };
  const plan = await affectedPlan({ files: ['config/test-clock-debt.txt'], platform: 'win32', seconds: {}, deps });
  assert.equal(plan.mode, 'empty');
  assert.deepEqual(plan.groups, []);
  assert.deepEqual(plan.parts, []);
});

// Task 1857d234（PLAN-affected-plan-stdout-20261205）：CI 运行 47404597478 里 PR 落后 main、main 新增了套件点名的测试文件，
// 候选检出和候选清单都没有它，选择器对它打 ::notice；打进 stdout 后，工作流把整段 stdout 当计划 JSON 解析失败。
// 修前必红：候选树是最小 git 仓库，自带的选择器不列任何命令，于是可信清单点名的文件全都“从清单和检出同时移除”；
// 以子进程跑真脚本，stdout 必须整段是计划 JSON，诊断（含 ::notice）只进 stderr。
test('CLI：选择器对候选缺失文件的 ::notice 不进 stdout，stdout 整段是计划 JSON', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'affected-plan-stdout-'));
  try {
    const root = path.join(dir, 'candidate');
    const run = (args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    mkdirSync(path.join(root, 'scripts/ci'), { recursive: true });
    execFileSync('git', ['init', '-q', root]);
    writeFileSync(path.join(root, 'scripts/ci/ci-required-selection.mjs'), 'export const SUITE_COMMANDS = {};\nexport const SUITES = {};\n');
    run(['add', '-A']);
    run(['commit', '-q', '--no-verify', '-m', 'base']);
    run(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    mkdirSync(path.join(root, path.dirname(SRC)), { recursive: true });
    writeFileSync(path.join(root, SRC), 'export const a = 1;\n');
    run(['add', '-A']);
    run(['commit', '-q', '--no-verify', '-m', 'change']);
    const list = path.join(dir, 'files.txt');
    writeFileSync(list, SRC + '\n');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      !/^(GITHUB_|CI_|CLUED_CI_|CLUED_TRAIN_|CLUED_SHARD_)/.test(name) && name !== 'RUNNER_TEMP'));
    const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'affected-plan.mjs');
    const child = spawnSync(process.execPath, [script, '--platform', 'linux', '--root', root, '--files-from', list],
      { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr);
    // 场景确实触发了选择器的诊断，否则本例不证明任何事。
    assert.match(child.stdout + child.stderr, /::notice title=[^:]+::.+候选已从清单和检出同时移除/);
    let json;
    assert.doesNotThrow(() => { json = JSON.parse(child.stdout); }, `stdout 不是整段 JSON：\n${child.stdout.slice(0, 2000)}`);
    assert.ok(['targeted', 'fallback'].includes(json.mode), json.mode);
    assert.ok(json.matrix.include.length > 0);
    assert.doesNotMatch(child.stdout, /::notice/);
    assert.match(child.stderr, /::notice title=[^:]+::.+候选已从清单和检出同时移除/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Task cebb0699（方案 A）：上车门按实测秒数装份。外部秒数表由 --seconds-json 文件传入（形状同 CLUED_SHARD_SECONDS_JSON）；
// secondsFromFile 经命名空间取：它在修前不存在，这样修前只红新用例。
const MEASURED_FILES = Array.from({ length: 31 }, (_, at) => (at === 0 ? 'apps/clued-cloud/test/slow.test.mjs' : `apps/clued-cloud/test/f${at}.test.mjs`));
const measuredTable = () => Object.fromEntries(MEASURED_FILES.map((file, at) => [file, at === 0 ? 600 : 60]));
const measuredPlan = (suite) => ({ graphMs: 1, groups: [{ suite, files: [...MEASURED_FILES], reasons: [] }], matches: [] });

test('cebb0699 外部实测表：600 秒的文件单独占一份，各份实测秒数最大不超过平均的 1.5 倍', async () => {
  const dir = mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'affected-seconds-'));
  try {
    const file = path.join(dir, 'seconds.json');
    writeFileSync(file, JSON.stringify(measuredTable()));
    const loaded = affectedPlanModule.secondsFromFile(file);
    assert.ok(loaded.table, '读得到的实测表要返回表');
    const deps = { selectSuites: oneSuite('clued-cloud'), planTargetedFiles: async (root, suite) => measuredPlan(suite) };
    const plan = await affectedPlan({ files: [SRC], platform: 'win32', seconds: loaded.table, deps });
    const real = measuredTable();
    const sums = plan.parts.map((part) => part.flatMap((entry) => entry.files ?? []).reduce((sum, name) => sum + real[name], 0));
    const slowPart = plan.parts.find((part) => part.some((entry) => (entry.files ?? []).includes(MEASURED_FILES[0])));
    assert.deepEqual(slowPart.flatMap((entry) => entry.files), [MEASURED_FILES[0]], '600 秒的文件单独一份');
    const average = sums.reduce((a, b) => a + b, 0) / sums.length;
    assert.ok(Math.max(...sums) <= average * 1.5, `各份实测秒数 ${sums.join('/')}，最大超过平均 ${average} 的 1.5 倍`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cebb0699 实测表读不到或不合形状：退回仓库表，计划照常输出（护栏）', async () => {
  const dir = mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'affected-seconds-'));
  try {
    const bad = path.join(dir, 'bad.json');
    const empty = path.join(dir, 'empty.json');
    writeFileSync(bad, '{"a": "x"');
    writeFileSync(empty, '');
    for (const file of [path.join(dir, 'missing.json'), bad, empty]) {
      const loaded = affectedPlanModule.secondsFromFile?.(file) ?? { table: null };
      assert.equal(loaded.table, null, file);
      const deps = { selectSuites: oneSuite('clued-cloud'), planTargetedFiles: async (root, suite) => measuredPlan(suite) };
      const plan = await affectedPlan({ files: [SRC], platform: 'win32', seconds: loaded.table, deps });
      assert.equal(plan.mode, 'targeted');
      assert.ok(plan.parts.length > 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cebb0699 parseArgs 认 --seconds-json', () => {
  assert.equal(affectedPlanModule.parseArgs(['--platform', 'win32', '--seconds-json', 'x.json']).secondsJson, path.resolve('x.json'));
  assert.equal(affectedPlanModule.parseArgs(['--platform', 'win32']).secondsJson, null);
});
