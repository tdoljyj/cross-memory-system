#!/usr/bin/env node
// whimwren-wait-pr.mjs — 盯一个 PR 到底：合并、关闭或红（必需检查失败）才退出。
//
// 用途（方案 v1.2 §8.3 步骤 2）：开完 PR 的 agent 必须盯到 PR 有结果。办法二选一：
//   1. 宿主自带 PR 订阅（若宿主能订阅 PR 事件，用它加速，见 Whimwren Skill 指引）；
//   2. 本脚本：作为后台命令挂着，默认每 60 秒查一次，受限（rate limit）时退到 300 秒；
//      只有 merged / closed / 必需检查失败才退出；挂着期间不发模型请求、不花额度。
// 本脚本随 Whimwren 插件分发；不支持插件的宿主装本地版（同一文件）。非本机钩子：
// 由 agent 会话以普通后台命令运行，不安装任何系统/git 钩子。需宿主已登录 GitHub（gh auth）。
//
// 用法：
//   node scripts/whimwren-wait-pr.mjs <pr-number> [--repo owner/name]
//        [--interval-sec 60] [--rate-interval-sec 300] [--max-hours 24]
//
// 退出码：
//   0 = PR 已合并（stdout 首行 WAIT_PR: merged）
//   0 = PR 已关闭未合并（WAIT_PR: closed；agent 须向 Owner 说明）
//   2 = 必需检查失败（WAIT_PR: red；agent 须先处理红 PR）
//   3 = 超过 --max-hours 仍 pending（WAIT_PR: timeout）
//   4 = 参数错误 / gh 未登录（WAIT_PR: error）
//
// 每次状态变化打印一行 WAIT_PR: <state>，便于宿主后台命令的退出通知转达 agent。

import { spawnSync, execFileSync } from 'node:child_process';

const DEFAULT_INTERVAL_SEC = 60;
const DEFAULT_RATE_INTERVAL_SEC = 300;
const DEFAULT_MAX_HOURS = 24;

/** 纯函数：从 statusCheckRollup 收集失败的必需检查名。 */
export function collectFailures(rollup) {
  const runs = Array.isArray(rollup) ? rollup : rollup?.nodes ?? [];
  const failures = [];
  for (const r of runs) {
    const conclusion = r?.conclusion ?? null;
    if (conclusion === 'FAILURE' || conclusion === 'TIMED_OUT') {
      failures.push(r?.name ?? r?.resource ?? 'unknown-check');
    }
  }
  return failures;
}

/** 纯函数：决定本轮动作。state ∈ OPEN/MERGED/CLOSED。 */
export function decideOutcome({ state, failures }) {
  if (state === 'MERGED') return 'merged';
  if (state === 'CLOSED') return 'closed';
  if (Array.isArray(failures) && failures.length > 0) return 'red';
  return 'pending';
}

function parseArgs(argv) {
  const out = {
    pr: null,
    repo: null,
    intervalSec: DEFAULT_INTERVAL_SEC,
    rateIntervalSec: DEFAULT_RATE_INTERVAL_SEC,
    maxHours: DEFAULT_MAX_HOURS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repo') out.repo = argv[++i];
    else if (a === '--interval-sec') out.intervalSec = Number(argv[++i]);
    else if (a === '--rate-interval-sec') out.rateIntervalSec = Number(argv[++i]);
    else if (a === '--max-hours') out.maxHours = Number(argv[++i]);
    else if (!a.startsWith('--') && out.pr === null) out.pr = a;
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

/** 从当前目录 git remote origin 推 owner/name；失败返回 null。 */
function repoFromGit() {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const m = url.match(/github\.com[:/]([^/]+)\/([^/.]+?)(\.git)?$/);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch {
    return null;
  }
}

async function sleep(sec) {
  await new Promise((resolve) => setTimeout(resolve, sec * 1000));
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.log(`WAIT_PR: error: ${e.message}`);
    process.exit(4);
  }
  if (!args.pr || !/^\d+$/.test(String(args.pr))) {
    console.log('WAIT_PR: error: need a PR number');
    process.exit(4);
  }
  const repo = args.repo || repoFromGit();
  if (!repo) {
    console.log('WAIT_PR: error: cannot resolve repo, pass --repo owner/name');
    process.exit(4);
  }
  const auth = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8' });
  if (auth.status !== 0) {
    console.log('WAIT_PR: error: gh is not logged in (host must be signed in to GitHub)');
    process.exit(4);
  }

  const started = Date.now();
  const maxMs = args.maxHours * 3600 * 1000;
  for (;;) {
    const res = spawnSync('gh', ['pr', 'view', String(args.pr), '--repo', repo,
      '--json', 'state,statusCheckRollup'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const stderr = (res.stderr || '').toString();
    if (res.status !== 0) {
      if (/secondary rate limit|abuselimiter|rate limit/i.test(stderr)) {
        await sleep(args.rateIntervalSec);
        continue;
      }
      console.log(`WAIT_PR: error: gh pr view failed: ${stderr.trim().slice(0, 300)}`);
      process.exit(4);
    }
    let pr;
    try {
      pr = JSON.parse(res.stdout);
    } catch {
      console.log('WAIT_PR: error: could not parse gh output');
      process.exit(4);
    }
    const failures = collectFailures(pr.statusCheckRollup);
    const outcome = decideOutcome({ state: pr.state, failures });
    const url = `https://github.com/${repo}/pull/${args.pr}`;
    if (outcome === 'merged') {
      console.log(`WAIT_PR: merged ${url}`);
      process.exit(0);
    }
    if (outcome === 'closed') {
      console.log(`WAIT_PR: closed without merge ${url}`);
      process.exit(0);
    }
    if (outcome === 'red') {
      console.log(`WAIT_PR: red checks failing ${url}: ${failures.join(', ')}`);
      process.exit(2);
    }
    if (Date.now() - started > maxMs) {
      console.log(`WAIT_PR: timeout after ${args.maxHours}h, still open ${url}`);
      process.exit(3);
    }
    await sleep(args.intervalSec);
  }
}

const thisFile = decodeURIComponent(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (process.argv[1] && process.argv[1].replace(/\\/g, '/') === thisFile.replace(/\\/g, '/')) {
  main();
}