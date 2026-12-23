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
import { cloudPathIn } from './cloud-app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// 显式例外：migration-ledger.test.mjs 的 quiet() 只吞字符串、Buffer 原样放行（不会吞掉测试运行器的汇报），
// 且它要 stdout 与 stderr 分开返回，captureOutput 只给合并文本，故不改用工具，在此登记理由。
// Whimwren 改名 B5-T1 过渡：登记的应用文件按检出里实际的目录认（apps/whimwren-cloud 在则用它）。
const EXCEPTIONS = Object.fromEntries(Object.entries({
  'apps/clued-cloud/tests/migration-ledger.test.mjs': 'quiet() swallows strings only, passes Buffers through, and needs out and err separately',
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
