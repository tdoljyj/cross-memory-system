import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const exec = promisify(execFile);
const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const app = 'apps/whimwren-cloud';
const migrations = `${app}/supabase/migrations`;
// 节点调用契约（任务 976a131c）：每代一个契约文件，只调用包内节点客户端入口、只断言客户端返回；回放取上一代的那份。
export const CONTRACT_FILE = `${app}/tests/fleet-node-contract-db.test.mjs`;
// 契约的共用夹具（布置、注入点桥、覆盖闸）：回放取候选的，连同它在 tests 目录里的相对导入闭包，以及闭包用到而旧提交没有的仓库文件。
export const CONTRACT_FIXTURE = `${app}/tests/fleet-node-contract-fixture.mjs`;
// Whimwren 改名 B8：契约按新名调用，覆盖闸把旧前缀的同名函数与 whimwren_X 算作同一接口（只认去前缀后同名），所以回放已封存的
// 契约时，它调旧名或新名都算覆盖；旧名能否应答仍由它自己的调用断言决定，这里不代答。
export const CONTRACT_SUITE = 'fleet-contract';
const sha = /^[0-9a-f]{40}$/;

// 同时散列路径、模式与实际 blob 字节，Windows 和 Linux 对同一提交得出同一摘要。
export function migrationTreeDigest(commit, root = checkout) {
  if (!sha.test(commit)) throw new Error('FLEET_PREVIOUS_TEST_SUBJECT_REFUSED');
  const listed = execFileSync('git', ['ls-tree', '-rz', commit, '--', migrations], { cwd: root, maxBuffer: 4 << 20 });
  if (!listed.length) throw new Error('FLEET_PREVIOUS_MIGRATIONS_MISSING');
  const objects = listed.toString('utf8').slice(0, -1).split('\0').map(record => {
    const match = /^\d{6} blob ([0-9a-f]{40})\t/.exec(record);
    if (!match) throw new Error('FLEET_PREVIOUS_MIGRATIONS_INVALID');
    return match[1];
  });
  const blobs = execFileSync('git', ['cat-file', '--batch'], { cwd: root, input: objects.join('\n') + '\n', maxBuffer: 64 << 20 });
  return createHash('sha256').update(listed).update(blobs).digest('hex');
}

// 顶层导出名；夹具只用 export const/function/class 与 export { } 两种写法。
export function exportNames(source) {
  const names = new Set();
  for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:function\s*\*?|const|let|var|class)\s*([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  if (/^export\s+default\b/m.test(source)) names.add('default');
  for (const m of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) { const name = part.trim().split(/\s+as\s+/).pop(); if (name) names.add(name); }
  }
  return names;
}

// 选择器把测试结果写在 stdout，execFile 的报错只带命令行与 stderr。失败时带出：退出码，node 测试自带的“failing tests”
// 汇总（失败用例名与断言原文），选择器每条失败命令的判定行，以及 stdout、stderr 的末尾几行；:: 开头的工作流命令行不带出。
export function replayFailureDetail({ code, signal, stdout = '', stderr = '' } = {}) {
  const lines = text => String(text).replace(/\r\n/g, '\n').split('\n').filter(line => line.trim() && !line.startsWith('::'));
  const out = lines(stdout);
  const failing = [...String(stdout).replace(/\r\n/g, '\n').matchAll(/^✖ failing tests:\n[\s\S]*?(?=^::|(?![\s\S]))/gm)]
    .flatMap(match => lines(match[0]));
  const verdicts = out.filter(line => /^[\w-]+: .+ exited \d+$/.test(line));
  return [`选择器退出 ${code ?? '?'}${signal ? `（信号 ${signal}）` : ''}`,
    ...new Set([...failing, ...verdicts, ...out.slice(-5), ...lines(stderr).slice(-5)])].join('\n');
}

// ------------------------------------------------------------------ the node contract (task 976a131c)

const RESIDENT_UNIVERSAL = 'work/independent-ci-resident-v1/rollout/fleet/universal.mjs';
const STATIC_IMPORT = /^\s*(?:import|export)\s*(?:[\w*{}\s,$]*?\s*from\s*)?(['"])([^'"\n]+)\1/gm;

// The files of a commit's package, by the tree's own selectTree (universal.mjs at root): what a contract may import.
export async function packageFilesOf(root, commit) {
  if (!sha.test(commit)) throw new Error('FLEET_PREVIOUS_TEST_SUBJECT_REFUSED');
  const listing = new Map();
  const raw = execFileSync('git', ['ls-tree', '-rz', commit], { cwd: root, maxBuffer: 1 << 28 }).toString('utf8');
  for (const record of raw.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const [mode, , oid] = record.slice(0, tab).split(' ');
    listing.set(record.slice(tab + 1), { mode, oid });
  }
  const read = async paths => {
    const out = execFileSync('git', ['cat-file', '--batch'], { cwd: root, input: paths.map(p => listing.get(p).oid).join('\n') + '\n', maxBuffer: 1 << 30 });
    const blobs = new Map();
    let at = 0;
    for (const p of paths) {
      const eol = out.indexOf(10, at);
      const size = Number(out.subarray(at, eol).toString('latin1').split(' ')[2]);
      blobs.set(p, out.subarray(eol + 1, eol + 1 + size));
      at = eol + 1 + size + 1;
    }
    return blobs;
  };
  const { selectTree } = await import(pathToFileURL(path.join(root, RESIDENT_UNIVERSAL)).href);
  return new Set(await selectTree(listing, read));
}

// What a contract file may hold (the self-run and the replay hold it to the same rules): calls of the package's node clients and
// assertions on what they return. A database handle, the internal schema or SQL would let it assert server rules instead; a
// platform branch or a skip would let it pass having checked nothing; a direct call of an injection point would bypass the
// client. Imports: node:*, the package's files (packageFiles, repository paths) and the contract fixture. Every finding at once.
const SHAPE_RULES = [
  [/\.query\s*\(/g, 'a database handle (.query()'],
  [/\bwhimwren_private\b/g, 'the internal schema (whimwren_private)'],
  [/\bdb\s*\.\s*admin\b/g, 'a database handle (db.admin)'],
  [/\b(?:select\s+(?:public\.|to_jsonb\b|\*\s+from\b)|insert\s+into\b|delete\s+from\b|update\s+[a-z_][\w.]*\s+set\b|create\s+(?:or\s+replace\s+)?(?:table|function|role|schema)\b|set\s+(?:local\s+)?role\b|(?:grant|revoke)\s+(?:execute|select|usage|all|insert|update|delete)\b)/gi, 'SQL'],
  [/\bprocess\s*\.\s*platform\b/g, 'a platform branch (process.platform)'],
  [/\.\s*(?:skip|todo)\s*\(|\b(?:skip|todo)\s*:/g, 'a skip (.skip / .todo / skip: / todo:)'],
  [/\bseams\s*\.\s*[A-Za-z_$][\w$]*\s*\(/g, 'a direct call of an injection point (seams.<x>())'],
  [/\bimport\s*\(|\brequire\s*\(/g, 'a dynamic import'],
];
export function assertContractShape(source, { file = CONTRACT_FILE, packageFiles }) {
  const findings = [];
  const lineOf = index => source.slice(0, index).split('\n').length;
  for (const [rule, what] of SHAPE_RULES) {
    for (const m of source.matchAll(rule)) findings.push(`${file}:${lineOf(m.index)}: ${what}: ${m[0].trim()}`);
  }
  for (const m of source.matchAll(STATIC_IMPORT)) {
    const spec = m[2];
    if (spec.startsWith('node:')) continue;
    const target = /^\.\.?\//.test(spec) ? path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)) : null;
    if (target !== null && (target === CONTRACT_FIXTURE || packageFiles.has(target))) continue;
    findings.push(`${file}:${lineOf(m.index)}: an import from outside the package and the contract fixture: ${spec}`);
  }
  if (findings.length) throw new Error(`FLEET_PREVIOUS_CONTRACT_SHAPE_REFUSED\n${findings.sort((a, b) => lineOf0(a) - lineOf0(b) || (a < b ? -1 : 1)).join('\n')}`);
}
const lineOf0 = finding => Number(/:(\d+): /.exec(finding)?.[1] ?? 0);

// The names a source imports from one relative module (import { a, b as c } from './x.mjs').
function importedNames(source, file, from) {
  const names = new Set();
  for (const m of source.matchAll(/^\s*import\s*\{([^}]*)\}\s*from\s*(['"])([^'"\n]+)\2/gm)) {
    if (path.posix.normalize(path.posix.join(path.posix.dirname(file), m[3])) !== from) continue;
    for (const part of m[1].split(',')) { const name = part.trim().split(/\s+as\s+/)[0]; if (name) names.add(name); }
  }
  return names;
}

// The contract fixture and the files of the tests directory it imports, transitively, as the candidate has them.
// A file they import from elsewhere in the repository comes along only when the previous commit does not have it (task 2027641b: a new helper in scripts/ci); one it has stays the previous commit's, so the
// replay never swaps the package under test.
export async function contractFixtureClosure(commit, previous, options) {
  const at = async (ref, file) => (await exec('git', ['ls-tree', '--name-only', ref, '--', file], options)).stdout.trim() !== '';
  const dir = `${app}/tests/`;
  const seen = new Set(), todo = [CONTRACT_FIXTURE];
  const sources = new Map();
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    let source;
    try { source = (await exec('git', ['show', `${commit}:${file}`], options)).stdout; }
    catch { throw new Error(`FLEET_PREVIOUS_CONTRACT_FIXTURE_MISSING ${file}`); }
    sources.set(file, source);
    for (const m of source.matchAll(STATIC_IMPORT)) {
      if (!/^\.\.?\//.test(m[2])) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[2]));
      if (seen.has(target)) continue;
      if (target.startsWith(dir) || (!await at(previous.commit, target) && await at(commit, target))) todo.push(target);
    }
  }
  return { files: [...seen].sort(), fixture: sources.get(CONTRACT_FIXTURE) };
}

// 上一代提交自己的契约；没有即 FLEET_PREVIOUS_CONTRACT_MISSING，不静默放行。
async function previousContract(previousCommit, options) {
  const listed = (await exec('git', ['ls-tree', '--name-only', previousCommit, '--', CONTRACT_FILE], options)).stdout.trim();
  if (!listed) throw new Error('FLEET_PREVIOUS_CONTRACT_MISSING');
  return { source: (await exec('git', ['show', `${previousCommit}:${CONTRACT_FILE}`], options)).stdout };
}

// The new path (task 976a131c): the previous generation's node contract (its clients, its assertions), run in a tree of the
// previous commit with the candidate's migrations and the candidate's contract fixture, on isolated PostgreSQL, on Windows (the
// fleet-contract suite). The evidence is status, commit, previousCommit and migrationsSha256;
// files names the one contract file. The pull request's replay (fleet-previous-contract-db.test.mjs) runs it now; the release
// preflight takes it with its Windows replay job.
export async function previousContractCheck({ commit, previous, timeoutMs, root = checkout, testReader }) {
  if (!sha.test(commit) || !sha.test(previous.commit) || commit === previous.commit) throw new Error('FLEET_PREVIOUS_TEST_SUBJECT_REFUSED');
  const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-previous-contract-'));
  const tree = path.join(stage, 'tree');
  // No limit of its own: the workflow step's timeout-minutes and the selector's own hang guard stop a hang. A caller may still pass one.
  const signal = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  // The isolated cluster and the previous contract receive no publisher credentials or database configuration. The
  // The npm store name (WHIMWREN_CI_NPM_CACHE) and the local-verify names are only where the dependency store and local-verify's cache are (paths), so
  // the replay reads what the node already holds.
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|HOME|USERPROFILE|LOCALAPPDATA|PROGRAMDATA|PUBLIC|TEMP|TMP|TMPDIR|LANG|LC_ALL|WHIMWREN_CI_NPM_CACHE|WHIMWREN_LOCAL_VERIFY_HOME|WHIMWREN_DEV_ROOT|WHIMWREN_LOCAL_SUITE_FULL_OUTPUT)$/i;
  // The replay reads the selector's full output (ℹ summaries, failing block), so it declares it explicitly: the entry's
  // teeSuiteOutput then pipes everything through instead of writing a log file and showing only the failure summary.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name))),
    WHIMWREN_LOCAL_SUITE_FULL_OUTPUT: '1' };
  const options = { cwd: root, env, ...(signal ? { signal } : {}), windowsHide: true, maxBuffer: 64 * 1024 * 1024 };
  // Progress on stderr, so a slow or stuck replay says which stage it is in.
  const started = Date.now();
  const progress = (what) => console.error(`replay: ${what} ${Math.round((Date.now() - started) / 1000)}s`);
  try {
    progress('ancestor check');
    await exec('git', ['merge-base', '--is-ancestor', previous.commit, commit], options);
    progress('contract extraction');
    const contract = await previousContract(previous.commit, options);
    const fixture = await contractFixtureClosure(commit, previous, options);
    progress('clone');
    await exec('git', ['clone', '--shared', '--no-checkout', '--no-tags', '--template=',
      '--config', 'core.longpaths=true', '--', root, tree], options);
    const stagedOptions = { ...options, cwd: tree };
    progress('checkout');
    await exec('git', ['checkout', '--detach', previous.commit], stagedOptions);
    await exec('git', ['update-ref', 'refs/remotes/origin/main', commit], stagedOptions);
    // The contract's shape, by the previous package's file list; the names it imports from the fixture, by the candidate's.
    assertContractShape(contract.source, { file: CONTRACT_FILE, packageFiles: await packageFilesOf(tree, previous.commit) });
    const have = exportNames(fixture.fixture);
    const missing = [...importedNames(contract.source, CONTRACT_FILE, CONTRACT_FIXTURE)].filter(name => !have.has(name)).sort();
    if (missing.length) throw new Error(`FLEET_PREVIOUS_SHARED_FIXTURE_EXPORT_MISSING ${missing.map(name => `${CONTRACT_FIXTURE}:${name}`).join(', ')}`);
    // Only the worktree changes; the index stays the previous commit's (the fixture's coverage gate reads the package from it).
    progress('restore');
    await exec('git', ['restore', `--source=${commit}`, '--worktree', '--', migrations, ...fixture.files], stagedOptions);
    let stdout;
    try {
      progress('selector start');
      const run = exec(process.execPath, [path.join(root, 'scripts/ci/ci-required-selection.mjs'),
        '--root', tree, '--run-files', CONTRACT_SUITE, CONTRACT_FILE, '--only-named',
        ...(testReader === undefined ? [] : ['--runtime-reader', testReader])], options);
      // The selector's output goes to stderr as it comes; the verdict is still read from the buffered stdout.
      run.child.stdout.on('data', (chunk) => process.stderr.write(chunk));
      ({ stdout } = await run);
      progress('selector end');
    } catch (error) {
      if (signal?.aborted || error.stdout === undefined) throw error;
      throw new Error(`FLEET_PREVIOUS_TESTS_FAILED\n${replayFailureDetail(error)}`, { cause: error });
    }
    if (!/^ℹ pass [1-9][0-9]*$/m.test(stdout) || !/^ℹ skipped 0$/m.test(stdout) || /^ℹ (?:skipped|cancelled) [1-9]/m.test(stdout)) {
      throw new Error('FLEET_PREVIOUS_TESTS_NOT_EXECUTED');
    }
    return { status: 'PASS', commit, previousCommit: previous.commit, migrationsSha256: migrationTreeDigest(commit, root), files: [CONTRACT_FILE] };
  } finally {
    await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}
