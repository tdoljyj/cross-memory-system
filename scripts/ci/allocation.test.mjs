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

const MODES = ['direct', 'hosted-train', 'node-train'];
const REQUIRED = { direct: 'hosted', 'hosted-train': 'hosted', 'node-train': 'node' };
const TRAIN_BEAT = { direct: null, 'hosted-train': 'hosted', 'node-train': null };
const SHADOW = { direct: 'node', 'hosted-train': 'node', 'node-train': null };

test('②placement：三态 × 公开/私有 × 托管未接 × 托管排队逐格，公开只去托管机、私有只去节点 runner，没有一格两处都派', async () => {
  const { placement, MODES: exported } = await allocation();
  assert.deepEqual([...exported], MODES);
  let cells = 0;
  for (const mode of MODES) {
    for (const visibility of ['public', 'private']) {
      for (const hostedRefused of [false, true]) {
        for (const hostedQueued of [false, true]) {
          const cell = `${mode}/${visibility}/未接=${hostedRefused}/排队=${hostedQueued}`;
          const placed = placement({ mode, visibility, hostedQueued, hostedRefused });
          // 七项跟着模式走，托管够不够用都不逐作业溢出（规划 3.5）。
          assert.equal(placed.required, REQUIRED[mode], cell);
          assert.equal(placed.admission, 'hosted', cell);
          assert.equal(placed.trainBeat, TRAIN_BEAT[mode], cell);
          assert.equal(placed.shadow, SHADOW[mode], cell);
          const { overflow, reason } = placed.targeted;
          assert.ok(overflow === null || typeof overflow === 'string', `${cell}: 溢出去向是一处或没有，不是一组`);
          if (visibility === 'private') {
            assert.equal(overflow, 'node', `${cell}: 私有只溢出到节点 runner，不受托管状态影响`);
          } else if (hostedRefused || hostedQueued) {
            assert.equal(overflow, null, `${cell}: 托管未接或有排队时不溢出，也不改去节点 runner`);
            assert.match(reason, hostedRefused ? /托管未接/ : /排队/, cell);
          } else {
            assert.equal(overflow, 'hosted', `${cell}: 公开且托管无排队溢出到托管机`);
          }
          assert.equal(overflow === null, reason !== null, `${cell}: 不溢出必有原因，溢出不带原因`);
          cells += 1;
        }
      }
    }
  }
  assert.equal(cells, 24);
});

test('②placement：可见性读不到按公开；模式不认识就抛；纯函数不读环境', async () => {
  const { placement } = await allocation();
  for (const visibility of [undefined, null, '']) {
    assert.equal(placement({ mode: 'direct', visibility }).targeted.overflow, 'hosted', String(visibility));
  }
  assert.equal(placement({ mode: 'direct', visibility: 'internal' }).targeted.overflow, 'node', '不是公开就不上托管机');
  for (const mode of [undefined, 'hosted', 'NODE-TRAIN']) assert.throws(() => placement({ mode, visibility: 'public' }), /mode/, String(mode));
  const source = readFileSync(path.join(ROOT, 'scripts/ci/allocation.mjs'), 'utf8');
  assert.doesNotMatch(source, /^import |process\.|readFileSync|fetch\(/m, 'allocation.mjs 只查表，不读任何东西');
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
