#!/usr/bin/env node
// Whimwren 改名覆盖检查（Task 489152fa，B1）。
//
// 仓库里每一处旧名（Clued、BeamingFace、KooYomi、Kooyumi，各种大小写，文件内容和文件路径都算）都必须落到
// config/whimwren-rename-map.json 的某一行：要么“保留”（历史、证据、第三方原文），要么“改”并写明在哪一批改、
// 怎么切换。漏一处就失败。行按顺序匹配，第一行命中为准。另外几条：
//   - 标了 done 的行一处都不许再命中（那一批改完后，旧名不许回来）；标 coexisting 的行表示新名已上、旧名按计划
//     并存到 B8 删旧入口，不算回归；
//   - config/whimwren-brand.json 列为不可改的路径，命中的必须是保留行；
//   - 写了 comment_only 的保留行只放行整行注释里的旧名，同一文件的代码行照样往后匹配；
//   - 每行的字段写全、取值合法。
// 用法：node scripts/whimwren-rename-coverage.mjs [--root <dir>] [--summary] [--pins] [--collisions] [--json]
// 默认只在失败时列出问题，并打印每批的计数。

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BRAND_PATH = 'config/whimwren-brand.json';
export const MAP_PATH = 'config/whimwren-rename-map.json';
export const FIX_HINT = `覆盖检查失败：给每处旧名在 ${'config/whimwren-rename-map.json'} 找到或加一行（保留，或写明哪一批改、怎么切换），说明见 docs/maintenance/whimwren-rename.md。`;
export const BATCHES = ['B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8'];
export const SWITCHES = ['可改', '不可改', '需重装', '需 Owner', '需单独发布'];
const TOKEN_CHAR = /[A-Za-z0-9_\-./@:]/;
const ROW_KEYS = new Set(['id', 'action', 'batch', 'status', 'files', 'files_exclude', 'comment_only', 'token', 'switch', 'cutover', 'reason', 'to']);
const STATUSES = ['pending', 'coexisting', 'done'];

// 文件内容按文本读：UTF-8 能解就按 UTF-8（含 NUL 也照扫），带 FF FE 的按 UTF-16LE，其余按 latin1。
export function decode(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.subarray(2).toString('utf16le');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return buffer.toString('latin1');
  }
}

// "**" 任意层，"*" 同一层内任意，"?" 一个字符，"{a,b}" 任选其一。
export function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else out += '.*';
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end < 0) throw new Error(`glob ${glob}: unclosed {`);
      out += `(?:${glob.slice(i + 1, end).split(',').map((part) => part.replace(/[.+^$()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')).join('|')})`;
      i = end;
    } else out += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

// 旧词按原样的大小写形态换成新名。
export function renameToken(token, brand) {
  const pattern = new RegExp(brand.old_name_pattern, 'gi');
  return token.replace(pattern, (old) => {
    if (old === old.toLowerCase()) return brand.new_name.identifier;
    if (old === old.toUpperCase()) return brand.new_name.constant;
    return brand.new_name.display;
  });
}

// 一段文字里的旧名：命中旧词后向两边扩到完整的标识符（字母数字和 _-./@:），去掉尾部的标点。
export function tokensIn(text, brand) {
  const pattern = new RegExp(brand.old_name_pattern, 'gi');
  const found = [];
  let match;
  let line = 1;
  let counted = 0;
  while ((match = pattern.exec(text))) {
    let start = match.index;
    let end = match.index + match[0].length;
    while (start > 0 && TOKEN_CHAR.test(text[start - 1])) start -= 1;
    while (end < text.length && TOKEN_CHAR.test(text[end])) end += 1;
    const token = text.slice(start, end).replace(/[.:/-]+$/, '');
    for (let i = text.indexOf('\n', counted); i >= 0 && i < start; i = text.indexOf('\n', i + 1)) {
      line += 1;
      counted = i + 1;
    }
    found.push({ token, index: start, line });
    pattern.lastIndex = end;
  }
  return found;
}

// 整行注释：行首（去掉缩进）是 //、#、-- 或块注释的续行 *。行尾注释按代码算。
function inCommentLine(text, index) {
  return /^\s*(?:\/\/|#|--(?:\s|$)|\*(?:\s|$))/.test(text.slice(text.lastIndexOf('\n', index) + 1, index));
}

function fail(errors, where, message) {
  errors.push(`${where}: ${message}`);
}

// 读两份配置并检查字段；返回 { brand, rows, errors }，rows 已编好正则。
export function compile(brand, map) {
  const errors = [];
  if (!brand || brand.schema !== 'whimwren.brand/1') fail(errors, BRAND_PATH, 'schema 应为 whimwren.brand/1');
  for (const key of ['display', 'identifier', 'constant', 'domain']) {
    if (typeof brand?.new_name?.[key] !== 'string' || !brand.new_name[key]) fail(errors, BRAND_PATH, `new_name.${key} 缺失`);
  }
  if (typeof brand?.old_name_pattern !== 'string') fail(errors, BRAND_PATH, 'old_name_pattern 缺失');
  if (!Array.isArray(brand?.third_party_marks)) fail(errors, BRAND_PATH, 'third_party_marks 应为数组');
  if (!Array.isArray(brand?.immutable)) fail(errors, BRAND_PATH, 'immutable 应为数组');
  for (const [at, entry] of (brand?.immutable ?? []).entries()) {
    if (!Array.isArray(entry?.paths) || entry.paths.length === 0) fail(errors, BRAND_PATH, `immutable[${at}].paths 应为非空数组`);
  }
  const immutable = (brand?.immutable ?? []).flatMap((entry) => (Array.isArray(entry?.paths) ? entry.paths : []).map(globToRegExp));
  if (!map || map.schema !== 'whimwren.rename-map/1') fail(errors, MAP_PATH, 'schema 应为 whimwren.rename-map/1');
  if (!Array.isArray(map?.rows) || map.rows.length === 0) fail(errors, MAP_PATH, 'rows 应为非空数组');
  const ids = new Set();
  const rows = [];
  for (const [at, row] of (map?.rows ?? []).entries()) {
    const where = `${MAP_PATH} rows[${at}]${row?.id ? ` (${row.id})` : ''}`;
    for (const key of Object.keys(row ?? {})) if (!ROW_KEYS.has(key)) fail(errors, where, `未知字段 ${key}`);
    if (typeof row?.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(row.id)) fail(errors, where, 'id 应为小写字母、数字和连字符');
    else if (ids.has(row.id)) fail(errors, where, 'id 重复');
    ids.add(row?.id);
    if (!Array.isArray(row?.files) || row.files.length === 0) fail(errors, where, 'files 应为非空的路径模式数组');
    if (row?.files_exclude !== undefined && !Array.isArray(row.files_exclude)) fail(errors, where, 'files_exclude 应为数组');
    if (typeof row?.token !== 'string') fail(errors, where, 'token 应为正则表达式字符串');
    if (typeof row?.reason !== 'string' || !row.reason) fail(errors, where, 'reason 缺失');
    if (row?.action === 'keep') {
      if (row.batch !== null) fail(errors, where, '保留行的 batch 应为 null');
      if (row.status !== undefined) fail(errors, where, '保留行没有 status');
    } else if (row?.action === 'rename') {
      if (!BATCHES.includes(row.batch)) fail(errors, where, `batch 应为 ${BATCHES.join('/')}`);
      if (!SWITCHES.includes(row.switch)) fail(errors, where, `switch 应为 ${SWITCHES.join(' / ')}`);
      if (typeof row.cutover !== 'string' || !row.cutover) fail(errors, where, 'cutover（能否不断开切换）缺失');
      if (!STATUSES.includes(row.status)) fail(errors, where, `status 应为 ${STATUSES.join('、')}`);
      if (row.to !== undefined && typeof row.to !== 'string') fail(errors, where, 'to 应为字符串');
    } else fail(errors, where, 'action 应为 keep 或 rename');
    if (row?.comment_only !== undefined && (row.comment_only !== true || row.action !== 'keep')) fail(errors, where, 'comment_only 只能在保留行写 true');
    let token = null;
    let files = [];
    let exclude = [];
    try {
      token = new RegExp(`^(?:${row?.token ?? ''})$`);
      files = (row?.files ?? []).map(globToRegExp);
      exclude = (row?.files_exclude ?? []).map(globToRegExp);
    } catch (error) {
      fail(errors, where, `模式无效：${error.message}`);
    }
    rows.push({ ...row, re: { token, files, exclude } });
  }
  return { brand, rows, immutable, errors };
}

const fileMatches = (row, file) => row.re.files.some((re) => re.test(file)) && !row.re.exclude.some((re) => re.test(file));

// 给每一处旧名找行。occurrences: [{ file, token, line, kind }]。
export function classify(occurrences, compiled) {
  const { rows, immutable, brand } = compiled;
  const counts = new Map(rows.map((row) => [row.id, 0]));
  const unmatched = [];
  const regressions = [];
  const immutableHits = [];
  const markHits = [];
  const cache = new Map();
  const assigned = [];
  for (const occ of occurrences) {
    const key = `${occ.file}\0${occ.token}\0${occ.comment === true}`;
    let row = cache.get(key);
    if (row === undefined) {
      row = rows.find((candidate) => candidate.re.token && (!candidate.comment_only || occ.comment === true)
        && fileMatches(candidate, occ.file) && candidate.re.token.test(occ.token)) ?? null;
      cache.set(key, row);
    }
    if (!row) {
      unmatched.push(occ);
      continue;
    }
    counts.set(row.id, counts.get(row.id) + 1);
    assigned.push({ ...occ, row });
    if (row.action === 'rename') {
      if (row.status === 'done') regressions.push({ ...occ, row: row.id });
      if (immutable.some((re) => re.test(occ.file))) immutableHits.push({ ...occ, row: row.id });
      const renamed = renameToken(occ.token, brand);
      for (const mark of brand.third_party_marks ?? []) {
        if (occ.token.includes(mark) && !renamed.includes(mark)) markHits.push({ ...occ, row: row.id, mark });
      }
    }
  }
  return { counts, unmatched, regressions, immutableHits, markHits, assigned };
}

export function trackedFiles(root) {
  return execFileSync('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 1 << 28 }).toString('utf8').split('\0').filter(Boolean);
}

// 仓库里所有旧名：文本文件的内容（跳过含 NUL 的二进制文件），再加每个文件的路径本身。
export function scanRepository(root, brand, files = trackedFiles(root)) {
  const occurrences = [];
  const bytes = new Map();
  for (const file of files) {
    for (const found of tokensIn(file, brand)) occurrences.push({ file, token: found.token, line: 0, kind: 'path' });
    let buffer;
    try {
      buffer = readFileSync(path.join(root, file));
    } catch {
      continue; // 工作区里删掉了、还没提交的文件
    }
    bytes.set(file, buffer);
    const text = decode(buffer);
    for (const found of tokensIn(text, brand)) {
      occurrences.push({ file, token: found.token, line: found.line, kind: 'content', comment: inCommentLine(text, found.index) });
    }
  }
  return { occurrences, bytes };
}

// 当前字节被别的文件按 SHA-256 钉住的文件（登记表 live_pin_registries 除外），以及钉住它的文件。
export function pinnedFiles(bytes, files, brand) {
  const live = new Set(brand.live_pin_registries ?? []);
  const wanted = new Map();
  for (const file of files) {
    const buffer = bytes.get(file);
    if (buffer) wanted.set(createHash('sha256').update(buffer).digest('hex'), file);
  }
  const pins = new Map();
  for (const [file, buffer] of bytes) {
    if (live.has(file) || buffer.includes(0)) continue;
    for (const match of buffer.toString('latin1').matchAll(/[0-9a-f]{64}/g)) {
      const target = wanted.get(match[0]);
      if (target && target !== file) {
        if (!pins.has(target)) pins.set(target, new Set());
        pins.get(target).add(file);
      }
    }
  }
  return pins;
}

// 不同旧名换成同一个新名（例如 clued-connect 和 kooyumi-connect 都会变成 whimwren-connect）。
export function collisions(assigned, brand) {
  const byNew = new Map();
  for (const occ of assigned) {
    if (occ.row.action !== 'rename' || occ.row.to) continue;
    const renamed = renameToken(occ.token, brand);
    if (!byNew.has(renamed)) byNew.set(renamed, new Set());
    byNew.get(renamed).add(occ.token);
  }
  return [...byNew].filter(([, olds]) => olds.size > 1).map(([renamed, olds]) => ({ renamed, olds: [...olds].sort() }));
}

export function check(root, options = {}) {
  const brand = JSON.parse(readFileSync(path.join(root, BRAND_PATH), 'utf8'));
  const map = JSON.parse(readFileSync(path.join(root, MAP_PATH), 'utf8'));
  const compiled = compile(brand, map);
  if (compiled.errors.length) return { ok: false, errors: compiled.errors, compiled };
  const files = options.files ?? trackedFiles(root);
  const { occurrences, bytes } = scanRepository(root, brand, files);
  const result = classify(occurrences, compiled);
  const errors = [];
  for (const occ of result.unmatched) errors.push(`没有对应的映射行：${occ.file}${occ.line ? `:${occ.line}` : '（路径）'} ${occ.token}`);
  for (const occ of result.regressions) errors.push(`已改完（done）的行 ${occ.row} 又出现旧名：${occ.file}${occ.line ? `:${occ.line}` : '（路径）'} ${occ.token}`);
  for (const occ of result.immutableHits) errors.push(`不可改的路径被改名行 ${occ.row} 命中：${occ.file} ${occ.token}`);
  for (const occ of result.markHits) errors.push(`改名会碰到第三方名称 ${occ.mark}（行 ${occ.row}）：${occ.file} ${occ.token}`);
  const out = { ok: errors.length === 0, errors, compiled, occurrences, ...result };
  if (options.pins) out.pins = pinnedFiles(bytes, files, brand);
  if (options.collisions) out.collisions = collisions(result.assigned, brand);
  return out;
}

export function summary(result) {
  const lines = [];
  const byBatch = new Map();
  for (const row of result.compiled.rows) {
    const label = row.action === 'keep' ? '保留' : `${row.batch}${row.status === 'done' ? '（已改完）' : row.status === 'coexisting' ? '（新旧并存）' : ''}`;
    byBatch.set(label, (byBatch.get(label) ?? 0) + (result.counts.get(row.id) ?? 0));
  }
  lines.push(`旧名共 ${result.occurrences.length} 处，映射表 ${result.compiled.rows.length} 行。`);
  for (const [label, count] of byBatch) lines.push(`  ${label}: ${count}`);
  return lines.join('\n');
}

function main(argv) {
  const args = new Set(argv);
  const rootAt = argv.indexOf('--root');
  if (rootAt >= 0 && !argv[rootAt + 1]) {
    process.stderr.write('--root 后面要跟目录\n');
    return 2;
  }
  const root = rootAt >= 0 ? path.resolve(argv[rootAt + 1]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = check(root, { pins: args.has('--pins'), collisions: args.has('--collisions') });
  if (args.has('--json')) {
    const rows = result.compiled.rows.map((row) => ({ id: row.id, action: row.action, batch: row.batch, status: row.status, count: result.counts?.get(row.id) ?? 0 }));
    const pins = result.pins ? Object.fromEntries([...result.pins].map(([file, by]) => [file, [...by].sort()])) : undefined;
    process.stdout.write(`${JSON.stringify({ ok: result.ok, errors: result.errors, rows, pins, collisions: result.collisions }, null, 2)}\n`);
  } else {
    if (result.occurrences) process.stdout.write(`${summary(result)}\n`);
    if (args.has('--summary') && result.counts) {
      for (const row of result.compiled.rows) process.stdout.write(`  ${row.id}: ${result.counts.get(row.id)}\n`);
    }
    if (result.pins) {
      const byRow = new Map();
      for (const occ of result.assigned) {
        if (occ.row.action !== 'rename' || !result.pins.has(occ.file)) continue;
        if (!byRow.has(occ.row.id)) byRow.set(occ.row.id, new Set());
        byRow.get(occ.row.id).add(occ.file);
      }
      for (const [id, files] of byRow) process.stdout.write(`被哈希钉住、要改的文件（${id}）：${files.size} 个，例如 ${[...files].slice(0, 3).join(', ')}\n`);
    }
    if (result.collisions) for (const c of result.collisions) process.stdout.write(`撞名：${c.olds.join('、')} → ${c.renamed}\n`);
    for (const error of result.errors.slice(0, 200)) process.stderr.write(`${error}\n`);
    if (result.errors.length > 200) process.stderr.write(`……另有 ${result.errors.length - 200} 处\n`);
    if (!result.ok) process.stderr.write(`${FIX_HINT}（共 ${result.errors.length} 处）\n`);
  }
  return result.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
