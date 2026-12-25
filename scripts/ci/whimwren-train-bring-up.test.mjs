// 块 A（任务 3f4ec419，PLAN-train-drift-automerge-20261203 §2）：列车带起模块自身的用例，跑在一个只答它那几条请求的假 GitHub 上。
// 修前红：模块不存在，导入即失败。入口级的六条（A①–A⑥）在 train-hosted-entry.test.mjs 末尾。
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { BRING_UP_PERMISSIONS, HEAD_READS, HEAD_READ_EVERY_MS, trainBringUp } from './whimwren-train-bring-up.mjs';

const REPO = 'owner/repo', APP = 5164952, PR = 7;
const h = c => c.repeat(40);
const HEAD = h('a'), MAIN = h('b'), MERGED = h('c');
const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const ENV = { GITHUB_REPOSITORY: REPO, CLUED_ADMISSION_APP_ID: String(APP), CLUED_ADMISSION_APP_PRIVATE_KEY: KEY };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// update：update-branch 的回答；parents、signed：合并提交的形状；appears：第几次读 PR 时新 head 出现（0 = 永不）；
// installation：安装上的权限；pull：覆盖 PR 的字段；mainMoves：update-branch 之后 main 又前进到这个提交。
function github({ update = 202, parents = [HEAD, MAIN], signed = true, appears = 1, installation = { contents: 'write', pull_requests: 'write', checks: 'write' },
  pull = {}, checkStatus = 201, mainMoves = null } = {}) {
  const calls = [];
  let updated = false, readsAfter = 0, main = MAIN;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url), method = init.method ?? 'GET', body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, path: u.pathname, body, bearer: init.headers.authorization });
    if (u.pathname === `/repos/${REPO}/installation`) return json({ id: 9, permissions: installation });
    if (u.pathname === '/app/installations/9/access_tokens') return json({ token: 'installation-token' }, 201);
    if (u.pathname === `/repos/${REPO}/pulls/${PR}`) {
      const sha = updated && appears > 0 && ++readsAfter >= appears ? MERGED : HEAD;
      return json({ number: PR, state: 'open', draft: false, head: { sha, repo: { full_name: REPO } },
        base: { ref: 'main', repo: { full_name: REPO, default_branch: 'main' } }, ...pull });
    }
    if (u.pathname === `/repos/${REPO}/branches/main`) return json({ commit: { sha: main } });
    if (u.pathname === `/repos/${REPO}/pulls/${PR}/update-branch`) {
      if (update !== 202) return json({ message: update === 422 ? 'merge conflict between base and head' : 'Resource not accessible by integration' }, update);
      updated = true;
      if (mainMoves) main = mainMoves;
      return json({ message: 'Updating pull request branch.' }, 202);
    }
    if (u.pathname === `/repos/${REPO}/commits/${MERGED}`) return json({ sha: MERGED, parents: parents.map(sha => ({ sha })),
      committer: { login: signed ? 'web-flow' : 'someone' }, commit: { verification: { verified: signed } } });
    if (u.pathname === `/repos/${REPO}/check-runs`) return json({ id: 1, app: { id: APP } }, checkStatus);
    return assert.fail(`unexpected request ${method} ${url}`);
  };
  return { calls, fetchImpl, of: (method, suffix) => calls.filter(c => c.method === method && c.path.endsWith(suffix)) };
}
const slept = [];
const run = (gh, extra = {}) => trainBringUp({ env: ENV, fetchImpl: gh.fetchImpl, pr: PR, head: HEAD, sleep: async ms => { slept.push(ms); }, ...extra });

test('合入成功：update-branch 带 expected_head_sha，核过合并提交后在新 head 上发 kooyumi-main-merge', async () => {
  const gh = github();
  const result = await run(gh);
  assert.deepEqual({ result: result.result, pr: result.pr, head_sha: result.head_sha, merged_head_sha: result.merged_head_sha, main_sha: result.main_sha },
    { result: 'merged', pr: PR, head_sha: HEAD, merged_head_sha: MERGED, main_sha: MAIN });
  assert.deepEqual(gh.of('PUT', '/update-branch').map(c => c.body), [{ expected_head_sha: HEAD }]);
  const [check] = gh.of('POST', '/check-runs');
  assert.deepEqual([check.body.name, check.body.head_sha, check.body.status, check.body.conclusion, check.body.external_id],
    ['whimwren-main-merge', MERGED, 'completed', 'success', `main-merge:1:${PR}:${HEAD}:${MAIN}`]);
  // 令牌：只要带起用的三项权限；之后的读写都用它（不是 JWT）。
  const [mint] = gh.of('POST', '/access_tokens');
  assert.deepEqual(mint.body, { repositories: ['repo'], permissions: { ...BRING_UP_PERMISSIONS } });
  assert.ok(gh.calls.filter(c => c.path.startsWith(`/repos/${REPO}/`) && !c.path.endsWith('/installation')).every(c => c.bearer === 'Bearer installation-token'));
});

test('安装上有 workflows: write 才申请它', async () => {
  const gh = github({ installation: { contents: 'write', pull_requests: 'write', checks: 'write', workflows: 'write' } });
  assert.equal((await run(gh)).result, 'merged');
  assert.deepEqual(gh.of('POST', '/access_tokens')[0].body.permissions, { ...BRING_UP_PERMISSIONS, workflows: 'write' });
});

test('update-branch 之后 main 又前进：第二父是调用时的 main 也认，证明写的是实际合进来的那个 main', async () => {
  const gh = github({ mainMoves: h('d') });
  const result = await run(gh);
  assert.deepEqual([result.result, result.main_sha], ['merged', MAIN]);
  assert.equal(gh.of('POST', '/check-runs')[0].body.external_id, `main-merge:1:${PR}:${HEAD}:${MAIN}`);
});

test('update-branch 返回 422 或 403：refused，写明状态，不读新 head、不发证明', async () => {
  for (const status of [422, 403]) {
    const gh = github({ update: status });
    const result = await run(gh);
    assert.equal(result.result, 'refused');
    assert.match(result.reason, new RegExp(`update-branch 返回 HTTP ${status}`));
    if (status === 403) assert.match(result.reason, /workflows 权限/);
    assert.deepEqual(gh.of('POST', '/check-runs'), []);
    assert.equal(gh.of('PUT', '/update-branch').length, 1, '不重试');
  }
});

test('新 head 的父不是 [旧 head, main]，或不是 GitHub 签名：unattested，不发证明，原因一次列全', async () => {
  for (const [shape, wants] of [[{ parents: [HEAD, h('e')] }, [/父提交不是 \[/]], [{ parents: [h('e'), MAIN] }, [/父提交不是 \[/]],
    [{ parents: [HEAD] }, [/父提交不是 \[/]], [{ signed: false }, [/不是 GitHub 签名的合并提交/]],
    [{ parents: [h('e'), MAIN], signed: false }, [/父提交不是 \[/, /不是 GitHub 签名的合并提交/]]]) {
    const gh = github(shape);
    const result = await run(gh);
    assert.deepEqual([result.result, result.merged_head_sha], ['unattested', MERGED], JSON.stringify(shape));
    for (const want of wants) assert.match(result.reason, want);
    assert.deepEqual(gh.of('POST', '/check-runs'), []);
  }
});

test('PR 已关、是草稿、来自别的仓库或 head 已变：none，不调 update-branch', async () => {
  for (const pull of [{ state: 'closed' }, { draft: true }, { head: { sha: HEAD, repo: { full_name: 'fork/repo' } } },
    { head: { sha: h('f'), repo: { full_name: REPO } } }]) {
    const gh = github({ pull });
    assert.equal((await run(gh)).result, 'none', JSON.stringify(pull));
    assert.deepEqual(gh.of('PUT', '/update-branch'), []);
  }
});

test('新 head 一直没出现：按通行间隔读满次数后 unconfirmed，不发证明', async () => {
  slept.length = 0;
  const gh = github({ appears: 0 });
  const result = await run(gh);
  assert.equal(result.result, 'unconfirmed');
  assert.deepEqual(slept, Array(HEAD_READS).fill(HEAD_READ_EVERY_MS));
  assert.deepEqual(gh.of('POST', '/check-runs'), []);
});

test('证明没发出去、App 未配置、请求抛错：各有结论，从不抛', async () => {
  const refusedCheck = await run(github({ checkStatus: 403 }));
  assert.deepEqual([refusedCheck.result, refusedCheck.merged_head_sha], ['unattested', MERGED]);
  const gh = github();
  const unconfigured = await trainBringUp({ env: { GITHUB_REPOSITORY: REPO }, fetchImpl: gh.fetchImpl, pr: PR, head: HEAD, sleep: async () => {} });
  assert.equal(unconfigured.result, 'skipped');
  assert.deepEqual(gh.calls, []);
  const thrown = await trainBringUp({ env: ENV, fetchImpl: async () => { throw new Error('socket hang up'); }, pr: PR, head: HEAD, sleep: async () => {} });
  assert.deepEqual([thrown.result, thrown.reason], ['error', 'socket hang up']);
  assert.equal((await trainBringUp({ env: ENV, fetchImpl: gh.fetchImpl, pr: 0, head: 'abc', sleep: async () => {} })).result, 'refused');
});

// Whimwren 改名 B4：执行者 App 的 id 和私钥先认 WHIMWREN_ADMISSION_APP_*（非空就用），没有再认旧的 CLUED_ADMISSION_APP_*。
test('执行者 App 先认新名 WHIMWREN_ADMISSION_APP_*，新名为空时退回旧名', async () => {
  const onlyNew = { GITHUB_REPOSITORY: REPO, WHIMWREN_ADMISSION_APP_ID: String(APP), WHIMWREN_ADMISSION_APP_PRIVATE_KEY: KEY };
  assert.equal((await run(github(), { env: onlyNew })).result, 'merged');
  const newEmpty = { ...ENV, WHIMWREN_ADMISSION_APP_ID: '', WHIMWREN_ADMISSION_APP_PRIVATE_KEY: '' };
  assert.equal((await run(github(), { env: newEmpty })).result, 'merged');
  const gh = github();
  const unconfigured = await run(gh, { env: { GITHUB_REPOSITORY: REPO, WHIMWREN_ADMISSION_APP_ID: String(APP) } });
  assert.equal(unconfigured.result, 'skipped');
  assert.match(unconfigured.reason, /WHIMWREN_ADMISSION_APP_ID/);
  assert.deepEqual(gh.calls, []);
});
