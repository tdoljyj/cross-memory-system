#!/usr/bin/env node
// Every test file in the repository runs in a required suite or is listed in ci-uncovered-tests.json, with why
// (FABLE-tests-outside-required-suites-20261121 §2; Whimwren Task 700f2b68). A test no required check runs goes red
// unnoticed: the Connect release tests, the fleet publishing tools and the database tests each did.
//
//   node scripts/ci/check-tests-covered.mjs [--root <checkout>] [--base <main commit>]
//
// A test file is a tracked *.test.{mjs,js,cjs,ts}, test_*.py, *_test.py, test-*.ps1 or *.Tests.ps1, wherever it is
// (FABLE-defect-remediation-plan-20261124 §3.6: the whole checkout by file name). It runs when a suite command takes it:
// each command of SUITE_COMMANDS expanded by the selection's own expandArgv and read by its filterCommand (the
// files --run-files would run), or when a running test imports it at the top level or invokes it through a registered
// PowerShell call. Fails on:
//   - a test file that does not run and is not listed;
//   - a listed file that runs, no longer exists, or is no test file and no runner file (below); a listed pattern
//     that matches none of them, or matches a file that runs: remove or narrow the entry;
//   - an entry without a known kind, a reason of 20 characters or a Whimwren Task id; a pattern of any kind but
//     archive; an other-workflow entry whose workflow file is missing, has no pull_request trigger or does not
//     name the test;
//   - a file that imports a test runner (node:test, or a Python unittest TestCase) under a name that is no test
//     file name, when no test file imports it and no suite runs it: rename it, or list it;
//   - a test registered for one platform only (if (process.platform === 'win32') { test(...) }, or
//     { skip: process.platform !== 'win32' }) in a file whose suites run on other platforms only, unless platformGaps of
//     ci-uncovered-tests.json lists it (file, line, platform, reason, Task); an entry no such registration matches
//     (2f404059: the Windows cases of a file only a Linux suite ran never ran in CI);
//   - growth against the base (--base, else CI_BASE_SHA, else the newest origin/main commit HEAD contains), read from
//     git: an entry of ci-uncovered-tests.json the base does not list, once the base's table has SHRINKING_SCHEMA; a
//     file an archive pattern matches that the base does not have (an archive is sealed: no new test hides under it,
//     whatever the base's schema); a base it cannot read. An entry or file git sees as renamed from one of the base
//     (git diff -M <base>, the old path gone) is that one, not growth. The table only shrinks: a file leaves it when a suite runs it.
// 子进程助手用 --runtime-reader 上报调用者。实际测试操作数由选择器在派发时核对。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CI_SCRIPT_TEST_DIRS, SUITE_COMMANDS, SUITES, commandArgv, commandIn, expandArgv, filterCommand, globToRegExp, hostPlatform,
  requiredCommands, selectSuites, selectWithCandidate, suitePlatforms, unitTestFiles } from './ci-required-selection.mjs';
import { CLOUD_APP_DIRS, cloudAppDir, cloudPathMirror } from './cloud-app.mjs';
import { renamesSince } from './test-clock-scan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, '../..');
export const TABLE_PATH = 'scripts/ci/ci-uncovered-tests.json';
// A table of this schema only shrinks against the base: the change that brought the rule listed the gaps of its day.
export const SHRINKING_SCHEMA = 'whimwren.ci-uncovered-tests/2';
// B4 改名：新名 whimwren.ci-uncovered-tests/2 与旧名是同一条规则：基准是其中一个，候选是其中一个就算没变；表本身换写新名另一个 PR。
export const SHRINKING_SCHEMAS = Object.freeze(['whimwren.ci-uncovered-tests/2', SHRINKING_SCHEMA]);
export const KINDS = ['environment', 'stale-or-suspect', 'other-workflow', 'unsorted', 'archive'];
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NODE_SOURCE = /\.(?:mjs|js|cjs|ts)$/;
// Registration-level platform gates (2f404059): a skip option on process.platform, or an if on it whose block opens with a
// test registration. A branch inside a test body registers nothing and is not one. only is the comparison that admits the
// registration: { skip: process.platform !== 'win32' } and if (process.platform === 'win32') { test(...) } run on win32 only.
const PLATFORM_GATES = [
  /\bskip\s*:\s*process\.platform\s*(===|!==)\s*(['"])([\w-]+)\2/g,
  /\bif\s*\(\s*process\.platform\s*(===|!==)\s*(['"])([\w-]+)\2\s*\)\s*\{?(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:await\s+)?(?:t\.)?(?:test|describe|it)\s*\(/g,
].map((pattern, index) => ({ pattern, only: index === 0 ? '!==' : '===' }));

export const isTestFile = (file) => /\.test\.(?:mjs|js|cjs|ts)$/.test(file) || /(?:^|\/)test_[^/]*\.py$/.test(file) || /_test\.py$/.test(file) ||
  /(?:^|\/)test-[^/]*\.ps1$/.test(file) || /\.Tests\.ps1$/.test(file);

export function trackedFiles(root) {
  return execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\0').filter(Boolean);
}

const readOr = (root, file) => {
  try {
    return readFileSync(path.join(root, file), 'utf8');
  } catch {
    return null;
  }
};
const resolve = (from, spec) => path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));

// Coverage by import counts a top-level static import declaration only: a line that starts with `import` outside
// block comments and template strings. An import in a comment, a string or a function body is no coverage, nor a
// TypeScript `import type`, which is erased before the module runs.
export const topLevelImports = (source) => [...source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/`(?:\\[\s\S]|[^\\`])*`/g, '``')
  .matchAll(/^import\s+(?!type\s+(?:[{*]|[\w$]+\s+from\b))(?:[^'";]*?\bfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]/gm)].map((match) => match[1]);
// Any relative module a file reaches: static, dynamic, export-from, side-effect and require.
const relativeReferences = (source, accept = () => true) => [...source.matchAll(
  /\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)]
  .filter(accept).map((match) => ({ spec: match[1] ?? match[2] ?? match[3], style: match[3] ? 'require' : 'import' }))
  .filter(({ spec }) => spec.startsWith('./') || spec.startsWith('../'));
const relativeSpecifiers = (source) => relativeReferences(source).map(({ spec }) => spec);
const RUNNER = 'node:' + 'test';
const importsRunner = (file, source) => (NODE_SOURCE.test(file)
  ? [...source.matchAll(/\b(?:from\s*|import\s*\(?\s*|require\(\s*)['"]([^'"]+)['"]/g)].some((match) => match[1] === RUNNER)
  : file.endsWith('.py') && /^\s*class \w+\((?:unittest\.)?(?:Isolated)?(?:Async)?TestCase\)/m.test(source));

// file -> the suites whose commands take it (filterCommand's matched files, as --run-files would run them).
export function suiteFiles(root, { commands = SUITE_COMMANDS, tracked, listUnit, argvFor, onCommand } = {}) {
  const named = new Set(tracked);
  const runs = new Map();
  const collects = [];
  for (const [id, list] of Object.entries(commands)) {
    // B5-T1 过渡：命令表按旧位置写的应用目录换成这个检出里的实际位置（requiredCommands 给出的已经是）。
    for (const command of list.map((listed) => commandIn(root, listed))) {
      const cwd = path.join(root, command.cwd);
      const argv = argvFor ? argvFor(command, cwd, id)
        : expandArgv(command.argv, { cwd, root, base: 'base', report: 'report', ...(listUnit ? { listUnit: () => listUnit(cwd) } : {}) });
      const { matched } = filterCommand(command, argv, named);
      for (const file of matched) runs.set(file, [...(runs.get(file) ?? []), id]);
      onCommand?.({ id, command, argv, matched });
      // Where a new file is taken without editing the command: {tests:<dir>}, {ci-script-tests} and unittest discover.
      for (const arg of command.argv) {
        const dir = /^\{tests:(.+)\}$/.exec(arg)?.[1];
        if (dir) collects.push(`${path.posix.join(command.cwd, dir)}/*.test.mjs -> ${id}`);
        if (arg === '{ci-script-tests}') collects.push(...CI_SCRIPT_TEST_DIRS.map((ci) => `${ci}/*.test.mjs -> ${id}`));
      }
      const discover = command.argv.indexOf('discover');
      if (discover > 0 && command.argv[discover - 1] === 'unittest') {
        const at = (flag) => command.argv[command.argv.indexOf(flag) + 1];
        collects.push(`${path.posix.join(command.cwd, at('-s'))}/${at('-p') ?? 'test*.py'} -> ${id}`);
      }
    }
  }
  return { runs, collects };
}

// The files a test executes as subprocesses, from the execution edges whose call its source (and the file the call goes
// through) still makes: an edge whose call is gone is not an edge.
function executedBy(file, files, source) {
  // B5-T1 过渡：边按本检出的位置登记，调用者在另一个位置（locationsOf）也算同一条边。
  return EXECUTION_EDGES.filter((edge) => locationsOf(edge.caller).includes(file) && edge.call.test(source(file)) &&
    (!edge.via || edge.via.call.test(source(edge.via.file)))).flatMap((edge) => edgeScripts(edge, files));
}

// Map each running test, including transitive imports and invocations, to the test file the suite command takes.
function runningTests(bySuite, trackedSet, source, spawned = new Map()) {
  const direct = [...bySuite.keys()].filter(isTestFile);
  const directSet = new Set(direct);
  // file -> the test files a suite command takes that run it (itself, or every running test that imports or executes it)
  const runs = new Map(direct.map((file) => [file, [file]]));
  const pending = [...direct];
  while (pending.length > 0) {
    const file = pending.pop();
    const imports = NODE_SOURCE.test(file) ? topLevelImports(source(file) ?? '').map((spec) => resolve(file, spec)) : [];
    const invoked = executedBy(file, trackedSet, source);
    for (const [target, executes] of [...imports.map((target) => [target, false]), ...invoked.map((target) => [target, true])]) {
      if (!isTestFile(target) || !trackedSet.has(target) || directSet.has(target)) continue;
      const have = runs.get(target) ?? [];
      const sub = spawned.get(target) ?? new Set();
      // spawned: the running tests that reach target across at least one subprocess execution edge
      const fresh = runs.get(file).filter((through) => !have.includes(through) || ((executes || spawned.get(file)?.has(through)) && !sub.has(through)));
      if (fresh.length === 0) continue;
      runs.set(target, [...have, ...fresh.filter((through) => !have.includes(through))]);
      for (const through of fresh) if (executes || spawned.get(file)?.has(through)) sub.add(through);
      spawned.set(target, sub);
      pending.push(target);
    }
  }
  return runs;
}

// Where each of files runs, read as the check reads it, for files --run-files refused (ci-required-selection.mjs): the
// suites and the files a suite command takes (the file itself, or every running test that imports or executes it); null for none.
export function whereTestsRun(root, files, { tracked = trackedFiles(root), read = (file) => readOr(root, file) } = {}) {
  const { runs: bySuite } = suiteFiles(root, { tracked });
  const spawned = new Map();
  const runs = runningTests(bySuite, new Set(tracked), read, spawned);
  return new Map(files.map((file) => {
    const through = [...(runs.get(file) ?? (bySuite.has(file) ? [file] : []))].sort();
    return [file, through.length > 0 ? {
      suites: [...new Set(through.flatMap((test) => bySuite.get(test) ?? []))], through,
      spawnedBy: through.filter((test) => spawned.get(file)?.has(test)),
      suitesOf: Object.fromEntries(through.map((test) => [test, [...new Set(bySuite.get(test) ?? [])]])),
    } : null];
  }));
}

export function readTable(root) {
  const text = readOr(root, TABLE_PATH);
  if (text === null) return { tests: [] };
  return JSON.parse(text);
}

const git = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });

const splitPaths = (value) => value.split('\0').filter(Boolean);
const targetGit = (root, args, options) => execFileSync('git', ['--no-optional-locks', '-C', root, ...args], {
  encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 26, timeout: 30_000, windowsHide: true,
  env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' }, ...options,
});

// A run reads origin/main once, at its start; the base computed then is pinned for the run (CI_BASE_SHA). The recheck
// passes that base, so a later fetch of the shared origin/main is not an input change.
function targetInputs(root, pinnedBase = null) {
  const head = targetGit(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  let main = null;
  let base = pinnedBase;
  if (base === null) {
    main = targetGit(root, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']).trim();
    const bases = targetGit(root, ['merge-base', '--all', head, main]).trim().split(/\s+/);
    if (bases.length !== 1 || !bases[0]) throw new Error('HEAD 和 origin/main 没有唯一共同祖先');
    base = bases[0];
  }
  if (targetGit(root, ['ls-files', '--unmerged', '-z'])) throw new Error('Git 索引有未合并条目');
  const untracked = splitPaths(targetGit(root, ['ls-files', '--others', '--exclude-standard', '-z']));
  const changed = splitPaths(targetGit(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', base, '--']));
  const seeds = [...new Set([...changed, ...untracked])].sort();
  const tracked = splitPaths(targetGit(root, ['ls-files', '--cached', '-z']));
  return { head, main, base, seeds, files: new Set([...tracked, ...untracked]) };
}

const inside = (file) => file !== '' && file !== '..' && !file.startsWith('../') &&
  !path.posix.isAbsolute(file) && !/^[a-z]:/i.test(file);
const slash = (file) => file.split(path.sep).join('/');
const GRAPH_SOURCE = /\.(?:mjs|js|cjs|mts|cts|jsx|ts|tsx)$/;
const SCRIPT_SOURCE = /\.(?:py|ps1|sh)$/i;

function worktreeReader(root) {
  const cache = new Map();
  const read = (file) => {
    if (cache.has(file)) return cache.get(file);
    if (!inside(file)) throw new Error('路径在工作树之外：' + file);
    const absolute = path.resolve(root, file);
    let real;
    try {
      real = realpathSync.native(absolute);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      cache.set(file, null);
      return null;
    }
    const identity = slash(path.relative(root, real));
    if (!inside(identity) || !statSync(real).isFile()) throw new Error('依赖不是工作树内的文件：' + file);
    const bytes = readFileSync(real);
    const value = { identity, digest: createHash('sha256').update(bytes).digest('hex'), text: bytes.toString('utf8') };
    cache.set(file, value);
    return value;
  };
  return { cache, read };
}

// Unchanged readers use their worktree text with both path inventories. Read old blobs only
// for changed readers and package entry metadata, including readers deleted from the worktree.
function oldGraphInputs(root, { base, seeds }) {
  const ids = new Map();
  for (const entry of splitPaths(targetGit(root, ['ls-tree', '-r', '-z', base]))) {
    const tab = entry.indexOf('\t');
    const [, type, id] = entry.slice(0, tab).split(' ');
    if (type === 'blob') ids.set(entry.slice(tab + 1), id);
  }
  const requested = [...new Set(seeds.filter((file) => ids.has(file) &&
    (GRAPH_SOURCE.test(file) || /(?:^|\/)package\.json$/.test(file)))
    .map((file) => ids.get(file)))];
  const texts = new Map();
  if (requested.length) {
    const bytes = targetGit(root, ['cat-file', '--batch'], { encoding: 'buffer', input: Buffer.from(requested.join('\n') + '\n') });
    let offset = 0;
    for (const id of requested) {
      const end = bytes.indexOf(10, offset);
      const header = bytes.subarray(offset, end).toString('ascii').split(' ');
      const size = Number(header[2]);
      if (end < 0 || header[0] !== id || header[1] !== 'blob' || !Number.isSafeInteger(size) || size < 0 || bytes[end + 1 + size] !== 10) {
        throw new Error('无法读取基准 Git blob：' + id);
      }
      texts.set(id, bytes.toString('utf8', end + 1, end + 1 + size));
      offset = end + 2 + size;
    }
  }
  return { ids, text: (file, current) => texts.get(ids.get(file)) ?? current };
}

// List the language's candidates in resolution order. A disappeared explicit path is
// still an edge, so a surviving importer can report the missing file when it runs.
function fileLookup(paths) {
  if (process.platform !== 'win32') {
    const names = new Set(paths);
    return (name) => names.has(name) ? name : null;
  }
  const names = new Map();
  for (const name of paths) {
    const key = name.toLowerCase();
    if (names.has(key) && names.get(key) !== name) throw new Error('工作树文件名只在大小写上有差异：' + name);
    names.set(key, name);
  }
  return (name) => names.get(name.toLowerCase()) ?? null;
}

function moduleTargets(from, spec, style, lookup, source) {
  const fromUrl = style === 'import' || style === 'url-resource';
  const raw = fromUrl ? spec.split(/[?#]/, 1)[0] : spec;
  if (!raw || raw.includes('\\') || /^[a-z]:/i.test(raw) || path.posix.isAbsolute(raw) || fromUrl && /%(?:2f|5c)/i.test(raw)) return [];
  let relative = raw;
  if (fromUrl) {
    try { relative = decodeURIComponent(raw); } catch { return []; }
  }
  const target = resolve(from, relative);
  if (!inside(target)) return [];
  const exact = lookup(target);
  if (style.endsWith('resource') || exact) return [exact ?? target];
  const typed = /\.[cm]?tsx?$/.test(from);
  const extensions = style === 'require' ? ['.js', '.json', '.node'] : [];
  if (typed) extensions.unshift('.ts', '.tsx', '.mts', '.cts', '.js', '.jsx');
  const replacement = typed && /\.(?:js|jsx|mjs|cjs)$/.test(target) ? {
    '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'],
  }[path.posix.extname(target)].map((extension) => target.slice(0, target.lastIndexOf('.')) + extension) : [];
  const file = [...replacement, ...extensions.map((extension) => target + extension)].map(lookup).find(Boolean);
  if (file) return [file];
  if (extensions.length) {
    const manifest = lookup(path.posix.join(target, 'package.json'));
    const index = (directory) => extensions.map((extension) => path.posix.join(directory, 'index' + extension));
    let candidates = index(target);
    if (manifest) {
      const text = source(manifest);
      const main = text === null ? null : JSON.parse(text).main;
      if (typeof main === 'string') {
        const entry = path.posix.join(target, main);
        candidates = [entry, ...extensions.map((extension) => entry + extension), ...index(entry), ...candidates];
      }
      return [manifest, candidates.filter(inside).map(lookup).find(Boolean) ?? target];
    }
    const entry = candidates.map(lookup).find(Boolean);
    if (entry) return [entry];
  }
  return [target];
}

const DIRNAME = String.raw`import\.meta\.dirname|__dirname|(?:path\.)?dirname\s*\(\s*fileURLToPath\s*\(\s*import\.meta\.url\s*\)\s*\)`;
// The checkout path of a directory joined with literal pieces (", 'a', 'b'"), or null outside the checkout.
function joinedPath(directory, pieces) {
  const parts = [...pieces.matchAll(/(['"])([^'"]+)\1/g)].map((part) => part[2]);
  if (parts.some((part) => /^(?:[a-z]:|[/\\])/i.test(part) || part.includes('\\'))) return null;
  const joined = path.posix.normalize(path.posix.join(directory, ...parts));
  return inside(joined) ? joined : null;
}

// Const directories a file can evaluate (d23c91c7 A4): a name declared once in the file, as a const of
// fileURLToPath(new URL('lit', import.meta.url)), of the module's own directory, or of path.join|resolve(<one of these or an
// earlier such const>, 'lit'...). Names are not trusted: dir, tree or directory often hold a temporary directory or a bundle.
function constDirectories(file, text, code) {
  const directories = new Map();
  const declared = new Map();
  for (const match of text.matchAll(/\b(?:const|let|var|function|class)\s+([\w$]+)/g)) {
    if (code(match)) declared.set(match[1], (declared.get(match[1]) ?? 0) + 1);
  }
  const here = path.posix.dirname(file);
  // Only a top-level const is trusted: a nested one can share its name with a destructured, catch or other binding elsewhere.
  let level = 0;
  const depth = new Int32Array(text.length + 1);
  for (let index = 0; index < text.length; index++) {
    depth[index] = level;
    if (code({ index }) && (text[index] === '{' || text[index] === '}')) level += text[index] === '{' ? 1 : -1;
  }
  const evaluate = (expression) => {
    if (new RegExp('^(?:' + DIRNAME + ')$').test(expression)) return here;
    const url = /^fileURLToPath\s*\(\s*new\s+URL\s*\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)\s*\)$/.exec(expression);
    if (url) return /^(?:[a-z][\w+.-]*:|[/\\#?])/i.test(url[2]) || url[2].includes('\\') ? null : joinedPath(here, `'${url[2]}'`);
    const join = new RegExp(String.raw`^(?:path\.)?(?:join|resolve)\s*\(\s*(` + DIRNAME + String.raw`|[\w$]+)\s*((?:,\s*(['"])[^'"]+\3\s*)+)\)$`).exec(expression);
    if (!join) return null;
    const base = new RegExp('^(?:' + DIRNAME + ')$').test(join[1]) ? here : directories.get(join[1]);
    return base === undefined ? null : joinedPath(base, join[2]);
  };
  for (const match of text.matchAll(/(?:^[ \t]*|[;{}]\s*|\bexport\s+)const\s+([\w$]+)\s*=\s*([^;\r\n]+?)\s*(?=;|\r?\n|$)/gm)) {
    const at = match.index + match[0].indexOf('const');
    if (excludedAt(code, at) || depth[at] !== 0 || declared.get(match[1]) !== 1) continue;
    const directory = evaluate(match[2].trim());
    if (directory !== null && !parameterOf(text, match[1])) directories.set(match[1], directory);
  }
  return directories;
}
const excludedAt = (code, index) => !code({ index });
// Suites that check a path tree by its bytes (a component version, a pinned copy): a nested document under that tree is their
// input whether or not a scanned source names it (d23c91c7 B3), so they keep the rule-B fallback.
const CONTENT_BOUND_SUITES = new Set(['components', 'pinned-registries']);
// A parameter of the same name shadows the const inside its function.
const parameterOf = (text, name) => new RegExp(String.raw`(?:\bfunction\b[^(]*\(|\()[^()]*(?<![\w$.])` + name.replace(/\$/g, '\\$') +
  String.raw`(?![\w$])[^()]*\)\s*(?:=>|\{)|(?<![\w$.])` + name.replace(/\$/g, '\\$') + String.raw`\s*=>`).test(text);

// PowerShell edges (d23c91c7 B1): Join-Path <base> '<literal>' wherever it stands (dot-source, ParseFile, ReadAllText, a
// variable dot-sourced later). <base> is $PSScriptRoot, a variable assigned $PSScriptRoot once and nothing else, or
// (Split-Path -Parent <base>), (Split-Path <base> -Parent) or (Join-Path <base> '<literal>') of one. $env:, a bare variable,
// [scriptblock]::Create and Get-ChildItem name nothing here.
function psReferences(file, source) {
  const text = source.replace(/<#[\s\S]*?#>/g, ' ').replace(/(^|[\s;])#[^\r\n]*/g, '$1');
  const assigned = new Map();
  for (const match of text.matchAll(/\$([\w]+)\s*[-+*/]?=(?!=)\s*([^\r\n;]*)/g)) {
    const name = match[1].toLowerCase();
    assigned.set(name, [...(assigned.get(name) ?? []), match[2].trim()]);
  }
  const roots = new Set([...assigned].filter(([, values]) => values.length === 1 && /^\$PSScriptRoot$/i.test(values[0])).map(([name]) => name));
  const here = path.posix.dirname(file);
  const base = (input) => {
    const variable = /^\s*\$([\w]+)(?![\w:])/.exec(input);
    if (variable) {
      const name = variable[1].toLowerCase();
      return name === 'psscriptroot' || roots.has(name) ? [here, input.slice(variable[0].length)] : null;
    }
    const open = /^\s*\(\s*/.exec(input);
    if (!open) return null;
    let rest = input.slice(open[0].length);
    let directory;
    const split = /^Split-Path\s+/i.exec(rest);
    if (split) {
      rest = rest.slice(split[0].length);
      const flag = /^-Parent\s+/i.exec(rest);
      if (flag) rest = rest.slice(flag[0].length);
      const inner = base(rest.replace(/^-Path\s+/i, ''));
      if (!inner) return null;
      [directory, rest] = inner;
      if (!flag) {
        const after = /^\s+-Parent\b/i.exec(rest);
        if (!after) return null;
        rest = rest.slice(after[0].length);
      }
      if (directory === '.') return null;
      directory = path.posix.dirname(directory);
    } else {
      const joined = joinPath(rest);
      if (!joined) return null;
      [directory, rest] = joined;
    }
    const close = /^\s*\)/.exec(rest);
    return close ? [directory, rest.slice(close[0].length)] : null;
  };
  const joinPath = (input) => {
    const head = /^Join-Path\s+(?:-Path\s+)?/i.exec(input);
    const left = head && base(input.slice(head[0].length));
    if (!left) return null;
    const child = /^\s+(?:-ChildPath\s+)?(?:'([^'\r\n]*)'|"([^"$`\r\n]*)")/i.exec(left[1]);
    if (!child) return null;
    const literal = (child[1] ?? child[2]).replaceAll('\\', '/');
    if (/^(?:[a-z]:|\/)/i.test(literal)) return null;
    const target = path.posix.normalize(path.posix.join(left[0], literal));
    return inside(target) ? [target, left[1].slice(child[0].length)] : null;
  };
  const targets = new Set();
  for (const match of text.matchAll(/Join-Path\b/gi)) {
    const joined = joinPath(text.slice(match.index, match.index + 1024));
    if (joined) targets.add(joined[0]);
  }
  return [...targets];
}

// Scan code, skipping comments and tokens inside strings/templates. This shares the
// specifier extractor with coverage, while keeping coverage's own rules untouched.
function dependencySyntax(file, source) {
  const excluded = new Uint8Array(source.length);
  const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60/g,
    (token, offset) => {
      excluded.fill(1, offset, offset + token.length);
      return token.startsWith('/') ? token.replace(/[^\r\n]/g, ' ') : token;
    });
  const code = (match) => !excluded[match.index];
  const references = relativeReferences(text, (match) => code(match) &&
    (!/^(?:import|require)\s*\(/.test(match[0]) || /^(?:\s*[,)]|\s*$)/.test(text.slice(match.index + match[0].length)) || match[3]));
  const resources = /\bnew\s+URL\s*\(\s*(['"])([^'"]+)\1\s*,\s*import\.meta\.url\s*\)/g;
  for (const match of text.matchAll(resources)) {
    if (code(match) && !/^(?:[a-z][\w+.-]*:|[/\\#?])/i.test(match[2])) references.push({ spec: match[2], style: 'url-resource' });
  }
  const resourceScopes = [...text.matchAll(/\bnew\s+URL\s*\(\s*\x60([^$\x60]+)\$\{[^}]+\}[^,\x60]*\x60\s*,\s*import\.meta\.url\s*\)/g)]
    .filter(code)
    .map((match) => match[1].endsWith('/') ? match[1] : path.posix.dirname(match[1]) + '/')
    .filter((prefix) => !/^(?:[a-z][\w+.-]*:|[/\\])|^(?:\.{1,2}\/)+$/i.test(prefix));
  const reads = /\b(?:readFile(?:Sync)?|createReadStream)\s*\(\s*(?:(?:path\.)?(?:join|resolve)\s*\(\s*(import\.meta\.dirname|__dirname|(?:path\.)?dirname\s*\(\s*fileURLToPath\s*\(\s*import\.meta\.url\s*\)\s*\))\s*,\s*)?(['"])([^'"]+)\2/g;
  for (const match of text.matchAll(reads)) {
    if (!code(match) || /^(?:[a-z]:|[/\\])/i.test(match[3])) continue;
    if (match[1]) {
      const pieces = [...text.slice(match.index + match[0].length).matchAll(/^\s*((?:,\s*['"][^'"]+['"]\s*)*)\)/g)];
      if (pieces.length) {
        const rest = [...pieces[0][1].matchAll(/['"]([^'"]+)['"]/g)].map((part) => part[1]);
        references.push({ spec: path.posix.join(match[3], ...rest), style: 'resource' });
      }
    } else if (/^\s*[,)]/.test(text.slice(match.index + match[0].length))) {
      references.push({ spec: match[3], style: 'cwd-resource' });
    }
  }
  // A path joined on a const directory is the file it names, wherever it stands: in code, a string or a template
  // interpolation (d23c91c7 B2). A directory the file cannot evaluate (a mkdtemp, a parameter) names nothing.
  const directories = constDirectories(file, text, code);
  for (const match of text.matchAll(/(?:\bpath\.|(?<![\w$.]))(?:join|resolve)\s*\(\s*([\w$]+)\s*((?:,\s*(['"])[^'"]+\3\s*)+)\)/g)) {
    const spec = directories.has(match[1]) ? joinedPath(directories.get(match[1]), match[2]) : null;
    if (spec) references.push({ spec, style: 'root-resource' });
  }
  const opaque = [...text.matchAll(/\b(?:import|require)\s*\(\s*/g)].filter(code).flatMap((call) => {
    const argument = text.slice(call.index + call[0].length, call.index + call[0].length + 256);
    // A data: URL carries its module in the argument itself; file: is not exempt (d23c91c7 A1).
    if (/^(['"])(?:\\.|(?!\1)[^\\])*\1\s*[,)]/.test(argument) || /^(?:['"]|\x60)(?:node:|https?:|data:)/.test(argument)) return [];
    // require(name) { ... } on one line is a method definition (a vm sandbox's require), not a load: a call cannot be
    // followed by a block. A load inside its body is a call of its own (d23c91c7, T8).
    if (/^[\w$]+(?:\s*,\s*[\w$]+)*[ \t]*\)[ \t]*\{/.test(argument)) return [];
    const template =/^\x60(\.{1,2}\/[^\x60$]+)\x60\s*[,)]/.exec(argument);
    if (template) {
      references.push({ spec: template[1], style: call[0].startsWith('require') ? 'require' : 'import' });
      return [];
    }
    const fixedRoot = /^pathToFileURL\s*\(\s*path\.(?:join|resolve)\s*\(\s*(root|tree|ROOT)\s*,\s*(['"])([^'"]+)\2\s*\)\s*\)(?:\.href)?\s*\)/.exec(argument);
    // In the governance test ROOT is resolved from the checkout, so its capacity import is exact.
    if (fixedRoot && (fixedRoot[1] !== 'ROOT' || file === GOVERNANCE_TEST)) {
      references.push({ spec: fixedRoot[3], style: 'root-resource' });
      return [];
    }
    const joined = /^pathToFileURL\s*\(\s*(?:path\.)?(?:join|resolve)\s*\(\s*([\w$]+)\s*((?:,\s*(['"])[^'"]+\3\s*)+)\)\s*\)(?:\.href)?\s*\)/.exec(argument);
    const exact = joined && directories.has(joined[1]) ? joinedPath(directories.get(joined[1]), joined[2]) : null;
    if (exact) {
      references.push({ spec: exact, style: 'root-resource' });
      return [];
    }
    const concatenated = /^(\w+)\s*\+\s*(['"])([^'"]+)\2\s*\)/.exec(argument);
    if (concatenated) {
      const declaration = [...text.matchAll(/\bconst\s+(\w+)\s*=\s*(['"])(\.{1,2}\/[^'"]*)\2\s*;/g)]
        .filter((match) => code(match) && match[1] === concatenated[1]);
      if (declaration.length === 1) {
        references.push({ spec: declaration[0][3] + concatenated[3], style: 'import' });
        return [];
      }
    }
    // These loaders receive the selector's URL from the suite guard and from
    // local-verify's trusted Git export. RUNTIME_READERS holds their exact edge.
    if ((file === 'scripts/ci/local-suite-slot-guard.mjs' && /^work\.selectorUrl\s*\)/.test(argument)) ||
        (file === 'scripts/ci/local-verify.mjs' && /^selectorUrl\s*\)/.test(argument))) return [];
    // A relative prefix can bound the affected source directory. An opaque
    // argument could resolve to a module anywhere in the checkout.
    const prefix = /^(?:['"]|\x60)(\.{1,2}\/[^'"$\x60]*)/.exec(argument)?.[1];
    return [prefix === undefined ? null : prefix.endsWith('/') ? prefix : path.posix.dirname(prefix) + '/'];
  });
  return { references, opaque: [...new Set(opaque)], resourceScopes: [...new Set(resourceScopes)] };
}

const RESIDENT = 'work/independent-ci-resident-v1';
const GOVERNANCE_TEST = 'scripts/ci/self-hosted/node-governance/governance.test.mjs';
const FLEET = RESIDENT + '/rollout/fleet';
// B5-T1 过渡：应用目录按本检出里实际的位置（apps/whimwren-cloud 或 apps/clued-cloud，cloud-app.mjs）；另一个位置由 locationsOf 补上。
const APP_TESTS = cloudAppDir(DEFAULT_ROOT) + '/tests/';
const SOURCE_V2 = 'work/actions-hosted-migration/independent-ci-v1';
// B8-A1 已归档：scripts/phase2-qualification/** 全部挪进 archive/，读取边只认新位置。
const QUALIFICATION = 'archive/scripts/phase2-qualification';
// B8-A1 的 14 个位置已收尾，只认 archive/ 一个位置；下列双认（locationsOf）只给 A2/A3 过渡用。
export const ARCHIVED_LOCATIONS = [];
// B8-A2 过渡：legacy/local-memory-engine-vnext2/** 逐段挪进 archive/。
// B8-A3 过渡：work/** 里除三个仍被 CI 引用的工作目录以外的全部子目录、development/authority-index/**、
// development/projections/**（multitrack 不挪）、development/contracts/**/evidence/** 逐段挪进 archive/。
// 同 #1840：逐文件判断，新旧两个位置互为同义位置。
const STAYING_WORK = ['work/independent-ci-resident-v1/', 'work/actions-hosted-migration/', 'work/ci-required-tests-v1/'];
const insideArchivedLocation = (bare) => ARCHIVED_LOCATIONS.some((place) => (place.endsWith('/') ? bare.startsWith(place) : bare === place))
  || bare.startsWith('legacy/')
  || (bare.startsWith('work/') && !STAYING_WORK.some((place) => bare.startsWith(place)))
  || bare.startsWith('development/authority-index/')
  || (bare.startsWith('development/projections/') && !bare.startsWith('development/projections/multitrack/'))
  || (bare.startsWith('development/contracts/') && bare.includes('/evidence/'));
export function locationMirror(file) {
  // B5-T1 过渡：apps/clued-cloud 与 apps/whimwren-cloud 互为同义位置（逐文件判断，同 #1840）。
  const cloud = cloudPathMirror(file);
  if (cloud !== null) return cloud;
  const archived = file.startsWith('archive/');
  const bare = archived ? file.slice('archive/'.length) : file;
  return insideArchivedLocation(bare) ? (archived ? bare : 'archive/' + file) : null;
}
export const locationsOf = (file) => [file, locationMirror(file)].filter(Boolean);
const MODEL_TEST = 'tests/test_model_';
const FLEET_DELIVERY = APP_TESTS + 'fleet-delivery-release-db.test.mjs';
const FLEET_CHILDREN = new RegExp('^' + FLEET + '/test/[^/]+\\.test\\.mjs$');
const FLEET_WRAPPERS = [1, 2, 3].map((part) => RESIDENT + '/test/fleet-node-children-' + part + '.test.mjs');
// Subprocess execution edges, the one place that says which test runs which file: { caller, scripts | children, call, via? }.
// The caller's source must still make the call (call, and via when the call goes through another file's source), or the
// edge does not exist: the coverage check, the entry's --run-files, RUNTIME_READERS and the dependency graph all read it.
// children (a pattern) are the tracked files the caller runs by directory enumeration.
const FLEET_RUNNER = RESIDENT + '/test/fleet-node-children.test.mjs';
const RELAY_PS1 = ['test-companion-relay-parent-acl', 'test-verify-relay-parents-ensure'];
const EXECUTION_EDGES = [
  { caller: RESIDENT + '/test/fleet-node-powershell.test.mjs', scripts: [FLEET + '/test/test-bootstrap.ps1'],
    call: /^\s*const r = powershellFile\(path\.join\(FLEET_TESTS, 'test-bootstrap\.ps1'\)(?:, \[[^\]]*\])?\);\s*$/m },
  { caller: FLEET + '/test/test-bootstrap.ps1', scripts: [FLEET + '/test/test-clean-reinstall.ps1'],
    call: /^\s*\. \(Join-Path \$here 'test-clean-reinstall\.ps1'\)\s*$/m },
  { caller: RESIDENT + '/rollout/test/fleet-debug-install.test.mjs', scripts: [FLEET + '/test/test-debug-install.ps1'],
    call: /const fixture = fileURLToPath\(new URL\('\.\.\/fleet\/test\/test-debug-install\.ps1', import\.meta\.url\)\);[\s\S]*?spawnSync\(ps, \[[^\]]*'-File', fixture\b/ },
  { caller: RESIDENT + '/rollout/test/fleet-delivery-windows.test.mjs', scripts: [FLEET + '/test/test-preserved-preflight.ps1'],
    call: /test\([^\n]+, checkOfflinePreservedPreflight\);/,
    via: { file: FLEET + '/test/windows-delivery-fixture.mjs',
      call: /const psScript = fileURLToPath\(new URL\('\.\/test-preserved-preflight\.ps1', import\.meta\.url\)\);[\s\S]*?run\('powershell\.exe', \[[^\]]*'-File', psScript\b/ } },
  { caller: APP_TESTS + 'ci-connection-renew-splice.test.mjs', scripts: [FLEET + '/test/test-exchange-splice.ps1'],
    call: /const fleetTest = path\.join\(repo, 'work\/independent-ci-resident-v1\/rollout\/fleet\/test\/test-exchange-splice\.ps1'\);[\s\S]*?run\('powershell\.exe', \[[^\]]*'-File', fleetTest\b/ },
  ...FLEET_WRAPPERS.map((caller) => ({ caller, children: FLEET_CHILDREN, call: /^runFleetChildren\(/m,
    via: { file: FLEET_RUNNER, call: /spawnSync\(process\.execPath, \['--test', path\.join\(FLEET_TESTS, name\)\]/ } })),
  { caller: APP_TESTS + 'storage-zip-packaging.test.mjs', scripts: ['tests/test_storage_zip.py'],
    call: /spawnSync\([\s\S]*?\["-B", "tests\/test_storage_zip\.py"/ },
  ...RELAY_PS1.map((name) => ({ caller: RESIDENT + '/test/relay-parent-acl.test.mjs', scripts: [RESIDENT + '/windows/' + name + '.ps1'],
    call: new RegExp("'" + name + "\\.ps1'[\\s\\S]*?spawnSync\\(POWERSHELL, \\[[^\\]]*'-File', path\\.join\\(RES, 'windows', file\\)") })),
];
const edgeScripts = (edge, files) => edge.scripts ?? [...files].filter((file) => edge.children.test(file));
// Runtime paths produced by path composition, directory enumeration or
// a subprocess call. Each edge points from an input to its actual reader.
const RUNTIME_READERS = new Map([
  ['config/node-governance-standard.json', [GOVERNANCE_TEST, RESIDENT + '/test/test_linux_tool.py']],
  [FLEET + '/test/fixtures/whimwren-decision-mutate-3bc571a6.json', [FLEET + '/test/publish-fixtures.mjs']],
  ['scripts/ci/ci-shard-seconds.json', ['scripts/ci/ci-required-selection.mjs', 'scripts/ci/local-verify.mjs']],
  ['scripts/ci/ci-required-selection.mjs', ['scripts/ci/local-suite-slot-guard.mjs', 'scripts/ci/local-verify.mjs']],
  [FLEET + '/bootstrap.ps1', [FLEET + '/test/test-bootstrap.ps1']],
  ...EXECUTION_EDGES.filter((edge) => edge.scripts).flatMap((edge) => edge.scripts.map((script) => [script, [edge.caller]])),
]);

// Runtime test references include replay, direct subprocesses, dynamic fixture
// imports and tests that read another test's source. Group inputs by their reader.
for (const [reader, inputs] of [
  [APP_TESTS + 'production-release-gate.test.mjs', [FLEET_DELIVERY, APP_TESTS + 'fleet-delivery-release-db-2.test.mjs', APP_TESTS + 'fleet-delivery-release-db-fixtures.mjs']],
  [APP_TESTS + 'integration-runtime-gate-evidence.test.mjs', ['derivation-db', 'worker'].map((name) => APP_TESTS + 'integration-runtime-' + name + '.test.mjs')],
  [APP_TESTS + 'independent-review-ui.test.mjs', [APP_TESTS + 'resume-constraint-index-db.test.mjs']],
  [APP_TESTS + 'resource-center-binding-expiry-coverage.test.mjs', [APP_TESTS + 'resource-center-authority-db.test.mjs']],
  [APP_TESTS + 'worker-source-pins-current.test.mjs', [APP_TESTS + 'merge-admission-clock-audit-transport-db.test.mjs']],
  ['scripts/ci/ci-required-selection.test.mjs', ['scripts/ci/main-entry-realpath.test.mjs',
    ...['local-dev-tools', 'integration-runtime-derivation-db'].map((name) => APP_TESTS + name + '.test.mjs')]],
  ['scripts/ci/ci-required-selection-runfiles.test.mjs', [APP_TESTS + 'storage-semantic-recovery-db.test.mjs']],
  ['scripts/ci/whimwren-control-workflow-reconcile-source.test.mjs', ['whimwren-pr-task-binding', 'whimwren-pr-write-set']
    .map((name) => 'scripts/ci/' + name + '.test.mjs')],
  [QUALIFICATION + '/docker-engineering-observation/test_observation.py', [QUALIFICATION + '/linux-docker-driver/test_candidate.py']],
  ...['test_attempt_scope_fix.py', 'test_commit_identity_fix.py'].map((file) =>
    [QUALIFICATION + '/qualification-runtime/' + file, [QUALIFICATION + '/qualification-runtime/test_branch_successor.py']]),
  [QUALIFICATION + '/qualification-runtime/history/branch-target-d8f125cc/test_attempt_scope_fix.py',
    [QUALIFICATION + '/qualification-runtime/history/branch-target-d8f125cc/test_branch_successor.py']],
  [MODEL_TEST + 'completion_v2_records.py', ['program_invocation_saved_projection', 'observed_completion_response'].map((name) => MODEL_TEST + name + '.py')],
  [MODEL_TEST + 'decision_candidate_projection.py', [MODEL_TEST + 'workflow_saved_scorers.py']],
  [MODEL_TEST + 'program_m2_saved_harness.py', [MODEL_TEST + 'program_m2_saved_report_runner.py']],
  [MODEL_TEST + 'program_m2_scoped_consumer.py', [
    'program_m2_saved_output_metrics', 'program_m2_saved_report_runner', 'program_m2_saved_harness', 'program_m2_core_saved_adapter',
    'program_m2_input_generator', 'program_development_invocation_projection', 'program_invocation_saved_projection',
    'local_completion_execution', 'completion_saved_response', 'workflow_saved_scorers', 'completion_v2_records',
    'observed_completion_execution', 'runtime_observation_records', 'observed_completion_response', 'decision_candidate_projection',
    'workflow_domain_contract', 'provider_timing_saved_projection', 'reference_4b_preparation',
  ].map((name) => MODEL_TEST + name + '.py')],
  [MODEL_TEST + 'workflow_domain_contract.py', [MODEL_TEST + 'decision_candidate_projection.py']],
  ['tests/test_naming_governance_trusted_launcher.py', ['tests/test_naming_governance_post_migration.py']],
  ['tests/test_p6_release.py', [APP_TESTS + 'p6-shadow-canary.test.mjs']],
  ...['pure-v2-csharp', 'train-run'].map((name) =>
    [SOURCE_V2 + '/test/' + name + '.test.mjs', [SOURCE_V2 + '/src/resident-v2/windows/test-pure-v2.ps1']]),
  [RESIDENT + '/reinstall/test/test_docker_activating_wait.py', [RESIDENT + '/reinstall/test/test_reinstall_kit.py']],
  [RESIDENT + '/rollout/test/test_upgrade_tools.py', [RESIDENT + '/test/test_upgrade_linux.py']],
  [RESIDENT + '/test/companion-run-ignores-constraints.test.mjs', ['test-companion-headless', 'test-upgrade-system', 'test-upgrade-windows']
    .map((name) => RESIDENT + '/windows/' + name + '.ps1')],
  [RESIDENT + '/test/drill-vm-part4.test.mjs', [1, 2, 3].map((part) => RESIDENT + '/test/drill-vm-part' + part + '.test.mjs')],
  [RESIDENT + '/test/fleet-node-powershell.test.mjs', [RESIDENT + '/windows/test-first-install-host.ps1']],
  [RESIDENT + '/test/m5b-reinstall-regressions.test.mjs', [RESIDENT + '/windows/test-m5b-wsl-release.ps1']],
  [RESIDENT + '/test/test_upgrade_system_script.py', [RESIDENT + '/windows/test-upgrade-system.ps1']],
  [RESIDENT + '/test/verify-verdict.test.mjs', [RESIDENT + '/windows/test-resident-windows.ps1']],
  [RESIDENT + '/windows/test-companion-headless.ps1', ['test-companion-maintenance-switch', 'test-vhdx-file-acl']
    .map((name) => RESIDENT + '/windows/' + name + '.ps1')],
  [RESIDENT + '/windows/test-job-host.ps1', [RESIDENT + '/test/job-host.test.mjs']],
]) {
  // B8-A3 过渡：读写两端各自可能在旧位置或 archive/ 下，逐一登记两两组合（A1 的位置只有 archive/ 一个，locationMirror 给不出第二个）。
  for (const at of locationsOf(reader)) {
    for (const input of inputs) {
      for (const from of locationsOf(input)) RUNTIME_READERS.set(from, [...(RUNTIME_READERS.get(from) ?? []), at]);
    }
  }
}

// Readers whose unbounded opaque loads are known to load only these checkout prefixes (d23c91c7 A3); an empty list: only a
// temporary directory or a generated file. A prefix-bounded load of the same reader keeps its own prefix. A registered
// reader without an unbounded opaque load fails the plan: the entry is stale.
// esbuild outfile readers in the whimwren-cloud tests: each loads a bundle it built into a mkdtemp directory from whimwren-cloud
// sources, which import only apps/clued-cloud (and its @/ alias) and kernel/ (check-tests-covered.test.mjs T9 walks the imports).
const CLOUD_BUNDLE_READERS = `
  authorization-end-to-end ci-scheduling-stage1-worker context-ownership-api context-ownership-db
  currentness-build-attestation delegated-oauth-transport development-context-api integration-runtime-transport
  mcp-authorization-errors mcp-tool-error-status-compat mcp-tool-error-status owner-notify-worker
  permission-guidance registration-recovery resource-center-cloud-recovery resource-center-daily-origin
  resource-center-google-batch resource-center-google-oauth resource-center-google-probe
  resource-center-google-refresh resource-center-onboard-page resource-center-storage-binary
  resource-center-storage-destructive-recovery resource-center-storage-directory-move-recovery
  resource-center-storage-onboard resource-center-storage-pdf-extractor resource-center-storage-read-pdf
  resource-center-storage-vault storage-access-digest-backfill storage-cloud-recovery storage-demand-refresh-policy
  storage-demand-refresh-runtime storage-demand-refresh storage-legacy-create-registration-db
  storage-legacy-directory-recovery-db storage-owner-lifecycle-worker storage-queued-dispatch-transport
  storage-recovery-deadlock storage-recovery-diagnostics-normal-entry storage-recovery-diagnostics
  storage-recovery-review storage-semantic-recovery-db worker-scheduled
`.trim().split(/\s+/).map((name) => APP_TESTS + name + '.test.mjs').concat(APP_TESTS + 'worker-continuity-loader.mjs');
export const OPAQUE_SCOPES = new Map([
  // 393: helper.mjs written into a mkdtemp fixture directory (the dynamic import stays in this file; rework 09841669).
  ['scripts/ci/ci-required-selection.test.mjs', []],
  // B5-T1 过渡：读取者与它加载的前缀在新旧两个应用位置各登记一次。
  ...CLOUD_BUNDLE_READERS.flatMap((reader) => locationsOf(reader).map((at) => [at, [...CLOUD_APP_DIRS.map((dir) => dir + '/'), 'kernel/']])),
]);

export const registeredRuntimeReaders = (file) => [
  ...(RUNTIME_READERS.get(file) ?? []), ...EXECUTION_EDGES.filter((edge) => edge.children?.test(file)).map((edge) => edge.caller),
];

// 核对选择器已解析的执行路径。回放在历史检出中执行，读取者仍来自选择器所在的检出。
export function assertRuntimeTestEdges({ root, reader, files }) {
  const relativeTest = (directory, absolute) => {
    const file = slash(path.relative(directory, absolute));
    return inside(file) && isTestFile(file) ? file : null;
  };
  if (!path.isAbsolute(reader)) throw new Error('--runtime-reader 须为读取者测试的绝对路径');
  const readerPath = realpathSync.native(reader);
  const tracked = fileLookup(trackedFiles(root));
  const rootPath = realpathSync.native(root);
  let from = tracked(relativeTest(rootPath, readerPath) ?? '');
  if (!from) {
    const sourcePath = realpathSync.native(DEFAULT_ROOT);
    const candidate = relativeTest(sourcePath, readerPath);
    if (candidate && sourcePath !== rootPath) from = fileLookup(trackedFiles(DEFAULT_ROOT))(candidate);
  }
  if (!from || !statSync(readerPath).isFile()) throw new Error('--runtime-reader 须指向源检出或执行检出中已跟踪的测试文件');

  const missing = new Set();
  for (const file of files) {
    const absolute = realpathSync.native(path.join(root, file));
    const target = tracked(relativeTest(rootPath, absolute) ?? '');
    if (target && target !== from && statSync(absolute).isFile() && !registeredRuntimeReaders(target).includes(from)) {
      missing.add(`RUNTIME_READERS 缺边：${target} -> ${from}`);
    }
  }
  if (missing.size > 0) throw new Error([...missing].sort().join('\n'));
}

// The reregistration command reads these fields when it hashes source blobs.
// Paths in prose, prior generations or other registry fields do not add edges.
function r9PinnedInputs(text) {
  if (text === null) return [];
  const config = JSON.parse(text);
  return [
    config.publisher_role?.workflow_path,
    ...['script', 'workflow', 'reverify_workflow', 'policy'].map((kind) => config.admission_source?.[kind + '_path']),
    ...(config.natural_producers ?? []).flatMap((producer) => Object.keys(producer.source_blobs ?? {})),
  ].filter((file) => typeof file === 'string' && inside(path.posix.normalize(file)) && !file.includes('\\'));
}

// A source's text without its comments; strings stay (d23c91c7 B3).
function codeText(file, text) {
  if (GRAPH_SOURCE.test(file)) {
    return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60/g,
      (token) => token.startsWith('/') ? ' ' : token);
  }
  if (/\.ps1$/i.test(file)) return text.replace(/<#[\s\S]*?#>/g, ' ').replace(/(^|[\s;])#[^\r\n]*/g, '$1');
  if (/\.(?:py|sh)$/i.test(file)) return text.replace(/(^|\s)#[^\r\n]*/g, '$1');
  return text;
}

const pureDocs = (file) => /(?:^|\/)(?:README|CHANGELOG|CONTRIBUTING|LICENSE)(?:\.[a-z]+)?$/i.test(file) ||
  /^(?:docs\/|[^/]+\.md$)/.test(file) && /\.(?:md|rst|txt)$/i.test(file);
const MAX_GRAPH_FILES = 12_000;
const MAX_PLAN_ENTRIES = 3_000;

const DYNAMIC_HOP = '（动态加载）';
// dynamic: the synthetic edges of opaque readers (input -> readers); a chain marks the reader it reached through one.
function reverseClosure(seeds, readers, dynamic = new Map()) {
  const parent = new Map(seeds.map((seed) => [seed, null]));
  const viaDynamic = new Set();
  const pending = [...seeds];
  for (let index = 0; index < pending.length; index += 1) {
    const file = pending[index];
    for (const [edges, synthetic] of [[readers, false], [dynamic, true]]) {
      for (const reader of edges.get(file) ?? []) {
        if (parent.has(reader)) continue;
        parent.set(reader, file);
        if (synthetic) viaDynamic.add(reader);
        pending.push(reader);
      }
    }
  }
  return {
    parent,
    chain(file) {
      const chain = [];
      for (let at = file; at !== null; at = parent.get(at)) chain.push(viaDynamic.has(at) ? at + DYNAMIC_HOP : at);
      return chain.reverse();
    },
  };
}


function targetedEntries(root, state, env, work) {
  const platforms = new Map(Object.keys(SUITE_COMMANDS).map((suite) => [suite, suitePlatforms(suite)]));
  const addedSuites = new Set();
  for (const check of Object.keys(SUITES)) {
    const { selection, error } = selectWithCandidate(check, state.seeds, null, root, { env, withPlatforms: true });
    if (error) throw error;
    for (const { id, platforms: on } of selection.added ?? []) {
      platforms.set(id, on);
      addedSuites.add(id);
    }
  }
  const commands = Object.fromEntries([...platforms.keys()].map((suite) =>
    [suite, [...requiredCommands(suite, root, { env, base: state.base })]]));
  const entries = new Map();
  const unitLists = new Map();
  const directoryOf = (command) => path.posix.normalize(command.cwd.replaceAll('\\', '/'));
  const addEntry = (file, suite, command, whole) => {
    if (!state.files.has(file) || !work.read(file)) return;
    const conditions = /^.*\/test\/fleet-node-(?:children(?:-[123])?|powershell)\.test\.mjs$/.test(file) &&
      file.startsWith(RESIDENT + '/') ? platforms.get(suite).filter((platform) => platform === 'win32') : platforms.get(suite);
    const list = entries.get(file) ?? [];
    list.push({ suite, cwd: directoryOf(command), whole: whole || !Object.hasOwn(SUITE_COMMANDS, suite), platforms: conditions });
    entries.set(file, list);
  };
  suiteFiles(root, {
    commands, tracked: state.files,
    argvFor(command, cwd, id) {
      return commandArgv(command, {
        cwd, root, base: state.base, report: path.join(env.RUNNER_TEMP || os.tmpdir(), id + '-report.json'), hosted: false,
        listUnit() {
          if (!unitLists.has(cwd)) unitLists.set(cwd, unitTestFiles(cwd));
          return unitLists.get(cwd);
        },
      });
    },
    onCommand({ id, command, argv, matched }) {
      for (const file of matched) addEntry(file, id, command, false);
      // An unfilterable command can still name its script and test files. Its
      // suite must run as registered for those entries, with all original flags.
      const whole = new Set();
      if (['node', 'python', 'python3'].includes(argv[0])) {
        const first = argv.slice(1).find((arg) => !arg.startsWith('-'));
        if (first && /\.[cm]?[jt]s$|\.py$/.test(first)) whole.add(first);
        if (argv.includes('--test')) argv.filter(isTestFile).forEach((file) => whole.add(file));
      }
      for (const operand of whole) {
        const file = path.posix.join(directoryOf(command), operand.replaceAll('\\', '/'));
        if (!matched.includes(file) && inside(file)) addEntry(file, id, command, true);
      }
    },
  });
  return { entries, platforms, addedSuites };
}

function dependencyGraph(state, old, work, entries, opaqueScopes = OPAQUE_SCOPES) {
  const readers = new Map();
  const opaque = new Map();
  const knownFiles = [...new Set([...state.files, ...old.ids.keys()])];
  const fixedInputs = new Map();
  const lookupCurrent = fileLookup(state.files);
  const lookupOld = fileLookup(old.ids.keys());
  const addInputs = (reader, files) => fixedInputs.set(reader, [...(fixedInputs.get(reader) ?? []), ...files]);
  for (const [file, consumers] of RUNTIME_READERS) consumers.forEach((reader) => addInputs(reader, [file]));
  for (const edge of EXECUTION_EDGES.filter(({ children }) => children)) addInputs(edge.caller, edgeScripts(edge, knownFiles));

  const parsed = new Map();
  const scan = (file, text) => {
    const previous = parsed.get(file);
    if (previous?.has(text)) return previous.get(text);
    const syntax = dependencySyntax(file, text);
    const texts = previous ?? new Map();
    texts.set(text, syntax);
    parsed.set(file, texts);
    return syntax;
  };
  for (const reader of opaqueScopes.keys()) {
    const text = state.files.has(reader) ? work.read(reader)?.text ?? null : null;
    if (text !== null && !scan(reader, text).opaque.includes(null)) {
      throw new Error('OPAQUE_SCOPES 过时登记：' + reader + ' 已没有认不出作用域的动态加载，删掉这一条');
    }
  }
  const pending = [...entries].flatMap(([file, commands]) => [...new Set(commands.map(({ cwd }) => cwd))].map((cwd) => [file, cwd]));
  const visited = new Set();
  const add = (target, reader, cwd) => {
    if (target === reader) return;
    if (!readers.has(target)) readers.set(target, new Set());
    readers.get(target).add(reader);
    if (GRAPH_SOURCE.test(target) || fixedInputs.has(target) || /\.ps1$/i.test(target)) pending.push([target, cwd]);
    else if (state.files.has(target)) work.read(target);
  };

  for (let index = 0; index < pending.length; index++) {
    const [file, cwd] = pending[index];
    const key = JSON.stringify([file, cwd]);
    if (visited.has(key)) continue;
    visited.add(key);
    if (visited.size > MAX_GRAPH_FILES) throw new Error('反向依赖图超过安全上限 (' + MAX_GRAPH_FILES + ')');
    const current = state.files.has(file) ? work.read(file) : null;
    if (current && current.identity !== file) add(current.identity, file, cwd);
    const atBase = old.ids.has(file) ? old.text(file, current?.text ?? null) : null;
    if (!current && atBase === null) continue;
    for (const input of fixedInputs.get(file) ?? []) add(input, file, cwd);
    if (/\.ps1$/i.test(file)) {
      for (const text of new Set([current?.text ?? null, atBase].filter((one) => one !== null))) {
        for (const target of psReferences(file, text)) {
          const found = lookupCurrent(target) ?? lookupOld(target);
          if (found) add(found, file, cwd);
        }
      }
    }
    if (!GRAPH_SOURCE.test(file)) continue;
    const trees = [
      [current?.text ?? null, lookupCurrent, (file) => work.read(file)?.text ?? null],
      [atBase, lookupOld, (file) => old.text(file, work.read(file)?.text ?? null)],
    ];
    for (const [text, lookup, source] of trees) {
      if (text === null) continue;
      const syntax = scan(file, text);
      for (const { spec, style } of syntax.references) {
        const from = style === 'cwd-resource' ? path.posix.join(cwd, '<command>') : style === 'root-resource' ? '<root>' : file;
        for (const target of moduleTargets(from, spec, style, lookup, source)) add(target, file, cwd);
      }
      if (syntax.opaque.length > 0 || syntax.resourceScopes.length > 0) {
        const scopes = opaque.get(file) ?? new Map();
        const unbounded = opaqueScopes.get(file);
        const loads = syntax.opaque.flatMap((spec) => spec === null && unbounded ? unbounded.map((prefix) => './' + path.posix.relative(path.posix.dirname(file), prefix) + '/') : [spec]);
        for (const [spec, resource] of [...loads.map((spec) => [spec, false]), ...syntax.resourceScopes.map((spec) => [spec, true])]) {
          const scope = spec === null ? '.' : resolve(file, spec);
          if (scope === '..' || scope.startsWith('../')) continue;
          const prefix = scope === '.' ? '' : scope.replace(/\/$/, '') + '/';
          scopes.set(prefix, resource || scopes.get(prefix) === true);
        }
        opaque.set(file, scopes);
      }
    }
  }
  return { readers, opaque };
}

const sameInputs = (a, b) => a.head === b.head &&
  JSON.stringify(a.seeds) === JSON.stringify(b.seeds) && a.files.size === b.files.size && [...a.files].every((file) => b.files.has(file));

function checkInputs(root, initial, cache) {
  if (!sameInputs(initial, targetInputs(root, initial.base))) throw new Error('Git 基准或改动清单发生变化');
  const { read } = worktreeReader(root);
  for (const [file, before] of cache) {
    const now = read(file);
    if (before?.identity !== now?.identity || before?.digest !== now?.digest) throw new Error(file + ' 发生变化');
  }
}

// An explicit --only-named run needs byte and base checks without a dependency graph.
export function namedTargetInputs(root, named) {
  const state = targetInputs(root);
  const work = worktreeReader(realpathSync.native(root));
  for (const file of named) work.read(file);
  return { base: state.base, verify: () => checkInputs(root, state, work.cache) };
}

// The real-clock guard's two lists (test-clock-guard.mjs; Task 40a31cc0, PLAN-resident-flaky-selectall-20261205 §2 B). A line
// bears only on the file it names: the guard lets a listed file's clock through only in a process of a listed test, and
// the allowlist names the test file whose sleep()/elapsedMs() it lets through. A changed list therefore affects the
// files its added and removed lines (allowlist entries) name, and the clock scan run with every --run-files and in
// whimwren-cloud judges the list itself. A list that cannot be read here, or a changed entry that names no file, keeps the
// coverage fallback.
const CLOCK_LISTS = {
  'config/test-clock-debt.txt': (text) => text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
    .map((line) => [line, line]),
  'scripts/ci/test-clock-allow.json': (text) => {
    const entries = JSON.parse(text);
    if (!Array.isArray(entries)) throw new Error('not a JSON array');
    return entries.map((entry) => [JSON.stringify(entry), entry?.file]);
  },
};

function baseText(root, base, file) {
  const entry = splitPaths(targetGit(root, ['ls-tree', '-z', base, '--', file]))[0];
  if (!entry) return null;
  const [, type, id] = entry.slice(0, entry.indexOf('\t')).split(' ');
  return type === 'blob' ? targetGit(root, ['cat-file', 'blob', id]) : null;
}

function clockListChanges(root, state, work) {
  const handled = new Set();
  const names = new Set();
  for (const [list, lines] of Object.entries(CLOCK_LISTS)) {
    if (!state.seeds.includes(list)) continue;
    let changed;
    try {
      const [before, after] = [baseText(root, state.base, list), work.read(list)?.text ?? null]
        .map((text) => new Map(text === null ? [] : lines(text)));
      changed = [...before].filter(([key]) => !after.has(key)).concat([...after].filter(([key]) => !before.has(key)));
    } catch {
      continue;
    }
    if (!changed.every(([, file]) => typeof file === 'string' && inside(path.posix.normalize(file)) && !file.includes('\\'))) continue;
    handled.add(list);
    for (const [, file] of changed) if (state.files.has(file) && work.read(file)) names.add(file);
  }
  return { handled, names: [...names].sort() };
}

// One local plan. The worker receives the individual file list and still uses
// planFiles for each original command, including separate known-failure policies.
export function planTargetedFiles(root, suite, named, { env = process.env, platform = hostPlatform(), opaqueScopes = OPAQUE_SCOPES } = {}) {
  root = realpathSync.native(root);
  if (realpathSync.native(targetGit(root, ['rev-parse', '--show-toplevel']).trim()) !== root) {
    throw new Error('--root 必须指向 Git 工作树根目录');
  }
  const state = targetInputs(root);
  const work = worktreeReader(root);
  const currentFiles = new Set(state.files);
  // The files a changed clock-list line names count as changed: their reverse closure is what the change affects.
  const clock = clockListChanges(root, state, work);
  const changedSeeds = [...new Set([...state.seeds, ...clock.names])];
  const seeds = [...new Set([...changedSeeds, ...named])];
  for (const file of seeds) if (!work.read(file)) currentFiles.delete(file);
  const graphState = { ...state, files: currentFiles };
  const groups = new Map([[suite, { suite, names: new Set(named), reasons: new Set() }]]);
  const deferred = new Map();
  const groupFor = (map, suite) => {
    if (!map.has(suite)) map.set(suite, { suite, names: new Set(), reasons: new Set() });
    return map.get(suite);
  };
  const matches = [];
  const matchKeys = new Set();
  const graphStart = performance.now();
  if (seeds.length) {
    const old = oldGraphInputs(root, state);
    const { entries, platforms, addedSuites } = targetedEntries(root, graphState, env, work);
    const { readers, opaque } = dependencyGraph(graphState, old, work, entries, opaqueScopes);
    // A changed file inside an opaque reader's scope gets a synthetic edge to that reader (d23c91c7 A2): the tests that
    // reach the reader are selected file by file, as through a static edge. Rule B below still looks at static edges only,
    // so a file no reader names statically keeps its fallback. A clock-list line changes no file's text: it adds no edge.
    const dynamicReaders = new Map();
    for (const [reader, scopes] of opaque) {
      for (const file of state.seeds) {
        if (file === reader || ![...scopes].some(([scope, resource]) => (resource || GRAPH_SOURCE.test(file)) && file.startsWith(scope))) continue;
        if (!dynamicReaders.has(file)) dynamicReaders.set(file, new Set());
        dynamicReaders.get(file).add(reader);
      }
    }
    const affected = reverseClosure(seeds, readers, dynamicReaders);
    const changed = reverseClosure(changedSeeds, readers, dynamicReaders);
    for (const file of affected.parent.keys()) {
      for (const reader of registeredRuntimeReaders(file)) {
        // B8-A3 过渡：读取者在旧位置或 archive/ 下出现一个就算在（A1 的位置只有 archive/ 一个）。
        if (!locationsOf(reader).some((at) => currentFiles.has(at) && work.read(at))) throw new Error(file + ' 的登记读取者缺失：' + reader);
      }
    }
    // The entries of a suite (its test files and the files its commands name, on every platform) and the graph nodes they
    // read, by suite; a suite names a file when one of them holds its basename outside comments.
    let forward = null;
    const scanned = new Map();
    const names = (id, nested) => {
      if (!scanned.has(id)) {
        if (!forward) {
          forward = new Map();
          for (const [target, from] of readers) for (const reader of from) forward.set(reader, [...(forward.get(reader) ?? []), target]);
        }
        const files = new Set([...entries].filter(([, list]) => list.some((command) => command.suite === id)).map(([file]) => file));
        for (const file of files) for (const target of forward.get(file) ?? []) files.add(target);
        // A graph node can be a directory (a test reading its package directory): it has no text, and is no file input;
        // the suite reads every file under it, so any file under that directory is named by the suite (full-path prefix).
        const dirs = [...files].filter((file) => !currentFiles.has(file) && [...currentFiles].some((name) => name.startsWith(file + '/')));
        scanned.set(id, { dirs, texts: [...files].map((file) => codeText(file, currentFiles.has(file) ? work.read(file)?.text ?? '' : '')) });
      }
      const { dirs, texts } = scanned.get(id);
      if (dirs.some((dir) => nested.startsWith(dir + '/'))) return true;
      const basename = path.posix.basename(nested);
      const pattern = new RegExp('(?<![\\w.-])' + basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w.-])', 'i');
      return texts.some((text) => pattern.test(text));
    };
    const fallback = (id, reason, on = platforms.get(id)) => {
      groupFor(on.includes(platform) ? groups : deferred, id).reasons.add(reason);
    };
    for (const [file, commands] of entries) {
      if (!affected.parent.has(file)) continue;
      for (const command of commands) {
        const explicit = command.suite === suite && named.has(file);
        // A named file by itself belongs to the requested suite. Actual changes
        // retain their existing cross-suite expansion even when also named.
        if (!explicit && named.has(file) && !changed.parent.has(file)) continue;
        const local = explicit || command.platforms.includes(platform);
        const group = groupFor(local ? groups : deferred, command.suite);
        group.names.add(file);
        if (command.whole && (!explicit || changed.parent.has(file))) group.reasons.add(file + ' 的命令只能整条执行');
        const key = JSON.stringify([command.suite, file, local]);
        if (!explicit && !matchKeys.has(key)) {
          matchKeys.add(key);
          const chain = named.has(file) ? changed.chain(file) : affected.chain(file);
          matches.push({ suite: command.suite, file, local, platforms: command.platforms, chain });
        }
      }
    }
    // A changed clock list is covered by the closure of the files its lines name; a named JavaScript file
    // with no edge falls back as a changed one would (PowerShell and Python lines bear only on the static scan).
    const unreached = clock.names.filter((file) => !state.seeds.includes(file) && GRAPH_SOURCE.test(file));
    for (const file of [...state.seeds, ...unreached]) {
      if (clock.handled.has(file)) continue;
      if (/\.ps1$/i.test(file)) fallback('powershell-count', file + ' 命中 PowerShell 全仓扫描');
      if (pureDocs(file)) continue;
      // A nested .md/.rst/.txt is an input only of a suite whose scanned sources name it (d23c91c7 B3).
      const nestedDoc = /\.(?:md|rst|txt)$/i.test(file);
      const known = readers.has(file) || entries.has(file);
      const resource = !GRAPH_SOURCE.test(file) && !SCRIPT_SOURCE.test(file);
      const ids = new Set(addedSuites);
      // A resource edge covers the suites reachable through that edge. Other
      // suites selected for this resource can still read it through composed paths.
      if (!known || resource) {
        for (const check of Object.keys(SUITES)) {
          for (const id of selectSuites(check, [file]).suites) ids.add(id);
        }
      }
      if (!known && !ids.size) throw new Error('覆盖未确定：' + file + ' 找不到引用边或适用套件');
      if (!ids.size) continue;
      for (const reader of reverseClosure([file], readers).parent.keys()) {
        for (const command of entries.get(reader) ?? []) ids.delete(command.suite);
      }
      if (nestedDoc) for (const id of [...ids]) if (!CONTENT_BOUND_SUITES.has(id) && !names(id, file)) ids.delete(id);
      for (const id of ids) {
        if (addedSuites.has(id)) {
          fallback(id, file + ' 缺少可静态定位的引用边，候选独有套件按 CI 选择整套执行');
          continue;
        }
        const onlyGlobal = Object.values(SUITES).some((check) => check[id]?.includes('**'));
        fallback(id, file + ' 缺少可静态定位的引用边，按 ' + (onlyGlobal ? '全仓 **' : 'SUITES / SELECT_ALL') + ' 规则兜底');
      }
    }
  }
  if (matches.length > MAX_PLAN_ENTRIES) throw new Error('定向计划超过安全上限 (' + MAX_PLAN_ENTRIES + ')');
  const graphMs = seeds.length ? Math.round(performance.now() - graphStart) : 0;
  // A path may change during planning itself. Check the same byte evidence
  // before acquiring a slot and after all groups complete.
  const verify = () => checkInputs(root, state, work.cache);
  verify();
  const ordered = (map) => [...map.values()].sort((a, b) => a.suite.localeCompare(b.suite)).map((group) => ({
    suite: group.suite, files: [...group.names].sort(), reasons: [...group.reasons].sort(),
  }));
  matches.sort((a, b) => a.suite.localeCompare(b.suite) || a.file.localeCompare(b.file));
  return { head: state.head, main: state.main, base: state.base, graphMs, matches, groups: ordered(groups), deferred: ordered(deferred), verify };
}

// Reverse closure from explicit seed paths (or the worktree changes against base) to the test files that reach them,
// each paired with the owning suite entry ({ suite, cwd, whole, platforms }) that runs it. Unlike planTargetedFiles it
// takes an explicit base commit (never assumes a local origin/main ref), never runs SUITES/** fallbacks, and returns
// test entries only (callers decide what their environment can execute vs name as a notice). Uses the same dependency
// graph (extensionless TS resolution, execution edges, old base blobs, opaque esbuild/loader readers) as --run-files.
export function reverseSuiteEntries(root, { base, seeds = null, env = process.env, opaqueScopes = OPAQUE_SCOPES } = {}) {
  if (!base) throw new Error('reverseSuiteEntries needs an explicit base commit');
  root = realpathSync.native(root);
  if (realpathSync.native(targetGit(root, ['rev-parse', '--show-toplevel']).trim()) !== root) {
    throw new Error('--root 必须指向 Git 工作树根目录');
  }
  targetGit(root, ['rev-parse', '--verify', `${base}^{commit}`]);
  const state = targetInputs(root, base);
  const graphSeeds = [...new Set(seeds === null ? state.seeds : seeds)].sort();
  const work = worktreeReader(root);
  const currentFiles = new Set([...state.files].filter((file) => work.read(file) !== null));
  const graphState = { ...state, seeds: graphSeeds, files: currentFiles };
  const old = oldGraphInputs(root, { base: state.base, seeds: [...new Set([...state.seeds, ...graphSeeds])] });
  const { entries } = targetedEntries(root, graphState, env, work);
  const { readers, opaque } = dependencyGraph(graphState, old, work, entries, opaqueScopes);
  const dynamicReaders = new Map();
  for (const [reader, scopes] of opaque) {
    for (const file of graphSeeds) {
      if (file === reader || ![...scopes].some(([scope, resource]) => (resource || GRAPH_SOURCE.test(file)) && file.startsWith(scope))) continue;
      if (!dynamicReaders.has(file)) dynamicReaders.set(file, new Set());
      dynamicReaders.get(file).add(reader);
    }
  }
  const affected = reverseClosure(graphSeeds, readers, dynamicReaders);
  const matches = [];
  const seenMatch = new Set();
  const testOwners = Object.create(null);
  // Every test file reachable in the dependency graph, including tests no SUITE_COMMANDS command currently runs
  // (testOwners[file] = []): callers can report unowned tests instead of silently losing them from graph.matches.
  const affectedTests = [...affected.parent.keys()].filter((file) => isTestFile(file) && currentFiles.has(file)).sort();
  for (const file of new Set([...entries.keys(), ...affectedTests])) {
    if (!isTestFile(file)) continue;
    const owners = [];
    const ownerKeys = new Set();
    for (const command of entries.get(file) ?? []) {
      const ownerKey = JSON.stringify([command.suite, command.cwd]);
      if (ownerKeys.has(ownerKey)) continue;
      ownerKeys.add(ownerKey);
      owners.push({ suite: command.suite, cwd: command.cwd, whole: Boolean(command.whole), platforms: [...command.platforms] });
    }
    testOwners[file] = owners;
  }
  for (const [file, commands] of entries) {
    if (!isTestFile(file) || !affected.parent.has(file)) continue;
    for (const command of commands) {
      const key = JSON.stringify([command.suite, file, command.cwd]);
      if (seenMatch.has(key)) continue;
      seenMatch.add(key);
      matches.push({ file, suite: command.suite, cwd: command.cwd, whole: Boolean(command.whole),
        platforms: [...command.platforms], chain: affected.chain(file) });
    }
  }
  matches.sort((a, b) => a.file.localeCompare(b.file) || a.suite.localeCompare(b.suite) || a.cwd.localeCompare(b.cwd));
  return { base: state.base, seeds: graphSeeds, files: [...currentFiles].sort(), affectedTests, matches, testOwners };
}

// The main commit the lists are measured against: --base, CI_BASE_SHA (the required checks' base), else the newest
// origin/main commit HEAD contains (a pull request's merge commit contains its base; the required checks fetch all).
export function resolveBase(root, explicit, env = process.env) {
  for (const value of [explicit, env.CI_BASE_SHA]) if (value && !/^0+$/.test(value)) return value;
  try {
    return git(root, ['merge-base', 'HEAD', 'refs/remotes/origin/main']).trim();
  } catch {
    return null;
  }
}

// The table as the base holds it, parsed (a table the base does not have is null), and the files it tracks. Throws
// when the base cannot be read.
export function readBaseline(root, base) {
  if (!base) throw new Error('no base: pass --base <main commit>, set CI_BASE_SHA or fetch origin/main');
  try {
    git(root, ['cat-file', '-e', `${base}^{commit}`]);
  } catch {
    throw new Error('no such commit in this checkout; fetch main first');
  }
  const at = (file) => {
    try {
      return JSON.parse(git(root, ['show', `${base}:${file}`]));
    } catch (error) {
      if (/does not exist|exists on disk, but not in/.test(String(error.stderr))) return null;
      throw error;
    }
  };
  const files = git(root, ['ls-tree', '-r', '--name-only', '-z', base]).split(' ').filter(Boolean);
  // B8 改名：基准到这个检出的改名（新路径 -> 旧路径），旧路径已不在检出里；改名后的条目或文件就是基准里的那一个。
  return { base, table: at(TABLE_PATH), files, renames: renamesSince(root, base) };
}

// Entries the base does not have: the uncovered table once its base has the rule.
function growth(table, baseline) {
  const problems = [];
  const at = `the base (${baseline.base})`;
  if (SHRINKING_SCHEMAS.includes(baseline.table?.schema)) {
    if (!SHRINKING_SCHEMAS.includes(table?.schema)) problems.push(`${TABLE_PATH}: schema must stay ${SHRINKING_SCHEMA}, as at ${at}: the list only shrinks`);
    const listed = new Set((Array.isArray(baseline.table.tests) ? baseline.table.tests : []).map((entry) => entry?.path));
    for (const entry of Array.isArray(table?.tests) ? table.tests : []) {
      // B8-A3 过渡：同一位置的新旧两条条目互为同义；基准列了其中一条，另一条就不是增长（A1 的位置没有同义条目）。
      if (typeof entry?.path === 'string' && ![...locationsOf(entry.path), baseline.renames?.get(entry.path)].filter(Boolean).some((place) => listed.has(place))) {
        problems.push(`${entry.path}: ${at} does not list it; ${TABLE_PATH} only shrinks: make a required suite run it`);
      }
    }
  }
  // platformGaps only shrinks once the base has it: per file and platform, so a moved line is no growth.
  if (Array.isArray(baseline.table?.platformGaps)) {
    const count = (gaps) => gaps.reduce((counts, gap) => {
      const key = `${gap?.path} (${gap?.platform})`;
      return counts.set(key, (counts.get(key) ?? 0) + 1);
    }, new Map());
    const before = count(baseline.table.platformGaps);
    for (const [key, n] of count(Array.isArray(table?.platformGaps) ? table.platformGaps : [])) {
      if (n > (before.get(key) ?? 0)) {
        problems.push(`platformGaps ${key}: ${at} lists ${before.get(key) ?? 0}, this tree ${n}; platformGaps only shrinks: run the test in a ${key.slice(key.lastIndexOf('(') + 1, -1)} suite`);
      }
    }
  }
  return problems;
}

const entryProblems = (entry) => {
  const name = typeof entry?.path === 'string' ? entry.path : JSON.stringify(entry);
  const problems = [];
  if (typeof entry?.path !== 'string' || entry.path === '') problems.push(`${name}: path must be a repository path`);
  if (!KINDS.includes(entry?.kind)) problems.push(`${name}: kind must be one of ${KINDS.join(', ')}`);
  if (!(typeof entry?.reason === 'string' && [...entry.reason.trim()].length >= 20)) problems.push(`${name}: reason of at least 20 characters`);
  if (!(typeof entry?.task === 'string' && TASK_ID.test(entry.task))) problems.push(`${name}: task must be a Whimwren Task id`);
  if (typeof entry?.path === 'string' && entry.path.includes('*') && entry.kind !== 'archive') {
    problems.push(`${name}: only an archive entry may be a pattern; list ${entry.kind} files one by one`);
  }
  if (entry?.kind === 'other-workflow' && !(typeof entry.workflow === 'string' && /^[\w.-]+\.ya?ml$/.test(entry.workflow))) {
    problems.push(`${name}: an other-workflow entry names its workflow file (.github/workflows/<name>.yml)`);
  }
  return problems;
};

// Each registration gated to platforms none of the suites that run its file run on: { path, line, platform, suites, runsOn }.
function registeredPlatformGaps(runs, bySuite, source, commands, platformsOf) {
  const known = [...new Set(Object.keys(commands).flatMap((id) => platformsOf(id)))];
  const gaps = [];
  for (const [file, through] of runs) {
    if (!NODE_SOURCE.test(file)) continue;
    const suites = [...new Set(through.flatMap((test) => bySuite.get(test) ?? []))];
    const runsOn = [...new Set(suites.flatMap((id) => platformsOf(id)))];
    const text = source(file) ?? '';
    for (const { pattern, only } of PLATFORM_GATES) {
      for (const match of text.matchAll(pattern)) {
        const allowed = match[1] === only ? [match[3]] : known.filter((platform) => platform !== match[3]);
        if (allowed.some((platform) => runsOn.includes(platform))) continue;
        const at = match.index + match[0].indexOf('process.platform');
        gaps.push({ path: file, line: text.slice(0, at).split(/\r?\n/).length, platform: allowed.join(','), suites, runsOn });
      }
    }
  }
  return gaps.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
}

// A gap runs nowhere in CI: it fails unless platformGaps lists it, and an entry that matches no gap fails.
function platformGapProblems(gaps, table) {
  const problems = [];
  const keyOf = (gap) => `${gap?.path}:${gap?.line} (${gap?.platform})`;
  const entries = Array.isArray(table?.platformGaps) ? table.platformGaps : [];
  if (table?.platformGaps !== undefined && !Array.isArray(table.platformGaps)) problems.push(`${TABLE_PATH}: "platformGaps" must be a list of entries`);
  const listed = new Set(entries.map(keyOf));
  for (const gap of gaps.filter((candidate) => !listed.has(keyOf(candidate)))) {
    problems.push(`${gap.path}:${gap.line}: registers tests on ${gap.platform} only, but the suites that run it (${gap.suites.join(', ')}) run on ${gap.runsOn.join(', ')} only: run it in a ${gap.platform} suite or list it in platformGaps of ${TABLE_PATH}`);
  }
  const found = new Set(gaps.map(keyOf));
  for (const entry of entries) {
    if (!found.has(keyOf(entry))) problems.push(`platformGaps ${keyOf(entry)}: no such platform gap; remove or correct the entry`);
    else if (!(typeof entry.reason === 'string' && [...entry.reason.trim()].length >= 20 && typeof entry.task === 'string' && TASK_ID.test(entry.task))) {
      problems.push(`platformGaps ${keyOf(entry)}: an entry has a reason of at least 20 characters and a Whimwren Task id`);
    }
  }
  return problems;
}

const PULL_REQUEST_TRIGGER = /^\s*(?:-\s*)?pull_request\s*:?\s*$|^on:.*\bpull_request\b(?!_)/m;

// The whole verdict; inputs are injectable so the test can add files that do not exist.
// baseline ({ base, table, files }: the table at the base and the files it tracks) defaults to readBaseline at
// resolveBase(root, base); a baseline without files has none, so every file an archive pattern matches is new.
export function coverage({ root = DEFAULT_ROOT, tracked = trackedFiles(root), read = (file) => readOr(root, file),
  table = readTable(root), base, baseline, commands = SUITE_COMMANDS, listUnit, platformsOf = suitePlatforms } = {}) {
  const trackedSet = new Set(tracked);
  const tests = tracked.filter(isTestFile);
  const { runs: bySuite, collects } = suiteFiles(root, { commands, tracked, listUnit });
  const sources = new Map();
  const source = (file) => {
    if (!sources.has(file)) sources.set(file, read(file) ?? '');
    return sources.get(file);
  };
  const runs = runningTests(bySuite, trackedSet, source);
  // Runner files under another name are helpers when a test file or a suite-run file reaches them.
  const reached = new Set();
  const walk = [...tests, ...bySuite.keys()].filter((file) => NODE_SOURCE.test(file));
  while (walk.length > 0) {
    const file = walk.pop();
    for (const target of relativeSpecifiers(source(file)).map((spec) => resolve(file, spec))) {
      if (!trackedSet.has(target) || reached.has(target)) continue;
      reached.add(target);
      if (NODE_SOURCE.test(target)) walk.push(target);
    }
  }
  const misnamed = tracked.filter((file) => !isTestFile(file) && (NODE_SOURCE.test(file) || file.endsWith('.py')) &&
    !bySuite.has(file) && !reached.has(file) && importsRunner(file, source(file)));

  const problems = [];
  if (baseline === undefined) {
    const at = resolveBase(root, base);
    try {
      baseline = readBaseline(root, at);
    } catch (error) {
      problems.push(`${TABLE_PATH}: cannot read the base${at ? ` ${at}` : ''}: ${error.message}`);
    }
  }
  if (baseline) problems.push(...growth(table, baseline));
  const baseFiles = baseline ? new Set(Array.isArray(baseline.files) ? baseline.files : []) : null;
  const entries = Array.isArray(table?.tests) ? table.tests : [];
  if (!Array.isArray(table?.tests)) problems.push(`${TABLE_PATH}: "tests" must be a list of entries`);
  const seen = new Set();
  const exempt = new Map();
  const subjects = new Set([...tests, ...misnamed]);
  const kinds = {};
  for (const entry of entries) {
    const own = entryProblems(entry);
    problems.push(...own);
    if (typeof entry?.path !== 'string') continue;
    if (seen.has(entry.path)) problems.push(`${entry.path}: listed twice`);
    seen.add(entry.path);
    const pattern = entry.path.includes('*') ? globToRegExp(entry.path) : null;
    // B5-T1 过渡：条目按旧位置写，文件可能在 apps/clued-cloud 或 apps/whimwren-cloud（locationsOf 给出两个写法），两个都认。
    const places = locationsOf(entry.path).map((place) => (pattern ? globToRegExp(place) : place));
    const matches = pattern ? [...new Set([...subjects, ...runs.keys()])].filter((file) => places.some((one) => one.test(file)))
      : places;
    const running = matches.filter((file) => runs.has(file) || bySuite.has(file));
    if (running.length > 0) {
      problems.push(`${entry.path}: ${pattern ? `matches ${running.join(', ')}, which runs` : 'runs'} in a required suite (${[...new Set(running.flatMap((file) => bySuite.get(file) ?? ['imported by a test that runs']))].join(', ')}); ${pattern ? 'narrow' : 'remove'} the entry`);
      continue;
    }
    // B8-A3 过渡：一条封存条目有旧位置与 archive/ 两个同义位置，只要求至少一个位置有文件（逐个条目判断）；
    // A1 的位置已收尾，locationsOf 只给出它自己，仍按 archive/ 一个位置核对。
    const locations = locationsOf(entry.path);
    if (pattern && matches.length === 0 && !locations.filter((place) => place !== entry.path)
      .some((place) => [...new Set([...subjects, ...runs.keys()])].some((file) => globToRegExp(place).test(file)))) {
      problems.push(`${entry.path}: matches no test file; remove the entry`);
    }
    if (!pattern && !locations.some((place) => trackedSet.has(place))) problems.push(`${entry.path}: no such tracked file; remove the entry`);
    else if (!pattern && !locations.some((place) => subjects.has(place))) problems.push(`${entry.path}: neither a test file nor a file that imports a test runner; remove the entry`);
    if (entry.kind === 'other-workflow' && typeof entry.workflow === 'string' && own.length === 0) {
      const text = read(`.github/workflows/${entry.workflow}`);
      if (text === null) problems.push(`${entry.path}: workflow .github/workflows/${entry.workflow} does not exist`);
      else {
        if (!PULL_REQUEST_TRIGGER.test(text)) problems.push(`${entry.path}: workflow ${entry.workflow} has no pull_request trigger`);
        const names = [path.posix.basename(entry.path), entry.path.replace(/\.py$/, '').replaceAll('/', '.')];
        if (!names.some((name) => text.includes(name))) problems.push(`${entry.path}: workflow ${entry.workflow} does not name this test`);
      }
    }
    if (pattern && baseFiles) {
      // B8-A3 过渡：基准里位于旧位置的文件挪到 archive/ 后仍是同一个文件，不算封存目录里的新测试。
      // B8 改名：基准里的文件改名过来（git diff -M），也不是新测试。
      for (const file of matches.filter((match) => ![...locationsOf(match), baseline.renames?.get(match)].filter(Boolean).some((place) => baseFiles.has(place)))) {
        problems.push(`${file}: the base (${baseline.base}) does not have it; the archive ${entry.path} is sealed and takes no new test: make a required suite run it`);
      }
    }
    for (const file of matches) exempt.set(file, entry);
    kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
  }
  const uncovered = tests.filter((file) => !runs.has(file) && !exempt.has(file));
  for (const file of uncovered) {
    const dir = path.posix.dirname(file);
    const siblings = [...new Set(tests.filter((other) => path.posix.dirname(other) === dir && bySuite.has(other)).flatMap((other) => bySuite.get(other)))];
    const hint = file.endsWith('.ps1') ? ' (no suite command takes a PowerShell file yet: ci-required-selection.mjs must learn one first)'
      : siblings.length ? ` (other tests of ${dir} run in ${siblings.join(', ')}: add it to that command)` : '';
    problems.push(`${file}: no required suite runs it and ${TABLE_PATH} does not list it${hint}`);
  }
  for (const file of misnamed.filter((candidate) => !exempt.has(candidate))) {
    problems.push(`${file}: imports a test runner but is not named as a test file and no test imports it: rename it (*.test.mjs, test_*.py) or list it`);
  }
  const platformGaps = registeredPlatformGaps(runs, bySuite, source, commands, platformsOf);
  problems.push(...platformGapProblems(platformGaps, table));
  return {
    problems, collects, kinds, platformGaps,
    counts: { tests: tests.length, runs: tests.filter((file) => runs.has(file)).length, exempt: tests.filter((file) => exempt.has(file)).length, misnamed: misnamed.length },
  };
}

if (import.meta.main) {
  const option = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
  const root = option('--root') ? path.resolve(option('--root')) : DEFAULT_ROOT;
  const result = coverage({ root, base: option('--base') });
  if (result.problems.length > 0) {
    console.error(`TESTS_NOT_COVERED: ${result.problems.length} problem(s)\n${result.problems.join('\n')}`);
    console.error(`\nA file in one of these is taken without editing the command:\n${result.collects.join('\n')}`);
    console.error(`Otherwise list it in a suite command (scripts/ci/ci-required-selection.mjs). ${TABLE_PATH} only shrinks.`);
    process.exitCode = 1;
  } else {
    const { tests, runs, exempt, misnamed } = result.counts;
    console.log(`tests covered: ${tests} test files, ${runs} run in a required suite, ${exempt} listed in ${TABLE_PATH}` +
      ` (${Object.entries(result.kinds).map(([kind, n]) => `${kind} ${n}`).join(', ')}); ${misnamed} runner files under another name, all listed`);
  }
}
