// 定向测试派到所有机器（任务 d54f6375，规划 PLAN-agent-tests-all-machines-20261130“修前必红用例”2–7，DESK 11-30 追加：
// 同一次派发含托管作业和节点池作业，节点池标签与生产作业一致）。第 1 条（真实占槽、真 GitHub）由验收真跑；
// 这里用替身 gh、git 走同一流程，快照与推前检查用真 git 仓库。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const WORKFLOW = 'clued-targeted-tests.yml';
const readWorkflow = (name) => readFileSync(path.join(WORKFLOWS, name), 'utf8').replace(/\r\n/g, '\n');
// 模块在用例里加载：修前它不存在，各条用例各自红，不是整份文件加载失败。
const remote = () => import('./targeted-remote.mjs');
const preflightModule = () => import('./push-preflight.mjs');

// 规则集里出现过的必需 context（main write policy、hosted scaffold、staging）：新工作流的作业名一个都不能重名。
const REQUIRED_CONTEXTS = ['gitleaks', 'trivy', 'kooyumi-work-admission', 'kooyumi-admission-verified', 'kooyumi-merge-slot',
  'contract-placement', 'ci-suites', 'clued-cloud-tests', 'migration-verify', 'ci-suites-windows', 'hosted-ci-suites',
  'hosted-ci-suites-windows', 'hosted-clued-cloud-tests', 'hosted-migration-verify', 'hosted-gitleaks', 'hosted-trivy',
  'hosted-contract-placement'];

function topBlock(text, key) {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line === `${key}:` || line.startsWith(`${key}: `));
  if (start < 0) return null;
  const out = [lines[start]];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line) && !line.startsWith('#')) break;
    out.push(line);
  }
  return out.join('\n');
}

function jobs(text) {
  const body = topBlock(text, 'jobs') ?? '';
  const out = new Map();
  let current = null;
  for (const line of body.split('\n').slice(1)) {
    const head = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (head) { current = head[1]; out.set(current, []); continue; }
    if (current) out.get(current).push(line);
  }
  return new Map([...out].map(([id, lines]) => [id, lines.join('\n')]));
}

const runsOn = (block) => (/^    runs-on: (.+)$/m.exec(block)?.[1] ?? '').trim();
const labels = (value) => value.replace(/^\[|\]$/g, '').split(',').map((label) => label.trim()).filter(Boolean);
const childKeys = (block, indent) => [...block.matchAll(new RegExp(`^ {${indent}}([A-Za-z0-9_-]+):`, 'gm'))].map((match) => match[1]);

// GitHub 分支过滤的通配：* 不跨 /，** 跨。
function globMatches(pattern, ref) {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${source}$`).test(ref);
}

function listUnder(block, key) {
  const inline = new RegExp(`^\\s+${key}:\\s*\\[(.*)\\]\\s*$`, 'm').exec(block);
  if (inline) return inline[1].split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  const lines = block.split('\n');
  const at = lines.findIndex((line) => new RegExp(`^\\s+${key}:\\s*$`).test(line));
  if (at < 0) return null;
  const indent = lines[at].search(/\S/);
  const items = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (line.search(/\S/) <= indent) break;
    const item = /^\s+-\s+(.+)$/.exec(line);
    if (item) items.push(item[1].trim().replace(/^['"]|['"]$/g, ''));
  }
  return items;
}

function subBlock(block, key) {
  const lines = block.split('\n');
  const at = lines.findIndex((line) => new RegExp(`^\\s+${key}:`).test(line));
  if (at < 0) return null;
  const indent = lines[at].search(/\S/);
  const out = [lines[at]];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && line.search(/\S/) <= indent) break;
    out.push(line);
  }
  return out.join('\n');
}

const stepBlock = (job, name) => {
  const at = job.indexOf(`- name: ${name}`);
  return at < 0 ? null : job.slice(at).split(/\n {6}- /)[0];
};

test('用例 3：工作流只有 workflow_dispatch，同一次派发含托管作业和节点池作业，节点池标签与生产 ci-suites-windows 一致', () => {
  const text = readWorkflow(WORKFLOW);
  const on = topBlock(text, 'on');
  assert.deepEqual(childKeys(on, 2), ['workflow_dispatch'], '只有 workflow_dispatch');
  assert.deepEqual(childKeys(subBlock(on, 'inputs'), 6), ['sha', 'base', 'suite', 'files', 'nonce']);
  assert.match(text, /^run-name: .*\$\{\{ inputs\.nonce \}\}/m, 'run-name 带 nonce，入口靠它找回运行');
  const all = jobs(text);
  const hosted = [...all].filter(([, block]) => runsOn(block) === 'windows-2025');
  const nodes = [...all].filter(([, block]) => labels(runsOn(block)).includes('self-hosted'));
  assert.equal(hosted.length, 1, '一个 GitHub 托管 windows-2025 作业');
  assert.equal(nodes.length, 1, '一个节点池作业');
  assert.equal(all.size, 2, '只有这两类作业');
  const production = runsOn(jobs(readWorkflow('clued-required-tests-windows.yml')).get('ci-suites-windows'));
  assert.deepEqual(labels(runsOn(nodes[0][1])), labels(production), '节点池作业与生产 ci-suites-windows 用同一组标签');
  for (const label of ['self-hosted', 'Windows', 'X64', 'clued', 'pool-general', 'trust-internal']) assert.ok(labels(production).includes(label), label);
  assert.ok(!labels(runsOn(nodes[0][1])).some((label) => /^(site|runner)-/.test(label)), '不写节点名、不加专用标签');
});

test('用例 3：push 触发都有分支过滤且不匹配 clued-test/**；workflow_run 名单不含新工作流；作业名不与必需 context 重名', () => {
  const text = readWorkflow(WORKFLOW);
  const name = /^name: (.+)$/m.exec(text)?.[1].trim();
  assert.equal(name, 'clued-targeted-tests');
  const ref = `clued-test/${'a'.repeat(40)}`;
  const findings = [];
  for (const file of readdirSync(WORKFLOWS).filter((entry) => /\.ya?ml$/.test(entry))) {
    const source = readWorkflow(file);
    const on = topBlock(source, 'on') ?? `on: ${/^on: (.+)$/m.exec(source)?.[1] ?? ''}`;
    if (/^on:\s*\[?.*\bpush\b/.test(on.split('\n')[0])) findings.push(`${file}: push 没有分支过滤`);
    const push = subBlock(on, 'push');
    if (push) {
      if (subBlock(push, 'branches-ignore')) findings.push(`${file}: push 用了 branches-ignore`);
      const branches = listUnder(push, 'branches');
      if (branches === null && !subBlock(push, 'tags')) findings.push(`${file}: push 没有分支过滤`);
      for (const pattern of branches ?? []) if (globMatches(pattern, ref)) findings.push(`${file}: push 分支 ${pattern} 匹配 ${ref}`);
    }
    const run = subBlock(on, 'workflow_run');
    if (run && (listUnder(run, 'workflows') ?? []).includes(name)) findings.push(`${file}: workflow_run 名单含 ${name}`);
  }
  assert.deepEqual(findings, []);
  for (const [id, block] of jobs(text)) {
    const shown = /^    name: (.+)$/m.exec(block)?.[1].trim() ?? id;
    assert.ok(!shown.includes('${{'), `${id}: 作业名是字面量`);
    assert.ok(!REQUIRED_CONTEXTS.includes(shown), `${id}: ${shown} 与必需 context 重名`);
  }
});

test('用例 2：全仓库只有 clued-targeted-tests.yml 的两个运行步骤设 CLUED_CI_TARGETED_REMOTE；两个作业先判谁先开跑，判法逐字相同', () => {
  const root = path.join(ROOT, '.github');
  const setters = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath ?? entry.path, entry.name))
    .filter((file) => readFileSync(file, 'utf8').includes('CLUED_CI_TARGETED_REMOTE'))
    .map((file) => path.relative(root, file).replaceAll('\\', '/'));
  assert.deepEqual(setters, [`workflows/${WORKFLOW}`]);
  const text = readWorkflow(WORKFLOW);
  const claims = [];
  for (const [id, block] of jobs(text)) {
    const step = stepBlock(block, 'Run the named files');
    assert.ok(step, `${id}: 有运行步骤`);
    assert.match(step, /\n {10}CLUED_CI_TARGETED_REMOTE: "1"\n/, `${id}: 变量设在运行步骤的 env 里`);
    assert.equal(block.split('CLUED_CI_TARGETED_REMOTE').length, 2, `${id}: 只设一处`);
    const claim = stepBlock(block, 'Run only if this job started first');
    assert.ok(claim && block.indexOf(claim) < block.indexOf('actions/checkout'), `${id}: 先判谁先开跑，再检出`);
    claims.push(claim);
  }
  assert.equal(claims[0], claims[1], '两个作业的判法逐字相同');
});

test('用例 2：GITHUB_ACTIONS 下 --run-files 只在 CLUED_CI_TARGETED_REMOTE=1 且 --only-named 时放行，且只跑点名文件', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'targeted-actions-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = { ...process.env, GITHUB_ACTIONS: 'true', RUNNER_TEMP: temp };
  for (const name of ['NODE_TEST_CONTEXT', 'CLUED_CI_TARGETED_REMOTE', 'CLUED_CI_HOST_LACKS', 'GITHUB_STEP_SUMMARY', 'GITHUB_OUTPUT']) delete env[name];
  const run = (args, extra = {}) => spawnSync(process.execPath, ['scripts/ci/ci-required-selection.mjs', '--run-files', 'powershell-count',
    'scripts/ci/check-powershell-count.test.mjs', ...args], { cwd: ROOT, encoding: 'utf8', env: { ...env, ...extra } });
  const refused = run(['--only-named']);
  assert.equal(refused.status, 2);
  assert.match(refused.stdout + refused.stderr, /GITHUB_ACTIONS/);
  const widened = run([], { CLUED_CI_TARGETED_REMOTE: '1' });
  assert.equal(widened.status, 2, '托管作业只跑点名文件，不扩展影响范围');
  const named = run(['--only-named'], { CLUED_CI_TARGETED_REMOTE: '1' });
  const output = named.stdout + named.stderr;
  assert.equal(named.status, 0, output);
  assert.match(output, /::group::powershell-count: \(\.\) node .*check-powershell-count\.test\.mjs/);
  assert.doesNotMatch(output, /::group::powershell-count: \(\.\) node scripts\/ci\/check-powershell-count\.mjs/, '没有跑成整套');
  assert.match(output, /定向结果，不是套件结论/);
});

function git(cwd, ...args) {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
}

function repository(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'targeted-snapshot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'core.autocrlf', 'false');
  writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
  writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  writeFileSync(path.join(dir, 'b.txt'), 'b\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

test('用例 4：快照含未暂存修改、暂存修改与未忽略的新文件，不含被忽略的；HEAD、索引、分支不变', async (t) => {
  const { snapshotCommit } = await remote();
  const dir = repository(t);
  writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  writeFileSync(path.join(dir, 'b.txt'), 'b2\n');
  git(dir, 'add', 'b.txt');
  writeFileSync(path.join(dir, 'new.txt'), 'new\n');
  writeFileSync(path.join(dir, 'ignored.txt'), 'secret-ish\n');
  const before = { head: git(dir, 'rev-parse', 'HEAD'), status: git(dir, 'status', '--porcelain'),
    cached: git(dir, 'diff', '--cached', '--name-only'), branch: git(dir, 'symbolic-ref', 'HEAD') };
  const { sha } = snapshotCommit(dir);
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(git(dir, 'rev-parse', `${sha}^`), before.head, '父提交是 HEAD');
  assert.equal(git(dir, 'show', `${sha}:a.txt`), 'two');
  assert.equal(git(dir, 'show', `${sha}:b.txt`), 'b2');
  assert.equal(git(dir, 'show', `${sha}:new.txt`), 'new');
  assert.notEqual(spawnSync('git', ['cat-file', '-e', `${sha}:ignored.txt`], { cwd: dir }).status, 0, '被忽略的不进快照');
  assert.deepEqual({ head: git(dir, 'rev-parse', 'HEAD'), status: git(dir, 'status', '--porcelain'),
    cached: git(dir, 'diff', '--cached', '--name-only'), branch: git(dir, 'symbolic-ref', 'HEAD') }, before);
});

test('用例 5：refspec 只能是 <sha>:refs/heads/clued-test/<sha>', async () => {
  const { refspecFor } = await remote();
  const sha = 'c'.repeat(40);
  assert.equal(refspecFor(sha), `${sha}:refs/heads/clued-test/${sha}`);
  for (const bad of ['main', 'c'.repeat(12), `+${sha}`, `${sha}:refs/heads/main`, 'C'.repeat(40)]) assert.throws(() => refspecFor(bad), bad);
});

test('用例 5：推前检查与 push.sh 同一套规则：代理日志拒推、gitleaks 有发现拒推、gitleaks 跑不成也不推', async (t) => {
  const { preflight, JUNK_PATTERN } = await preflightModule();
  const dir = repository(t);
  const base = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(path.join(dir, 'agent.log'), 'x\n');
  writeFileSync(path.join(dir, 'RESULT-x.md'), 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'junk');
  const range = `${base}..${git(dir, 'rev-parse', 'HEAD')}`;
  const junk = preflight(dir, range, { scan: () => ({}) });
  assert.equal(junk.refused.length, 1);
  assert.match(junk.refused[0], /agent\.log/);
  assert.match(junk.refused[0], /RESULT-x\.md/);
  const leak = preflight(dir, range, { scan: () => ({ finding: 'Finding: generic-api-key' }) });
  assert.equal(leak.refused.length, 2, '一次报全');
  assert.ok(leak.refused.some((line) => line.includes('gitleaks')));
  assert.deepEqual(preflight(dir, range, { scan: () => ({ error: 'gitleaks 没能跑完' }) }).errors, ['gitleaks 没能跑完']);
  assert.ok(['scripts/x.log', 'a/outputs/b', 'x-o.md', 'REPORT-a.md', 'p/q.result.md'].every((name) => JUNK_PATTERN.test(name)));
  assert.ok(!['scripts/x.mjs', 'docs/logbook.md'].some((name) => JUNK_PATTERN.test(name)));
  const pushSh = readFileSync(path.join(ROOT, 'scripts/ci/push-preflight.mjs'), 'utf8');
  assert.match(pushSh, /push\.sh/, '规则写明与 push.sh 共用');
});

const SNAP = 'd'.repeat(40);
const BASE = 'e'.repeat(40);

function fakeGitHub({ workflow = { status: 0, stdout: 'active\n', stderr: '' }, queued = { status: 0, stdout: '0\n' }, jobs = [[{ id: 1, status: 'queued', runner_name: '' }]], logs = '', dispatch = 0 } = {}) {
  const calls = [];
  let polled = 0;
  const ok = (stdout) => ({ status: 0, stdout, stderr: '' });
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'git') return ok('');
    const [verb, target = ''] = args;
    if (verb === 'api' && target.endsWith(`actions/workflows/${WORKFLOW}`)) return workflow;
    if (verb === 'api' && target.includes('status=queued')) return queued;
    if (verb === 'api' && target.includes(`workflows/${WORKFLOW}/runs?event=workflow_dispatch`)) {
      return ok(JSON.stringify({ workflow_runs: [{ id: 77, html_url: 'https://github.test/runs/77', display_title: `clued-targeted-tests s ${SNAP} NONCE` }] }));
    }
    if (verb === 'api' && target.includes(`workflows/${WORKFLOW}/runs`)) return ok(JSON.stringify({ workflow_runs: [] }));
    if (verb === 'api' && target.endsWith('/runs/77/jobs?per_page=100')) return ok(JSON.stringify({ jobs: jobs[Math.min(polled++, jobs.length - 1)] }));
    if (verb === 'api' && target.endsWith('/logs')) return ok(logs);
    if (verb === 'api' && /actions\/jobs\/\d+$/.test(target)) return ok(JSON.stringify({ status: 'completed', conclusion: 'failure' }));
    if (verb === 'workflow') return { status: dispatch, stdout: '', stderr: dispatch ? 'HTTP 404: workflow not found' : '' };
    if (verb === 'run') return ok('');
    return { status: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
  };
  return { calls, run };
}

function namedFile(t, text = "test('x', () => {});\n") {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'targeted-named-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'x.test.mjs'), text);
  return dir;
}

async function start(t, github, { text, preflight = () => ({ refused: [], errors: [] }) } = {}) {
  const { startRemote } = await remote();
  const lines = [];
  const handle = await startRemote({ root: namedFile(t, text), suite: 'selection', files: ['x.test.mjs'], base: BASE, env: {},
    log: (line) => lines.push(line), run: github.run, preflight, snapshot: () => ({ sha: SNAP }), nonce: 'NONCE', pollMs: 1,
    sleep: () => new Promise((resolve) => setImmediate(resolve)) });
  return { handle, lines };
}

const pushes = (calls) => calls.filter(([command, verb]) => command === 'git' && verb === 'push');

test('用例 5：推前检查不过（gitleaks 有发现）就不推、不派，说明原因只走本机；推送只用一种 refspec', async (t) => {
  const refused = fakeGitHub();
  const { handle, lines } = await start(t, refused, { preflight: () => ({ refused: ['gitleaks 有发现：generic-api-key'], errors: [] }) });
  assert.equal(handle, null);
  assert.deepEqual(pushes(refused.calls), []);
  assert.ok(!refused.calls.some(([, verb]) => verb === 'workflow'));
  assert.match(lines.join('\n'), /托管未用：推送前检查未过（gitleaks 有发现/);
  const passed = fakeGitHub();
  const started = await start(t, passed);
  assert.ok(started.handle);
  assert.match(started.lines.join('\n'), new RegExp(`GitHub 托管机 windows-2025 与节点池：https://github\\.test/runs/77，快照 ${SNAP}，基准 ${BASE}`));
  assert.deepEqual(pushes(passed.calls), [['git', 'push', 'https://github.com/tdoljyj/cross-memory-system.git', `${SNAP}:refs/heads/clued-test/${SNAP}`]]);
  const dispatch = passed.calls.find(([, verb]) => verb === 'workflow');
  assert.deepEqual(dispatch.slice(1, 7), ['workflow', 'run', WORKFLOW, '-R', 'tdoljyj/cross-memory-system', '--ref']);
  assert.equal(dispatch[7], 'main', '从 main 派发');
});

test('用例 6：点名文件含 [needs: 不派托管；仓库有排队运行不派；gh 不可用降级本机并说明原因；派发失败删掉已推的 ref', async (t) => {
  const marked = fakeGitHub();
  const needs = await start(t, marked, { text: `test('a [${'needs'}:non-elevated]', () => {});\n` });
  assert.equal(needs.handle, null);
  assert.deepEqual(marked.calls, [], '静态读文件就定了，不调 gh');
  assert.match(needs.lines.join('\n'), /托管未用：点名文件带 \[needs: 标记/);
  const mention = fakeGitHub();
  const mentioned = await start(t, mention, { text: "// 不跑带 [needs:<能力>] 的用例\ntest('a', () => {});\n" });
  assert.ok(mentioned.handle, '只在注释里讲到标记的文件照常派');
  const busy = fakeGitHub({ queued: { status: 0, stdout: '2\n' } });
  const queued = await start(t, busy);
  assert.equal(queued.handle, null);
  assert.deepEqual(pushes(busy.calls), []);
  assert.match(queued.lines.join('\n'), /托管未用：仓库有 2 个排队中的运行/);
  const offline = fakeGitHub({ workflow: { status: 1, stdout: '', stderr: 'gh: command not found' } });
  const gh = await start(t, offline);
  assert.equal(gh.handle, null);
  assert.match(gh.lines.join('\n'), /托管未用：gh 不可用（gh: command not found）；只走本机/);
  // 合入之前工作流不在 main 上：派不出去，快照一字节都不推。
  const absent = fakeGitHub({ workflow: { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' } });
  const beforeMerge = await start(t, absent);
  assert.equal(beforeMerge.handle, null);
  assert.deepEqual(pushes(absent.calls), []);
  assert.match(beforeMerge.lines.join('\n'), /托管未用：clued-targeted-tests\.yml 不在默认分支上/);
  const missing = fakeGitHub({ dispatch: 1 });
  const notDispatched = await start(t, missing);
  assert.equal(notDispatched.handle, null);
  assert.deepEqual(pushes(missing.calls).map((call) => call[3]), [`${SNAP}:refs/heads/clued-test/${SNAP}`, '--delete']);
});

const HOSTED_JOB = { id: 5, name: 'hosted-targeted-tests', status: 'in_progress', runner_name: 'GitHub Actions 3',
  started_at: '2026-11-30T01:00:00Z', labels: ['windows-2025'], html_url: 'https://github.test/job/5' };
const REMOTE_LOG = ['2026-11-30T01:00:01.0000000Z ##[group]Run $ErrorActionPreference = \'Stop\'',
  '2026-11-30T01:00:01.1000000Z   Write-Output \'clued-targeted-begin\'',
  '2026-11-30T01:00:02.0000000Z clued-targeted-begin',
  '2026-11-30T01:00:03.0000000Z not ok 1 - fails on purpose',
  '2026-11-30T01:00:03.5000000Z   失败的测试：fails on purpose',
  '2026-11-30T01:00:04.0000000Z clued-targeted-exit 1', '2026-11-30T01:00:05.0000000Z Cleaning up orphan processes'].join('\n');
const cleanedUp = (calls) => calls.some((call) => call.join(' ') === 'gh run cancel 77 -R tdoljyj/cross-memory-system')
  && pushes(calls).some((call) => call.join(' ') === `git push https://github.com/tdoljyj/cross-memory-system.git --delete refs/heads/clued-test/${SNAP}`);

test('用例 7：本机先拿到槽位就取消远端运行、删 ref，远端不再跟', async (t) => {
  const github = fakeGitHub();
  const { handle, lines } = await start(t, github);
  let ranLocally = false;
  const status = await handle.race(async (signal, claim) => {
    await claim();
    ranLocally = !signal.aborted;
    return ranLocally ? 0 : 130;
  });
  assert.equal(status, 0);
  assert.ok(ranLocally);
  assert.ok(cleanedUp(github.calls));
  assert.ok(!github.calls.some(([, , target = '']) => target.endsWith('/logs')), '不取远端日志');
  assert.match(lines.join('\n'), /本机先拿到槽位，撤掉远端运行/);
});

test('用例 7：远端先开跑就撤本机票据，按本机格式打印远端失败列表，退出码取日志末行，收尾取消运行、删 ref', async (t) => {
  for (const claimFirst of [false, true]) {
    const github = fakeGitHub({ jobs: [[{ ...HOSTED_JOB }, { id: 6, status: 'queued', runner_name: '' }]], logs: REMOTE_LOG });
    const { handle, lines } = await start(t, github);
    let aborted = false;
    const status = await handle.race((signal, claim) => new Promise((resolve) => {
      const stop = () => { aborted = true; resolve(130); };
      signal.addEventListener('abort', stop, { once: true });
      if (claimFirst) claim().then(() => { if (!signal.aborted) resolve(0); });
    }));
    assert.equal(status, 1, `claimFirst=${claimFirst}`);
    assert.ok(aborted, '本机票据撤掉了');
    const text = lines.join('\n');
    assert.match(text, /run-files 在 GitHub Actions 3（GitHub 托管机 windows-2025）开跑：https:\/\/github\.test\/job\/5/);
    assert.match(text, /\nnot ok 1 - fails on purpose\n {2}失败的测试：fails on purpose\n/);
    assert.doesNotMatch(text, /Write-Output|Cleaning up/, '只打印运行步骤的输出');
    assert.match(text, /退出 1 —— 定向结果，不是套件结论/);
    assert.ok(cleanedUp(github.calls));
  }
});

test('用例 7：谁先开跑的判法与读不到退出码', async () => {
  const { firstStarted, remoteResult } = await remote();
  assert.equal(firstStarted([{ id: 1, status: 'queued', runner_name: '', started_at: '2026-11-30T00:00:00Z' }]), null, '排队的不算开跑');
  const a = { id: 9, status: 'in_progress', runner_name: 'a', started_at: '2026-11-30T00:00:05Z' };
  const b = { id: 3, status: 'in_progress', runner_name: 'b', started_at: '2026-11-30T00:00:05Z' };
  const c = { id: 1, status: 'completed', runner_name: 'c', started_at: '2026-11-30T00:00:09Z' };
  assert.equal(firstStarted([a, c, b]).id, 3, '同一秒按作业号');
  assert.deepEqual(remoteResult('2026-11-30T01:00:00Z ##[error]checkout failed'), { lines: ['##[error]checkout failed'], status: null });
});
