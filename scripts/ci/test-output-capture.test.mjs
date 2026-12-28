// scripts/ci/test-output-capture.mjs 的守卫（任务 1a4cfd1c，PLAN-1a4cfd1c-entry-runs-all-20261214 §4.3）。
// 两个测试：静态守卫扫描所有 *.test.mjs，凡直接给 process.stdout.write / process.stderr.write 赋值的一律失败；
// 入口计数在子进程里用 node --test --test-reporter=tap 跑 local-suite-slots.test.mjs，报出的测试数必须等于
// 该文件里顶层 test 声明的个数，且每个声明名都出现在 TAP 里——L、M、N 吞结果时这条会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { suiteFiles, trackedFiles } from './check-tests-covered.mjs';
import { SUITE_COMMANDS, suitePlatforms } from './ci-required-selection.mjs';
import { cloudPathIn } from './cloud-app.mjs';
import { testFileKind } from './test-clock-scan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 显式例外：migration-ledger.test.mjs 的 quiet() 只吞字符串、Buffer 原样放行（不会吞掉测试运行器的汇报），
// 且它要 stdout 与 stderr 分开返回，captureOutput 只给合并文本，故不改用工具，在此登记理由。
// Whimwren 改名 B5-T1 过渡：登记的应用文件按检出里实际的目录认（apps/whimwren-cloud 在则用它）。
const EXCEPTIONS = Object.fromEntries(Object.entries({
  'apps/whimwren-cloud/tests/migration-ledger.test.mjs': 'quiet() swallows strings only, passes Buffers through, and needs out and err separately',
}).map(([file, why]) => [cloudPathIn(ROOT, file), why]));

// 赋值（不是 == 比较）：process.stdout.write = 或 process.stderr.write =。
const ASSIGNMENT = /process\.(stdout|stderr)\.write\s*=(?!=)/;

test('静态守卫：*.test.mjs 不得直接给 process.stdout.write / process.stderr.write 赋值（登记例外除外）', () => {
  const files = execFileSync('git', ['ls-files', '*.test.mjs'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').map((line) => line.trim()).filter(Boolean);
  assert.ok(files.length > 0, 'git ls-files found no test files');
  const self = 'scripts/ci/test-output-capture.test.mjs'; // 本文件自带守卫正则，不扫自己
  const hits = [];
  for (const file of files) {
    if (file === self) continue;
    const lines = readFileSync(path.join(ROOT, file), 'utf8').split('\n');
    lines.forEach((line, index) => { if (ASSIGNMENT.test(line)) hits.push({ file, line: index + 1 }); });
  }
  // 例外必须仍是真例外：登记的文件里确有赋值，否则例外过期，应删掉登记。
  for (const file of Object.keys(EXCEPTIONS)) {
    assert.ok(existsSync(path.join(ROOT, file)), `the exception names a file that no longer exists: ${file}`);
    assert.ok(hits.some((hit) => hit.file === file), `${file} is registered as an exception but no longer assigns to stdout/stderr.write: remove the registration`);
  }
  const unregistered = hits.filter((hit) => !(hit.file in EXCEPTIONS));
  assert.deepEqual(unregistered, [],
    `these test files assign to process.stdout.write / process.stderr.write (swallow the test runner's reports during an await); use captureOutput from scripts/ci/test-output-capture.mjs: ${unregistered.map((hit) => `${hit.file}:${hit.line}`).join(', ')}`);
});

test('入口计数：node --test 跑 local-suite-slots.test.mjs 报出的测试数等于声明数，每个声明名都在 TAP 里', () => {
  const target = 'scripts/ci/local-suite-slots.test.mjs';
  const source = readFileSync(path.join(ROOT, target), 'utf8');
  // 顶层声明：行首 test( 或 test.skip( 等，名字是第一个单引号串（允许 \' 转义）。从文件数出来，不写死。
  const names = [...source.matchAll(/^test(?:\.\w+)?\(\s*'((?:[^'\\]|\\.)*)'/gm)].map((match) => match[1].replace(/\\'/g, "'"));
  assert.ok(names.length > 0, `no top-level test declarations found in ${target}`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // 在测试工作进程里起子进程时，删掉它，子进程才像一次普通运行
  const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', target],
    { cwd: ROOT, env, encoding: 'utf8' }); // 不设 timeout：入口对整条命令限时（时钟守卫 REAL_CLOCK_IN_TEST）
  const tap = `${child.stdout ?? ''}\n${child.stderr ?? ''}`;
  const counts = [...tap.matchAll(/^# tests (\d+)$/gm)].map((match) => Number(match[1]));
  assert.ok(counts.length > 0, `no "# tests N" line in the TAP output (exit ${child.status}):\n${tap.slice(-2000)}`);
  assert.equal(counts.at(-1), names.length,
    `the entry reported ${counts.at(-1)} tests but ${target} declares ${names.length}`);
  for (const name of names) assert.ok(tap.includes(name), `the TAP output does not name the declared test: ${name}`);
});

// Windows 上收尾删临时目录偶发占用会把已通过的用例判红（任务 2027641b）：win32 套件的测试文件、它们经相对导入带进来的
// 测试与夹具文件，一律不直接递归删除，改用 test-temp-cleanup.mjs（removeTestDirectory 收尾、deleteInTest 场景删除）。
// 认不出的写法：改名导入、选项放在变量里、Python 的 shutil.rmtree。
const TEMP_CLEANUP_MODULE = 'scripts/ci/test-temp-cleanup.mjs';
const BARE_RECURSIVE_DELETE = /\b(?:rm|rmSync|rmdir|rmdirSync)\s*\((?:(?!;\s*\n)[\s\S]){0,400}?\brecursive\b/g;
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)['"](\.{1,2}\/[^'"]+)['"]/gm;
const TEMPORARY_DIRECTORY = /\bTemporaryDirectory\(((?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*)\)/g;
const lineOf = (text, index) => text.slice(0, index).split('\n').length;
const bareDeletes = (text) => [...text.matchAll(BARE_RECURSIVE_DELETE)].map((match) => lineOf(text, match.index));
const unguardedTemporaryDirectories = (text) => [...text.matchAll(TEMPORARY_DIRECTORY)]
  .filter((match) => !/\bignore_cleanup_errors\s*=\s*True\b/.test(match[1])).map((match) => lineOf(text, match.index));

test('静态守卫：win32 套件的测试与夹具不裸做递归删除', () => {
  for (const source of ['fs.rm(d,{recursive:true})', 'rmSync(d,{ recursive: true })', 'await rm(path.join(a, b), {\n  recursive: true,\n  force: true,\n});']) {
    assert.equal(bareDeletes(source).length, 1, source);
  }
  for (const source of ['mkdir(d,{recursive:true})', 'removeTestDirectory(d)', 'rm(f);\nmkdirSync(d, { recursive: true })']) {
    assert.equal(bareDeletes(source).length, 0, source);
  }
  assert.equal(unguardedTemporaryDirectories('tempfile.TemporaryDirectory(dir=os.path.abspath(x()))').length, 1);
  assert.equal(unguardedTemporaryDirectories('tempfile.TemporaryDirectory(dir=os.path.abspath(x()), ignore_cleanup_errors=True)').length, 0);

  const commands = Object.fromEntries(Object.entries(SUITE_COMMANDS).filter(([id]) => suitePlatforms(id).includes('win32')));
  const tracked = trackedFiles(ROOT);
  const closure = new Set();
  // Command by command: a partial tree (the repo-guard fixtures) lacks some suites' test directories, so those list nothing.
  for (const [id, list] of Object.entries(commands)) {
    for (const command of list) {
      try {
        for (const file of suiteFiles(ROOT, { commands: { [id]: [command] }, tracked, listUnit: () => [] }).runs.keys()) closure.add(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
  for (const file of closure) { // a Set iterates what is added while it is walked
    if (!/\.[cm]?js$/.test(file) || !existsSync(path.join(ROOT, file))) continue;
    for (const [, specifier] of readFileSync(path.join(ROOT, file), 'utf8').matchAll(RELATIVE_IMPORT)) {
      const imported = path.posix.join(path.posix.dirname(file), specifier);
      if (existsSync(path.join(ROOT, imported))) closure.add(imported);
    }
  }
  const scripts = [...closure].filter((file) => /\.[cm]?js$/.test(file) && (testFileKind(file) || path.posix.basename(file).includes('fixture'))
    && file !== TEMP_CLEANUP_MODULE && file !== 'scripts/ci/test-output-capture.test.mjs');
  const python = [...closure].filter((file) => /^test_.*\.py$/.test(path.posix.basename(file)));
  const hasPythonTests = tracked.some((file) => /^test_.*\.py$/.test(path.posix.basename(file)));
  assert.ok(scripts.length > 0 && (python.length > 0 || !hasPythonTests), `the guard scans nothing: ${scripts.length} scripts, ${python.length} Python files`);

  const found = [];
  for (const [files, scan, use] of [[scripts, bareDeletes, `改用 ${TEMP_CLEANUP_MODULE}`], [python, unguardedTemporaryDirectories, '加 ignore_cleanup_errors=True']]) {
    for (const file of files) {
      if (!existsSync(path.join(ROOT, file))) continue;
      for (const line of scan(readFileSync(path.join(ROOT, file), 'utf8'))) found.push(`${file}:${line} ${use}`);
    }
  }
  assert.deepEqual(found, []);
});
