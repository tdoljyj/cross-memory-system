// 任务 f79929d9（PLAN-f79929d9-20261210 §A–§C）：受保护工作流的准入晚到，带门 PR 运行第 1 次尝试被钩子拒（门死在 "Set up runner"、
// 重型 skipped、运行 failure）之后，托管列车每一拍补跑一次（hostedGateRerun，在 hostedBeat 的 finally 里紧跟 hostedRequeue）；
// G4 门的来源 independent-ci-native-work-admission 也认托管准入 kooyumi-admission-verified@5164952。
//   E1（G4 链路，全用真实代码：钩子 decide、列车 actionsPort 与 hostedGateRerun、门 gate()）：第 1 次尝试门被拒 → 托管准入 success →
//      这一拍对该运行恰好一次 POST rerun → 第 2 次尝试钩子放行门与重型 → 门（env 从 clued-g4-database.yml 门作业读）ADMITTED。
//   E2（护栏，单一来源）：.github/workflows 里凡有 admission-gate 作业、on 里有 pull_request 的工作流，第 1 次尝试被拒的运行各补一次；
//      名单不写进测试。
//   反例：门真跑过的、准入 failure 或缺失、run_attempt 2、旧 head、草稿、准入运行本身都不补；读取出错只记一行日志不抛；
//      多项不符 reasons 一次全列。
// 修前：hostedGateRerun 不存在（本文件全部用例红）；E1 第 6 步门 ADMISSION_PENDING。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as hosted from './clued-train-hosted.mjs';
import { APP_CHECK_NAME, gate, workflowJobs, workflowTriggers } from './clued-work-admission.mjs';
import { GATE_JOB, decide } from '../runner/clued-runner-job-started.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = 'o/r';
const API = 'https://api.github.com';
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'c'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE = 'd'.repeat(40);
const PR = 9;
const T0 = Date.parse('2026-12-10T12:00:00Z');
const at = seconds => new Date(T0 + seconds * 1000).toISOString();
const { actionsPort, HOSTED_EXECUTOR_APP_ID } = hosted;
// 修前 hostedGateRerun 不存在：调用即 TypeError（红）。
const gateRerun = options => hosted.hostedGateRerun(options);

// 第 1 次尝试被钩子拒的门作业：runner 自己的 "Set up job" 过了，钩子 "Set up runner" 拒，后面步骤 skipped，"Complete job" 收尾。
const refusedGate = (id, extra = {}) => ({ id, name: GATE_JOB, status: 'completed', conclusion: 'failure', labels: ['self-hosted', 'Linux'],
  started_at: at(5), completed_at: at(6), run_attempt: 1, steps: [
    { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' },
    { number: 2, name: 'Set up runner', status: 'completed', conclusion: 'failure' },
    { number: 3, name: 'Run actions/checkout', status: 'completed', conclusion: 'skipped' },
    { number: 4, name: 'Complete job', status: 'completed', conclusion: 'success' }], ...extra });
const skippedJob = (id, name) => ({ id, name, status: 'completed', conclusion: 'skipped', labels: [], started_at: at(6), completed_at: at(6),
  run_attempt: 1, steps: [] });
// 门真跑过（ADMISSION_PENDING 那种）：checkout 之后的 gate 步骤失败。
const ranGate = id => refusedGate(id, { steps: [
  { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' },
  { number: 2, name: 'Set up runner', status: 'completed', conclusion: 'success' },
  { number: 3, name: 'Run actions/checkout', status: 'completed', conclusion: 'success' },
  { number: 4, name: 'Run node scripts/ci/clued-work-admission.mjs --mode gate', status: 'completed', conclusion: 'failure' },
  { number: 5, name: 'Complete job', status: 'completed', conclusion: 'success' }] });

const hostedCheck = (overrides = {}) => ({ id: 90, name: APP_CHECK_NAME, app: { id: HOSTED_EXECUTOR_APP_ID, slug: 'clued-admission' },
  head_sha: HEAD, status: 'completed', conclusion: 'success', started_at: at(30), completed_at: at(40),
  external_id: `pr:${PR}:run:777`, output: { title: 'ADMITTED [normal · protected · reruns 1]', summary: '', text: '' }, ...overrides });

// 一个假 GitHub：钩子、门、列车的 actionsPort 都对它发真实的 fetch 形状请求，回真实的 Response。
function world({ draft = false, checks = [], failRoutes = [] } = {}) {
  const state = { pulls: new Map(), runs: new Map(), jobs: new Map(), checks: [...checks], admissionRuns: [], posts: [], unscripted: [], clock: T0 + 60_000 };
  state.pulls.set(PR, { number: PR, state: 'open', draft, created_at: at(-60),
    base: { ref: 'main', sha: BASE, repo: { full_name: REPO, default_branch: 'main' } },
    head: { sha: HEAD, ref: 'claude/g4', repo: { full_name: REPO } } });
  // 本事件的准入运行（clued-work-admission.yml，pull_request_target）：托管准入检查绑它（pr:9:run:777）。
  state.admissionRuns.push({ id: 777, event: 'pull_request_target', head_sha: HEAD, path: '.github/workflows/clued-work-admission.yml',
    status: 'completed', conclusion: 'success', created_at: at(1), run_attempt: 1 });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const addRun = ({ id, workflow, head = HEAD, jobs, attempt = 1, event = 'pull_request', conclusion = 'failure' }) => {
    state.runs.set(id, { id, event, head_sha: head, path: `.github/workflows/${workflow}`, name: workflow, status: 'completed', conclusion,
      run_attempt: attempt, created_at: at(0), run_started_at: at(0), pull_requests: [{ number: PR }], actor: { login: 'o', type: 'User' },
      triggering_actor: { login: 'o', type: 'User' } });
    state.jobs.set(`${id}:${attempt}`, jobs);
  };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const u = new URL(String(url));
    if (u.pathname.endsWith('/rest/v1/rpc/clued_work_verify_v1') && method === 'POST')
      return json({ status: 'ok', guard_required: false, epoch_current: null });
    const prefix = `/repos/${REPO}`;
    const route = u.pathname.startsWith(prefix) ? u.pathname.slice(prefix.length) : u.pathname;
    const q = u.searchParams;
    if (failRoutes.some(f => `${method} ${route}?${q}`.includes(f))) return json({ message: 'boom' }, 502);
    let m;
    if (method === 'POST' && (m = /^\/actions\/runs\/(\d+)\/rerun$/.exec(route))) {
      state.posts.push(route);
      const run = state.runs.get(Number(m[1]));
      if (!run) return json({ message: 'Not Found' }, 404);
      run.run_attempt += 1;
      Object.assign(run, { status: 'queued', conclusion: null, run_started_at: new Date(state.clock + 1000).toISOString() });
      const earlier = state.jobs.get(`${run.id}:${run.run_attempt - 1}`) ?? [];
      state.jobs.set(`${run.id}:${run.run_attempt}`, earlier.map(job => ({ ...job, id: job.id + 1000, status: 'queued', conclusion: null,
        started_at: null, completed_at: null, run_attempt: run.run_attempt, steps: [] })));
      return new Response(null, { status: 201 });
    }
    if (method !== 'GET') { state.unscripted.push(`${method} ${route}`); return json({ message: 'Not Found' }, 404); }
    if ((m = /^\/actions\/runs\/(\d+)$/.exec(route))) {
      const run = state.runs.get(Number(m[1]));
      return run ? json(run) : json({ message: 'Not Found' }, 404);
    }
    if ((m = /^\/actions\/runs\/(\d+)\/(?:attempts\/(\d+)\/)?jobs$/.exec(route))) {
      const run = state.runs.get(Number(m[1]));
      const jobs = run && state.jobs.get(`${run.id}:${m[2] ?? run.run_attempt}`);
      return jobs ? json({ total_count: jobs.length, jobs }) : json({ message: 'Not Found' }, 404);
    }
    if (route === '/actions/runs') {
      const runs = [...state.runs.values()].filter(r => (!q.get('head_sha') || r.head_sha === q.get('head_sha'))
        && (!q.get('event') || r.event === q.get('event'))
        && (!q.get('status') || r.status === q.get('status') || r.conclusion === q.get('status')))
        .sort((a, b) => b.id - a.id);
      return json({ total_count: runs.length, workflow_runs: runs });
    }
    if (route === '/actions/workflows/clued-work-admission.yml') return json({ path: '.github/workflows/clued-work-admission.yml', state: 'active' });
    if (route === '/actions/workflows/clued-work-admission.yml/runs') {
      const runs = state.admissionRuns.filter(r => (!q.get('head_sha') || r.head_sha === q.get('head_sha'))
        && (!q.get('event') || r.event === q.get('event')));
      return json({ total_count: runs.length, workflow_runs: runs });
    }
    if ((m = /^\/compare\/([^/]+)\.\.\.([0-9a-f]{40})$/.exec(route)))
      return json({ status: 'ahead', files: [{ filename: '.github/workflows/clued-g4-database.yml' }, { filename: 'apps/clued-cloud/supabase/x.sql' }] });
    if ((m = /^\/commits\/([0-9a-f]{40})\/check-runs$/.exec(route))) {
      const list = state.checks.filter(c => c.head_sha === m[1] && (!q.get('check_name') || c.name === q.get('check_name')));
      return json({ total_count: list.length, check_runs: list });
    }
    if (/^\/commits\/[0-9a-f]{40}\/statuses$/.test(route)) return json([]);
    if (route === '/pulls') return json([...state.pulls.values()].filter(p => p.state === 'open'));
    if ((m = /^\/pulls\/(\d+)$/.exec(route))) {
      const pr = state.pulls.get(Number(m[1]));
      return pr ? json(pr) : json({ message: 'Not Found' }, 404);
    }
    state.unscripted.push(`${method} ${route}?${q}`);
    return json({ message: 'Not Found' }, 404);
  };
  const actions = actionsPort({ token: 'ghs_train', repository: REPO, fetchImpl });
  return { state, fetchImpl, actions, addRun };
}

async function beat(w) {
  const logs = [];
  await gateRerun({ actions: w.actions, log: line => logs.push(line), clock: () => w.state.clock });
  return logs.map(line => JSON.parse(line));
}

// ---- E1：G4 链路 ----
const G4 = '.github/workflows/clued-g4-database.yml';
const g4Text = fs.readFileSync(path.join(ROOT, G4), 'utf8');
const g4Jobs = workflowJobs(g4Text);
const g4Gate = g4Jobs.find(job => job.name === GATE_JOB);
// 门步骤的 env 与命令从工作流本身读，不抄。
function gateStep(job) {
  const lines = job.lines;
  const start = lines.findIndex(line => /^\s+- id: gate\s*$/.test(line));
  assert.ok(start > 0, 'G4 admission-gate has a step with id gate');
  const env = {};
  let run = null;
  for (let i = start + 1; i < lines.length && !/^\s+- /.test(lines[i]); i += 1) {
    const kv = /^ {10}([A-Z0-9_]+):\s*(.*)$/.exec(lines[i]);
    if (kv) env[kv[1]] = kv[2].replace(/^"(.*)"$/, '$1');
    const command = /^ {8}run:\s*(.*)$/.exec(lines[i]);
    if (command) run = command[1].trim();
  }
  return { env, run };
}
const heavyJob = g4Jobs.find(job => job.name !== GATE_JOB && job.lines.some(line => /needs:.*admission-gate/.test(line)));

const prEvent = () => ({ pull_request: { number: PR, base: { ref: 'main', sha: BASE, repo: { full_name: REPO, default_branch: 'main' } },
  head: { sha: HEAD, ref: 'claude/g4', repo: { full_name: REPO } } }, repository: { default_branch: 'main' } });
const hookEnv = (job, attempt) => ({ CLUED_RUNNER_HOOK_REPOSITORY: REPO, CLUED_RUNNER_HOOK_TOKEN_FILE: '/token', CLUED_RUNNER_HOOK_WAIT_SECONDS: '20',
  GITHUB_REPOSITORY: REPO, GITHUB_WORKFLOW_REF: `${REPO}/${G4}@refs/pull/${PR}/merge`, GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_REF: `refs/pull/${PR}/merge`, GITHUB_SHA: MERGE, GITHUB_EVENT_PATH: '/event.json', GITHUB_RUN_ID: '555',
  GITHUB_RUN_ATTEMPT: String(attempt), GITHUB_JOB: job, CLUED_RUNNER_HOOK_ENFORCE: 'true' });
const hook = (w, job, attempt) => decide({ env: hookEnv(job, attempt), fetchImpl: w.fetchImpl, sleep: async ms => { w.state.clock += ms; },
  now: () => w.state.clock, readFile: p => (p === '/token' ? 'ghp_read\n' : JSON.stringify(prEvent())) });

test('E1 G4: refused attempt 1, hosted admission arrives, one train beat re-runs it, attempt 2 hook admits gate and heavy, the gate ADMITTED', async () => {
  assert.ok(g4Gate && heavyJob, 'G4 has an admission-gate job and a heavy job that needs it');
  const step = gateStep(g4Gate);
  assert.equal(step.run, 'node scripts/ci/clued-work-admission.mjs --mode gate');
  assert.equal(step.env.CLUED_ADMISSION_GATE_SOURCE, 'independent-ci-native-work-admission', 'the G4 gate keeps its declared source');
  const w = world();
  w.addRun({ id: 555, workflow: 'clued-g4-database.yml', jobs: [] });
  // 1. 第 1 次尝试：PR 改了工作流、还没有准入，钩子拒门作业。
  w.state.clock = T0 + 5_000;
  const first = await hook(w, GATE_JOB, 1);
  assert.equal(first.allow, false, first.reason);
  assert.match(first.reason, /Native admission absent/);
  // 2. 运行以 failure 结束：门死在 "Set up runner"，重型 skipped。
  w.state.jobs.set('555:1', [refusedGate(1), ...g4Jobs.filter(job => job.name !== GATE_JOB).map((job, i) => skippedJob(2 + i, job.name))]);
  // 3. 托管准入 success 到达。
  w.state.checks.push(hostedCheck());
  // 4. 列车一拍：对该运行恰好一次 POST rerun。
  w.state.clock = T0 + 60_000;
  const logs = await beat(w);
  assert.deepEqual(w.state.posts, ['/actions/runs/555/rerun'], JSON.stringify({ logs, unscripted: w.state.unscripted }));
  assert.equal(w.state.runs.get(555).run_attempt, 2);
  // 同一拍再来一次不再补（run_attempt 已是 2）。
  await beat(w);
  assert.deepEqual(w.state.posts, ['/actions/runs/555/rerun']);
  // 5. 第 2 次尝试：钩子放行门作业。
  w.state.clock = T0 + 65_000;
  const gateHook = await hook(w, GATE_JOB, 2);
  assert.equal(gateHook.allow, true, gateHook.reason);
  // 6. 真实门（env 从 G4 门作业读）判 ADMITTED。
  w.state.clock = T0 + 70_000;
  const slept = [];
  const outcome = await gate({ env: { ...step.env, GITHUB_TOKEN: 'ghs_gate', GITHUB_REPOSITORY: REPO, GITHUB_API_URL: API,
    GITHUB_RUN_ID: '555', GITHUB_RUN_ATTEMPT: '2', GITHUB_ACTOR: 'o', GITHUB_WORKSPACE: ROOT, CLUED_RPC_RETRY_BASE_MS: '0' },
  event: prEvent(), eventName: 'pull_request', fetchImpl: w.fetchImpl, sleep: async ms => { slept.push(ms); w.state.clock += ms; },
  now: () => w.state.clock });
  assert.deepEqual([outcome.admitted, outcome.verdict], [true, 'ADMITTED'], JSON.stringify(outcome.reasons));
  assert.equal(outcome.admission_source, 'independent-ci-native-work-admission');
  // 7. 门作业成功后，钩子放行第 2 次尝试的重型作业。
  const gate2 = w.state.jobs.get('555:2').find(job => job.name === GATE_JOB);
  Object.assign(gate2, { status: 'completed', conclusion: 'success', started_at: at(70), completed_at: at(80) });
  w.state.clock = T0 + 90_000;
  const heavy = await hook(w, heavyJob.name, 2);
  assert.equal(heavy.allow, true, heavy.reason);
});

// ---- E2：所有带门、PR 触发的工作流 ----
const gatedPullRequestWorkflows = () => fs.readdirSync(path.join(ROOT, '.github/workflows')).filter(name => /\.ya?ml$/.test(name)).sort()
  .map(name => ({ name, text: fs.readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8') }))
  .filter(({ text }) => workflowJobs(text).some(job => job.name === GATE_JOB)
    && /(^|[\s[,:-])pull_request(?![_\w])/m.test(workflowTriggers(text)));

test('E2 every workflow with an admission-gate job and a pull_request trigger: its refused first attempt is re-run once', async () => {
  const workflows = gatedPullRequestWorkflows();
  assert.ok(workflows.length > 0, 'at least one gated pull_request workflow');
  const w = world({ checks: [hostedCheck()] });
  workflows.forEach(({ name, text }, i) => w.addRun({ id: 1000 + i, workflow: name, jobs: [refusedGate(1),
    ...workflowJobs(text).filter(job => job.name !== GATE_JOB).map((job, j) => skippedJob(2 + j, job.name))] }));
  const logs = await beat(w);
  assert.deepEqual(w.state.posts.sort(), workflows.map((_, i) => `/actions/runs/${1000 + i}/rerun`).sort(),
    JSON.stringify({ workflows: workflows.map(x => x.name), logs, unscripted: w.state.unscripted }));
});

// ---- 反例 ----
const g4Refused = () => [refusedGate(1), skippedJob(2, 'database-gate-trusted-self-hosted')];
const skippedLog = (logs, run) => logs.find(line => line.gate_rerun === 'skipped' && line.run === run);

test('not re-run: a gate that really ran (ADMISSION_PENDING), with its reason', async () => {
  const w = world({ checks: [hostedCheck()] });
  w.addRun({ id: 600, workflow: 'clued-g4-database.yml', jobs: [ranGate(1), skippedJob(2, 'database-gate-trusted-self-hosted')] });
  const logs = await beat(w);
  assert.deepEqual(w.state.posts, []);
  assert.deepEqual(skippedLog(logs, 600)?.reasons, [`ran:${GATE_JOB}`]);
});

test('not re-run: the hosted admission failed or is absent', async () => {
  for (const [checks, reason] of [[[hostedCheck({ conclusion: 'failure' })], 'admission_failure'], [[], 'admission_absent'],
    [[hostedCheck(), hostedCheck({ id: 91, conclusion: 'failure' })], 'admission_failure'],
    [[hostedCheck({ app: { id: 5368905 } })], 'admission_absent']]) {
    const w = world({ checks });
    w.addRun({ id: 601, workflow: 'clued-g4-database.yml', jobs: g4Refused() });
    const logs = await beat(w);
    assert.deepEqual(w.state.posts, [], reason);
    assert.deepEqual(skippedLog(logs, 601)?.reasons, [reason], JSON.stringify(logs));
  }
});

// 返修 1（独审）：补跑前的准入判定与钩子第 2 次尝试同源（hostedAdmissionCheck：external_id 绑本 PR，started_at 不早于运行创建 15s）。
test('not re-run: the only success on this head is an older one, started before the run was created', async () => {
  const w = world({ checks: [hostedCheck({ started_at: at(-100), completed_at: at(-90) })] });
  w.addRun({ id: 610, workflow: 'clued-g4-database.yml', jobs: g4Refused() });
  const logs = await beat(w);
  assert.deepEqual(w.state.posts, [], JSON.stringify(logs));
  assert.deepEqual(skippedLog(logs, 610)?.reasons, ['admission_not_this_event']);
  // 绑的是别的 PR：对本 PR 而言没有托管准入。
  const other = world({ checks: [hostedCheck({ external_id: 'pr:10:run:777' })] });
  other.addRun({ id: 611, workflow: 'clued-g4-database.yml', jobs: g4Refused() });
  const otherLogs = await beat(other);
  assert.deepEqual(other.state.posts, []);
  assert.deepEqual(skippedLog(otherLogs, 611)?.reasons, ['admission_absent']);
});

// 返修 2、3：标题读出 reruns 0 不补；读不出照旧补。托管准入未完成记 admission_pending。
test('not re-run: the admission title allows no re-run, or the admission is still pending; an unreadable title changes nothing', async () => {
  for (const [check, reasons] of [[hostedCheck({ output: { title: 'ADMITTED [normal · protected · reruns 0]', summary: '', text: '' } }), ['reruns_0']],
    [hostedCheck({ status: 'in_progress', conclusion: null, completed_at: null }), ['admission_pending']]]) {
    const w = world({ checks: [check] });
    w.addRun({ id: 612, workflow: 'clued-g4-database.yml', jobs: g4Refused() });
    const logs = await beat(w);
    assert.deepEqual(w.state.posts, [], JSON.stringify(reasons));
    assert.deepEqual(skippedLog(logs, 612)?.reasons, reasons, JSON.stringify(logs));
  }
  const w = world({ checks: [hostedCheck({ output: { title: 'ADMITTED', summary: '', text: '' } })] });
  w.addRun({ id: 613, workflow: 'clued-g4-database.yml', jobs: g4Refused() });
  await beat(w);
  assert.deepEqual(w.state.posts, ['/actions/runs/613/rerun']);
});

test('not re-run: run attempt 2', async () => {
  const w = world({ checks: [hostedCheck()] });
  w.addRun({ id: 602, workflow: 'clued-g4-database.yml', jobs: g4Refused(), attempt: 2 });
  const logs = await beat(w);
  assert.deepEqual(w.state.posts, []);
  assert.deepEqual(skippedLog(logs, 602)?.reasons, ['run_attempt_2']);
});

test('not re-run: a run of an old head', async () => {
  const w = world({ checks: [hostedCheck()] });
  w.addRun({ id: 603, workflow: 'clued-g4-database.yml', jobs: g4Refused(), head: OLD_HEAD });
  // GitHub 按 head_sha 过滤；这里把旧 head 的运行也列进当前 head 的结果，确认代码自己再核一遍。
  const fetchImpl = w.fetchImpl;
  const actions = actionsPort({ token: 'ghs_train', repository: REPO, fetchImpl: async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === `/repos/${REPO}/actions/runs`) u.searchParams.delete('head_sha');
    return fetchImpl(u.toString(), init);
  } });
  const logs = [];
  await gateRerun({ actions, log: line => logs.push(JSON.parse(line)), clock: () => w.state.clock });
  assert.deepEqual(w.state.posts, []);
  assert.deepEqual(skippedLog(logs, 603)?.reasons, ['stale_head']);
});

test('not re-run: a draft pull request', async () => {
  const w = world({ draft: true, checks: [hostedCheck()] });
  w.addRun({ id: 604, workflow: 'clued-g4-database.yml', jobs: g4Refused() });
  const logs = await beat(w);
  assert.deepEqual(w.state.posts, []);
  assert.deepEqual(skippedLog(logs, 604)?.reasons, ['draft']);
});

test('not re-run: the admission run itself (pull_request_target, no admission-gate job) and an ungated failed run', async () => {
  const w = world({ checks: [hostedCheck()] });
  w.addRun({ id: 605, workflow: 'clued-work-admission.yml', event: 'pull_request_target', jobs: [{ id: 1, name: 'kooyumi-work-admission',
    status: 'completed', conclusion: 'failure', steps: [{ name: 'Set up job', conclusion: 'failure' }] }] });
  w.addRun({ id: 606, workflow: 'other.yml', jobs: [skippedJob(1, 'build'), { ...refusedGate(2), name: 'build-2' }] });
  const logs = await beat(w);
  assert.deepEqual(w.state.posts, []);
  assert.equal(skippedLog(logs, 605), undefined);
  assert.equal(skippedLog(logs, 606), undefined, 'a run without an admission-gate job is out of scope');
});

test('several mismatches are all listed at once', async () => {
  const w = world({ draft: true, checks: [hostedCheck({ conclusion: 'failure' })] });
  w.addRun({ id: 607, workflow: 'clued-g4-database.yml', jobs: [ranGate(1), { ...refusedGate(2), name: 'migration', status: 'completed',
    conclusion: 'success', steps: [] }], attempt: 2, head: OLD_HEAD });
  const fetchImpl = w.fetchImpl;
  const actions = actionsPort({ token: 'ghs_train', repository: REPO, fetchImpl: async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === `/repos/${REPO}/actions/runs`) u.searchParams.delete('head_sha');
    return fetchImpl(u.toString(), init);
  } });
  const logs = [];
  await gateRerun({ actions, log: line => logs.push(JSON.parse(line)), clock: () => w.state.clock });
  assert.deepEqual(w.state.posts, []);
  assert.deepEqual(skippedLog(logs, 607)?.reasons, ['draft', 'admission_failure', 'stale_head', 'run_attempt_2', `ran:${GATE_JOB}`, 'ran:migration']);
});

test('a failed read or rerun is one log line and never throws', async () => {
  for (const failRoutes of [['GET /pulls?'], ['GET /actions/runs?'], ['GET /commits/'], ['GET /actions/runs/608/jobs']]) {
    const w = world({ checks: [hostedCheck()], failRoutes });
    w.addRun({ id: 608, workflow: 'clued-g4-database.yml', jobs: g4Refused() });
    const logs = await beat(w);
    assert.deepEqual(w.state.posts, [], JSON.stringify(failRoutes));
    assert.equal(logs.length, 1, JSON.stringify({ failRoutes, logs }));
    assert.equal(logs[0].gate_rerun, 'skipped');
  }
  const w = world({ checks: [hostedCheck()] });
  w.addRun({ id: 609, workflow: 'clued-g4-database.yml', jobs: g4Refused() });
  const actions = { getJson: w.actions.getJson, post: async () => ({ status: 403 }) };
  const logs = [];
  await gateRerun({ actions, log: line => logs.push(JSON.parse(line)), clock: () => w.state.clock });
  assert.deepEqual(logs, [{ gate_rerun: 'skipped', pr: PR, run: 609, reasons: ['rerun_403'] }]);
  await gateRerun({ actions: { getJson: async () => { throw new Error('down'); }, post: async () => { throw new Error('down'); } }, log: () => {} });
});

test('hostedBeat calls hostedGateRerun right after hostedRequeue in its finally', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts/ci/clued-train-hosted.mjs'), 'utf8');
  assert.match(source, /await hostedRequeue\(\{ actions, log \}\);\s*\n\s*await hostedGateRerun\(\{ actions, log, clock \}\);/);
});
