// scripts/ci/affected-plan.mjs 的测试（PLAN-pr-to-merge-latency-20261202 §2 A1 选测规则 1–8、修前必红的用例、§3 K7a）。
// 全部通过 deps 注入替身，不建 git 仓库；CLI 用例起真脚本的子进程验证输出形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { affectedPlan, hitsSelectAll, suitesFor, pack } from './affected-plan.mjs';
// parseArgs 经命名空间取：它在修前不导出，这样修前只红新用例，不拖垮同文件的老用例。
import * as affectedPlanModule from './affected-plan.mjs';
import { selectSuites as realSelectSuites } from './ci-required-selection.mjs';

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