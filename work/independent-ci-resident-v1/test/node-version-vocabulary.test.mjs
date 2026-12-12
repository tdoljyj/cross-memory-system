// 节点出版本线的禁词检查（任务 b886f783 PR-0；方案 D:/w/tmp/PLAN-version-naming-20261212-v3.md §5）。
// 数据只有一份：config/naming-vocabulary.json（forbidden 禁词、unrelated 无关词、legacy 兼容条目、pending 逐文件现有命中数）。
// 本文件只做扫描和三条断言；扫描路径按方案 §5.2，不扫目录外。
//   - pending 是“每阶段还剩哪些旧词”的唯一来源：改掉旧词的 PR 必须同步减少对应条目，否则本测试红。
//   - “过渡条目在 PR-G 后为空”那条断言由 PR-G 自己写，不在这里。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const RESIDENT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = path.resolve(RESIDENT, '..', '..');
const RESIDENT_REL = 'work/independent-ci-resident-v1';
const VOCABULARY_REL = `${RESIDENT_REL}/config/naming-vocabulary.json`;
// 词表和本文件自己要写出禁词，不扫自己。
const SELF_EXEMPT = new Set([VOCABULARY_REL, `${RESIDENT_REL}/test/node-version-vocabulary.test.mjs`]);
// 方案 §5.2：R 之外的单个文件。
const SINGLE_FILES = ['scripts/ci/clued-fleet-accept.mjs', '.github/workflows/clued-cloud-production-release.yml',
  '.github/actions/ci-temporary-storage/coverage.json'];
const MERGE_QUEUE_DIR = 'apps/clued-cloud/app/merge-queue';
const CLOUD_TESTS_DIR = 'apps/clued-cloud/tests';
const MIGRATIONS_DIR = 'apps/clued-cloud/supabase/migrations';
const SKIPPED_DIRS = new Set(['node_modules', '.git']);
const WORD = '[A-Za-z0-9_]';

const posix = (file) => file.split(path.sep).join('/');

function walk(relDir, out = []) {
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, relDir), { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function loadVocabulary() {
  const vocabulary = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VOCABULARY_REL), 'utf8'));
  assert.equal(vocabulary.contract, 'clued.independent-ci.naming-vocabulary/1');
  assert.match(vocabulary.scan?.migrationsFrom ?? '', /^\d{14}$/, 'scan.migrationsFrom 必须是 14 位迁移号');
  assert.ok(Array.isArray(vocabulary.forbidden) && vocabulary.forbidden.length > 0, 'forbidden 不能为空');
  for (const rule of vocabulary.forbidden) {
    assert.ok(rule.id && rule.pattern, `forbidden 条目要有 id 和 pattern：${JSON.stringify(rule)}`);
    rule.regex = new RegExp(rule.pattern, `g${rule.flags ?? ''}`);
  }
  assert.ok(Array.isArray(vocabulary.unrelated), 'unrelated 必须是数组');
  for (const entry of vocabulary.unrelated) {
    assert.ok(Array.isArray(entry.tokens) && entry.tokens.length > 0 && entry.meaning, `unrelated 条目要有 tokens 和 meaning：${JSON.stringify(entry)}`);
  }
  assert.ok(Array.isArray(vocabulary.legacy), 'legacy 必须是数组');
  const ids = new Set();
  for (const entry of vocabulary.legacy) {
    assert.ok(entry.id && entry.what && entry.deleteWhen, `legacy 条目要有 id、what、deleteWhen：${JSON.stringify(entry)}`);
    assert.ok(!ids.has(entry.id), `legacy 条目 id 重复：${entry.id}`);
    ids.add(entry.id);
    assert.equal(typeof entry.permanent, 'boolean', `${entry.id}：permanent 必须是布尔`);
    assert.equal(typeof entry.active, 'boolean', `${entry.id}：active 必须是布尔`);
    if (entry.active) {
      assert.ok(Array.isArray(entry.files) && entry.files.length > 0 && entry.pattern, `${entry.id}：active 条目要写 files 和 pattern`);
      entry.regex = new RegExp(entry.pattern);
    } else {
      assert.ok(entry.inactiveReason, `${entry.id}：未启用的条目要写 inactiveReason`);
    }
  }
  assert.ok(vocabulary.pending && typeof vocabulary.pending === 'object' && !Array.isArray(vocabulary.pending), 'pending 必须是对象');
  for (const [file, count] of Object.entries(vocabulary.pending)) {
    assert.ok(Number.isInteger(count) && count > 0, `pending 计数必须是正整数：${file}`);
  }
  return vocabulary;
}

// 方案 §5.2 的扫描路径，返回相对仓库根的 / 路径。
function scanPaths(vocabulary) {
  const files = [];
  const resident = path.join(REPO_ROOT, RESIDENT_REL);
  assert.ok(fs.existsSync(path.join(resident, 'src')), `找不到常驻层目录：${resident}`);
  files.push(...walk(RESIDENT_REL));
  for (const file of SINGLE_FILES) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), `扫描路径里的文件不存在：${file}`);
    files.push(file);
  }
  files.push(...walk(MERGE_QUEUE_DIR));
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, CLOUD_TESTS_DIR), { withFileTypes: true })) {
    if (!entry.name.startsWith('fleet-')) continue;
    if (entry.isDirectory()) files.push(...walk(`${CLOUD_TESTS_DIR}/${entry.name}`));
    else if (entry.isFile()) files.push(`${CLOUD_TESTS_DIR}/${entry.name}`);
  }
  for (const name of fs.readdirSync(path.join(REPO_ROOT, MIGRATIONS_DIR))) {
    const stamp = /^(\d{14})_/.exec(name)?.[1];
    if (stamp && stamp >= vocabulary.scan.migrationsFrom && /fleet|merge_train/.test(name)) files.push(`${MIGRATIONS_DIR}/${name}`);
  }
  return [...new Set(files)].filter((file) => !SELF_EXEMPT.has(file)).sort();
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 一行里的禁词命中：先把 unrelated 的整词盖成空格，再逐条禁词匹配；互相重叠的只记最靠前最长的一处。
function lineHits(text, vocabulary, maskers) {
  let masked = text;
  for (const masker of maskers) masked = masked.replace(masker, (found) => ' '.repeat(found.length));
  const found = [];
  for (const rule of vocabulary.forbidden) {
    for (const match of masked.matchAll(rule.regex)) {
      if (match[0].length > 0) found.push({ start: match.index, end: match.index + match[0].length, word: match[0] });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = [];
  let edge = 0;
  for (const hit of found) {
    if (hit.start < edge) continue;
    kept.push(hit);
    edge = hit.end;
  }
  return kept;
}

function scanRepository(vocabulary) {
  const maskers = vocabulary.unrelated.flatMap((entry) => entry.tokens)
    .sort((a, b) => b.length - a.length)
    .map((token) => new RegExp(`(?<!${WORD})${escapeRegex(token)}(?!${WORD})`, 'g'));
  const files = scanPaths(vocabulary);
  const hitsByFile = new Map();
  for (const file of files) {
    const bytes = fs.readFileSync(path.join(REPO_ROOT, file));
    if (bytes.subarray(0, 8192).includes(0)) continue; // 二进制文件不扫
    const lines = bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
    const hits = [];
    lines.forEach((text, index) => {
      for (const hit of lineHits(text, vocabulary, maskers)) hits.push({ line: index + 1, word: hit.word, text });
    });
    if (hits.length > 0) hitsByFile.set(file, hits);
  }
  // 已启用的 legacy 条目先认领自己的命中；认领走的不再算进 pending。
  const claimed = new Map(vocabulary.legacy.filter((entry) => entry.active).map((entry) => [entry.id, 0]));
  const remaining = new Map();
  for (const [file, hits] of hitsByFile) {
    const left = [];
    for (const hit of hits) {
      const owner = vocabulary.legacy.find((entry) => entry.active && entry.files.includes(file) && entry.regex.test(hit.text));
      if (owner) claimed.set(owner.id, claimed.get(owner.id) + 1);
      else left.push(hit);
    }
    if (left.length > 0) remaining.set(file, left);
  }
  return { files, remaining, claimed };
}

const vocabulary = loadVocabulary();
const scan = scanRepository(vocabulary);
const pending = vocabulary.pending;

test('naming: 扫描路径内禁词只出现在登记处', () => {
  const lines = [];
  let overFiles = 0;
  for (const [file, hits] of scan.remaining) {
    const registered = pending[file] ?? 0;
    if (hits.length <= registered) continue;
    overFiles += 1;
    for (const hit of hits) lines.push(`${file}:${hit.line}:${hit.word}`);
  }
  assert.equal(lines.length, 0, [`扫描路径内有 ${lines.length} 处禁词不在登记处（涉及 ${overFiles} 个文件；每个文件列出它的全部命中）：`, ...lines,
    '处理：按 §2 术语表改写；确属本线之外的词进 unrelated，确需保留的旧写法进 legacy（写删除条件），不要加进 pending。'].join('\n'));
});

test('naming: legacy 条目必须仍有命中', () => {
  const dead = vocabulary.legacy.filter((entry) => entry.active && claimedCount(entry) === 0)
    .map((entry) => `${entry.id}：已没有命中，删除该条（${entry.what}；删除条件：${entry.deleteWhen}）`);
  assert.equal(dead.length, 0, [`有 ${dead.length} 个 legacy 条目已经没有命中：`, ...dead].join('\n'));
});

test('naming: pending 计数与现状相等', () => {
  const problems = [];
  const actual = new Map([...scan.remaining].map(([file, hits]) => [file, hits.length]));
  for (const file of [...new Set([...Object.keys(pending), ...actual.keys()])].sort()) {
    const want = pending[file] ?? 0;
    const have = actual.get(file) ?? 0;
    if (want === have) continue;
    if (have === 0) problems.push(`${file}：pending 登记 ${want}，实际已无命中（或文件已不在扫描路径）；删除该条`);
    else if (want === 0) problems.push(`${file}：pending 没有登记，实际 ${have} 处；改写，不要新增 pending`);
    else if (have < want) problems.push(`${file}：pending 登记 ${want}，实际 ${have}；把 pending 改成 ${have}`);
    else problems.push(`${file}：pending 登记 ${want}，实际 ${have}；多出 ${have - want} 处，改写掉，不要把 pending 调大`);
  }
  assert.equal(problems.length, 0, [`pending 与现状有 ${problems.length} 个文件不相等：`, ...problems].join('\n'));
});

function claimedCount(entry) {
  return scan.claimed.get(entry.id) ?? 0;
}
