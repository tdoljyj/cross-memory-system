#!/usr/bin/env node
// 推送前检查的唯一一份规则（任务 d54f6375，规划 PLAN-agent-tests-all-machines-20261130 §1“推送前检查”）：
// push.sh 第 4、5 步（代理日志/结果文件拒推、章鱼合并拒推、钉死版本的 gitleaks 无发现）与定向测试入口
// （targeted-remote.mjs 推 refs/heads/whimwren-test/<sha> 之前）共用这里的同一套规则和声明，不各写一份。
//
//   node scripts/ci/push-preflight.mjs --root <工作树> --range <基准>..<提交>
//
// 退出 0：全部通过；1：拒推（原因逐条打印，一次报全）；2：核不了（git 或 gitleaks 跑不成），同样不推。
// 只引 node: 内置模块：推送钩子把这一个文件单独取出来跑（任务 ba2837ec）。
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inflateRawSync } from 'node:zlib';

// 代理留下的日志/结果文件：一旦进历史，删掉也还在（11-17）。与 push.sh 的 JUNK_RE 逐字同义。
export const JUNK_PATTERN = /\.log$|(^|\/)(outputs|gitleaks-verification|\.task-evidence|[^/]*-evidence|\.sites-runtime)\/|(^|\/)-o(\.md)?$|(^|\/)[^/]*(-o\.md|\.result\.md)$|(^|\/)(RESULT|REPORT)-[^/]*\.md$/;

// 钉死的 gitleaks：gitleaks 在哪、是什么的唯一来源（任务 ba2837ec）。键是“平台-架构”；官方发行包与包里 exe 的 SHA-256
// 都钉死（包摘要与官方 checksums.txt 一致）。路径由它推出：<家目录>/.cache/whimwren-tools/gitleaks-<版本>/<exe>，第一次用时自取。
// 只钉 win32-x64：推送前检查只在 Windows 的发起节点和 DESK 上跑（远端作业不走这里）。
export const GITLEAKS = {
  version: '8.30.1',
  assets: {
    'win32-x64': {
      archive: 'gitleaks_8.30.1_windows_x64.zip',
      archiveSha256: 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e',
      exe: 'gitleaks.exe',
      exeSha256: '17157e2ee8b76fc8b1d8bee607a250e34b8a8023c8bc81822d4b5ee4d78fcb7c',
    },
  },
};

const assetOf = (pin, platform, arch) => pin.assets?.[`${platform}-${arch}`] ?? null;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const digestOf = (file) => { try { return sha256(readFileSync(file)); } catch { return null; } };

// 缓存在家目录下：打包的 Windows 应用看到的 AppData 会被重定向（同 local-verify.mjs 的缓存）。本平台没钉死的为 null。
export function gitleaksCachePath({ home = os.homedir(), pin = GITLEAKS, platform = process.platform, arch = process.arch } = {}) {
  const asset = assetOf(pin, platform, arch);
  return asset ? path.join(home, '.cache', 'whimwren-tools', `gitleaks-${pin.version}`, asset.exe) : null;
}

// 只查不取：缓存里有、摘要对才返回路径，否则 null（测试用，不访问网络）。
export function cachedGitleaks({ home = os.homedir(), pin = GITLEAKS, platform = process.platform, arch = process.arch } = {}) {
  const exe = gitleaksCachePath({ home, pin, platform, arch });
  return exe && digestOf(exe) === assetOf(pin, platform, arch).exeSha256 ? exe : null;
}

// 从 zip 里只取一项（中央目录按名找，deflate 或存储），纯 node，不调 tar、不看 PATH。zip64 不认。
function unzipOne(zip, name) {
  const floor = Math.max(0, zip.length - 22 - 0xffff);
  let end = -1;
  for (let at = zip.length - 22; at >= floor; at--) if (zip.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  if (end < 0) throw new Error('不是 zip（找不到中央目录结尾）');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let index = 0; index < count; index++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const entry = zip.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (entry !== name) continue;
    if (size === 0xffffffff || local === 0xffffffff) throw new Error(`${name} 是 zip64 项，不认`);
    if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error('zip 本地头损坏');
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    if (method === 8) return inflateRawSync(data);
    if (method === 0) return Buffer.from(data);
    throw new Error(`${name} 的压缩方式 ${method} 不认`);
  }
  throw new Error(`包里没有 ${name}`);
}

// 网络类失败（连不上、5xx、读包体断开）才重试，同 push.sh 的 retry：共 3 次，间隔 3、6 秒。摘要不符、404 不重试。
const TRIES = 3;
class NetworkError extends Error {}

async function download(url, fetch) {
  let response;
  try { response = await fetch(url, { redirect: 'follow' }); } catch (error) { throw new NetworkError(error.cause?.message ? `${error.message}（${error.cause.message}）` : error.message); }
  if (response.status >= 500) throw new NetworkError(`HTTP ${response.status}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  try { return Buffer.from(await response.arrayBuffer()); } catch (error) { throw new NetworkError(`读包体失败：${error.message}`); }
}

// 解析钉死的 gitleaks：缓存在、摘要对就用；不在或坏了就从 GitHub Release 取，核包摘要、只解 exe、核 exe 摘要，
// 写临时名后原子 rename 落位（坏缓存被覆盖，不用人去删）。返回 { exe } 或 { error }（带原因与第几次），临时文件不留。
export async function resolveGitleaks({ home = os.homedir(), fetch = globalThis.fetch, pin = GITLEAKS, platform = process.platform,
  arch = process.arch, sleep = delay } = {}) {
  const asset = assetOf(pin, platform, arch);
  if (!asset) return { error: `本平台（${platform}-${arch}）没有钉死的 gitleaks 发行包` };
  const exe = gitleaksCachePath({ home, pin, platform, arch });
  if (digestOf(exe) === asset.exeSha256) return { exe };
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${pin.version}/${asset.archive}`;
  const failed = (attempt, reason) => ({ error: `取不到钉死的 gitleaks ${pin.version}（${url}，第 ${attempt} 次）：${reason}` });
  for (let attempt = 1; ; attempt++) {
    let zip;
    try { zip = await download(url, fetch); } catch (error) {
      if (error instanceof NetworkError && attempt < TRIES) { await sleep(attempt * 3000); continue; }
      return failed(attempt, error.message);
    }
    const archiveDigest = sha256(zip);
    if (archiveDigest !== asset.archiveSha256) return failed(attempt, `发行包摘要不符：${asset.archive} 的 SHA-256 是 ${archiveDigest}，钉死的是 ${asset.archiveSha256}`);
    let bytes;
    try { bytes = unzipOne(zip, asset.exe); } catch (error) { return failed(attempt, `解不出 ${asset.exe}：${error.message}`); }
    const exeDigest = sha256(bytes);
    if (exeDigest !== asset.exeSha256) return failed(attempt, `${asset.exe} 摘要不符：SHA-256 是 ${exeDigest}，钉死的是 ${asset.exeSha256}`);
    const temp = `${exe}.${process.pid}-${randomUUID()}.tmp`;
    try {
      mkdirSync(path.dirname(exe), { recursive: true });
      writeFileSync(temp, bytes, { mode: 0o755 });
      renameSync(temp, exe);
    } catch (error) {
      // 两个进程同时取：rename 输了但目标已在、摘要对，就算成功。
      if (digestOf(exe) !== asset.exeSha256) return failed(attempt, `落位 ${exe} 失败：${error.message}`);
    } finally {
      // 删临时文件尽力而为：杀软占用、只读时 rmSync 抛 EPERM/EBUSY，不能盖掉上面的结果。
      try { rmSync(temp, { force: true }); } catch { /* 留下的 .tmp 不影响缓存判定 */ }
    }
    return { exe };
  }
}

const RANGE = /^[0-9a-f]{40}\.\.[0-9a-f]{40}$/;

function git(root, args, spawn) {
  const run = spawn('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} 退出 ${run.status ?? run.error?.message}：${String(run.stderr ?? '').trim()}`);
  return String(run.stdout ?? '');
}

// 只看本次带进历史的新内容：新增、改动、类型变化（含内容有改的改名，按新增算）。原样改名（相似度 100%）与删除不算：
// 内容早已在历史里，挪位置或删掉都不会让它“新进历史”（12-19 B8-A1 把 main 上已有的证据文件挪进 archive/ 被误拒）。
export function junkFiles(root, range, { spawn = spawnSync } = {}) {
  const names = git(root, ['log', '--format=', '--name-only', '--find-renames=100%', '--diff-filter=ACMT', range], spawn)
    .split(/\r?\n/).filter(Boolean);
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

// 规则与忽略表只认基准上的那一份：被扫的提交或工作树改了它们，不能借此放过自己带进来的密钥。
// .gitleaks.toml 必须有；其余没有就不用。
const BASE_RULES = ['.gitleaks.toml', '.gitleaksignore', 'scripts/ci/reviewed_gitleaks.py', 'scripts/ci/reviewed_gitleaks_historical.py'];

// 把基准上的规则文件按原路径写进 dir（git show <基准>:<路径>，原样字节）。返回写出的路径集合。
function writeBaseRules(root, base, dir, spawn) {
  const written = new Set();
  for (const name of BASE_RULES) {
    const exists = spawn('git', ['cat-file', '-e', `${base}:${name}`], { cwd: root, windowsHide: true });
    if (exists.status !== 0) continue;
    const shown = spawn('git', ['show', `${base}:${name}`], { cwd: root, windowsHide: true, maxBuffer: Infinity });
    if (shown.status !== 0) throw new Error(`git show ${base}:${name} 退出 ${shown.status ?? shown.error?.message}`);
    const target = path.join(dir, ...name.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, shown.stdout);
    written.add(name);
  }
  return written;
}

// gitleaks 和生成忽略表的脚本都在临时规则目录里跑（gitleaks 从被扫目录读 .gitleaksignore，脚本按 --config 的目录
// 找自己的 git 仓库），提交历史经 GIT_DIR 读被扫的仓库。gitleaks 本身由 resolveGitleaks 按钉死表解析
// （home、fetch、pin、sleep 原样交给它，测试替换）。
export async function scanGitleaks(root, range, { spawn = spawnSync, env = process.env, home, fetch, pin, sleep } = {}) {
  const resolved = await resolveGitleaks({ home, fetch, pin, sleep });
  if (resolved.error) return { error: resolved.error };
  const { exe } = resolved;
  const [base] = String(range).split('..');
  const ignore = path.join(os.tmpdir(), `push-preflight-${randomUUID()}.ignore`);
  const rules = mkdtempSync(path.join(os.tmpdir(), 'push-preflight-rules-'));
  try {
    let written;
    let gitDir;
    try {
      written = writeBaseRules(root, base, rules, spawn);
      gitDir = path.resolve(root, git(root, ['rev-parse', '--absolute-git-dir'], spawn).trim());
    } catch (error) { return { error: `取不出基准的 gitleaks 规则：${error.message}` }; }
    if (!written.has('.gitleaks.toml')) return { error: `基准 ${base} 上没有 .gitleaks.toml` };
    const scanEnv = { ...env, GIT_DIR: gitDir };
    if (written.has('scripts/ci/reviewed_gitleaks.py')) {
      spawn(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-S', 'scripts/ci/reviewed_gitleaks.py', '--config', '.gitleaks.toml', '--output', ignore],
        { cwd: rules, env: scanEnv, encoding: 'utf8', windowsHide: true });
    }
    const run = spawn(exe, gitleaksArgs(range, existsSync(ignore) ? ignore : null), { cwd: rules, env: scanEnv, encoding: 'utf8', windowsHide: true });
    const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    if (run.status === 1) return { finding: output.slice(-1500) };
    if (run.status !== 0) return { error: `gitleaks 没能跑完（退出 ${run.status ?? run.error?.message}）：${output.slice(-500)}` };
    if (gitleaksErrored(output)) return { error: `gitleaks 输出里有 ERR，没扫成：${output.slice(-500)}` };
    return {};
  } finally {
    rmSync(ignore, { force: true });
    rmSync(rules, { recursive: true, force: true });
  }
}

// 全部规则一次跑完、一次报全：refused 是拒推的原因，error 是核不了的原因；两者都空才可推。
export async function preflight(root, range, { spawn = spawnSync, env = process.env, home, fetch, pin, sleep, scan = scanGitleaks } = {}) {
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
  let result;
  try { result = await scan(root, range, { spawn, env, home, fetch, pin, sleep }); } catch (error) { result = { error: `gitleaks 跑不成：${error.message}` }; }
  if (result.finding !== undefined) refused.push(`gitleaks 有发现：${result.finding}`);
  if (result.error) errors.push(result.error);
  return { refused, errors };
}

async function main(argv) {
  const at = (flag) => { const index = argv.indexOf(flag); return index >= 0 ? argv[index + 1] : undefined; };
  const root = at('--root');
  const range = at('--range');
  if (!root || !range) {
    console.error('用法：node scripts/ci/push-preflight.mjs --root <工作树> --range <基准>..<提交>');
    return 2;
  }
  let refused;
  let errors;
  try { ({ refused, errors } = await preflight(path.resolve(root), range)); } catch (error) {
    // 任何异常都是“核不了”（退出 2），不能落成 1（拒推）。
    console.error(`核不了：${error.message}`);
    return 2;
  }
  for (const line of refused) console.error(`被拒：${line}`);
  for (const line of errors) console.error(`核不了：${line}`);
  return errors.length ? 2 : refused.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
