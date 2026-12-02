#!/usr/bin/env node
// PR 阶段的 trivy 只判本 PR 新引入的漏洞（PLAN-pr-to-merge-latency-20261202 §2 E1，修订 13）。
//
// clued-boarding 的 trivy 作业对 PR 的 base 和 head 各扫一次（trivy fs --format json），这里按
// （Target、VulnerabilityID、PkgName）比对：head 比 base 多出的 HIGH/CRITICAL 判红（退出码 1），并在 stdout 逐条
// 列出新增项。base 上原有的漏洞（漏洞库更新冒出来的也算）不判红，由每日的 clued-vuln-scan.yml 登记。
//
//   node scripts/ci/trivy-new-findings.mjs --base <base.json> --head <head.json> [--base-failed]
//
// 退回全树：--base-failed、base 文件缺失或不可解析时，按 head 全量判（有 HIGH/CRITICAL 即退出码 1），stdout 写明
// "base 扫描失败，按全树判定"。head 扫描结果缺失或不可解析时无法判定：退出码 2，绝不装作干净。
// 退出码：0 无新增；1 有新增（或全树有）；2 用法错误或 head 不可读。
//
// 导出纯函数 newFindings(base, head) 供测试用：base、head 是 trivy --format json 解析后的对象，返回 head 比 base
// 多出的 HIGH/CRITICAL 发现（按 Target、VulnerabilityID、PkgName 去重、排序）。base 里已有的同一键（不论严重度）
// 不算新增：main 原有的漏洞不判红。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SEVERITIES = new Set(['HIGH', 'CRITICAL']);

// 一份扫描报告里的全部发现（不做严重度过滤）。
export function findings(report) {
  const rows = [];
  for (const result of Array.isArray(report?.Results) ? report.Results : []) {
    for (const vulnerability of Array.isArray(result?.Vulnerabilities) ? result.Vulnerabilities : []) {
      rows.push({
        target: String(result?.Target ?? ''),
        vulnerabilityId: String(vulnerability?.VulnerabilityID ?? ''),
        pkgName: String(vulnerability?.PkgName ?? ''),
        severity: String(vulnerability?.Severity ?? ''),
        title: String(vulnerability?.Title ?? ''),
      });
    }
  }
  return rows;
}

const key = (row) => [row.target, row.vulnerabilityId, row.pkgName].join('\u0000');
const order = (a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
const dedupe = (rows) => [...new Map(rows.map((row) => [key(row), row])).values()].sort(order);

// head 比 base 多出的 HIGH/CRITICAL 发现。
export function newFindings(base, head) {
  const known = new Set(findings(base).map(key));
  return dedupe(findings(head).filter((row) => SEVERITIES.has(row.severity.toUpperCase()) && !known.has(key(row))));
}

// 全树判定（base 扫描失败时的退回）：head 的全部 HIGH/CRITICAL。
export function fullTreeFindings(head) {
  return dedupe(findings(head).filter((row) => SEVERITIES.has(row.severity.toUpperCase())));
}

const line = (row) => `${row.target} ${row.pkgName} ${row.vulnerabilityId} (${row.severity}): ${row.title}`;

function readReport(file, { optional }) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (optional) return null;
    console.error(`head 扫描结果读不到：${file}（${error.code ?? error.message}）`);
    process.exit(2);
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') throw new Error('not a report object');
    return parsed;
  } catch (error) {
    if (optional) return null;
    console.error(`head 扫描结果不可解析：${file}（${error.message}）`);
    process.exit(2);
  }
}

function main(argv) {
  let base = null, head = null, baseFailed = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base-failed') { baseFailed = true; continue; }
    if (arg === '--base' || arg === '--head') {
      const value = argv[i + 1];
      if (!value) {
        console.error(`用法：node scripts/ci/trivy-new-findings.mjs --base <base.json> --head <head.json> [--base-failed]（${arg} 缺文件）`);
        process.exit(2);
      }
      if (arg === '--base') base = value; else head = value;
      i += 1;
      continue;
    }
    console.error(`用法：node scripts/ci/trivy-new-findings.mjs --base <base.json> --head <head.json> [--base-failed]（未知参数 ${arg}）`);
    process.exit(2);
  }
  if (!head) {
    console.error('用法：node scripts/ci/trivy-new-findings.mjs --base <base.json> --head <head.json> [--base-failed]（缺 --head）');
    process.exit(2);
  }
  const headReport = readReport(head, { optional: false });
  const baseReport = baseFailed ? null : readReport(base ?? '', { optional: true });
  if (baseFailed || !base || baseReport === null) {
    // 退回全树判定：base 扫描失败，按 head 全量判。
    console.log('base 扫描失败，按全树判定');
    const rows = fullTreeFindings(headReport);
    for (const row of rows) console.log(`全树漏洞：${line(row)}`);
    console.log(rows.length > 0 ? `全树 ${rows.length} 个 HIGH/CRITICAL 漏洞` : '全树无 HIGH/CRITICAL 漏洞');
    process.exit(rows.length > 0 ? 1 : 0);
  }
  const rows = newFindings(baseReport, headReport);
  for (const row of rows) console.log(`新增漏洞：${line(row)}`);
  if (rows.length > 0) {
    console.log(`新增 ${rows.length} 个 HIGH/CRITICAL 漏洞`);
    process.exit(1);
  }
  console.log('无新增 HIGH/CRITICAL 漏洞');
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
