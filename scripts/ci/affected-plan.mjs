#!/usr/bin/env node
// 受影响测试计划：PR 只跑改动波及的测试（规划 PLAN-pr-to-merge-latency-20261202 §2 A1、§3 K7a）。
// 绝不返回空计划，除非只改了不属于任何套件的文件（mode=empty）。
// --root 指定被计划的候选工作树（工作流里可信副本对候选树出计划）。
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELECT_ALL, SUITES, SUITE_COMMANDS, SUITE_APP_DEPENDENCIES, PLATFORMS, selectSuites as realSelectSuites, readShardSeconds, suiteShardSeconds,
  appDependencies, commandConcurrency, wallSeconds } from './ci-required-selection.mjs';
import { planTargetedFiles as realPlan } from './check-tests-covered.mjs';
import { DEBT_FILE, ALLOW_FILE } from './test-clock-scan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const MAX_PARTS = { linux: 8, win32: 4 };
const WHOLE_SECONDS = 600; // 估不出秒数的整跑套件按 600 秒算、不拆
const LONG_FILE_SECONDS = 120; // 单文件超过这条线只出缺陷信号（任务 8e6e8330），不进任何门
const FILE_SECONDS = 30; // 未知文件按 30 秒算
const PART_SECONDS = 300; // 目标每份约 5 分钟
// 墙钟模型的两项固定开销（任务 33670baf 块 B），都取实测，不另设：
// - 每套件固定开销：#1660（运行 48744994384）四个 Windows 分份作业日志里，每个套件 whimwren-affected-begin 到 whimwren-affected-exit
//   扣掉其命令用时后余 0.5–3.6 秒，中位 2 秒。
// - 装依赖开销（块 B2）：读秒数表的 "install <应用>" 键。键由 shard-seconds-latest.mjs 写：取最近一次全绿 staging 运行里各分份
//   作业 "Install the application dependencies the selected suites need" 步的 started_at/completed_at，只算日志里 ci-deps 真装了
//   该应用的作业，取中位数（每个工作流一个平台，即该平台的中位数）；工作流经 --seconds-json 交到这里。
//   INSTALL_SECONDS 只是读不到该键时（没取到实测表、该运行没有装依赖的作业）的兜底，取自 12-11 手工统计的实测中位数：
//   Windows 9 次（#1660 的 132、114 秒等）中位 131 秒，Linux 7 次中位 49 秒。
const SUITE_START_SECONDS = 2;
const INSTALL_SECONDS = { linux: 49, win32: 131 };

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
function wholeSeconds(suite, total, { root, env, seconds, cores }) {
  try {
    return suiteShardSeconds(suite, { root, env, total, seconds, untimed: FILE_SECONDS, cores });
  } catch {
    return null;
  }
}

const tableOf = (seconds) => (seconds instanceof Map ? seconds : new Map(Object.entries(seconds ?? {})));

// 墙钟模型（任务 33670baf 块 B，PLAN-33670baf-shard-critical-path-20261211）：一份的墙钟 = 份里各应用依赖各装一次
// （appDependencies，表里实测的 "install <应用>"，读不到才用兜底 INSTALL_SECONDS）+ 每个条目（SUITE_START_SECONDS + 条目墙钟）。整跑条目的墙钟是
// 套件分片计划里该片的 walls（每条命令 max(最长单元, 单元和 / 并发数)，命令间相加）；定向条目同一套件的文件同一条命令跑，
// 按该套件第一条 node --test 命令的并发数（commandConcurrency）算。估不出的整跑条目按 600 秒。
function wallModel({ seconds, root, env, cores, platform }) {
  const table = tableOf(seconds);
  const plans = new Map();
  const whole = (suite, total) => {
    const key = `${suite}\0${total}`;
    if (!plans.has(key)) plans.set(key, wholeSeconds(suite, total, { root, env, seconds: table, cores }));
    return plans.get(key);
  };
  const concurrency = new Map();
  const fileConcurrency = (suite) => {
    if (!concurrency.has(suite)) {
      const command = (SUITE_COMMANDS[suite] ?? []).find(({ argv }) => argv[0] === 'node' && argv.includes('--test'));
      concurrency.set(suite, command ? commandConcurrency(command.argv, cores) : 1);
    }
    return concurrency.get(suite);
  };
  const install = (app) => table.get(`install ${app}`) ?? INSTALL_SECONDS[platform] ?? INSTALL_SECONDS.linux;
  const entryWall = (entry) => {
    if (entry.files === null) {
      const [index, total] = entry.shard ? entry.shard.split('/').map(Number) : [1, 1];
      const plan = whole(entry.suite, total);
      return SUITE_START_SECONDS + (plan ? plan.walls[index - 1] : WHOLE_SECONDS);
    }
    return SUITE_START_SECONDS + wallSeconds(entry.files.map((file) => table.get(file) ?? FILE_SECONDS), fileConcurrency(entry.suite));
  };
  const partWall = (part) => appDependencies(part.map((entry) => entry.suite)).reduce((sum, app) => sum + install(app), 0)
    + part.reduce((sum, entry) => sum + entryWall(entry), 0);
  return { whole, entryWall, partWall };
}

// 同一份里套件、整跑与否、shard 都相同就是同一个条目（定向文件并入）。返回新数组，不改 part。
function withUnit(part, unit) {
  const at = part.findIndex((one) => one.suite === unit.suite && (one.files === null) === (unit.files === null) && one.shard === unit.shard);
  if (at < 0) return [...part, { suite: unit.suite, files: unit.files === null ? null : [...unit.files], ...(unit.shard ? { shard: unit.shard } : {}) }];
  if (unit.files === null) return part;
  return part.map((one, i) => (i === at ? { ...one, files: [...one.files, ...unit.files] } : one));
}

// 一组单元按墙钟装进 count 份：单独墙钟降序，每个放进"放入后墙钟最小"的份（并列取编号小的）；份里已有同应用依赖的套件、
// 放进去也不超过当前最慢份时，优先放那一份（只装一次依赖）。
function packUnits(units, count, model) {
  const ordered = units.map((unit) => ({ unit, wall: model.partWall(withUnit([], unit)) }))
    .sort((a, b) => b.wall - a.wall).map(({ unit }) => unit);
  const parts = Array.from({ length: count }, () => []);
  const walls = new Array(count).fill(0);
  for (const unit of ordered) {
    const trials = parts.map((part) => withUnit(part, unit));
    const after = trials.map((trial) => model.partWall(trial));
    let best = 0;
    for (let at = 1; at < count; at += 1) if (after[at] < after[best]) best = at;
    const app = SUITE_APP_DEPENDENCIES[unit.suite];
    if (app) {
      const ceiling = Math.max(...walls);
      let shared = -1;
      for (let at = 0; at < count; at += 1) {
        if (!parts[at].some((entry) => SUITE_APP_DEPENDENCIES[entry.suite] === app) || after[at] > ceiling) continue;
        if (shared < 0 || after[at] < after[shared]) shared = at;
      }
      if (shared >= 0) best = shared;
    }
    parts[best] = trials[best];
    walls[best] = after[best];
  }
  return { parts, walls };
}

// 按墙钟分份（任务 33670baf 块 B；原为按秒数和的 LPT）。份数：全部条目放一份的墙钟 / 300 向上取整，不超过 maxParts，至少 1。
// 整跑套件先都不拆；再反复看最慢的一份：其中每个能再拆的整跑套件（片数不超过份数、单元数）试拆更多片，取最慢份最小的一种，
// 严格变快才采纳，直到不再变快。拆成 n 片的套件出 n 项 { shard: "i/n" }，即 --run <suite> --shard i/n 跑的那片。
// 定向组按单个测试文件装，同一份里同一套件的文件并成一个条目。loads 是每份预计墙钟秒数；空份不出。
// env 给占位基线（同 check-tests-covered.mjs）：展开 {base} 只要有值，不比较。cores 是分份作业机器的核数（托管机与计划作业同为 4 核）。
export function packWithLoads(items, { seconds, maxParts, root = ROOT, env = { ...process.env, CI_BASE_SHA: process.env.CI_BASE_SHA || 'base' },
  cores = os.availableParallelism(), platform = 'linux' }) {
  const model = wallModel({ seconds, root, env, cores, platform });
  const fileUnits = [];
  const suites = [];
  for (const item of items) {
    if (item.files === null) { if (!suites.includes(item.suite)) suites.push(item.suite); } else for (const file of item.files) fileUnits.push({ suite: item.suite, files: [file] });
  }
  if (fileUnits.length === 0 && suites.length === 0) return { parts: [], loads: [] };
  let all = [];
  for (const unit of [...suites.map((suite) => ({ suite, files: null })), ...fileUnits]) all = withUnit(all, unit);
  const count = Math.max(1, Math.min(maxParts, Math.ceil(model.partWall(all) / PART_SECONDS)));
  const splits = new Map(suites.map((suite) => [suite, 1]));
  const limit = (suite) => Math.min(count, model.whole(suite, 1)?.units ?? 1);
  const unitsFor = (plan) => [...plan].flatMap(([suite, n]) => (n === 1 ? [{ suite, files: null }]
    : Array.from({ length: n }, (_, at) => ({ suite, files: null, shard: `${at + 1}/${n}` })))).concat(fileUnits);
  const packFor = (plan) => packUnits(unitsFor(plan), count, model);
  let best = packFor(splits);
  for (;;) {
    const slowest = best.walls.indexOf(Math.max(...best.walls));
    let better = null;
    for (const suite of new Set(best.parts[slowest].filter((entry) => entry.files === null).map((entry) => entry.suite))) {
      for (let n = splits.get(suite) + 1; n <= limit(suite); n += 1) {
        if (!model.whole(suite, n)) break;
        const plan = new Map(splits).set(suite, n);
        const packed = packFor(plan);
        const top = Math.max(...packed.walls);
        if (top < Math.max(...(better ?? best).walls)) better = { ...packed, plan };
      }
    }
    if (!better) break;
    splits.clear();
    for (const [suite, n] of better.plan) splits.set(suite, n);
    best = better;
  }
  const kept = best.parts.map((part, at) => ({ part, wall: best.walls[at] })).filter(({ part }) => part.length > 0);
  return { parts: kept.map(({ part }) => part), loads: kept.map(({ wall }) => wall) };
}

// 按墙钟模型评估给定的各份（同 packWithLoads 的 loads）：份是 { suite, files（null 为整跑）, shard? } 条目的数组。
export function partWallSeconds(parts, { seconds, root = ROOT, env = { ...process.env, CI_BASE_SHA: process.env.CI_BASE_SHA || 'base' },
  cores = os.availableParallelism(), platform = 'linux' }) {
  const model = wallModel({ seconds, root, env, cores, platform });
  return parts.map((part) => model.partWall(part));
}

// 秒数表里用时超过 limit 的文件，按用时降序：[[文件, 秒数], …]。表里 "install <应用>"、命令键这类带空格的键不是文件，不算。
export function longFiles(seconds, limit = LONG_FILE_SECONDS) {
  return [...tableOf(seconds)].filter(([key, value]) => !/\s/.test(key) && Number.isFinite(value) && value > limit).sort((a, b) => b[1] - a[1]);
}

// 缺陷信号：每个超线文件一条 ::warning 写 stderr（runner 的 ScriptHandler 对 stdout、stderr 都解析 workflow command；stdout 留给计划 JSON），
// 有 $GITHUB_STEP_SUMMARY 再追加一行。只读表、只写这两处；出任何错都跳过，不改退出码和计划。
function warnLongFiles(table) {
  try {
    for (const [file, value] of longFiles(table)) {
      console.error(`::warning title=长测试文件::${file} ${value}s 超过 ${LONG_FILE_SECONDS}s，请拆分`);
      try {
        if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- 长测试文件：${file} ${value}s 超过 ${LONG_FILE_SECONDS}s，请拆分\n`);
      } catch { /* 写不了 summary 只跳过 */ }
    }
  } catch { /* 辅助信号出错只跳过 */ }
}

export function pack(items, options) {
  return packWithLoads(items, options).parts;
}

export async function affectedPlan({ files, platform = 'linux', root = ROOT, seconds = null, maxParts = null, cores = os.availableParallelism(), deps = {} }) {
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
    // 时钟清单的一行只影响它点名的文件（Task 40a31cc0 B）：清单不在本平台任何套件的路径下（whimwren-cloud 只在 linux），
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
  const { parts, loads } = packWithLoads(groups, { seconds: table, maxParts: maxParts ?? MAX_PARTS[platform] ?? MAX_PARTS.linux, root, cores, platform });
  for (const file of [...changed, ...groups.flatMap((group) => group.files ?? [])]) {
    if (!reasons.some((entry) => entry.file === file)) reasons.push({ file, why: '套件规则' });
  }
  return { mode, groups, parts, partSeconds: loads, reasons, graphMs };
}

// 外部实测秒数表（任务 cebb0699）：shard-seconds-latest.mjs 取到的最近一次全绿运行的实测，形状同 WHIMWREN_SHARD_SECONDS_JSON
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

export async function main(argv, deps = {}) {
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
  const plan = await affectedPlan({ files, platform, root, seconds, deps });
  try { warnLongFiles(seconds ?? readShardSeconds(path.join(root, 'scripts/ci/ci-shard-seconds.json')).table); } catch { /* 只跳过 */ }
  const include = [];
  plan.parts.forEach((part, at) => {
    for (const entry of part) {
      include.push({ part: at + 1, suite: entry.suite, files: entry.files ?? '*', ...(entry.shard ? { shard: entry.shard } : {}), seconds: plan.partSeconds[at] });
    }
  });
  // seconds：装份用的实测表（任务 33670baf 块 A），工作流交给分份作业的 WHIMWREN_SHARD_SECONDS_JSON，执行端按同一张表分片；
  // 用的是仓库表时为 null，执行端拿到空值也用仓库表（两端都是候选树那份）。
  // groups（任务 d23c91c7 块 C）：组级可观测。files 为文件数，null 表示整跑；整跑组的原因同时写 stderr，工作流 summary 据此列“整跑组”。
  const groups = plan.groups.map((group) => (group.files === null
    ? { suite: group.suite, files: null, reasons: group.reasons }
    : { suite: group.suite, files: group.files.length }));
  for (const group of plan.groups) {
    if (group.files === null) console.error(`affected-plan: ${platform} 整跑组 ${group.suite}（${group.reasons.length} 条原因）：${group.reasons.join('；')}`);
  }
  process.stdout.write(JSON.stringify({ matrix: { include }, mode: plan.mode, reasons: plan.reasons, graphMs: plan.graphMs, groups,
    seconds: seconds ? Object.fromEntries(seconds) : null }) + '\n');
}
if (import.meta.main) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
}