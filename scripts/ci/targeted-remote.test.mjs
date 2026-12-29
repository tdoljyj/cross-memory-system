// 定向测试按现场空闲分配、一次只派一处（任务 0365176c，规划 PLAN-targeted-balanced-allocation-20261130 第 3.6 节、
// 第 6 节第 3 步①③④⑤⑥⑦⑧；②与选机的纯函数在 allocation.test.mjs）。真实占满、真 GitHub 由第 4 步验收真跑；
// 这里用替身 gh、git 走同一流程，快照与推前检查用真 git 仓库。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { removeTestDirectory } from './test-temp-cleanup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const WORKFLOW = 'whimwren-targeted-tests.yml';
const readWorkflow = (name) => readFileSync(path.join(WORKFLOWS, name), 'utf8').replace(/\r\n/g, '\n');
// 模块在用例里加载：修前它不存在，各条用例各自红，不是整份文件加载失败。
const remote = () => import('./targeted-remote.mjs');
const preflightModule = () => import('./push-preflight.mjs');

// 规则集里出现过的必需 context（main write policy、hosted scaffold、staging）：新工作流的作业名一个都不能重名。
const REQUIRED_CONTEXTS = ['gitleaks', 'trivy', 'whimwren-work-admission', 'whimwren-admission-verified', 'whimwren-merge-slot',
  'contract-placement', 'ci-suites', 'whimwren-cloud-tests', 'migration-verify', 'ci-suites-windows', 'hosted-ci-suites',
  'hosted-ci-suites-windows', 'hosted-whimwren-cloud-tests', 'hosted-migration-verify', 'hosted-gitleaks', 'hosted-trivy',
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

test('用例 3：工作流只有 workflow_dispatch，只有托管作业（target=hosted 时跑），按 inputs.sha 检出；节点作业等定向测试准入（规划第 8、9 步）到位再加回', () => {
  const text = readWorkflow(WORKFLOW);
  const on = topBlock(text, 'on');
  assert.deepEqual(childKeys(on, 2), ['workflow_dispatch'], '只有 workflow_dispatch');
  assert.deepEqual(childKeys(subBlock(on, 'inputs'), 6), ['sha', 'base', 'suite', 'files', 'nonce', 'target']);
  assert.match(text, /^run-name: .*\$\{\{ inputs\.nonce \}\}/m, 'run-name 带 nonce，入口靠它找回运行');
  const all = jobs(text);
  // 钩子对 main 上的 workflow_dispatch 直接放行：工作流里有自托管作业，有写权限的人就能把任意提交跑到节点上（框架 V7）。
  assert.deepEqual([...all.keys()], ['hosted'], '只有托管作业，没有节点作业');
  const hosted = all.get('hosted');
  assert.equal(runsOn(hosted), 'windows-2025', '一个 GitHub 托管 windows-2025 作业');
  assert.match(hosted, /^    if: inputs\.target == 'hosted'$/m, '托管作业只在 target=hosted 时跑');
  // 准入审查：检出按派发时给的提交号，不按引用名（引用随时可被改指）。
  assert.match(stepBlock(hosted, 'Check out the snapshot'), /\n {10}ref: \$\{\{ inputs\.sha \}\}\n/);
  assert.doesNotMatch(text, /started first|steps\.claim|firstStarted/, '一次只派一处，工作流里没有“谁先开跑”那一步');
});

test('用例 3：push 触发都有分支过滤且不匹配 whimwren-test/**；workflow_run 名单不含新工作流；作业名不与必需 context 重名', () => {
  const text = readWorkflow(WORKFLOW);
  const name = /^name: (.+)$/m.exec(text)?.[1].trim();
  assert.equal(name, 'whimwren-targeted-tests');
  const ref = `whimwren-test/${'a'.repeat(40)}`;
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

test('用例 2：全仓库只有 whimwren-targeted-tests.yml 与 whimwren-boarding.yml 的运行步骤设 WHIMWREN_CI_TARGETED_REMOTE（过渡期旧名 WHIMWREN_ 并存），值是 hosted；whimwren-targeted-tests.yml 不拿令牌，whimwren-boarding.yml 只有 affected-plan 的两步实测秒数拿只读令牌', () => {
  const root = path.join(ROOT, '.github');
  const setters = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath ?? entry.path, entry.name))
    .filter((file) => /(?:WHIMWREN|WHIMWREN)_CI_TARGETED_REMOTE/.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(root, file).replaceAll('\\', '/')).sort();
  assert.deepEqual(setters, ['workflows/whimwren-boarding.yml', 'workflows/' + WORKFLOW]);
  // Whimwren 改名 B4：新名先设，旧名留给改名前的可信基线入口；两个名字各设一处。
  const NAMES = ['WHIMWREN_CI_TARGETED_REMOTE', 'WHIMWREN_CI_TARGETED_REMOTE'];
  const text = readWorkflow(WORKFLOW);
  const step = stepBlock(jobs(text).get('hosted'), 'Run the named files');
  assert.ok(step, '有运行步骤');
  for (const name of NAMES) {
    assert.ok(step.includes(`\n          ${name}: hosted\n`), `${name} 设在运行步骤的 env 里，值 hosted`);
    assert.equal(text.split(name).length, 2, `whimwren-targeted-tests.yml 整份只设一处 ${name}`);
  }
  assert.doesNotMatch(text, /github\.token|GH_TOKEN/, '托管作业不拿令牌');
  // K7b（PLAN-pr-to-merge-latency-20261202 §2 A1）：whimwren-boarding.yml 的 affected-part 与 affected-part-windows
  // 两个运行步骤各设一处，值都是 hosted；设置方就这两个文件。
  const boarding = readWorkflow('whimwren-boarding.yml');
  for (const name of NAMES) assert.equal(boarding.split(name).length, 3, `whimwren-boarding.yml 整份只设两处 ${name}`);
  for (const id of ['affected-part', 'affected-part-windows']) {
    const run = stepBlock(jobs(boarding).get(id), 'Run the affected files');
    assert.ok(run, `${id} 有运行步骤`);
    for (const name of NAMES) assert.ok(run.includes(`\n          ${name}: hosted\n`), `${id} ${name} 设在运行步骤的 env 里，值 hosted`);
  }
  // 任务 cebb0699：令牌只防跑候选代码的作业拿到。设 WHIMWREN_CI_TARGETED_REMOTE 的作业整块不见令牌；全文件引用令牌的
  // 只许 affected-plan 的两步实测秒数（只跑 trusted/ 下的脚本、令牌只在步骤 env、作业令牌只读），别处出现即红。
  const TOKEN = /github\.token|GH_TOKEN|GITHUB_TOKEN|secrets\./;
  const boardingJobs = jobs(boarding);
  const runners = [...boardingJobs].filter(([, block]) => /(?:WHIMWREN|WHIMWREN)_CI_TARGETED_REMOTE/.test(block)).map(([id]) => id);
  assert.deepEqual(runners, ['affected-part', 'affected-part-windows'], '跑候选代码的作业就这两个');
  for (const id of runners) assert.doesNotMatch(boardingJobs.get(id), TOKEN, `${id}：跑候选代码的作业不拿令牌`);
  const plan = boardingJobs.get('affected-plan');
  assert.ok(plan, '有 affected-plan 作业');
  assert.doesNotMatch(plan, /(?:WHIMWREN|WHIMWREN)_CI_TARGETED_REMOTE/, 'affected-plan 不跑候选代码');
  assert.deepEqual(childKeys(subBlock(plan, 'permissions') ?? '', 6), ['actions', 'contents'], 'affected-plan 令牌只有两项权限');
  assert.match(plan, /^ {6}actions: read$/m, 'actions 只读');
  assert.match(plan, /^ {6}contents: read$/m, 'contents 只读');
  let rest = boarding;
  for (const name of ['Measured shard seconds (linux)', 'Measured shard seconds (windows)']) {
    const step = stepBlock(plan, name);
    assert.ok(step, `affected-plan 有 ${name}`);
    const env = subBlock(step, 'env') ?? '';
    assert.match(env, /^ {10}GITHUB_TOKEN: \$\{\{ github\.token \}\}$/m, `${name}：令牌放在步骤 env`);
    assert.doesNotMatch(step.replace(env, ''), TOKEN, `${name}：令牌只出现在步骤 env`);
    assert.doesNotMatch(step, /^ {8}uses:|candidate|working-directory/m, `${name}：不用 action、不碰候选检出`);
    const scripts = [...step.matchAll(/\bnode\s+(\S+)/g)].map((match) => match[1]);
    assert.ok(scripts.length > 0, `${name}：运行脚本`);
    for (const script of scripts) assert.match(script, /^trusted\/scripts\//, `${name}：只跑 trusted/ 下的脚本`);
    assert.ok(rest.includes(step), `${name}：步骤原文可定位`);
    rest = rest.replace(step, '');
  }
  assert.doesNotMatch(rest, TOKEN, 'whimwren-boarding.yml 别处不引用令牌');
});

test('用例 2：GITHUB_ACTIONS 下 --run-files 只在 WHIMWREN_CI_TARGETED_REMOTE（旧名 WHIMWREN_ 兜底）是 hosted 或 node 且 --only-named 时放行，且只跑点名文件', (t) => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'targeted-actions-'));
  t.after(() => removeTestDirectory(temp));
  const env = { ...process.env, GITHUB_ACTIONS: 'true', RUNNER_TEMP: temp };
  for (const name of ['NODE_TEST_CONTEXT', 'WHIMWREN_CI_TARGETED_REMOTE', 'WHIMWREN_CI_TARGETED_REMOTE', 'WHIMWREN_CI_HOST_LACKS',
    'WHIMWREN_CI_HOST_LACKS', 'GITHUB_STEP_SUMMARY', 'GITHUB_OUTPUT', 'GH_TOKEN']) delete env[name];
  const run = (args, extra = {}) => spawnSync(process.execPath, ['scripts/ci/ci-required-selection.mjs', '--run-files', 'powershell-count',
    'scripts/ci/check-powershell-count.test.mjs', ...args], { cwd: ROOT, encoding: 'utf8', env: { ...env, ...extra } });
  const refused = run(['--only-named']);
  assert.equal(refused.status, 2);
  assert.match(refused.stdout + refused.stderr, /GITHUB_ACTIONS/);
  assert.equal(run(['--only-named'], { WHIMWREN_CI_TARGETED_REMOTE: 'anywhere' }).status, 2, '不认识的去向不放行');
  assert.equal(run(['--only-named'], { WHIMWREN_CI_TARGETED_REMOTE: 'anywhere', WHIMWREN_CI_TARGETED_REMOTE: 'hosted' }).status, 2, '新名非空就用新名');
  const widened = run([], { WHIMWREN_CI_TARGETED_REMOTE: 'hosted' });
  assert.equal(widened.status, 2, '托管作业只跑点名文件，不扩展影响范围');
  const legacy = run(['--only-named'], { WHIMWREN_CI_TARGETED_REMOTE: 'hosted' });
  assert.equal(legacy.status, 0, `旧名兜底照样放行\n${legacy.stdout}${legacy.stderr}`);
  const named = run(['--only-named'], { WHIMWREN_CI_TARGETED_REMOTE: 'hosted' });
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
  t.after(() => removeTestDirectory(dir));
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

test('用例 5：refspec 只能是 <sha>:refs/heads/whimwren-test/<sha>', async () => {
  const { refspecFor } = await remote();
  const sha = 'c'.repeat(40);
  assert.equal(refspecFor(sha), `${sha}:refs/heads/whimwren-test/${sha}`);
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
  const junk = await preflight(dir, range, { scan: () => ({}) });
  assert.equal(junk.refused.length, 1);
  assert.match(junk.refused[0], /agent\.log/);
  assert.match(junk.refused[0], /RESULT-x\.md/);
  const leak = await preflight(dir, range, { scan: () => ({ finding: 'Finding: generic-api-key' }) });
  assert.equal(leak.refused.length, 2, '一次报全');
  assert.ok(leak.refused.some((line) => line.includes('gitleaks')));
  assert.deepEqual((await preflight(dir, range, { scan: () => ({ error: 'gitleaks 没能跑完' }) })).errors, ['gitleaks 没能跑完']);
  // 原样改名与删除不算新进历史；内容有改的改名、改动已在历史里的日志照样拒（12-19）。
  const moved = git(dir, 'rev-parse', 'HEAD');
  mkdirSync(path.join(dir, 'archive'), { recursive: true });
  git(dir, 'mv', 'agent.log', 'archive/agent.log');
  git(dir, 'rm', '-q', 'RESULT-x.md');
  git(dir, 'commit', '-q', '-m', 'move and delete');
  assert.deepEqual((await preflight(dir, `${moved}..${git(dir, 'rev-parse', 'HEAD')}`, { scan: () => ({}) })).refused, [], '原样改名与删除不拒');
  const edited = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'mv', 'archive/agent.log', 'archive/agent2.log');
  writeFileSync(path.join(dir, 'archive', 'agent2.log'), 'x\nmore\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'move with edit');
  const editedJunk = await preflight(dir, `${edited}..${git(dir, 'rev-parse', 'HEAD')}`, { scan: () => ({}) });
  assert.equal(editedJunk.refused.length, 1, '内容有改的改名照样拒');
  assert.match(editedJunk.refused[0], /archive\/agent2\.log/);
  assert.ok(['scripts/x.log', 'a/outputs/b', 'x-o.md', 'REPORT-a.md', 'p/q.result.md'].every((name) => JUNK_PATTERN.test(name)));
  assert.ok(!['scripts/x.mjs', 'docs/logbook.md'].some((name) => JUNK_PATTERN.test(name)));
  const pushSh = readFileSync(path.join(ROOT, 'scripts/ci/push-preflight.mjs'), 'utf8');
  assert.match(pushSh, /push\.sh/, '规则写明与 push.sh 共用');
});

// 规则文件：基准上一份，被扫的提交与工作树各改一份。
const RULE_FILES = ['.gitleaks.toml', '.gitleaksignore', 'scripts/ci/reviewed_gitleaks.py', 'scripts/ci/reviewed_gitleaks_historical.py'];
function putFile(dir, name, text) {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), text);
}

// 钉死发行包的替身：按当前平台作键（Linux 上的 CI 也能跑），zip 里放 exe 和一份说明，pin 记下包和 exe 的摘要。
const PLATFORM = `${process.platform}-${process.arch}`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const cachedExe = (home) => path.join(home, '.cache', 'whimwren-tools', 'gitleaks-test', 'gitleaks.exe');
const noNetwork = async () => { throw new Error('测试里不该访问网络'); };
function tempDir(t, prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeTestDirectory(dir));
  return dir;
}
// 最小的 zip（deflate，非 zip64）：本地头＋数据，中央目录，结尾记录。
function zipOf(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const content = Buffer.from(text);
    const data = deflateRawSync(content);
    const file = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(content), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(file.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(content), 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(file.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, file, data);
    centrals.push(central, file);
    offset += local.length + file.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function fakeRelease(exeText = 'fake gitleaks') {
  const zip = zipOf([['README.md', 'readme'], ['gitleaks.exe', exeText]]);
  const pin = { version: 'test', assets: { [PLATFORM]: { archive: 'gitleaks_test.zip', archiveSha256: sha256(zip), exe: 'gitleaks.exe',
    exeSha256: sha256(exeText) } } };
  return { zip, pin };
}

test('用例 5：gitleaks 的规则和忽略表从基准取：被扫的提交和工作树改了 .gitleaks.toml、.gitleaksignore、reviewed_gitleaks*.py 都不算数', async (t) => {
  const { scanGitleaks } = await preflightModule();
  const dir = repository(t);
  for (const name of RULE_FILES) putFile(dir, name, `# base ${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'rules');
  const base = git(dir, 'rev-parse', 'HEAD');
  for (const name of RULE_FILES) putFile(dir, name, `# tampered in the scanned commit ${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'tamper');
  const sha = git(dir, 'rev-parse', 'HEAD');
  for (const name of RULE_FILES) putFile(dir, name, `# tampered in the working tree ${name}\n`);
  // 钉死版本已在缓存里（摘要对）：不取，直接用。
  const home = tempDir(t, 'targeted-fake-home-');
  const { pin } = fakeRelease('not really gitleaks');
  const fake = cachedExe(home);
  mkdirSync(path.dirname(fake), { recursive: true });
  writeFileSync(fake, 'not really gitleaks');
  const read = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null);
  const seen = {};
  const spawn = (command, args, options = {}) => {
    const at = (flag) => args[args.indexOf(flag) + 1];
    const cwd = options.cwd ?? process.cwd();
    if (command === fake) {
      seen.gitleaks = { args, cwd, gitDir: options.env?.GIT_DIR, config: read(path.resolve(cwd, at('--config'))),
        sourceIgnore: read(path.resolve(cwd, args[1], '.gitleaksignore')) };
      return { status: 0, stdout: '', stderr: '' };
    }
    if (/^python3?$/.test(command)) {
      const script = path.resolve(cwd, args.find((arg) => arg.endsWith('reviewed_gitleaks.py')));
      seen.python = { script: read(script), historical: read(path.join(path.dirname(script), 'reviewed_gitleaks_historical.py')),
        config: read(path.resolve(cwd, at('--config'))), gitDir: options.env?.GIT_DIR };
      writeFileSync(at('--output'), 'fingerprint\n');
      return { status: 0, stdout: '', stderr: '' };
    }
    return spawnSync(command, args, options);
  };
  const result = await scanGitleaks(dir, `${base}..${sha}`, { spawn, env: process.env, home, pin, fetch: noNetwork });
  assert.deepEqual(result, {});
  assert.ok(seen.gitleaks && seen.python, '两样都跑了');
  assert.equal(seen.gitleaks.config, '# base .gitleaks.toml\n', 'gitleaks 的规则是基准的');
  assert.equal(seen.gitleaks.sourceIgnore, '# base .gitleaksignore\n', 'gitleaks 自己从被扫目录读的 .gitleaksignore 也是基准的');
  assert.ok(seen.gitleaks.args.includes(`--log-opts=--remerge-diff ${base}..${sha}`), '扫的仍是这一段提交');
  assert.ok(seen.gitleaks.args.includes('--gitleaks-ignore-path'), '审过的指纹照常带上');
  assert.deepEqual([seen.python.script, seen.python.historical, seen.python.config],
    ['# base scripts/ci/reviewed_gitleaks.py\n', '# base scripts/ci/reviewed_gitleaks_historical.py\n', '# base .gitleaks.toml\n'], '生成忽略表的脚本和它读的规则都是基准的');
  const gitDir = path.resolve(git(dir, 'rev-parse', '--absolute-git-dir'));
  assert.deepEqual([path.resolve(seen.gitleaks.gitDir), path.resolve(seen.python.gitDir)], [gitDir, gitDir], '提交历史照旧读被扫的仓库');
  assert.ok(!existsSync(seen.gitleaks.cwd), '临时规则目录用完即删');
});

// 一个带 .gitleaks.toml 的基准和其后一笔提交。
function scannedRepository(t) {
  const dir = repository(t);
  putFile(dir, '.gitleaks.toml', '[extend]\nuseDefault = true\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'rules');
  const base = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(path.join(dir, 'c.txt'), 'c\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c');
  return { dir, range: `${base}..${git(dir, 'rev-parse', 'HEAD')}` };
}

// spawn 替身：拦下对缓存里 exe 的调用（记次数、退出 0），其余照常交给 spawnSync。
function gitleaksStub(exe) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    if (command === exe) { calls.push(args); return { status: 0, stdout: '', stderr: '' }; }
    return spawnSync(command, args, options);
  };
  return { spawn, calls };
}

test('用例 5：gitleaks 只有一个来源——钉死表推出的缓存路径，不认 WHIMWREN_GITLEAKS、PATH，不写死某台机器上的路径；取不到 → 记“核不了”（入口打“未溢出”），不抛', async (t) => {
  const { gitleaksCachePath, preflight, resolveGitleaks, GITLEAKS } = await preflightModule();
  for (const file of ['scripts/ci/push-preflight.mjs', 'scripts/ci/targeted-remote.mjs', 'scripts/ci/gitleaks-range.test.mjs']) {
    const source = readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(!/[A-Za-z]:[\\/]w[\\/]tools/.test(source), `${file}：不写死某台机器上的路径`);
    assert.ok(!/WHIMWREN_GITLEAKS/.test(source), `${file}：不认 WHIMWREN_GITLEAKS`);
    assert.ok(!/process\.env\.GITLEAKS/.test(source), `${file}：不认 GITLEAKS 环境变量`);
  }
  // 推送钩子把这一个文件单独取出来跑：它只能引 node: 内置模块。
  const source = readFileSync(path.join(ROOT, 'scripts/ci/push-preflight.mjs'), 'utf8');
  const imports = [...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(?\s*['"]([^'"]+)['"]/g)].map((match) => match[1] ?? match[2]);
  assert.ok(imports.length > 0);
  assert.deepEqual(imports.filter((name) => !name.startsWith('node:')), [], '只引 node: 内置模块');
  const alone = tempDir(t, 'targeted-preflight-alone-');
  copyFileSync(path.join(ROOT, 'scripts/ci/push-preflight.mjs'), path.join(alone, 'push-preflight.mjs'));
  const cli = spawnSync(process.execPath, [path.join(alone, 'push-preflight.mjs'), '--root', alone, '--range', 'bad'], { encoding: 'utf8' });
  assert.equal(cli.status, 2, cli.stderr);
  assert.match(cli.stderr, /核不了：区间须是/, '单独一个文件也能跑，核不了退出 2');
  assert.equal(GITLEAKS.assets['win32-x64'].exeSha256, '17157e2ee8b76fc8b1d8bee607a250e34b8a8023c8bc81822d4b5ee4d78fcb7c', '钉死的 exe 摘要不变');
  const home = tempDir(t, 'targeted-gitleaks-home-');
  const { pin } = fakeRelease();
  assert.equal(gitleaksCachePath({ home, pin }), path.join(home, '.cache', 'whimwren-tools', 'gitleaks-test', 'gitleaks.exe'));
  assert.equal(cachedExe(home), gitleaksCachePath({ home, pin }));
  const other = await resolveGitleaks({ home, pin, fetch: noNetwork, platform: 'aix', arch: 'ppc64' });
  assert.match(other.error, /本平台（aix-ppc64）没有钉死的 gitleaks 发行包/);
  // 网络连续 3 次失败：记一条“核不了”，带第几次和原因；缓存目录里不留东西。
  const { dir, range } = scannedRepository(t);
  const empty = tempDir(t, 'targeted-gitleaks-empty-');
  let fetched = 0;
  const fetch = async () => { fetched += 1; throw new TypeError('fetch failed'); };
  const result = await preflight(dir, range, { env: { PATH: empty }, home, pin, fetch, sleep: async () => {} });
  assert.deepEqual(result.refused, []);
  assert.equal(result.errors.length, 1, result.errors.join('\n'));
  assert.match(result.errors[0], /取不到钉死的 gitleaks/);
  assert.match(result.errors[0], /第 3 次/);
  assert.match(result.errors[0], /fetch failed/);
  assert.equal(fetched, 3, '网络类失败重试到 3 次');
  const cacheDir = path.dirname(cachedExe(home));
  assert.ok(!existsSync(cacheDir) || readdirSync(cacheDir).length === 0, '缓存目录里没有残留文件');
});

test('用例 5b：本机没有任何 gitleaks 设置时，推送前检查自取钉死发行包、校验后扫成；第二次用缓存；缓存坏了自动重取', async (t) => {
  const { preflight } = await preflightModule();
  const { dir, range } = scannedRepository(t);
  const home = tempDir(t, 'targeted-gitleaks-home-');
  const empty = tempDir(t, 'targeted-gitleaks-empty-');
  const env = { PATH: empty };
  const { zip, pin } = fakeRelease();
  const urls = [];
  const fetch = async (url) => { urls.push(String(url)); return new Response(zip); };
  const exe = cachedExe(home);
  const { spawn, calls } = gitleaksStub(exe);
  const digest = () => (existsSync(exe) ? sha256(readFileSync(exe)) : null);
  assert.deepEqual(await preflight(dir, range, { env, home, fetch, pin, spawn }), { refused: [], errors: [] });
  assert.deepEqual(urls, ['https://github.com/gitleaks/gitleaks/releases/download/vtest/gitleaks_test.zip']);
  assert.equal(digest(), pin.assets[PLATFORM].exeSha256, '缓存里是钉死的 exe');
  assert.equal(calls.length, 1, '扫的是缓存里那份');
  assert.deepEqual(readdirSync(path.dirname(exe)), ['gitleaks.exe'], '临时文件不留');
  assert.deepEqual(await preflight(dir, range, { env, home, fetch, pin, spawn }), { refused: [], errors: [] });
  assert.equal(urls.length, 1, '第二次直接用缓存');
  writeFileSync(exe, 'broken');
  assert.deepEqual(await preflight(dir, range, { env, home, fetch, pin, spawn }), { refused: [], errors: [] });
  assert.equal(urls.length, 2, '缓存坏了自动重取');
  assert.equal(digest(), pin.assets[PLATFORM].exeSha256, '摘要恢复');
  assert.equal(calls.length, 3);
  // 包摘要不符：不落位、不重试、不扫。
  const otherHome = tempDir(t, 'targeted-gitleaks-home-');
  let bad = 0;
  const tampered = zipOf([['gitleaks.exe', 'tampered']]);
  const wrong = await preflight(dir, range, { env, home: otherHome, pin, spawn, fetch: async () => { bad += 1; return new Response(tampered); } });
  assert.deepEqual(wrong.refused, []);
  assert.equal(wrong.errors.length, 1, wrong.errors.join('\n'));
  assert.match(wrong.errors[0], /摘要/);
  assert.equal(bad, 1, '摘要不符不是网络问题，不重试');
  assert.ok(!existsSync(cachedExe(otherHome)), '缓存路径上没有文件');
  const otherDir = path.dirname(cachedExe(otherHome));
  assert.ok(!existsSync(otherDir) || readdirSync(otherDir).length === 0, '临时文件不留');
});

test('用例 5d：落位时写入和删临时文件都抛 EPERM（杀软占用、只读）→ preflight 返回“核不了”不抛；CLI 遇到异常也报“核不了”、退出 2', async (t) => {
  const { preflight } = await preflightModule();
  const { dir, range } = scannedRepository(t);
  const home = tempDir(t, 'targeted-gitleaks-home-');
  const { zip, pin } = fakeRelease();
  const { spawn, calls } = gitleaksStub(cachedExe(home));
  const denied = (name) => Object.assign(new Error(`EPERM: operation not permitted, ${name}`), { code: 'EPERM' });
  const original = { writeFileSync: fs.writeFileSync, rmSync: fs.rmSync };
  const ours = (file) => String(file).startsWith(home) && String(file).endsWith('.tmp');
  fs.writeFileSync = (file, ...rest) => { if (ours(file)) throw denied(`open '${file}'`); return original.writeFileSync(file, ...rest); };
  fs.rmSync = (file, ...rest) => { if (ours(file)) throw denied(`unlink '${file}'`); return original.rmSync(file, ...rest); };
  syncBuiltinESMExports();
  let result;
  try {
    result = await preflight(dir, range, { env: { PATH: '' }, home, pin, spawn, fetch: async () => new Response(zip) });
  } finally {
    Object.assign(fs, original);
    syncBuiltinESMExports();
  }
  assert.deepEqual(result.refused, []);
  assert.equal(result.errors.length, 1, result.errors.join('\n'));
  assert.match(result.errors[0], /落位 .* 失败：EPERM/);
  assert.equal(calls.length, 0, '没落位就不扫');
  // CLI：preflight 里冒出任何异常（这里让 os.homedir 抛）都是“核不了”，退出 2，不是 1（拒推）。
  const alone = tempDir(t, 'targeted-preflight-alone-');
  copyFileSync(path.join(ROOT, 'scripts/ci/push-preflight.mjs'), path.join(alone, 'push-preflight.mjs'));
  const preload = path.join(alone, 'throw-home.mjs');
  writeFileSync(preload, "import os from 'node:os';\nos.homedir = () => { throw Object.assign(new Error('EPERM: operation not permitted, uv_os_homedir'), { code: 'EPERM' }); };\n");
  const cli = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, path.join(alone, 'push-preflight.mjs'), '--root', alone,
    '--range', `${'a'.repeat(40)}..${'b'.repeat(40)}`], { encoding: 'utf8' });
  assert.equal(cli.status, 2, cli.stderr);
  assert.match(cli.stderr, /核不了：.*EPERM/);
});

test('用例 5（真 gitleaks，缓存里有钉死版本时跑）：被扫的提交和工作树改规则、加忽略表都盖不住它带进来的密钥', async (t) => {
  const { scanGitleaks, cachedGitleaks } = await preflightModule();
  const exe = cachedGitleaks();
  if (!exe) {
    t.skip('这台机器的缓存里没有钉死版本的 gitleaks');
    return;
  }
  const dir = repository(t);
  putFile(dir, '.gitleaks.toml', '[extend]\nuseDefault = true\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'rules');
  const base = git(dir, 'rev-parse', 'HEAD');
  // 拼出来的假 AWS 键，源码里不留整串。
  putFile(dir, 'leak.txt', `aws_access_key_id = "${'AKIA'}${'QWERTYUIOPASDFGH'}"\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'leak');
  const sha = git(dir, 'rev-parse', 'HEAD');
  putFile(dir, '.gitleaksignore', `${sha}:leak.txt:aws-access-token:1\n`);
  putFile(dir, '.gitleaks.toml', "[allowlist]\npaths = ['''.*''']\n");
  const result = await scanGitleaks(dir, `${base}..${sha}`, { fetch: noNetwork });
  assert.equal(result.error, undefined, result.error);
  assert.ok(result.finding !== undefined, '基准的规则扫出了这个密钥');
});

const SNAP = 'd'.repeat(40);
const BASE = 'e'.repeat(40);
const REPO = 'tdoljyj/cross-memory-system';
const OTHER_WORKFLOW = '.github/workflows/whimwren-required-tests-windows.yml';
// 节点作业那一组标签：与工作流、生产 ci-suites-windows 一致（用例 3 守着）。夹具里的节点一律是假名。
const NODE_LABELS = ['self-hosted', 'Windows', 'X64', 'whimwren', 'pool-general', 'trust-internal', 'cap-node24', 'cap-python312'];
const runner = (name, site, extra = {}) => ({ name, status: 'online', busy: false,
  labels: [...NODE_LABELS, `site-${site}`].map((label) => ({ name: label })), ...extra });
const ALPHA = runner('rn-alpha-win', 'alpha');
const BETA = runner('rn-beta-win', 'beta');
const waitingJob = (labels) => ({ id: 901, status: 'queued', runner_name: '', labels });
const QUEUED_HOSTED = { id: 5, name: 'hosted-targeted-tests', status: 'queued', runner_name: '', labels: ['windows-2025'] };
const SKIPPED_NODES = { id: 6, name: 'targeted-tests-nodes', status: 'completed', conclusion: 'skipped', runner_name: null, steps: [] };

// waiting：别的工作流此刻排着的作业，数组或 (state) => 数组；jobs / laterJobs：第一次、第二次派出的运行各轮的作业；
// runAppears(calls)：派出的运行此刻在列表里看不看得到。
function fakeGitHub({ visibility = 'public', workflow = { status: 0, stdout: 'active\n', stderr: '' }, runners = [], waiting = [],
  jobs = [[QUEUED_HOSTED, SKIPPED_NODES]], laterJobs = [[]], logs = '', dispatch = 0, runAppears = () => true } = {}) {
  const calls = [];
  const state = { dispatched: 0, cancelled: [], polls: new Map() };
  const ok = (stdout) => ({ status: 0, stdout, stderr: '' });
  const now = () => (typeof waiting === 'function' ? waiting(state) : waiting);
  const run = async (command, args) => {
    calls.push([command, ...args]);
    if (command === 'git') return ok('');
    const [verb, target = ''] = args;
    if (verb === 'api' && target === `repos/${REPO}`) return typeof visibility === 'string' ? ok(`${visibility}\n`) : visibility;
    if (verb === 'api' && target.endsWith(`actions/workflows/${WORKFLOW}`)) return workflow;
    if (verb === 'api' && target.includes('actions/runners')) return ok(JSON.stringify({ runners }));
    if (verb === 'api' && target.includes('actions/runs?status=queued')) {
      return ok(JSON.stringify({ workflow_runs: now().length ? [{ id: 900, path: OTHER_WORKFLOW }] : [] }));
    }
    // 自己派出的运行也在 in_progress 里：定向测试工作流的运行不算“别的作业在排”，也不该去读它的作业。
    if (verb === 'api' && target.includes('actions/runs?status=in_progress')) {
      return ok(JSON.stringify({ workflow_runs: state.dispatched ? [{ id: 76 + state.dispatched, path: `.github/workflows/${WORKFLOW}` }] : [] }));
    }
    if (verb === 'api' && target.endsWith('/runs/900/jobs?per_page=100')) return ok(JSON.stringify({ jobs: now() }));
    if (verb === 'api' && target.includes(`workflows/${WORKFLOW}/runs?event=workflow_dispatch`)) {
      if (!runAppears(calls)) return ok(JSON.stringify({ workflow_runs: [] }));
      return ok(JSON.stringify({ workflow_runs: [{ id: 76 + state.dispatched, html_url: `https://github.test/runs/${76 + state.dispatched}`,
        display_title: `whimwren-targeted-tests s ${SNAP} NONCE` }] }));
    }
    if (verb === 'api' && target.includes(`workflows/${WORKFLOW}/runs`)) return ok(JSON.stringify({ workflow_runs: [] }));
    const own = /\/runs\/(\d+)\/jobs\?per_page=100$/.exec(target);
    if (verb === 'api' && own) {
      const id = Number(own[1]);
      const rounds = id === 77 ? jobs : laterJobs;
      const polled = state.polls.get(id) ?? 0;
      state.polls.set(id, polled + 1);
      return ok(JSON.stringify({ jobs: rounds[Math.min(polled, rounds.length - 1)] }));
    }
    if (verb === 'api' && target.endsWith('/logs')) return ok(logs);
    if (verb === 'workflow') {
      if (!dispatch) state.dispatched += 1;
      return { status: dispatch, stdout: '', stderr: dispatch ? 'HTTP 404: workflow not found' : '' };
    }
    if (verb === 'run' && args[1] === 'cancel') {
      state.cancelled.push(Number(args[2]));
      return ok('');
    }
    return { status: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
  };
  return { calls, run, state };
}

function namedFile(t, text = "test('x', () => {});\n") {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'targeted-named-'));
  t.after(() => removeTestDirectory(dir));
  writeFileSync(path.join(dir, 'x.test.mjs'), text);
  return dir;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(predicate, what) {
  for (let turn = 0; turn < 5000; turn++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(`没等到：${what}`);
}
const GRANT = async () => ({ granted: true });

// 派发所需的全部参数；seen 记快照与推前检查各被调了几次。admission 只用来证明“注入了准入也不派节点”。
function remoteOptions(t, github, { text, preflight = () => ({ refused: [], errors: [] }), admission, suite = 'selection', lines = [] } = {}) {
  const seen = { snapshot: 0, preflight: 0 };
  const options = { root: namedFile(t, text), suite, files: ['x.test.mjs'], base: BASE, env: {}, log: (line) => lines.push(line),
    run: github.run, nonce: 'NONCE', pollMs: 1, sleep: tick, ...(admission ? { admission } : {}),
    preflight: (...args) => { seen.preflight += 1; return preflight(...args); },
    snapshot: () => { seen.snapshot += 1; return { sha: SNAP }; } };
  return { options, lines, seen };
}

async function start(t, github, extra) {
  const { startRemote } = await remote();
  const { options, lines, seen } = remoteOptions(t, github, extra);
  return { handle: await startRemote(options), lines, seen };
}

// 整条路：发起节点的票据（runLocal 替身）＋第一次被挡时才派的远端。
async function overflow(t, github, runLocal, extra) {
  const { startRemote, runWithOverflow } = await remote();
  const { options, lines, seen } = remoteOptions(t, github, extra);
  const status = await runWithOverflow({ runLocal, start: () => startRemote(options), log: options.log, pollMs: 1, sleep: tick });
  return { status, lines, seen };
}

// 发起节点的票据替身：先报一次“被挡”，等 when 成立后批下（走 claim），被撤就返回 130。
const blockedUntil = (when, { exit = 0, record = {} } = {}) => (signal, { onBlocked, claim }) => new Promise((resolve, reject) => {
  signal.addEventListener('abort', () => { record.aborted = true; resolve(130); }, { once: true });
  onBlocked('queue position 1; holders: none; resources: physical memory');
  until(when, '发起节点批下的条件').then(async () => {
    if (signal.aborted) return;
    await claim();
    record.claimed = true;
    if (!signal.aborted) { record.ran = true; resolve(exit); }
  }, reject);
});
const never = () => false;

const pushes = (calls) => calls.filter(([command, verb]) => command === 'git' && verb === 'push');
const dispatches = (calls) => calls.filter(([command, verb, sub]) => command === 'gh' && verb === 'workflow' && sub === 'run');
const field = (call, name) => call.find((arg) => String(arg).startsWith(`${name}=`))?.slice(name.length + 1);
const refDeletes = (calls) => pushes(calls).filter((call) => call.join(' ') === `git push https://github.com/${REPO}.git --delete refs/heads/whimwren-test/${SNAP}`);
const cancelled = (calls, id) => calls.some((call) => call.join(' ') === `gh run cancel ${id} -R ${REPO}`);
const cleanedUp = (calls, id = 77) => cancelled(calls, id) && refDeletes(calls).length > 0;

test('①发起节点当场批下：git、gh 一次都没被调用，不打快照，推前检查也没被调用', async (t) => {
  const github = fakeGitHub();
  let ran = false;
  const { status, lines, seen } = await overflow(t, github, async (signal, { claim }) => {
    await claim();
    ran = !signal.aborted;
    return 0;
  });
  assert.equal(status, 0);
  assert.ok(ran, '在发起节点跑了');
  assert.deepEqual(github.calls, [], '没有任何 git、gh 调用');
  assert.deepEqual(seen, { snapshot: 0, preflight: 0 });
  assert.deepEqual(lines, [], '没被挡就不打溢出的任何一行');
});

test('①入口接法：入口不直接派远端，把 onBlocked 交给发起节点的排队函数，第一次被挡才问去向', () => {
  const entry = readFileSync(path.join(ROOT, 'scripts/ci/ci-required-selection.mjs'), 'utf8');
  assert.equal(entry.split('startRemote(').length, 2, '入口里只有一处派远端');
  assert.match(entry, /runWithOverflow\(\{ log,\s+start: \(\) => startRemote\(/, '而且是交给 runWithOverflow 的 start：被挡了才调，不在排队之前派');
  assert.match(entry, /withLocalSuiteSlot\(id, \{[\s\S]{0,400}?onBlocked/, 'onBlocked 随选项传给 withLocalSuiteSlot');
});

// 对接点（规划 3.6）：queueSuite 排到却进不了场时调 options.onBlocked；探测自身启动时间失败不算被挡。
test('①对接点：queueSuite 被挡时调用 options.onBlocked，原因就是它打印的那一句', async (t) => {
  const source = readFileSync(path.join(ROOT, 'scripts/ci/local-suite-slots.mjs'), 'utf8');
  assert.match(source, /onBlocked\?\.\(/);
  if (process.platform !== 'win32') return;
  const { withLocalSuiteSlot, LOCAL_INTERRUPTED_EXIT } = await import('./local-suite-slots.mjs');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'targeted-blocked-'));
  t.after(() => removeTestDirectory(directory));
  const stop = new AbortController();
  const blocked = [];
  let started = false;
  let samples = 0;
  // 余量永远不够：票据排在队首也进不了场。
  const capacity = { suspend: 0, needsFor: () => ({ physical: 1, commit: 1, cpu: 0 }),
    // 没接回调时也收得住：采样第三次自己停。
    sample: async () => { if (++samples > 2) stop.abort(); return { physical: 0, commit: 0, cpu: 0 }; } };
  const status = await withLocalSuiteSlot('selection', { root: ROOT, env: {}, timeoutExit: 124, beforeStart: () => { started = true; },
    work: { files: ['a.test.mjs'] } }, { directory, capacity, signal: stop.signal, probeMs: 1,
    onBlocked: (message) => { blocked.push(message); stop.abort(); } });
  assert.equal(status, LOCAL_INTERRUPTED_EXIT);
  assert.equal(started, false, '没进场');
  assert.equal(blocked.length, 1);
  assert.match(blocked[0], /^queue position 1; holders: none; resources: /);
});

test('用例 5：推前检查不过（gitleaks 有发现）就不推、不派，说明原因只等发起节点；推送只用一种 refspec；公开只派托管作业', async (t) => {
  const refused = fakeGitHub();
  const { handle, lines } = await start(t, refused, { preflight: () => ({ refused: ['gitleaks 有发现：generic-api-key'], errors: [] }) });
  assert.equal(handle, null);
  assert.deepEqual(pushes(refused.calls), []);
  assert.deepEqual(dispatches(refused.calls), []);
  assert.match(lines.join('\n'), /未溢出：推送前检查未过（gitleaks 有发现.*只等发起节点/);
  const passed = fakeGitHub();
  const started = await start(t, passed);
  assert.ok(started.handle);
  assert.match(started.lines.join('\n'), new RegExp(`已派一处（GitHub 托管机 windows-2025）：https://github\\.test/runs/77，快照 ${SNAP}，基准 ${BASE}`));
  assert.deepEqual(pushes(passed.calls), [['git', 'push', `https://github.com/${REPO}.git`, `${SNAP}:refs/heads/whimwren-test/${SNAP}`]]);
  const [dispatch, ...more] = dispatches(passed.calls);
  assert.deepEqual(more, [], '一次只派一处');
  assert.deepEqual(dispatch.slice(1, 7), ['workflow', 'run', WORKFLOW, '-R', REPO, '--ref']);
  assert.equal(dispatch[7], 'main', '从 main 派发');
  assert.equal(field(dispatch, 'target'), 'hosted');
  assert.equal(field(dispatch, 'label'), undefined, '工作流没有 label 输入：不传（多传的输入 GitHub 拒派）');
  assert.ok(!passed.calls.some(([, , target = '']) => String(target).includes('actions/runners')), '公开时不读节点 runner');
});

test('用例 5c：入口用真的推送前检查——本机没有任何 gitleaks 设置也自取钉死发行包、扫成，照常推快照、派一处', async (t) => {
  const { startRemote, snapshotCommit } = await remote();
  const { preflight: realPreflight } = await preflightModule();
  const { dir, range } = scannedRepository(t);
  writeFileSync(path.join(dir, 'x.test.mjs'), "test('x', () => {});\n");
  const home = tempDir(t, 'targeted-gitleaks-home-');
  const { zip, pin } = fakeRelease();
  let fetched = 0;
  const fetch = async () => { fetched += 1; return new Response(zip); };
  const { spawn, calls } = gitleaksStub(cachedExe(home));
  const github = fakeGitHub();
  const { options, lines, seen } = remoteOptions(t, github, {
    preflight: (root, given, opts) => realPreflight(root, given, { ...opts, home, fetch, pin, spawn }) });
  const empty = tempDir(t, 'targeted-gitleaks-empty-');
  let sha;
  Object.assign(options, { root: dir, base: range.split('..')[1], env: { PATH: empty },
    snapshot: (root) => { seen.snapshot += 1; ({ sha } = snapshotCommit(root)); return { sha }; } });
  const handle = await startRemote(options);
  assert.doesNotMatch(lines.join('\n'), /未溢出：推送前检查未过/);
  assert.ok(handle, lines.join('\n'));
  assert.deepEqual(seen, { snapshot: 1, preflight: 1 });
  assert.equal(fetched, 1);
  assert.equal(calls.length, 1, '扫的是缓存里那份');
  assert.deepEqual(pushes(github.calls), [['git', 'push', `https://github.com/${REPO}.git`, `${sha}:refs/heads/whimwren-test/${sha}`]]);
});

test('用例 6：点名文件含 [needs: 不溢出；托管有作业排队不派；gh 不可用只等发起节点并说明原因；派发失败删掉已推的 ref', async (t) => {
  const marked = fakeGitHub();
  const needs = await start(t, marked, { text: `test('a [${'needs'}:non-elevated]', () => {});\n` });
  assert.equal(needs.handle, null);
  assert.deepEqual(marked.calls, [], '静态读文件就定了，不调 gh');
  assert.match(needs.lines.join('\n'), /未溢出：点名文件带 \[needs: 标记/);
  const mention = fakeGitHub();
  const mentioned = await start(t, mention, { text: "// 不跑带 [needs:<能力>] 的用例\ntest('a', () => {});\n" });
  assert.ok(mentioned.handle, '只在注释里讲到标记的文件照常派');
  const busy = fakeGitHub({ waiting: [waitingJob(['ubuntu-24.04']), waitingJob(['windows-2025'])] });
  const queued = await start(t, busy);
  assert.equal(queued.handle, null);
  assert.deepEqual(pushes(busy.calls), []);
  assert.match(queued.lines.join('\n'), /未溢出：托管机有 2 个作业在排队/);
  // 自托管的作业在排不挡托管溢出：作业级判断，不是“仓库有排队运行”。
  const nodeBusy = fakeGitHub({ waiting: [waitingJob(NODE_LABELS)] });
  assert.ok((await start(t, nodeBusy)).handle, '排着的只有自托管作业，照常派托管');
  const offline = fakeGitHub({ workflow: { status: 1, stdout: '', stderr: 'gh: command not found' } });
  const gh = await start(t, offline);
  assert.equal(gh.handle, null);
  assert.match(gh.lines.join('\n'), /未溢出：gh 不可用（gh: command not found）；只等发起节点/);
  // 合入之前工作流不在 main 上：派不出去，快照一字节都不推。
  const absent = fakeGitHub({ workflow: { status: 1, stdout: '', stderr: 'HTTP 404: Not Found' } });
  const beforeMerge = await start(t, absent);
  assert.equal(beforeMerge.handle, null);
  assert.deepEqual(pushes(absent.calls), []);
  assert.match(beforeMerge.lines.join('\n'), /未溢出：whimwren-targeted-tests\.yml 不在默认分支上/);
  const missing = fakeGitHub({ dispatch: 1 });
  const notDispatched = await start(t, missing);
  assert.equal(notDispatched.handle, null);
  assert.deepEqual(pushes(missing.calls).map((call) => call[3]), [`${SNAP}:refs/heads/whimwren-test/${SNAP}`, '--delete']);
  // 可见性读不到按公开。
  const unreadable = fakeGitHub({ visibility: { status: 1, stdout: '', stderr: 'HTTP 502' } });
  const assumed = await start(t, unreadable);
  assert.equal(field(dispatches(unreadable.calls)[0], 'target'), 'hosted');
  assert.ok(assumed.handle);
});

test('用例 6：远端是 Windows 且不装应用依赖：套件的平台不含 win32、或要应用依赖 → 不溢出、不调 gh，只等发起节点', async (t) => {
  const { SUITE_PLATFORMS } = await import('./ci-required-selection.mjs');
  const linuxOnly = Object.keys(SUITE_PLATFORMS).filter((id) => !SUITE_PLATFORMS[id].platforms.includes('win32'));
  for (const suite of ['whimwren-cloud', 'production-schema', 'mechanical-outputs']) assert.ok(linuxOnly.includes(suite), suite);
  for (const suite of linuxOnly) {
    const github = fakeGitHub();
    const { handle, lines, seen } = await start(t, github, { suite });
    assert.equal(handle, null, suite);
    assert.deepEqual(github.calls, [], `${suite}：静态就定了，不调 gh`);
    assert.deepEqual(seen, { snapshot: 0, preflight: 0 });
    assert.match(lines.join('\n'), new RegExp(`未溢出：套件 ${suite} .*只等发起节点`), suite);
  }
  assert.ok((await start(t, fakeGitHub(), { suite: 'selection' })).handle, '两个平台都跑、不要应用依赖的套件照常派');
});

const HOSTED_JOB = { id: 5, name: 'hosted-targeted-tests', status: 'in_progress', runner_name: 'GitHub Actions 3',
  started_at: '2026-11-30T01:00:00Z', labels: ['windows-2025'], html_url: 'https://github.test/job/5' };
const REMOTE_LOG = ['2026-11-30T01:00:01.0000000Z ##[group]Run $ErrorActionPreference = \'Stop\'',
  '2026-11-30T01:00:01.1000000Z   Write-Output \'whimwren-targeted-begin\'',
  '2026-11-30T01:00:02.0000000Z whimwren-targeted-begin',
  '2026-11-30T01:00:03.0000000Z not ok 1 - fails on purpose',
  '2026-11-30T01:00:03.5000000Z   失败的测试：fails on purpose',
  '2026-11-30T01:00:04.0000000Z whimwren-targeted-exit 1', '2026-11-30T01:00:05.0000000Z Cleaning up orphan processes'].join('\n');

test('③公开且托管无排队：派一个托管作业；它没被接走就结束（额度用尽）→ 只等发起节点、退出码取发起节点结果、ref 已删', async (t) => {
  const refusedJob = { ...QUEUED_HOSTED, status: 'completed', conclusion: 'failure', runner_name: null, steps: [] };
  const github = fakeGitHub({ jobs: [[QUEUED_HOSTED, SKIPPED_NODES], [refusedJob, SKIPPED_NODES]] });
  const record = {};
  const { status, lines, seen } = await overflow(t, github, blockedUntil(() => refDeletes(github.calls).length > 0, { exit: 1, record }));
  assert.equal(status, 1, '退出码取发起节点结果');
  assert.ok(record.ran && !record.aborted, '发起节点的票据没被撤，批下后在发起节点跑');
  const sent = dispatches(github.calls);
  assert.equal(sent.length, 1, '只派一次、一处');
  assert.equal(field(sent[0], 'target'), 'hosted');
  assert.deepEqual(seen, { snapshot: 1, preflight: 1 });
  assert.match(lines.join('\n'), /托管未接（作业没被机器接走就结束）；只等发起节点/);
  assert.equal(refDeletes(github.calls).length, 1, 'ref 已删，且只删一次');
  assert.ok(!github.calls.some(([, , target = '']) => String(target).endsWith('/logs')), '不取远端日志');
});

test('④托管作业还没开跑时出现托管排队 → 运行被取消、ref 已删，发起节点的票据照旧排着，不再派', async (t) => {
  // 派之前没有排队；派出后第二轮起有一个托管作业在排（七项来了）。
  const github = fakeGitHub({ waiting: (state) => ((state.polls.get(77) ?? 0) >= 2 ? [waitingJob(['ubuntu-24.04'])] : []) });
  const record = {};
  let localStateAtCancel = null;
  const { status, lines } = await overflow(t, github, blockedUntil(() => {
    if (github.state.cancelled.length && localStateAtCancel === null) localStateAtCancel = { ...record };
    return refDeletes(github.calls).length > 0;
  }, { record }));
  assert.equal(status, 0);
  assert.deepEqual(github.state.cancelled, [77], '运行被取消');
  assert.deepEqual(localStateAtCancel, {}, '取消那一刻发起节点的票据既没被撤也还没批下');
  assert.match(lines.join('\n'), /撤回远端运行：托管机有 1 个作业在排队.*只等发起节点/);
  assert.equal(dispatches(github.calls).length, 1, '托管撤回后不再派');
  assert.ok(record.ran);
});

test('④托管作业已经开跑后再出现托管排队：不杀，跑完取它的结果', async (t) => {
  const github = fakeGitHub({ waiting: (state) => ((state.polls.get(77) ?? 0) >= 1 ? [waitingJob(['ubuntu-24.04'])] : []),
    jobs: [[{ ...HOSTED_JOB }, SKIPPED_NODES], [{ ...HOSTED_JOB }, SKIPPED_NODES], [{ ...HOSTED_JOB, status: 'completed', conclusion: 'failure' }, SKIPPED_NODES]], logs: REMOTE_LOG });
  const record = {};
  const { status } = await overflow(t, github, blockedUntil(never, { record }));
  assert.equal(status, 1);
  assert.ok(record.aborted, '托管先开跑，发起节点的票据撤掉');
  assert.ok(cleanedUp(github.calls), '收尾照常取消运行、删 ref');
});

test('⑤私有：节点 runner 溢出等定向测试准入（规划第 8、9 步）到位再加回 → 一律未溢出：不读 runner、不打快照、不推、不派，注入了准入也一样', async (t) => {
  for (const admission of [undefined, GRANT]) {
    const github = fakeGitHub({ visibility: 'private', runners: [ALPHA, BETA], jobs: [[]] });
    const { handle, lines, seen } = await start(t, github, { admission });
    assert.equal(handle, null, admission ? '注入准入' : '无准入');
    assert.match(lines.join('\n'), /未溢出：.*定向测试准入.*只等发起节点/);
    assert.ok(!github.calls.some(([, , target = '']) => String(target).includes('actions/runners')), '不读节点 runner');
    assert.deepEqual(pushes(github.calls), []);
    assert.deepEqual(dispatches(github.calls), []);
    assert.deepEqual(seen, { snapshot: 0, preflight: 0 });
  }
});

const NODE_JOB = { id: 8, name: 'targeted-tests-nodes', status: 'in_progress', runner_name: 'rn-beta-win',
  started_at: '2026-11-30T01:00:00Z', labels: [...NODE_LABELS, 'site-beta'], html_url: 'https://github.test/job/8' };
const SKIPPED_HOSTED = { id: 5, name: 'hosted-targeted-tests', status: 'completed', conclusion: 'skipped', runner_name: null, steps: [] };

// 节点那一路的跟随、让出、改派与收尾（runWithOverflow 与 RemoteRun）：入口在第 8、9 步到位前不派节点作业（用例⑤），
// 这里直接给 runWithOverflow 一个派到节点 runner 的 RemoteRun，第 n 次派到 sites[n-1] 那台，让出判定与入口原先的同一读法。
function nodeStart(github, lines, sites) {
  const started = [];
  const start = async () => {
    const { RemoteRun, queuedJobsElsewhere } = await remote();
    const { jobsQueuedFor } = await import('./allocation.mjs');
    const site = sites[started.length];
    if (!site) return null;
    started.push(site);
    github.state.dispatched = started.length;
    const id = 76 + started.length;
    const name = `rn-${site}-win`;
    const targetLabels = [...NODE_LABELS, `site-${site}`];
    const gh = (args) => github.run('gh', args);
    const api = async (route) => {
      const read = await gh(['api', route]);
      return read.status === 0 ? JSON.parse(read.stdout) : null;
    };
    const mustYield = async () => {
      const now = await queuedJobsElsewhere(api);
      if (!now) return null;
      const count = jobsQueuedFor(now, targetLabels).length;
      return count ? `${count} 个作业排到 ${name} 的标签上` : null;
    };
    return new RemoteRun({ id, url: `https://github.test/runs/${id}`, sha: SNAP, base: BASE, target: 'node', gh,
      git: (args) => github.run('git', args), log: (line) => lines.push(line), mustYield });
  };
  return { start, started };
}

async function nodeOverflow(github, runLocal, sites) {
  const { runWithOverflow } = await remote();
  const lines = [];
  const { start, started } = nodeStart(github, lines, sites);
  const status = await runWithOverflow({ runLocal, start, log: (line) => lines.push(line), pollMs: 1, sleep: tick });
  return { status, lines, started };
}

test('⑥节点作业在跑时有非定向测试作业排到同一组标签 → gh run cancel、发起节点的票据还在排、有别的空闲 runner 时改派一次', async () => {
  const toBeta = waitingJob([...NODE_LABELS, 'site-beta']);
  const toGamma = waitingJob([...NODE_LABELS, 'site-gamma']);
  // 第一处（beta）跑到第二轮时七项排到 beta 的标签上；改派到 gamma 后第二轮七项又排到 gamma 的标签上（beta 那边此时已空）。
  const waiting = (state) => {
    if (state.dispatched === 1) return (state.polls.get(77) ?? 0) >= 2 ? [toBeta] : [];
    return (state.polls.get(78) ?? 0) >= 2 ? [toGamma] : [];
  };
  const github = fakeGitHub({ visibility: 'private', waiting,
    jobs: [[SKIPPED_HOSTED, { ...NODE_JOB }]], laterJobs: [[SKIPPED_HOSTED, { ...NODE_JOB, id: 9, status: 'queued', runner_name: '', labels: [...NODE_LABELS, 'site-gamma'] }]] });
  const record = {};
  const atCancel = [];
  const { status, lines, started } = await nodeOverflow(github, blockedUntil(() => {
    while (atCancel.length < github.state.cancelled.length) atCancel.push({ ...record });
    return github.state.cancelled.length === 2 && refDeletes(github.calls).length === 2;
  }, { record }), ['beta', 'gamma', 'beta']);
  assert.equal(status, 0);
  assert.deepEqual(github.state.cancelled, [77, 78], '在跑的和还没开跑的节点作业都撤');
  assert.deepEqual(atCancel, [{}, {}], '两次撤回时发起节点的票据都还在排（没被撤、没批下）');
  assert.deepEqual(started, ['beta', 'gamma'], '撤回后改派一次，且只改派一次（第二次撤回时 beta 又空了也不再派）');
  const text = lines.join('\n');
  assert.match(text, /run-files 在 rn-beta-win（节点 runner）开跑/);
  assert.match(text, /撤回远端运行：1 个作业排到 rn-beta-win 的标签上/);
  assert.match(text, /撤回远端运行：1 个作业排到 rn-gamma-win 的标签上.*只等发起节点/);
  assert.ok(record.ran, '最后在发起节点批下并跑完');
});

test('⑥节点作业先跑完：按发起节点的格式打印它的失败列表，退出码取日志末行，撤掉发起节点的票据，收尾删 ref', async () => {
  const github = fakeGitHub({ visibility: 'private', logs: REMOTE_LOG,
    jobs: [[SKIPPED_HOSTED, { ...NODE_JOB }], [SKIPPED_HOSTED, { ...NODE_JOB, status: 'completed', conclusion: 'failure' }]] });
  const record = {};
  const { status, lines } = await nodeOverflow(github, blockedUntil(never, { record }), ['beta']);
  assert.equal(status, 1);
  assert.ok(record.aborted && !record.ran);
  assert.match(lines.join('\n'), /\nnot ok 1 - fails on purpose\n {2}失败的测试：fails on purpose\n/);
  assert.match(lines.join('\n'), /远端（rn-beta-win）退出 1 —— 定向结果，不是套件结论/);
  assert.ok(cleanedUp(github.calls));
});

// 节点作业里的入口批不下（⑦）或自停（⑧）都以票据的中断码 130 退出：那是让出，不是结果。
const YIELDED_LOG = REMOTE_LOG.replace('not ok 1 - fails on purpose', 'run-files 目标节点没余量（queue position 1）')
  .replace('  失败的测试：fails on purpose', '').replace('whimwren-targeted-exit 1', 'whimwren-targeted-exit 130');

test('⑥发起端还在、节点作业以 130 退出（批不下或自停）→ 按让出处理：撤掉、至多改派一次，不撤发起节点的票据，退出码取发起节点', async () => {
  const done = (id) => ({ ...NODE_JOB, id, status: 'completed', conclusion: 'failure' });
  const github = fakeGitHub({ visibility: 'private', logs: YIELDED_LOG,
    jobs: [[SKIPPED_HOSTED, { ...NODE_JOB }], [SKIPPED_HOSTED, done(8)]],
    laterJobs: [[SKIPPED_HOSTED, { ...NODE_JOB, id: 9, runner_name: 'rn-gamma-win' }], [SKIPPED_HOSTED, done(9)]] });
  const record = {};
  const { status, lines, started } = await nodeOverflow(github, blockedUntil(
    () => github.state.cancelled.length === 2 && refDeletes(github.calls).length === 2, { exit: 1, record }), ['beta', 'gamma', 'beta']);
  assert.equal(status, 1, '退出码取发起节点的结果，不是远端的 130');
  assert.ok(record.ran && !record.aborted, '发起节点的票据没被撤，批下后在发起节点跑完');
  assert.deepEqual(started, ['beta', 'gamma'], '让出后改派一次，且只改派一次');
  assert.deepEqual(github.state.cancelled, [77, 78]);
  const text = lines.join('\n');
  assert.match(text, /撤回远端运行：远端以 130 退出.*让出/);
  assert.match(text, /撤回远端运行：远端以 130 退出.*只等发起节点/);
  assert.doesNotMatch(text, /退出 130 —— 定向结果/, '130 不当成远端结果打印');
  assert.doesNotMatch(text, /目标节点没余量/, '让出的作业日志不当成结果转印');
});

test('⑦节点作业里入口当场批不下 → 立即退出并报“目标节点没余量”，不占着 runner 等', async () => {
  const { runOnTargetNode } = await remote();
  const lines = [];
  let reads = 0;
  let aborted = false;
  const status = await runOnTargetNode({ log: (line) => lines.push(line), pollMs: 1, sleep: tick, queued: async () => { reads += 1; return null; },
    runLocal: (signal, { onBlocked }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => { aborted = true; resolve(130); }, { once: true });
      onBlocked('queue position 1; holders: none; resources: physical memory');
    }) });
  assert.ok(aborted, '票据当场撤掉');
  assert.notEqual(status, 0);
  assert.match(lines.join('\n'), /目标节点没余量（queue position 1; holders: none; resources: physical memory）/);
});

test('⑧发起入口已退出、七项排到同一组标签 → 作业内用同一判定自停', async () => {
  const { runOnTargetNode, queuedOntoThisJob } = await remote();
  const lines = [];
  let reads = 0;
  let aborted = false;
  const status = await runOnTargetNode({ log: (line) => lines.push(line), pollMs: 1, sleep: tick,
    queued: async () => (++reads >= 3 ? '1 个作业排到同一组标签' : null),
    runLocal: (signal) => new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve(130); }, { once: true })) });
  assert.ok(aborted, '在跑的测试被停掉');
  assert.equal(reads, 3, '每轮判一次，命中即停');
  assert.notEqual(status, 0);
  assert.match(lines.join('\n'), /自停：1 个作业排到同一组标签/);

  // 作业内的读法：自己的标签取自本次运行里落在本 runner 上的那个作业；别的工作流排着、所要标签全在其中的才算。
  const own = [...NODE_LABELS, 'site-beta'];
  const api = (waiting) => async (route) => {
    if (route === `repos/${REPO}/actions/runs/77/jobs?per_page=100`) return { jobs: [SKIPPED_HOSTED, { ...NODE_JOB, labels: own }] };
    if (route.includes('actions/runs?status=queued')) return { workflow_runs: [{ id: 900, path: OTHER_WORKFLOW }, { id: 78, path: `.github/workflows/${WORKFLOW}` }] };
    if (route.includes('actions/runs?status=in_progress')) return { workflow_runs: [{ id: 77, path: `.github/workflows/${WORKFLOW}` }] };
    if (route === `repos/${REPO}/actions/runs/900/jobs?per_page=100`) return { jobs: waiting };
    throw new Error(`不该读 ${route}`);
  };
  const read = (waiting) => queuedOntoThisJob({ api: api(waiting), runId: '77', runnerName: 'rn-beta-win' });
  assert.match(await read([waitingJob(NODE_LABELS)]), /1 个作业排到同一组标签/);
  assert.equal(await read([waitingJob([...NODE_LABELS, 'site-alpha'])]), null, '指到别的节点的不算');
  assert.equal(await read([]), null);
  assert.equal(await queuedOntoThisJob({ api: async () => null, runId: '77', runnerName: 'rn-beta-win' }), null, '读不到不自停');
});

test('用例 7：派发后找不到运行 → 删引用，也撤掉随后才冒出来的那次运行', async (t) => {
  // 运行在入口放弃找之后才出现在列表里（GitHub 建运行有延迟）：放弃时删掉引用后再看一眼，带这次 nonce 的撤掉。
  const github = fakeGitHub({ runAppears: (calls) => refDeletes(calls).length > 0 });
  const { handle, lines } = await start(t, github);
  assert.equal(handle, null);
  assert.match(lines.join('\n'), /未溢出：派发后找不到带 NONCE 的运行/);
  assert.equal(refDeletes(github.calls).length, 1, '引用删了');
  assert.deepEqual(github.state.cancelled, [77], '运行也撤了');
});

test('用例 7：清旧引用：运行都结束的删；没有运行、推上来已超过一个派发窗口的也删；刚推的、在跑的、读不到推送时间的不动；引用已没了、还没结束的运行撤掉', async () => {
  const { cleanupStale, DISPATCH_WINDOW_MS } = await remote();
  const sha = (c) => c.repeat(40);
  const now = Date.parse('2026-11-30T12:00:00Z');
  const ago = (ms) => new Date(now - ms).toISOString();
  const title = (each) => `whimwren-targeted-tests selection ${each} nonce-${each.slice(0, 4)}`;
  const refs = [sha('a'), sha('b'), sha('c'), sha('1'), sha('2')];
  const runs = [{ id: 1, status: 'completed', display_title: title(sha('a')) }, { id: 2, status: 'in_progress', display_title: title(sha('1')) },
    { id: 3, status: 'queued', display_title: title(sha('3')) }, { id: 4, status: 'completed', display_title: title(sha('4')) }];
  // 引用的推送时间：仓库活动里那条 branch_creation；sha('2') 那条读不到。
  const created = { [sha('b')]: ago(DISPATCH_WINDOW_MS + 1_000), [sha('c')]: ago(1_000) };
  const calls = [];
  const ok = (stdout) => ({ status: 0, stdout, stderr: '' });
  const run = async (command, args) => {
    calls.push([command, ...args]);
    // 改名前推的快照（sha('a')）在旧前缀下，清旧时一并扫到。
    if (command === 'git' && args[0] === 'ls-remote') return ok(refs.map((each) => `${each}\trefs/heads/${each === sha('a') ? 'whimwren' : 'whimwren'}-test/${each}\n`).join(''));
    if (command === 'git') return ok('');
    if (args[0] === 'api' && args[1].includes(`actions/workflows/${WORKFLOW}/runs`)) return ok(JSON.stringify({ workflow_runs: runs }));
    const activity = /^repos\/[^/]+\/[^/]+\/activity\?ref=refs\/heads\/(?:whimwren|whimwren)-test\/([0-9a-f]{40})&activity_type=branch_creation/.exec(args[1] ?? '');
    if (args[0] === 'api' && activity) {
      const at = created[activity[1]];
      return at ? ok(JSON.stringify([{ ref: `refs/heads/whimwren-test/${activity[1]}`, timestamp: at, activity_type: 'branch_creation' }])) : { status: 1, stdout: '', stderr: 'HTTP 502' };
    }
    if (args[0] === 'run' && args[1] === 'cancel') return ok('');
    return { status: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
  };
  await cleanupStale({ gh: (args) => run('gh', args), git: (args) => run('git', args), now: () => now });
  const deleted = calls.filter(([command, verb, , flag]) => command === 'git' && verb === 'push' && flag === '--delete').flatMap((call) => call.slice(4));
  assert.deepEqual(deleted.sort(), [`refs/heads/whimwren-test/${sha('a')}`, `refs/heads/whimwren-test/${sha('b')}`]);
  const cancelledRuns = calls.filter(([command, verb, sub]) => command === 'gh' && verb === 'run' && sub === 'cancel').map((call) => call[3]);
  assert.deepEqual(cancelledRuns, ['3'], '只撤引用已没了、还没结束的那次');
});

test('用例 7：发起节点先批下就取消远端运行、删 ref，远端不再跟', async (t) => {
  const github = fakeGitHub();
  const record = {};
  const { status, lines } = await overflow(t, github, blockedUntil(() => dispatches(github.calls).length === 1 && (github.state.polls.get(77) ?? 0) >= 1, { record }));
  assert.equal(status, 0);
  assert.ok(record.ran);
  assert.ok(cleanedUp(github.calls));
  assert.equal(refDeletes(github.calls).length, 1);
  assert.ok(!github.calls.some(([, , target = '']) => String(target).endsWith('/logs')), '不取远端日志');
  assert.match(lines.join('\n'), /发起节点先批下，撤掉远端运行/);
});

test('用例 7：发起节点在派发途中批下：派完即撤，不留运行、不留 ref', async (t) => {
  const github = fakeGitHub();
  const record = {};
  // 推送一发出（运行还没找回）发起节点就批下。
  const { status } = await overflow(t, github, blockedUntil(() => pushes(github.calls).length === 1, { record }));
  assert.equal(status, 0);
  assert.ok(record.ran);
  assert.ok(cleanedUp(github.calls));
});

test('用例 7：托管先开跑就撤发起节点的票据，按发起节点的格式打印远端失败列表，退出码取日志末行，收尾取消运行、删 ref', async (t) => {
  for (const claimFirst of [false, true]) {
    const github = fakeGitHub({ jobs: [[{ ...HOSTED_JOB }, SKIPPED_NODES], [{ ...HOSTED_JOB, status: 'completed', conclusion: 'failure' }, SKIPPED_NODES]], logs: REMOTE_LOG });
    const record = {};
    // claimFirst：运行刚找回、入口还没轮询到它开跑，发起节点就批下 —— 批下那一刻复查，远端已开跑则远端赢。
    const lines = [];
    const { status } = await overflow(t, github, blockedUntil(claimFirst ? () => lines.some((line) => line.includes('已派一处')) : never, { record }), { lines });
    assert.equal(status, 1, `claimFirst=${claimFirst}`);
    assert.ok(record.aborted && !record.ran, '发起节点的票据撤掉了');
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
  assert.equal(firstStarted([SKIPPED_NODES]), null, '跳过的作业没有 runner，不算开跑');
  const a = { id: 9, status: 'in_progress', runner_name: 'a', started_at: '2026-11-30T00:00:05Z' };
  const b = { id: 3, status: 'in_progress', runner_name: 'b', started_at: '2026-11-30T00:00:05Z' };
  const c = { id: 1, status: 'completed', runner_name: 'c', started_at: '2026-11-30T00:00:09Z' };
  assert.equal(firstStarted([a, c, b]).id, 3, '同一秒按作业号');
  assert.deepEqual(remoteResult('2026-11-30T01:00:00Z ##[error]checkout failed'), { lines: ['##[error]checkout failed'], status: null });
});

test('缺陷 1：托管机作业 conclusion 为 success 但日志里没有退出码 → 报成功，不报退出 2', async (t) => {
  const { RemoteRun } = await remote();
  // 模拟托管机上作业成功但日志里读不到退出码的情形：没有 whimwren-targeted-exit 行。
  const successJob = { id: 5, status: 'completed', conclusion: 'success', runner_name: 'GitHub Actions 3',
    html_url: 'https://github.test/job/5', labels: ['windows-2025'] };
  const gh = async () => ({ status: 0, stdout: REMOTE_LOG.replace('whimwren-targeted-exit 1', ''), stderr: '' });
  const lines = [];
  const run = new RemoteRun({ id: 77, url: 'https://github.test/runs/77', sha: SNAP, base: BASE, target: 'hosted',
    gh: (args) => gh(args), git: async () => ({ status: 0, stdout: '', stderr: '' }), log: (line) => lines.push(line),
    mustYield: async () => null });
  // 让 result 先算出来，report 再跑：result 返回 { lines, status: null }，report 应该按 conclusion 算成功。
  await run.gh(['api', 'foo']); // dummy call to keep structure
  const result = await run.result(successJob);
  assert.deepEqual(result, { lines: result.lines, status: null }, '日志里没有退出码');
  const exit = run.report(successJob, result);
  assert.equal(exit, 0, '作业 conclusion 为 success，report 返回成功');
  const text = lines.join('\n');
  assert.match(text, /成功 —— 定向结果，不是套件结论/);
  assert.doesNotMatch(text, /退出 2/, '不报退出 2');
});

test('发起节点自己的 runner 从节点登记读：按主机名找到那台节点的全部 runner 名，没登记的主机为空', async () => {
  const { ownRunnersOf } = await remote();
  const profiles = { hosts: [
    { hostname: 'Host-A', state: 'active', windows_runner: { name: 'rn-alpha-win' }, linux_runner: { name: 'rn-alpha-linux' }, additional_linux_runners: [{ name: 'rn-alpha-linux-2' }] },
    { hostname: 'host-b', state: 'active', windows_runner: { name: 'rn-beta-win' } }] };
  assert.deepEqual(ownRunnersOf('host-a', profiles), ['rn-alpha-win', 'rn-alpha-linux', 'rn-alpha-linux-2'], '主机名不分大小写');
  assert.deepEqual(ownRunnersOf('HOST-B', profiles), ['rn-beta-win']);
  assert.deepEqual(ownRunnersOf('elsewhere', profiles), []);
});
