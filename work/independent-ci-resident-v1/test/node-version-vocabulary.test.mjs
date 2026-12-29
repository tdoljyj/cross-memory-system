// 节点出版本线的禁词检查（任务 b886f783 PR-0；方案 D:/w/tmp/PLAN-version-naming-20261212-v3.md §5）。
// 数据只有一份：config/naming-vocabulary.json（forbidden 禁词、unrelated 无关词、legacy 兼容条目、pending 逐文件现有命中数）。
// 本文件只做扫描和三条断言；扫描路径按方案 §5.2，不扫目录外。
//   - pending 是“每阶段还剩哪些旧词”的唯一来源：改掉旧词的 PR 必须同步减少对应条目，否则本测试红。
//   - “过渡条目为空”那条断言由 PR-G 写在文件末尾：legacy 只剩 permanent 条目。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
const SINGLE_FILES = ['scripts/ci/whimwren-fleet-accept.mjs', '.github/workflows/whimwren-cloud-production-release.yml',
  '.github/actions/ci-temporary-storage/coverage.json'];
// The app's directories in their old (canonical) form: the vocabulary's file keys stay in that form, and the scan reads whichever
// app directory this checkout has, apps/whimwren-cloud first (B5, the app's move; onDisk maps a key to the file read). Written out
// here rather than imported from src/cloud-app-dir.mjs: the selector's prepush test runs this file alone in a tree of its own.
const MERGE_QUEUE_DIR = 'apps/clued-cloud/app/merge-queue';
const CLOUD_TESTS_DIR = 'apps/clued-cloud/tests';
const MIGRATIONS_DIR = 'apps/clued-cloud/supabase/migrations';
const CLOUD_APP_OLD = 'apps/clued-cloud', CLOUD_APP_NEW = 'apps/whimwren-cloud';
const onDisk = (file) => {
  if (file !== CLOUD_APP_OLD && !file.startsWith(`${CLOUD_APP_OLD}/`)) return file;
  const moved = CLOUD_APP_NEW + file.slice(CLOUD_APP_OLD.length);
  return fs.existsSync(path.join(REPO_ROOT, moved)) ? moved : file;
};
const SKIPPED_DIRS = new Set(['node_modules', '.git']);
const WORD = '[A-Za-z0-9_]';

const posix = (file) => file.split(path.sep).join('/');

function walk(relDir, out = []) {
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, onDisk(relDir)), { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) walk(rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function loadVocabulary() {
  const vocabulary = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VOCABULARY_REL), 'utf8'));
  assert.equal(vocabulary.contract, 'whimwren.independent-ci.naming-vocabulary/1');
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
    // 启用与否都要写 files 和 pattern：未启用条目的写法是预先登记的，一旦出现命中就逼它改为启用（第 4 条断言）。
    assert.ok(Array.isArray(entry.files) && entry.files.length > 0 && entry.files.every((file) => typeof file === 'string' && file) && entry.pattern,
      `${entry.id}：条目（不论是否启用）都要写 files 和 pattern`);
    entry.regex = new RegExp(entry.pattern);
    if (!entry.active) assert.ok(entry.inactiveReason, `${entry.id}：未启用的条目要写 inactiveReason`);
    assert.ok(entry.outsideScan === undefined || (entry.outsideScan === true && !entry.active), `${entry.id}：outsideScan 只能是 true，且该条目不能启用`);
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
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, onDisk(CLOUD_TESTS_DIR)), { withFileTypes: true })) {
    if (!entry.name.startsWith('fleet-')) continue;
    if (entry.isDirectory()) files.push(...walk(`${CLOUD_TESTS_DIR}/${entry.name}`));
    else if (entry.isFile()) files.push(`${CLOUD_TESTS_DIR}/${entry.name}`);
  }
  for (const name of fs.readdirSync(path.join(REPO_ROOT, onDisk(MIGRATIONS_DIR)))) {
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
    const bytes = fs.readFileSync(path.join(REPO_ROOT, onDisk(file)));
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
  return { files, hitsByFile, remaining, claimed };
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

// pending 只减不增：和基准提交里的词表比。取基准的方式照 scripts/ci/test-clock-scan.mjs --check --base：
//   - 基准只来自调用方给的 CI_BASE_SHA（选择器给每个套件、每次 --run-files 注入；这里不猜、不退到别的提交）；
//   - 没给（空、全零）是问题，不是静默跳过；基准提交读不到（没取到）也是问题，提示去取；
//   - 只有基准提交里还没有这份词表（引入词表的这次改动本身）才不比；基准里的词表读不出来也是问题。
function basePending() {
  const base = process.env.CI_BASE_SHA;
  if (!base || /^0+$/.test(base)) {
    return { problem: '没有基准提交（CI_BASE_SHA 未设或全零）：pending 无法和基准比较，不能静默跳过；本机：CI_BASE_SHA=$(git merge-base HEAD origin/main)' };
  }
  const git = (...args) => spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' });
  if (git('cat-file', '-e', `${base}^{commit}`).status !== 0) return { problem: `基准提交 ${base} 读不到：pending 没有和它比较（先取到它：git fetch origin ${base}）` };
  const listed = git('ls-tree', '--name-only', base, '--', VOCABULARY_REL);
  if (listed.status !== 0) return { problem: `基准提交 ${base} 的文件列表读不出（${listed.stderr.trim() || `git 退出 ${listed.status}`}）：不能和它比较` };
  if (listed.stdout.trim() === '') return { introducing: true, base };
  const shown = git('show', `${base}:${VOCABULARY_REL}`);
  try {
    if (shown.status !== 0) throw new Error(shown.stderr.trim() || `git show 退出 ${shown.status}`);
    const parsed = JSON.parse(shown.stdout);
    assert.ok(parsed.pending && typeof parsed.pending === 'object' && !Array.isArray(parsed.pending), 'pending 不是对象');
    return { base, pending: parsed.pending };
  } catch (error) {
    return { problem: `基准提交 ${base} 里的 ${VOCABULARY_REL} 读不出 pending（${error.message}）：不能和它比较` };
  }
}

// Whimwren 改名 B4（第三轮）：scripts/ci/whimwren-fleet-accept.mjs 改名 whimwren-fleet-accept.mjs（旧路径只剩转发），基准里这条还在旧名下。
const B4_RENAMED = Object.freeze({ 'scripts/ci/whimwren-fleet-accept.mjs': 'scripts/ci/whimwren-fleet-accept.mjs' });
const beforeB7Rename = (file) => B4_RENAMED[file] ?? file.replace(/^(work\/independent-ci-resident-v1\/linux\/(?:bin|systemd|host-tuning)\/)whimwren-/, '$1whimwren-');

test('naming: pending 计数与现状相等', () => {
  const problems = [];
  const baseline = basePending();
  if (baseline.problem) problems.push(baseline.problem);
  else if (baseline.pending) {
    for (const [key, count] of Object.entries(pending)) {
      // B7 改名：linux/ 下改名前的旧名源文件改名为 whimwren-*，基准里这条还在旧名下；只认这一种改名（外加上面 B4_RENAMED 的一条），计数照样只减不增。
      const file = key in baseline.pending ? key : (Object.keys(baseline.pending).find((was) => was.replace(/whimwren/g, 'whimwren').replace(/Whimwren/g, 'Whimwren') === key) ?? beforeB7Rename(key));
      if (!(file in baseline.pending)) problems.push(`${file}：基准提交 ${baseline.base} 的 pending 没有这个文件，pending 只减不增，不得新增文件键（登记 ${count}）；改写，不要登记`);
      else if (count > baseline.pending[file]) problems.push(`${file}：pending 登记 ${count}，基准提交 ${baseline.base} 是 ${baseline.pending[file]}；pending 只减不增，改写掉多出的 ${count - baseline.pending[file]} 处，不要调大`);
    }
  }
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

test('naming: 未启用的 legacy 条目在自己的 files 里不得有命中', () => {
  const problems = [];
  for (const entry of vocabulary.legacy.filter((item) => !item.active)) {
    for (const file of entry.files) {
      const inScan = scan.files.includes(file);
      if (entry.outsideScan) {
        if (inScan) problems.push(`${entry.id}：outsideScan 条目的文件 ${file} 在扫描路径里；它不该被扫，或该条目要改成正常条目`);
        continue;
      }
      if (fs.existsSync(path.join(REPO_ROOT, onDisk(file))) && !inScan) problems.push(`${entry.id}：files 里的 ${file} 不在扫描路径内，这条永远不会有命中；改成扫描路径内的文件`);
      for (const hit of scan.hitsByFile.get(file) ?? []) {
        if (entry.regex.test(hit.text)) problems.push(`${file}:${hit.line}:${hit.word}  属于未启用条目 ${entry.id}（${entry.what}）；改为 active:true`);
      }
    }
  }
  assert.equal(problems.length, 0, [`有 ${problems.length} 处未启用的 legacy 条目已出现命中或写错：`, ...problems].join('\n'));
});

function claimedCount(entry) {
  return scan.claimed.get(entry.id) ?? 0;
}

// 任务 b886f783 PR-G（方案 §6 S6）：过渡兼容已全部删除，legacy 里只许剩“永久”条目（写在旧 tag、旧证据、旧迁移里的东西不会消失）。
// 往 legacy 里再放一条删除条件不是“永久”的条目，这条就红：过渡写法没有“暂时留着”这个状态。
test('naming: 过渡条目为空', () => {
  const transitional = vocabulary.legacy.filter((entry) => entry.permanent !== true).map((entry) => `${entry.id}：${entry.what}（删除条件：${entry.deleteWhen}）`);
  assert.equal(transitional.length, 0, [`legacy 里还有 ${transitional.length} 条非永久的过渡条目：`, ...transitional].join('\n'));
});
