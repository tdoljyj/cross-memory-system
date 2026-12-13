// PR-A (task 51776de0) workflow execution mode: the job token reaches gh, and no ring is dispatched (the request is opened in-process).
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeTime, prepWorld } from '../fleet/test/publish-fixtures.mjs';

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
const jobEnv = { GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: 'W', GITHUB_TOKEN: 'ghs_x', CLUED_MIGRATION_DATABASE_URL: 'postgres://u:p@h:5432/d?sslmode=no-verify&uselibpqcompat=true' };

test('进程内各环：先 input 再 delivery，密文回包按本进程的钥匙开，数据库地址只给 delivery', async () => {
  const calls = [];
  const run = async ({ args, env, input }) => {
    calls.push({ command: args[1], env, input });
    if (args[1] === 'input') return { status: 0, stdout: JSON.stringify({ delivery: { operation: env.FLEET_OPERATION } }) + '\n', stderr: '' };
    const packet = deliveryWorkflowPacket({ operation: env.FLEET_OPERATION, candidate, result: { status: 'sealed', n: 1 } }, env.FLEET_DELIVERY_KEY, candidate.requestSha256);
    return { status: 0, stdout: packet + '\n', stderr: '' };
  };
  const { fleetWorkflow } = inProcessWorkflow({ env: jobEnv, run });
  assert.deepEqual(await fleetWorkflow('confirm', candidate, { acceptanceSha256: 'b'.repeat(64) }), { status: 'sealed', n: 1 });
  assert.deepEqual(calls.map(c => c.command), ['input', 'delivery']);
  assert.equal(calls[0].env.FLEET_OPERATION, 'confirm');
  assert.equal(calls[0].env.FLEET_ACCEPTANCE_SHA256, 'b'.repeat(64));
  assert.equal(calls[0].env.CLUED_MIGRATION_DATABASE_URL, undefined);
  assert.equal(calls[0].env.CLUED_FLEET_DATABASE_URL, undefined);
  assert.equal(calls[1].env.CLUED_FLEET_DATABASE_URL, 'postgres://u:p@h:5432/d?sslmode=require');
  assert.equal(calls[1].env.CLUED_MIGRATION_DATABASE_URL, undefined);
  assert.equal(calls[1].input, JSON.stringify({ delivery: { operation: 'confirm' } }) + '\n');
});

test('进程内各环：失败带上注解、不泄漏数据库地址；没有 delivery 输入的版本拒；回包对不上候选拒', async () => {
  const failing = inProcessWorkflow({ env: jobEnv, run: async ({ args }) => args[1] === 'input'
    ? { status: 0, stdout: '{"delivery":{}}\n', stderr: '' }
    : { status: 1, stdout: '', stderr: '::error title=节点交付预检::FLEET_DELIVERY_PREFLIGHT_REFUSED\nsecret postgres://u:p@h/d\n' } });
  await assert.rejects(failing.fleetWorkflow('project', candidate, {}), e => {
    assert.equal(e.message, 'FLEET_DELIVERY_WORKFLOW_REFUSED');
    assert.equal(e.workflowCompleted, true);
    assert.equal(e.annotation, 'FLEET_DELIVERY_PREFLIGHT_REFUSED');
    assert.ok(!JSON.stringify(e).includes('postgres://'));
    return true;
  });
  const legacy = inProcessWorkflow({ env: jobEnv, run: async () => ({ status: 0, stdout: '{}\n', stderr: '' }) });
  await assert.rejects(legacy.open({ version: 'g000030', requestSha256: candidate.requestSha256 }), { code: 'FLEET_WORKFLOW_MODE_REFUSED' });
  const other = inProcessWorkflow({ env: jobEnv, run: async ({ args, env }) => args[1] === 'input'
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
  const seal = async options => { sealed.push(options.wait); return { status: 'FLEET_ACCEPTANCE_WAITING_OWNER', confirmUrl: 'https://kooyumi.pixelgrav.com/confirm/x' }; };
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
