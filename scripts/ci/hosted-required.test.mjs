// 托管脚手架 hosted-required.yml 的结构约束（任务 04f9b91b）。纯文本读取；hosted-gitleaks 与自托管 R1 的区间扫描逐字一致并真跑一遍。
// staging 会被列车强制改指：上一批没落地时 github.event.before 在检出里不存在，拿它当基线检查就报错变红。
// 所以凡是给命令传比较基线的作业，一律由 train-base 按 scripts/ci/ci-base.mjs 现算（staging 时即 stagingBaseFromCheckout；与自托管同一来源）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_DEPS_MARKER, SUITE_APP_DEPENDENCIES, suitePlatforms } from './ci-required-selection.mjs';

const text = readFileSync(new URL('../../.github/workflows/hosted-required.yml', import.meta.url), 'utf8');
const SELF_HOSTED = readFileSync(new URL('../../.github/workflows/clued-required-tests.yml', import.meta.url), 'utf8');
const REQUIRED_WINDOWS = readFileSync(new URL('../../.github/workflows/clued-required-tests-windows.yml', import.meta.url), 'utf8');

function jobs(source) {
  const body = source.slice(source.indexOf('\njobs:\n') + '\njobs:\n'.length);
  const out = new Map();
  let current = null;
  for (const line of body.split('\n')) {
    const head = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (head) { current = head[1]; out.set(current, []); continue; }
    if (current) out.get(current).push(line);
  }
  return new Map([...out].map(([id, lines]) => [id, lines.join('\n')]));
}

const BASE_ENV = /^\s+(BASE|CI_BASE_SHA):\s*(.+)$/gm;

test('只在进 main 的 PR 上跑；暂存 push 由 clued-required-tests* 分片跑（缺陷 216），这里不再跑', () => {
  assert.match(text, /pull_request:\n    types: \[opened, synchronize, reopened, closed\]\n    branches: \[main\]/);
  assert.doesNotMatch(text, /^  push:/m);
  // 块 F（任务 1c677eab）：只剩轻三项 gitleaks、trivy、contract-placement（上车门 BOARDING_DEFAULT 引用它们的 hosted- 名）；
  // 重套件只在暂存批 S 上由 clued-required-tests*.yml 跑。没有 push 触发，也就没有按协议版本跳过暂存推送的守卫。
  assert.deepEqual([...jobs(text).keys()], ['gitleaks', 'trivy', 'contract-placement']);
  for (const [id, block] of jobs(text)) assert.equal(/^    if: (.+)$/m.exec(block)?.[1], "github.event.action != 'closed'", id);
});

test('托管工作流不拿 github.event.before 当基线（staging 强制改指后它可能不存在）', () => {
  assert.doesNotMatch(text, /github\.event\.before/);
});

// CI_BASE_SHA 只有一处规则（scripts/ci/ci-base.mjs，任务 6cd46765）：每个要比较基线的作业在 train-base 步骤里从 main 读它，
// 写进 GITHUB_ENV；没有哪一步自己设 CI_BASE_SHA 或 BASE（步骤 env 会盖过 GITHUB_ENV，#1292 就是步骤里取了 PR 旧合并基）。
// 规则逐事件的取值与端到端（#1292 形状、dispatch 空基线）在 ci-base.test.mjs。
const LOADS_CI_BASE = "git('show', 'origin/main:scripts/ci/ci-base.mjs')";
test('传比较基线的作业都先跑 train-base（ci-base.mjs），不在步骤里自设基线', () => {
  const all = jobs(text);
  assert.ok(all.has('contract-placement'), [...all.keys()].join(','));
  const users = [];
  for (const [id, block] of all) {
    const values = [...block.matchAll(BASE_ENV)].map(m => m[2]);
    const usesBase = values.length > 0 || /\$CI_BASE_SHA|ci-required-selection\.mjs --run/.test(block);
    if (!usesBase) continue;
    users.push(id);
    assert.match(block, /id: train-base\n/, `${id} 没有 train-base 步骤`);
    assert.ok(block.includes(LOADS_CI_BASE), `${id} 的 train-base 不从 main 读 ci-base.mjs`);
    for (const value of values) {
      // hosted-gitleaks 用 R1 原文：基线经区间步骤取，区间步骤的推送基线取自 train-base。
      assert.equal(value, '${{ steps.range.outputs.base }}', `${id} 在步骤里自设基线：${value}`);
      assert.match(block, /\n {10}PUSH_BASE: \$\{\{ steps\.train-base\.outputs\.ci_base \}\}\n/, `${id} 的区间步骤不从 train-base 取推送基线`);
    }
  }
  assert.match(all.get('contract-placement'), /--base "\$CI_BASE_SHA"/, 'contract-placement 用 CI_BASE_SHA 比较');
  assert.ok(users.includes('contract-placement'), `contract-placement 应传基线：${users.join(',')}`);
});

// 主机缺什么只由托管工作流自己声明（FABLE-hosted-windows-suites §2.3、§2.4）：唯一入口读 CLUED_CI_HOST_LACKS，
// 不跑带 [needs:<能力>] 的用例。节点工作流若也设了它，节点上这些用例会悄悄不跑，所以 .github 下别处出现即红。
// 块 F（任务 1c677eab）起 hosted-required.yml 不再跑套件，不再声明。
test('只有重套件 Windows 工作流与定向测试的托管 job 声明 CLUED_CI_HOST_LACKS，.github 下别处出现即红', () => {
  const root = fileURLToPath(new URL('../../.github/', import.meta.url));
  const elsewhere = readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => path.join(e.parentPath ?? e.path, e.name))
    // 定向测试工作流（任务 d54f6375）的托管 job 跑在同一种托管机上，同样声明；它的节点池 job 不声明（targeted-remote.test.mjs）。
    // 重套件 Windows 工作流（任务 5f2ab233）只在 runner.environment 为 github-hosted 时取 non-elevated，节点上为空（本文件 T2）。
    // 上车门工作流（K7b，REVIEW-k7b-20261203 必须改 5）的 affected-part-windows 跑在托管 Windows（windows-2025）上，同样声明。
    .filter(file => !['workflows/clued-targeted-tests.yml', 'workflows/clued-required-tests-windows.yml',
      'workflows/clued-boarding.yml']
      .includes(path.relative(root, file).replaceAll('\\', '/')))
    .filter(file => readFileSync(file, 'utf8').includes('CLUED_CI_HOST_LACKS'))
    .map(file => path.relative(root, file).replaceAll('\\', '/'));
  assert.deepEqual(elsewhere, [], '只有托管工作流可以声明主机缺的能力');
});

// 任务 3435f8bf 块 1：托管 Windows 作业在跑套件前把镜像预热好的模块分析缓存复制到默认位置（快不快由非必需的
// 原 hosted-ci-suites-windows-duration 判）。它是辅助步骤，出错只能“不做”，不能让作业红，也不能拖住作业：步级上限 ≤ 2 分钟。
// 块 F（任务 1c677eab）起钉在暂存批上跑 Windows 套件的 clued-required-tests-windows.yml。
test('托管 Windows 作业在跑套件前预热默认分析缓存，且这一步失败不让作业红', () => {
  const steps = (jobs(REQUIRED_WINDOWS).get('ci-suites-windows') ?? '').split(/\n {6}- /);
  const at = name => steps.findIndex(s => s.startsWith(`name: ${name}\n`));
  const warm = at('Warm the default PowerShell module analysis cache');
  assert.ok(warm > at('Configure job temporary storage') && at('Configure job temporary storage') > 0, '预热在配置临时存储之后');
  assert.ok(warm < at('Select and run the suites declared for Windows'), '预热在跑套件之前');
  assert.match(steps[warm], /\n {8}continue-on-error: true\n/, '辅助步骤失败不挡作业');
  const limit = /\n {8}timeout-minutes:\s*(\d+)\s*\n/.exec(steps[warm]);
  assert.ok(limit && Number(limit[1]) <= 2, `辅助步骤有步级 timeout-minutes 且 ≤ 2：${limit?.[1] ?? '没有'}`);
  assert.match(steps[warm], /GetEnvironmentVariable\('PSModuleAnalysisCachePath', 'Machine'\)/);
  assert.match(steps[warm], /GetFolderPath\('LocalApplicationData'\)\) 'Microsoft\\Windows\\PowerShell\\ModuleAnalysisCache'/);
});

// ---- hosted-gitleaks = 自托管 R1 的区间扫描（PLAN-hosted-stale-base-20261123 第 2、3 节） ----
// 旧定义抄自已停用 gitleaks.yml 的全历史扫描，断言“现场 main 尖端 == 事件负载 base.sha”。负载 base.sha 是 PR 记录上的
// 快照：reopened、手工重跑、运行期间 main 前进都会让它和现场 main 不等，红与 PR 无关。新定义只扫 base..head，不取现场 main。
// 戊′：R1 gitleaks 作业已从 clued-required-tests.yml 挪到上车门工作流 clued-boarding.yml，逐字比对的对象随之换过去。
const BOARDING = readFileSync(new URL('../../.github/workflows/clued-boarding.yml', import.meta.url), 'utf8');
const R1_STEPS = ['Resolve the changed range', 'Copy the changed history into a fresh Git directory', 'Scan the changed range with Gitleaks 8.30.1'];

// 作业文本里的一步：env（键 → 原值）与 run（去掉 10 格缩进的块文本）。纯文本，不引 YAML 依赖。
function stepOf(block, name) {
  const raw = block.split(/\n {6}- /).find(s => s.startsWith(`name: ${name}\n`));
  assert.ok(raw, `没有一步叫 ${name}`);
  const lines = raw.split('\n');
  const env = {};
  const envAt = lines.indexOf('        env:');
  if (envAt >= 0) {
    for (const line of lines.slice(envAt + 1)) {
      const m = /^ {10}([A-Za-z_][A-Za-z0-9_]*): (.*)$/.exec(line);
      if (!m) break;
      env[m[1]] = m[2];
    }
  }
  const runAt = lines.indexOf('        run: |');
  assert.ok(runAt >= 0, `${name} 没有 run 块`);
  const body = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  while (body.length && body.at(-1) === '') body.pop();
  return { env, run: `${body.join('\n')}\n` };
}
// 检出到 trusted 的那一步的 ref。
const trustedRef = block => block.split(/\n {6}- /).map(s => /\n {10}ref: ([^\n]+)\n(?: {10}[^\n]*\n)*? {10}path: trusted(?:\n|$)/.exec(s))
  .find(Boolean)?.[1];

test('hosted-gitleaks 的三步与上车门 clued-boarding 的 R1 gitleaks 作业逐字一致，受信检出 ref 与其他托管作业相同', () => {
  const hosted = jobs(text).get('gitleaks');
  const r1 = jobs(BOARDING).get('gitleaks');
  assert.ok(hosted && r1, '两边都要有 gitleaks 作业');
  for (const name of R1_STEPS) {
    const a = stepOf(hosted, name);
    const b = stepOf(r1, name);
    assert.equal(a.run, b.run, `${name} 的 run 与自托管不一致`);
    assert.deepEqual(a.env, b.env, `${name} 的 env 与自托管不一致`);
  }
  const want = trustedRef(r1);
  assert.ok(want, '上车门 gitleaks 的受信检出没有 ref');
  assert.equal(trustedRef(hosted), want, 'hosted-gitleaks 的受信检出 ref 与上车门的不同');
  assert.match(hosted, /\n {6}- name: Check out the candidate\n[\s\S]*?\n {10}fetch-depth: 0\n {10}path: candidate\n/, '候选检出要全历史');
  assert.match(hosted, /\n {8}id: train-base\n/, '没有 train-base 步骤');
});

test('hosted-gitleaks 不读现场 main：作业里没有 refs/heads/main、github.com/$GITHUB_REPOSITORY、FETCH_TOKEN', () => {
  const block = jobs(text).get('gitleaks');
  assert.ok(block, 'hosted-required.yml 没有 gitleaks 作业');
  for (const needle of ['refs/heads/main', 'github.com/$GITHUB_REPOSITORY', 'FETCH_TOKEN']) {
    assert.ok(!block.includes(needle), `gitleaks 作业里还有 ${needle}`);
  }
});

// 旧 base 场景：main=A，H 从 A 分出，main 前进到 B，GitHub 的合并 M=merge(B,H)，事件负载仍是 PR_BASE=A。
// 用工作流里这三步原文真跑（docker 换成跑桩 gitleaks 的替身，与 gitleaks-range.test.mjs 同法）：区间 A..H 扫过且干净即过；
// H 里加一条假密钥则非 0。
function gitBash() {
  if (process.platform !== 'win32') return 'bash';
  const exec = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout?.trim();
  const bash = exec && path.resolve(exec, '..', '..', '..', 'bin', 'bash.exe');
  return bash && existsSync(bash) ? bash : null;
}
const BASH = gitBash();
const noBash = BASH ? false : '找不到 Git for Windows 的 bash';
const fwd = p => p.replace(/\\/g, '/');

// 仓库 generic-api-key 规则命中的样子；运行时拼出，本文件自身不带命中。
const LEAK = ['const k = { policy', "Key: 'park.stage8Retries", "Per24h' };\n"].join('');
const STUB = `import { spawnSync } from 'node:child_process';
const a = process.argv.slice(2);
const src = a[a.indexOf('git') + 1];
const opts = (a.find((x) => x.startsWith('--log-opts=')) || '--log-opts=').slice(11).split(/\\s+/).filter(Boolean);
const r = spawnSync('git', ['-C', src, 'log', '-p', '-U0', '--no-color', ...opts], { encoding: 'utf8' });
if (r.status !== 0) { console.log('ERR [git] ' + (r.stderr || '').trim()); process.exit(0); }
if (/^\\+.*policyKey: '/m.test(r.stdout)) { console.log('Finding: policyKey: REDACTED'); process.exit(1); }
console.log('INF no leaks found');
`;
const fakeDocker = stub => `import { spawnSync } from 'node:child_process';
const a = process.argv.slice(2);
if (a[0] === 'image' || a[0] === 'pull') process.exit(0);
if (a[0] !== 'run') process.exit(9);
for (const f of ['--network=none', '--read-only', '--pull=never', '--cap-drop=ALL']) if (!a.includes(f)) { console.error('fake docker: missing ' + f); process.exit(9); }
const mount = a.find((x) => /dst=\\/repo,/.test(x)) || '';
const src = /src=([^,]+)/.exec(mount)[1];
const args = a.slice(a.indexOf('/usr/bin/gitleaks') + 2).map((x) => x === '/repo' ? src : x);
process.exit(spawnSync(process.execPath, [${JSON.stringify(stub)}, ...args], { stdio: 'inherit' }).status ?? 1);
`;

function staleBaseRun(headFiles) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'hosted-gitleaks-stale-'));
  try {
    const globalConfig = path.join(tmp, 'gitconfig');
    writeFileSync(globalConfig, '[user]\n\tname = t\n\temail = t@invalid\n[commit]\n\tgpgSign = false\n[core]\n\thooksPath =\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n');
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
    for (const key of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(key)) delete env[key];
    const git = (cwd, ...args) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    const commit = (dir, files, message) => {
      for (const [file, body] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), body);
      }
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', message);
      return git(dir, 'rev-parse', 'HEAD');
    };
    const origin = path.join(tmp, 'origin');
    mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const policy = readFileSync(path.join(root, '.gitleaks.toml'), 'utf8');
    const A = commit(origin, { '.gitleaks.toml': policy, 'src/a.txt': 'a\n' }, 'A');
    git(origin, 'checkout', '-q', '-b', 'work');
    const H = commit(origin, { '.gitleaks.toml': `${policy}\n# candidate change\n`, ...headFiles }, 'H');
    git(origin, 'checkout', '-q', 'main');
    const B = commit(origin, { 'src/main.txt': 'main moves\n' }, 'B');
    const ws = path.join(tmp, 'ws');
    const temp = path.join(ws, '_temp');
    const candidate = path.join(ws, 'candidate');
    mkdirSync(path.join(ws, 'trusted', 'scripts', 'ci'), { recursive: true });
    mkdirSync(temp);
    git(tmp, 'clone', '-q', '--no-local', origin, candidate);
    // GitHub 的合并：现场 main（B）并上 head（H），H 是第二父。
    git(candidate, 'checkout', '-q', '--detach', B);
    git(candidate, 'merge', '-q', '--no-ff', '--no-edit', H);
    const M = git(candidate, 'rev-parse', 'HEAD');
    copyFileSync(path.join(root, 'scripts', 'ci', 'gitleaks-range.sh'), path.join(ws, 'trusted', 'scripts', 'ci', 'gitleaks-range.sh'));
    const bin = path.join(tmp, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'stub.mjs'), STUB);
    writeFileSync(path.join(bin, 'fake-docker.mjs'), fakeDocker(fwd(path.join(bin, 'stub.mjs'))));
    const docker = path.join(bin, 'docker');
    writeFileSync(docker, `#!/usr/bin/env bash\nexec "${fwd(process.execPath)}" "${fwd(path.join(bin, 'fake-docker.mjs'))}" "$@"\n`);
    chmodSync(docker, 0o755);
    const output = path.join(temp, 'output');
    writeFileSync(output, '');
    // MSYS_NO_PATHCONV：Git for Windows 的 bash 会把容器路径 /repo 改写成 Windows 路径。
    const shared = { ...env, MSYS_NO_PATHCONV: '1', GITHUB_WORKSPACE: fwd(ws), RUNNER_TEMP: fwd(temp), GITHUB_SHA: M,
      GITHUB_OUTPUT: fwd(output), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const run = (script, cwd, extra) => {
      const r = spawnSync(BASH, ['-e', '-c', script], { cwd, encoding: 'utf8', env: { ...shared, ...extra } });
      return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
    };
    const block = jobs(text).get('gitleaks');
    assert.ok(block, 'hosted-required.yml 没有 gitleaks 作业');
    const [rangeStep, copyStep, scanStep] = R1_STEPS.map(name => stepOf(block, name));
    let r = run(rangeStep.run, candidate, { EVENT_NAME: 'pull_request', PR_BASE: A, PR_HEAD: H, PUSH_BASE: '' });
    assert.equal(r.code, 0, r.out);
    const out = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(l => l.split('=')));
    assert.deepEqual(out, { base: A, head: H });
    r = run(copyStep.run, ws, { BASE: A, HEAD: H, TRUSTED_BASE_SHA: A });
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(temp, 'clued-gitleaks', 'repo', '.gitleaks.toml'), 'utf8'), policy);
    return run(scanStep.run, ws, { BASE: A, HEAD: H });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test('hosted-gitleaks 在旧 base（负载 base.sha 落后现场 main）下照常扫 PR 区间：干净则过', { skip: noBash }, () => {
  const r = staleBaseRun({ 'src/h.txt': 'h\n' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /scanned, no finding/);
});

test('hosted-gitleaks 在旧 base 下 PR 带假密钥则红', { skip: noBash }, () => {
  const r = staleBaseRun({ 'src/h.js': LEAK });
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /gitleaks exited 1/);
});

// 任务 9037d5d5：Linux 的 Prepare declared Git 原先把 archive.ubuntu.com / security.ubuntu.com 写死，绕开托管 runner 自带的就近镜像，
// run 46426199994 十个 Linux 分片全卡在公网主站 InRelease。各套件的仓库地址改从 runner 自己的 apt 源配置读（deb822 的
// ubuntu.sources 或旧式 sources.list），读不到才回落主站。这一步原文真跑：/etc/apt/ 换成假目录，apt-get、apt-cache、dpkg-deb
// 换成桩，看写进 sources.list 的是什么；版本校验、signed-by、Error-Mode=any、只 download 不 install 照旧。
const KEYRING = '/usr/share/keyrings/ubuntu-archive-keyring.gpg';
function prepareGitRun(etc) {
  const block = [...jobs(SELF_HOSTED).values()].find(b => b.includes('- &prepare-linux-git\n'));
  assert.ok(block, '没有作业定义 &prepare-linux-git');
  const { run } = stepOf(block.replace('- &prepare-linux-git\n        name:', '- name:'), 'Prepare declared Git');
  const root = mkdtempSync(path.join(tmpdir(), 'clued-hosted-apt-mirror-'));
  try {
    const apt = path.join(root, 'etc-apt');
    for (const [file, body] of Object.entries(etc)) {
      mkdirSync(path.dirname(path.join(apt, file)), { recursive: true });
      writeFileSync(path.join(apt, file), body);
    }
    mkdirSync(path.join(root, 'trusted', 'config'), { recursive: true });
    writeFileSync(path.join(root, 'trusted', 'config', 'ci-toolchain.json'), '{ "linux": { "git": "2.43.0" } }\n');
    mkdirSync(path.join(root, 'temp'));
    const capture = fwd(path.join(root, 'captured'));
    const stubs = `
apt-get() {
  case "$1" in
    update) [[ "$*" == 'update -o APT::Update::Error-Mode=any' ]] || return 9; cp sources.list '${capture}.sources'; cp "$APT_CONFIG" '${capture}.conf' ;;
    download) [[ $# == 2 ]] || return 9; echo "$2" > '${capture}.download'; : > git_2.43.0-1ubuntu1_amd64.deb ;;
    *) return 9 ;;
  esac
}
apt-cache() { echo '  Candidate: 1:2.43.0-1ubuntu1'; }
dpkg-deb() { mkdir -p package/usr/bin; printf '#!/bin/sh\\necho "git version 2.43.0"\\n' > package/usr/bin/git; chmod +x package/usr/bin/git; }
`;
    const real = run.split('/etc/apt/').length - 1;
    const script = run.replaceAll('/etc/apt/', `${fwd(apt)}/`);
    const r = spawnSync(BASH, ['--noprofile', '--norc', '-eo', 'pipefail', '-c', stubs + script], {
      cwd: root, encoding: 'utf8',
      env: { ...process.env, RUNNER_TEMP: fwd(path.join(root, 'temp')), GITHUB_PATH: fwd(path.join(root, 'github-path')) },
    });
    const read = suffix => existsSync(`${capture}${suffix}`) ? readFileSync(`${capture}${suffix}`, 'utf8') : null;
    return { real, status: r.status, out: `${r.stdout}${r.stderr}`, sources: read('.sources'), conf: read('.conf'), download: read('.download') };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const debLines = (main, updates, security) => [
  `deb [signed-by=${KEYRING}] ${main} noble main`,
  `deb [signed-by=${KEYRING}] ${updates} noble-updates main`,
  `deb [signed-by=${KEYRING}] ${security} noble-security main`,
];
const sourceLines = r => (r.sources ?? '').split('\n').filter(Boolean);
function assertPrepared(r) {
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^git version 2\.43\.0$/m);
  assert.equal(r.download, 'git=1:2.43.0-1ubuntu1\n', '只 download 声明版本的包');
  assert.match(r.conf, /^Dir::Etc::sourceparts "-";$/m, '仍只用本步写的 sources.list，不读系统源目录');
}

test('Linux 的 Git 准备步骤从 runner 的 apt 源配置读镜像，不再只认写死的 archive.ubuntu.com', { skip: noBash }, () => {
  // GitHub 托管 runner 的 deb822 样式：主套件指 runner 的镜像列表，安全套件另一个地址；deb-src 段和停用段不算。
  const r = prepareGitRun({
    'sources.list.d/ubuntu.sources': [
      'Types: deb-src', 'URIs: http://src.example.invalid/ubuntu/', 'Suites: noble noble-updates noble-security', 'Components: main', '',
      'Types: deb', 'URIs: http://disabled.example.invalid/ubuntu/', 'Suites: noble noble-updates noble-security', 'Components: main',
      'Enabled: no', '',
      '# comment', 'Types: deb', 'URIs: mirror+file:/etc/apt/apt-mirrors.txt', 'Suites: noble noble-updates noble-backports',
      'Components: main restricted universe multiverse', `Signed-By: ${KEYRING}`, '',
      'Types: deb', 'URIs: http://azure.archive.ubuntu.com/ubuntu/', 'Suites: noble-security',
      'Components: main restricted universe multiverse', `Signed-By: ${KEYRING}`, '',
    ].join('\n'),
    'sources.list': '# Ubuntu sources have moved to /etc/apt/sources.list.d/ubuntu.sources\n',
  });
  assert.ok(r.real >= 2, `这一步要读 runner 的 /etc/apt/ 源配置（ubuntu.sources 与 sources.list），现只出现 ${r.real} 处`);
  assertPrepared(r);
  assert.doesNotMatch(r.sources, /archive\.ubuntu\.com\/ubuntu |security\.ubuntu\.com/, 'runner 配了镜像就不该再直连公网主站');
  assert.deepEqual(sourceLines(r), debLines('mirror+file:/etc/apt/apt-mirrors.txt', 'mirror+file:/etc/apt/apt-mirrors.txt',
    'http://azure.archive.ubuntu.com/ubuntu/'));
});

test('Linux 的 Git 准备步骤兼容旧式 sources.list，主套件与安全套件各取各的地址', { skip: noBash }, () => {
  const r = prepareGitRun({
    'sources.list': [
      '# deb http://commented.example.invalid/ubuntu/ noble main',
      'deb-src http://src.example.invalid/ubuntu/ noble main',
      `deb [arch=amd64 signed-by=${KEYRING}] http://azure.archive.ubuntu.com/ubuntu/ noble main restricted`,
      'deb http://azure.archive.ubuntu.com/ubuntu/ noble-updates main restricted',
      'deb http://security.example.invalid/ubuntu/ noble-security main',
      '',
    ].join('\n'),
  });
  assertPrepared(r);
  assert.deepEqual(sourceLines(r), debLines('http://azure.archive.ubuntu.com/ubuntu/', 'http://azure.archive.ubuntu.com/ubuntu/',
    'http://security.example.invalid/ubuntu/'));
});

test('Linux 的 Git 准备步骤在 runner 没配 Ubuntu 源时回落公网主站', { skip: noBash }, () => {
  const r = prepareGitRun({});
  assertPrepared(r);
  assert.deepEqual(sourceLines(r), debLines('https://archive.ubuntu.com/ubuntu', 'https://archive.ubuntu.com/ubuntu',
    'https://security.ubuntu.com/ubuntu'));
});

// ---- 任务 5f2ab233（PLAN-main-git-pin-20261201 3.1、3.3、3.5）：丁′ 把公开仓库的 main 推送重套件落到托管机，
// 两份重套件工作流却没有“按声明装 Git”，选择器入口核主次版本不符拒跑（运行 46533609046、46533608992）。托管机上
// 先装声明的 Git，步骤与本工作流逐字相同（只多托管条件，节点跳过、入口核对兜底）；Windows 托管作业进程是提权管理员，
// 声明 non-elevated。作业上限不在此调：准入门不许无门控工作流调高节点可达作业的 timeout-minutes
// （clued-work-admission.mjs self_hosted_timeout_raised_ungated）。癸′ 删脚手架时本节一起删。
const HOSTED_ONLY = "        if: runner.environment == 'github-hosted'";
const RUNS_SUITES = /(?:ci-required-selection\.mjs|"\$SELECTOR") --run/;
// 作业的各步（以 name: 或 uses: 等键开头），YAML 别名换成锚点那一步的原文，锚点标记去掉。
function resolvedSteps(source, block) {
  return block.split(/\n {6}- /).slice(1).map((raw) => {
    let step = raw;
    const alias = /^\*([A-Za-z0-9_-]+)\s*(?:\n|$)/.exec(step);
    if (alias) {
      const at = source.indexOf(`\n      - &${alias[1]}\n`);
      assert.ok(at >= 0, `别名 *${alias[1]} 没有锚点`);
      step = source.slice(at + '\n      - '.length).split(/\n {6}- /)[0];
    }
    const anchor = /^&[A-Za-z0-9_-]+\n {8}/.exec(step);
    return anchor ? step.slice(anchor[0].length) : step;
  });
}
// 比较用：去掉托管条件那一行与步尾的空行、注释（下一步的说明）。
const bareStep = (step) => {
  const lines = step.split('\n').filter((line) => line !== HOSTED_ONLY);
  while (lines.length && (lines.at(-1).trim() === '' || lines.at(-1).trimStart().startsWith('#'))) lines.pop();
  return lines.join('\n');
};
const named = (steps, name) => steps.findIndex((s) => s.startsWith(`name: ${name}\n`));
const hostedStep = (source, id, name) => {
  const steps = resolvedSteps(source, jobs(source).get(id) ?? '');
  return steps[named(steps, name)];
};

// 块 F（任务 1c677eab）：hosted-required.yml 不再跑套件，比对的原文改取重套件工作流自己的（Linux 三个作业共用锚点那一步）。
test('任务 5f2ab233 T1：重套件工作流每个跑套件的作业在托管机上先装声明的 Git，各作业步骤逐字一致', () => {
  const want = {
    linux: [hostedStep(SELF_HOSTED, 'clued-cloud-tests', 'Prepare declared Git')],
    windows: [hostedStep(REQUIRED_WINDOWS, 'ci-suites-windows', 'Cache declared MinGit archive'),
      hostedStep(REQUIRED_WINDOWS, 'ci-suites-windows', 'Prepare declared Git')],
  };
  for (const steps of Object.values(want)) for (const step of steps) assert.ok(step, '重套件工作流的 Git 准备步骤还在');
  const checked = [];
  for (const [file, source, platform] of [['clued-required-tests.yml', SELF_HOSTED, 'linux'], ['clued-required-tests-windows.yml', REQUIRED_WINDOWS, 'windows']]) {
    for (const [id, block] of jobs(source)) {
      const steps = resolvedSteps(source, block);
      const run = steps.findIndex((s) => RUNS_SUITES.test(s));
      if (run < 0) continue;
      checked.push(`${file}/${id}`);
      let previous = named(steps, 'Configure job temporary storage');
      for (const step of want[platform]) {
        const name = step.split('\n')[0].slice('name: '.length);
        const at = named(steps, name);
        assert.ok(previous >= 0 && at > previous && at < run, `${file}/${id}：“${name}”应在配置临时存储之后、跑套件之前（${at}）`);
        assert.ok(steps[at].split('\n').includes(HOSTED_ONLY), `${file}/${id}：“${name}”只在托管机上跑`);
        assert.equal(bareStep(steps[at]), bareStep(step), `${file}/${id}：“${name}”与同工作流其他作业不逐字一致`);
        previous = at;
      }
    }
  }
  assert.deepEqual(checked.sort(), ['clued-required-tests-windows.yml/ci-suites-windows', 'clued-required-tests.yml/ci-suites',
    'clued-required-tests.yml/clued-cloud-tests', 'clued-required-tests.yml/migration-verify']);
});

test('任务 5f2ab233 T2：ci-suites-windows 跑套件那一步声明 CLUED_CI_HOST_LACKS，托管机上为 non-elevated、节点上为空', () => {
  const steps = resolvedSteps(REQUIRED_WINDOWS, jobs(REQUIRED_WINDOWS).get('ci-suites-windows') ?? '');
  const step = steps[named(steps, 'Select and run the suites declared for Windows')] ?? '';
  const value = /\n {10}CLUED_CI_HOST_LACKS: \$\{\{ (.+) \}\}\n/.exec(step)?.[1];
  assert.ok(value, 'Windows 套件那一步的 env 没有按 runner.environment 声明 CLUED_CI_HOST_LACKS');
  const lacks = (environment) => Function('runner', `return (${value});`)({ environment });
  assert.equal(lacks('github-hosted'), 'non-elevated');
  assert.equal(lacks('self-hosted'), '');
});

// Clued Task 242c07a6（PLAN-resident-property-red-20261205 §三-4）：在运行时才知道跑哪个套件的作业（跑套件那步把变量传给
// `ci-required-selection.mjs --run`/`--run-files`：上车门受影响分片的 $suite、定向测试托管作业的 $env:SUITE）能跑本平台的任何套件，
// 所以本平台有套件要应用依赖（SUITE_APP_DEPENDENCIES）时，它必须先有装依赖那一步。原有守卫只认写死在命令里的套件名，
// 看不见这类作业：托管 Windows 受影响分片三次红在 fleet-contract 缺 embedded-postgres（运行 47414219037、47415907547、
// 47420834398）。要求：名为 APP_DEPS_INSTALL、无 if:、env APP_DEPS 读前面某步（run 调 appDependencies(、读的来源都是跑套件
// 那步也读的）的 steps.<id>.outputs.app_deps、run 调 ci-deps.mjs install 并设 APP_DEPS_MARKER=1、排在跑套件那步之前。

const WORKFLOWS_DIR = new URL('../../.github/workflows/', import.meta.url);
const VARIABLE_SUITE_RUN = /ci-required-selection\.mjs --run(?:-files)? "?\$[A-Za-z_]/;
const APP_DEPS_INSTALL = 'Install the application dependencies the affected suites need';
// resolvedSteps 给出的一步：首行是第一个键，其余行缩进 8；取 name、id、if、env、run（块标量去掉 10 格缩进）。
function stepFields(step) {
  const lines = `        ${step}`.split('\n');
  const field = (key) => {
    const line = lines.find((l) => l.startsWith(`        ${key}: `));
    return line === undefined ? null : line.slice(`        ${key}: `.length).trim();
  };
  const env = {};
  const envAt = lines.indexOf('        env:');
  if (envAt >= 0) {
    for (const line of lines.slice(envAt + 1)) {
      if (line.trim() && !line.startsWith('          ')) break;
      const entry = /^ {10}([A-Za-z_][A-Za-z0-9_]*): (.*)$/.exec(line);
      if (entry) env[entry[1]] = entry[2].trim();
    }
  }
  let run = field('run');
  if (run === '|') {
    const body = [];
    for (const line of lines.slice(lines.indexOf('        run: |') + 1)) {
      if (line.trim() && !line.startsWith('          ')) break;
      body.push(line.slice(10));
    }
    run = body.join('\n').trimEnd();
  }
  return { name: field('name'), id: field('id'), condition: field('if'), env, run: run ?? '' };
}
const platformsOf = (block) => {
  const runsOn = /^ {4}runs-on: (.+)$/m.exec(block)?.[1] ?? '';
  if (runsOn.includes('${{')) return ['linux', 'win32'];
  return [/windows/i.test(runsOn) ? 'win32' : 'linux'];
};
const expressions = (env) => Object.entries(env).filter(([, value]) => value.includes('${{'));

function variableSuiteFindings(file, source) {
  const findings = [];
  for (const [id, block] of jobs(source)) {
    const steps = resolvedSteps(source, block).map(stepFields);
    const run = steps.findIndex((s) => VARIABLE_SUITE_RUN.test(s.run));
    if (run < 0) continue;
    const needing = Object.keys(SUITE_APP_DEPENDENCIES).filter((suite) => platformsOf(block).some((p) => suitePlatforms(suite).includes(p)));
    if (needing.length === 0) continue;
    const where = `${file} ${id}`;
    const apps = [...new Set(needing.map((suite) => SUITE_APP_DEPENDENCIES[suite]))].sort().join(', ');
    const install = steps.findIndex((s) => s.name === APP_DEPS_INSTALL);
    if (install < 0) {
      findings.push(`${where}：跑的套件在运行时才定、能跑 ${needing.join(', ')}（要 ${apps}），却没有“${APP_DEPS_INSTALL}”这一步`);
      continue;
    }
    const step = steps[install];
    if (step.condition !== null) findings.push(`${where}：“${APP_DEPS_INSTALL}”带条件（${step.condition}），必须每次都跑`);
    if (!/(^|\s)node scripts\/ci\/ci-deps\.mjs install /m.test(step.run)) findings.push(`${where}：“${APP_DEPS_INSTALL}”不经 ci-deps.mjs install 装`);
    if (!step.run.includes(`echo "${APP_DEPS_MARKER}=1" >> "$GITHUB_ENV"`)) findings.push(`${where}：“${APP_DEPS_INSTALL}”不设 ${APP_DEPS_MARKER}=1`);
    if (install > run) findings.push(`${where}：“${APP_DEPS_INSTALL}”不在跑套件那步之前`);
    const selectId = /^\$\{\{ steps\.([A-Za-z0-9_-]+)\.outputs\.app_deps \}\}$/.exec(step.env.APP_DEPS ?? '')?.[1];
    const select = steps.findIndex((s) => selectId !== undefined && s.id === selectId);
    if (select < 0 || select > install) {
      findings.push(`${where}：“${APP_DEPS_INSTALL}”的 APP_DEPS 不读前面某步的 app_deps 输出（${step.env.APP_DEPS ?? '没有'}）`);
      continue;
    }
    if (!/\bappDependencies\(/.test(steps[select].run)) findings.push(`${where}：APP_DEPS 读的那步（${selectId}）不调用 appDependencies(`);
    for (const [key, value] of expressions(steps[select].env)) {
      if (steps[run].env[key] !== value) findings.push(`${where}：选依赖那步（${selectId}）读 ${key}=${value}，跑套件那步读的不是它`);
    }
    if (expressions(steps[select].env).length === 0) findings.push(`${where}：选依赖那步（${selectId}）不读跑套件那步的计划或套件`);
  }
  return findings;
}

test('任务 242c07a6：在运行时才定套件的作业，本平台有套件要应用依赖时先装、每次都装、设标记，选依赖读的就是跑套件读的', () => {
  const files = readdirSync(WORKFLOWS_DIR).filter((name) => /\.ya?ml$/.test(name)).sort();
  const read = (name) => readFileSync(new URL(name, WORKFLOWS_DIR), 'utf8');
  const seen = [];
  for (const name of files) {
    for (const [id, block] of jobs(read(name))) {
      if (resolvedSteps(read(name), block).some((s) => VARIABLE_SUITE_RUN.test(stepFields(s).run))) seen.push(`${name} ${id}`);
    }
  }
  // 守卫看得见三处：上车门两个受影响分片、定向测试托管作业。
  assert.deepEqual(seen, ['clued-boarding.yml affected-part', 'clued-boarding.yml affected-part-windows', 'clued-targeted-tests.yml hosted']);
  assert.deepEqual(files.flatMap((name) => variableSuiteFindings(name, read(name))), []);
  // 反证：每种破坏都报。
  const linuxAt = BOARDING.indexOf('\n  affected-part:\n');
  const windowsAt = BOARDING.indexOf('\n  affected-part-windows:\n');
  assert.ok(linuxAt > 0 && windowsAt > linuxAt);
  const linuxPart = (edit) => BOARDING.slice(0, linuxAt) + edit(BOARDING.slice(linuxAt, windowsAt)) + BOARDING.slice(windowsAt);
  const windowsPart = (edit) => BOARDING.slice(0, windowsAt) + edit(BOARDING.slice(windowsAt));
  const installStep = `      - name: ${APP_DEPS_INSTALL}\n`;
  const dropStep = (part) => {
    const start = part.indexOf(installStep);
    const end = part.indexOf('\n      - ', start + installStep.length) + 1;
    assert.ok(start > 0 && end > start);
    return part.slice(0, start) + part.slice(end);
  };
  const where = (job) => `clued-boarding.yml ${job}`;
  assert.deepEqual(variableSuiteFindings('clued-boarding.yml', linuxPart(dropStep)),
    [`${where('affected-part')}：跑的套件在运行时才定、能跑 pinned-registries（要 apps/clued-cloud），却没有“${APP_DEPS_INSTALL}”这一步`]);
  assert.deepEqual(variableSuiteFindings('clued-boarding.yml', windowsPart(dropStep)),
    [`${where('affected-part-windows')}：跑的套件在运行时才定、能跑 fleet-contract（要 apps/clued-cloud），却没有“${APP_DEPS_INSTALL}”这一步`]);
  assert.deepEqual(variableSuiteFindings('clued-boarding.yml', windowsPart((t) => t.replace(installStep, `${installStep}        if: steps.select.outputs.app_deps != '[]'\n`))),
    [`${where('affected-part-windows')}：“${APP_DEPS_INSTALL}”带条件（steps.select.outputs.app_deps != '[]'），必须每次都跑`]);
  assert.deepEqual(variableSuiteFindings('clued-boarding.yml', windowsPart((t) => t.replace(`echo "${APP_DEPS_MARKER}=1"`, 'echo "X=1"'))),
    [`${where('affected-part-windows')}：“${APP_DEPS_INSTALL}”不设 ${APP_DEPS_MARKER}=1`]);
  assert.deepEqual(variableSuiteFindings('clued-boarding.yml', windowsPart((t) => t.replace('node scripts/ci/ci-deps.mjs install "$app"', 'echo "$app"'))),
    [`${where('affected-part-windows')}：“${APP_DEPS_INSTALL}”不经 ci-deps.mjs install 装`]);
  assert.deepEqual(variableSuiteFindings('clued-boarding.yml', windowsPart((t) => t.replace('APP_DEPS: ${{ steps.select.outputs.app_deps }}', 'APP_DEPS: "[]"'))),
    [`${where('affected-part-windows')}：“${APP_DEPS_INSTALL}”的 APP_DEPS 不读前面某步的 app_deps 输出（"[]"）`]);
  // Windows 分片按 Linux 计划选依赖：fleet-contract 不在 Linux 计划里，选出来什么也不装。
  assert.deepEqual(variableSuiteFindings('clued-boarding.yml', windowsPart((t) => t.replace('PLAN: ${{ needs.affected-plan.outputs.windows_plan }}', 'PLAN: ${{ needs.affected-plan.outputs.linux_plan }}'))),
    [`${where('affected-part-windows')}：选依赖那步（select）读 PLAN=\${{ needs.affected-plan.outputs.linux_plan }}，跑套件那步读的不是它`]);
  // 装在跑之后：装好时套件已经红了。
  const moved = windowsPart((t) => {
    const start = t.indexOf(installStep), end = t.indexOf('\n      - ', start + installStep.length) + 1;
    const step = t.slice(start, end), rest = t.slice(0, start) + t.slice(end);
    const after = rest.indexOf('\n  affected-tests:\n');
    assert.ok(after > rest.indexOf('      - name: Run the affected files\n'));
    return rest.slice(0, after) + '\n' + step.replace(/\n$/, '') + rest.slice(after);
  });
  assert.deepEqual(variableSuiteFindings('clued-boarding.yml', moved), [`${where('affected-part-windows')}：“${APP_DEPS_INSTALL}”不在跑套件那步之前`]);
});
