// K9（PLAN-pr-to-merge-latency-20261202 C 节）：列车 staging 提交的树与另一次已验证的 staging 运行的树相同时，复用那次结果。
// 判定是 evaluateStagingRun 的 staging 推送分支；place 在 staging 推送时问它，命中输出 run=false、reuse=true。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateStagingRun, TARGETS } from './whimwren-tree-reuse.mjs';
import { main } from './whimwren-place.mjs';
import { removeTestDirectory } from './test-temp-cleanup.mjs';

const REPO = 'o/r';
const TREE = 'a'.repeat(40);
const OTHER_TREE = 'b'.repeat(40);
const SHA_NEW = '2'.repeat(40);
const SHA_OLD = '1'.repeat(40);
const BOT = { login: 'whimwren-admission[bot]', type: 'Bot' };
const WF = 'whimwren-required-tests.yml';
// 与源码同一份清单，改名过渡期含新名，B4-2 删旧名时自动跟着变。这里派生而非写死：源码第 46 行 TARGETS 已加新名
// 'whimwren-cloud-tests'，写死旧三名会让夹具造出的护栏运行缺新名作业，复用判不成立（K9 三条断言随之红）。
const REQUIRED = [...TARGETS['whimwren-required-tests.yml'].jobs];
const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });

const priorRun = (change = {}) => ({ id: 500, run_attempt: 2, run_number: 80, event: 'push', head_branch: 'whimwren-train/staging',
  head_sha: SHA_OLD, head_commit: { id: SHA_OLD, tree_id: TREE }, path: `.github/workflows/${WF}`, status: 'completed',
  conclusion: 'success', actor: BOT, repository: { full_name: REPO }, head_repository: { full_name: REPO }, ...change });
const okJobs = () => REQUIRED.map((name, i) => ({ id: 10 + i, run_id: 500, name, status: 'completed', conclusion: 'success' }));

function github({ runs = [priorRun()], jobs = okJobs(), tree = TREE } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.pathname === `/repos/${REPO}/commits/${SHA_NEW}`) return reply(200, { sha: SHA_NEW, commit: { tree: { sha: tree } } });
    if (u.pathname === `/repos/${REPO}/actions/workflows/${WF}/runs` || u.pathname === `/repos/${REPO}/actions/workflows/whimwren-required-tests.yml/runs`) {
      const list = runs.filter((run) => !u.searchParams.has('branch') || run.head_branch === u.searchParams.get('branch'));
      return reply(200, { total_count: list.length, workflow_runs: list });
    }
    if (/\/actions\/runs\/\d+\/attempts\/\d+\/jobs$/.test(u.pathname)) return reply(200, { total_count: jobs.length, jobs });
    return reply(404, {});
  };
  return { fetchImpl, calls };
}
const env = (change = {}) => ({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/whimwren-train/staging', GITHUB_ACTOR: BOT.login,
  GITHUB_SHA: SHA_NEW, GITHUB_RUN_ID: '900', GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_OWNER: 'o', GITHUB_TOKEN: 't',
  REUSE_WORKFLOW: WF, ...change });

test('K9 不同 sha、同一棵树、前一次是绿的 staging 运行 → 复用，资格 STAGING_RUN_SAME_TREE，写明来源运行与第几次尝试', async () => {
  const got = await evaluateStagingRun(env(), github().fetchImpl);
  assert.equal(got.run_heavy, false);
  assert.equal(got.qualification, 'STAGING_RUN_SAME_TREE');
  assert.equal(got.source_run_id, 500);
  assert.equal(got.source_attempt, 2);
  assert.equal(got.source_sha, SHA_OLD);
  assert.equal(got.current_sha_pass, false);
});

test('K9 staging-hosted 上的绿运行同样算；本次运行自己不算', async () => {
  const hosted = await evaluateStagingRun(env(), github({ runs: [priorRun({ head_branch: 'whimwren-train/staging-hosted' })] }).fetchImpl);
  assert.equal(hosted.run_heavy, false);
  const self = await evaluateStagingRun(env({ GITHUB_RUN_ID: '500' }), github().fetchImpl);
  assert.equal(self.run_heavy, true);
});

test('K9 红、部分完成、带 -skipped、非列车 bot、不同树、作业不是恰好一次 → 都不复用', async () => {
  const skipped = okJobs().map((job) => (job.name === 'ci-suites' ? { ...job, name: 'ci-suites-skipped', conclusion: 'skipped' } : job));
  const cases = {
    red: github({ runs: [priorRun({ conclusion: 'failure' })] }),
    partial: github({ runs: [priorRun({ status: 'in_progress', conclusion: null })] }),
    skipped: github({ jobs: skipped }),
    nonTrainBot: github({ runs: [priorRun({ actor: { login: 'github-actions[bot]', type: 'Bot' } })] }),
    nonBot: github({ runs: [priorRun({ actor: { login: 'o', type: 'User' } })] }),
    differentTree: github({ runs: [priorRun({ head_commit: { id: SHA_OLD, tree_id: OTHER_TREE } })] }),
    jobTwice: github({ jobs: [...okJobs(), { ...okJobs()[0], id: 99 }] }),
    jobMissing: github({ jobs: okJobs().slice(1) }),
  };
  for (const [name, g] of Object.entries(cases)) {
    const got = await evaluateStagingRun(env(), g.fetchImpl);
    assert.equal(got.run_heavy, true, name);
    assert.notEqual(got.qualification, 'STAGING_RUN_SAME_TREE', name);
  }
});

test('K9 读不到树或读失败 → 照跑，原因码不带错误文本', async () => {
  const noTree = await evaluateStagingRun(env(), github({ tree: 'x' }).fetchImpl);
  assert.deepEqual([noTree.run_heavy, noTree.reason], [true, 'staging_tree_unreadable']);
  const down = await evaluateStagingRun(env(), async () => reply(403, {}));
  assert.deepEqual([down.run_heavy, down.reason], [true, 'github_request_failed@staging_commit:403']);
});

test('K9 非列车名单的推送者、别的引用 → 不读、照跑', async () => {
  for (const change of [{ GITHUB_ACTOR: 'someone' }, { GITHUB_REF: 'refs/heads/whimwren-train/other' }]) {
    const g = github();
    const got = await evaluateStagingRun(env(change), g.fetchImpl);
    assert.deepEqual([got.run_heavy, got.reason, g.calls.length], [true, 'push_context_not_eligible', 0]);
  }
});

test('K9 place：staging 推送命中 → run=false、reuse=true、reuse_source 写明来源运行与尝试；不命中 → run=true、reuse=false', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'k9-place-'));
  t.after(() => removeTestDirectory(dir));
  let n = 0;
  const place = async (g) => {
    const eventPath = path.join(dir, 'event.json');
    const outputPath = path.join(dir, `out-${n += 1}`);
    writeFileSync(eventPath, JSON.stringify({ repository: { visibility: 'public', default_branch: 'main' } }));
    writeFileSync(outputPath, '');
    t.mock.method(console, 'log', () => {});
    await main({ ...env(), GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath,
      GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/${WF}@refs/heads/whimwren-train/staging` }, g.fetchImpl);
    t.mock.restoreAll();
    return Object.fromEntries(readFileSync(outputPath, 'utf8').trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  };
  const hit = await place(github());
  assert.deepEqual([hit.run, hit.reuse, hit.reuse_source], ['false', 'true', '500/2']);
  const miss = await place(github({ runs: [priorRun({ conclusion: 'failure' })] }));
  assert.deepEqual([miss.run, miss.reuse], ['true', 'false']);
});

// B4 批三 PR-α（双认）：按文件做的键新旧双认——旧名下发起也认跑在新文件名下的运行，新名发起也认跑在旧名下的运行。
// 修前红：TARGETS 只有旧键，且只查 REUSE_WORKFLOW 这一个文件。
test('B4 批三双认：新路径的运行能复用（新旧互为别名）', async () => {
  const NEW_WF = 'whimwren-required-tests.yml';
  const newRun = priorRun({ path: `.github/workflows/${NEW_WF}` });
  const oldSide = await evaluateStagingRun(env(), github({ runs: [newRun] }).fetchImpl);
  assert.equal(oldSide.run_heavy, false, JSON.stringify(oldSide));
  const oldRun = priorRun();
  const newSide = await evaluateStagingRun(env({ REUSE_WORKFLOW: NEW_WF }), github({ runs: [oldRun] }).fetchImpl);
  assert.equal(newSide.run_heavy, false, JSON.stringify(newSide));
  const newBoth = await evaluateStagingRun(env({ REUSE_WORKFLOW: NEW_WF }), github({ runs: [newRun] }).fetchImpl);
  assert.equal(newBoth.run_heavy, false, JSON.stringify(newBoth));
});

// ---- Whimwren 改名 B7-1a：暂存引用与 bot login 双认（新名 whimwren-train/*，App id 为主键、login 作兼容别名、新旧都认）。----
const NEW_BOT = 'whimwren-admission[bot]';
const NEW_CI_BOT = 'whimwren-ci-checks-turing-20261018[bot]';

test('B7-1a 双认：新暂存分支名 whimwren-train/staging 与 staging-hosted 上、新 login 推的绿运行同样复用', async () => {
  const a = await evaluateStagingRun(env({ GITHUB_REF: 'refs/heads/whimwren-train/staging', GITHUB_ACTOR: NEW_BOT }),
    github({ runs: [priorRun({ head_branch: 'whimwren-train/staging', actor: { login: NEW_BOT, id: 337003645, type: 'Bot' } })] }).fetchImpl);
  assert.equal(a.run_heavy, false, JSON.stringify(a));
  assert.equal(a.source_branch, 'whimwren-train/staging');
  const b = await evaluateStagingRun(env({ GITHUB_REF: 'refs/heads/whimwren-train/staging-hosted', GITHUB_ACTOR: NEW_CI_BOT }),
    github({ runs: [priorRun({ head_branch: 'whimwren-train/staging-hosted', actor: { login: NEW_CI_BOT, type: 'Bot' } })] }).fetchImpl);
  assert.equal(b.run_heavy, false, JSON.stringify(b));
});

test('B7-1a 双认：App id 为主键——login 不在名单里但 id 是 337003645 的 bot 仍算列车；新前缀下的相似引用仍拒', async () => {
  const byId = await evaluateStagingRun(env(),
    github({ runs: [priorRun({ actor: { login: 'whimwren-admission-renamed[bot]', id: 337003645, type: 'Bot' } })] }).fetchImpl);
  assert.equal(byId.run_heavy, false, JSON.stringify(byId));
  for (const ref of ['refs/heads/whimwren-train/staging.tmp', 'refs/heads/whimwren-train/staging-other']) {
    const g = github();
    const got = await evaluateStagingRun(env({ GITHUB_REF: ref }), g.fetchImpl);
    assert.deepEqual([got.run_heavy, got.reason, g.calls.length], [true, 'push_context_not_eligible', 0], ref);
  }
});

test('B7-1a 双认：TRAIN_LOGINS 同时列旧 login 与新 login（旧名留到 B8）', async () => {
  const { TRAIN_LOGINS } = await import('./whimwren-tree-reuse.mjs');
  for (const login of ['whimwren-ci-checks-turing-20261018[bot]', NEW_CI_BOT, 'whimwren-admission[bot]', NEW_BOT])
    assert.ok(TRAIN_LOGINS.includes(login), login);
});

// B7-1a：evaluatePush 的 main 推送门（whimwren-tree-reuse.mjs:219）认新旧 login，陌生 login 拒。修前：新 login 得到 push_context_not_eligible。
test('B7-1a dual name: evaluatePush admits a main push by the new executor login, and refuses a stranger login', async () => {
  const { evaluatePush } = await import('./whimwren-tree-reuse.mjs');
  const calls = [];
  const down = async (url) => { calls.push(url); return reply(404, {}); };
  for (const login of ['whimwren-admission[bot]', NEW_BOT]) {
    calls.length = 0;
    const got = await evaluatePush(env({ GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: login }), down);
    assert.notEqual(got.reason, 'push_context_not_eligible', `${login}: ${JSON.stringify(got)}`);
    assert.ok(calls.length > 0, `${login} reached the API reads`);
  }
  calls.length = 0;
  const stranger = await evaluatePush(env({ GITHUB_REF: 'refs/heads/main', GITHUB_ACTOR: 'whimwren-stranger[bot]' }), down);
  assert.deepEqual([stranger.run_heavy, stranger.reason, calls.length], [true, 'push_context_not_eligible', 0]);
});
