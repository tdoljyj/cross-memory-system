// 云端应用目录只有 apps/whimwren-cloud。
// 只用 Node 标准库，不读环境：被选择器单独拷走（ci-required-selection.mjs SELECTOR_IMPORTS）也能加载。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CLOUD_APP = 'apps/whimwren-cloud';

const posix = (file) => String(file).replaceAll('\\', '/');

// 本文件所在检出的仓库根（scripts/ci 的上两级）。
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export const cloudAppDir = () => CLOUD_APP;

// 仓库根下应用目录的绝对路径，后面可接应用内的相对段：cloudAppPath(root, 'app', 'supabase-public-config.ts')。
export const cloudAppPath = (root, ...parts) => path.join(root, CLOUD_APP, ...parts);

// 应用的 package.json（拿 createRequire 从应用的依赖里取 yaml 等包用）；root 默认是本检出。
export const cloudPackageJson = (root = REPO_ROOT) => cloudAppPath(root, 'package.json');

// 仓库相对路径统一成 POSIX 分隔符。
export const canonicalCloudPath = (file) => posix(file);

export const cloudPathAliases = (file) => [canonicalCloudPath(file)];
export const withCloudAliases = (patterns) => [...new Set(patterns.map(canonicalCloudPath))];
export const cloudPathIn = (_root, file) => canonicalCloudPath(file);
