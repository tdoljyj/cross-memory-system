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
import { captureOutput } from './test-output-capture.mjs';
import { latestShardSeconds } from './shard-seconds-latest.mjs';
import { selectSuites as realSelectSuites, requiredCommands, commandArgv, filterCommand, readShardSeconds, SUITE_COMMANDS, SUITES } from './ci-required-selection.mjs';
import { cloudAppPath } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡

const SRC = 'apps/whimwren-cloud/src/a.mjs';
const TEST_FILE = 'apps/whimwren-cloud/test/a.test.mjs';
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

// 选测规则 1/2：改 whimwren-cloud 源文件，定向跑它反向闭包里的测试，不整跑套件。
test('改 apps/whimwren-cloud/src/a.mjs：mode=targeted，组的 files 不为 null', async () => {
  const ids = suitesFor([SRC], 'linux', realSelectSuites);
  assert.ok(ids.includes('whimwren-cloud'), '真实 SUITES 归属应含 whimwren-cloud，实际：' + ids.join(','));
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
    selectSuites: oneSuite('whimwren-cloud'),
    planTargetedFiles: async () => ({
      graphMs: 1,
      groups: [{ suite: 'whimwren-cloud', files: [TEST_FILE], reasons: ['x 的命令只能整条执行'] }],
      matches: [],
    }),
  };
  const plan = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  assert.equal(plan.mode, 'targeted');
  assert.deepEqual(plan.groups, [{ suite: 'whimwren-cloud', files: null, reasons: ['x 的命令只能整条执行'] }]);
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
    selectSuites: oneSuite('whimwren-cloud'),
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
    selectSuites: oneSuite('whimwren-cloud'),
    planTargetedFiles: async () => { throw new Error('boom'); },
  };
  const plan = await affectedPlan({ files: [SRC], platform: 'linux', seconds: {}, deps });
  assert.notEqual(plan.mode, 'empty');
  assert.ok(plan.groups.length > 0 && plan.parts.length > 0);
});

// 转换后 groups 为空但套件非空：按 fallback 处理，绝不返回空计划。
test('定向计划为空组：退回 fallback，非空', async () => {
  const deps = {
    selectSuites: oneSuite('whimwren-cloud'),
    planTargetedFiles: async () => ({ graphMs: 1, groups: [{ suite: 'whimwren-cloud', files: [], reasons: [] }], matches: [] }),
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
    selectSuites: oneSuite('whimwren-cloud'),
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
  '.github/workflows/whimwren-ci-usage-report.yml',
  '.github/workflows/whimwren-merge-executor.yml',
  '.github/workflows/whimwren-merge-slot-ci.yml',
  '.github/workflows/whimwren-work-admission-dispatch.yml',
  '.github/workflows/whimwren-work-admission-reverify.yml',
  '.github/workflows/whimwren-work-admission.yml',
  'apps/whimwren-cloud/tests/production-publisher-source.test.mjs',
  'apps/whimwren-cloud/tests/stage6-contract.test.mjs',
  'apps/whimwren-cloud/worker/generated/components.ts',
  'config/whimwren-components.json',
  'config/whimwren-mechanical-files.json',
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
  'scripts/ci/whimwren-control-workflow-reconcile-source.test.mjs',
  'scripts/ci/whimwren-control-workflow-source.mjs',
  'scripts/ci/whimwren-control-workflow-source.test.mjs',
  'scripts/ci/whimwren-handover-external-source-check.mjs',
  'scripts/ci/whimwren-handover-external-source-check.test.mjs',
  'scripts/ci/whimwren-merge-executor.test.mjs',
  'scripts/ci/whimwren-merge-slot-ci.test.mjs',
  'scripts/ci/whimwren-source-only-workflow.test.mjs',
  'scripts/ci/whimwren-work-admission.test.mjs',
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
  // 核数定为托管分份机的 4 核（任务 33670baf：墙钟按并发数算，不随跑测试的机器变）。
  if (!pr1499Plans.has(platform)) pr1499Plans.set(platform, affectedPlan({ files: PR_1499_FILES, platform, root: ROOT, cores: 4 }));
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

// 用例 2：超预算的整跑套件拆成多项 --shard i/n，同一套件片号 1..n 齐全不重复，且不全在同一份。任务 33670baf 起按墙钟判断拆不拆：
// 不拆时整跑墙钟超过最慢份的套件必须拆（#1499 里是 production-schema，单跑约 1100 秒）；resident-node 单跑墙钟约 260 秒、
// 不超过最慢份，拆了最慢份也不会变快，不再要求拆。
test('#1499 改动清单（linux）：整跑墙钟超过最慢份的套件按 --shard 拆成多项，片号齐全且分在不同份', async () => {
  const plan = await pr1499Plan('linux');
  const options = { root: ROOT, cores: 4, platform: 'linux', env: { ...process.env, CI_BASE_SHA: 'base' },
    seconds: readShardSeconds(path.join(ROOT, 'scripts/ci/ci-shard-seconds.json')).table };
  const slowest = Math.max(...plan.partSeconds);
  const wholes = [...new Set(plan.parts.flat().filter((entry) => entry.files === null).map((entry) => entry.suite))];
  const over = wholes.filter((suite) => affectedPlanModule.partWallSeconds([[{ suite, files: null }]], options)[0] > slowest);
  assert.ok(over.includes('production-schema'), `production-schema 不拆的墙钟应超过最慢份 ${slowest} 秒；超过的：${over.join(',')}`);
  for (const suite of over) {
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
          put(path.posix.join(command.cwd, 'scripts', script), readFileSync(cloudAppPath(ROOT, 'scripts', script), 'utf8'));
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

// 40a31cc0 B：只删一个仍存在的 Windows 用例的清单行。清单不在任何 win32 套件的路径表里（whimwren-cloud 只在 linux），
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
// （linux 上 whimwren-cloud 的 '**' 总能选中，同改别的文件时 win32 也选得出套件）。修前：只有 ids 为空才全选，其余只跑按路径选中的。
const everySuite = (platform) => [...new Set(Object.keys(SUITES).flatMap((check) => realSelectSuites(check, null, platform).suites))].sort();
for (const [label, files, platform] of [
  ['只改欠账清单，linux', ['config/test-clock-debt.txt'], 'linux'],
  ['欠账清单加一个 wrangler 文件，win32', ['config/test-clock-debt.txt', 'apps/whimwren-cloud/wrangler.jsonc'], 'win32'],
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
      !/^(GITHUB_|CI_|WHIMWREN_CI_|WHIMWREN_TRAIN_|WHIMWREN_SHARD_)/.test(name) && name !== 'RUNNER_TEMP'));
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

// Task cebb0699（方案 A）：上车门按实测秒数装份。外部秒数表由 --seconds-json 文件传入（形状同 WHIMWREN_SHARD_SECONDS_JSON）；
// secondsFromFile 经命名空间取：它在修前不存在，这样修前只红新用例。
const MEASURED_FILES = Array.from({ length: 31 }, (_, at) => (at === 0 ? 'apps/whimwren-cloud/test/slow.test.mjs' : `apps/whimwren-cloud/test/f${at}.test.mjs`));
const measuredTable = () => Object.fromEntries(MEASURED_FILES.map((file, at) => [file, at === 0 ? 600 : 60]));
const measuredPlan = (suite) => ({ graphMs: 1, groups: [{ suite, files: [...MEASURED_FILES], reasons: [] }], matches: [] });

// 任务 33670baf 起各份按墙钟量（同一条 node --test 命令里文件并发跑），核数定为托管分份机的 4 核：600 秒的文件是下限，
// 其余各份的墙钟都不超过它所在的那份。
test('cebb0699 外部实测表：600 秒的文件单独占一份，其余各份墙钟不超过这一份', async () => {
  const dir = mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'affected-seconds-'));
  try {
    const file = path.join(dir, 'seconds.json');
    writeFileSync(file, JSON.stringify(measuredTable()));
    const loaded = affectedPlanModule.secondsFromFile(file);
    assert.ok(loaded.table, '读得到的实测表要返回表');
    const deps = { selectSuites: oneSuite('whimwren-cloud'), planTargetedFiles: async (root, suite) => measuredPlan(suite) };
    const plan = await affectedPlan({ files: [SRC], platform: 'win32', seconds: loaded.table, cores: 4, deps });
    const walls = affectedPlanModule.partWallSeconds(plan.parts, { seconds: measuredTable(), root: ROOT, cores: 4, platform: 'win32' });
    const slowAt = plan.parts.findIndex((part) => part.some((entry) => (entry.files ?? []).includes(MEASURED_FILES[0])));
    assert.deepEqual(plan.parts[slowAt].flatMap((entry) => entry.files), [MEASURED_FILES[0]], '600 秒的文件单独一份');
    assert.ok(plan.parts.length > 1, '其余文件另成份');
    assert.ok(Math.max(...walls) <= walls[slowAt], `各份墙钟 ${walls.map(Math.round).join('/')}，有份超过 600 秒文件那一份`);
    assert.deepEqual(plan.parts.flat().flatMap((entry) => entry.files).sort(), [...MEASURED_FILES].sort(), '每个文件恰好一次');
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
      const deps = { selectSuites: oneSuite('whimwren-cloud'), planTargetedFiles: async (root, suite) => measuredPlan(suite) };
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

// ---- 任务 33670baf（PLAN-33670baf-shard-critical-path-20261211）修前必红用例 2–4 ----
// 新导出经命名空间取（partWallSeconds 修前不存在），修前只红这几例。

// 用例 2（块 A）：计划端把它装份用的实测表交出去，两种分份作业的 Run 步用同一张表（WHIMWREN_SHARD_SECONDS_JSON）分片。
test('33670baf 两种分份作业的 Run 步从 affected-plan 的输出拿秒数表，计划 JSON 交出所用的实测表', () => {
  const text = readFileSync(path.join(ROOT, '.github/workflows/whimwren-boarding.yml'), 'utf8');
  const jobs = new Map();
  const heads = [...text.matchAll(/^ {2}([a-z][a-z0-9-]*):\r?\n/gm)];
  heads.forEach((head, at) => jobs.set(head[1], text.slice(head.index, heads[at + 1]?.index ?? text.length)));
  const planJob = jobs.get('affected-plan');
  for (const name of ['linux', 'windows']) {
    assert.match(planJob, new RegExp(`\\n {6}${name}_seconds: \\$\\{\\{ steps\\.plan\\.outputs\\.${name}_seconds \\}\\}\\r?\\n`), `affected-plan 的 outputs 缺 ${name}_seconds`);
  }
  assert.match(planJob, /name \+ "_seconds="/, 'emit 没写出 <平台>_seconds');
  for (const [job, name] of [['affected-part', 'linux'], ['affected-part-windows', 'windows']]) {
    const run = jobs.get(job).split(/\n {6}- name: /).find((step) => step.startsWith('Run the affected files'));
    assert.ok(run, `${job} 没有 Run the affected files 步`);
    assert.match(run, new RegExp(`\\n {10}WHIMWREN_SHARD_SECONDS_JSON: \\$\\{\\{ needs\\.affected-plan\\.outputs\\.${name}_seconds \\}\\}\\r?\\n`),
      `${job} 的 Run 步没从 affected-plan 的输出设 WHIMWREN_SHARD_SECONDS_JSON`);
  }
  // 计划 JSON 的 seconds：用了实测表就是那张表，用仓库表就是 null（执行端拿到空值，同样退回仓库表）。
  const dir = mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'affected-seconds-out-'));
  try {
    const list = path.join(dir, 'files.txt');
    const measured = path.join(dir, 'seconds.json');
    writeFileSync(list, '');
    const table = { 'scripts/ci/retrigger-counter.test.mjs': 7, 'scripts/ci/affected-plan.test.mjs': 11 };
    writeFileSync(measured, JSON.stringify(table));
    const script = path.join(ROOT, 'scripts/ci/affected-plan.mjs');
    const run = (...extra) => {
      const child = spawnSync(process.execPath, [script, '--platform', 'win32', '--files-from', list, ...extra], { encoding: 'utf8' });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    assert.deepEqual(run('--seconds-json', measured).seconds, table);
    assert.equal(run().seconds, null);
    writeFileSync(measured, '');
    assert.equal(run('--seconds-json', measured).seconds, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #1660 那次 Windows 实测表（675 键，摘要 f19584f6f700，shard-seconds-latest 取自 staging 运行 48739612040 及之前）里，
// 这 9 个整跑套件用到的 220 个键。
const under = (prefix, names) => Object.fromEntries(Object.entries(names).map(([name, value]) => [`${prefix}${name}.test.mjs`, value]));
const SECONDS_1660_WIN = {
  ...under('work/independent-ci-resident-v1/rollout/test/', {
    'fleet-accept-generation-order': 1, 'fleet-accept-seal': 115, 'fleet-accept': 1, 'fleet-ci-reinstall': 85,
    'fleet-debug-install': 128, 'fleet-delivery-evidence': 1, 'fleet-delivery-kit': 1, 'fleet-delivery-windows': 50,
    'fleet-fetch': 5, 'fleet-lock-evidence': 2, 'fleet-maintenance-refusal': 3, 'fleet-package-label': 6,
    'fleet-package-version': 4, 'fleet-publish-network': 1, 'fleet-release-admission': 4, 'fleet-self-pull': 193,
    'fleet-upgrade': 65, precheck: 12, rollout: 1,
  }),
  ...under('work/independent-ci-resident-v1/test/', {
    'c-rules-reporter': 1, 'clock-lock': 1, 'companion-alerts-heartbeat': 2, 'companion-heartbeat': 1,
    'companion-instance-lock': 1, 'companion-k3-behavior': 72, 'companion-qualify-evidence': 10,
    'companion-run-ignores-constraints': 13, 'companion-token': 15, 'drill-fresh-checkout': 5, 'drill-guest-probe': 59,
    'drill-kit-host-tools': 1, 'drill-r10-companion-evidence': 9, 'drill-r12-queued-evidence': 14,
    'drill-r13-a2-verify': 13, 'drill-r13-a8-m5': 31, 'drill-r4-defects': 11, 'drill-r9-entry': 20,
    'drill-r9-followup': 12, 'drill-server-stand-in': 45, 'drill-server-sync': 38, 'drill-vm-finalize-accept': 32,
    'drill-vm-part2': 140, 'drill-vm-part3': 117, 'drill-vm-part4': 190, 'env-failure': 1, 'first-install-chain': 59,
    'first-install-host-pwsh': 2, 'first-install-node-key-flow': 3, 'first-install-r5-defects': 20,
    'first-install-r5-host-prep': 15, 'first-install-r5-launcher': 46, 'first-install-r5-node-key': 1,
    'first-install-state-parent': 16, 'first-install-switch': 16, 'fleet-facts-wiring': 6, 'fleet-facts': 8,
    'fleet-node-children-1': 3, 'fleet-node-children-2': 123, 'fleet-node-children-3': 59,
    'fleet-node-children': 1, 'fleet-node-powershell': 104, 'fleet-wsl-capacity': 1, 'install-progress': 10,
    'instance-lock': 1, 'intake-pause': 2, 'launcher-verify-not-passed': 19, 'linux-quiescence-deadline': 1,
    'linux-quiescence-jobs': 1, 'm5b-import-argv': 2, 'm5b-reinstall-regressions': 4, mailbox: 1,
    'multi-duty-contract': 1, 'native-child': 19, 'no-notifications': 1, 'node-identity': 1, 'offline-drill': 1,
    'old-path-freeze-plane': 1, 'old-path-heartbeat': 1, 'old-path-no-publish': 1, 'old-path-structure': 1,
    'package-ps1-ascii': 5, package: 7, 'panel-dispatch': 1, 'pool-alert': 1, 'preserved-install-diagnostics': 15,
    'production-root-guard': 5, 'ps-comma-return-callers': 9, 'publication-recovery': 1,
    'receipts-segment': 1, 'relay-parent-acl': 5, 'renewal-key-check': 1, 'resident-start-lock': 3,
    'retention-alert-config': 1, retention: 1, 'roles-public': 1, 'runner-slot': 10, 'scope-isolation-guard': 1,
    'secret-fingerprint': 1, selfcheck: 1, 'service-logon-grant': 1, 'service-main-pause-wiring': 1,
    'sign-qualification': 1, status: 3, 'stop-request': 1, 'supervisor-instance': 1, 'upgrade-mailbox': 1,
    'verify-state-files-have-writers': 1, 'verify-verdict': 1, 'wsl-client': 1,
  }),
  ...under('work/actions-hosted-migration/independent-ci-v1/test/', {
    'batch-claim-rewrite': 1, 'batch-route-startup': 1, 'ci-connection-install': 62, 'ci-connection-parity': 1,
    'ci-connection-source-guard': 1, 'ci-connection-upgrade': 4, 'ci-connection': 2, 'ci-scan-start-bridge': 1,
    'claim-assist-native': 1, 'clock-lock': 2, 'clock-skew': 1, 'formal-fixed-role-gitleaks-successor': 1,
    'formal-fixed-role-policy-v3-size': 1, 'formal-gitleaks-v3-required-history': 1, 'formal-trivy-cache-network': 1,
    'formal-trivy-cache-reclaim': 1, 'formal-trivy-scan-start-window': 1, 'frozen-production-port': 2,
    'github-budget': 1, 'github-read-retry': 1, github: 1, 'issuer-refs-transient': 3, 'job-v3': 1,
    'linux-worker-final-admission': 1, 'native-claim-observation-retry': 1, 'native-guarded-publication': 1,
    'native-publisher-entry-wiring': 1, 'native-revocation-record': 1, 'native-revocation-stage': 1, 'pr-a-review': 1,
    'pr-lifecycle-static': 1, 'protected-job-bridge-v2': 1, 'provenance-v1': 1, 'publisher-adopt-copy': 1,
    'pure-v2-csharp': 2, queue: 1, 'relay-diagnostic': 1, 'relay-machine-wsl': 1, 'relay-roundtrip-opt': 22,
    'resident-v2-admission': 1, 'resident-v2-bridge': 21, 'resident-v2-build-bundle': 2, 'resident-v2-closure': 1,
    'resident-v2-contracts': 1, 'resident-v2-entry-runtime-reasons': 1, 'resident-v2-github-readback': 1,
    'resident-v2-node-profile': 3, 'resident-v2-prep-budget': 3, 'resident-v2-publishers': 2,
    'resident-v2-quota-phase1': 1, 'resident-v2-stage': 7, 'role-probe-watch': 1, 's-not-h': 1,
    'scan-publish-merge-slot': 2, 'scan-result-cache': 1, 'scan-start-native-port': 1,
    'stage1-settled-merged-outcome': 1, 'stale-facts-production-wiring': 1, 'stale-facts-publish': 1,
    'state-retention': 1, 'train-facts': 1, 'train-hosted-entry': 8, 'train-landing-e2e': 3, 'train-landing': 2,
    'train-large-pr-progress': 16, 'train-parallel-bisect': 1, 'train-rehearsal': 1, 'train-rules': 1, 'train-run': 1,
    'train-single-green': 1, 'train-strict-front': 2, 'train-strict': 1, 'train-sweep-proof-same-ms': 1,
    'train-sweep': 5, 'trusted-workflow-pins': 2,
  }),
  ...under('apps/whimwren-cloud/tests/', {
    'ci-connection-renew-splice': 14, 'fleet-installer-windows-db': 16, 'fleet-node-contract-db': 11,
    'fleet-previous-contract-db': 338, 'pg-cluster-pgctl-db': 6, 'resource-center-daily-install': 3,
  }),
  ...under('scripts/ci/', {
    allocation: 1, 'check-powershell-count': 1, 'ci-required-selection-budget': 3,
    'ci-required-selection-candidate': 18, 'ci-required-selection-flaky': 35, 'ci-required-selection-lanes': 5,
    'ci-required-selection-timeout': 82, 'ci-required-selection-toolchain': 1, 'ci-required-selection': 244,
    'whimwren-independent-supervisor': 2, 'whimwren-merge-slot-ci': 5, 'whimwren-production-release-rollback-cancel': 1,
    'whimwren-release-door': 1, 'whimwren-tree-reuse': 1, 'whimwren-work-admission': 27, 'local-verify-concurrency': 44,
    'local-verify': 11, 'merge-admission-policy-file': 1, 'merge-admission-policy': 11, 'targeted-remote': 7,
  }),
  ...under('scripts/runner/', {
    'whimwren-runner-hook-loader': 1, 'whimwren-runner-job-started': 22, 'install-hook-loader': 1, 'qualify-work-handover': 4,
  }),
  'offline-drill (work/independent-ci-resident-v1) node drill/offline-drill.mjs': 1,
  'powershell-count (.) node scripts/ci/check-powershell-count.mjs': 1,
  'resident-python (work/independent-ci-resident-v1) python -I -B -m unittest discover -s rollout/test -p test_*.py': 23,
  'resident-python (work/independent-ci-resident-v1) python -I -B -m unittest discover -s test -p test_*.py': 62,
  'source-v2-python (.) python -I -B -m unittest discover -s work/actions-hosted-migration/independent-ci-v1/test -p test_*.py': 7,
};
const SUITES_1660_WIN = ['resident-node', 'selection', 'fleet-contract', 'offline-drill', 'source-v2-node', 'admission-self-tests',
  'resident-python', 'source-v2-python', 'powershell-count'];
// #1660（运行 48744994384）affected-plan 实际给出的 Windows 四份。
const PLAN_1660_WIN = [
  [{ suite: 'resident-node', files: null, shard: '1/4' }, { suite: 'selection', files: null, shard: '1/2' },
    { suite: 'fleet-contract', files: null, shard: '2/2' }, { suite: 'offline-drill', files: null }],
  [{ suite: 'resident-node', files: null, shard: '2/4' }, { suite: 'source-v2-node', files: null }, { suite: 'admission-self-tests', files: null }],
  [{ suite: 'resident-node', files: null, shard: '3/4' }, { suite: 'selection', files: null, shard: '2/2' }, { suite: 'resident-python', files: null },
    { suite: 'source-v2-python', files: null }, { suite: 'powershell-count', files: null }],
  [{ suite: 'resident-node', files: null, shard: '4/4' }, { suite: 'fleet-contract', files: null, shard: '1/2' }],
];
// 托管机 4 核（ubuntu-24.04、windows-2025），计划与分份作业同核数。
const HOSTED_CORES = 4;
// #1660 那次的测试文件清单：按表里的文件和这些套件命令点名的文件建一个只有空文件的目录当 root。不用仓库现状，
// 否则整跑套件里每新增一个测试文件（按 30 秒计）都改变对照值，#1660 原计划的比值会掉到 1.25 以下。
function inventory1660() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'affected-plan-1660-'));
  process.on('exit', () => rmSync(root, { recursive: true, force: true }));
  const named = SUITES_1660_WIN.flatMap((suite) => SUITE_COMMANDS[suite])
    .flatMap(({ cwd, argv }) => argv.filter((arg) => arg.endsWith('.mjs') && !arg.startsWith('-')).map((arg) => path.posix.join(cwd, arg)));
  for (const file of new Set([...Object.keys(SECONDS_1660_WIN).filter((key) => !/\s/.test(key)), ...named])) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), '');
  }
  // 候选自己的选择器，不添套件（同 clockCheckout）。
  writeFileSync(path.join(root, 'scripts/ci/ci-required-selection.mjs'), 'export const SUITE_COMMANDS = {};\n');
  return root;
}
const ROOT_1660 = inventory1660();
const wallOptions = (seconds) => ({ seconds, root: ROOT_1660, cores: HOSTED_CORES, platform: 'win32', env: { ...process.env, CI_BASE_SHA: 'base' } });
const spread = (loads) => Math.max(...loads) / (loads.reduce((sum, load) => sum + load, 0) / loads.length);

// 用例 3（块 B）：按墙钟装份，#1660 的输入下最慢份不超过平均份的 1.25 倍；#1660 实际的四份按墙钟算超过 1.25（用例分得出新旧模型）。
test('33670baf 墙钟均衡：#1660 的 Windows 输入装出的最慢份 / 平均份不超过 1.25，原计划超过', () => {
  const partWallSeconds = affectedPlanModule.partWallSeconds;
  assert.equal(typeof partWallSeconds, 'function', 'affected-plan.mjs 没导出 partWallSeconds（按墙钟评估各份）');
  const items = SUITES_1660_WIN.map((suite) => ({ suite, files: null }));
  const { parts, loads } = affectedPlanModule.packWithLoads(items, { ...wallOptions(SECONDS_1660_WIN), maxParts: 4 });
  assert.equal(parts.length, 4);
  assert.deepEqual(loads, partWallSeconds(parts, wallOptions(SECONDS_1660_WIN)), 'loads 就是按墙钟评估的各份秒数');
  assert.ok(spread(loads) <= 1.25, `新模型各份 ${loads.map(Math.round).join('/')}，最慢 / 平均 ${spread(loads).toFixed(2)}`);
  const old = partWallSeconds(PLAN_1660_WIN, wallOptions(SECONDS_1660_WIN));
  assert.ok(spread(old) > 1.25, `#1660 原计划按墙钟 ${old.map(Math.round).join('/')}，最慢 / 平均 ${spread(old).toFixed(2)}`);
  // 每个套件的每一片各跑一次，整套不重不漏。
  const shards = new Map();
  for (const entry of parts.flat()) {
    assert.equal(entry.files, null);
    shards.set(entry.suite, [...(shards.get(entry.suite) ?? []), entry.shard ?? '1/1']);
  }
  assert.deepEqual([...shards.keys()].sort(), [...SUITES_1660_WIN].sort());
  for (const [suite, list] of shards) {
    const total = Number(list[0].split('/')[1]);
    assert.deepEqual(list.sort(), Array.from({ length: total }, (_, at) => `${at + 1}/${total}`).sort(), suite);
  }
});

// 用例 4（块 B2）：装依赖开销从实测运行读，读不到才用兜底中位数。从模拟的最近一次全绿运行一路走到规划：
// 作业列表里四个分份作业的 "Install the application dependencies the selected suites need" 步，三个真装了 apps/whimwren-cloud
// （日志有 ci-deps 的 installed 行），用时 25、30、41 秒；第四个那步什么都没装（2 秒，不是装依赖的样本）。
// shard-seconds-latest 产出的表里 install apps/whimwren-cloud 是中位数 30；经工作流同一条路（写成文件、--seconds-json、
// secondsFromFile）交给 affectedPlan，含 fleet-contract 的份按 30 秒计装依赖，分份随之变化（兜底 131 秒时分两份，实测 30 秒时一份）。
test('33670baf 装依赖秒数接实测：jobs 里 Install 步的用时 → shard-seconds-latest 的 install 键 → affected-plan 分份随之变', async (t) => {
  const partWallSeconds = affectedPlanModule.partWallSeconds;
  assert.equal(typeof partWallSeconds, 'function', 'affected-plan.mjs 没导出 partWallSeconds（按墙钟评估各份）');
  const fleetFile = 'apps/whimwren-cloud/tests/fleet-node-contract-db.test.mjs';
  const plainFile = 'scripts/ci/retrigger-counter.test.mjs';
  const INSTALL_STEP = 'Install the application dependencies the selected suites need';
  const at = (base, seconds) => new Date(Date.parse(base) + seconds * 1000).toISOString();
  const START = '2026-12-10T02:00:05Z';
  const job = (id, installSeconds) => ({ id, name: `ci-suites-windows-shard-${id}`, conclusion: 'success', steps: [
    { name: 'Select suites', conclusion: 'success', started_at: '2026-12-10T02:00:00Z', completed_at: START },
    { name: INSTALL_STEP, conclusion: 'success', started_at: START, completed_at: at(START, installSeconds) },
    { name: 'Select and run the suites declared for Windows', conclusion: 'success', started_at: at(START, installSeconds), completed_at: at(START, 600) },
  ] });
  const installed = '2026-12-10T02:00:20.0000000Z ci-deps: installed D:\\a\\whimwren\\whimwren\\candidate\\apps\\whimwren-cloud offline from the dependency store (whimwren-cloud)\n';
  const timed = `2026-12-10T02:05:00.0000000Z ci-suites: file-seconds {"${fleetFile}":100,"${plainFile}":100} metronome null\n`;
  const nothing = '2026-12-10T02:00:06.0000000Z No selected suite needs application dependencies; nothing installed.\n';
  const runs = '/actions/workflows/whimwren-required-tests-windows.yml/runs?';
  const routes = [
    [runs, { workflow_runs: [{ id: 300, created_at: '2026-12-10T02:00:00Z' }] }],
    ['/actions/runs/300/jobs', { jobs: [job(1, 25), job(2, 41), job(3, 30), job(4, 2)] }],
    ['/actions/jobs/1/logs', installed + timed], ['/actions/jobs/2/logs', installed + timed],
    ['/actions/jobs/3/logs', installed + timed], ['/actions/jobs/4/logs', nothing + timed],
  ];
  const fetchImpl = async (url) => {
    const hit = routes.find(([needle]) => String(url).includes(needle));
    if (!hit) throw new Error(`unexpected request: ${url}`);
    const body = typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]);
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  };
  const { table, reason } = await latestShardSeconds({ repo: 'whimwren/whimwren', workflow: 'whimwren-required-tests-windows.yml', token: 't',
    fetchImpl, baseTable: {}, log: () => {} });
  assert.ok(table, reason);
  assert.equal(table['install apps/whimwren-cloud'], 30,
    `shard-seconds-latest 的表应有 install apps/whimwren-cloud = 三次真装 25/30/41 秒的中位数 30（没装的那步不算），实际表：${JSON.stringify(table)}`);

  // 工作流同一条路：place 的 shard_seconds 输出写成文件，affected-plan --seconds-json 经 secondsFromFile 读回。
  const dir = mkdtempSync(path.join(os.tmpdir(), 'affected-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'seconds-windows.json');
  writeFileSync(file, JSON.stringify(table));
  const loaded = affectedPlanModule.secondsFromFile(file);
  assert.ok(loaded.table, loaded.reason);
  const deps = {
    selectSuites: () => ({ suites: ['fleet-contract', 'retrigger-counter'], reason: 'test' }),
    planTargetedFiles: async () => ({ graphMs: 0, matches: [],
      groups: [{ suite: 'fleet-contract', files: [fleetFile], reasons: [] }, { suite: 'retrigger-counter', files: [plainFile], reasons: [] }] }),
  };
  const planWith = (seconds) => affectedPlan({ files: [fleetFile, plainFile], platform: 'win32', seconds, cores: HOSTED_CORES, deps });
  const measured = await planWith(loaded.table);
  const withoutInstall = new Map([...loaded.table].filter(([key]) => !key.startsWith('install ')));
  const fallback = await planWith(withoutInstall);
  const sum = (loads) => loads.reduce((total, load) => total + load, 0);
  // 读不到实测键时按 Windows 兜底 131 秒：102 + 102 + 131 = 335 秒超过一份 300 秒，分两份；实测 30 秒时 234 秒，一份装下。
  assert.equal(fallback.parts.length, 2, `兜底时各份 ${fallback.partSeconds.join('/')}`);
  assert.equal(measured.parts.length, 1, `按实测装依赖 30 秒应一份装下，实际各份 ${measured.partSeconds.join('/')}`);
  assert.equal(sum(fallback.partSeconds) - sum(measured.partSeconds), 131 - 30, '两种计划只差装依赖的秒数（兜底 131 换成实测 30）');
  const [withDeps, without] = partWallSeconds([[{ suite: 'fleet-contract', files: [fleetFile] }], [{ suite: 'retrigger-counter', files: [plainFile] }]],
    wallOptions(loaded.table));
  assert.equal(withDeps - without, 30, `含 fleet-contract 的份 ${withDeps} 秒，不含的 ${without} 秒：差的应是实测装依赖 30 秒`);
  // 两份都装依赖时各算一次。
  const twice = partWallSeconds([[{ suite: 'fleet-contract', files: [fleetFile] }], [{ suite: 'fleet-contract', files: [fleetFile] }]], wallOptions(loaded.table));
  assert.deepEqual(twice, [withDeps, withDeps]);

  // #1660 的输入：fleet-contract 只在一份里（整套或它的各片都在同一份）。
  const items = SUITES_1660_WIN.map((suite) => ({ suite, files: null }));
  const { parts } = affectedPlanModule.packWithLoads(items, { ...wallOptions(SECONDS_1660_WIN), maxParts: 4 });
  const fleetParts = parts.map((part, index) => (part.some((entry) => entry.suite === 'fleet-contract') ? index : -1)).filter((index) => index >= 0);
  assert.equal(fleetParts.length, 1, `fleet-contract 分在第 ${fleetParts.map((index) => index + 1).join('、')} 份`);

  // 定向：fleet-contract 的两个文件各 150 秒、另一套件一个 100 秒文件，分两份时 fleet-contract 的两个文件同份（一次装依赖）。
  const [a, b] = ['apps/whimwren-cloud/tests/fleet-node-contract-db.test.mjs', 'apps/whimwren-cloud/tests/fleet-previous-contract-db.test.mjs'];
  const targeted = affectedPlanModule.packWithLoads([{ suite: 'fleet-contract', files: [a, b] }, { suite: 'retrigger-counter', files: [plainFile] }],
    { ...wallOptions({ [a]: 150, [b]: 150, [plainFile]: 100 }), maxParts: 4 });
  const holding = (one) => targeted.parts.findIndex((part) => part.some((entry) => entry.files?.includes(one)));
  assert.equal(holding(a), holding(b), `fleet-contract 的两个文件分在第 ${holding(a) + 1}、${holding(b) + 1} 份`);
});

// d23c91c7 T10（PR-2 可观测性）：stdout 计划 JSON 带组级 groups：整跑组 {suite, files:null, reasons}，定向组 {suite, files:<文件数>}；
// 组级原因同时写 stderr。修前必红：stdout 没有 groups。
test('d23c91c7 T10：main 的 stdout JSON 带 groups（整跑组 files:null+reasons，定向组 files 为文件数），原因写 stderr', async () => {
  const dir = mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'affected-groups-'));
  const list = path.join(dir, 'files.txt');
  writeFileSync(list, SRC + '\n');
  const deps = {
    selectSuites: () => ({ suites: ['whimwren-cloud', 'whimwren-web'], reason: 'test' }),
    planTargetedFiles: async () => ({
      graphMs: 1,
      groups: [
        { suite: 'whimwren-cloud', files: [TEST_FILE], reasons: ['x 的命令只能整条执行'] },
        { suite: 'whimwren-web', files: ['apps/whimwren-web/test/a.test.mjs', 'apps/whimwren-web/test/b.test.mjs'], reasons: [] },
      ],
      matches: [],
    }),
  };
  const realLog = console.log;
  const realError = console.error;
  let out = '';
  const err = [];
  console.error = (...args) => { err.push(args.join(' ')); };
  try {
    // captureOutput swallows strings only and lets Buffers through, so the test runner's reports to its parent survive.
    ({ text: out } = await captureOutput(() => affectedPlanModule.main(['--platform', 'linux', '--files-from', list, '--seconds-json', path.join(dir, 'none.json')], deps)));
  } finally {
    console.log = realLog;
    console.error = realError;
    rmSync(dir, { recursive: true, force: true });
  }
  const json = JSON.parse(out.trim().split('\n').at(-1));
  assert.deepEqual(json.groups, [
    { suite: 'whimwren-cloud', files: null, reasons: ['x 的命令只能整条执行'] },
    { suite: 'whimwren-web', files: 2 },
  ]);
  assert.ok(err.some((line) => line.includes('whimwren-cloud') && line.includes('x 的命令只能整条执行')), 'stderr 应写出整跑组的原因');
});

// 任务 8e6e8330（PR-C）：超过 120 秒的单文件只出缺陷信号，不进门、不改计划。
test('longFiles：只报超过 120 秒的文件，按用时降序', () => {
  assert.equal(typeof affectedPlanModule.longFiles, 'function', 'longFiles 未导出');
  assert.deepEqual(affectedPlanModule.longFiles({ a: 121, b: 119 }), [['a', 121]]);
  assert.deepEqual(affectedPlanModule.longFiles({ a: 120, b: 130, c: 300, 'install x': 999 }), [['c', 300], ['b', 130]]);
  assert.deepEqual(affectedPlanModule.longFiles(new Map([['a', 121]])), [['a', 121]]);
  assert.deepEqual(affectedPlanModule.longFiles(null), []);
});

test('有无超线文件：计划 JSON 与退出码一致，超线文件只在 stderr 和 step summary 出信号', () => {
  const dir = mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'affected-long-'));
  try {
    const list = path.join(dir, 'files.txt');
    writeFileSync(list, '');
    const script = path.join(ROOT, 'scripts/ci/affected-plan.mjs');
    const run = (table, summary) => {
      const seconds = path.join(dir, 'seconds.json');
      writeFileSync(seconds, JSON.stringify(table));
      const env = { ...process.env };
      delete env.GITHUB_STEP_SUMMARY;
      if (summary) env.GITHUB_STEP_SUMMARY = summary;
      const child = spawnSync(process.execPath, [script, '--platform', 'linux', '--files-from', list, '--seconds-json', seconds], { encoding: 'utf8', env });
      const plan = JSON.parse(child.stdout);
      delete plan.seconds; // 回显的实测表本身不同，其余字段必须一致
      return { status: child.status, plan, stderr: child.stderr };
    };
    const summary = path.join(dir, 'summary.md');
    const withLong = run({ 'x/slow.test.mjs': 121, 'x/fast.test.mjs': 119 }, summary);
    const without = run({ 'x/slow.test.mjs': 119, 'x/fast.test.mjs': 119 }, summary);
    assert.equal(withLong.status, 0, withLong.stderr);
    assert.equal(without.status, 0, without.stderr);
    assert.deepEqual(withLong.plan, without.plan);
    assert.match(withLong.stderr, /^::warning title=长测试文件::x\/slow\.test\.mjs 121s 超过 120s，请拆分$/m);
    assert.doesNotMatch(withLong.stderr, /::warning[^\n]*fast\.test/);
    assert.doesNotMatch(without.stderr, /::warning/);
    assert.match(readFileSync(summary, 'utf8'), /x\/slow\.test\.mjs.*121/);
    // summary 路径不可写：只跳过，退出码与计划不变。
    const broken = run({ 'x/slow.test.mjs': 121 }, path.join(dir, 'no-such-dir', 'summary.md'));
    assert.equal(broken.status, 0, broken.stderr);
    assert.deepEqual(broken.plan, without.plan);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
