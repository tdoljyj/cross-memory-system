// Whimwren rename B5 transition: the cloud app's directory apps/clued-cloud moves to apps/whimwren-cloud in one pure-move pull
// request. Until that lands and after it, every place in this package that reads the app by path takes it from here: in the
// tree being read (a checkout on disk, a git tree at a commit, a listing), the new directory when it is there, else the old one.
// Logical names stay in the old form (canonicalCloudPath): manifest entries, evidence, the naming scan's keys, migration file
// names. Self-contained (this package does not import scripts/ci/cloud-app.mjs, which ships outside it); only the Node standard
// library. Once the old directory is gone everywhere (B8), this file narrows to the new directory alone.
import { existsSync } from 'node:fs';
import path from 'node:path';

export const CLOUD_APP_OLD = 'apps/clued-cloud';
export const CLOUD_APP_NEW = 'apps/whimwren-cloud';
// New first: in a tree that holds both (mid-move), the new directory wins.
export const CLOUD_APP_DIRS = Object.freeze([CLOUD_APP_NEW, CLOUD_APP_OLD]);

const posix = file => String(file).replaceAll('\\', '/');
// The part after the prefix ('' or '/...') when the path is the prefix itself or lies under it, else null.
const after = (file, prefix) => (file === prefix ? '' : file.startsWith(prefix + '/') ? file.slice(prefix.length) : null);
const restOf = file => after(file, CLOUD_APP_OLD) ?? after(file, CLOUD_APP_NEW);

// The old (canonical) form of a repository path: a path under the new directory is written under the old one, any other as is.
export function canonicalCloudPath(file) {
  const text = posix(file);
  const rest = after(text, CLOUD_APP_NEW);
  return rest === null ? text : CLOUD_APP_OLD + rest;
}

// The spellings of one repository path to try, new directory first; a path outside the app has only itself.
export function cloudPathCandidates(file) {
  const text = posix(file);
  const rest = restOf(text);
  return rest === null ? [text] : CLOUD_APP_DIRS.map(dir => dir + rest);
}

// The spelling of a repository path that `has` finds (has(repositoryPath) -> boolean), new directory first; when neither is
// found, the path in its canonical form, so the caller's "missing" error names the path as before.
export function cloudPathWhere(file, has) {
  return cloudPathCandidates(file).find(candidate => has(candidate)) ?? canonicalCloudPath(file);
}

// The spelling of a repository path in the checkout at `root` on disk.
export const cloudPathOnDisk = (root, file, { exists = existsSync } = {}) =>
  cloudPathWhere(file, candidate => exists(path.join(root, ...candidate.split('/'))));

// Reads a repository path with read(repositoryPath) (a git show at a commit, a readFileSync under a root, ...), trying the new
// directory first: the first spelling that reads is the answer. When every spelling fails, the error is the canonical path's.
export function readCloudPath(read, file) {
  const candidates = cloudPathCandidates(file);
  const canonical = canonicalCloudPath(file);
  for (const candidate of candidates) {
    if (candidate === canonical) continue;
    try { return read(candidate); } catch { /* the other spelling next */ }
  }
  return read(canonical);
}
