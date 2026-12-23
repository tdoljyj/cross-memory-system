// Whimwren 改名 B5-T1 过渡：云端应用目录 apps/clued-cloud 将在一个纯挪 PR 里整体改名为 apps/whimwren-cloud。在那之前和之后，
// 按路径读这个应用的地方都从这里取目录：两个位置哪个存在就用哪个（两个都在时用新的），清单、服务器键与逻辑资源名统一按旧前缀
// （规范形）比较。挪完并清掉旧位置的回退（B8）之后，这个文件收敛成只认新位置。
// 只用 Node 标准库，不读环境：被选择器单独拷走（ci-required-selection.mjs SELECTOR_IMPORTS）也能加载。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLOUD_APP_OLD = 'apps/clued-cloud';
export const CLOUD_APP_NEW = 'apps/whimwren-cloud';
// 先新后旧：两个都在（挪动途中的工作树）时认新位置。
export const CLOUD_APP_DIRS = Object.freeze([CLOUD_APP_NEW, CLOUD_APP_OLD]);

const posix = (file) => String(file).replaceAll('\\', '/');
// 以 prefix 开头（整段：prefix 本身，或 prefix/ 之后还有内容）时返回其后的部分（'' 或 '/...'），否则 null。
const after = (file, prefix) => (file === prefix ? '' : file.startsWith(prefix + '/') ? file.slice(prefix.length) : null);

// 本文件所在检出的仓库根（scripts/ci 的上两级）。
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

// 仓库根下实际存在的应用目录（相对路径，正斜杠）；两个都不在时返回旧位置（调用方照旧报“找不到”）。
export function cloudAppDir(root, { exists = existsSync } = {}) {
  return CLOUD_APP_DIRS.find((dir) => exists(path.join(root, dir))) ?? CLOUD_APP_OLD;
}

// 仓库根下应用目录的绝对路径，后面可接应用内的相对段：cloudAppPath(root, 'app', 'supabase-public-config.ts')。
export function cloudAppPath(root, ...parts) {
  return path.join(root, cloudAppDir(root), ...parts);
}

// 应用的 package.json（拿 createRequire 从应用的依赖里取 yaml 等包用）；root 默认是本检出。
export const cloudPackageJson = (root = REPO_ROOT) => cloudAppPath(root, 'package.json');

// 规范形：新前缀改写成旧前缀，其余原样。用来和按旧路径写的清单、服务器的键（如隔离名单）、逻辑资源名比较。
export function canonicalCloudPath(file) {
  const text = posix(file);
  const rest = after(text, CLOUD_APP_NEW);
  return rest === null ? text : CLOUD_APP_OLD + rest;
}

// 同一个路径在另一个位置的写法（旧↔新）；不在应用目录下的路径返回 null。
export function cloudPathMirror(file) {
  const text = posix(file);
  const old = after(text, CLOUD_APP_OLD);
  if (old !== null) return CLOUD_APP_NEW + old;
  const renamed = after(text, CLOUD_APP_NEW);
  return renamed === null ? null : CLOUD_APP_OLD + renamed;
}

// 一个路径的两个同义写法（自己在前）；不在应用目录下的只有自己。
export const cloudPathAliases = (file) => [posix(file), cloudPathMirror(file)].filter((entry) => entry !== null);

// 一组路径或 glob，每个应用目录下的条目紧跟它在另一个位置的写法，顺序不变、不重复。
export function withCloudAliases(patterns) {
  const out = [];
  for (const pattern of patterns) for (const entry of cloudPathAliases(pattern)) if (!out.includes(entry)) out.push(entry);
  return out;
}

// 仓库相对路径在这个检出里的实际写法：应用目录下的路径改到 cloudAppDir(root) 之下，其余原样。
export function cloudPathIn(root, file, options) {
  const text = posix(file);
  const rest = after(text, CLOUD_APP_OLD) ?? after(text, CLOUD_APP_NEW);
  return rest === null ? text : cloudAppDir(root, options) + rest;
}

// 命令行给的应用目录（如 candidate/apps/clued-cloud）：它以两个应用目录之一结尾且自己不在时，换成同一父目录下存在的另一个；
// 其余原样。工作流和调用方按旧路径写死的参数，挪动前后都落到实际的目录。
export function existingCloudDir(dir, { exists = existsSync } = {}) {
  const text = posix(dir).replace(/\/+$/, '');
  const name = CLOUD_APP_DIRS.find((app) => text === app || text.endsWith('/' + app));
  if (!name || exists(dir)) return dir;
  const parent = text.slice(0, text.length - name.length);
  const other = CLOUD_APP_DIRS.map((app) => parent + app).find((candidate) => candidate !== text && exists(candidate));
  return other ?? dir;
}

// 某个提交里的应用目录（git ls-tree）：先新后旧；两个都没有、或 git 读不了时返回 null。
export function cloudAppDirAt(root, commit, { git = spawnSync } = {}) {
  for (const dir of CLOUD_APP_DIRS) {
    const result = git('git', ['ls-tree', '-d', '--name-only', commit, '--', dir], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (result.status === 0 && String(result.stdout ?? '').split('\n').includes(dir)) return dir;
  }
  return null;
}

// 某个提交里仓库相对路径的实际写法：应用目录下的路径改到 cloudAppDirAt 之下（那个提交没有应用目录时原样）。
export function cloudPathAt(root, commit, file, options) {
  const text = posix(file);
  const rest = after(text, CLOUD_APP_OLD) ?? after(text, CLOUD_APP_NEW);
  if (rest === null) return text;
  const dir = cloudAppDirAt(root, commit, options);
  return dir === null ? text : dir + rest;
}
