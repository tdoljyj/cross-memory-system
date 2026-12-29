import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collect, ghReader, main } from './retrigger-counter.mjs';
import { removeTestDirectory } from './test-temp-cleanup.mjs';

// Recorded before the Whimwren rename (B7): replayed under the new check names, the only ones the counter accepts since step 3.
// Whimwren 改名 B4（PR-2）：计数器只读私钥环境 whimwren-admission；录制（2026-12-10）里的部署记录在旧环境名下，回放时
// 只把环境名换成新名（登录名 whimwren-admission[bot] 不动），录制文件本身不改。
const seed = JSON.parse(String(readFileSync(new URL('./fixtures/retrigger-counter/responses.json', import.meta.url)))
  .replace(/whimwren-(work-admission|admission-verified|merge-slot|train-landed|train-status)/g, 'whimwren-$1')
  .replace(/("\/environments\/|environment=|"environment":\s*"|"name":\s*")whimwren-admission(?=["&\/])/g, '$1whimwren-admission'));
const repo = 'tdoljyj/cross-memory-system';
const at = (h, m = 0) => '2026-11-16T' + String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':00Z';
const options = { repo, since: at(0), until: at(8), retryDelayMs: 0 };
const hex = n => n.toString(16).padStart(40, '0');
const zero = hex(0), A = hex(1), B = hex(2), H = hex(7), OLD = hex(70), M = hex(107);
const owner = { login: 'owner', type: 'User' };
const bot = { login: 'train[bot]', type: 'Bot' };
const staging = 'clued-train/staging';
// Whimwren rename B7-1c-c：合并列车暂存分支改名，改名前后的两套分支名都读，记录合并计数。
const stagingNew = 'whimwren-train/staging';
const stags = [staging, stagingNew];
const page = route => route + (route.includes('?') ? '&' : '?') + 'per_page=100';
const activity = ref => '/activity?ref=' + encodeURIComponent('refs/heads/' + ref);
const actions = head => '/actions/runs?head_sha=' + head;
const checks = head => '/commits/' + head + '/check-runs?filter=all';
const rulesRoute = '/rules/branches/main';
const actionsApp = { id: 15368, slug: 'github-actions' };
const trainApp = { id: 5368905, slug: 'train' };
const trainCheckName = 'whimwren-train-landed';
const pushMemberCheckNames = ['whimwren-work-admission', 'gitleaks', 'trivy', 'contract-placement'];
const stagingRules = '/rules/branches/clued-train%2Fstaging';
const stagingRefs = '/git/matching-refs/heads/clued-train/staging';
const stagingRulesOf = branch => '/rules/branches/' + encodeURIComponent(branch);
const stagingRefsOf = branch => '/git/matching-refs/heads/' + branch;
const classicProtection = '/branches/main/protection';
const workflowBot = { login: 'github-actions[bot]', type: 'Bot' };
const admissionBot = { login: 'whimwren-admission[bot]', type: 'Bot' };
// Whimwren 改名 B4（PR-2）：列车 App 私钥所在环境只读新名。
const environment = 'whimwren-admission';
const environments = ['whimwren-admission'];
const deploymentRoute = env => '/deployments?environment=' + env + '&ref=main';
const deployments = deploymentRoute(environment);
const requiredRule = (...contexts) => ({ type: 'required_status_checks', ruleset_id: 10, parameters: {
  required_status_checks: [{ context: trainCheckName, integration_id: trainApp.id },
    ...contexts.map(context => ({ context, integration_id: actionsApp.id }))],
} });
const check = (id, r, name, app = actionsApp) => ({ id, name, app, head_sha: r.head_sha, check_suite: { id: r.check_suite_id } });
const anchor = '2026-11-14T00:00:00Z';
const commit = (id, parents, tree = id) => ({ sha: id, parents: parents.map(sha => ({ sha })), commit: { tree: { sha: tree } } });
const record = (id, ref, type, before, after, timestamp, actor = owner) =>
  ({ id, ref: 'refs/heads/' + ref, activity_type: type, before, after, timestamp, actor });
const run = (id, head, fields = {}) => ({
  id, head_sha: head, check_suite_id: 1000 + id, run_attempt: 1, workflow_id: 555, event: 'pull_request', created_at: at(2), actor: bot, ...fields,
});
const status = (id, description, created_at, login = 'owner') =>
  ({ id, description, created_at, creator: { login }, context: 'resident-queue/TURING (info only)' });

// 运行列表按创建时刻筛选（两端含），每页 100 条；由测试数据里的单个运行拼出（任务 6f90b7e2）。
const runsCreated = '/actions/runs?created=';
function runsPage(route, runs) {
  const url = new URL(route, 'https://api.github.com');
  const [from, to] = url.searchParams.get('created').split('..').map(Date.parse);
  const n = Number(url.searchParams.get('page') ?? 1);
  const rows = runs.filter(r => from <= Date.parse(r?.created_at) && Date.parse(r?.created_at) <= to).sort((a, b) => b.id - a.id);
  return { body: { total_count: rows.length, workflow_runs: structuredClone(rows.slice((n - 1) * 100, n * 100)) },
    next: n * 100 < rows.length ? route.replace(/&page=\d+$/, '') + '&page=' + (n + 1) : null };
}
const singleRuns = values => [...values].filter(([route]) => /^\/actions\/runs\/\d+$/.test(route)).map(([, run]) => run);
// 按工作流列运行（不带筛选，最新在前，每页 100 条），同样由测试数据里的单个运行拼出（任务 0f4789cf 甲-C）。
const workflowRuns = /^\/actions\/workflows\/(\d+)\/runs\?per_page=100(?:&page=(\d+))?$/;
function workflowRunsPage(route, runs) {
  const [, workflow, n = '1'] = workflowRuns.exec(route);
  const rows = runs.filter(r => r?.workflow_id === Number(workflow)).sort((a, b) => b.id - a.id);
  return { body: { total_count: rows.length, workflow_runs: structuredClone(rows.slice((n - 1) * 100, n * 100)) },
    next: n * 100 < rows.length ? route.replace(/&page=\d+$/, '') + '&page=' + (Number(n) + 1) : null };
}
// 部署的 GraphQL 响应由录制的 REST 部署列表与状态拼出，不改 responses.json；游标为已读条数。
const deploymentsGraphql = (pageOf, pageSize) => {
  const data = deploymentsData(pageOf, pageSize);
  return async (query, variables) => data(query, variables);
};
function deploymentsData(pageOf, pageSize = 100) {
  const walk = route => {
    const rows = [];
    for (let r = route; r;) {
      const p = pageOf(r);
      if (!p) break;
      rows.push(...p.body);
      r = p.next;
    }
    return rows;
  };
  // env：GraphQL 按环境分开查，每个环境只回放它自己那份录制的部署列表（B4-2 之前只录了旧环境，新环境自然是空的）。
  return (query, { after, env = environment } = {}) => {
    const nodes = walk(page(deploymentRoute(env))).filter(d => d.environment === env).map(d => {
      const statuses = walk(page('/deployments/' + d.id + '/statuses'));
      return { databaseId: d.id, createdAt: d.created_at, environment: d.environment, ref: d.ref ? { name: d.ref } : null,
        statuses: { totalCount: statuses.length, nodes: statuses.slice(0, 100).map(s => ({ state: String(s.state).toUpperCase(),
          createdAt: s.created_at, logUrl: s.log_url ?? null })) } };
    });
    const offset = after ? Number(after) : 0, slice = nodes.slice(offset, offset + pageSize);
    return { repository: { deployments: { pageInfo: { hasNextPage: offset + pageSize < nodes.length,
      endCursor: slice.length ? String(offset + slice.length) : null }, nodes: slice } } };
  };
}

function baseFixture(specs = [{ number: 7 }], { batched = false } = {}) {
  const objects = new Map(Object.entries(seed.seed)), pages = new Map();
  const calls = [];
  const addPage = (route, body, next = null) => pages.set(route, { body, next });
  const set = (route, body) => addPage(page(route), body);
  const appChecks = new Map();
  const workflowChecks = new Map();
  const refreshChecks = head => {
    const check_runs = [...(workflowChecks.get(head) ?? []), ...(appChecks.get(head) ?? [])];
    set(checks(head), { total_count: check_runs.length, check_runs });
  };
  const addChecks = (head, checks) => {
    workflowChecks.set(head, checks);
    refreshChecks(head);
  };
  const setAppChecks = (head, ...checks) => {
    appChecks.set(head, checks);
    refreshChecks(head);
  };
  const addRuns = (route, workflow_runs) => {
    set(route, { total_count: workflow_runs.length, workflow_runs });
    for (const head of new Set(workflow_runs.map(r => r.head_sha))) {
      addChecks(head, workflow_runs.filter(r => r.head_sha === head).map(r => check(r.id, r, r.workflow_id === 555 ? 'ci-suites' : 'optional')));
    }
  };
  const addStatus = (head, rows) => set('/commits/' + head + '/statuses', rows);
  const addRunAttempt = (r, n, triggering_actor, fields = {}) => {
    objects.set('/actions/runs/' + r.id + '/attempts/' + n, { id: r.id, run_attempt: n, head_sha: r.head_sha, actor: r.actor, triggering_actor, ...fields });
  };
  function addCompare(base, head, status, commits, mergeBase = base, total = commits.length) {
    const route = '/compare/' + base + '...' + head;
    const body = { status, total_commits: total, commits, merge_base_commit: { sha: mergeBase } };
    set(route, body);
    objects.set(route, body);
  }
  const addCommit = (id, parents, tree) => {
    const value = commit(id, parents, tree);
    objects.set('/commits/' + id, value);
    addRuns(actions(id), []);
    addChecks(id, []);
    addStatus(id, []);
    return value;
  };
  async function lookup(route, values) {
    calls.push(route);
    assert.ok(values.has(route), '未录制 API 请求：' + route);
    const value = values.get(route);
    if (value instanceof Error) throw value;
    return structuredClone(typeof value === 'function' ? value() : value);
  }
  addCommit(A, []);
  addCommit(B, [A]);
  const mainRows = [record(100, 'main', 'push', A, B, anchor, bot)];
  let before = B;
  specs.forEach((spec, i) => {
    const { number, type = 'push', actor = bot, head = hex(number), headParents = [B], base = B,
      land = batched ? at(6) : at(4, i), open = at(1), branchActor = owner, ref = 'feature-' + number } = spec;
    const after = hex(100 + number);
    const headObj = addCommit(head, headParents);
    addCommit(after, [before, head]);
    addCompare(base, head, 'ahead', [headObj]);
    if (before !== base) addCompare(before, head, 'diverged', [headObj], base);
    if (batched) {
      if (i === specs.length - 1) mainRows.push(record(200, 'main', 'push', B, after, land, bot));
    } else mainRows.push(record(200 + i, 'main', type, before, after, land, actor));
    const pr = { number, created_at: open, merged_at: land, merge_commit_sha: after,
      head: { ref, sha: head, repo: { full_name: repo } }, base: { ref: 'main', sha: base, repo: { full_name: repo } } };
    objects.set('/pulls/' + number, pr);
    set('/commits/' + head + '/pulls', [pr]);
    set('/commits/' + after + '/pulls', [pr]);
    set('/issues/' + number + '/timeline', [{ id: 300 + i, event: 'merged', created_at: land }]);
    set(activity(ref), [record(120 + i, ref, 'branch_creation', zero, head, at(0, i + 1), branchActor)]);
    before = after;
  });
  function mainActivity(rows) {
    set(activity('main'), [...rows].reverse());
    objects.set('/git/ref/heads/main', { object: { sha: rows.at(-1).after } });
  }
  mainActivity(mainRows);
  return { calls, objects, pages, set, addPage, addCommit, addCompare, addRuns, addChecks, setAppChecks, addRunAttempt, addStatus, mainRows, mainActivity,
    api: { get: route => lookup(route, objects),
      getPage: route => route.startsWith(runsCreated) ? (calls.push(route), runsPage(route, singleRuns(objects)))
        : workflowRuns.test(route) ? (calls.push(route), workflowRunsPage(route, singleRuns(objects))) : lookup(route, pages),
      graphql: deploymentsGraphql(route => {
        const value = pages.get(route);
        if (value instanceof Error) throw value;
        return value === undefined ? undefined : structuredClone(typeof value === 'function' ? value() : value);
      }) } };
}
const collectWith = (f, opts) => collect({ ...options, ...opts, api: f.api });
const reasons = (report, pr = 7) => report.unverified.filter(item => item.pr === pr).map(item => item.reason);
const trainAppCheck = (head, name = pushMemberCheckNames[0], id = 2000) => ({
  ...check(id, run(id, head), name, trainApp), status: 'completed', conclusion: 'success',
});

function fixture(specs, options = {}) {
  const f = baseFixture(specs, options);
  const mainRule = requiredRule('ci-suites');
  f.set(rulesRoute, [mainRule]);
  const stagingTypes = ['creation', 'update', 'deletion'];
  // 新旧两个暂存分支名都录一份规则；暂存分支记录记在 branch（默认旧名）下。
  for (const name of stags) f.set(stagingRulesOf(name), stagingTypes.map(type => ({ type, ruleset_id: 11 })));
  const branch = options.stagingBranch ?? staging;
  const bypass = [{ actor_type: 'Integration', actor_id: trainApp.id, bypass_mode: 'always' }];
  f.objects.set('/rulesets/10', { id: 10, target: 'branch', enforcement: 'active', bypass_actors: bypass });
  f.objects.set('/rulesets/11', { id: 11, target: 'branch', enforcement: 'active', bypass_actors: bypass });
  f.api.getStatus = async route => {
    assert.equal(route, classicProtection);
    return 404;
  };
  const landings = f.mainRows.slice(1).filter(r => r.activity_type === 'push');
  let previous = zero;
  const stagingRows = landings.map((land, index) => {
    const timestamp = new Date(Date.parse(land.timestamp) - 1000).toISOString();
    const r = run(500 + index, land.after, { event: 'push', head_branch: branch, created_at: timestamp });
    f.addRuns(actions(land.after), [r]);
    for (let id = land.after; id !== land.before; id = f.objects.get('/commits/' + id).parents[0].sha) {
      const [, member] = f.objects.get('/commits/' + id).parents;
      f.addCompare(id, land.before, 'behind', []);
      f.setAppChecks(member.sha, ...pushMemberCheckNames.map((name, i) => trainAppCheck(member.sha, name, 2000 + i)));
    }
    const row = record(160 + index, branch, previous === zero ? 'branch_creation' : 'push', previous, land.after, r.created_at, bot);
    previous = land.after;
    return row;
  });
  const head = stagingRows.at(-1)?.after;
  f.set(stagingRefsOf(branch), head ? [{ ref: 'refs/heads/' + branch, object: { sha: head, type: 'commit' } }] : []);
  f.set(activity(branch), [...stagingRows].reverse());
  for (const other of stags.filter(name => name !== branch)) {
    f.set(stagingRefsOf(other), []);
    f.set(activity(other), []);
  }
  // 列车身份的持有作业：一个自动发起的作业覆盖整段窗口。
  // 两个私钥环境都要能读到（分支策略都恰为 main）；持有时间段只录在旧环境，新环境此时没有部署。
  for (const env of environments) {
    f.objects.set('/environments/' + env, { name: env, deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } });
    f.set('/environments/' + env + '/deployment-branch-policies', { total_count: 1, branch_policies: [{ id: 1, name: 'main', type: 'branch' }] });
  }
  f.objects.set('/actions/runs/9001', run(9001, B, { event: 'workflow_run', actor: owner, triggering_actor: owner }));
  const log_url = 'https://github.com/' + repo + '/actions/runs/9001/job/9002';
  f.set(deployments, [{ id: 9101, ref: 'main', environment, created_at: at(0) }]);
  f.set('/deployments/9101/statuses', [{ id: 2, state: 'success', created_at: at(8), log_url }, { id: 1, state: 'in_progress', created_at: at(0), log_url }]);
  return { ...f, mainRule, stagingRows };
}

function disableTrain(f) {
  const rule = requiredRule('ci-suites');
  rule.parameters.required_status_checks.shift();
  f.set(rulesRoute, [rule]);
  f.objects.set('/rulesets/10', { ...f.objects.get('/rulesets/10'), bypass_actors: [] });
}

test('push 落地只靠成员 head 上现有的列车 App 检查取登录，S 无检查也计入连续数', async () => {
  const f = fixture();
  f.addRuns(actions(H), [run(499, H)]);
  f.addChecks(M, []);
  const result = await collectWith(f);
  assert.equal(result.prs[0].proven, true);
  assert.equal(result.current_streak, 1);
  assert.deepEqual(result.batches, [{ run: 500, head_sha: M, prs: [7] }]);
});

test('成员 head 只有旧准入检查、失败检查或进行中的检查时仍可取列车登录', async () => {
  for (const row of [trainAppCheck(H, 'whimwren-admission-verified'),
    { ...trainAppCheck(H), name: 'gitleaks', conclusion: 'failure' },
    { ...trainAppCheck(H), name: 'trivy', status: 'in_progress', conclusion: null }]) {
    const f = fixture();
    f.setAppChecks(H, row);
    const result = await collectWith(f);
    assert.equal(result.prs[0].proven, true, `${row.name} / ${row.status} / ${row.conclusion}`);
  }
});

test('列车 App 号来自规则钉，允许额外的无旁路规则集', async () => {
  const f = fixture();
  const nextApp = { id: 1234567, slug: 'replacement' };
  const actor = { type: 'Bot', login: nextApp.slug + '[bot]' };
  f.mainRule.parameters.required_status_checks[0].integration_id = nextApp.id;
  f.set(rulesRoute, [f.mainRule, { type: 'non_fast_forward', ruleset_id: 12 }]);
  f.objects.set('/rulesets/12', { id: 12, target: 'branch', enforcement: 'active', bypass_actors: [] });
  for (const id of [10, 11]) {
    const route = '/rulesets/' + id;
    const detail = f.objects.get(route);
    f.objects.set(route, { ...detail, bypass_actors: [{ ...detail.bypass_actors[0], actor_id: nextApp.id }] });
  }
  f.mainActivity([f.mainRows[0], { ...f.mainRows[1], actor }]);
  f.set(activity(staging), [{ ...f.stagingRows[0], actor }]);
  f.setAppChecks(H, { ...trainAppCheck(H), app: nextApp });
  const result = await collectWith(f);
  assert.equal(result.train_landing, 'enabled');
  assert.equal(result.prs[0].proven, true);
});

test('工作流 Bot 推 main 或 PR 分支时按动作记未证实', async () => {
  for (const actor of [workflowBot, admissionBot]) {
    const landing = fixture([{ number: 7, actor }]);
    assert.deepEqual(reasons(await collectWith(landing)), ['workflow-bot-action']);
    const branch = fixture([{ number: 7, branchActor: actor }]);
    assert.deepEqual(reasons(await collectWith(branch)), ['workflow-bot-action']);
  }
});

test('人工 dispatch 和工作流 Bot 代发的重跑均未证实，只有 Owner 动作进入销账清单', async () => {
  const f = fixture();
  const manual = run(82, H, { event: 'workflow_dispatch', actor: owner, triggering_actor: owner, run_attempt: 2 });
  f.addRuns(actions(H), [manual]);
  f.addRunAttempt(manual, 1, owner);
  f.addRunAttempt(manual, 2, workflowBot);
  const result = await collectWith(f);
  assert.deepEqual(result.unverified.map(e => [e.reason, e.run, e.attempt]), [
    ['user-action', 82, 1], ['workflow-bot-action', 82, 2],
  ]);
  assert.deepEqual(result.desk_reconciliation.map(e => [e.pr, e.run, e.attempt, e.head]), [[7, 82, 1, H]]);
  assert.equal(result.current_streak, 0);
});

test('S 由其他身份推到暂存分支时未证实，活动缺失时报错', async () => {
  const other = fixture();
  other.set(activity(staging), [{ ...other.stagingRows[0], actor: admissionBot }]);
  assert.deepEqual(reasons(await collectWith(other)), ['workflow-bot-action']);
  other.set(activity(staging), []);
  await assert.rejects(collectWith(other), /暂存活动缺少最新分支端点/);
});

test('暂存分支只指到同一成员的另一个合并提交时，main 上的落地未证实', async () => {
  const f = fixture();
  const otherS = hex(405);
  f.addCommit(otherS, [B, H], M);
  f.addCompare(otherS, B, 'behind', []);
  const [landing] = f.stagingRows;
  f.set(activity(staging), [{ ...landing, after: otherS }]);
  f.set(stagingRefs, [{ ref: landing.ref, object: { sha: otherS, type: 'commit' } }]);
  const result = await collectWith(f);
  assert.equal(result.prs[0].proven, false);
  assert.deepEqual(result.unverified.map(e => [e.kind, e.reason]), [['landing', 'train-app-unverified']]);
});

test('规则未钉落地检查时页面合入照常出数，CLI 成功退出', async () => {
  const f = fixture([{ number: 7, type: 'pr_merge', actor: owner }]);
  disableTrain(f);
  const lines = [];
  assert.equal(await main(['--since', options.since, '--until', options.until], { api: f.api, write: line => lines.push(line), log: () => {} }), 0);
  const result = JSON.parse(lines[0]);
  assert.equal(result.train_landing, 'not-enabled');
  assert.equal(result.current_streak, 0);
  assert.deepEqual(result.prs.map(pr => [pr.number, pr.proven]), [[7, false]]);
  assert.deepEqual(reasons(result), ['user-action']);
});

test('规则未钉落地检查时，push 落地记列车身份未证实', async () => {
  for (const actor of [bot, owner]) {
    const f = fixture([{ number: 7, actor }]);
    disableTrain(f);
    const result = await collectWith(f);
    assert.equal(result.train_landing, 'not-enabled');
    assert.equal(result.prs[0].proven, false);
    assert.equal(result.current_streak, 0);
    assert.equal(result.unverified.find(item => item.kind === 'landing')?.reason, 'train-app-unverified');
  }
});

test('成员缺少可信 App slug 或 slug 冲突时，仅该 PR 未证实', async () => {
  const secondHead = hex(8), valid = trainAppCheck(H);
  const differentApp = { id: 123, slug: 'other-app' };
  const differentSlug = { ...trainApp, slug: 'different' };
  for (const proof of [[], [{ ...valid, app: differentApp }], [{ ...valid, app: { ...trainApp, slug: '' } }],
    [{ ...valid, app: differentSlug }], [valid, { ...trainAppCheck(H, 'gitleaks', 2001), app: differentSlug }]]) {
    const f = fixture([{ number: 7 }, { number: 8 }], { batched: true });
    f.setAppChecks(H, ...proof);
    const result = await collectWith(f);
    assert.deepEqual(result.prs.map(pr => [pr.number, pr.proven]), [[7, false], [8, true]]);
    assert.equal(result.unverified.find(item => item.kind === 'landing')?.reason, 'train-app-unverified');
    assert.equal(result.current_streak, 1);
    assert.ok(f.calls.includes(page(checks(secondHead))));
  }
});

test('已钉落地检查时，暂存规则集旁路为空或属于别的 App 均报错', async () => {
  const f = fixture();
  const details = f.objects.get('/rulesets/11');
  f.objects.set('/rulesets/11', { ...details, bypass_actors: [] });
  await assert.rejects(collectWith(f), /暂存分支规则集缺少列车 App 的 always 旁路：#11/);
  f.objects.set('/rulesets/11', { ...details, bypass_actors: [{ ...details.bypass_actors[0], actor_id: 123 }] });
  await assert.rejects(collectWith(f), /暂存分支规则集缺少列车 App 的 always 旁路：#11/);
});

test('已钉落地检查时，旁路不可读、为空、属于别的 App 或经典保护存在均报错', async () => {
  const f = fixture();
  const details = f.objects.get('/rulesets/10');
  for (const bypass_actors of [undefined, [], [{ ...details.bypass_actors[0], actor_id: 123 }]]) {
    f.objects.set('/rulesets/10', { ...details, bypass_actors });
    await assert.rejects(collectWith(f), /旁路/);
  }
  f.objects.set('/rulesets/10', details);
  f.set(rulesRoute, [f.mainRule, { ...requiredRule(), parameters: { required_status_checks: [
    { context: trainCheckName, integration_id: 123 },
  ] } }]);
  await assert.rejects(collectWith(f), { message: /whimwren-train-landed/, reason: 'train-app-unverified' });
  f.set(rulesRoute, [f.mainRule]);
  f.api.getStatus = async () => 200;
  await assert.rejects(collectWith(f), /经典分支保护/);
});

test('规则集要求的 Windows 工作流上，Owner 重跑令 PR 未证实', async () => {
  const f = fixture();
  const linux = run(80, H);
  const windows = run(81, H, { workflow_id: 556, run_attempt: 2 });
  const next = page(rulesRoute) + '&page=2';
  f.addPage(page(rulesRoute), [requiredRule('ci-suites')], next);
  f.addPage(next, [requiredRule('ci-suites-windows')]);
  f.addRuns(actions(H), [linux, windows]);
  f.addChecks(H, [check(80, linux, 'ci-suites'), check(81, windows, 'ci-suites-windows')]);
  f.addRunAttempt(windows, 2, owner);
  const result = await collectWith(f);
  assert.ok(result.unverified.some(item => item.reason === 'user-action' && item.run === 81 && item.attempt === 2));
  assert.equal(result.prs[0].proven, false);
});

test('main 规则集读取失败或没有必需检查时报错；同名的其他 App 检查无法匹配', async () => {
  const f = fixture();
  f.pages.set(page(rulesRoute), new Error('规则集读取失败'));
  await assert.rejects(collectWith(f), /规则集读取失败/);
  f.set(rulesRoute, []);
  await assert.rejects(collectWith(f), /没有可核实的必需检查/);
  f.set(rulesRoute, [requiredRule('ci-suites')]);
  const optional = run(84, H, { workflow_id: 558, run_attempt: 2 });
  f.addRuns(actions(H), [optional]);
  f.addRunAttempt(optional, 2, workflowBot);
  f.addChecks(H, [check(84, optional, 'ci-suites', { id: 123, slug: 'other-app' })]);
  assert.deepEqual(reasons(await collectWith(f)), []);
  f.addChecks(H, []);
  assert.deepEqual(reasons(await collectWith(f)), ['required-workflow-unverified']);
  f.addRuns(actions(H), []);
  f.addChecks(H, [check(84, optional, 'ci-suites')]);
  assert.deepEqual(reasons(await collectWith(f)), ['required-workflow-unverified']);
});

test('工作流 Bot 重跑按实际运行号登记，省去仓库级 dispatch 时序搜索', async () => {
  const f = fixture();
  const rerun = run(82, H, { run_attempt: 2 });
  f.addRuns(actions(H), [rerun]);
  f.addRunAttempt(rerun, 2, workflowBot);
  const result = await collectWith(f);
  assert.equal(result.prs[0].proven, false);
  assert.deepEqual(result.unverified.map(e => [e.reason, e.run, e.attempt]), [['workflow-bot-action', 82, 2]]);
  assert.ok(!f.calls.some(path => path.startsWith('/actions/runs?event=')));
});

test('列车 App 的身份只证明暂存和落地，作用到 PR 分支的推送仍未证实', async () => {
  const result = await collectWith(fixture([{ number: 7, branchActor: bot }]));
  assert.deepEqual(result.unverified.map(item => [item.kind, item.reason, item.activity_id]),
    [['branch-push', 'workflow-bot-action', 120]]);
});

test('页面人工合入后，后续 Bot 推送不能证明前一次落地', async () => {
  const f = fixture([{ number: 7, type: 'pr_merge', actor: owner }, { number: 8, actor: bot }]);
  const result = await collectWith(f);
  assert.deepEqual(result.prs.map(p => [p.number, p.proven]), [[7, false], [8, true]]);
  assert.deepEqual(reasons(result), ['user-action']);
  assert.equal(result.current_streak, 1);
});

test('只读到删除记录的短页和失败的下一游标不能视作推送历史完整', async () => {
  const f = fixture();
  const ref = 'feature-7', route = page(activity(ref));
  // 在落地前的重用场景。第一页短页只剩旧分支的删除活动，下一页缺失。
  const deletion = record(150, ref, 'branch_deletion', H, zero, at(3));
  f.set(activity(ref), [deletion]);
  assert.deepEqual(reasons(await collectWith(f)), ['branch-history-incomplete']);
  const next = route + '&after=deleted';
  f.addPage(route, [deletion], next);
  f.pages.set(next, new Error('活动下一页读取失败'));
  const unread = await collectWith(f);
  assert.deepEqual(unread.unverified.filter(e => e.pr === 7).map(e => [e.reason, e.stage]), [['read-unverified', 'branch-history']]);
  assert.equal(f.calls.filter(path => path === next).length, 4);
});

test('User 强推同时带入合并提交，树、前进和合并分别判断', async () => {
  const f = fixture([{ number: 7, branchActor: bot }]);
  f.addCommit(OLD, [B], H);
  const h = f.addCommit(H, [B, hex(1001)]);
  f.addCompare(OLD, H, 'diverged', [h], B);
  const ref = 'feature-7';
  f.set(activity(ref), [
    record(150, ref, 'force_push', OLD, H, at(2)),
    record(120, ref, 'branch_creation', zero, OLD, at(0, 1), bot),
  ]);
  const result = await collectWith(f);
  assert.deepEqual(reasons(result), ['workflow-bot-action', 'push-tree-unchanged', 'push-not-forward', 'push-contains-merge']);
  assert.equal(result.unverified.find(e => e.reason === 'push-contains-merge').merge_commits, 1);
  assert.ok(result.unverified.slice(1).every(e => e.pr === 7 && e.before === OLD && e.after === H && e.evidence.startsWith('https://')));
  assert.equal(result.current_streak, 0);
});

test('Bot 强推移除的旧 head 上，User 重跑仍须列出运行和尝试号', async () => {
  const f = fixture([{ number: 7, branchActor: bot }]);
  f.addCommit(OLD, [B]);
  const rerun = run(70, OLD, { run_attempt: 2 });
  f.addRuns(actions(OLD), [rerun]);
  f.addRunAttempt(rerun, 2, owner);
  const ref = 'feature-7';
  f.set(activity(ref), [
    record(150, ref, 'force_push', OLD, H, at(3), bot),
    record(120, ref, 'branch_creation', zero, OLD, at(0, 1), bot),
  ]);
  const result = await collectWith(f);
  assert.deepEqual(reasons(result), ['workflow-bot-action', 'workflow-bot-action', 'user-action']);
  assert.deepEqual(result.desk_reconciliation.map(e => [e.run, e.attempt, e.head]), [[70, 2, OLD]]);
  assert.equal(result.prs[0].push_count, 2);
});

test('开放 PR 目录换页漏过第 101 项，已落地 PR 仍沿 main 的对象链找到', async () => {
  const f = fixture([{ number: 7, type: 'pr_merge', actor: owner }]);
  const route = '/pulls?state=open&sort=created&direction=desc';
  const next = page(route) + '&page=2';
  f.addPage(page(route), Array.from({ length: 100 }, (_, i) => ({ number: i + 1000 })), next);
  f.addPage(next, []);
  f.set('/pulls?state=closed&sort=updated&direction=desc', []);
  const result = await collectWith(f);
  assert.deepEqual(reasons(result), ['user-action']);
  assert.ok(!f.calls.some(path => path.startsWith('/pulls?')));
});

test('较早的 User 尝试与较晚的 Bot 尝试均在同一 head，补跑提示不能抵扣 User', async () => {
  const f = fixture();
  const manual = run(70, H, { run_attempt: 2 });
  const automatic = run(71, H, { run_attempt: 2 });
  f.addRuns(actions(H), [manual, automatic]);
  f.addRunAttempt(manual, 2, owner, { run_started_at: at(3) });
  f.addRunAttempt(automatic, 2, bot, { run_started_at: at(3, 10) });
  f.addStatus(H, [status(10, '已自动补跑一次必需测试', at(3, 5))]);
  const result = await collectWith(f);
  assert.deepEqual(reasons(result), ['user-action', 'workflow-bot-action']);
  assert.deepEqual([result.unverified[0].run, result.unverified[0].attempt], [70, 2]);
});

test('活动翻到下一游标后，按 before/after 校验 main 和 PR 分支；main 缺少窗口起点或最新端点报错', async () => {
  const f = fixture();
  const mainRoute = page(activity('main'));
  const next = mainRoute + '&after=older';
  f.addPage(mainRoute, [f.mainRows[1]], next);
  f.addPage(next, [f.mainRows[0]]);
  const ref = 'feature-7', branch = page(activity(ref));
  const branchNext = branch + '&after=creation';
  const first = f.pages.get(branch).body[0];
  const original = f.addCommit(OLD, [B]);
  f.addCompare(B, OLD, 'ahead', [original]);
  f.addCompare(OLD, H, 'ahead', [f.objects.get('/commits/' + H)]);
  f.addPage(branch, [record(150, ref, 'push', OLD, H, at(2))], branchNext);
  f.addPage(branchNext, [{ ...first, after: OLD }]);
  assert.equal((await collectWith(f)).prs[0].push_count, 2);
  assert.ok(f.calls.includes(next) && f.calls.includes(branchNext));
  f.addPage(branchNext, [first]);
  const disconnected = await collectWith(f);
  assert.ok(disconnected.unverified.some(e => e.reason === 'read-unverified' && e.stage === 'branch-history'));
  f.addPage(next, [{ ...f.mainRows[0], after: hex(999) }]);
  await assert.rejects(collectWith(f), /活动记录不相接.*main/);
  f.addPage(mainRoute, [f.mainRows[1]]);
  await assert.rejects(collectWith(f), /缺少窗口起点/);
  f.addPage(mainRoute, [f.mainRows[0]]);
  await assert.rejects(collectWith(f), /缺少最新分支端点/);
});

test('同一批按链的第一父顺序输出，重开归零，排除项回显并跳过', async () => {
  const numbers = [21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31];
  const f = fixture(numbers.map(number => ({ number })), { batched: true });
  const timeline = f.pages.get(page('/issues/22/timeline')).body;
  f.set('/issues/22/timeline', [{ id: 400, event: 'reopened', created_at: at(2), actor: bot }, ...timeline]);
  const result = await collectWith(f);
  assert.deepEqual(result.prs.map(p => p.number), numbers);
  assert.equal(result.prs[0].first_push_at, '2026-11-16T08:01:00+08:00');
  assert.equal(result.prs[0].landed_at, '2026-11-16T14:00:00+08:00');
  assert.equal(result.current_streak, 9);
  const excluded = await collectWith(f, { exclude: [22, 22, 999] });
  assert.deepEqual(excluded.exclude, [22, 999]);
  assert.equal(excluded.prs[1].excluded, true);
  assert.equal(excluded.prs[1].proven, false);
  assert.equal(excluded.current_streak, 10);
});

test('Bot 拼写、页面 merge、合并链中已在 main 的 head 和未绑定的提交均未通过', async () => {
  const sameName = fixture([{ number: 7, actor: { login: bot.login, type: 'User' } }]);
  assert.deepEqual(reasons(await collectWith(sameName)), ['user-action']);
  const pageMerge = fixture([{ number: 7, type: 'pr_merge', actor: bot }]);
  assert.deepEqual(reasons(await collectWith(pageMerge)), ['workflow-bot-action']);
  const unrelated = fixture();
  unrelated.addCompare(B, H, 'behind', []);
  await assert.rejects(collectWith(unrelated), /已经在 main/);
  unrelated.addCompare(B, H, 'ahead', [unrelated.objects.get('/commits/' + H)]);
  unrelated.set('/commits/' + H + '/pulls', []);
  await assert.rejects(collectWith(unrelated), /无法唯一绑定/);
});

test('非 Bot 分支创建核对实际共同祖先；空创建和缺少初始基点分别未证实', async () => {
  const f = fixture([{ number: 7, type: 'pr_merge', actor: owner }]);
  const route = '/compare/' + B + '...' + H;
  f.objects.set(route, { merge_base_commit: { sha: H } });
  assert.deepEqual(reasons(await collectWith(f)), ['push-tree-unchanged', 'push-not-forward', 'user-action']);
  f.objects.set(route, { merge_base_commit: null });
  assert.deepEqual(reasons(await collectWith(f)), ['initial-push-base-unverified', 'user-action']);
});

test('列车落地时 PR 的可变 base.sha 不决定初始内容比较范围', async () => {
  const f = fixture();
  const pr = f.objects.get('/pulls/7');
  f.objects.set('/pulls/7', { ...pr, base: { ...pr.base, sha: M } });
  assert.deepEqual(reasons(await collectWith(f)), []);
});

test('S 沿第一父找到所有样本成员，即使顶部成员未落地；User 尝试按运行号挂全批', async () => {
  const f = fixture([{ number: 7 }, { number: 8 }], { batched: true });
  const S = hex(405), lastHead = hex(800), finalLanding = hex(108);
  f.addCommit(S, [finalLanding, lastHead]);
  for (const id of [S, finalLanding, M]) f.addCompare(id, B, 'behind', []);
  const sr = run(50, S, { event: 'push', head_branch: staging, run_attempt: 2 });
  f.addRuns(actions(S), [sr]);
  const [landing] = f.stagingRows;
  f.set(activity(staging), [
    { ...landing, before: S, activity_type: 'force_push' }, record(159, staging, 'branch_creation', zero, S, at(2), bot),
  ]);
  f.addRunAttempt(sr, 2, owner);
  const result = await collectWith(f);
  assert.deepEqual(result.batches, [{ run: 50, head_sha: S, prs: [7, 8] }, { run: 500, head_sha: finalLanding, prs: [7, 8] }]);
  assert.deepEqual(result.unverified.map(e => [e.pr, e.reason, e.run, e.attempt]), [
    [7, 'user-action', 50, 2], [8, 'user-action', 50, 2],
  ]);
  f.addRunAttempt(sr, 2, workflowBot);
  assert.deepEqual((await collectWith(f)).unverified.filter(e => e.run === 50).map(e => [e.pr, e.reason, e.attempt]), [
    [7, 'workflow-bot-action', 2], [8, 'workflow-bot-action', 2],
  ]);
  f.addCommit(S, [B]);
  await assert.rejects(collectWith(f), /缺少批次父提交/);
});

test('后一次 Bot 重跑保留 User 初次 dispatch；必需工作流的 push 重跑也读取，可选工作流的 Bot 发起放行', async () => {
  const f = fixture();
  const dispatch = run(60, H, { event: 'workflow_dispatch', path: '.github/workflows/whimwren-required-tests.yml@refs/heads/feature-7',
    actor: owner, triggering_actor: bot, run_attempt: 2 });
  const push = run(61, H, { event: 'push', run_attempt: 2 });
  const optional = run(62, H, { workflow_id: 998, event: 'workflow_dispatch', run_attempt: 4 });
  f.addRuns(actions(H), [dispatch, push, optional]);
  for (const n of [1, 2, 3, 4]) f.addRunAttempt(optional, n, workflowBot);
  f.addRunAttempt(dispatch, 1, owner);
  f.addRunAttempt(dispatch, 2, bot);
  f.addRunAttempt(push, 2, owner);
  const result = await collectWith(f);
  assert.deepEqual(reasons(result), ['user-action', 'workflow-bot-action', 'user-action']);
  assert.deepEqual([result.unverified[0].run, result.unverified[0].attempt], [60, 1]);
  assert.ok(!result.unverified.some(e => e.run === 62));
});

test('同秒两个同码 HALT 保留各自状态 id，非 Owner 的恢复不能关闭停机段', async () => {
  const f = fixture();
  const halt = '停摆（BRIDGE_TRANSPORT_TIMEOUT）：执行器已停机，等 Owner 复位';
  const waiting = '停摆（INTAKE_PAUSED）：暂停接新中';
  // “当班”行已删（旧路残留）：同秒分段改由非 HALT 的停摆行关闭；别的节点（someone）写的停摆行不关 Owner 的段。
  f.addStatus(H, [status(15, waiting, at(3, 40)), status(14, waiting, at(3, 1), 'someone'),
    status(13, halt, at(3)), status(12, waiting, at(3)), status(11, halt, at(3))]);
  const result = await collectWith(f);
  assert.deepEqual(result.unverified.map(item => item.status_id), [11, 13]);
  assert.equal(result.unverified.at(-1).ended_at, '2026-11-16T11:40:00+08:00');
});

test('状态文本以“当班”开头不再关闭停摆段', async () => {
  // 旧路残留：常驻节点已不再写“当班”文本；即便 head 上还留着旧的“当班”状态行，它也不再关闭停摆段。
  const f = fixture();
  const halt = '停摆（BRIDGE_TRANSPORT_TIMEOUT）：执行器已停机，等 Owner 复位';
  f.addStatus(H, [status(12, '当班：排队第 1 位', at(4)), status(11, halt, at(3))]);
  const result = await collectWith(f);
  const [halted] = result.unverified.filter(e => e.reason === 'halt');
  assert.equal(halted.status_id, 11);
  assert.equal(halted.ended_at, null); // “当班”行不关段：段一直开到窗口末尾（ended 为 false 时 ended_at 为 null）
});

test('从 PR 首次推送找较早的 S，按 SHA 发现暂存 dispatch', async () => {
  const f = fixture();
  const oldPush = '2026-11-14T10:00:00Z';
  const oldStage = '2026-11-14T12:00:00Z';
  const headRoute = activity('feature-7');
  f.set(headRoute, [{ ...f.pages.get(page(headRoute)).body[0], timestamp: oldPush }]);
  const oldS = hex(800);
  f.addCommit(oldS, [B, H]);
  f.addCompare(oldS, B, 'behind', []);
  const [landing] = f.stagingRows;
  f.set(activity(staging), [
    { ...landing, before: oldS, activity_type: 'force_push' }, record(159, staging, 'branch_creation', zero, oldS, oldStage, bot),
  ]);
  f.addRuns(actions(oldS), [run(55, oldS, { head_branch: staging, event: 'workflow_dispatch', actor: owner, created_at: oldStage })]);
  const result = await collectWith(f);
  assert.deepEqual(result.desk_reconciliation.map(e => [e.kind, e.run, e.attempt, e.head]), [['dispatch', 55, 1, oldS]]);
  assert.equal(result.coverage.staging_activity_since, '2026-11-14T18:00:00+08:00');
  assert.ok(!f.calls.some(path => path.startsWith('/actions/runs?branch=')));
  assert.equal(result.current_streak, 0);
});

test('分页去重失败重读，稳定后继续；缺少身份、1000 条、尝试身份错误只记受影响样本', async () => {
  const f = fixture();
  const route = page(actions(H)), next = route + '&page=2';
  const first = run(1, H), second = run(2, H);
  const payload = r => ({ body: { total_count: 2, workflow_runs: [r] }, next: null });
  f.addPage(route, payload(first).body, next);
  let reads = 0;
  f.pages.set(next, () => payload(++reads < 3 ? first : second));
  assert.deepEqual(reasons(await collectWith(f)), []);
  assert.equal(reads, 3);
  f.pages.set(next, () => payload(first));
  const drifted = await collectWith(f);
  assert.ok(drifted.unverified.some(e => e.reason === 'read-unverified' && e.stage === 'runs'));
  f.addPage(route, { total_count: 1, workflow_runs: [run(null, H)] });
  const noIdentity = await collectWith(f);
  assert.ok(noIdentity.unverified.some(e => e.reason === 'read-unverified' && e.stage === 'runs'));
  f.addPage(route, { total_count: 1000, workflow_runs: [] });
  const capped = await collectWith(f);
  assert.ok(capped.unverified.some(e => e.reason === 'read-unverified' && e.stage === 'runs'));
  f.addRuns(actions(H), [run(99, H, { run_attempt: 2 })]);
  f.addRunAttempt(run(99, OLD), 2, bot);
  const mismatch = await collectWith(f);
  assert.ok(mismatch.unverified.some(e => e.reason === 'read-unverified' && e.stage === 'attempts'));
});

test('时间线按来源识别没有顶层 ID 的交叉引用，缺少关闭或合入终点时未证实', async () => {
  const f = fixture();
  const route = '/issues/7/timeline', initial = f.pages.get(page(route)).body;
  const cross = { event: 'cross-referenced', source: { issue: { id: 1159 } }, created_at: at(5) };
  f.set(route, [...initial, cross]);
  assert.deepEqual(reasons(await collectWith(f)), []);
  f.set(route, [cross]);
  assert.deepEqual(reasons(await collectWith(f)), ['timeline-landing-unverified']);
  f.set(route, [...initial, { ...cross, source: {} }]);
  const noIdentity = await collectWith(f);
  assert.ok(noIdentity.unverified.some(e => e.reason === 'read-unverified' && e.stage === 'timeline'));
});

test('GET 每次尝试都计数，四次失败报错；分页指回已读页报分页循环', async () => {
  const f = fixture();
  let tries = 0;
  const ok = { ...f.api, get(route) { if (route === '/' && tries++ < 3) throw new Error('HTTP 403'); return f.api.get(route); } };
  const report = await collect({ ...options, api: ok });
  assert.equal(report.coverage.requests, report.coverage.routes + 3);
  const bad = { ...f.api, get() { throw new Error('HTTP 403'); } };
  await assert.rejects(collect({ ...options, api: bad }), /403/);
  const root = page(activity('main'));
  f.addPage(root, [f.mainRows[1]], root);
  await assert.rejects(collectWith(f), /分页循环/);
});

test('gh 只发显式无 shell 的 GET，读取 Link 游标并拒绝换仓、换筛选和非游标活动翻页', async () => {
  const f = fixture();
  const route = page(activity('main'));
  const base = 'https://api.github.com/repositories/1334673495' + route;
  let url = base + '&after=opaque';
  const calls = [];
  const reader = ghReader({ spawn(exe, args, opts) {
    calls.push({ exe, args, opts });
    const body = JSON.stringify(f.pages.get(route).body);
    return { status: 0, stdout: 'HTTP/2.0 200 OK\r\nLink: <' + url + '>; rel="next"\r\n\r\n' + body };
  } });
  const next = (await reader.getPage(route)).next;
  assert.equal(new URL(next, 'https://api.github.com').searchParams.get('after'), 'opaque');
  assert.deepEqual(calls[0].args.slice(0, 3), ['api', '--method', 'GET']);
  assert.equal(calls[0].opts.shell, false);
  assert.ok(calls[0].args.includes('--include'));
  url = 'https://example.org/repos/' + repo + route + '&after=opaque';
  await assert.rejects(reader.getPage(route), /其他端点/);
  url = base + '&after=opaque&activity_type=push';
  await assert.rejects(reader.getPage(route), /改变了筛选条件/);
  url = base + '&page=2';
  await assert.rejects(reader.getPage(route), /缺少游标/);
});

// 任务 cd0ee4b1：GitHub 给 /commits/<sha>/statuses 的 Link 用旧别名 /repositories/<id>/statuses/<sha>（12-11 实测 c94df752）。
test('节点状态 Link 走旧别名 /statuses/<sha> 时认作同一端点、续读原路由；别的 sha 与别的端点仍拒', async () => {
  const route = page('/commits/' + H + '/statuses');
  let url;
  const reader = ghReader({ repo, spawn: () => ({ status: 0,
    stdout: 'HTTP/2.0 200 OK\r\nLink: <' + url + '>; rel="next", <' + url.replace('page=2', 'page=10') + '>; rel="last"\r\n\r\n[]' }) });
  url = 'https://api.github.com/repositories/1334673495/statuses/' + H + '?per_page=100&page=2';
  assert.equal((await reader.getPage(route)).next, route + '&page=2');
  url = 'https://api.github.com/repos/' + repo + '/statuses/' + H + '?per_page=100&page=2';
  assert.equal((await reader.getPage(route)).next, route + '&page=2');
  url = 'https://api.github.com/repositories/1334673495/statuses/' + A + '?per_page=100&page=2';
  await assert.rejects(reader.getPage(route), /其他端点/);
  url = 'https://api.github.com/repositories/1334673495/statuses/' + H + '?per_page=100&page=2';
  await assert.rejects(reader.getPage(page('/commits/' + H + '/check-runs')), /其他端点/);
});

test('节点状态两页、Link 为真实旧别名形态：读全两页，不记 read-unverified，第二页的停机段照常计入', async () => {
  const f = fixture();
  const halt = '停摆（BRIDGE_TRANSPORT_TIMEOUT）：执行器已停机，等 Owner 复位';
  const route = page('/commits/' + H + '/statuses');
  const first = Array.from({ length: 100 }, (_, i) => status(1000 - i, '当班', at(5)));
  f.pages.set(route, { body: first, next: null });
  f.pages.set(route + '&page=2', { body: [status(11, halt, at(3))], next: null });
  const alias = 'https://api.github.com/repositories/1334673495/statuses/' + H + '?per_page=100&page=';
  const { code, out } = await runMain(f, (r, args) => r === route ? { status: 0, stderr: '', stdout: ['HTTP/2.0 200 OK',
    'Link: <' + alias + '2>; rel="next", <' + alias + '2>; rel="last"'].join('\r\n') + '\r\n\r\n' + JSON.stringify(first) } : undefined);
  assert.equal(code, 0, JSON.stringify(out).slice(0, 400));
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.unverified.filter(e => e.reason === 'read-unverified'), []);
  assert.deepEqual(out.unverified.filter(e => e.reason === 'halt').map(e => e.status_id), [11]);
});

test('gh 只把经典保护端点明确返回的 404 视为未启用保护', async () => {
  let status = 404, message = 'Branch not protected';
  const reader = ghReader({ spawn(exe, args) {
    assert.ok(args.includes('--include'));
    return { status: 1, stdout: `HTTP/2.0 ${status} Response\r\n\r\n` + JSON.stringify({ message }) };
  } });
  assert.equal(await reader.getStatus(classicProtection), 404);
  message = 'Not Found';
  await assert.rejects(reader.getStatus(classicProtection), /HTTP 404/);
  status = 403;
  await assert.rejects(reader.getStatus(classicProtection), /HTTP 403/);
});

test('CLI 排除项回显，一行 JSON；CLI 错误为退出码 1 且不启动 gh', async () => {
  const lines = [];
  const f = fixture();
  assert.equal(await main(['--since', options.since, '--until', options.until, '--exclude', '7'], {
    api: f.api, write: s => lines.push(s), log: () => {},
  }), 0);
  assert.equal(lines.length, 1);
  const report = JSON.parse(lines[0]);
  assert.deepEqual(report.exclude, [7]);
  assert.equal(report.current_streak, 0);
  const cli = fileURLToPath(new URL('./retrigger-counter.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--automation-actor', 'owner'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(result.stdout).status, 'error');
});

// Whimwren rename B7-1c-c：暂存分支改名为 whimwren-train/staging，新旧两套分支名都认、记录合并计数。
test('B7-1c-c 新名 whimwren-train/staging 的规则、端点和活动同样读取，暂存与落地照常按列车证实', async () => {
  const f = fixture([{ number: 7 }], { stagingBranch: stagingNew });
  const result = await collectWith(f);
  assert.equal(result.prs[0].proven, true, JSON.stringify(result.unverified));
  assert.deepEqual(result.batches, [{ run: 500, head_sha: M, prs: [7] }]);
  assert.ok(f.calls.includes(page(stagingRulesOf(stagingNew))), '新名的暂存规则也读');
  assert.ok(f.calls.includes(page(stagingRefsOf(stagingNew))), '新名的分支端点也读');
});

test('B7-1c-c 暂存记录分在新旧两套分支名上时合并计数，两套批次都出', async () => {
  const f = fixture([{ number: 7 }, { number: 8 }]);
  const [creation, push] = f.stagingRows;
  // 7 的落地（创建）留在旧名 clued-train/staging，8 的落地记到新名 whimwren-train/staging。
  const renamed = record(260, stagingNew, 'branch_creation', zero, push.after, push.timestamp, bot);
  f.set(activity(staging), [creation]);
  f.set(stagingRefs, [{ ref: 'refs/heads/' + staging, object: { sha: creation.after, type: 'commit' } }]);
  f.set(activity(stagingNew), [renamed]);
  f.set(stagingRefsOf(stagingNew), [{ ref: 'refs/heads/' + stagingNew, object: { sha: renamed.after, type: 'commit' } }]);
  f.addRuns(actions(push.after), [run(501, push.after, { event: 'push', head_branch: stagingNew, created_at: push.timestamp })]);
  const result = await collectWith(f);
  assert.deepEqual(result.prs.map(pr => [pr.number, pr.proven]), [[7, true], [8, true]], JSON.stringify(result.unverified));
  assert.deepEqual(result.batches, [{ run: 500, head_sha: hex(107), prs: [7] }, { run: 501, head_sha: hex(108), prs: [8] }]);
  assert.equal(result.current_streak, 2);
});

// E1–E8：按 #1620 现场录制的响应回放（responses.json 的 pr1620，窗口内只有 #1620 一次落地）。
const H1620 = '9d5084181bbf7945aee81210c1b0ed098828cc25';
const landingRun = 48604243042, landingJob = 149359392205, landingDeployment = 8448667753;
const userOwner = { login: 'tdoljyj', type: 'User' };
function live() {
  const rec = structuredClone(seed.pr1620);
  const take = (map, route) => {
    assert.ok(Object.hasOwn(map, route), '未录制 API 请求：' + route);
    return structuredClone(map[route]);
  };
  // Whimwren rename B7-1c-c：录制时（2026-12-10）新名暂存分支尚不存在，新名的规则、分支端点与活动一律回空。
  const renamed = new Map([[page(stagingRulesOf(stagingNew)), { body: [], next: null }],
    [page(stagingRefsOf(stagingNew)), { body: [], next: null }], [page(activity(stagingNew)), { body: [], next: null }]]);
  const pageOf = r => renamed.has(r) ? structuredClone(renamed.get(r)) : take(rec.page, r);
  const api = { get: async r => take(rec.get, r), getStatus: async r => take(rec.status, r),
    getPage: async r => r.startsWith(runsCreated) ? runsPage(r, singleRuns(Object.entries(rec.get)))
      : workflowRuns.test(r) ? workflowRunsPage(r, singleRuns(Object.entries(rec.get))) : pageOf(r),
    graphql: deploymentsGraphql(r => Object.hasOwn(rec.page, r) ? structuredClone(rec.page[r]) : undefined) };
  return { rec, api, collect: () => collect({ repo, ...rec.window, api, retryDelayMs: 0 }) };
}
const livePage = (l, route) => l.rec.page[page(route)].body;
const pr1620 = report => report.prs.find(p => p.number === 1620);

test('E1 #1620 原样：落地与暂存推送都在自动发起的持有身份作业内，已证实；暂存多一个 App 旁路照常出数', async () => {
  const report = await live().collect();
  assert.equal(pr1620(report).proven, true, JSON.stringify(pr1620(report).unverified));
  assert.ok(report.current_streak >= 1);
  assert.deepEqual(report.config.staging_extra_bypass, [5368905]);
  assert.ok(report.executor_runs.some(r => r.run === landingRun && r.job === landingJob && r.manual === false && r.event === 'workflow_run'));
});

test('B4 PR-2 只查私钥环境 whimwren-admission（分支策略与部署持有时间段），旧环境 whimwren-admission 一次都不读', async () => {
  const f = fixture();
  const asked = [], graphql = f.api.graphql;
  f.api.graphql = async (query, variables) => { asked.push(variables.env); return graphql(query, variables); };
  const log_url = 'https://github.com/' + repo + '/actions/runs/9001/job/9002';
  f.set(deployments, [{ id: 9201, ref: 'main', environment, created_at: at(0) }]);
  f.set('/deployments/9201/statuses', [{ id: 2, state: 'success', created_at: at(8), log_url }, { id: 1, state: 'in_progress', created_at: at(0), log_url }]);
  const result = await collectWith(f);
  assert.deepEqual([...new Set(asked)], ['whimwren-admission'], '部署持有时间段只查新环境');
  assert.deepEqual(f.calls.filter(route => /^\/environments\/[^/]+$/.test(route)), ['/environments/whimwren-admission'], '只核新环境的元数据');
  assert.deepEqual(f.calls.filter(route => /^\/environments\/[^/]+\/deployment-branch-policies\?/.test(route)),
    [page('/environments/whimwren-admission/deployment-branch-policies')], '只核新环境的部署分支策略');
  assert.ok(!f.calls.some(route => route.includes('whimwren-admission')), '旧环境不读');
  assert.deepEqual(result.unverified, []);
  assert.equal(result.prs[0].proven, true);
  assert.equal(result.current_streak, 1);
});

test('B4-2 新环境 whimwren-admission 的部署分支策略不止 main 时报错', async () => {
  const f = fixture();
  f.set('/environments/whimwren-admission/deployment-branch-policies', { total_count: 2, branch_policies: [
    { id: 1, name: 'main', type: 'branch' }, { id: 2, name: 'release/*', type: 'branch' }] });
  await assert.rejects(collectWith(f), /环境 whimwren-admission 的部署分支策略须恰为 main/);
});

test('E2 与在途时段相交的人工 workflow_dispatch（whimwren-train-hosted，actor User）记 user-action 并进销账', async () => {
  const l = live();
  const id = 9000000001, runId = 9000000002, log_url = 'https://github.com/' + repo + '/actions/runs/' + runId + '/job/9000000003';
  livePage(l, deployments).unshift({ id, ref: 'main', environment, created_at: '2026-12-10T16:00:00Z' });
  l.rec.page[page('/deployments/' + id + '/statuses')] = { next: null, body: [
    { id: 2, state: 'success', created_at: '2026-12-10T16:03:00Z', log_url }, { id: 1, state: 'in_progress', created_at: '2026-12-10T16:00:10Z', log_url }] };
  l.rec.get['/actions/runs/' + runId] = { id: runId, name: 'whimwren-train-hosted', path: '.github/workflows/whimwren-train-hosted.yml',
    event: 'workflow_dispatch', run_attempt: 1, head_sha: hex(3), actor: userOwner, triggering_actor: userOwner };
  const report = await l.collect();
  const found = pr1620(report).unverified.filter(e => e.kind === 'executor-run');
  assert.deepEqual(found.map(e => [e.reason, e.run, e.attempt, e.actor]), [['user-action', runId, 1, 'tdoljyj']]);
  assert.deepEqual(report.desk_reconciliation.map(e => [e.pr, e.run]), [[1620, runId]]);
  assert.equal(pr1620(report).proven, false);
});

test('E2b 持有身份作业认不出发起方式（log_url 只到运行层、发起者为 Organization）时记 train-app-unverified', async () => {
  const runId = 9000000002;
  for (const [label, log_url, actor, run, job] of [
    ['log_url 认不出作业', 'https://github.com/' + repo + '/actions/runs/' + runId, userOwner, null, null],
    ['发起者为 Organization', 'https://github.com/' + repo + '/actions/runs/' + runId + '/job/9000000003',
      { login: 'whimwren-org', type: 'Organization' }, runId, 9000000003],
  ]) {
    const l = live();
    const id = 9000000001;
    livePage(l, deployments).unshift({ id, ref: 'main', environment, created_at: '2026-12-10T16:00:00Z' });
    l.rec.page[page('/deployments/' + id + '/statuses')] = { next: null, body: [
      { id: 2, state: 'success', created_at: '2026-12-10T16:03:00Z', log_url }, { id: 1, state: 'in_progress', created_at: '2026-12-10T16:00:10Z', log_url }] };
    l.rec.get['/actions/runs/' + runId] = { id: runId, name: 'whimwren-train-hosted', path: '.github/workflows/whimwren-train-hosted.yml',
      event: 'workflow_dispatch', run_attempt: 1, head_sha: hex(3), actor, triggering_actor: actor };
    const report = await l.collect();
    const found = pr1620(report).unverified.filter(e => e.kind === 'executor-run');
    assert.deepEqual(found.map(e => [e.reason, e.run, e.job, e.attempt]), [['train-app-unverified', run, job, run === null ? null : 1]], label);
    assert.deepEqual(report.desk_reconciliation, [], label);
    assert.equal(pr1620(report).proven, false, label);
  }
});

test('E3 落地运行第 2 次尝试由 User 发起时记 user-action，落地推送不算列车证实', async () => {
  const l = live();
  const route = '/actions/runs/' + landingRun;
  l.rec.get[route].run_attempt = 2;
  l.rec.get['/actions/jobs/' + landingJob] = { id: landingJob, run_id: landingRun, run_attempt: 2 };
  l.rec.get[route + '/attempts/2'] = { ...l.rec.get[route], run_attempt: 2, triggering_actor: userOwner };
  const report = await l.collect();
  const reasons1620 = pr1620(report).unverified.map(e => [e.kind, e.reason]);
  assert.ok(reasons1620.some(([kind, reason]) => kind === 'executor-run' && reason === 'user-action'), JSON.stringify(reasons1620));
  assert.ok(reasons1620.some(([kind, reason]) => kind === 'executor' && reason === 'train-app-unverified'));
  assert.ok(report.executor_runs.some(r => r.run === landingRun && r.attempt === 2 && r.manual === true));
});

test('E4 H 上 whimwren-boarding 第 2 次尝试由 User 发起且早于落地时记 user-action；落地后的不计', async () => {
  for (const [started, expected] of [['2026-12-10T17:00:00Z', [['user-action', 2]]], ['2026-12-10T17:35:00Z', []]]) {
    const l = live();
    const boarding = livePage(l, actions(H1620)).workflow_runs.find(r => r.name === 'whimwren-boarding');
    boarding.run_attempt = 2;
    l.rec.get['/actions/runs/' + boarding.id + '/attempts/2'] = { ...boarding, triggering_actor: userOwner, run_started_at: started };
    const report = await l.collect();
    assert.deepEqual(pr1620(report).unverified.filter(e => e.run === boarding.id).map(e => [e.reason, e.attempt]), expected, started);
  }
});

test('E5 落地推送时刻不在任何持有身份作业时段内时记 train-app-unverified', async () => {
  const l = live();
  const statuses = livePage(l, '/deployments/' + landingDeployment + '/statuses');
  for (const s of statuses) if (s.state === 'in_progress') s.created_at = '2026-12-10T17:29:50Z';
  const report = await l.collect();
  assert.deepEqual(pr1620(report).unverified.map(e => [e.kind, e.push, e.reason]), [['executor', 'landing', 'train-app-unverified']]);
});

test('E6 环境 whimwren-admission 的部署分支策略不止 main 时报错退出 1', async () => {
  const l = live();
  const policies = livePage(l, '/environments/' + environment + '/deployment-branch-policies');
  policies.branch_policies.push({ id: 2, name: 'release/*', type: 'branch' });
  policies.total_count = 2;
  const lines = [];
  assert.equal(await main(['--since', l.rec.window.since, '--until', l.rec.window.until], { api: l.api, write: line => lines.push(line), log: () => {} }), 1);
  const out = JSON.parse(lines[0]);
  assert.equal(out.status, 'error');
  assert.match(out.error, /whimwren-admission.*release\/\*/);
  l.rec.get['/environments/' + environment].deployment_branch_policy = { protected_branches: true, custom_branch_policies: false };
  await assert.rejects(l.collect(), /whimwren-admission/);
});

test('E7 暂存规则集旁路为空或只有 5368905 时报错', async () => {
  for (const bypass of [[], [{ actor_id: 5368905, actor_type: 'Integration', bypass_mode: 'always' }]]) {
    const l = live();
    l.rec.get['/rulesets/27437951'].bypass_actors = bypass;
    await assert.rejects(l.collect(), /旁路/);
  }
});

test('E8 规则集旁路有 User 或 RepositoryRole 时报错，并与其他不符项一起报全', async () => {
  const l = live();
  l.rec.get['/rulesets/24182890'].bypass_actors.push({ actor_id: 1, actor_type: 'User', bypass_mode: 'always' });
  l.rec.get['/rulesets/28466453'].bypass_actors.push({ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' });
  l.rec.get['/environments/' + environment].deployment_branch_policy = null;
  await assert.rejects(l.collect(), e => ['#24182890 有非 App 旁路：User', '#28466453 有非 App 旁路：RepositoryRole', '环境 whimwren-admission']
    .every(part => e.message.includes(part)));
});

test('E9 disposable 工作流第 2 次由 github-actions[bot] 重跑不影响证实', async () => {
  const f = fixture();
  const disposable = run(90, H, { workflow_id: 557, run_attempt: 2 });
  f.addRuns(actions(H), [disposable]);
  f.addRunAttempt(disposable, 2, workflowBot);
  const result = await collectWith(f);
  assert.equal(result.prs[0].proven, true, JSON.stringify(result.unverified));
  assert.equal(result.current_streak, 1);
});

// D1–D3、R1–R2（任务 0f4789cf，6f90b7e2 改写）：部署连状态改由 GraphQL 游标分页读取，不再有页码分页的头部追加偏移。
// 小页、页间原样重复都与一次读完一致且不单独读部署状态；重复条目内容不一致、状态 totalCount 读不全仍报错。
function graphqlPages(l, size, transform = (data, i, prior) => data) {
  const base = deploymentsGraphql(r => Object.hasOwn(l.rec.page, r) ? structuredClone(l.rec.page[r]) : undefined, size);
  let i = 0, prior = null;
  l.api.graphql = async (query, vars) => {
    const data = await base(query, vars);
    const out = transform(structuredClone(data), i++, prior);
    prior = data;
    return out;
  };
}
function countStatusReads(l) {
  const counts = new Map(), getPage = l.api.getPage;
  l.api.getPage = async r => {
    if (/^\/deployments\/\d+\/statuses/.test(r)) counts.set(r, (counts.get(r) ?? 0) + 1);
    return getPage(r);
  };
  return counts;
}
const landingNode = data => data.repository.deployments.nodes.find(d => d.databaseId === landingDeployment);

test('D1–D3 GraphQL 部署列表按小页读、页间原样重复时结果与一次读完一致，部署状态不单独读取', async () => {
  const base = live();
  const baseCounts = countStatusReads(base);
  const baseline = await base.collect();
  assert.equal(baseCounts.size, 0);
  for (const [label, size, transform] of [
    ['D1 每页 1 条', 1],
    ['D2 每页 3 条', 3],
    ['D3 每页重复上一页末条', 3, (data, i, prior) => {
      if (i) data.repository.deployments.nodes.unshift(prior.repository.deployments.nodes.at(-1));
      return data;
    }],
  ]) {
    const l = live();
    graphqlPages(l, size, transform);
    const counts = countStatusReads(l);
    const report = await l.collect();
    assert.equal(pr1620(report).proven, true, label + JSON.stringify(pr1620(report).unverified));
    assert.deepEqual(report.executor_runs, baseline.executor_runs, label);
    assert.equal(counts.size, 0, label);
  }
});

test('R1–R2 部署重复条目内容不一致判读取期间变化；状态超出本页时回退 REST，读到的少于 totalCount 报错', async () => {
  const r1 = live();
  graphqlPages(r1, 3, (data, i, prior) => {
    if (i) data.repository.deployments.nodes.unshift({ ...prior.repository.deployments.nodes.at(-1), createdAt: '2026-12-10T17:59:59Z' });
    return data;
  });
  await assert.rejects(r1.collect(), /读取期间变化/, 'R1 重复条目内容不一致');
  const baseline = await live().collect();
  const truncate = extra => (data) => {
    const node = landingNode(data);
    if (node) {
      node.statuses.nodes = node.statuses.nodes.slice(0, 1);
      node.statuses.totalCount += extra;
    }
    return data;
  };
  const fallback = live();
  graphqlPages(fallback, 100, truncate(0));
  const counts = countStatusReads(fallback);
  const report = await fallback.collect();
  assert.equal(pr1620(report).proven, true, JSON.stringify(pr1620(report).unverified));
  assert.deepEqual(report.executor_runs, baseline.executor_runs);
  assert.deepEqual([...counts], [[page('/deployments/' + landingDeployment + '/statuses'), 1]]);
  const r2 = live();
  graphqlPages(r2, 100, truncate(1));
  await assert.rejects(r2.collect(), /部署状态读不全/, 'R2 totalCount 读不全');
});

test('同一时刻自动作业与人工持有身份作业同时覆盖某次推送时记未证实', async () => {
  const f = fixture();
  const autoLog = 'https://github.com/' + repo + '/actions/runs/9001/job/9002';
  const manualLog = 'https://github.com/' + repo + '/actions/runs/9003/job/9004';
  const helper = { login: 'helper', type: 'User' };
  f.objects.set('/actions/runs/9003', run(9003, B, { event: 'workflow_dispatch', actor: helper, triggering_actor: helper }));
  f.set(deployments, [{ id: 9102, ref: 'main', environment, created_at: at(0) }, { id: 9101, ref: 'main', environment, created_at: at(0) }]);
  f.set('/deployments/9101/statuses', [{ id: 2, state: 'success', created_at: at(8), log_url: autoLog }, { id: 1, state: 'in_progress', created_at: at(0), log_url: autoLog }]);
  f.set('/deployments/9102/statuses', [{ id: 4, state: 'success', created_at: at(8), log_url: manualLog }, { id: 3, state: 'in_progress', created_at: at(0), log_url: manualLog }]);
  const report = await collectWith(f);
  const found = report.unverified.filter(item => item.pr === 7).map(item => [item.kind, item.reason]);
  assert.ok(found.some(([kind, reason]) => kind === 'executor' && reason === 'train-app-unverified'), JSON.stringify(found));
  assert.ok(found.some(([kind, reason]) => kind === 'executor-run' && reason === 'user-action'), JSON.stringify(found));
  assert.equal(report.prs[0].proven, false);
});

test('落地规则集旁路是列车 App 再加一个别的 App 时报错', async () => {
  const f = fixture();
  const details = f.objects.get('/rulesets/10');
  f.objects.set('/rulesets/10', { ...details, bypass_actors: [...details.bypass_actors,
    { actor_type: 'Integration', actor_id: 123, bypass_mode: 'always' }] });
  await assert.rejects(collectWith(f), /main 列车落地规则集 #10 的旁路须恰为列车 App（always）/);
});

// T1–T4（PLAN-0f4789cf）：只关乎单个样本的读取读不全时只记该样本 read-unverified，整轮照常出数；
// 代码缺陷仍整轮报错。
test('T1 单样本读不全只记该样本：比较分页状态不一致、分支活动不相接，整轮照常出数', async () => {
  const f = fixture([{ number: 7 }, { number: 8 }, { number: 9 }]);
  // 7：推送比较两页 status 不一致（ahead → diverged）。
  const compareRoute = page('/compare/' + B + '...' + H);
  const extra = f.addCommit(hex(700), [B]);
  f.addPage(compareRoute, { status: 'ahead', total_commits: 1, commits: [f.objects.get('/commits/' + H)], merge_base_commit: { sha: B } }, compareRoute + '&page=2');
  f.addPage(compareRoute + '&page=2', { status: 'diverged', total_commits: 1, commits: [extra], merge_base_commit: { sha: B } });
  // 8：PR 分支活动两条前后不相接。
  const ref8 = 'feature-8';
  f.set(activity(ref8), [record(151, ref8, 'push', H, hex(801), at(2)), record(152, ref8, 'push', hex(802), hex(803), at(3))]);
  const result = await collectWith(f);
  assert.deepEqual(result.prs.map(pr => [pr.number, pr.proven]), [[7, false], [8, false], [9, true]]);
  assert.deepEqual(result.unverified.filter(e => e.pr === 7).map(e => [e.reason, e.stage]), [['read-unverified', 'push']]);
  assert.deepEqual(result.unverified.filter(e => e.pr === 8).map(e => [e.reason, e.stage]), [['read-unverified', 'branch-history']]);
  assert.equal(result.prs[2].proven, true);
  assert.equal(result.current_streak, 1);
  const lines = [];
  assert.equal(await main(['--since', options.since, '--until', options.until], { api: f.api, write: line => lines.push(line), log: () => {} }), 0);
  assert.equal(JSON.parse(lines[0]).status, 'ok');
});

test('T2 比较 1200 条分 12 页读完不报错，合并提交每次推送只汇总一条', async () => {
  const f = fixture();
  const route = '/compare/' + B + '...' + H;
  const mk = (id, parents) => ({ sha: id, parents: parents.map(p => ({ sha: p })) });
  const commits = Array.from({ length: 1200 }, (_, i) => mk(hex(10000 + i), [B]));
  commits[0] = mk(hex(20000), [B, hex(20001)]);
  commits[400] = mk(hex(20002), [B, hex(20003)]);
  commits[800] = mk(hex(20004), [B, hex(20005)]);
  commits[1199] = mk(H, [B]);
  for (let i = 0; i < 12; i++) {
    const body = { status: 'ahead', total_commits: 1200, commits: commits.slice(i * 100, i * 100 + 100), merge_base_commit: { sha: B } };
    f.addPage(page(route) + (i ? '&page=' + (i + 1) : ''), body, i < 11 ? page(route) + '&page=' + (i + 2) : null);
  }
  const result = await collectWith(f);
  assert.equal(result.prs[0].proven, false);
  const merges = result.unverified.filter(e => e.reason === 'push-contains-merge');
  assert.equal(merges.length, 1);
  assert.equal(merges[0].merge_commits, 3);
  assert.equal(merges[0].evidence, 'https://github.com/' + repo + '/commit/' + hex(20000));
  assert.ok(!result.unverified.some(e => e.reason === 'read-unverified'));
});

test('T3 排除项的推送比较读不全只记该样本，连续数跳过排除项', async () => {
  const f = fixture([{ number: 7 }, { number: 8 }]);
  f.pages.set(page('/compare/' + B + '...' + H), new Error('compare 读取失败'));
  const result = await collectWith(f, { exclude: [7] });
  assert.equal(result.status, 'ok');
  assert.equal(result.prs[0].excluded, true);
  assert.deepEqual(result.unverified.filter(e => e.pr === 7).map(e => [e.reason, e.stage]), [['read-unverified', 'push']]);
  assert.equal(result.prs[1].proven, true);
  assert.equal(result.current_streak, 1);
});

test('T4 守卫：节点状态读不全给全部样本各记一条', async () => {
  const g = fixture([{ number: 7 }, { number: 8 }]);
  g.pages.set(page('/commits/' + H + '/statuses'), new Error('节点状态读取失败'));
  const result = await collectWith(g);
  assert.deepEqual(result.unverified.filter(e => e.reason === 'read-unverified').map(e => [e.pr, e.stage]),
    [[7, 'node-statuses'], [8, 'node-statuses']]);
});

// 任务 6f90b7e2（PLAN-6f90b7e2-counter-quota-20261211）：执行者批量读、不可变结果落盘；
// 任务 0f4789cf（PLAN-0f4789cf-counter-ratelimit-20261211）：进度写 stderr、撞限等重置接着读、无自定上限、运行按工作流预取。
// 假 gh：按 `repos/<repo><route>` 回放夹具，带 --include 时给出响应头与 Link；GraphQL 按同一夹具拼出部署页。
function spawnFixture(f, override = () => undefined, headers = []) {
  const calls = [];
  const graphql = deploymentsData(route => {
    const value = f.pages.get(route);
    return value === undefined ? undefined : structuredClone(typeof value === 'function' ? value() : value);
  });
  const spawn = (exe, args) => {
    const graphqlCall = args[1] === 'graphql';
    const route = graphqlCall ? 'graphql' : args.at(-1).slice(('repos/' + repo).length) || '/';
    calls.push(route);
    const special = override(route, args);
    if (special) return special;
    const include = args.includes('--include');
    const reply = (code, body, extra = []) => ({ status: code === 200 ? 0 : 1, stderr: '',
      stdout: (include ? ['HTTP/2.0 ' + code + ' X', ...headers, ...extra].join('\r\n') + '\r\n\r\n' : '') + JSON.stringify(body) });
    if (graphqlCall) {
      const variables = Object.fromEntries(args.flatMap((arg, i) => args[i - 1] === '-f' ? [arg.split(/=(.*)/s).slice(0, 2)] : []));
      return reply(200, { data: graphql(variables.query, variables) });
    }
    if (route === classicProtection) return reply(404, { message: 'Branch not protected' });
    for (const [match, build] of [[r => r.startsWith(runsCreated), runsPage], [r => workflowRuns.test(r), workflowRunsPage]]) {
      if (!match(route)) continue;
      const { body, next } = build(route, singleRuns(f.objects));
      return reply(200, body, next ? ['Link: <https://api.github.com/repos/' + repo + next + '>; rel="next"'] : []);
    }
    if (f.pages.has(route)) {
      const value = f.pages.get(route);
      if (value instanceof Error) return reply(500, { message: value.message });
      const { body, next } = typeof value === 'function' ? value() : value;
      return reply(200, body, next ? ['Link: <https://api.github.com/repos/' + repo + next + '>; rel="next"'] : []);
    }
    if (f.objects.has(route)) return reply(200, f.objects.get(route));
    return reply(404, { message: 'Not Found' });
  };
  return { spawn, calls };
}
const coreLimited = reset => ({ status: 1, stderr: 'gh: API rate limit exceeded (HTTP 403)', stdout: ['HTTP/2.0 403 Forbidden',
  'X-Ratelimit-Limit: 5000', 'X-Ratelimit-Remaining: 0', 'X-Ratelimit-Reset: ' + reset, 'X-Ratelimit-Resource: core'].join('\r\n') +
  '\r\n\r\n' + JSON.stringify({ message: 'API rate limit exceeded for user ID 1.' }) });
const secondaryLimited = (retryAfter = null) => ({ status: 1, stderr: '', stdout: ['HTTP/2.0 403 Forbidden',
  ...(retryAfter === null ? [] : ['Retry-After: ' + retryAfter])].join('\r\n') + '\r\n\r\n' +
  JSON.stringify({ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }) });
// 拨时钟：now 读这只钟，sleep 只记时长并把钟往前拨，不真等。
function fakeClock(start) {
  const clock = { at: start, sleeps: [] };
  clock.now = () => clock.at;
  clock.sleep = async ms => {
    clock.sleeps.push(ms);
    clock.at += ms;
  };
  return clock;
}
const afterWindow = Date.parse('2026-11-16T08:30:00Z');
const counterVersion = createHash('sha256').update(readFileSync(new URL('./retrigger-counter.mjs', import.meta.url))).digest('hex').slice(0, 12);
async function runMain(f, override, { headers, clock = fakeClock(afterWindow) } = {}) {
  const { spawn, calls } = spawnFixture(f, override, headers);
  const lines = [], log = [];
  const code = await main(['--since', options.since, '--until', options.until], { api: ghReader({ repo, spawn }),
    write: line => lines.push(line), log: line => log.push(line), now: clock.now, sleep: clock.sleep, retryDelayMs: 0 });
  assert.equal(lines.length, 1);
  return { code, out: JSON.parse(lines[0]), log, calls, clock };
}

test('P1 进度写 stderr：首行带版本戳与时段，逐段、逐 PR 各一行，每行带请求数与余量，满 60 秒补心跳', async () => {
  const f = fixture([{ number: 7 }, { number: 8 }, { number: 9 }]);
  const reset = Date.parse('2026-11-16T09:00:00Z') / 1000;
  const clock = fakeClock(afterWindow), timeline8 = page('/issues/8/timeline');
  const { code, out, log } = await runMain(f, route => { if (route === timeline8) clock.at += 61_000; },
    { clock, headers: ['X-Ratelimit-Remaining: 4321', 'X-Ratelimit-Reset: ' + reset, 'X-Ratelimit-Resource: core'] });
  assert.equal(code, 0, JSON.stringify(out).slice(0, 400));
  assert.equal(out.status, 'ok');
  assert.ok(log.length > 0, '没有进度行');
  assert.ok(log[0].includes('版本 ' + counterVersion), log[0]);
  assert.ok(log[0].includes('2026-11-16T08:00:00+08:00') && log[0].includes('2026-11-16T16:00:00+08:00'), log[0]);
  const stages = ['rules', 'main-activity', 'landings', 'samples', 'checks', 'staging', 'runs', 'attempts', 'executor'];
  const at = stages.map(stage => log.findIndex(line => line.includes('进入 ' + stage)));
  assert.ok(at.every((i, n) => i > 0 && (n === 0 || i > at[n - 1])), JSON.stringify(at));
  const samples = log.slice(at[3], at[4]);
  for (const [i, n] of [7, 8, 9].entries()) assert.ok(samples.some(line => line.includes('#' + n + ' ' + (i + 1) + '/3')), '#' + n);
  assert.ok(log.every(line => /请求 \d+/.test(line)), log.find(line => !/请求 \d+/.test(line)));
  assert.ok(log[0].includes('余量未知'), log[0]);
  assert.ok(log.some(line => line.includes('core 4321')), '进度行没有余量');
  assert.ok(log.some(line => line.includes('心跳')), '满 60 秒没有心跳');
  assert.match(log.at(-1), /结束 ok/);
});

test('P2 撞限等到重置再读同一路由，整轮照常出数；读取器怎么判撞限', async () => {
  const f = fixture([{ number: 7 }, { number: 8 }, { number: 9 }]);
  const reset = Date.parse('2026-11-16T09:00:00Z') / 1000;
  const timeline8 = page('/issues/8/timeline');
  let hits = 0;
  const { code, out, log, calls, clock } = await runMain(f, route => route === timeline8 && hits++ === 0 ? coreLimited(reset) : undefined);
  assert.equal(code, 0, JSON.stringify(out).slice(0, 400));
  assert.equal(out.status, 'ok');
  assert.equal(out.prs.length, 3);
  assert.ok(!out.unverified.some(e => e.reason === 'read-unverified'), JSON.stringify(out.unverified));
  assert.deepEqual(clock.sleeps, [reset * 1000 - afterWindow + 1000]);
  assert.equal(calls.filter(route => route === timeline8).length, 2);
  assert.ok(log.some(line => line.includes('撞限（core），等到 17:00:01（北京）')), log.join('\n'));
  // 读取器：secondary limit、429、本机 gh 入口的退出码 75 都判撞限；剩余额度充足的普通 403 不算。
  const reader = response => ghReader({ repo, spawn: () => response });
  for (const [label, response] of [
    ['secondary', secondaryLimited(60)],
    ['429', { status: 1, stdout: 'HTTP/2.0 429 Too Many Requests\r\nRetry-After: 30\r\n\r\n{}' }],
    ['入口退出码 75', { status: 75, stdout: '', stderr: 'GH_RATE_LIMITED: core remaining 120' }],
  ]) await assert.rejects(reader(response).get('/'), e => e.rateLimited === true && e.global === true, label);
  await assert.rejects(reader({ status: 1, stdout: 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 4000\r\n\r\n' +
    JSON.stringify({ message: 'Resource not accessible by integration' }) }).get('/'), e => !e.rateLimited && /HTTP 403/.test(e.message));
});

test('P2a 入口退出码 75 时查一次 rate_limit，等到该桶重置再读', async () => {
  const f = fixture([{ number: 7 }, { number: 8 }]);
  const reset = Date.parse('2026-11-16T09:10:00Z') / 1000;
  const timeline8 = page('/issues/8/timeline');
  let hits = 0, rateLimitReads = 0;
  const { code, out, calls, clock } = await runMain(f, (route, args) => {
    if (args.at(-1) === 'rate_limit') {
      rateLimitReads++;
      return { status: 0, stderr: '', stdout: 'HTTP/2.0 200 OK\r\n\r\n' + JSON.stringify({ resources: {
        core: { limit: 5000, remaining: 0, reset, used: 5000 }, graphql: { limit: 5000, remaining: 4000, reset: reset + 600, used: 1000 } } }) };
    }
    if (route === timeline8 && hits++ === 0) return { status: 75, stdout: '', stderr: 'GH_RATE_LIMITED rate limit: core 余 120，17:10 恢复\n' };
  });
  assert.equal(code, 0, JSON.stringify(out).slice(0, 400));
  assert.equal(out.status, 'ok');
  assert.equal(rateLimitReads, 1);
  assert.deepEqual(clock.sleeps, [reset * 1000 - afterWindow + 1000]);
  assert.equal(calls.filter(route => route === timeline8).length, 2);
});

test('P2b 二级限流先按 Retry-After 等，连续再撞且无 Retry-After 时翻倍', async () => {
  const f = fixture([{ number: 7 }, { number: 8 }]);
  const timeline8 = page('/issues/8/timeline');
  let hits = 0;
  const { code, out, calls, clock } = await runMain(f, route => {
    if (route !== timeline8) return undefined;
    hits++;
    return hits === 1 ? secondaryLimited(60) : hits === 2 ? secondaryLimited() : undefined;
  });
  assert.equal(code, 0, JSON.stringify(out).slice(0, 400));
  assert.equal(out.status, 'ok');
  assert.deepEqual(clock.sleeps, [60_000, 120_000]);
  assert.equal(calls.filter(route => route === timeline8).length, 3);
});

test('P3 没有自定读取上限：执行者段两万多次读取照常出数', async () => {
  const f = fixture();
  const total = 201 * 100, first = 50_000_000;
  f.api.graphql = async (query, { after, env = environment } = {}) => {
    // 部署只录在旧环境；B4-2 双读后新环境也要查一遍，这里给空连接（两万多次读取只数旧环境那份，够两万）。
    if (env !== environment) return { repository: { deployments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    const offset = after ? Number(after) : 0, size = Math.min(100, total - offset);
    return { repository: { deployments: { pageInfo: { hasNextPage: offset + size < total, endCursor: String(offset + size) },
      nodes: Array.from({ length: size }, (_, i) => ({ databaseId: first + offset + i, createdAt: at(3), environment, ref: null,
        statuses: { totalCount: 0, nodes: [] } })) } } };
  };
  const get = f.api.get;
  f.api.get = async route => {
    const id = /^\/deployments\/(\d+)$/.exec(route)?.[1];
    return id ? { id: Number(id), ref: 'feature-' + id } : get(route);
  };
  const report = await collectWith(f);
  assert.equal(report.status, 'ok');
  assert.ok(report.coverage.requests > 20_000, String(report.coverage.requests));
});

// 把 n 个自动发起的持有身份部署插进录制的部署列表（17:07:41 与 17:02:11 之间），REST 按 100 条分页回放；
// 新增运行属于工作流 workflow，与录制的运行（whimwren-train-hosted）分属两个工作流。
function widenDeployments(l, n, workflow = 777) {
  const rows = livePage(l, deployments);
  const at = rows.findIndex(d => d.id === 8447965319);
  const added = Array.from({ length: n }, (_, i) => {
    const id = rows[at - 1].id - 1 - i, runId = 9200000000 + i;
    const log_url = 'https://github.com/' + repo + '/actions/runs/' + runId + '/job/' + (9300000000 + i);
    l.rec.page[page('/deployments/' + id + '/statuses')] = { next: null, body: [
      { id: 2, state: 'success', created_at: '2026-12-10T17:06:00Z', log_url },
      { id: 1, state: 'in_progress', created_at: '2026-12-10T17:05:05Z', log_url }] };
    l.rec.get['/actions/runs/' + runId] = { id: runId, workflow_id: workflow, event: 'workflow_run', status: 'completed', run_attempt: 1,
      head_sha: hex(3), created_at: '2026-12-10T17:04:58Z', actor: workflowBot, triggering_actor: workflowBot };
    return { id, ref: 'main', environment, created_at: '2026-12-10T17:05:00Z' };
  });
  const all = [...rows.slice(0, at), ...added, ...rows.slice(at)], first = page(deployments);
  for (let i = 0; i * 100 < all.length; i++) {
    l.rec.page[i ? first + '&page=' + (i + 1) : first] = { body: all.slice(i * 100, i * 100 + 100),
      next: (i + 1) * 100 < all.length ? first + '&page=' + (i + 2) : null };
  }
}
function recordCalls(l) {
  const calls = [];
  for (const method of ['get', 'getPage', 'graphql']) {
    const fn = l.api[method];
    l.api[method] = async (...args) => {
      calls.push(method === 'graphql' ? 'graphql' : args[0]);
      return fn(...args);
    };
  }
  return calls;
}
const singleRunRead = route => /^\/actions\/runs\/\d+$/.test(route);

test('6f90b7e2-T2 部署数不放大调用数：部署与状态按页批量读，运行按工作流预取', async () => {
  const runFor = async n => {
    const l = live();
    widenDeployments(l, n);
    const calls = recordCalls(l);
    const report = await l.collect();
    assert.equal(pr1620(report).proven, true, JSON.stringify(pr1620(report).unverified));
    return { report, calls };
  };
  const small = await runFor(40), large = await runFor(1000);
  assert.equal(large.report.executor_runs.length - small.report.executor_runs.length, 960);
  const prefetch = calls => calls.filter(route => workflowRuns.test(route) || singleRunRead(route)).length;
  const diff = large.report.coverage.requests - small.report.coverage.requests;
  assert.ok(diff <= Math.ceil(1000 / 100) + prefetch(large.calls), '请求数之差 ' + diff + '，预取 ' + prefetch(large.calls));
  for (const { calls } of [small, large]) {
    assert.deepEqual(calls.filter(route => /^\/deployments\/\d+\/statuses/.test(route)), []);
    // 每个工作流只为取 workflow_id 单读一个运行，其余由按工作流的列表预取。
    assert.ok(calls.filter(singleRunRead).length <= 2, JSON.stringify(calls.filter(singleRunRead)));
  }
});

test('P4 运行预取只翻持有身份的工作流，不按时段列全仓库；结果与逐个单取相同', async () => {
  const n = 250;
  const setup = () => {
    const l = live();
    widenDeployments(l, n);
    // created= 列表里塞大量无关运行（别的工作流）。
    for (let i = 0; i < 500; i++) {
      l.rec.get['/actions/runs/' + (9100000000 + i)] = { id: 9100000000 + i, workflow_id: 888, event: 'push', status: 'completed',
        run_attempt: 1, head_sha: hex(4), created_at: '2026-12-10T17:03:00Z', actor: workflowBot, triggering_actor: workflowBot };
    }
    return l;
  };
  const l = setup(), calls = recordCalls(l);
  const report = await l.collect();
  assert.deepEqual(calls.filter(route => route.startsWith(runsCreated)), []);
  const pages = workflow => calls.filter(route => workflowRuns.exec(route)?.[1] === String(workflow)).length;
  assert.equal(pages(777), Math.ceil(n / 100));
  assert.equal(pages(888), 0);
  assert.ok(pages(436315657) >= 1);
  // 基线：按工作流的列表读不到时照旧逐个单取。
  const single = setup();
  const getPage = single.api.getPage;
  single.api.getPage = async route => {
    if (workflowRuns.test(route) || route.startsWith(runsCreated)) throw new Error('预取读取失败');
    return getPage(route);
  };
  const baseline = await single.collect();
  const { coverage: _a, ...got } = report, { coverage: _b, ...want } = baseline;
  assert.deepEqual(got, want);
  assert.equal(pr1620(report).proven, true, JSON.stringify(pr1620(report).unverified));
});

test('6f90b7e2-T3 进程中断后用同一缓存目录续跑：已落盘的提交、比较、作业、尝试不再请求，结果与一次跑完相同', async () => {
  const setup = () => {
    const l = live();
    // 落地运行第 2 次尝试（读作业与尝试），上车门第 2 次尝试晚于落地（只读不计），均已完成。
    const route = '/actions/runs/' + landingRun;
    l.rec.get[route].run_attempt = 2;
    l.rec.get['/actions/jobs/' + landingJob] = { id: landingJob, run_id: landingRun, run_attempt: 2, status: 'completed' };
    l.rec.get[route + '/attempts/2'] = { ...l.rec.get[route], run_attempt: 2, triggering_actor: userOwner, status: 'completed' };
    const boarding = livePage(l, actions(H1620)).workflow_runs.find(r => r.name === 'whimwren-boarding');
    boarding.run_attempt = 2;
    l.rec.get['/actions/runs/' + boarding.id + '/attempts/2'] = { ...boarding, triggering_actor: userOwner,
      run_started_at: '2026-12-10T17:35:00Z', status: 'completed' };
    return { l, calls: recordCalls(l) };
  };
  const durable = route => /^\/commits\/[0-9a-f]{40}$|^\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}|^\/actions\/jobs\/\d+$|^\/actions\/runs\/\d+\/attempts\/\d+$/.test(route);
  const base = setup();
  const baseline = await collect({ repo, ...base.l.rec.window, api: base.l.api, retryDelayMs: 0 });
  const cacheDir = mkdtempSync(join(tmpdir(), 'retrigger-cache-'));
  try {
    const first = setup();
    const limitAt = base.calls.length - 1;
    let n = 0;
    // 撞限现在会等，不再中断；这里用全局读取失败模拟进程被杀。
    for (const method of ['get', 'getPage', 'graphql']) {
      const fn = first.l.api[method];
      first.l.api[method] = async (...args) => {
        if (n++ >= limitAt) throw Object.assign(new Error('读取中断'), { readFailure: true, global: true });
        return fn(...args);
      };
    }
    await assert.rejects(collect({ repo, ...first.l.rec.window, api: first.l.api, retryDelayMs: 0, cacheDir }), /读取中断/);
    const saved = new Set(first.calls.filter(durable));
    for (const kind of ['/commits/', '/compare/', '/actions/jobs/', '/attempts/']) assert.ok([...saved].some(r => r.includes(kind)), kind);
    const second = setup();
    const report = await collect({ repo, ...second.l.rec.window, api: second.l.api, retryDelayMs: 0, cacheDir });
    assert.deepEqual(second.calls.filter(route => saved.has(route)), []);
    const { coverage: _resumed, ...resumed } = report, { coverage: _once, ...once } = baseline;
    assert.deepEqual(resumed, once);
  } finally {
    await removeTestDirectory(cacheDir);
  }
});

test('6f90b7e2-T4 整轮报错也输出 coverage：请求数与按段计数', async () => {
  const f = fixture();
  f.pages.set(page(rulesRoute), new Error('规则集读取失败'));
  const lines = [];
  assert.equal(await main(['--since', options.since, '--until', options.until],
    { api: f.api, write: line => lines.push(line), log: () => {}, retryDelayMs: 0 }), 1);
  const out = JSON.parse(lines[0]);
  assert.match(out.error, /规则集读取失败/);
  assert.equal(out.coverage?.requests, 4);
  assert.equal(out.coverage?.stages?.rules, 4);
});

test('whimwren B7-3: 规则集把列车钉在新名 whimwren-train-landed 上时认出列车 App；钉在旧名 whimwren-train-landed 上不认', async () => {
  const f = fixture();
  f.mainRule.parameters.required_status_checks[0].context = 'whimwren-train-landed';
  const result = await collectWith(f);
  assert.equal(result.train_landing, 'enabled');
  assert.equal(result.prs[0].proven, true);
  const old = fixture();
  old.mainRule.parameters.required_status_checks[0].context = 'whimwren-train-landed';
  assert.notEqual((await collectWith(old)).train_landing, 'enabled', '旧名封条不算列车落地');
});

test('whimwren B7-3: 新名封条钉到另一个 App 时报错点名新名，仍判 train-app-unverified', async () => {
  const f = fixture();
  f.mainRule.parameters.required_status_checks[0].context = 'whimwren-train-landed';
  f.set(rulesRoute, [f.mainRule, { ...requiredRule(), parameters: { required_status_checks: [
    { context: 'whimwren-train-landed', integration_id: 123 },
  ] } }]);
  await assert.rejects(collectWith(f), { message: /whimwren-train-landed/, reason: 'train-app-unverified' });
});
