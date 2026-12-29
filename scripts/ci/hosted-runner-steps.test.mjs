// 托管机上跑的作业的结构约束（任务 04f9b91b 起；癸′ 删掉脚手架工作流后，对象是上车门 whimwren-boarding.yml 与两份重套件工作流）。
// 纯文本读取；上车门 gitleaks 的 R1 区间扫描三步原文真跑一遍。
// staging 会被列车强制改指：上一批没落地时 github.event.before 在检出里不存在，拿它当基线检查就报错变红。
// 所以凡是给命令传比较基线的作业，一律由 train-base 按 scripts/ci/ci-base.mjs 现算（staging 时即 stagingBaseFromCheckout；与自托管同一来源）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const text = readFileSync(new URL('../../.github/workflows/whimwren-boarding.yml', import.meta.url), 'utf8');
const SELF_HOSTED = readFileSync(new URL('../../.github/workflows/whimwren-required-tests.yml', import.meta.url), 'utf8');
const REQUIRED_WINDOWS = readFileSync(new URL('../../.github/workflows/whimwren-required-tests-windows.yml', import.meta.url), 'utf8');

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

test('上车门只在进 main 的 PR 上跑；暂存 push 由 whimwren-required-tests* 分片跑（缺陷 216），这里不跑', () => {
  assert.match(text, /pull_request:\n    types: \[opened, synchronize, reopened\]\n    branches: \[main\]/);
  assert.doesNotMatch(text, /^  push:/m);
  // 轻三项 gitleaks、trivy、contract-placement 在前（上车门 BOARDING_DEFAULT 按作业名引用），其后是 K7b 的 affected-* 作业。
  assert.deepEqual([...jobs(text).keys()].slice(0, 3), ['gitleaks', 'trivy', 'contract-placement']);
});

test('托管工作流不拿 github.event.before 当基线（staging 强制改指后它可能不存在）', () => {
  assert.doesNotMatch(text, /github\.event\.before/);
});

// 主机缺什么只由托管工作流自己声明（FABLE-hosted-windows-suites §2.3、§2.4）：唯一入口读 WHIMWREN_CI_HOST_LACKS（旧名 WHIMWREN_ 兜底），
// 不跑带 [needs:<能力>] 的用例。节点工作流若也设了它，节点上这些用例会悄悄不跑，所以 .github 下别处出现即红。
test('只有重套件 Windows 工作流与定向测试的托管 job 声明 WHIMWREN_CI_HOST_LACKS / WHIMWREN_CI_HOST_LACKS，.github 下别处出现即红', () => {
  const root = fileURLToPath(new URL('../../.github/', import.meta.url));
  const elsewhere = readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => path.join(e.parentPath ?? e.path, e.name))
    // 定向测试工作流（任务 d54f6375）的托管 job 跑在同一种托管机上，同样声明；它的节点池 job 不声明（targeted-remote.test.mjs）。
    // 重套件 Windows 工作流（任务 5f2ab233）只在 runner.environment 为 github-hosted 时取 non-elevated，节点上为空（本文件 T2）。
    // 上车门工作流（K7b，REVIEW-k7b-20261203 必须改 5）的 affected-part-windows 跑在托管 Windows（windows-2025）上，同样声明。
    .filter(file => !['workflows/whimwren-targeted-tests.yml', 'workflows/whimwren-required-tests-windows.yml',
      'workflows/whimwren-boarding.yml']
      .includes(path.relative(root, file).replaceAll('\\', '/')))
    .filter(file => /(?:WHIMWREN|WHIMWREN)_CI_HOST_LACKS/.test(readFileSync(file, 'utf8')))
    .map(file => path.relative(root, file).replaceAll('\\', '/'));
  assert.deepEqual(elsewhere, [], '只有托管工作流可以声明主机缺的能力');
});

// 任务 3435f8bf 块 1：托管 Windows 作业在跑套件前把镜像预热好的模块分析缓存复制到默认位置（快不快由非必需的
// 原 hosted-ci-suites-windows-duration 判）。它是辅助步骤，出错只能“不做”，不能让作业红，也不能拖住作业：步级上限 ≤ 2 分钟。
// 块 F（任务 1c677eab）起钉在暂存批上跑 Windows 套件的 whimwren-required-tests-windows.yml。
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

// ---- 上车门 gitleaks = R1 的区间扫描（PLAN-hosted-stale-base-20261123 第 2、3 节） ----
// 旧定义抄自已停用 gitleaks.yml 的全历史扫描，断言“现场 main 尖端 == 事件负载 base.sha”。负载 base.sha 是 PR 记录上的
// 快照：reopened、手工重跑、运行期间 main 前进都会让它和现场 main 不等，红与 PR 无关。新定义只扫 base..head，不取现场 main。
// 戊′：R1 gitleaks 作业在上车门工作流 whimwren-boarding.yml（B4 改名 whimwren-boarding.yml）；癸′：脚手架里逐字相同的那一份已删，只剩这一份。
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

test('上车门 gitleaks：候选全历史检出、先跑 train-base、受信检出有 ref，三步 R1 都在', () => {
  const block = jobs(text).get('gitleaks');
  assert.ok(block, 'whimwren-boarding.yml 没有 gitleaks 作业');
  for (const name of R1_STEPS) assert.ok(stepOf(block, name).run.length > 0, name);
  assert.ok(trustedRef(block), '上车门 gitleaks 的受信检出没有 ref');
  assert.match(block, /\n {6}- name: Check out the candidate\n[\s\S]*?\n {10}fetch-depth: 0\n {10}path: candidate\n/, '候选检出要全历史');
  assert.match(block, /\n {8}id: train-base\n/, '没有 train-base 步骤');
});

test('上车门 gitleaks 不读现场 main：作业里没有 refs/heads/main、github.com/$GITHUB_REPOSITORY、FETCH_TOKEN', () => {
  const block = jobs(text).get('gitleaks');
  assert.ok(block, 'whimwren-boarding.yml 没有 gitleaks 作业');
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
  const tmp = mkdtempSync(path.join(tmpdir(), 'boarding-gitleaks-stale-'));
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
    assert.ok(block, 'whimwren-boarding.yml 没有 gitleaks 作业');
    const [rangeStep, copyStep, scanStep] = R1_STEPS.map(name => stepOf(block, name));
    let r = run(rangeStep.run, candidate, { EVENT_NAME: 'pull_request', PR_BASE: A, PR_HEAD: H, PUSH_BASE: '' });
    assert.equal(r.code, 0, r.out);
    const out = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(l => l.split('=')));
    assert.deepEqual(out, { base: A, head: H });
    r = run(copyStep.run, ws, { BASE: A, HEAD: H, TRUSTED_BASE_SHA: A });
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(temp, 'whimwren-gitleaks', 'repo', '.gitleaks.toml'), 'utf8'), policy);
    return run(scanStep.run, ws, { BASE: A, HEAD: H });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test('上车门 gitleaks 在旧 base（负载 base.sha 落后现场 main）下照常扫 PR 区间：干净则过', { skip: noBash }, () => {
  const r = staleBaseRun({ 'src/h.txt': 'h\n' });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /scanned, no finding/);
});

test('上车门 gitleaks 在旧 base 下 PR 带假密钥则红', { skip: noBash }, () => {
  const r = staleBaseRun({ 'src/h.js': LEAK });
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /gitleaks exited 1/);
});

// ---- 任务 5f2ab233（PLAN-main-git-pin-20261201 3.1、3.3、3.5）：丁′ 把公开仓库的 main 推送重套件落到托管机，
// 两份重套件工作流却没有“按声明装 Git”，选择器入口核主次版本不符拒跑（运行 46533609046、46533608992）。托管机上
// 先装声明的 Git，步骤与本工作流逐字相同（只多托管条件，节点跳过、入口核对兜底）；Windows 托管作业进程是提权管理员，
// 声明 non-elevated。作业上限不在此调：准入门不许无门控工作流调高节点可达作业的 timeout-minutes
// （whimwren-work-admission.mjs self_hosted_timeout_raised_ungated）。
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

// 块 F（任务 1c677eab）：比对的原文取重套件工作流自己的（Linux 三个作业共用锚点那一步）。
test('任务 5f2ab233 T1：重套件工作流每个跑套件的作业在托管机上先装声明的 Git，各作业步骤逐字一致', () => {
  const want = {
    linux: [hostedStep(SELF_HOSTED, 'whimwren-cloud-tests', 'Prepare declared Git')],
    windows: [hostedStep(REQUIRED_WINDOWS, 'ci-suites-windows', 'Cache declared MinGit archive'),
      hostedStep(REQUIRED_WINDOWS, 'ci-suites-windows', 'Prepare declared Git')],
  };
  for (const steps of Object.values(want)) for (const step of steps) assert.ok(step, '重套件工作流的 Git 准备步骤还在');
  const checked = [];
  for (const [file, source, platform] of [['whimwren-required-tests.yml', SELF_HOSTED, 'linux'], ['whimwren-required-tests-windows.yml', REQUIRED_WINDOWS, 'windows']]) {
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
  assert.deepEqual(checked.sort(), ['whimwren-required-tests-windows.yml/ci-suites-windows', 'whimwren-required-tests.yml/ci-suites',
    'whimwren-required-tests.yml/whimwren-cloud-tests', 'whimwren-required-tests.yml/migration-verify']);
});

test('任务 5f2ab233 T2：ci-suites-windows 跑套件那一步声明 WHIMWREN_CI_HOST_LACKS（过渡期旧名同值），托管机上为 non-elevated、节点上为空', () => {
  const steps = resolvedSteps(REQUIRED_WINDOWS, jobs(REQUIRED_WINDOWS).get('ci-suites-windows') ?? '');
  const step = steps[named(steps, 'Select and run the suites declared for Windows')] ?? '';
  const value = /\n {10}WHIMWREN_CI_HOST_LACKS: \$\{\{ (.+) \}\}\n/.exec(step)?.[1];
  assert.ok(value, 'Windows 套件那一步的 env 没有按 runner.environment 声明 WHIMWREN_CI_HOST_LACKS');
  assert.equal(/\n {10}WHIMWREN_CI_HOST_LACKS: \$\{\{ (.+) \}\}\n/.exec(step)?.[1], value, '旧名过渡期同值');
  const lacks = (environment) => Function('runner', `return (${value});`)({ environment });
  assert.equal(lacks('github-hosted'), 'non-elevated');
  assert.equal(lacks('self-hosted'), '');
});

// 任务 ae9796a9：CI 里装或解的 .deb 只认 config/ci-toolchain.json 钉住的 SHA-256（scripts/ci/pinned-deb.mjs 取包）。
// 原先 libicu60 从 archive.ubuntu.com 的 pool 直接下了就 dpkg -i，Git 取 noble-updates 当时的候选（修订号会移动）。
// .github 下哪一步直接下 .deb、用 apt 装或下包，或装、解 .deb 却不经 pinned-deb.mjs，即红。
test('任务 ae9796a9：.github 下的 .deb 都经 pinned-deb.mjs 按钉住的 SHA-256 取，不直接从可变上游下包', () => {
  // 先去掉注释行再判：注释里提到 pinned-deb.mjs 不算经它取包，注释里的命令也不算命令。
  const verdict = (step) => {
    const body = step.replace(/^\s*#.*$/gm, '');
    return {
      fetch: /\bapt(?:-get)?\b[^\n;&|]*\s(?:install|download)\b|\b(?:curl|wget)\b[^\n]*\.deb\b|ubuntu\.com\/ubuntu\/pool\//.test(body),
      dpkg: /\bdpkg(?:-deb)?\b[^\n;&|]*\s(?:-[A-Za-z]*[iIxXR][A-Za-z]*|--install|--extract|--vextract|--raw-extract|--unpack)\b/.test(body)
        && !body.includes('scripts/ci/pinned-deb.mjs'),
    };
  };
  // 内联样例：选项夹在命令与动词之间、注释提路径都要命中；查询类命令不误报。防判定改回只认紧邻写法。
  const samples = [
    ['sudo apt-get install -y git', { fetch: true, dpkg: false }],
    ['sudo apt-get -y install x', { fetch: true, dpkg: false }],
    ['sudo apt-get -qq install x', { fetch: true, dpkg: false }],
    ['apt-get -o Dir=x download git', { fetch: true, dpkg: false }],
    ['curl -fsSLO https://example.invalid/a.deb', { fetch: true, dpkg: false }],
    ['wget http://archive.ubuntu.com/ubuntu/pool/main/i/icu/x', { fetch: true, dpkg: false }],
    ['sudo dpkg -i a.deb', { fetch: false, dpkg: true }],
    ['sudo dpkg -x a.deb out', { fetch: false, dpkg: true }],
    ['sudo dpkg --extract a.deb out', { fetch: false, dpkg: true }],
    ['sudo dpkg --force-confold -i a.deb', { fetch: false, dpkg: true }],
    ['dpkg-deb -R a b', { fetch: false, dpkg: true }],
    ['dpkg-deb --raw-extract a b', { fetch: false, dpkg: true }],
    ['sudo dpkg --unpack a.deb', { fetch: false, dpkg: true }],
    ['# 包由 scripts/ci/pinned-deb.mjs 取\nsudo dpkg -i a.deb', { fetch: false, dpkg: true }],
    ['node scripts/ci/pinned-deb.mjs libicu60 "$RUNNER_TEMP"\nsudo dpkg -i "$RUNNER_TEMP"/libicu60.deb', { fetch: false, dpkg: false }],
    ['dpkg -l | grep libicu', { fetch: false, dpkg: false }],
    ['dpkg --audit', { fetch: false, dpkg: false }],
    ['dpkg --print-architecture', { fetch: false, dpkg: false }],
    ['dpkg-query -W -f=\'${Version}\' git', { fetch: false, dpkg: false }],
    ['sudo apt-get update', { fetch: false, dpkg: false }],
    ['apt-cache policy git', { fetch: false, dpkg: false }],
    ['  # sudo apt-get install -y git\n  # sudo dpkg -i a.deb', { fetch: false, dpkg: false }],
  ];
  for (const [step, expected] of samples) assert.deepEqual(verdict(step), expected, `样例判错：${JSON.stringify(step)}`);

  const root = fileURLToPath(new URL('../../.github/', import.meta.url));
  const findings = [];
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    const rel = path.relative(root, file).replaceAll('\\', '/');
    const steps = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
      .split(/\n {4,}- (?=&|(?:name|uses|run|if|id|shell|env|with|timeout-minutes|working-directory|continue-on-error):)/);
    for (const step of steps) {
      const name = /^(?:&\S+\n\s+)?name: (.+)$/m.exec(step)?.[1] ?? step.split('\n')[0];
      const { fetch, dpkg } = verdict(step);
      if (fetch) findings.push(`${rel}「${name}」：直接从上游下包`);
      if (dpkg) findings.push(`${rel}「${name}」：装或解 .deb 却不经 scripts/ci/pinned-deb.mjs`);
    }
  }
  assert.deepEqual(findings, []);
});

// Task cebb0699（方案 A）：affected-plan 作业为两个平台分别取实测秒数、分别传给 affected-plan.mjs；取不到只退回仓库表。
test('affected-plan 作业分平台传入实测秒数，取实测只读、不挡上车', () => {
  const block = jobs(text).get('affected-plan');
  assert.ok(block, 'whimwren-boarding.yml 没有 affected-plan 作业');
  assert.match(block, /permissions:\n      actions: read\n      contents: read\n/, '取运行列表和日志要 actions: read，其余只读');
  for (const [flavor, workflow] of [['linux', 'whimwren-required-tests.yml'], ['windows', 'whimwren-required-tests-windows.yml']]) {
    const start = block.indexOf(`        id: seconds-${flavor}\n`);
    assert.ok(start >= 0, `缺 seconds-${flavor} 步骤`);
    const step = block.slice(start, block.indexOf('\n      - ', start));
    assert.match(step, /continue-on-error: true/);
    assert.ok(step.includes(`WHIMWREN_SHARD_WORKFLOW: ${workflow}`), `seconds-${flavor} 读 ${workflow} 的实测`);
    assert.ok(step.includes(`WHIMWREN_SHARD_WORKFLOW: ${workflow}`), `seconds-${flavor} 过渡期旧名同值（可信基线上的旧脚本只认旧名）`);
    assert.match(step, /node trusted\/scripts\/ci\/shard-seconds-latest\.mjs/);
    assert.match(step, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  }
  assert.match(block, /SECONDS_LINUX: \$\{\{ steps\.seconds-linux\.outputs\.shard_seconds \}\}/);
  assert.match(block, /SECONDS_WINDOWS: \$\{\{ steps\.seconds-windows\.outputs\.shard_seconds \}\}/);
  assert.match(block, /affected-plan\.mjs --platform linux [^\n]*\$\{linux_seconds_args\[@\]\}/);
  assert.match(block, /affected-plan\.mjs --platform win32 [^\n]*\$\{windows_seconds_args\[@\]\}/);
  // 受信基线的脚本还没有 --seconds-json 时不传（同 --root 的做法），不让未知参数挡上车。
  assert.match(block, /grep -q -- "'--seconds-json'" trusted\/scripts\/ci\/affected-plan\.mjs/);
});

// Task 1829cb40: affected-part had no timeout-minutes, so a hung Prepare declared Git step ran to
// GitHub's 360-minute default and the train waited 4 hours. Both platforms' parts carry a job
// limit, and the Linux Prepare declared Git step (the pinned .deb fetch) carries a step limit.
test('任务 1829cb40：affected-part 两平台作业与 Prepare declared Git 步骤都有时限，不走 360 分钟默认', () => {
  for (const id of ['affected-part', 'affected-part-windows']) {
    const block = jobs(text).get(id);
    assert.ok(block, `whimwren-boarding.yml 没有 ${id} 作业`);
    const head = block.slice(0, block.indexOf('\n    steps:'));
    const limit = /\n {4}timeout-minutes:\s*(\d+)\s*\n/.exec(head);
    assert.ok(limit && Number(limit[1]) <= 90, `${id} 作业有 timeout-minutes 且 ≤ 90：${limit?.[1] ?? '没有'}`);
  }
  const linux = jobs(text).get('affected-part');
  const start = linux.indexOf('      - name: Prepare declared Git\n');
  assert.ok(start >= 0, 'affected-part 缺 Prepare declared Git 步骤');
  const step = linux.slice(start, linux.indexOf('\n      - ', start));
  const stepLimit = /\n {8}timeout-minutes:\s*(\d+)\s*\n/.exec(step);
  assert.ok(stepLimit && Number(stepLimit[1]) <= 10, `Prepare declared Git 步级 timeout-minutes 且 ≤ 10：${stepLimit?.[1] ?? '没有'}`);
});
