// 任务 57445713（PLAN-57445713-cd-status-20261211 §三 第 3 步）：Worker 发布（deploy、release）的全绿门与尖端判定。
// 判定只在 work/independent-ci-resident-v1/rollout/fleet/release-admission.mjs 一处：必需检查从 rules/branches/main 规则集读
// （requiredActionsChecks），本次提交的每项必需检查都要 success，且本次提交必须是 main 尖端，否则 not_tip；多项不符一次报全。
// 工作流在 deploy、release 读任何生产凭据、消费 Grant、改任何生产对象之前跑这一门。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as admission from '../../work/independent-ci-resident-v1/rollout/fleet/release-admission.mjs';

const ADMISSION = fileURLToPath(new URL('../../work/independent-ci-resident-v1/rollout/fleet/release-admission.mjs', import.meta.url));
const workflow = readFileSync(new URL('../../.github/workflows/whimwren-cloud-production-release.yml', import.meta.url), 'utf8');
const repository = 'tdoljyj/cross-memory-system';
const base = `repos/${repository}`;
const commit = 'c'.repeat(40), other = '0'.repeat(40), first = 'a'.repeat(40), second = 'b'.repeat(40), tree = 'e'.repeat(40);
const ACTIONS = 15368;
const required = ['hosted-ci-suites', 'hosted-whimwren-cloud-tests', 'hosted-migration-verify'];

// 假 GitHub：规则集两条 required_status_checks（另有一项非 Actions 的检查，门不认它），main 的 ref，提交与第二父，逐项检查。
function github({ tip = commit, compare = 'behind', runs = {}, parentRuns = null, sameTree = false } = {}) {
  const requests = [];
  const api = async endpoint => {
    requests.push(endpoint);
    if (endpoint === `${base}/git/ref/heads/main`) return { ref: 'refs/heads/main', object: { type: 'commit', sha: tip } };
    if (endpoint === `${base}/compare/main...${commit}`) return { status: compare };
    if (endpoint === `${base}/commits/${commit}`) return { sha: commit, parents: [{ sha: first }, ...(parentRuns ? [{ sha: second }] : [])],
      commit: { tree: { sha: tree }, committer: { date: '2026-12-11T01:00:00Z' } } };
    if (endpoint === `${base}/commits/${second}`) return { sha: second, commit: { tree: { sha: sameTree ? tree : 'f'.repeat(40) } } };
    if (endpoint === `${base}/rules/branches/main?per_page=100&page=1`) return [
      { type: 'pull_request' },
      { type: 'required_status_checks', parameters: { required_status_checks: required.slice(0, 2).map(context => ({ context, integration_id: ACTIONS })) } },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: required[2], integration_id: ACTIONS },
        { context: 'whimwren-work-admission', integration_id: 5368905 }] } },
    ];
    const check = /^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs\?check_name=([^&]+)&app_id=15368&filter=all&per_page=100&page=1$/.exec(endpoint);
    if (check) {
      const [, at, name] = check;
      const table = at === commit ? runs : at === second ? parentRuns ?? {} : {};
      const states = [].concat(table[decodeURIComponent(name)] ?? (at === commit && !parentRuns ? 'success' : []));
      const rows = states.map((state, i) => ({ id: i + 1, name: decodeURIComponent(name), app: { id: ACTIONS }, head_sha: at,
        started_at: '2026-12-11T00:30:00Z', status: ['queued', 'in_progress'].includes(state) ? state : 'completed',
        conclusion: ['queued', 'in_progress'].includes(state) ? null : state }));
      return { total_count: rows.length, check_runs: rows };
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
  return { api, requests };
}

const refusal = async promise => {
  const error = await promise.then(() => assert.fail('the gate admitted'), e => e);
  assert.equal(error.code, 'WORKER_RELEASE_REFUSED', String(error.stack));
  return error.detail;
};

test('全绿且是 main 尖端：放行', async () => {
  const { api, requests } = github();
  assert.equal(typeof admission.admitWorkerRelease, 'function', 'release-admission.mjs 导出 admitWorkerRelease');
  const answer = await admission.admitWorkerRelease({ api, repository, commit });
  assert.deepEqual(answer.evidence, [commit]);
  // 必需检查从规则集读：每一项 Actions 检查都按名字读过，非 Actions 的那项不读。
  for (const name of required) assert.ok(requests.some(r => r.includes(`check_name=${name}&`)), name);
  assert.ok(!requests.some(r => r.includes('whimwren-work-admission')));
});

test('必需检查未全绿：拒，逐项列出每一项不绿的检查', async () => {
  const { api } = github({ runs: { 'hosted-whimwren-cloud-tests': 'failure', 'hosted-migration-verify': ['success', 'in_progress'] } });
  const detail = await refusal(admission.admitWorkerRelease({ api, repository, commit }));
  assert.deepEqual(detail.checks.map(c => [c.code, c.field]).sort(),
    [['check_not_green', 'hosted-migration-verify'], ['check_not_green', 'hosted-whimwren-cloud-tests']]);
  assert.ok(!detail.checks.some(c => c.code === 'not_tip'));
});

test('缺一项必需检查也算未全绿', async () => {
  const { api } = github({ runs: { 'hosted-ci-suites': [] } });
  const detail = await refusal(admission.admitWorkerRelease({ api, repository, commit }));
  assert.deepEqual(detail.checks.map(c => [c.code, c.field]), [['check_not_green', 'hosted-ci-suites']]);
});

test('全绿但不是 main 尖端：以 not_tip 停下', async () => {
  const { api, requests } = github({ tip: other });
  const detail = await refusal(admission.admitWorkerRelease({ api, repository, commit }));
  assert.deepEqual(detail.checks, [{ code: 'not_tip', field: 'refs/heads/main', actual: other, expected: commit }]);
  // 过时还是改写分开记：main 前进了是 behind。
  assert.equal(detail.status, 'behind');
  assert.ok(requests.includes(`${base}/compare/main...${commit}`));
});

test('既不是尖端又有检查不绿：一次报全', async () => {
  const { api } = github({ tip: other, compare: 'diverged', runs: { 'hosted-ci-suites': 'cancelled' } });
  const detail = await refusal(admission.admitWorkerRelease({ api, repository, commit }));
  assert.deepEqual(detail.checks.map(c => c.code).sort(), ['check_not_green', 'not_tip']);
  assert.equal(detail.status, 'diverged');
});

test('列车合入提交与第二父同树：第二父上的绿检查作证（与舰队准入同一判定）', async () => {
  const { api } = github({ runs: {}, parentRuns: Object.fromEntries(required.map(name => [name, 'success'])), sameTree: true });
  const answer = await admission.admitWorkerRelease({ api, repository, commit });
  assert.deepEqual(answer.evidence, [commit, second]);
});

test('读不到 main 也读不到规则集：两项一起报，不在第一项就停', async () => {
  const api = async endpoint => { throw Object.assign(new Error('down'), { detail: endpoint.split('?')[0] }); };
  const detail = await refusal(admission.admitWorkerRelease({ api, repository, commit }));
  assert.deepEqual(detail.checks.map(c => c.code).sort(), ['checks_unreadable', 'main_unreadable']);
});

// 工作流：门只认 deploy、release，在本模式读第一个生产凭据之前，因而在消费 Grant、建队列、首次 deploy 之前。
const releaseJob = workflow.slice(workflow.indexOf('\n  release:\n'));
const steps = releaseJob.split(/\n      - /).slice(1);
const stepName = step => /(?:^|\n {8})name: (.+)\n/.exec(step)?.[1] ?? step.split('\n')[0];
const condition = step => /(?:^|\n {8})if: \$\{\{ (.+?) \}\}\n/.exec(step)?.[1] ?? null;

test('工作流：deploy、release 在首个改动生产的步骤之前过全绿门＋尖端判定', () => {
  const gates = steps.map((step, i) => [step, i]).filter(([step]) =>
    /\n {8}run: node \.\.\/\.\.\/work\/independent-ci-resident-v1\/rollout\/fleet\/release-admission\.mjs worker\n?$/.test(`${step}\n`));
  assert.equal(gates.length, 1, '恰有一个 Worker 发布门步骤');
  const [[gate, at]] = gates;
  assert.equal(condition(gate), "inputs.mode == 'deploy' || inputs.mode == 'release'");
  assert.match(gate, /\n {10}GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(gate, /secrets\.|continue-on-error/);
  assert.match(gate, /\n {8}timeout-minutes: \d+/);
  const index = name => steps.findIndex(step => stepName(step) === name);
  const firstDeploy = steps.findIndex(step => /\n {8}id: first_deploy\n/.test(step));
  const grant = index('Consume the Owner Grant for this commit');
  const queue = index('Ensure Storage job queue exists');
  // Task 489152fa (B5 cleanup): the R2 bucket step sits between the queue step and the first deploy.
  const bucket = index('Ensure Storage staging bucket exists');
  const firstSecret = steps.findIndex(step => /\$\{\{ secrets\./.test(step));
  assert.ok([firstDeploy, grant, queue, bucket, firstSecret].every(i => i > 0), JSON.stringify({ firstDeploy, grant, queue, bucket, firstSecret }));
  assert.ok(at < firstSecret && at < grant && at < queue && at < bucket && at < firstDeploy, JSON.stringify({ at, firstSecret, grant, queue, bucket, firstDeploy }));
  // 判定不另建一份：没有 whimwren-release-green.mjs。
  assert.doesNotMatch(workflow, /whimwren-release-green/);
});

test('命令行入口：工作流主体不符时逐项一次报全，不发任何请求', () => {
  const result = spawnSync(process.execPath, [ADMISSION, 'worker'], { encoding: 'utf8', env: { PATH: process.env.PATH,
    GITHUB_REPOSITORY: repository, GITHUB_REF: 'refs/heads/feature', GITHUB_SHA: 'not-a-sha' } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /WORKER_RELEASE_WORKFLOW_SUBJECT_REFUSED/);
  for (const field of ['GITHUB_REF', 'GITHUB_SHA', 'GH_TOKEN']) assert.match(result.stderr, new RegExp(`\\b${field}: actual`), field);
});
