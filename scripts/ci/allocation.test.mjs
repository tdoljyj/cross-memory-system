// 算力分配（任务 0365176c，规划 PLAN-targeted-balanced-allocation-20261130 第 2 节、第 6 节第 3 步②⑤）：
// placement 只查表；作业级判断与选机都是纯函数，夹具里的节点一律用假名，源码里不许出现任何登记节点的名字。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// 模块在用例里加载：修前它不存在，各条用例各自红。
const allocation = () => import('./allocation.mjs');

// 丁′（PLAN-cicd-endstate-v3-20261130 1.4、2.2）：服务端不再有“模式”，落点只跟仓库可见性走。五类作业（发布照旧，不在表里）。
const JOB_KINDS = ['admission', 'trainBeat', 'boarding', 'required', 'targeted'];
const TABLE = {
  public: { admission: 'hosted', trainBeat: 'hosted', boarding: 'hosted', required: 'hosted', targeted: 'hosted' },
  private: { admission: 'hosted', trainBeat: 'hosted', boarding: 'node', required: 'node', targeted: 'node' },
};
const cellOf = (placed, job) => (job === 'targeted' ? placed.targeted.overflow : placed[job]);

test('丁′①placement：公开/私有 × 五类作业逐格；私有无在线节点 runner 时只有重套件落托管兜底；源码里搜不到 mode', async () => {
  const { placement, JOBS } = await allocation();
  assert.deepEqual([...JOBS], JOB_KINDS);
  for (const visibility of ['public', 'private']) {
    for (const nodeRunnersOnline of [true, false]) {
      const placed = placement({ visibility, nodeRunnersOnline });
      assert.deepEqual(Object.keys(placed).sort(), [...JOB_KINDS].sort(), visibility);
      for (const job of JOB_KINDS) {
        const want = visibility === 'private' && job === 'required' && !nodeRunnersOnline ? 'hosted' : TABLE[visibility][job];
        assert.equal(cellOf(placed, job), want, `${visibility}/节点在线=${nodeRunnersOnline}/${job}`);
      }
    }
  }
  for (const visibility of [undefined, null, '']) assert.equal(placement({ visibility }).required, 'hosted', `读不到按公开：${visibility}`);
  assert.equal(placement({ visibility: 'internal' }).required, 'node', '不是公开就不上托管机');
  // 定向测试那一格照旧：公开且托管有排队或未接时不溢出，私有只去节点 runner。
  assert.equal(placement({ visibility: 'public', hostedQueued: true }).targeted.overflow, null);
  assert.equal(placement({ visibility: 'private', hostedRefused: true }).targeted.overflow, 'node');
  const source = readFileSync(path.join(ROOT, 'scripts/ci/allocation.mjs'), 'utf8');
  assert.doesNotMatch(source, /\bmodes?\b|direct|hosted-train|node-train/i, 'allocation.mjs 里不再有模式');
  assert.doesNotMatch(source, /^import |process\.|readFileSync|fetch\(/m, 'allocation.mjs 只查表，不读任何东西');
});

const NODE_LINUX = ['self-hosted', 'Linux', 'X64', 'clued', 'pool-general', 'trust-internal'];
const NODE_WINDOWS = ['self-hosted', 'Windows', 'X64', 'clued', 'pool-general', 'trust-internal', 'cap-node24', 'cap-python312'];
const online = (labels, extra = {}) => ({ name: 'rn', status: 'online', busy: true, labels: labels.map((name) => ({ name })), ...extra });

test('丁′④place：私有且没有在线合格节点 runner → 托管标签；有则节点标签；公开一律托管、不读 runner', async () => {
  const { placeOutputs } = await import('./clued-place.mjs');
  const staging = { event: 'push', ref: 'refs/heads/clued-train/staging', actor: 'clued-admission[bot]' };
  const outputs = (extra) => placeOutputs({ ...staging, ...extra });
  const pub = outputs({ visibility: 'public', runners: undefined });
  assert.deepEqual([pub.run, JSON.parse(pub.linux), JSON.parse(pub.linux_docker), JSON.parse(pub.windows)],
    [true, 'ubuntu-24.04', 'ubuntu-24.04', 'windows-2025']);
  const none = outputs({ visibility: 'private', runners: [] });
  assert.deepEqual([JSON.parse(none.linux), JSON.parse(none.windows)], ['ubuntu-24.04', 'windows-2025'], '私有、没有任何节点 runner：托管兜底');
  const offline = outputs({ visibility: 'private', runners: [online(NODE_LINUX, { status: 'offline' }), online(NODE_WINDOWS, { status: 'offline' })] });
  assert.deepEqual([JSON.parse(offline.linux), JSON.parse(offline.windows)], ['ubuntu-24.04', 'windows-2025'], '离线的不算');
  const linuxOnly = outputs({ visibility: 'private', runners: [online(NODE_LINUX)] });
  assert.deepEqual(JSON.parse(linuxOnly.linux), NODE_LINUX, '在线（忙也算，作业排着等它）就上节点');
  assert.equal(JSON.parse(linuxOnly.windows), 'windows-2025', '每个平台各自判定');
  assert.equal(JSON.parse(linuxOnly.linux_docker), 'ubuntu-24.04', '带 docker 能力的那组没有合格 runner：托管');
  const both = outputs({ visibility: 'private', runners: [online([...NODE_LINUX, 'cap-docker-linux']), online(NODE_WINDOWS)] });
  assert.deepEqual([JSON.parse(both.linux), JSON.parse(both.linux_docker), JSON.parse(both.windows)],
    [NODE_LINUX, [...NODE_LINUX, 'cap-docker-linux'], NODE_WINDOWS]);
  const unread = outputs({ visibility: 'private', runners: null });
  assert.deepEqual(JSON.parse(unread.linux), NODE_LINUX, '私有读不到 runner 列表：照表上节点，不凭猜测花托管额度');
  assert.match(unread.reason, /读不到/);
  // 资格：只有 main 推送与列车登录名单里的 bot 推暂存才真跑；其余作业带 -skipped 名字不跑。
  for (const actor of ['clued-ci-checks-turing-20261018[bot]', 'clued-admission[bot]']) assert.equal(outputs({ visibility: 'public', actor }).run, true, actor);
  assert.equal(outputs({ visibility: 'public', actor: 'someone' }).run, false);
  assert.equal(placeOutputs({ event: 'push', ref: 'refs/heads/main', actor: 'someone', visibility: 'public' }).run, true);
  assert.equal(placeOutputs({ event: 'pull_request', ref: 'refs/pull/9/merge', actor: 'o', visibility: 'public' }).run, false);
});

test('丁′②重套件两份工作流：没有 pull_request、workflow_dispatch 触发，没有 admission-gate；只由 main 与 clued-train/staging 推送触发，首个作业 place 在托管 slim', async () => {
  const { workflowJobs, workflowTriggers } = await import('./clued-work-admission.mjs');
  for (const file of ['clued-required-tests.yml', 'clued-required-tests-windows.yml']) {
    const text = readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8').replace(/\r\n/g, '\n');
    const triggers = workflowTriggers(text);
    assert.doesNotMatch(triggers, /pull_request|workflow_dispatch|schedule|workflow_run/, `${file}：开一个 PR，它的 head 上不跑重套件`);
    assert.equal(triggers, 'on:\n  push:\n    branches: [main, clued-train/staging]', file);
    const jobs = workflowJobs(text);
    assert.ok(!jobs.some((job) => job.name === 'admission-gate'), `${file}：不再有等节点准入的门作业`);
    assert.equal(jobs[0].name, 'place', `${file}：首个作业是 place`);
    assert.ok(jobs[0].lines.includes('    runs-on: ubuntu-slim'), `${file}：place 在托管 slim`);
    for (const job of jobs.slice(1)) {
      assert.ok(job.lines.includes('    needs: place'), `${file}/${job.name} needs place`);
      const runsOn = job.lines.find((line) => line.startsWith('    runs-on:'));
      assert.match(runsOn, /^    runs-on: \$\{\{ fromJSON\(needs\.place\.outputs\.(linux|linux_docker|windows)\) \}\}$/, `${file}/${job.name}`);
      assert.ok(job.lines.includes("    if: needs.place.outputs.run == 'true'"), `${file}/${job.name}：只在 place 判定该跑时跑`);
    }
  }
});

const LABELS = ['self-hosted', 'Windows', 'X64', 'clued', 'pool-general', 'trust-internal', 'cap-node24', 'cap-python312'];
const runner = (name, site, extra = {}) => ({ name, status: 'online', busy: false,
  labels: [...LABELS, `site-${site}`].map((label) => ({ name: label })), ...extra });
const queued = (labels, extra = {}) => ({ status: 'queued', runner_name: '', labels, ...extra });

test('作业级判断：托管排队只数托管作业；没被接走就结束才算托管未接；能落到目标 runner 的排队作业', async () => {
  const { hostedJobsQueued, neverPickedUp, jobsQueuedFor } = await allocation();
  const jobs = [queued(['ubuntu-24.04']), queued(LABELS), { status: 'in_progress', runner_name: 'GitHub Actions 2', labels: ['windows-2025'] }];
  assert.deepEqual(hostedJobsQueued(jobs), [jobs[0]], '自托管的排队作业和在跑的托管作业都不算');
  assert.deepEqual(hostedJobsQueued([]), []);
  assert.ok(neverPickedUp({ status: 'completed', conclusion: 'failure', runner_name: null, steps: [] }));
  assert.ok(neverPickedUp({ status: 'completed', conclusion: 'failure', runner_name: '' }));
  assert.ok(!neverPickedUp({ status: 'completed', conclusion: 'failure', runner_name: 'GitHub Actions 2', steps: [{ name: 'Set up job' }] }), '分到过 runner 的是测试自己红');
  assert.ok(!neverPickedUp({ status: 'completed', conclusion: 'skipped', runner_name: null, steps: [] }), 'if 不成立的作业是跳过');
  assert.ok(!neverPickedUp({ status: 'completed', conclusion: 'cancelled', runner_name: null, steps: [] }), '被撤的不是没接');
  assert.ok(!neverPickedUp({ status: 'queued', runner_name: null, steps: [] }));
  const own = [...LABELS, 'site-beta'];
  assert.deepEqual(jobsQueuedFor([queued(LABELS)], own).length, 1, '所要标签全部包含在目标 runner 标签里');
  assert.deepEqual(jobsQueuedFor([queued(LABELS.map((label) => label.toUpperCase()))], own).length, 1, '标签不分大小写');
  assert.deepEqual(jobsQueuedFor([queued([...LABELS, 'site-alpha'])], own), [], '指到别的节点的作业落不到它上面');
  assert.deepEqual(jobsQueuedFor([queued(['ubuntu-24.04'])], own), []);
  assert.deepEqual(jobsQueuedFor([{ status: 'in_progress', runner_name: 'x', labels: LABELS }], own), [], '已被接走的不算排队');
});

// 节点登记（node-profiles.json 的形状）：站点标签 site-<site> 与心跳工作流的 site_label、ci_health.py 取自这同一来源。
const host = (name, site, extra = {}) => ({ hostname: `host-${name}`, site, state: 'active', windows_runner: { name: `rn-${name}-win` }, ...extra });
const PROFILES = { hosts: [host('alpha', 'alpha'), host('beta', 'beta'), host('gamma', 'gamma')] };

test('⑤选机：只选别的节点上空闲的 runner，标签只认它所在主机在节点登记里的 site-<site>；换发起节点结果对称', async () => {
  const { spillRunner } = await allocation();
  const alpha = runner('rn-alpha-win', 'alpha');
  const beta = runner('rn-beta-win', 'beta');
  const pick = (options) => spillRunner({ runners: [alpha, beta], jobLabels: LABELS, queuedJobs: [], profiles: PROFILES, ...options });
  const fromAlpha = pick({ ownRunnerNames: ['rn-alpha-win'] });
  assert.deepEqual({ runner: fromAlpha.runner?.name, label: fromAlpha.label }, { runner: 'rn-beta-win', label: 'site-beta' });
  const fromBeta = pick({ ownRunnerNames: ['rn-beta-win'] });
  assert.deepEqual({ runner: fromBeta.runner?.name, label: fromBeta.label }, { runner: 'rn-alpha-win', label: 'site-alpha' }, '对称');
  assert.deepEqual(fromAlpha.labels, [...LABELS, 'site-beta'], '带回目标 runner 的全部标签，供让出判定用');

  const spill = (runners, options = {}) => spillRunner({ runners, ownRunnerNames: ['rn-alpha-win'], jobLabels: LABELS, queuedJobs: [], profiles: PROFILES, ...options });
  const onlyOwn = spill([alpha]);
  assert.equal(onlyOwn.runner, null, '只有发起节点自己的 runner 空闲：不派');
  assert.match(onlyOwn.reason, /没有别的节点/);
  for (const [why, other] of [['忙', { busy: true }], ['离线', { status: 'offline' }]]) {
    assert.equal(spill([alpha, runner('rn-beta-win', 'beta', other)]).runner, null, why);
  }
  const linux = { name: 'rn-beta-linux', status: 'online', busy: false, labels: ['self-hosted', 'Linux', 'X64', 'clued', 'site-beta'].map((name) => ({ name })) };
  assert.equal(spill([alpha, linux]).runner, null, '标签不含作业那一组的不是目标');

  const waiting = pick({ ownRunnerNames: ['rn-alpha-win'], queuedJobs: [queued(LABELS)] });
  assert.equal(waiting.runner, null, '有能落到目标 runner 的作业在排：不派');
  assert.match(waiting.reason, /在排/);
  const elsewhere = pick({ ownRunnerNames: ['rn-alpha-win'], queuedJobs: [queued([...LABELS, 'site-alpha'])] });
  assert.equal(elsewhere.runner?.name, 'rn-beta-win', '只能落到发起节点自己 runner 上的排队作业不挡');

  // 标签只认登记的站点：runner 身上别的标签（哪怕排序在前、发起节点都不带）一律不用。
  const extra = runner('rn-beta-win', 'beta', { labels: [...LABELS, 'a-extra', 'site-beta'].map((name) => ({ name })) });
  assert.deepEqual(spill([alpha, extra]).label, 'site-beta', '不取“排序第一个、发起节点不带的标签”');
  const unregistered = spill([alpha, runner('rn-delta-win', 'delta')]);
  assert.equal(unregistered.runner, null, '节点登记里没有这个 runner：不知道它在哪个站点，不派');
  assert.match(unregistered.reason, /登记/);
  const unlabelled = spill([alpha, runner('rn-beta-win', 'beta', { labels: [...LABELS, 'a-extra'].map((name) => ({ name })) })]);
  assert.equal(unlabelled.runner, null, '登记在 beta 站点、身上却没带 site-beta：按标签派不到它');
  assert.match(unlabelled.reason, /site-beta/);
  const sameSite = spill([alpha, beta], { profiles: { hosts: [...PROFILES.hosts, host('beta2', 'alpha')] }, ownRunnerNames: ['rn-alpha-win'] });
  assert.equal(sameSite.runner?.name, 'rn-beta-win', '别的站点照常');
  const twin = spill([alpha, runner('rn-beta2-win', 'alpha')], { profiles: { hosts: [...PROFILES.hosts, host('beta2', 'alpha')] } });
  assert.equal(twin.runner, null, '与发起节点同站点：site 标签分不开两台，不当溢出目标');
  assert.match(twin.reason, /标签/);

  const gamma = runner('rn-gamma-win', 'gamma');
  const third = spill([alpha, runner('rn-beta-win', 'beta', { busy: true }), gamma]);
  assert.deepEqual({ runner: third.runner?.name, label: third.label }, { runner: 'rn-gamma-win', label: 'site-gamma' }, '登记表里加一行就纳入，不改代码');
});

test('⑤站点标签与心跳工作流同源：真实节点登记里每台在役主机的 Windows runner 在心跳矩阵里配的 site_label 就是 site-<site>', () => {
  const profiles = JSON.parse(readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
  const heartbeat = readFileSync(path.join(ROOT, '.github/workflows/clued-ci-runner-heartbeat.yml'), 'utf8').replace(/\r\n/g, '\n');
  const pairs = new Map([...heartbeat.matchAll(/- runner_name: (\S+)\n\s+site_label: (\S+)/g)].map((match) => [match[1], match[2]]));
  const active = profiles.hosts.filter((each) => each.state === 'active' && each.windows_runner);
  assert.ok(active.length > 0);
  for (const each of active) assert.equal(pairs.get(each.windows_runner.name), `site-${each.site}`, each.windows_runner.name);
});

test('⑤源码里没有机器名：分配、派发、工作流都不出现任何登记节点的主机名、站点标签、runner 名', () => {
  const profiles = JSON.parse(readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
  const names = new Set();
  for (const host of profiles.hosts) {
    for (const value of [host.hostname, host.hostname.split('-')[0], host.host_id, `site-${host.site}`]) names.add(value.toLowerCase());
    for (const each of [host.windows_runner, host.linux_runner, ...(host.additional_linux_runners ?? [])].filter(Boolean)) {
      for (const value of [each.name, each.route_label].filter(Boolean)) names.add(value.toLowerCase());
    }
  }
  assert.ok(names.size >= 6, '登记表里读得到名字');
  const findings = [];
  for (const file of ['scripts/ci/allocation.mjs', 'scripts/ci/targeted-remote.mjs', '.github/workflows/clued-targeted-tests.yml']) {
    const source = readFileSync(path.join(ROOT, file), 'utf8').toLowerCase();
    for (const name of names) if (new RegExp(`(^|[^a-z0-9])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(source)) findings.push(`${file}: ${name}`);
  }
  assert.deepEqual(findings, []);
});
