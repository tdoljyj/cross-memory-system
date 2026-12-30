// PR 阶段的 trivy 只判本 PR 新引入的漏洞（PLAN-pr-to-merge-latency-20261202 §2 E1，修订 13）：whimwren-boarding 的 trivy
// 作业对 PR 的 base 和 head 各扫一次（trivy --format json），scripts/ci/trivy-new-findings.mjs 按
// （Target、VulnerabilityID、PkgName）比对，head 比 base 多出的 HIGH/CRITICAL 判红（退出码 1）并逐条列出；base 扫描
// 失败（--base-failed、base 文件缺失或不可解析）时退回全树判定：head 有任何 HIGH/CRITICAL 即红。main 原有的漏洞由
// whimwren-vuln-scan.yml 每日登记。
// 这里先钉行为（脚本不存在时全红），再钉工作流形状：trivy 作业调用这个脚本、漏洞扫描不再对全树用 --exit-code 1 判定，
// Secrets 与 Misconfiguration 仍按全树判红，树检查（symlink、路径、jar）保留；whimwren-vuln-scan.yml 每天扫 main 全树，
// 有 HIGH/CRITICAL 时开或更新一个标题固定的 issue。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { newFindings } from './trivy-new-findings.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(HERE, 'trivy-new-findings.mjs');
const BOARDING = path.join(ROOT, '.github', 'workflows', 'whimwren-boarding.yml');
const VULN_SCAN = path.join(ROOT, '.github', 'workflows', 'whimwren-vuln-scan.yml');

// ---- trivy --format json 的最小形状 ----
const report = (...results) => ({ SchemaVersion: 2, Results: results });
const target = (name, ...vulnerabilities) => ({ Target: name, Vulnerabilities: vulnerabilities });
const vuln = (id, pkg, severity) => ({ VulnerabilityID: id, PkgName: pkg, Severity: severity, Title: `${id} title` });
const WS = vuln('CVE-2026-30001', 'ws', 'HIGH');

function withFiles(t, files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-trivy-findings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const written = {};
  for (const [name, value] of Object.entries(files)) {
    written[name] = path.join(dir, name);
    writeFileSync(written[name], typeof value === 'string' ? value : JSON.stringify(value));
  }
  return written;
}

function run(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

// ---- 纯函数与判定 ----

test('base 和 head 都有同一 ws CVE：无新增，退出码 0', (t) => {
  const base = report(target('package-lock.json', WS));
  const head = report(target('package-lock.json', WS));
  assert.deepEqual(newFindings(base, head), []);
  const { base: b, head: h } = withFiles(t, { base, head });
  const r = run(['--base', b, '--head', h]);
  assert.equal(r.status, 0, r.out + r.err);
});

test('head 新加一个有漏洞的包：退出码 1，并逐条列出新增项', (t) => {
  const added = vuln('CVE-2026-40002', 'lodash', 'CRITICAL');
  const base = report(target('package-lock.json', WS));
  const head = report(target('package-lock.json', WS), target('apps/x/package-lock.json', added));
  const found = newFindings(base, head);
  assert.equal(found.length, 1);
  assert.equal(found[0].vulnerabilityId, 'CVE-2026-40002');
  assert.equal(found[0].pkgName, 'lodash');
  assert.equal(found[0].target, 'apps/x/package-lock.json');
  const { base: b, head: h } = withFiles(t, { base, head });
  const r = run(['--base', b, '--head', h]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /CVE-2026-40002/);
  assert.match(r.out, /lodash/);
  assert.match(r.out, /apps\/x\/package-lock\.json/);
});

test('只有 HIGH/CRITICAL 的新增判红；LOW/UNKNOWN 的新增不判红', (t) => {
  const base = report(target('a.json'));
  const head = report(target('a.json', vuln('CVE-LOW', 'low-pkg', 'LOW')), target('b.json', vuln('CVE-HIGH', 'high-pkg', 'HIGH')));
  const found = newFindings(base, head);
  assert.deepEqual(found.map((row) => row.vulnerabilityId), ['CVE-HIGH']);
  const { base: b, head: h } = withFiles(t, { base, head });
  assert.equal(run(['--base', b, '--head', h]).status, 1);
});

test('base 扫描失败：按 head 全树判定，stdout 写明“base 扫描失败，按全树判定”', (t) => {
  const clean = report(target('package-lock.json'));
  const dirty = report(target('package-lock.json', WS));
  // 三种退回：--base-failed、base 文件缺失、base 不可解析。
  const cases = [
    (files) => ['--base', files.base, '--head', files.head, '--base-failed'],
    (files) => ['--base', path.join(path.dirname(files.base), 'absent.json'), '--head', files.head],
    (files) => ['--base', files.broken, '--head', files.head],
  ];
  for (const [headReport, status] of [[dirty, 1], [clean, 0]]) {
    for (const argvOf of cases) {
      const files = withFiles(t, { base: dirty, head: headReport, broken: '{not json' });
      const r = run(argvOf(files));
      assert.equal(r.status, status, r.out + r.err);
      assert.match(r.out, /base 扫描失败，按全树判定/);
    }
  }
  // 全树判定也逐条列出。
  const files = withFiles(t, { base: clean, head: dirty, broken: 'x' });
  const r = run(['--base', files.broken, '--head', files.head]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /CVE-2026-30001/);
  assert.match(r.out, /ws/);
});

test('head 扫描结果缺失或不可解析时不能判定：非 0 且不装作干净', (t) => {
  const files = withFiles(t, { base: report(target('a.json')), head: report(target('a.json')), broken: '{not json' });
  for (const head of [files.broken, path.join(path.dirname(files.head), 'absent.json')]) {
    const r = run(['--base', files.base, '--head', head]);
    assert.notEqual(r.status, 0, r.out + r.err);
  }
});

// ---- 工作流形状 ----

// 作业文本（与 ci-required-selection.test.mjs 的取法相同）。
function jobOf(file, id) {
  const text = readFileSync(file, 'utf8');
  const start = text.indexOf(`\n  ${id}:\n`);
  assert.ok(start > 0, `${path.basename(file)} has job ${id}`);
  const rest = text.slice(start + 1);
  const end = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

test('工作流形状：whimwren-boarding 的 trivy 作业调用 trivy-new-findings.mjs 按 base/head 判新增，不再对全树用 --exit-code 1', () => {
  const job = jobOf(BOARDING, 'trivy');
  // 判定走脚本，脚本从可信的 base 取（base 缺脚本的过渡期才用候选副本）。
  assert.match(job, /git show "\$BASE:scripts\/ci\/trivy-new-findings\.mjs"/);
  assert.match(job, /node "\$script" /);
  assert.match(job, /--base /);
  assert.match(job, /--head /);
  assert.match(job, /--base-failed/);
  // base 与 head 各扫一次，出 json；漏洞扫描不再对全树判红。
  const scans = job.split('\n').filter((line) => line.includes('--scanners vuln'));
  assert.ok(scans.length >= 1, `漏洞扫描步骤缺失：${scans.join(' | ')}`);
  for (const line of scans) {
    assert.ok(line.includes('--format json'), line);
    assert.ok(!line.includes('--exit-code'), line);
  }
  assert.ok(job.includes('scan "$RUNNER_TEMP/whimwren-trivy-base" > "$RUNNER_TEMP/whimwren-trivy-base.json"'), 'base 树扫出 json');
  assert.ok(job.includes('scan "$RUNNER_TEMP/whimwren-trivy-snapshot" > "$RUNNER_TEMP/whimwren-trivy-head.json"'), 'head 树扫出 json');
  // base 是事件的 base.sha，两个树都快照出来再扫。
  assert.match(job, /BASE: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(job, /git archive "\$BASE"/);
  // Secrets 与 Misconfiguration 仍按全树判红，树检查保留。
  assert.match(job, /--scanners secret --exit-code 1/);
  assert.match(job, /--scanners misconfig --severity HIGH,CRITICAL --exit-code 1/);
  assert.match(job, /Refuse symlinks, submodules and other non-regular tree entries/);
  assert.ok(job.includes("grep -qziE '\\.(jar|war|ear|par)$'"), 'jar 检查保留');
});

test('工作流形状：whimwren-vuln-scan.yml 每天扫 main 全树，HIGH/CRITICAL 判红并开或更新标题固定的 issue', () => {
  const text = readFileSync(VULN_SCAN, 'utf8');
  assert.match(text, /\n  schedule:\n    - cron: '[^']+'\n  workflow_dispatch:\n/);
  // 只有 contents: read 和 issues: write。
  assert.match(text, /\npermissions:\n  contents: read\n  issues: write\n/);
  assert.doesNotMatch(text, /contents: write|id-token:|checks:|pull-requests:|actions:/);
  assert.match(text, /runs-on: ubuntu-24\.04/);
  assert.match(text, /timeout-minutes: 25/);
  // 全树扫，出 json，有 HIGH/CRITICAL 时判红。
  assert.match(text, /--scanners vuln --severity HIGH,CRITICAL/);
  assert.match(text, /--format json/);
  assert.match(text, /test "\$RED" = false/);
  // 标题固定的 issue 登记。
  assert.match(text, /main 依赖漏洞（whimwren-vuln-scan）/);
  assert.match(text, /gh issue /);
  // runner、超时、并发的写法照 whimwren-boarding.yml。
  assert.match(text, /concurrency:\n  group: \$\{\{ github\.workflow \}\}-/);
  assert.match(text, /cancel-in-progress: true/);
});
