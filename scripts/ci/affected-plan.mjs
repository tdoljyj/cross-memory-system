#!/usr/bin/env node
// 受影响测试计划：PR 只跑改动波及的测试（规划 PLAN-pr-to-merge-latency-20261202 §2 A1、§3 K7a）。
// 绝不返回空计划，除非只改了不属于任何套件的文件（mode=empty）。
// --root 指定被计划的候选工作树（工作流里可信副本对候选树出计划）。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELECT_ALL, SUITES, PLATFORMS, selectSuites as realSelectSuites, readShardSeconds, suiteShardSeconds } from './ci-required-selection.mjs';
import { planTargetedFiles as realPlan } from './check-tests-covered.mjs';
import { DEBT_FILE, ALLOW_FILE } from './test-clock-scan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const MAX_PARTS = { linux: 8, win32: 4 };
const WHOLE_SECONDS = 600; // 估不出秒数的整跑套件按 600 秒算、不拆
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

// 整跑套件按秒数表计重（PLAN-affected-whole-suite-timeout-20261203 §二 3–5）：套件自己的分片计划（suiteShardSeconds，
// 即 --run <suite> --shard i/n 跑的那份），已计时单元取表值、未计时按 30 秒。估不出（套件未知、列表缺文件、候选选择器读不出）
// 就退回 600 秒、不拆，只退回不挡。
function wholeSeconds(suite, total, { root, env, seconds }) {
  try {
    return suiteShardSeconds(suite, { root, env, total, seconds, untimed: FILE_SECONDS });
  } catch {
    return null;
  }
}

// 贪心分份（LPT），两遍。第一遍定份数：整跑套件按整套秒数计（估不出按 600），定向组按单个测试文件计
// （seconds[path] ?? 30 秒），份数 min(maxParts, ceil(总秒/300))，至少 1。第二遍拆整跑套件：n = min(份数, 单元数,
// ceil(整套秒数/300))，n>1 时拆成 n 项 { shard: "i/n" }，各按该片秒数计。然后按秒降序，每项放进当前最轻的份；
// 同一份里套件、整跑与否、shard 都相同才合并。loads 是每份预计秒数。
// env 给占位基线（同 check-tests-covered.mjs）：展开 {base} 只要有值，不比较。
export function packWithLoads(items, { seconds, maxParts, root = ROOT, env = { ...process.env, CI_BASE_SHA: process.env.CI_BASE_SHA || 'base' } }) {
  const table = seconds instanceof Map ? seconds : new Map(Object.entries(seconds ?? {}));
  const firstPass = [];
  for (const item of items) {
    if (item.files === null) {
      const whole = wholeSeconds(item.suite, 1, { root, env, seconds: table });
      firstPass.push({ suite: item.suite, files: null, cost: whole ? whole.loads[0] : WHOLE_SECONDS, whole });
    } else for (const file of item.files) firstPass.push({ suite: item.suite, files: [file], cost: table.get(file) ?? FILE_SECONDS });
  }
  const total = firstPass.reduce((sum, unit) => sum + unit.cost, 0);
  const count = firstPass.length === 0 ? 0 : Math.max(1, Math.min(maxParts, Math.ceil(total / PART_SECONDS)));
  const units = [];
  for (const unit of firstPass) {
    const n = unit.whole ? Math.min(count, unit.whole.units, Math.ceil(unit.cost / PART_SECONDS)) : 1;
    const split = n > 1 ? wholeSeconds(unit.suite, n, { root, env, seconds: table }) : null;
    if (split) split.loads.forEach((cost, at) => units.push({ suite: unit.suite, files: null, shard: `${at + 1}/${n}`, cost }));
    else units.push({ suite: unit.suite, files: unit.files, cost: unit.cost });
  }
  units.sort((a, b) => b.cost - a.cost);
  const parts = Array.from({ length: count }, () => []);
  const loads = new Array(count).fill(0);
  for (const unit of units) {
    let lightest = 0;
    for (let part = 1; part < count; part += 1) if (loads[part] < loads[lightest]) lightest = part;
    loads[lightest] += unit.cost;
    const slot = parts[lightest];
    const entry = slot.find((one) => one.suite === unit.suite && (one.files === null) === (unit.files === null) && one.shard === unit.shard);
    if (entry) {
      if (entry.files !== null) entry.files.push(unit.files[0]);
    } else slot.push({ suite: unit.suite, files: unit.files === null ? null : [unit.files[0]], ...(unit.shard ? { shard: unit.shard } : {}) });
  }
  return { parts, loads };
}

export function pack(items, options) {
  return packWithLoads(items, options).parts;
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
    // 时钟清单的一行只影响它点名的文件（Task 40a31cc0 B）：清单不在本平台任何套件的路径下（clued-cloud 只在 linux），
    // 点名的文件仍可能有本平台的测试，照样调计划器按行定向选。只要改动含时钟清单，计划器异常时就整跑本平台全部套件：
    // 点名的测试可能落在路径表没选上的套件里（ids 非空时也一样），只跑 ids 会漏。
    const clockList = changed.some((file) => file === DEBT_FILE || file === ALLOW_FILE);
    const clockOnly = ids.length === 0 && clockList;
    if (ids.length === 0 && !clockOnly) {
      mode = 'empty'; // 只规则 3（设计文档规则 7）：不在任何套件路径下（如只改文档）
    } else {
      let result = null;
      try {
        // 没有点名文件（named 为空），请求的套件只是一个空组的键，转换时被丢掉。
        result = await plan(root, ids[0] ?? '', new Set(), { platform });
      } catch (error) {
        // 只规则 5（设计文档规则 6）：覆盖未确定或计划器异常，退回套件级整跑，绝不判空。
        mode = 'fallback';
        groups = (clockList ? allSuitesFor(platform, selectSuites) : ids)
          .map((suite) => ({ suite, files: null, reasons: ['兜底：' + error.message] }));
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
        if (groups.length === 0 && clockOnly) {
          mode = 'empty'; // 计划器跑完：清单点名的文件在本平台没有测试
        } else if (groups.length === 0) {
          // 转换后为空但套件非空：按 fallback 处理，绝不返回空计划。
          mode = 'fallback';
          groups = ids.map((suite) => ({ suite, files: null, reasons: ['兜底：定向计划未产生任何用例'] }));
        }
      }
    }
  }
  // 秒数表读候选树那份（§二 6）：读不到或不合形状就是空表，全按未计时算。
  const table = seconds ?? readShardSeconds(path.join(root, 'scripts/ci/ci-shard-seconds.json')).table;
  const { parts, loads } = packWithLoads(groups, { seconds: table, maxParts: maxParts ?? MAX_PARTS[platform] ?? MAX_PARTS.linux, root });
  for (const file of [...changed, ...groups.flatMap((group) => group.files ?? [])]) {
    if (!reasons.some((entry) => entry.file === file)) reasons.push({ file, why: '套件规则' });
  }
  return { mode, groups, parts, partSeconds: loads, reasons, graphMs };
}

// 外部实测秒数表（任务 cebb0699）：shard-seconds-latest.mjs 取到的最近一次全绿运行的实测，形状同 CLUED_SHARD_SECONDS_JSON
// （{"<文件或命令键>": 整数秒}）。文件读不到、是空的或不合形状就是 { table: null, reason }，调用方退回仓库表：辅助功能出错只"不做"。
export function secondsFromFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return { table: null, reason: `${path.basename(file)} 读不到（${error?.code ?? error?.message ?? error}）` };
  }
  if (text.trim() === '') return { table: null, reason: `${path.basename(file)} 是空的（没取到实测）` };
  const dir = mkdtempSync(path.join(tmpdir(), 'affected-seconds-'));
  try {
    const copy = path.join(dir, 'ci-shard-seconds.json');
    writeFileSync(copy, text); // 用 readShardSeconds 同一套校验，表的含义与仓库表一致
    const { table, problem } = readShardSeconds(copy);
    if (problem || table.size === 0) return { table: null, reason: `${path.basename(file)} 不合形状或是空表` };
    return { table, reason: `${table.size} 个键` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function parseArgs(argv) {
  const options = { platform: 'linux', filesFrom: null, base: null, root: null, secondsJson: null };
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at];
    if (arg === '--platform') options.platform = argv[at += 1];
    else if (arg === '--files-from') options.filesFrom = argv[at += 1];
    else if (arg === '--base') options.base = argv[at += 1];
    else if (arg === '--root') options.root = path.resolve(argv[at += 1]);
    else if (arg === '--seconds-json') options.secondsJson = path.resolve(argv[at += 1]);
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
  // stdout 只承载计划 JSON（工作流把整段 stdout 当计划解析，Task 1857d234）：计划期间下游的诊断（如选择器对候选缺失文件的
  // ::notice，默认 console.log）一律改写 stderr。
  console.log = console.error;
  // 外部实测表读得到就按它装份，读不到退回候选树的仓库表（原因写 stderr，不挡上车）。
  let seconds = null;
  if (options.secondsJson) {
    const loaded = secondsFromFile(options.secondsJson);
    seconds = loaded.table;
    console.log(`affected-plan: ${platform} ` + (seconds ? `按实测秒数装份（${loaded.reason}）` : `没用实测秒数，用仓库表：${loaded.reason}`));
  }
  const plan = await affectedPlan({ files, platform, root, seconds });
  const include = [];
  plan.parts.forEach((part, at) => {
    for (const entry of part) {
      include.push({ part: at + 1, suite: entry.suite, files: entry.files ?? '*', ...(entry.shard ? { shard: entry.shard } : {}), seconds: plan.partSeconds[at] });
    }
  });
  process.stdout.write(JSON.stringify({ matrix: { include }, mode: plan.mode, reasons: plan.reasons, graphMs: plan.graphMs }) + '\n');
}
if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
}