// PR-A (task 51776de0) workflow execution mode: the job token reaches gh, and no ring is dispatched (the request is opened in-process).
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeTime, prepWorld } from '../fleet/test/publish-fixtures.mjs';
import { removeTestDirectory } from '../../../../scripts/ci/test-temp-cleanup.mjs';

test('工作流模式：ghCommand.token 以 GH_TOKEN 交给 gh，其余令牌变量照旧去掉', async t => {
  const w = await prepWorld(t);
  const ghCommand = Object.assign([...w.gh], { retry: w.retry, token: 'ghs_job_token' });
  await w.prep({ ghCommand });
  const calls = await w.calls();
  assert.ok(calls.length > 0);
  for (const call of calls) assert.deepEqual(call.tokenSeen, ['GH_TOKEN'], call.args.join(' '));
});

test('工作流模式：开单走进程内 deps.workflow.open，不派发 workflow run', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  await w.prep();
  w.door.status = 'none';
  const time = fakeTime('2026-11-25T01:00:00Z');
  const opened = [];
  const workflow = { open: async args => { opened.push(args); w.door.status = 'pending'; return {}; } };
  const guard = Object.assign((args, ...rest) => {
    if (args[0] === 'workflow') throw new Error('不得派发：' + args.join(' '));
    return w.gh(args, ...rest);
  }, { retry: w.retry });
  const r = await w.sealDoor({ ghCommand: guard, deps: { ...w.deps, clock: time.clock, sleep: time.sleep, workflow } });
  assert.equal(r.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  assert.equal(opened.length, 1);
  assert.deepEqual(Object.keys(opened[0]).filter(k => ['repository', 'version', 'requestSha256'].includes(k)).sort(), ['repository', 'requestSha256', 'version']);
  assert.deepEqual(await w.opens(), []);
});

// the in-process executor: the same two commands the dispatched workflow ran (input, then delivery), the reply sealed to this process's key
import { deliveryWorkflowPacket } from '../fleet/delivery-workflow.mjs';
import { fleetDatabaseUrl, inProcessWorkflow, workflowDeps } from '../fleet/publish.mjs';

const candidate = { repository: 'tdoljyj/cross-memory-system', version: 'g000030', requestSha256: 'a'.repeat(64), commit: 'c'.repeat(40) };
const noFetch = async () => ({ status: 0, stderr: '' });
const jobEnv = { GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: 'W', GITHUB_TOKEN: 'ghs_x', WHIMWREN_MIGRATION_DATABASE_URL: 'postgres://u:p@h:5432/d?sslmode=no-verify&uselibpqcompat=true' };

test('进程内各环：先 input 再 delivery，密文回包按本进程的钥匙开，数据库地址只给 delivery', async () => {
  const calls = [];
  const run = async ({ args, env, input }) => {
    calls.push({ command: args[1], env, input });
    if (args[1] === 'input') return { status: 0, stdout: JSON.stringify({ delivery: { operation: env.FLEET_OPERATION } }) + '\n', stderr: '' };
    const packet = deliveryWorkflowPacket({ operation: env.FLEET_OPERATION, candidate, result: { status: 'sealed', n: 1 } }, env.FLEET_DELIVERY_KEY, candidate.requestSha256);
    return { status: 0, stdout: packet + '\n', stderr: '' };
  };
  const { fleetWorkflow } = inProcessWorkflow({ env: jobEnv, fetchTag: noFetch, run });
  assert.deepEqual(await fleetWorkflow('confirm', candidate, { acceptanceSha256: 'b'.repeat(64) }), { status: 'sealed', n: 1 });
  assert.deepEqual(calls.map(c => c.command), ['input', 'delivery']);
  assert.equal(calls[0].env.FLEET_OPERATION, 'confirm');
  assert.equal(calls[0].env.FLEET_ACCEPTANCE_SHA256, 'b'.repeat(64));
  assert.equal(calls[0].env.WHIMWREN_MIGRATION_DATABASE_URL, undefined);
  assert.equal(calls[0].env.WHIMWREN_FLEET_DATABASE_URL, undefined);
  assert.equal(calls[0].env.WHIMWREN_FLEET_DATABASE_URL, undefined);
  assert.equal(calls[1].env.WHIMWREN_FLEET_DATABASE_URL, 'postgres://u:p@h:5432/d?sslmode=require');
  // Whimwren 改名 B4: the delivery address under both names.
  assert.equal(calls[1].env.WHIMWREN_FLEET_DATABASE_URL, 'postgres://u:p@h:5432/d?sslmode=require');
  assert.equal(calls[1].env.WHIMWREN_MIGRATION_DATABASE_URL, undefined);
  assert.equal(calls[1].input, JSON.stringify({ delivery: { operation: 'confirm' } }) + '\n');
  // Whimwren rename: the old WHIMWREN_MIGRATION_DATABASE_URL still reaches delivery until the delete-old-names change, and is never passed on.
  calls.length = 0;
  const { WHIMWREN_MIGRATION_DATABASE_URL: url, ...rest } = jobEnv;
  await inProcessWorkflow({ env: { ...rest, WHIMWREN_MIGRATION_DATABASE_URL: url }, fetchTag: noFetch, run }).fleetWorkflow('confirm', candidate, { acceptanceSha256: 'b'.repeat(64) });
  assert.equal(calls[1].env.WHIMWREN_FLEET_DATABASE_URL, 'postgres://u:p@h:5432/d?sslmode=require');
  assert.equal(calls[1].env.WHIMWREN_MIGRATION_DATABASE_URL, undefined);
});

test('进程内各环：失败带上注解、不泄漏数据库地址；没有 delivery 输入的版本拒；回包对不上候选拒', async () => {
  const failing = inProcessWorkflow({ env: jobEnv, fetchTag: noFetch, run: async ({ args }) => args[1] === 'input'
    ? { status: 0, stdout: '{"delivery":{}}\n', stderr: '' }
    : { status: 1, stdout: '', stderr: '::error title=节点交付预检::FLEET_DELIVERY_PREFLIGHT_REFUSED\nsecret postgres://u:p@h/d\n' } });
  await assert.rejects(failing.fleetWorkflow('project', candidate, {}), e => {
    assert.equal(e.message, 'FLEET_DELIVERY_WORKFLOW_REFUSED');
    assert.equal(e.workflowCompleted, true);
    assert.equal(e.annotation, 'FLEET_DELIVERY_PREFLIGHT_REFUSED');
    assert.ok(!JSON.stringify(e).includes('postgres://'));
    return true;
  });
  const legacy = inProcessWorkflow({ env: jobEnv, fetchTag: noFetch, run: async () => ({ status: 0, stdout: '{}\n', stderr: '' }) });
  await assert.rejects(legacy.open({ version: 'g000030', requestSha256: candidate.requestSha256 }), { code: 'FLEET_WORKFLOW_MODE_REFUSED' });
  const other = inProcessWorkflow({ env: jobEnv, fetchTag: noFetch, run: async ({ args, env }) => args[1] === 'input'
    ? { status: 0, stdout: '{"delivery":{}}\n', stderr: '' }
    : { status: 0, stdout: deliveryWorkflowPacket({ operation: 'project', candidate: { ...candidate, commit: 'd'.repeat(40) }, result: {} }, env.FLEET_DELIVERY_KEY, candidate.requestSha256) + '\n', stderr: '' } });
  await assert.rejects(other.fleetWorkflow('project', candidate, {}), { message: 'FLEET_DELIVERY_SUBJECT_CHANGED' });
});

test('--workflow 只在作业里、有令牌时成立；令牌给 gh、各环进程内、不再派发', () => {
  assert.throws(() => workflowDeps({}, { GITHUB_TOKEN: 'x' }), { code: 'FLEET_WORKFLOW_MODE_REFUSED' });
  assert.throws(() => workflowDeps({}, { GITHUB_ACTIONS: 'true' }), { code: 'FLEET_WORKFLOW_MODE_REFUSED' });
  const deps = workflowDeps({}, jobEnv);
  assert.equal(deps.ghCommand.token, 'ghs_x');
  assert.equal(typeof deps.workflow.open, 'function');
  assert.equal(typeof deps.fleetWorkflow, 'function');
  assert.equal(typeof deps.admitRelease, 'function');
  assert.equal(fleetDatabaseUrl('postgres://u:p@h/d?uselibpqcompat=true'), 'postgres://u:p@h/d');
});

// ---- 任务 51776de0 PR-B：工作流模式下 prepare 让路、不等 Owner、退出码只认 SEALED 与 SUPERSEDED ----
import { prepareCommit, publishCommit } from '../fleet/publish.mjs';
import * as publishModule from '../fleet/publish.mjs';

const COMMIT_B = 'c'.repeat(40);
// a gh that answers only the compare of main...commit and refuses everything else (a tag, a Release, a read of the Release all fail loudly)
const compareOnly = status => { const calls = []; const gh = args => {
  calls.push(args.join(' '));
  if (args[0] === 'api' && /\/compare\/main\.\.\./.test(args[1] ?? '')) return { status: 0, stdout: JSON.stringify({ status }), stderr: '' };
  throw new Error('不得有别的 gh 调用：' + args.join(' '));
}; return Object.assign(gh, { calls }); };

test('工作流模式：main 已前进（compare=behind）——prepare 让给后一次 push，返回 FLEET_RELEASE_SUPERSEDED，不建 tag 不开单；ahead、diverged 仍拒；本机模式 behind 仍拒', async () => {
  const gh = compareOnly('behind');
  const r = await prepareCommit({ commit: COMMIT_B, dir: 'unused', out: 'unused', ghCommand: gh, deps: { workflowMode: true } });
  assert.equal(r.status, 'FLEET_RELEASE_SUPERSEDED');
  assert.equal(r.commit, COMMIT_B);
  assert.equal(gh.calls.length, 1, '只问了一次 main，没有别的写');
  for (const status of ['ahead', 'diverged']) {
    await assert.rejects(prepareCommit({ commit: COMMIT_B, dir: 'unused', out: 'unused', ghCommand: compareOnly(status), deps: { workflowMode: true } }),
      { code: 'FLEET_RELEASE_MAIN_CHANGED' }, status);
  }
  await assert.rejects(prepareCommit({ commit: COMMIT_B, dir: 'unused', out: 'unused', ghCommand: compareOnly('behind'), deps: {} }), { code: 'FLEET_RELEASE_MAIN_CHANGED' });
});

test('工作流模式：publish 遇到让路就原样返回，不进接受门；门没有当场批就只读一次（wait=0），本机模式照旧等', async () => {
  const sealed = [];
  const seal = async options => { sealed.push(options.wait); return { status: 'FLEET_ACCEPTANCE_WAITING_OWNER', confirmUrl: 'https://whimwren.com/confirm/x' }; };
  const prepared = { request: 'r.json', requestSha256: 'a'.repeat(64) };
  const base = { commit: COMMIT_B, dir: 'D:/agent-temp/51776de0/no-such-build', out: 'out' };
  const superseded = await publishCommit({ ...base, deps: { workflowMode: true, prepareCommit: async () => ({ status: 'FLEET_RELEASE_SUPERSEDED', commit: COMMIT_B }),
    seal: async () => assert.fail('让路后不得进接受门') } });
  assert.equal(superseded.status, 'FLEET_RELEASE_SUPERSEDED');
  const waiting = await publishCommit({ ...base, deps: { workflowMode: true, prepareCommit: async () => prepared, seal } });
  assert.equal(waiting.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  await publishCommit({ ...base, deps: { prepareCommit: async () => prepared, seal } });
  assert.deepEqual(sealed, [0, 1440]);
});

test('工作流模式：终态只有 SEALED 和 SUPERSEDED 退出码为 0，其余（含 ATTACHED、WAITING_OWNER、空）一律为 1；本机模式的规则不变', () => {
  const { workflowExitCodeOf, exitCodeOf } = publishModule;
  assert.equal(typeof workflowExitCodeOf, 'function');
  for (const status of ['FLEET_ACCEPTANCE_SEALED', 'FLEET_RELEASE_SUPERSEDED']) assert.equal(workflowExitCodeOf({ status }), 0, status);
  for (const status of ['FLEET_ACCEPTANCE_WAITING_OWNER', 'FLEET_ACCEPTANCE_ATTACHED', 'FLEET_ACCEPTANCE_REQUEST_WRITTEN', 'FLEET_ACCEPTANCE_REJECTED', 'FLEET_ACCEPTANCE_NOT_OPENED', undefined]) {
    assert.equal(workflowExitCodeOf({ status }), 1, String(status));
  }
  assert.equal(workflowExitCodeOf(null), 1);
  assert.equal(exitCodeOf({ status: 'FLEET_ACCEPTANCE_WAITING_OWNER' }), 0, '本机模式：等 Owner 不是失败');
  assert.equal(exitCodeOf({ status: 'FLEET_ACCEPTANCE_ATTACHED' }), 0);
});

test('workflowDeps 标出工作流模式', () => {
  assert.equal(workflowDeps({}, jobEnv).workflowMode, true);
});

// ---- 任务 51776de0：准入读 GitHub 与手工发布同一份 gh() 执行器（重试、30 秒），不再走进程内 fetch 的 15 秒一次 ----
const ADMIT_COMMIT = 'd'.repeat(40);
const ADMIT_REPO = 'tdoljyj/cross-memory-system';
const pushEnv = { ...jobEnv, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ATTEMPT: '1', GITHUB_REPOSITORY: ADMIT_REPO,
  GITHUB_SHA: ADMIT_COMMIT, GITHUB_WORKFLOW_REF: `${ADMIT_REPO}/.github/workflows/whimwren-migrate-on-main.yml@refs/heads/main` };
// a gh that says "main is this commit, one required check, all green"; `rulesFail(n)` fails the n-th read of the ruleset
const admissionGh = rulesFail => { const calls = []; let rules = 0; const ok = body => ({ status: 0, stdout: JSON.stringify(body), stderr: '' });
  const gh = args => {
    const endpoint = args[1]; calls.push(endpoint);
    if (/\/rules\/branches\/main/.test(endpoint)) { rules++; const f = rulesFail(rules); if (f) return f;
      return ok([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'verify', integration_id: 15368 }] } }]); }
    if (/\/git\/ref\/heads\/main/.test(endpoint)) return ok({ ref: 'refs/heads/main', object: { type: 'commit', sha: ADMIT_COMMIT } });
    if (/\/commits\/[0-9a-f]{40}$/.test(endpoint)) return ok({ sha: ADMIT_COMMIT, commit: { tree: { sha: 'e'.repeat(40) }, committer: { date: '2026-12-14T00:00:00Z' } }, parents: [] });
    if (/\/check-runs\?/.test(endpoint)) return ok({ total_count: 1, check_runs: [{ id: 1, name: 'verify', head_sha: ADMIT_COMMIT, app: { id: 15368 }, status: 'completed', conclusion: 'success' }] });
    return { status: 1, stdout: '', stderr: 'unexpected ' + endpoint };
  };
  return Object.assign(gh, { retry: { sleep: async () => {}, random: () => 0 }, calls }); };

test('工作流模式准入：读 GitHub 走 gh 执行器，瞬时失败重试后 PASS，进程内 fetch 一次不调', async t => {
  const realFetch = globalThis.fetch; let fetched = 0;
  globalThis.fetch = () => { fetched++; throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
  t.after(() => { globalThis.fetch = realFetch; });
  const ghCommand = admissionGh(n => n === 1 ? { status: 1, stdout: '', stderr: 'error connecting to api.github.com: timed out' } : null);
  const out = await workflowDeps({ ghCommand }, pushEnv).admitRelease({ repository: ADMIT_REPO, commit: ADMIT_COMMIT });
  assert.equal(out.status, 'PASS');
  assert.equal(fetched, 0);
  assert.equal(ghCommand.calls.filter(e => /rules\/branches\/main/.test(e)).length, 2);
});

test('工作流模式准入：读持续失败，拒绝 detail 带 command、exit、attempts', async t => {
  const realFetch = globalThis.fetch; let fetched = 0;
  globalThis.fetch = () => { fetched++; throw new Error('fetch must not be used'); };
  t.after(() => { globalThis.fetch = realFetch; });
  const ghCommand = admissionGh(() => ({ status: 1, stdout: '', stderr: 'HTTP 502 Bad Gateway' }));
  let left = 3;
  ghCommand.releaseLimits = { remaining: () => (left-- > 0 ? 600_000 : 0), sleep: async () => {} };
  await assert.rejects(workflowDeps({ ghCommand }, pushEnv).admitRelease({ repository: ADMIT_REPO, commit: ADMIT_COMMIT }), e => {
    assert.equal(e.code, 'FLEET_RELEASE_CHECKS_UNREADABLE');
    assert.match(e.detail.command, /^api repos\/.*rules\/branches\/main/);
    assert.equal(e.detail.exit, 1);
    assert.ok(e.detail.attempts >= 1);
    return true;
  });
  assert.equal(fetched, 0);
});

// ---- 任务 51776de0：进程内交付环先 fetch 刚建的 tag（作业 checkout 早于 tag 创建）----
import { execFileSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { releaseAssets } from '../fleet/test/delivery-release-fixture.mjs';
import { tempDir } from '../fleet/test/fleet-fixtures.mjs';

const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const REAL_ACCEPT = pathToFileURL(nodePath.resolve(import.meta.dirname, '../../../../scripts/ci/whimwren-fleet-accept.mjs')).href;
// 真子进程跑真 whimwren-fleet-accept.mjs：只把 Release 资产的网络读取换成本地字节，其余（git cat-file 读 tag、祖先检查）全是真的；
// input 之外的命令（delivery）在这里直接停下，不连数据库。
const WRAPPER = `import fs from 'node:fs';
const { main } = await import(${JSON.stringify(REAL_ACCEPT)});
const assets = JSON.parse(fs.readFileSync(process.env.TEST_ASSETS_JSON, 'utf8'));
const fetchImpl = async url => {
  const name = decodeURIComponent(new URL(url).pathname.split('/').at(-1));
  return assets[name] ? new Response(Buffer.from(assets[name], 'base64')) : new Response('', { status: 404 });
};
const [command] = process.argv.slice(2);
if (command !== 'input') { console.error('::error title=测试::DELIVERY_STOPPED_IN_TEST'); process.exit(1); }
process.exit(await main(['input'], process.env, undefined, { fetchImpl }));
`;

test('进程内交付环：tag 只在远端、本地 checkout 没有时，input 前先 fetch 该 tag（真子进程）', async t => {
  const w = await releaseAssets(t, Date.parse('2026-11-01T00:00:00Z'), 'g000025');
  const { repo: source } = w.sourceRepo;
  assert.ok(gitIn(source, 'tag', '--list', w.tag).trim(), 'fixture：源仓库有 tag');
  const d = await tempDir(t, 'inproc-tag-');
  const origin = nodePath.join(d, 'origin.git'), root = nodePath.join(d, 'checkout');
  gitIn(d, 'clone', '--bare', '-q', source, origin);
  gitIn(d, 'clone', '--no-tags', '-q', origin, root);
  assert.equal(gitIn(root, 'tag', '--list', w.tag).trim(), '', '本地 checkout 没有该 tag');
  assert.ok(gitIn(origin, 'tag', '--list', w.tag).trim(), '远端有该 tag');
  await fsp.mkdir(nodePath.join(root, 'scripts', 'ci'), { recursive: true });
  await fsp.writeFile(nodePath.join(root, 'scripts', 'ci', 'whimwren-fleet-accept.mjs'), WRAPPER);
  const assetsJson = nodePath.join(d, 'assets.json');
  await fsp.writeFile(assetsJson, JSON.stringify(Object.fromEntries([`${w.tag}.acceptance-request.json`, 'SHA256SUMS'].map(n => [n, w.asset(n).toString('base64')]))));
  const env = { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: root, GITHUB_REPOSITORY: 'tdoljyj/cross-memory-system', GITHUB_TOKEN: 'ghs_x',
    WHIMWREN_MIGRATION_DATABASE_URL: 'postgres://u:p@h:5432/d', TEST_ASSETS_JSON: assetsJson };
  const { fleetWorkflow } = inProcessWorkflow({ env });
  const e = await fleetWorkflow('project', { version: w.version, requestSha256: w.prepared.requestSha256 }, {}).then(() => null, err => err);
  assert.ok(e, '测试里的 delivery 步会停下，必有拒绝');
  assert.equal(e.step, 'delivery', `input 步被拒：${e.annotation}`);
  assert.equal(gitIn(root, 'tag', '--list', w.tag).trim(), w.tag, 'input 前已把 tag 取到本地');
});

test('入口 catch 的输出带 step 与 annotation（有才带）', () => {
  const refused = Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_REFUSED'), { workflowCompleted: true, step: 'input', annotation: 'FLEET_DELIVERY_VERSION_NOT_PINNED' });
  assert.equal(typeof publishModule.entryRefusalOf, 'function', 'publish.mjs 导出 entryRefusalOf');
  const out = publishModule.entryRefusalOf(refused);
  assert.deepEqual({ status: out.status, code: out.code, detail: out.detail, step: out.step, annotation: out.annotation },
    { status: 'FLEET_RELEASE_REFUSED', code: 'FLEET_RELEASE_FAILED', detail: 'FLEET_DELIVERY_WORKFLOW_REFUSED', step: 'input', annotation: 'FLEET_DELIVERY_VERSION_NOT_PINNED' });
  const plain = publishModule.entryRefusalOf(new Error('x'));
  assert.ok(!('step' in plain) && !('annotation' in plain));
});

// 51776de0: the staged preflight runs before the version tag exists; the real fetch must not be attempted there (open and confirm still need the tag)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const tagWorld = (t, { tagged }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-tag-'));
  t.after(() => removeTestDirectory(dir));
  const origin = path.join(dir, 'origin.git'), work = path.join(dir, 'work');
  git(dir, 'init', '--bare', origin);
  git(dir, 'clone', origin, work);
  git(work, 'commit', '--allow-empty', '-m', 'c');
  git(work, 'push', 'origin', 'HEAD');
  const tag = `fleet-node-${candidate.version}`;
  if (tagged) { git(work, 'tag', '-a', tag, '-m', 'x'); git(work, 'push', 'origin', tag); git(work, 'tag', '-d', tag); }
  return { work, tag, env: { ...jobEnv, GITHUB_WORKSPACE: work } };
};
const tagRun = seen => async ({ args, cwd, env }) => {
  if (args[1] === 'input') {
    let readable = false;
    try { git(cwd, 'cat-file', 'tag', `refs/tags/fleet-node-${candidate.version}`); readable = true; } catch { /* absent */ }
    seen.push({ operation: env.FLEET_OPERATION, readable });
    return { status: 0, stdout: '{"delivery":{}}\n', stderr: '' };
  }
  return { status: 0, stdout: deliveryWorkflowPacket({ operation: env.FLEET_OPERATION === 'project' && env.FLEET_DELIVERY_KEY.includes('.') ? 'preflight' : env.FLEET_OPERATION,
    candidate, result: { ok: 1 } }, env.FLEET_DELIVERY_KEY.split('.')[0], candidate.requestSha256) + '\n', stderr: '' };
};

test('暂存预检：tag 尚未建立时不 fetch，input 步照常执行', async t => {
  const w = tagWorld(t, { tagged: false });
  const seen = [];
  const { fleetWorkflow } = inProcessWorkflow({ env: w.env, run: tagRun(seen) });
  assert.deepEqual(await fleetWorkflow('preflight', candidate, { requestBytes: Buffer.from('{}') }), { ok: 1 });
  assert.deepEqual(seen.map(s => s.operation), ['project']);
});

test('open 与 confirm：input 步前 tag 已 fetch 到本地；origin 上没有 tag 仍拒', async t => {
  const w = tagWorld(t, { tagged: true });
  const seen = [];
  const { fleetWorkflow } = inProcessWorkflow({ env: w.env, run: tagRun(seen) });
  await fleetWorkflow('confirm', candidate, { acceptanceSha256: 'b'.repeat(64) });
  assert.deepEqual(seen, [{ operation: 'confirm', readable: true }]);
  const bare = tagWorld(t, { tagged: false });
  const noTag = inProcessWorkflow({ env: bare.env, run: tagRun([]) });
  await assert.rejects(noTag.fleetWorkflow('confirm', candidate, { acceptanceSha256: 'b'.repeat(64) }), { message: 'FLEET_DELIVERY_TAG_FETCH_REFUSED' });
  await assert.rejects(noTag.open({ version: candidate.version, requestSha256: candidate.requestSha256 }), { message: 'FLEET_DELIVERY_TAG_FETCH_REFUSED' });
});
