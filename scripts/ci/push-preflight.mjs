#!/usr/bin/env node
// 推送前检查的唯一一份规则（任务 d54f6375，规划 PLAN-agent-tests-all-machines-20261130 §1“推送前检查”）：
// push.sh 第 4、5 步（代理日志/结果文件拒推、章鱼合并拒推、钉死版本的 gitleaks 无发现）与定向测试入口
// （targeted-remote.mjs 推 refs/heads/clued-test/<sha> 之前）共用这里的同一套规则和声明，不各写一份。
//
//   node scripts/ci/push-preflight.mjs --root <工作树> --range <基准>..<提交>
//
// 退出 0：全部通过；1：拒推（原因逐条打印，一次报全）；2：核不了（git 或 gitleaks 跑不成），同样不推。
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 代理留下的日志/结果文件：一旦进历史，删掉也还在（11-17）。与 push.sh 的 JUNK_RE 逐字同义。
export const JUNK_PATTERN = /\.log$|(^|\/)(outputs|gitleaks-verification|\.task-evidence|[^/]*-evidence|\.sites-runtime)\/|(^|\/)-o(\.md)?$|(^|\/)[^/]*(-o\.md|\.result\.md)$|(^|\/)(RESULT|REPORT)-[^/]*\.md$/;

// 钉死的 gitleaks：版本与 Windows 可执行文件的 SHA-256（DESK 上的官方发行包）。路径可由 CLUED_GITLEAKS 改，摘要不能改。
export const GITLEAKS = {
  version: '8.30.1',
  path: 'D:/w/tools/gitleaks-8.30.1/gitleaks.exe',
  sha256: '17157e2ee8b76fc8b1d8bee607a250e34b8a8023c8bc81822d4b5ee4d78fcb7c',
};

const RANGE = /^[0-9a-f]{40}\.\.[0-9a-f]{40}$/;

function git(root, args, spawn) {
  const run = spawn('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} 退出 ${run.status ?? run.error?.message}：${String(run.stderr ?? '').trim()}`);
  return String(run.stdout ?? '');
}

export function junkFiles(root, range, { spawn = spawnSync } = {}) {
  const names = git(root, ['log', '--format=', '--name-only', range], spawn).split(/\r?\n/).filter(Boolean);
  return [...new Set(names.filter((name) => JUNK_PATTERN.test(name)))].sort();
}

export function octopusMerges(root, range, { spawn = spawnSync } = {}) {
  return git(root, ['rev-list', '--min-parents=3', range], spawn).split(/\r?\n/).filter(Boolean);
}

// gitleaks 8.30.1 在 git log 出错时打 ERR、扫 0 个提交、退出 0：输出里有 ERR 级日志同样算没扫成（push.sh 第 5 步）。
export function gitleaksErrored(output) {
  return /(^|\s)ERR\s/m.test(String(output).replace(/\x1b\[[0-9;]*m/g, ''));
}

export function gitleaksArgs(range, ignorePath) {
  const args = ['git', '.', '--config', '.gitleaks.toml', '--redact', '--no-banner', `--log-opts=--remerge-diff ${range}`, '--exit-code', '1'];
  if (ignorePath) args.push('--gitleaks-ignore-path', ignorePath);
  return args;
}

function scanGitleaks(root, range, { spawn, env }) {
  const exe = env.CLUED_GITLEAKS || GITLEAKS.path;
  if (!existsSync(exe)) return { error: `找不到钉死的 gitleaks ${GITLEAKS.version}（${exe}）` };
  const digest = createHash('sha256').update(readFileSync(exe)).digest('hex');
  if (digest !== GITLEAKS.sha256) return { error: `${exe} 的 SHA-256 是 ${digest}，不是钉死的 gitleaks ${GITLEAKS.version}` };
  const ignore = path.join(os.tmpdir(), `push-preflight-${randomUUID()}.ignore`);
  try {
    if (existsSync(path.join(root, 'scripts/ci/reviewed_gitleaks.py'))) {
      spawn(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-S', 'scripts/ci/reviewed_gitleaks.py', '--config', '.gitleaks.toml', '--output', ignore],
        { cwd: root, encoding: 'utf8', windowsHide: true });
    }
    const run = spawn(exe, gitleaksArgs(range, existsSync(ignore) ? ignore : null), { cwd: root, encoding: 'utf8', windowsHide: true });
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    if (run.status === 1) return { finding: output.slice(-1500) };
    if (run.status !== 0) return { error: `gitleaks 没能跑完（退出 ${run.status ?? run.error?.message}）：${output.slice(-500)}` };
    if (gitleaksErrored(output)) return { error: `gitleaks 输出里有 ERR，没扫成：${output.slice(-500)}` };
    return {};
  } finally {
    rmSync(ignore, { force: true });
  }
}

// 全部规则一次跑完、一次报全：refused 是拒推的原因，error 是核不了的原因；两者都空才可推。
export function preflight(root, range, { spawn = spawnSync, env = process.env, scan = scanGitleaks } = {}) {
  const refused = [];
  const errors = [];
  if (!RANGE.test(range)) return { refused, errors: [`区间须是 <40 位基准>..<40 位提交>：${range}`] };
  try {
    const junk = junkFiles(root, range, { spawn });
    if (junk.length) refused.push(`提交历史里有代理留下的日志/结果文件：${junk.slice(0, 6).join(', ')}`);
  } catch (error) { errors.push(`核不了日志/结果文件：${error.message}`); }
  try {
    const octopus = octopusMerges(root, range, { spawn });
    if (octopus.length) refused.push(`有章鱼合并 ${octopus[0]}，gitleaks 扫不到它解冲突写的行`);
  } catch (error) { errors.push(`核不了章鱼合并：${error.message}`); }
  const result = scan(root, range, { spawn, env });
  if (result.finding !== undefined) refused.push(`gitleaks 有发现：${result.finding}`);
  if (result.error) errors.push(result.error);
  return { refused, errors };
}

function main(argv) {
  const at = (flag) => { const index = argv.indexOf(flag); return index >= 0 ? argv[index + 1] : undefined; };
  const root = at('--root');
  const range = at('--range');
  if (!root || !range) {
    console.error('用法：node scripts/ci/push-preflight.mjs --root <工作树> --range <基准>..<提交>');
    return 2;
  }
  const { refused, errors } = preflight(path.resolve(root), range);
  for (const line of refused) console.error(`被拒：${line}`);
  for (const line of errors) console.error(`核不了：${line}`);
  return errors.length ? 2 : refused.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
