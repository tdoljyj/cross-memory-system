#!/usr/bin/env node
// 受影响测试计划：PR 只跑改动波及的测试（规划 PLAN-pr-to-merge-latency-20261202 §2 A1、§3 K7a）。
// 绝不返回空计划，除非只改了不属于任何套件的文件（mode=empty）。
// --root 指定被计划的候选工作树（工作流里可信副本对候选树出计划）。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELECT_ALL, SUITES, PLATFORMS, selectSuites as realSelectSuites } from './ci-required-selection.mjs';
import { planTargetedFiles as realPlan } from './check-tests-covered.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const MAX_PARTS = { linux: 8, win32: 4 };
const WHOLE_SECONDS = 600; // 整跑套件按 600 秒算
const FILE_SECONDS = 30; // 未知文件按 30 秒算
const PART_SECONDS = 300; // 目标每份约 5 分钟

// 照 SELECT_ALL 的匹配方式（ci-required-selection.mjs globToRegExp + matchesAny：** 任意深度，* 段内）。
function globToRegExp(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      source += '.*';
      i += 1;
      if (glob[i + 1] === '/') i += 1;
    } else if (char === '*') source += '[^/]*';
    else source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

export function hitsSelectAll(file) {
  return SELECT_ALL.some((pattern) => globToRegExp(pattern).test(file));
}

function mergeIds(ids, out) {
  for (const id of ids) if (!out.includes(id)) out.push(id);
  return out;
}

// 对 SUITES 每个 check 调 selectSuites，合并去重成一个套件 id 列表。
export function suitesFor(files, platform, selectSuites) {
  const ids = [];
  for (const check of Object.keys(SUITES)) mergeIds(selectSuites(check, files, platform).suites, ids);
  return ids;
}

// files 未知（null）时的全部套件，用于 SELECT_ALL 命中却选不出套件的兜底。
function allSuitesFor(platform, selectSuites) {
  const ids = [];
  for (const check of Object.keys(SUITES)) mergeIds(selectSuites(check, null, platform).suites, ids);
  return ids;
}

// 贪心分份（LPT）。计费单位：整跑套件 = 一个不可拆的 600 秒项；定向组按单个测试文件计
// （seconds[path] ?? 30 秒）。按秒降序，每项放进当前最轻的份；份数 min(maxParts, ceil(总秒/300))，至少 1。
export function pack(items, { seconds, maxParts }) {
  const units = [];
  for (const item of items) {
    if (item.files === null) units.push({ suite: item.suite, files: null, cost: WHOLE_SECONDS });
    else for (const file of item.files) units.push({ suite: item.suite, files: [file], cost: seconds?.[file] ?? FILE_SECONDS });
  }
  units.sort((a, b) => b.cost - a.cost);
  const total = units.reduce((sum, unit) => sum + unit.cost, 0);
  const count = units.length === 0 ? 0 : Math.max(1, Math.min(maxParts, Math.ceil(total / PART_SECONDS)));
  const parts = Array.from({ length: count }, () => []);
  const load = new Array(count).fill(0);
  for (const unit of units) {
    let lightest = 0;
    for (let part = 1; part < count; part += 1) if (load[part] < load[lightest]) lightest = part;
    load[lightest] += unit.cost;
    const slot = parts[lightest];
    const entry = slot.find((one) => one.suite === unit.suite && (one.files === null) === (unit.files === null));
    if (entry) {
      if (entry.files !== null) entry.files.push(unit.files[0]);
    } else slot.push({ suite: unit.suite, files: unit.files === null ? null : [unit.files[0]] });
  }
  return parts;
}

// scripts/ci/ci-shard-seconds.json：{ "测试文件路径": 秒 }。读不到就全按未知文件算。
function loadSeconds(root) {
  try {
    return JSON.parse(readFileSync(path.join(root, 'scripts/ci/ci-shard-seconds.json'), 'utf8'));
  } catch {
    return {};
  }
}

export async function affectedPlan({ files, platform = 'linux', root = ROOT, seconds = null, maxParts = null, deps = {} }) {
  const plan = deps.planTargetedFiles ?? realPlan;
  const selectSuites = deps.selectSuites ?? realSelectSuites;
  const changed = [...new Set(files)];
  const reasons = [];
  let mode = 'empty';
  let groups = [];
  let graphMs = 0;
  if (changed.length === 0) {
    mode = 'empty'; // 只规则 1：没有改动
  } else if (changed.some(hitsSelectAll)) {
    // 只规则 2（设计文档规则 5）：命中 SELECT_ALL 的全局文件，全部套件整跑。
    mode = 'all';
    let ids = suitesFor(changed, platform, selectSuites);
    if (ids.length === 0) ids = allSuitesFor(platform, selectSuites);
    groups = ids.map((suite) => ({ suite, files: null, reasons: ['整跑：命中 SELECT_ALL'] }));
  } else {
    const ids = suitesFor(changed, platform, selectSuites);
    if (ids.length === 0) {
      mode = 'empty'; // 只规则 3（设计文档规则 7）：不在任何套件路径下（如只改文档）
    } else {
      let result = null;
      try {
        result = await plan(root, ids[0], new Set(), { platform });
      } catch (error) {
        // 只规则 5（设计文档规则 6）：覆盖未确定或计划器异常，退回套件级整跑，绝不判空。
        mode = 'fallback';
        groups = ids.map((suite) => ({ suite, files: null, reasons: ['兜底：' + error.message] }));
      }
      if (result) {
        mode = 'targeted'; // 只规则 4：按 planTargetedFiles 的组转换
        graphMs = result.graphMs ?? 0;
        for (const group of result.groups ?? []) {
          const why = [...(group.reasons ?? [])];
          if (why.length > 0) groups.push({ suite: group.suite, files: null, reasons: why });
          else if (group.files?.length) groups.push({ suite: group.suite, files: [...group.files], reasons: [] });
        }
        for (const match of result.matches ?? []) {
          reasons.push({ file: match.file, why: '依赖边：' + (match.chain ?? []).join(' -> ') });
        }
        if (groups.length === 0) {
          // 转换后为空但套件非空：按 fallback 处理，绝不返回空计划。
          mode = 'fallback';
          groups = ids.map((suite) => ({ suite, files: null, reasons: ['兜底：定向计划未产生任何用例'] }));
        }
      }
    }
  }
  const parts = pack(groups, { seconds: seconds ?? loadSeconds(root), maxParts: maxParts ?? MAX_PARTS[platform] ?? MAX_PARTS.linux });
  for (const file of [...changed, ...groups.flatMap((group) => group.files ?? [])]) {
    if (!reasons.some((entry) => entry.file === file)) reasons.push({ file, why: '套件规则' });
  }
  return { mode, groups, parts, reasons, graphMs };
}

export function parseArgs(argv) {
  const options = { platform: 'linux', filesFrom: null, base: null, root: null };
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at];
    if (arg === '--platform') options.platform = argv[at += 1];
    else if (arg === '--files-from') options.filesFrom = argv[at += 1];
    else if (arg === '--base') options.base = argv[at += 1];
    else if (arg === '--root') options.root = path.resolve(argv[at += 1]);
    else throw new Error('未知参数：' + arg);
  }
  if (!PLATFORMS.includes(options.platform)) throw new Error('未知平台：' + options.platform);
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  const { platform, filesFrom, base } = options;
  const root = options.root ?? ROOT;
  const lines = filesFrom
    ? readFileSync(filesFrom, 'utf8')
    : execFileSync('git', ['diff', '--name-only', `${base ?? 'origin/main'}...HEAD`], { cwd: root, encoding: 'utf8' });
  const files = lines.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const plan = await affectedPlan({ files, platform, root });
  const include = [];
  plan.parts.forEach((part, at) => {
    for (const entry of part) include.push({ part: at + 1, suite: entry.suite, files: entry.files ?? '*' });
  });
  console.log(JSON.stringify({ matrix: { include }, mode: plan.mode, reasons: plan.reasons, graphMs: plan.graphMs }));
}
if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
}