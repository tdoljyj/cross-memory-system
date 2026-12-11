// 甲′ 服务端执行者入口与丙′ 批上限自适应的服务端事实（规划 PLAN-cicd-endstate-v3-20261130 第 2.2 节）。
// 全部走真实签名网关与真实托管入口（clued_work_verify_v1 的 hosted_train_command），库为隔离库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { drill, probe, landReadyBatch, batchOf } from './merge-train-rollout-db.test.mjs';
import { limits } from './ci-scheduling-stage1-fixture.mjs';
import { workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';
import { readFile } from 'node:fs/promises';

const leaseOf = ({ work_key, generation, lease_version }) => ({ work_key, generation, lease_version });
const membersOf = (...items) => items.map(item => ({ pr: item.pr, headSha: item.head_sha, claimId: item.claim_id,
  fence: item.claim_fence, epoch: item.execution_epoch }));

// 托管准入的服务端判定，照托管门的真实次序：先把 PR 认到任务上，再问“这个提交能不能进 main”。
async function hostedVerify(d, item) {
  const hosted = { tokenHash: d.db.token };
  const pr = { pr_ref: `${d.repository}#${item.pr}`, head_sha: item.head_sha, base_sha: d.sha('base'), target_branch: 'main' };
  await d.legacy(hosted, { action: 'resolve_pr_claim', ...pr, read_only: false });
  return d.legacy(hosted, { claim_id: item.claim_id, ...pr });
}

// 夹具主认领上授权一个 PR 头（只组批不落地时够用：落地会把认领结清）。
async function subject(d, pr) {
  const value = d.head(pr);
  await d.authorize(value);
  return value;
}

// 要落地的成员各用自己的任务与认领：落地后 claim_adopt 结清的是该成员自己的认领。
// 一个没有 PR 绑定、没有头授权/准入行的认领：给激活用例自建“老认领”形状用。
async function claimUnbound(d, pr) {
  const { gateway, token, committed } = d.db;
  const task = committed(await workerGatewayRpc(gateway, 'clued_record_mutate', token, { operation: 'create', record_type: 'task',
    record_schema_version: 1, lifecycle_status: 'active', scope: d.scope, idempotency_key: d.uuid(), authority: 'observed',
    confidence_reason: 'synthetic train executor activation fixture', source_refs: [], source_unavailable_reason: 'fixture',
    mutation: { title: `Train executor activation fixture ${pr}`, content: 'Synthetic database fixture only.',
      type_fields: { execution_bucket: 'next' }, relations: {} } })).target_refs[0].id;
  const result = committed(await workerGatewayRpc(gateway, 'clued_work_claim_v1', token, { scope: d.scope, idempotency_key: d.uuid(),
    task_id: task, write_set: [`work/train-executor-activation/${pr}/**`], holder_session_ref: `train-executor-activation-${pr}` }));
  const { execution_epoch: epoch } = await d.one(d.admin, 'select execution_epoch from clued_private.work_claims_v1 where claim_id=$1',
    [result.claim.claim_id]);
  return { task, result, claim_id: result.claim.claim_id, fence: Number(result.claim.fence),
    lease_version: Number(result.claim.lease_version), lease_key: result.lease_key, receipt_id: result.receipt_id,
    execution_epoch: Number(epoch) };
}

// claimed() 认领时拿到的 lease_key（不放进 item，item 会被原样展开进托管命令）。
const leaseKeys = new Map();

async function claimed(d, pr) {
  const { gateway, token, committed } = d.db;
  const task = committed(await workerGatewayRpc(gateway, 'clued_record_mutate', token, { operation: 'create', record_type: 'task',
    record_schema_version: 1, lifecycle_status: 'active', scope: d.scope, idempotency_key: d.uuid(), authority: 'observed',
    confidence_reason: 'synthetic train executor fixture', source_refs: [], source_unavailable_reason: 'fixture',
    mutation: { title: `Train executor fixture ${pr}`, content: 'Synthetic database fixture only.',
      type_fields: { execution_bucket: 'next' }, relations: {} } })).target_refs[0].id;
  const result = committed(await workerGatewayRpc(gateway, 'clued_work_claim_v1', token, { scope: d.scope, idempotency_key: d.uuid(),
    task_id: task, write_set: [`work/train-executor-fixture/${pr}/**`], holder_session_ref: `train-executor-fixture-${pr}` }));
  const { execution_epoch: epoch } = await d.one(d.admin, 'select execution_epoch from clued_private.work_claims_v1 where claim_id=$1',
    [result.claim.claim_id]);
  const item = { pr, head_sha: d.sha(`s7-head-${pr}`), claim_id: result.claim.claim_id, claim_fence: Number(result.claim.fence),
    execution_epoch: Number(epoch) };
  leaseKeys.set(item.claim_id, result.lease_key);
  committed(await workerGatewayRpc(gateway, 'clued_work_renew_v1', token, { scope: d.scope, action: 'authorize_head',
    claim_id: item.claim_id, fence: item.claim_fence, lease_version: result.claim.lease_version,
    ...(result.lease_key ? { lease_key: result.lease_key } : {}), repository: d.repository, head_sha: item.head_sha,
    target_branch: 'main', pr_number: pr, idempotency_key: d.uuid() }));
  const admitted = await hostedVerify(d, item);
  assert.deepEqual([admitted.verdict, admitted.train_queue], ['ADMITTED', 'queued'], JSON.stringify(admitted));
  return item;
}

async function setup(t, { nodes = 1, landingRef = true, activateExecution = true } = {}) {
  const d = await drill(t, { activateExecution });
  const fleet = [];
  for (let i = 0; i < nodes; i++) fleet.push(await d.addNode(`executor-node-${i}`));
  await d.enableV2({ landingRef });
  await d.hostedConnection();
  const joins = async () => (await d.admin.query(`select pr::int,head_sha,state from clued_private.ci_train_work_v2
    where project_id=$1 and action='merge_queue_join' order by pr`, [d.project])).rows;
  // 节点准入领了没发成：判定已出，租约到期，没有结清的检查。
  async function abandon(node, item) {
    const acquired = await d.command(node, 'head_acquire', item);
    assert.equal(acquired.status, 'leased', JSON.stringify(acquired));
    const admitted = await d.command(node, 'verify_head', { ...leaseOf(acquired), base_sha: d.sha('base'), changed_paths: d.paths });
    assert.equal(admitted.verdict, 'ADMITTED', JSON.stringify(admitted));
    await d.admin.query(`update clued_private.ci_train_work_v2 set expires_at=clock_timestamp()-interval '1 millisecond'
      where work_key=$1`, [acquired.work_key]);
  }
  return { d, nodes: fleet, joins, abandon };
}

// ①
test('甲′ ①：托管执行者入口只收用途为“其他”的 ci-admission 托管连接，别的连接拒且换不走托管行', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  assert.equal(hx.probe.status, 'ok', JSON.stringify(hx.probe));
  const bound = () => d.one(d.admin, 'select binding_id,binding_generation::int from clued_private.ci_nodes_v1 where node_id=$1', [hx.id]);
  const before = await bound();
  assert.equal(before.binding_id, d.db.binding);
  // 另一条 ci-admission 在效的连接，用途不是“其他”（节点的连接就是这样）。
  const tokenHash = d.digest('resident-node purpose connection');
  // raw-binding-grants: drill (merge-train-rollout-db) builds on schedulingFixture, which calls allowRawTestBindings(admin) after applying the migrations.
  const { id: binding } = await d.one(d.admin, `insert into public.clued_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','resident purpose connection',$2,array['context:read'],array['*']) returning id`, [d.user, tokenHash]);
  await d.admin.query(`insert into clued_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
    select user_id,$2,role,clock_timestamp(),granted_receipt_id,clock_timestamp(),'resident-node'
    from clued_private.binding_roles_v1 where binding_id=$1 and role='ci-admission' and revoked_at is null`, [d.db.binding, binding]);
  const resident = { hosted: true, tokenHash, source: hx.source };
  const failures = [];
  for (const purpose of ['resident-node', 'unspecified']) {
    await d.admin.query(`update clued_private.binding_roles_v1 set purpose=$2 where binding_id=$1 and role='ci-admission'`, [binding, purpose]);
    for (const action of ['role_probe', 'work_pending']) {
      const reply = await d.command(resident, action);
      if (reply.status !== 'rejected' || reply.error_code !== 'admission_binding_required')
        failures.push(`${purpose} ${action} ${JSON.stringify(reply)}`);
    }
    const after = await bound();
    if (after.binding_id !== before.binding_id || after.binding_generation !== before.binding_generation)
      failures.push(`${purpose} 用途的连接把托管行换绑到了自己名下 ${JSON.stringify(after)}`);
    await d.admin.query('update clued_private.ci_nodes_v1 set binding_id=$2,binding_generation=$3 where node_id=$1',
      [hx.id, before.binding_id, before.binding_generation]);
  }
  assert.deepEqual(failures, []);
  // 用途为“其他”的托管连接照收。
  assert.equal((await d.command(hx, 'role_probe')).status, 'ok');
});

// ②
test('甲′ ②：托管执行者能把队首成员退回（queue_action_acquire、merge_slot_return、work_release），后一个成员照常组批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const first = await subject(d, 1787), second = await subject(d, 1788);
  for (const item of [first, second]) assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const queued = async () => (await d.command(hx, 'work_pending')).queue.map(item => item.pr);
  assert.deepEqual(await queued(), [1787, 1788]);
  // 队首 PR 不可合：列车运行时的 returnMember 依次发这三条。
  const grant = await d.command(hx, 'queue_action_acquire', { ...first, purpose: 'merge_slot_return' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const returned = await d.command(hx, 'merge_slot_return', { ...leaseOf(grant), evidence_digest: d.digest('PR_NOT_MERGEABLE') });
  assert.notEqual(returned.status, 'rejected', JSON.stringify(returned));
  const released = await d.command(hx, 'work_release', leaseOf(grant));
  assert.ok(released.status !== 'rejected' || released.error_code === 'ci_work_lease_stale', JSON.stringify(released));
  assert.deepEqual(await queued(), [1788], '队首没退出去，托管列车卡在它身上');
  assert.deepEqual((await s.joins()).map(item => [item.pr, item.state]), [[1787, 'released'], [1788, 'completed']]);
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second) });
  assert.deepEqual([batch.state, batch.members?.map(item => item.pr)], ['forming', [1788]], JSON.stringify(batch));
});

// ④
test('甲′ ④：模式单值、翻转、停靠计数、重判单、影子一致性、节点在班原因表与函数都不存在；执行者表在', async t => {
  const d = await drill(t);
  const { rows } = await d.admin.query(`
    select 'table '||c.relname found from pg_class c join pg_namespace s on s.oid=c.relnamespace
      where s.nspname in ('clued_private','public') and c.relkind in ('r','v','m','p')
        and (c.relname like 'ci_admission_mode%' or c.relname like 'ci_admission_rejudge%' or c.relname like 'ci_admission_node_duty%')
    union all
    select 'function '||p.proname from pg_proc p join pg_namespace s on s.oid=p.pronamespace
      where s.nspname in ('clued_private','public') and (p.proname like 'ci_admission_mode%' or p.proname like '%admission_flip%'
        or p.proname like 'ci_admission_rejudge%' or p.proname like 'ci_admission_agreement%' or p.proname like 'ci_admission_node_duty%'
        or p.proname in ('ci_admission_landed_v1','ci_admission_advance_v1','ci_admission_issued_v1','ci_admission_inquiry_v1',
          'ci_admission_void_batches_v1','ci_admission_is_hosted_v1','ci_admission_cfg_v1'))
    union all
    select 'column '||a.attrelid::regclass||'.'||a.attname from pg_attribute a
      where a.attname in ('parked_streak','agreement_reported_at','agree_heads','unclaimed','unissued_heads') and not a.attisdropped
        and a.attrelid in (select c.oid from pg_class c join pg_namespace s on s.oid=c.relnamespace where s.nspname='clued_private')
    order by 1`);
  assert.deepEqual(rows.map(row => row.found), [], '模式、翻转、计数类的表、函数或列仍在');
  const present = await d.one(d.admin, `select to_regclass('clued_private.ci_train_executor_v1') is not null executor`);
  assert.deepEqual(present, { executor: true });
});

// ⑤
test('甲′ ⑤：批上限固定 5，一个批登记 5 个成员成功，6 个被拒', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const items = [];
  for (const pr of [1783, 1784, 1785, 1786, 1787, 1788]) {
    const item = await subject(d, pr);
    assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
    items.push(item);
  }
  assert.equal((await d.command(hx, 'work_pending')).batch_max, 5);
  const five = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(...items.slice(0, 5)) });
  assert.deepEqual([five.state, five.members?.length], ['forming', 5], JSON.stringify(five));
  assert.equal((await d.command(hx, 'batch_cleanup', batchOf(five))).state, 'invalidated');
  const six = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(...items) })
    .catch(error => ({ thrown: error.message }));
  assert.notEqual(six.state, 'forming', JSON.stringify(six));
  assert.match(JSON.stringify(six), /CI_COMMAND_INVALID|ci_command_invalid|22023/i, JSON.stringify(six));
  assert.equal((await d.one(d.admin, `select count(*)::int n from clued_private.ci_train_batches_v2
    where project_id=$1 and jsonb_array_length(members)>5`, [d.project])).n, 0);
});

// D（PLAN-train-f-leftovers-20261203 D 项）：批上限不再自增减，固定 5。修前：新库无行即 1，单成员批真红后减半，三个函数与表都在。
const redTerminal = run => ({ testSha: run.testSha, checkName: run.checkName, platform: run.platform, policyVersion: run.policyVersion,
  runId: run.runId, attempt: run.attempt, appId: run.appId, checkRunId: run.checkRunId });
// 单成员批真红：必需运行终态失败，按批的证据以 TRAIN_LANDING_CHECK_FAILED 清理（退队）。-> { staged, terminal, cleaned }
async function redSolo(d, hx, item, { baseSha = d.sha('base') } = {}) {
  const staged = await d.stage(hx, item, { baseSha });
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  assert.ok(acquired.requiredRunsSha256, JSON.stringify(acquired));
  const terminal = redTerminal(staged.runs[0]);
  const cleaned = await d.command(hx, 'batch_cleanup', { ...batchOf(acquired), testSha: staged.testSha,
    evidence_digest: d.digest(`red ${staged.testSha}`), requiredRunsSha256: acquired.requiredRunsSha256, terminal,
    reason: 'TRAIN_LANDING_CHECK_FAILED', observedBaseSha: baseSha, hard_cap_minutes: 90 });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  return { staged, terminal, cleaned };
}

test('D：新库无批上限行时 work_pending.batch_max=5，首批能 batch_reserve 5 个成员', async t => {
  const { d } = await setup(t, { nodes: 0 });
  const hx = await d.hostedExecutor();
  assert.equal((await d.command(hx, 'work_pending')).batch_max, 5);
  const items = [];
  for (const pr of [1830, 1831, 1832, 1833, 1834]) {
    const item = await subject(d, pr);
    assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
    items.push(item);
  }
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(...items) });
  assert.deepEqual([batch.state, batch.members?.length], ['forming', 5], JSON.stringify(batch));
});

test('D：单成员批真红（TRAIN_LANDING_CHECK_FAILED）后 batch_max 仍为 5；整批落地后也仍为 5', async t => {
  const { d } = await setup(t, { nodes: 0 });
  const hx = await d.hostedExecutor();
  const limit = async () => (await d.command(hx, 'work_pending')).batch_max;
  const landed = await claimed(d, 1840);
  const staged = await d.stage(hx, landed);
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  await landReadyBatch(d, hx, acquired, staged);
  assert.equal(await limit(), 5, '整批落地后');
  await redSolo(d, hx, await claimed(d, 1841), { baseSha: staged.testSha });
  assert.equal(await limit(), 5, 'TRAIN_LANDING_CHECK_FAILED 后');
  assert.equal((await d.one(d.admin, `select count(*)::int n from public.clued_audit_receipts where operation='ci_train_batch_limit'`)).n, 0);
});

test('D：批上限的表与 limited/step/read 三个函数都不存在', async t => {
  const d = await drill(t);
  const gone = await d.one(d.admin, `select to_regclass('clued_private.ci_train_batch_limit_v1') is null tbl,
    to_regprocedure('clued_private.ci_train_batch_limited_v1(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)') is null limited,
    to_regprocedure('clued_private.ci_train_batch_limit_step_v1(clued_private.ci_train_batches_v2,text)') is null step,
    to_regprocedure('clued_private.ci_train_batch_limit_read_v1(uuid,uuid,bigint,text)') is null read`);
  assert.deepEqual(gone, { tbl: true, limited: true, step: true, read: true });
});

// V2（PLAN-train-verdict-on-pr-20261203 §2.7、§4 V2）：work_pending 对托管执行者带回近 24 小时结清的成员，列车拍末据此补写列车状态检查。
// 修前：没有 settled，release_note 没有批号与失败运行证据。
test('V2：单成员批真红退队后 work_pending.settled 带回该成员（原因、release_note 带批号、S 与失败运行证据、批的精简视图）；超 24 小时不再带', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1850);
  const { staged, terminal } = await redSolo(d, hx, item);
  const pending = await d.command(hx, 'work_pending');
  const settled = (pending.settled ?? []).filter(row => row.pr === item.pr);
  assert.equal(settled.length, 1, JSON.stringify(pending.settled));
  const [row] = settled;
  assert.deepEqual([row.headSha, row.state, row.reason, row.files], [item.head_sha, 'released', 'TRAIN_LANDING_CHECK_FAILED', []],
    JSON.stringify(row));
  assert.deepEqual([row.releaseNote?.batchId, row.releaseNote?.testSha, row.releaseNote?.terminal],
    [staged.batchId, staged.testSha, terminal], JSON.stringify(row.releaseNote));
  assert.deepEqual([row.batch?.batchId, row.batch?.testSha, row.batch?.baseSha, row.batch?.members?.map(m => m.pr)],
    [staged.batchId, staged.testSha, staged.baseSha, [item.pr]], JSON.stringify(row.batch));
  assert.ok(row.batch.requiredRuns.some(run => run.runId === terminal.runId && run.checkName === terminal.checkName),
    JSON.stringify(row.batch.requiredRuns));
  assert.deepEqual(pending.queue.map(entry => entry.pr), [], '退队的成员不在队里');
  await d.admin.query(`update clued_private.ci_train_work_v2
    set release_note=jsonb_set(release_note,'{at}',to_jsonb(clock_timestamp()-interval '25 hours'))
    where pr=$1 and action='merge_queue_join'`, [item.pr]);
  assert.deepEqual(((await d.command(hx, 'work_pending')).settled ?? []).filter(r => r.pr === item.pr), [], '超 24 小时');
});

test('V2：随批落地的成员在 work_pending.settled 里为 landed，mainSha 是该批的 S；节点的 work_pending 不带', async t => {
  const s = await setup(t), { d } = s, [node] = s.nodes;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1860);
  const staged = await d.stage(hx, item);
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  await landReadyBatch(d, hx, acquired, staged);
  const settled = ((await d.command(hx, 'work_pending')).settled ?? []).filter(row => row.pr === item.pr);
  assert.deepEqual(settled.map(row => [row.headSha, row.state, row.mainSha]), [[item.head_sha, 'landed', staged.testSha]],
    JSON.stringify(settled));
  const fromNode = await d.command(node, 'work_pending');
  assert.deepEqual(fromNode.settled ?? [], [], JSON.stringify(fromNode.settled));
});

// V2 返修 R1：settled 只认本代退队写的留痕。修前：真红退队后重新入队、再经 merge_slot_return 退回（不写留痕），
// settled 仍带回旧留痕的 TRAIN_LANDING_CHECK_FAILED，列车会在 PR 上补写错误的“已退队”。
test('V2 R1：真红退队后重新入队、再经 merge_slot_return 退回，settled 不带旧留痕的 TRAIN_LANDING_CHECK_FAILED', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1870);
  await redSolo(d, hx, item);
  // 同一 head 重新入队（ci_train_executor_enqueue_v1 的 on conflict：generation 加一、state 回 completed、不清 release_note）。
  // 修前（R1′）：upsert 改 expires_at=t 而 deadline_at 仍是首次入队时刻，撞 expires_at<=deadline_at，答 not_queued。
  const requeued = await hostedVerify(d, item);
  assert.equal(requeued.train_queue, 'queued', JSON.stringify(requeued));
  assert.deepEqual((await d.command(hx, 'work_pending')).queue.map(entry => entry.pr), [item.pr], '重新入队后在队里');
  assert.deepEqual((await s.joins()).filter(row => row.pr === item.pr).map(row => row.state), ['completed']);
  const grant = await d.command(hx, 'queue_action_acquire', { ...item, purpose: 'merge_slot_return' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const returned = await d.command(hx, 'merge_slot_return', { ...leaseOf(grant), evidence_digest: d.digest('PR_NOT_MERGEABLE') });
  assert.notEqual(returned.status, 'rejected', JSON.stringify(returned));
  assert.deepEqual((await s.joins()).filter(row => row.pr === item.pr).map(row => row.state), ['released']);
  const settled = (await d.command(hx, 'work_pending')).settled ?? [];
  assert.deepEqual(settled.filter(row => row.pr === item.pr && row.reason === 'TRAIN_LANDING_CHECK_FAILED'), [],
    JSON.stringify(settled));
});

// V2 返修 R1b：settled 是辅助对账，出错只能“不做”。修前：ci_train_settled_v1 一抛错整个 work_pending 失败。
test('V2 R1b：ci_train_settled_v1 抛错时 work_pending 仍答 ok，settled 为空数组', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  await d.admin.query(`create or replace function clued_private.ci_train_settled_v1(u uuid,p uuid,repo_id bigint,branch text)
    returns jsonb language plpgsql set search_path='' as $$ begin raise exception 'settled_probe_failure'; end $$`);
  const pending = await d.command(hx, 'work_pending').catch(error => ({ thrown: error.message }));
  assert.deepEqual([pending.status, pending.settled], ['ok', []], JSON.stringify(pending));
});

// F2（PLAN-train-fail-fast-20261203 第 1.2、3、5 节）：暂存批上分片一红，失败组的汇总作业随即出终结红；这时另一个平台的必需名
// 还没建出来（只有分片在跑），登记不上。失败证据（ci_train_failure_evidence_v1）只看已登记运行的摘要相符、没有未结的恢复记录，
// 不再要求两个平台都已登记；落地（landing_prepare）仍要求两个平台。
// 只登记 Linux 一个平台的等检查批：照 merge-train-rollout-db 的 stage 走到 staging_publish，登记时只登记 Linux 那一条运行。
async function stageLinuxOnly(d, hx, items, { baseSha = d.sha('base') } = {}) {
  const testSha = d.sha(`f2 test of ${items.map(item => item.head_sha).join('+')}`);
  const batch = await d.command(hx, 'batch_reserve', { baseSha, members: membersOf(...items) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  const handle = batchOf(batch);
  const steps = [];
  for (const [i, member] of batch.members.entries()) steps.push({ sha: i === batch.members.length - 1 ? testSha : d.sha(`f2 step ${i} of ${testSha}`),
    firstParent: i === 0 ? baseSha : steps[i - 1].sha, secondParent: member.headSha });
  const sealed = await d.command(hx, 'batch_seal', { ...handle, testSha, treeSha: d.sha('tree'), steps, checksPolicyVersion: batch.policyVersion });
  assert.equal(sealed.state, 'sealed', JSON.stringify(sealed));
  const generationRefOid = d.sha(`f2 staged marker ${testSha}`);
  assert.equal((await d.command(hx, 'staging_prepare', { ...handle, generationRefOid })).stagingState, 'reserved');
  assert.equal((await d.command(hx, 'staging_send', handle)).stagingState, 'sent');
  const run = { testSha, platform: 'linux', policyVersion: batch.policyVersion, runId: 7000 + items[0].pr, checkName: 'fixture-linux',
    checkRunId: 17000 + items[0].pr, appId: 15368, actorId: 501, attempt: 1, event: 'push', ref: 'refs/heads/clued-train/staging',
    workflow: '.github/workflows/clued-required-tests.yml' };
  const published = await d.command(hx, 'staging_publish', { ...handle,
    observation: { testSha, generationRefOid, evidence_digest: d.digest(JSON.stringify([run])) } });
  assert.equal(published.state, 'waiting_checks', JSON.stringify(published));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: batch.batchId });
  const registered = await d.command(hx, 'required_run_register', { ...batchOf(acquired), run });
  assert.equal(registered.status, 'committed', JSON.stringify(registered));
  const read = await d.command(hx, 'batch_read', { batchId: batch.batchId });
  assert.deepEqual(read.requiredRuns.map(row => row.platform), ['linux'], JSON.stringify(read.requiredRuns));
  const terminal = { testSha, checkName: run.checkName, platform: run.platform, policyVersion: run.policyVersion,
    runId: run.runId, attempt: run.attempt, appId: run.appId, checkRunId: run.checkRunId };
  return { batchId: batch.batchId, baseSha, testSha, generationRefOid, handle: batchOf(acquired),
    evidence: { ...batchOf(acquired), testSha, evidence_digest: d.digest(`f2 red ${testSha}`),
      requiredRunsSha256: read.requiredRunsSha256, terminal } };
}

test('F2 ①：只登记了一个平台、终结证据齐，TRAIN_LANDING_CHECK_FAILED 被接受；同一批的落地准备仍被拒（要两个平台）', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const staged = await stageLinuxOnly(d, hx, [await claimed(d, 1871)]);
  // 保持绿：落地仍要求两个平台都已登记。
  const landing = await d.command(hx, 'landing_prepare', { ...staged.handle, generationRefOid: staged.generationRefOid,
    successorRefOid: d.sha(`f2 landed ${staged.testSha}`), evidence_digest: d.digest('f2 green evidence'),
    requiredRunsSha256: staged.evidence.requiredRunsSha256 });
  assert.deepEqual([landing.status, landing.error_code], ['rejected', 'ci_effect_unknown'], JSON.stringify(landing));
  // 证据摘要对不上照旧拒：放宽的只是“两个平台”这一条。
  const stale = await d.command(hx, 'batch_cleanup', { ...staged.evidence, requiredRunsSha256: d.digest('another set of runs'),
    reason: 'TRAIN_LANDING_CHECK_FAILED', observedBaseSha: staged.baseSha, hard_cap_minutes: 90 });
  assert.deepEqual([stale.status, stale.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(stale));
  // 修前红：ci_train_run_evidence_v2 要 count(distinct platform)=2，这里答 rejected / ci_work_lease_stale。
  const cleaned = await d.command(hx, 'batch_cleanup', { ...staged.evidence, reason: 'TRAIN_LANDING_CHECK_FAILED',
    observedBaseSha: staged.baseSha, hard_cap_minutes: 90 });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  assert.equal(d.github.totals().mainUpdates, 0, '真红的批没写 main');
});

test('F2 ②：只登记了一个平台、终结证据齐，两成员批的 batch_bisect 被接受并拆出两个子批', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const staged = await stageLinuxOnly(d, hx, [await claimed(d, 1872), await claimed(d, 1873)]);
  // 修前红：ci_train_run_evidence_v2 要 count(distinct platform)=2，这里答 rejected / ci_effect_unknown。
  const split = await d.command(hx, 'batch_bisect', staged.evidence);
  assert.equal(split.state, 'forming', JSON.stringify(split));
  assert.equal(split.sibling?.state, 'forming', JSON.stringify(split));
  const children = (await d.admin.query('select batch_id from clued_private.ci_train_batches_v2 where parent_batch_id=$1', [staged.batchId])).rows;
  assert.equal(children.length, 2, JSON.stringify(children));
});

test('丙′：队里只有 2 个而上限 5，批为 2 个成员，当拍就开、不等人凑批', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const items = [await subject(d, 1790), await subject(d, 1791)];
  for (const item of items) assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual([pending.batch_max, pending.queue.map(item => item.pr)], [5, [1790, 1791]], JSON.stringify(pending));
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(...items) });
  assert.deepEqual([batch.state, batch.members?.length], ['forming', 2], JSON.stringify(batch));
});

test('D：配置里的 batch_max 不决定批上限，写 3 仍答 5', async t => {
  const s = await setup(t), { d } = s, [a] = s.nodes;
  await d.admin.query(`update clued_private.ci_quota_counters_v1 set policy=jsonb_set(policy,'{merge_train_v2,batch_max}','3')
    where project_id=$1 and row_kind='pool_policy'`, [d.project]);
  assert.equal((await d.command(a, 'work_pending')).batch_max, 5);
});

test('H1：一个合格节点都没有、执行开关未启用，托管执行者从入队到批落地全程走通，落地后批上限仍为 5', async t => {
  const { d } = await setup(t, { nodes: 0, activateExecution: false });
  const policy = () => d.one(d.admin, 'select activated_at is not null active from clued_private.work_claim_execution_policy_v1');
  assert.equal((await policy()).active, false);
  assert.equal((await d.one(d.admin, `select count(*)::int n from clued_private.ci_nodes_v1 x where x.project_id=$1
    and clued_private.ci_node_ready_v1(x)`, [d.project])).n, 0, '本例要的是零个合格节点');
  const hx = await d.hostedExecutor();
  assert.deepEqual([hx.probe.status, hx.probe.on_duty, hx.probe.stop_scope, hx.probe.atomic_landing_qualification_ref !== null],
    ['ok', true, 'none', true], JSON.stringify(hx.probe));
  assert.equal((await policy()).active, true, '零节点时执行开关没人启用');
  assert.equal((await d.one(d.admin, 'select node_id from clued_private.ci_train_executor_v1 where project_id=$1', [d.project])).node_id, hx.id);
  assert.equal((await d.one(d.admin, 'select clued_private.ci_node_ready_v1(x) ready from clued_private.ci_nodes_v1 x where node_id=$1',
    [hx.id])).ready, false, '托管执行者占的那一行永远不是合格节点');
  const item = await claimed(d, 1788);
  const staged = await d.stage(hx, item);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  await landReadyBatch(d, hx, acquired, staged);
  assert.equal(d.github.totals().mainUpdates, 1);
  assert.equal((await d.command(hx, 'work_pending')).batch_max, 5);
});

test('H3：托管执行者到岗后，判准入通过的同一次调用恰入一条队；再判不增；不通过不入；到岗前不入', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const direct = await subject(d, 1787);
  const before = await hostedVerify(d, direct);
  assert.deepEqual([before.verdict, before.train_queue], ['ADMITTED', 'not_queued'], '没有执行者时不入队');
  assert.deepEqual(await s.joins(), []);
  await d.hostedExecutor();
  const item = await subject(d, 1788);
  const first = await hostedVerify(d, item);
  assert.deepEqual([first.verdict, first.train_queue], ['ADMITTED', 'queued'], JSON.stringify(first));
  assert.deepEqual(await s.joins(), [{ pr: 1788, head_sha: item.head_sha, state: 'completed' }]);
  const again = await hostedVerify(d, item);
  assert.deepEqual([again.train_queue, again.work_key], ['queued', first.work_key]);
  assert.equal((await s.joins()).length, 1, '同一提交再判多入了一条');
  const stranger = d.head(1790);
  const refused = await hostedVerify(d, stranger).catch(error => ({ verdict: `error ${error.message}` }));
  assert.notEqual(refused.verdict, 'ADMITTED', JSON.stringify(refused));
  assert.equal((await s.joins()).length, 1);
});

test('H6：托管执行者的接口约定：探测答复字段齐并回显列车源码摘要；待办不下发节点的活与持有者包', async t => {
  const s = await setup(t), { d } = s, [a] = s.nodes;
  const hx = await d.hostedExecutor(), p = hx.probe;
  const executor = await d.one(d.admin, 'select node_id from clued_private.ci_train_executor_v1 where project_id=$1', [d.project]);
  assert.deepEqual([p.status, p.protocol_version, p.node_id, p.tenant_id, p.project_id, p.on_duty, p.stop_scope,
    p.source_manifest_sha256, p.binding_generation >= 1, /^[0-9a-f-]{36}$/.test(p.atomic_landing_qualification_ref)],
  ['ok', 2, executor.node_id, d.user, d.project, true, 'none', hx.source, true, true], JSON.stringify(p));
  const item = await subject(d, 1788);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  // 节点准入领了没发成，留下一条到期的判定活：它是节点的活，不派给托管执行者。
  await s.abandon(a, await subject(d, 1789));
  const pending = await d.command(hx, 'work_pending');
  assert.equal(pending.status, 'ok', JSON.stringify(pending));
  assert.equal(Object.hasOwn(pending, 'holder_package'), false);
  assert.deepEqual(pending.work.filter(entry => entry.action !== 'batch_acquire'), []);
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.headSha]), [[1788, item.head_sha]], JSON.stringify(pending.queue));
});

test('H7：成员准入在 batch_reserve 与 landing_prepare 时由服务端复核：授权没了的成员组不了批、落不了地', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const gone = await subject(d, 1787), kept = await subject(d, 1788);
  for (const item of [gone, kept]) assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const revoke = item => d.admin.query(`update clued_private.work_claim_head_authorizations_v1 set revoked_at=clock_timestamp()
    where claim_id=$1 and head_sha=$2`, [item.claim_id, item.head_sha]);
  assert.equal((await revoke(gone)).rowCount, 1);
  const refused = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(gone) });
  assert.notEqual(refused.state, 'forming', JSON.stringify(refused));
  const staged = await d.stage(hx, kept);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  assert.equal((await revoke(kept)).rowCount, 1);
  await assert.rejects(landReadyBatch(d, hx, acquired, staged));
  assert.equal(d.github.totals().mainUpdates, 0);
});

// C11（任务 8cc0bb57，PLAN-8cc0bb57-c11-20261212）：成员在 waiting_checks 期间被撤回准入时的服务端事实。
// 现代码应当绿：固定“除豁免命令外一律 ci_work_lease_stale、batch_cleanup 放行、被撤回的成员出队列视图、其余成员可重新成团”，
// 客户端据此在 waiting_checks 清批（scripts/ci/clued-train-hosted.test.mjs 的 C11）。
test('H7b：waiting_checks 里一个成员被撤回准入：非豁免命令拒 ci_work_lease_stale，batch_cleanup 放行，被撤回的出队列、另一个可重新成团', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  // 各自独立认领（夹具主认领是共享的：两个成员共用一条认领只会有一个原生条目）。
  const gone = await claimed(d, 1787), kept = await claimed(d, 1788);
  const staged = await d.stage(hx, [gone, kept]);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  assert.deepEqual(staged.members.map(member => member.pr), [1787, 1788]);
  const revoked = await d.admin.query(`update clued_private.work_claim_head_authorizations_v1 set revoked_at=clock_timestamp()
    where claim_id=$1 and head_sha=$2`, [gone.claim_id, gone.head_sha]);
  assert.equal(revoked.rowCount, 1);
  // 服务端事实一（观测值）：撤回之后没人持租约时，待办仍把这批列作 batch_acquire（成员数 2，不因撤回少算），
  // 队列视图已不含被撤回的成员；此时另组一批被拒 ci_head_lease_held（未完成批占着）。
  const idle = await d.command(hx, 'work_pending');
  assert.deepEqual(idle.work.map(item => [item.action, item.state, item.batchId, item.member_count]),
    [['batch_acquire', 'waiting_checks', staged.batchId, 2]], JSON.stringify(idle.work));
  assert.deepEqual(idle.queue.map(entry => [entry.pr, entry.headSha]), [[1788, kept.head_sha]], JSON.stringify(idle.queue));
  const reserveIdle = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(kept) });
  assert.deepEqual([reserveIdle.status, reserveIdle.error_code], ['rejected', 'ci_head_lease_held'], JSON.stringify(reserveIdle));
  // 豁免命令仍通：批租约照拿。
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  assert.ok(acquired.status !== 'rejected' && acquired.generation > staged.generation, JSON.stringify(acquired));
  // 非豁免命令一律拒：落地准备、必需运行登记。
  const prepare = await d.command(hx, 'landing_prepare', { ...batchOf(acquired), generationRefOid: staged.generationRefOid,
    successorRefOid: d.sha('c11 landed'), evidence_digest: d.digest('c11 evidence'), requiredRunsSha256: d.digest('c11 runs') });
  assert.deepEqual([prepare.status, prepare.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(prepare));
  const register = await d.command(hx, 'required_run_register', { ...batchOf(acquired), run: staged.runs[0] });
  assert.deepEqual([register.status, register.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(register));
  // 拒绝之后批视图照读（batch_read 先于成员核对）。
  const read = await d.command(hx, 'batch_read', { batchId: staged.batchId });
  assert.deepEqual([read.batchId, read.state], [staged.batchId, 'waiting_checks'], JSON.stringify(read));
  // 服务端事实二（观测值）：持租约期间待办不再列这批（work 为空），队列仍只有未撤回的成员。
  const during = await d.command(hx, 'work_pending');
  assert.deepEqual(during.work, [], JSON.stringify(during.work));
  assert.deepEqual(during.queue.map(entry => [entry.pr, entry.headSha]), [[1788, kept.head_sha]], JSON.stringify(during.queue));
  // 服务端事实三（观测值）：成员核对对被撤回的成员答 REJECTED；批未清之前另组一批仍被拒 ci_head_lease_held。
  const verdict = await hostedVerify(d, gone);
  assert.equal(verdict.verdict, 'REJECTED', JSON.stringify(verdict));
  const reserveDuring = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(kept) });
  assert.deepEqual([reserveDuring.status, reserveDuring.error_code], ['rejected', 'ci_head_lease_held'], JSON.stringify(reserveDuring));
  // 批清理放行（有效期为空时只要原因在白名单内），批作废，成员各回队列。
  const cleaned = await d.command(hx, 'batch_cleanup', { ...batchOf(acquired), reason: 'PR_NOT_OPEN_OR_CHANGED', observedBaseSha: d.sha('base') });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const pending = await d.command(hx, 'work_pending');
  assert.equal(pending.status, 'ok', JSON.stringify(pending));
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.headSha]), [[1788, kept.head_sha]], JSON.stringify(pending.queue));
  const again = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(kept) });
  assert.equal(again.state, 'forming', JSON.stringify(again));
  assert.deepEqual(again.members.map(member => member.pr), [1788]);
  assert.equal(d.github.totals().mainUpdates, 0);
});

test('T1：池策略写入 merge_train_v2 后再做一次池 apply，路由键仍在', async t => {
  const d = await drill(t);
  await d.enableV2();
  const view = await d.db.native('clued_ci_nodes_v1', { project_id: d.project });
  const issue = await d.db.native('clued_ci_pool_confirmation_issue_v1', { project_id: d.project, base_version: view.pool.version,
    repository: { id: d.repositoryId, name: d.repository }, limits: limits(50), accepted_ref: 'fixture-pool-reapply' });
  assert.equal(issue.status, 'issued', JSON.stringify(issue));
  d.db.committed(await d.db.native('clued_ci_pool_apply_v1', { confirmation_token: issue.confirmation_token, view_digest: issue.view_digest }));
  const { policy, routed } = await d.one(d.admin, `select policy,clued_private.ci_train_route_v2(user_id,'project:'||project_id) routed
    from clued_private.ci_quota_counters_v1 where project_id=$1 and row_kind='pool_policy'`, [d.project]);
  assert.equal(policy.merge_train_v2?.policy_version, 'slice-7-drill', '池 apply 之后路由键被抹掉，协议 2 静默回到旧路');
  assert.equal(routed, true);
});

test('T2：路由开启后，用途为“其他”的托管连接仍能追平 main', async t => {
  const d = await drill(t);
  const item = d.head();
  await d.authorize(item);
  await d.enableV2();
  const carry = () => d.legacy({ tokenHash: d.db.token }, { action: 'carry_main_merge', pr_ref: `${d.repository}#${item.pr}`,
    from_head_sha: item.head_sha, head_sha: d.sha('main merged into H'), main_sha: d.sha('main tip'), target_branch: 'main' });
  assert.equal((await carry()).error_code, 'ci_work_lease_stale', '“常驻节点”用途的连接仍只认协议 2 的调用');
  await d.hostedConnection();
  const carried = await carry();
  assert.equal(carried.status, 'committed', JSON.stringify(carried));
  assert.equal(carried.head_sha, d.sha('main merged into H'));
});

test('节点执行开关不等人手置位：路由开启后第一台合格节点的命令到达即自动启用', async t => {
  const d = await drill(t, { activateExecution: false });
  const policy = () => d.one(d.admin, 'select activated_at is not null active,qualification_commit from clued_private.work_claim_execution_policy_v1');
  const node = await d.addNode('first-qualified-node');
  await d.enableV2();
  assert.deepEqual(await policy(), { active: false, qualification_commit: null }, '生产现场：未启用、无资格提交');
  const seen = await probe(d, node);
  assert.deepEqual([seen.on_duty, seen.stop_scope, seen.execution_start_error], [true, 'none', null], JSON.stringify(seen));
  assert.deepEqual(await policy(), { active: true, qualification_commit: d.sha('source') });
  const item = d.head();
  await d.authorize(item);
  const { effect, check } = await d.openCheck(node, item);
  await d.finishCheck(node, effect, await d.postCheck(node, check));
});

test('执行开关自动启用不被已终结的老认领挡住：终结认领不写撤销待办', async t => {
  const d = await drill(t, { activateExecution: false });
  const node = await d.addNode('terminal-claim-node');
  await d.enableV2();
  const claim = await claimUnbound(d, 1901);
  const release = d.db.committed(await workerGatewayRpc(d.db.gateway, 'clued_work_release_v1', d.db.token, {
    scope: d.scope, claim_id: claim.claim_id, fence: claim.fence,
    ...(claim.lease_key ? { lease_key: claim.lease_key } : {}),
    outcome: 'completed', evidence_ref: 'receipt:' + claim.receipt_id,
  }));
  assert.equal(release.claim.status, 'RELEASED', JSON.stringify(release));
  await d.admin.query(`update clued_private.work_claims_v1 set lease_key_required=true,
    admitted_heads=array[$2::text] where claim_id=$1`, [claim.claim_id, 'c'.repeat(40)]);
  const seen = await probe(d, node);
  assert.deepEqual([seen.on_duty, seen.stop_scope, seen.execution_start_error], [true, 'none', null], JSON.stringify(seen));
  assert.equal((await d.one(d.admin, 'select activated_at is not null active from clued_private.work_claim_execution_policy_v1')).active, true);
  assert.deepEqual(await d.one(d.admin, `select lease_key_required, execution_handover_pending,
    (select count(*)::int from clued_private.work_claim_revocation_outbox_v1 o where o.claim_id=$1) outbox,
    (select completed_at is not null from clued_private.work_claim_activation_drains_v1 x where x.claim_id=$1) drain_done
    from clued_private.work_claims_v1 where claim_id=$1`, [claim.claim_id]),
    { lease_key_required: true, execution_handover_pending: false, outbox: 0, drain_done: true });
});

test('活认领的未映射目标照旧拒开启；已映射的活认领照旧进排空', async t => {
  const d = await drill(t, { activateExecution: false });
  const node = await d.addNode('active-unmapped-node');
  await d.enableV2();
  const claim = await claimUnbound(d, 1902);
  const head = 'd'.repeat(40);
  await d.admin.query(`update clued_private.work_claims_v1 set lease_key_required=true,
    admitted_heads=array[$2::text] where claim_id=$1`, [claim.claim_id, head]);
  let seen = await probe(d, node);
  assert.deepEqual([seen.on_duty, seen.stop_scope, seen.execution_start_error],
    [false, 'fleet', 'work_claim_activation_legacy_target_unmapped'], JSON.stringify(seen));
  assert.equal((await d.one(d.admin, 'select activated_at is not null active from clued_private.work_claim_execution_policy_v1')).active, false);
  d.db.committed(await workerGatewayRpc(d.db.gateway, 'clued_work_renew_v1', d.db.token, {
    scope: d.scope, action: 'authorize_head', claim_id: claim.claim_id, fence: claim.fence,
    lease_version: claim.lease_version, ...(claim.lease_key ? { lease_key: claim.lease_key } : {}),
    repository: d.repository, head_sha: head, target_branch: 'main', pr_number: 1902, idempotency_key: d.uuid(),
  }));
  seen = await probe(d, node);
  assert.deepEqual([seen.on_duty, seen.stop_scope, seen.execution_start_error], [true, 'none', null], JSON.stringify(seen));
  assert.equal((await d.one(d.admin, 'select activated_at is not null active from clued_private.work_claim_execution_policy_v1')).active, true);
  const state = await d.one(d.admin, `select lease_key_required, execution_handover_pending,
    (select count(*)::int from clued_private.work_claim_revocation_outbox_v1 o where o.claim_id=$1) outbox
    from clued_private.work_claims_v1 where claim_id=$1`, [claim.claim_id]);
  assert.equal(state.lease_key_required, true);
  assert.equal(state.execution_handover_pending, true);
  assert.ok(state.outbox > 0, JSON.stringify(state));
});

test('/status 的资格段带服务端登记的 profile_sha256 与 verified_at，节点据此判断要不要补报资格', async t => {
  const { d, nodes: [a] } = await setup(t);
  const facts = await d.one(d.admin, `select profile_sha256,floor(extract(epoch from qualification_verified_at)*1000)::float8 verified_at
    from clued_private.ci_nodes_v1 where node_id=$1`, [a.id]);
  assert.match(facts.profile_sha256, /^[0-9a-f]{64}$/);
  assert.ok(facts.verified_at > 0, JSON.stringify(facts));
  const { value: status } = await d.one(d.transport, 'select public.clued_ci_node_trust_v1($1,$2) value', [a.tokenHash, a.id]);
  assert.deepEqual([status.qualification.profile_sha256, status.qualification.verified_at], [facts.profile_sha256, facts.verified_at],
    JSON.stringify(status.qualification));
});

// 庚′ 尾段（PLAN-s6v3-geng-tail-20261201 §1、§5）：一拍经托管连接、clued_work_verify_v1 的两个新 action 给 S 上的运行记账，
// 判定次序照托管执行者入口（ci-admission、未撤销、用途“其他”），但不看列车路由：路由未配置时照记。
const FLAKY_EVENT = Object.freeze({ kind: 'flaky', suite: 'ci-suites', file: 'scripts/ci/flaky-fixture.test.mjs',
  path: ['a flaky case'], fingerprint: '0123456789abcdef' });
const FLAKY_EXECUTOR = 'clued_private.ci_flaky_executor_v1(text,jsonb)';
// 托管连接（夹具主连接）调用；入口抛错也作答复看，修前的红就是它。
const flakyCall = (d, input) => d.legacy({ tokenHash: d.db.token }, input).catch(error => ({ error: String(error?.message ?? error) }));
const flakyRecord = (source, at, events = [FLAKY_EVENT]) => ({ action: 'ci_flaky_record', source, at, events });
// 尝试开始时间取库的时钟（days 天前）。
const flakyAt = async (d, days = 0) => (await d.one(d.admin,
  `select to_json(clock_timestamp()-make_interval(days=>$1))#>>'{}' v`, [days])).v;
async function flakyRows(d) {
  const runs = (await d.admin.query('select source from clued_private.ci_flaky_runs_v1 order by source')).rows.map(row => row.source);
  const { n } = await d.one(d.admin, 'select count(*)::int n from clued_private.ci_flaky_events_v1');
  return { runs, events: n };
}

// A、C
test('庚′ A＋C：托管连接经 clued_work_verify_v1 记一次运行：首次 recorded、同 source 再记 replayed；pending 只回还没记的 source', async t => {
  const { d } = await setup(t);
  const input = flakyRecord('run:42:1', await flakyAt(d));
  const first = await flakyCall(d, input);
  assert.equal(first?.status, 'recorded', JSON.stringify(first));
  assert.deepEqual(await flakyRows(d), { runs: ['run:42:1'], events: 1 });
  const again = await flakyCall(d, input);
  assert.equal(again?.status, 'replayed', JSON.stringify(again));
  assert.deepEqual(await flakyRows(d), { runs: ['run:42:1'], events: 1 });
  const pending = await flakyCall(d, { action: 'ci_flaky_pending', sources: ['run:42:1', 'run:43:1'] });
  assert.deepEqual(pending?.pending, ['run:43:1'], JSON.stringify(pending));
});

// B、D
test('庚′ B＋D：用途为常驻节点或未指明的连接记账、问 pending 均拒（admission_binding_required）且不写；新函数不对任何 API 角色开放', async t => {
  const { d } = await setup(t);
  const failures = [];
  for (const purpose of ['resident-node', 'unspecified']) {
    await d.admin.query(`update clued_private.binding_roles_v1 set purpose=$2 where binding_id=$1 and role='ci-admission'
      and revoked_at is null`, [d.db.binding, purpose]);
    for (const input of [flakyRecord('run:42:1', await flakyAt(d)), { action: 'ci_flaky_pending', sources: ['run:42:1'] }]) {
      const reply = await flakyCall(d, input);
      if (reply?.status !== 'rejected' || reply.error_code !== 'admission_binding_required')
        failures.push(`${purpose} ${input.action} ${JSON.stringify(reply)}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(await flakyRows(d), { runs: [], events: 0 });
  const { present } = await d.one(d.admin, 'select to_regprocedure($1) is not null present', [FLAKY_EXECUTOR]);
  assert.equal(present, true, `${FLAKY_EXECUTOR} 不存在`);
  for (const role of ['anon', 'authenticated', 'service_role', 'clued_worker_gateway']) {
    const { f } = await d.one(d.admin, `select has_function_privilege($1,$2,'EXECUTE') f`, [role, FLAKY_EXECUTOR]);
    assert.equal(f, false, `${role} 能执行 ${FLAKY_EXECUTOR}`);
    const client = await d.db.connect(role);
    await assert.rejects(() => client.query('select clued_private.ci_flaky_executor_v1($1,$2)',
      [d.db.token, { action: 'ci_flaky_pending', sources: ['run:42:1'] }]), /permission denied/, role);
  }
});

// E
test('庚′ E：托管连接按 3 个不同北京日各记同一指纹的失败，该指纹进匿名可读的隔离名单', async t => {
  const { d } = await setup(t);
  for (const days of [2, 1, 0]) {
    const reply = await flakyCall(d, flakyRecord(`run:${50 + days}:1`, await flakyAt(d, days)));
    assert.equal(reply?.status, 'recorded', JSON.stringify(reply));
  }
  const { value } = await d.one(d.anon, 'select public.clued_ci_flaky_quarantine_v1() value');
  const listed = value.entries.filter(entry => entry.suite === FLAKY_EVENT.suite && entry.file === FLAKY_EVENT.file
    && entry.fingerprint === FLAKY_EVENT.fingerprint && JSON.stringify(entry.path) === JSON.stringify(FLAKY_EVENT.path));
  assert.deepEqual(listed.map(entry => entry.origin), ['auto'], JSON.stringify(value.entries.slice(-3)));
});

// E′
test('庚′ E′：列车路由未配置（托管执行者入口答 ci_train_v2_not_configured）时，记账照常 recorded', async t => {
  const d = await drill(t);
  await d.hostedConnection();
  const probe = await d.command({ hosted: true, tokenHash: d.db.token, source: d.digest('hosted train source') }, 'role_probe');
  assert.equal(probe?.error_code, 'ci_train_v2_not_configured', JSON.stringify(probe));
  const reply = await flakyCall(d, flakyRecord('run:42:1', await flakyAt(d)));
  assert.equal(reply?.status, 'recorded', JSON.stringify(reply));
  assert.deepEqual(await flakyRows(d), { runs: ['run:42:1'], events: 1 });
});

// 托管执行者首次到达自建配置（PLAN-train-not-configured-20261201 第 2.1、2.4 节，迁移 20261201130000）。
// 夹具照 2026-12-01 生产现场的形状：池表整表空（没有池策略、没有仓库登记）、执行者表空、执行开关未启用；
// 托管连接（ci-admission、用途“其他”）的 context_keys 是 ['global','project:<P>']；账号的 PR 绑定里有该仓库；有一份现行封版。
// 修前：服务端对执行者一律答 ci_train_v2_not_configured（全库没有入口能写出它要的配置）。
import { schedulingFixture, digest as sha256, sha as sha1, uuid as newId } from './ci-scheduling-stage1-fixture.mjs';

const LIVE_REPOSITORY = 'tdoljyj/cross-memory-system', LIVE_REPOSITORY_ID = 1334673495;
async function production(t, { projects = 1, bound = true, sealed = true } = {}) {
  const db = await schedulingFixture();
  t.after(db.close);
  const { admin, user, binding } = db;
  const one = async (sql, args = []) => (await admin.query(sql, args)).rows[0];
  const keys = count => admin.query('update public.clued_agent_bindings set context_keys=$2 where id=$1',
    [binding, ['global', ...[db.project, db.project2].slice(0, count).map(id => `project:${id}`)]]);
  const purpose = value => admin.query(`update clued_private.binding_roles_v1 set purpose=$2
    where binding_id=$1 and role='ci-admission' and revoked_at is null`, [binding, value]);
  const bind = () => admin.query(`insert into clued_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status)
    values($1,$2,1,$3,'active')`, [user, LIVE_REPOSITORY, db.task]);
  const unbind = () => admin.query('delete from clued_private.work_claim_pr_task_bindings_v1 where user_id=$1', [user]);
  const source = { manifest: sha256('sealed train source'), commit: sha1('sealed train commit') };
  // 现行封版：已接受、已封存、带源码摘要与提交的一包，仓库是发布登记的那一个。接受与封存各有自己的门和测试，
  // 这里只要结果行：外键指向的批准与回执不造，写入时关掉外键触发器。
  async function seal() {
    const grant = newId();
    await admin.query('set session_replication_role=replica');
    try {
      await admin.query(`insert into clued_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,expires_at,
          auto_approve_id,receipt_id,granted_session_id)
        values($1,$2,$3,'fixture.seal',array['fixture'],clock_timestamp()+interval '1 day',$4,$5,'fixture')`,
      [grant, user, binding, newId(), newId()]);
      await admin.query(`insert into clued_private.fleet_accepted_v1(user_id,repository,version,archive_sha256,request_sha256,grant_id,
          receipt_id,binding_id,accepted_at,sealed_at,acceptance_sha256,source_sha256,source_commit)
        values($1,$2,'g000026',$3,$4,$5,$6,$7,clock_timestamp(),clock_timestamp(),$8,$9,$10)`,
      [user, LIVE_REPOSITORY, sha256('archive'), sha256('request'), grant, newId(), binding, sha256('acceptance'), source.manifest, source.commit]);
      await admin.query(`insert into clued_private.release_identity_v1(user_id,repository,anchor_binding_id,receipt_id)
        values($1,$2,$3,$4)`, [user, LIVE_REPOSITORY, binding, newId()]);
    } finally { await admin.query('set session_replication_role=origin'); }
    assert.deepEqual((await admin.query('select classification,source,source_commit from clued_private.fleet_seals_v1($1)', [user])).rows,
      [{ classification: 'current', source: source.manifest, source_commit: source.commit }]);
  }
  await keys(projects);
  await purpose('other');
  if (bound) await bind();
  if (sealed) await seal();
  const anon = await db.connect('anon');
  // 与托管入口（scripts/ci/clued-train-hosted.mjs）发的同形：外层不带 scope；探测之后的命令由受保护端口钉上 scope。
  const command = async (action, { repository = LIVE_REPOSITORY, repositoryId = LIVE_REPOSITORY_ID, fields = {} } = {}) =>
    (await anon.query('select public.clued_work_verify_v1($1,$2) value', [db.token, { action: 'hosted_train_command',
      repository_id: repositoryId, repository, command: { protocol_version: 2, action, repository, repository_id: repositoryId,
        target_branch: 'main', source_manifest_sha256: sha256('hosted train source'), ...fields } }])).rows[0].value;
  const written = async () => one(`select
    (select count(*)::int from clued_private.ci_quota_counters_v1) pool,
    (select count(*)::int from clued_private.ci_train_executor_v1) executor,
    (select count(*)::int from clued_private.ci_nodes_v1) nodes,
    (select count(*)::int from public.clued_audit_receipts where operation in ('ci_repository_register','ci_train_executor_registered')) receipts,
    clued_private.work_claim_execution_enabled_v1() enabled`);
  assert.deepEqual(await written(), { pool: 0, executor: 0, nodes: 0, receipts: 0, enabled: false }, '夹具不是生产现场的形状');
  return { db, one, keys, purpose, bind, unbind, seal, source, command, written, scope: `project:${db.project}` };
}

test('自建 T1：生产形状下托管执行者首次到达，服务端自建仓库登记、池策略与路由键，探测答 ok', async t => {
  const p = await production(t), { db } = p;
  const probe = await p.command('role_probe');
  assert.equal(probe.status, 'ok', JSON.stringify(probe));
  assert.deepEqual([probe.protocol_version, probe.tenant_id, probe.project_id, /^[0-9a-f-]{36}$/.test(probe.node_id ?? ''),
    /^[0-9a-f-]{36}$/.test(probe.atomic_landing_qualification_ref ?? '')], [2, db.user, db.project, true, true], JSON.stringify(probe));
  const { rows: registrations } = await db.admin.query(`select user_id,project_id,repository_id::float8 repository_id,repository_name,
    accepted_ref,receipt_id from clued_private.ci_quota_counters_v1 where row_kind='repo_registration'`);
  assert.equal(registrations.length, 1, JSON.stringify(registrations));
  const [registration] = registrations;
  assert.deepEqual([registration.user_id, registration.project_id, registration.repository_id, registration.repository_name,
    registration.accepted_ref], [db.user, db.project, LIVE_REPOSITORY_ID, LIVE_REPOSITORY, `hosted-executor:${db.binding}`]);
  const receipt = await p.one('select user_id,context_key,operation,object_id from public.clued_audit_receipts where id=$1',
    [registration.receipt_id]);
  assert.deepEqual(receipt, { user_id: db.user, context_key: p.scope, operation: 'ci_repository_register', object_id: String(LIVE_REPOSITORY_ID) });
  const { rows: pools } = await db.admin.query(`select project_id,policy,clued_private.ci_train_route_v2(user_id,'project:'||project_id) routed
    from clued_private.ci_quota_counters_v1 where row_kind='pool_policy'`);
  assert.equal(pools.length, 1, JSON.stringify(pools));
  assert.deepEqual([pools[0].project_id, pools[0].routed, pools[0].policy.mode], [db.project, true, 'prepared']);
  assert.deepEqual(pools[0].policy.merge_train_v2, { source_manifest_sha256: p.source.manifest, source_commit: p.source.commit,
    policy_version: 'merge-train-v2/1', stop_scope: 'none' });
  assert.deepEqual(await p.one('select user_id,project_id,node_id from clued_private.ci_train_executor_v1'),
    { user_id: db.user, project_id: db.project, node_id: probe.node_id });
  // 再到一次：不再写任何配置，答复同一个执行者。
  const before = await p.written();
  const again = await p.command('role_probe');
  assert.deepEqual([again.status, again.node_id, again.project_id], ['ok', probe.node_id, db.project], JSON.stringify(again));
  assert.deepEqual(await p.written(), before);
  assert.deepEqual([before.pool, before.executor, before.nodes, before.receipts], [2, 1, 1, 2]);
});

test('自建 T2：自建之后发 work_pending 答 ok、批上限 5，执行开关由服务端自己启用（池策略 mode 仍是 prepared）', async t => {
  const p = await production(t);
  assert.equal((await p.command('role_probe')).status, 'ok');
  const pending = await p.command('work_pending', { fields: { scope: p.scope } });
  assert.deepEqual([pending.status, pending.batch_max, pending.active_batch, pending.queue, pending.work],
    ['ok', 5, false, [], []], JSON.stringify(pending));
  assert.equal(Object.hasOwn(pending, 'holder_package'), false);
  assert.equal((await p.written()).enabled, true, '执行开关没有随第一条协议 2 命令启用');
  assert.equal((await p.one(`select policy->>'mode' mode from clued_private.ci_quota_counters_v1 where row_kind='pool_policy'`)).mode, 'prepared');
});

test('自建 T3：前置不满足一次列全、什么都不写；非托管连接不自建；同仓库号换名不新增登记', async t => {
  const p = await production(t, { projects: 0, bound: false, sealed: false }), { db } = p;
  const empty = { pool: 0, executor: 0, nodes: 0, receipts: 0, enabled: false };
  const failures = [];
  const refused = async (label, missing) => {
    const reply = await p.command('role_probe').catch(error => ({ thrown: error.message }));
    const wrote = await p.written();
    try {
      assert.deepEqual([reply.status, reply.error_code, reply.missing, reply.reason],
        ['rejected', 'ci_train_v2_not_configured', missing, `ci_train_v2_not_configured:${missing.join(',')}`]);
      assert.deepEqual(wrote, empty);
    } catch { failures.push(`${label}: ${JSON.stringify(reply)} ${JSON.stringify(wrote)}`); }
  };
  await refused('三项都不满足（项目 0 个）', ['project_count', 'repo_unbound', 'no_current_seal']);
  await p.keys(2);
  await refused('三项都不满足（项目 2 个）', ['project_count', 'repo_unbound', 'no_current_seal']);
  await p.keys(1);
  await refused('仓库不在绑定、无现行封版', ['repo_unbound', 'no_current_seal']);
  await p.bind();
  await refused('无现行封版', ['no_current_seal']);
  await p.seal();
  await p.unbind();
  await refused('仓库不在绑定', ['repo_unbound']);
  await p.bind();
  await p.keys(0);
  await refused('项目 0 个', ['project_count']);
  await p.keys(2);
  await refused('项目 2 个', ['project_count']);
  await p.keys(1);
  await db.admin.query('update public.clued_projects set dismissed_at=clock_timestamp() where id=$1', [db.project]);
  await refused('项目已撤下', ['project_unavailable']);
  await db.admin.query('update public.clued_projects set dismissed_at=null where id=$1', [db.project]);
  assert.deepEqual(failures, []);

  // 前置全满足，但连接不是托管连接（用途不是“其他”）：照旧拒，不自建。
  for (const purpose of ['resident-node', 'unspecified']) {
    await p.purpose(purpose);
    const reply = await p.command('role_probe');
    assert.deepEqual([reply.status, reply.error_code], ['rejected', 'admission_binding_required'], `${purpose} ${JSON.stringify(reply)}`);
    assert.deepEqual(await p.written(), empty, `${purpose} 用途的连接触发了自建`);
  }
  await p.purpose('other');
  const probe = await p.command('role_probe');
  assert.equal(probe.status, 'ok', JSON.stringify(probe));
  const built = await p.written();
  // 同一个仓库号换了名字再来：拒，登记行不可改、也不插第二行。
  const renamed = await p.command('role_probe', { repository: 'tdoljyj/renamed-repository' });
  assert.deepEqual([renamed.status, renamed.error_code], ['rejected', 'ci_train_v2_not_configured'], JSON.stringify(renamed));
  assert.deepEqual(await p.written(), built);
  assert.deepEqual((await db.admin.query(`select repository_name from clued_private.ci_quota_counters_v1
    where row_kind='repo_registration'`)).rows, [{ repository_name: LIVE_REPOSITORY }]);
});

test('自建 T3：池策略 mode 为 prepared 时节点的协议 2 命令仍被拒，托管执行者不受 mode 限制', async t => {
  const d = await drill(t);
  const node = await d.addNode('prepared-mode-node');
  await d.enableV2();
  assert.equal((await probe(d, node)).on_duty, true);
  await d.admin.query(`update clued_private.ci_quota_counters_v1 set policy=policy||'{"mode":"prepared"}'::jsonb
    where project_id=$1 and row_kind='pool_policy'`, [d.project]);
  const refused = await d.command(node, 'role_probe').catch(error => ({ thrown: error.message }));
  assert.notEqual(refused.status, 'ok', JSON.stringify(refused));
  assert.match(JSON.stringify(refused), /CI_TRAIN_V2_NOT_CONFIGURED/i);
  const hx = await d.hostedExecutor();
  assert.equal(hx.probe.status, 'ok', JSON.stringify(hx.probe));
  assert.equal((await d.command(hx, 'work_pending')).status, 'ok');
});

// PR-B ①（PLAN-ji2-gaps-20261201 §1）：生产形状的自建配置里 merge_train_v2 只有四键，staging_actor_id／recovery_actor_id／
// admission_mode 在托管执行者这一侧派生，不再写在配置行里。修前 required_run_register 第一步就被拒（ci_effect_unknown）。
async function productionClaimed(t, p, pr) {
  const { gateway, token, committed } = p.db;
  const task = committed(await workerGatewayRpc(gateway, 'clued_record_mutate', token, { operation: 'create', record_type: 'task',
    record_schema_version: 1, lifecycle_status: 'active', scope: p.scope, idempotency_key: newId(), authority: 'observed',
    confidence_reason: 'synthetic production-shape train fixture', source_refs: [], source_unavailable_reason: 'fixture',
    mutation: { title: `Production-shape train fixture ${pr}`, content: 'Synthetic database fixture only.',
      type_fields: { execution_bucket: 'next' }, relations: {} } })).target_refs[0].id;
  const claimResult = committed(await workerGatewayRpc(gateway, 'clued_work_claim_v1', token, { scope: p.scope, idempotency_key: newId(),
    task_id: task, write_set: [`work/production-train-fixture/${pr}/**`], holder_session_ref: `production-train-fixture-${pr}` }));
  const item = { pr, head_sha: sha1(`production-head-${pr}`), claim_id: claimResult.claim.claim_id,
    claim_fence: Number(claimResult.claim.fence), execution_epoch: 0 };
  const { execution_epoch } = await p.one('select execution_epoch from clued_private.work_claims_v1 where claim_id=$1',
    [item.claim_id]);
  item.execution_epoch = Number(execution_epoch);
  committed(await workerGatewayRpc(gateway, 'clued_work_renew_v1', token, { scope: p.scope, action: 'authorize_head',
    claim_id: item.claim_id, fence: item.claim_fence, lease_version: claimResult.claim.lease_version,
    ...(claimResult.lease_key ? { lease_key: claimResult.lease_key } : {}), repository: LIVE_REPOSITORY, head_sha: item.head_sha,
    target_branch: 'main', pr_number: pr, idempotency_key: newId() }));
  const anon = await p.db.connect('anon');
  const legacy = async input => (await anon.query('select public.clued_work_verify_v1($1,$2) value',
    [p.db.token, { scope: p.scope, ...input }])).rows[0].value;
  const base = { pr_ref: `${LIVE_REPOSITORY}#${pr}`, head_sha: item.head_sha, base_sha: sha1('base'), target_branch: 'main' };
  await legacy({ action: 'resolve_pr_claim', ...base, read_only: false });
  const admitted = await legacy({ claim_id: item.claim_id, ...base });
  assert.equal(admitted.train_queue, 'queued', JSON.stringify(admitted));
  return { item, anon, legacy };
}

async function productionStage(p, item, { policyVersion = 'merge-train-v2/1' } = {}) {
  const call = (action, fields = {}) => p.command(action, { fields: { scope: p.scope, ...fields } });
  const baseSha = sha1('base');
  const member = { pr: item.pr, headSha: item.head_sha, claimId: item.claim_id, fence: item.claim_fence,
    epoch: item.execution_epoch };
  const batch = await call('batch_reserve', { baseSha, members: [member] });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  const testSha = sha1(`production test ${item.pr}`);
  const handle = { batchId: batch.batchId, generation: batch.generation };
  const sealed = await call('batch_seal', { ...handle, testSha, treeSha: sha1('tree'),
    steps: [{ sha: testSha, firstParent: baseSha, secondParent: item.head_sha }], checksPolicyVersion: policyVersion });
  assert.equal(sealed.state, 'sealed', JSON.stringify(sealed));
  const generationRefOid = sha1('production generation');
  assert.equal((await call('staging_prepare', { ...handle, generationRefOid })).stagingState, 'reserved');
  assert.equal((await call('staging_send', handle)).stagingState, 'sent');
  const published = await call('staging_publish', { ...handle, observation: { testSha, generationRefOid,
    evidence_digest: sha256(`production staging ${testSha}`) } });
  assert.equal(published.state, 'waiting_checks', JSON.stringify(published));
  const acquired = await call('batch_acquire', { batchId: batch.batchId });
  return { call, batchId: batch.batchId, testSha, policyVersion, generationRefOid, handle, acquired,
    runs: ['linux', 'windows'].map((platform, i) => ({ testSha, platform, policyVersion, runId: 910 + i,
      checkName: `fixture-${platform}`, checkRunId: 1910 + i, appId: 15368, actorId: 337003645, attempt: 1, event: 'push',
      ref: 'refs/heads/clued-train/staging',
      workflow: platform === 'linux' ? '.github/workflows/clued-required-tests.yml' : '.github/workflows/clued-required-tests-windows.yml' })) };
}

test('PR-B ①a 生产形状自建配置：托管执行者按派生 staging_actor_id 登记两平台运行，落地准备成功，配置行仍只有四键', async t => {
  const p = await production(t);
  assert.equal((await p.command('role_probe')).status, 'ok');
  const { item } = await productionClaimed(t, p, 1788);
  const staged = await productionStage(p, item);
  const handle = { batchId: staged.batchId, generation: staged.acquired.generation };
  for (const run of staged.runs) {
    const result = await staged.call('required_run_register', { ...handle, run });
    assert.equal(result.status, 'committed', JSON.stringify(result));
  }
  const read = await staged.call('batch_read', { batchId: staged.batchId });
  const landing = await staged.call('landing_prepare', { ...handle, generationRefOid: staged.generationRefOid,
    successorRefOid: sha1('landed'), evidence_digest: sha256('green evidence'), requiredRunsSha256: read.requiredRunsSha256 });
  assert.equal(landing.state, 'reserved', JSON.stringify(landing));
  const config = await p.one(`select policy->'merge_train_v2' cfg from clued_private.ci_quota_counters_v1
    where project_id=$1 and row_kind='pool_policy'`, [p.db.project]);
  assert.deepEqual(Object.keys(config.cfg).sort(), ['policy_version', 'source_commit', 'source_manifest_sha256', 'stop_scope'],
    JSON.stringify(config.cfg));
});

test('PR-B ①b 生产形状自建配置：托管执行者按派生 recovery_actor_id／admission_mode 登记重跑', async t => {
  const p = await production(t);
  assert.equal((await p.command('role_probe')).status, 'ok');
  const { item } = await productionClaimed(t, p, 1789);
  const staged = await productionStage(p, item);
  const handle = { batchId: staged.batchId, generation: staged.acquired.generation };
  const [run] = staged.runs;
  assert.equal((await staged.call('required_run_register', { ...handle, run })).status, 'committed');
  const recovery = await staged.call('required_run_recovery_reserve', { ...handle, runId: run.runId, attempt: 2,
    actorId: 41898282, testSha: staged.testSha });
  assert.equal(recovery.status, 'committed', JSON.stringify(recovery));
  assert.equal(recovery.state, 'reserved', JSON.stringify(recovery));
});

// S1/S2 用例（PLAN-train-queue-chain-20261202 第 4 节 T1、T2、T3、T14；第 5 节 S1、S2）：
// 托管列车的队列只看待办行，原生车头位时钟不在托管路上。拨旧认领时钟使原生条目变死条目——
// 时钟定义 20261009080000:60-70：until=greatest(merge_slot_at,p_start)+45 分钟且 p_start≥merge_queued_at，
// 只拨 merge_slot_at 不足以 lapsed，两个都拨（与既有用例的拨旧写法一致）。
const ageSlot = (d, claim_id) => d.admin.query(`update clued_private.work_claims_v1
  set merge_slot_at=clock_timestamp()-interval '3 hours',merge_queued_at=clock_timestamp()-interval '3 hours'
  where claim_id=$1`, [claim_id]);
const nativeEntries = async d => (await d.one(d.admin,
  'select clued_private.work_claim_merge_queue_current_v1($1,$2) v', [d.user, `merge:${d.repository}:main`])).v.entries;
const deadFirst = entries => ['lapsed', 'out'].includes(entries[0]?.state);

test('S2 T1（甲）：成员成批后把认领的入队/车头时钟拨旧，batch_seal 不被拒', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  assert.ok(deadFirst(await nativeEntries(d)), '前提：原生条目已是死条目（lapsed/out）');
  const testSha = d.sha('sealed chain');
  const sealed = await d.command(hx, 'batch_seal', { batchId: batch.batchId, generation: batch.generation,
    testSha, treeSha: d.sha('tree'), steps: [{ sha: testSha, firstParent: d.sha('base'), secondParent: item.head_sha }],
    checksPolicyVersion: batch.policyVersion });
  assert.equal(sealed.state, 'sealed', 'batch_seal 被拒：' + JSON.stringify(sealed));
});

test('S2 T2（乙）：RESIDENT_BASE_MOVED 作废顶层批后成员留队 position=1，再成批得 forming', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  const testSha = d.sha('sealed chain');
  const sealed = await d.command(hx, 'batch_seal', { batchId: batch.batchId, generation: batch.generation,
    testSha, treeSha: d.sha('tree'), steps: [{ sha: testSha, firstParent: d.sha('base'), secondParent: item.head_sha }],
    checksPolicyVersion: batch.policyVersion });
  assert.equal(sealed.state, 'sealed', 'T1 的封批这一步过不去：' + JSON.stringify(sealed));
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'RESIDENT_BASE_MOVED', observedBaseSha: d.sha('main moved') });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]],
    '批作废后成员没回队或名次不对：' + JSON.stringify(pending.queue));
  const again = await d.command(hx, 'batch_reserve', { baseSha: d.sha('main moved'), members: membersOf(item) });
  assert.equal(again.state, 'forming', '再成批不成：' + JSON.stringify(again));
});

test('S2 T3（丙）：死条目占号时队列只剩第二个且 position=1，batch_reserve 以它成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  // 各自独立认领（夹具主认领是共享的：两个成员共用一条认领只会有一个原生条目）。
  const first = await claimed(d, 1787), second = await claimed(d, 1788);
  await ageSlot(d, first.claim_id);
  await d.admin.query(`update clued_private.work_claim_head_authorizations_v1 set revoked_at=clock_timestamp()
    where claim_id=$1 and head_sha=$2`, [first.claim_id, first.head_sha]);
  const entries = await nativeEntries(d);
  assert.ok(entries.length === 2 && deadFirst(entries),
    '前提：第一个的原生条目是死条目且仍占号：' + JSON.stringify(entries));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1788, 1]],
    '死条目占号，第二个不是第 1 名：' + JSON.stringify(pending.queue));
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
});

test('S2 T14（丙）：第一个的原生条目为 out（不动它的待办行与认领），两成员照常成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  // 各自独立认领（夹具主认领是共享的：两个成员共用一条认领只会有一个原生条目）。
  const first = await claimed(d, 1787), second = await claimed(d, 1788);
  // 直接写原生队列的离队记录把它记成 out：v1 认 left 标记行、v2 认 departed 行，两处都写（不动待办行与认领）。
  await d.admin.query(`insert into clued_private.work_claim_merge_queue_v1
      (user_id,merge_ref,head_left_at,left_queued_at,left_claim_id)
    select user_id,'merge:'||$2||':main',merge_queued_at,merge_queued_at,$1
      from clued_private.work_claims_v1 where claim_id=$1`, [first.claim_id, d.repository]);
  await d.admin.query(`insert into clued_private.work_claim_merge_departed_v1
      (user_id,merge_ref,claim_id,queued_at,left_at)
    select user_id,lower('merge:'||$2||':main'),claim_id,merge_queued_at,clock_timestamp()
      from clued_private.work_claims_v1 where claim_id=$1`, [first.claim_id, d.repository]);
  const entries = await nativeEntries(d);
  assert.equal(entries[0]?.claim_id, first.claim_id, '前提：原生条目形状不对：' + JSON.stringify(entries));
  assert.equal(entries[0]?.state, 'out', '前提：第一个的原生条目是 out：' + JSON.stringify(entries));
  assert.ok(entries[1]?.claim_id === second.claim_id && ['head', 'waiting'].includes(entries[1]?.state),
    '前提：第二个的原生条目在后面：' + JSON.stringify(entries));
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(first, second) });
  assert.deepEqual([batch.state, batch.members?.map(member => member.pr)], ['forming', [1787, 1788]],
    JSON.stringify(batch));
});

// S3/S4 用例（PLAN-train-queue-chain-20261202 第 4 节 T4、T8、T5；第 5 节 S3、S4）。
const queuedAtOf = (d, item) => d.one(d.admin, `select queued_at from clued_private.ci_train_work_v2
  where claim_id=$1 and pr=$2 and action='merge_queue_join'`, [item.claim_id, item.pr]);

test('S3 T4（丁）：入队后拨旧车头位时钟，同 head 再准入仍答 queued、队列含该成员、queued_at 不变', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const before = (await queuedAtOf(d, item)).queued_at;
  assert.ok(before, '入队时没写 queued_at');
  await ageSlot(d, item.claim_id);
  const again = await hostedVerify(d, item);
  assert.equal(again.train_queue, 'queued', JSON.stringify(again));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(pending.queue));
  assert.equal(String((await queuedAtOf(d, item)).queued_at), String(before), '再准入改了 queued_at（插队或掉队）');
});

test('S3 T8（戊）：执行者行不在时准入答 not_queued 且带非空 reason', async t => {
  const s = await setup(t), { d } = s;
  await d.hostedExecutor();
  const item = await subject(d, 1787);
  await d.admin.query('delete from clued_private.ci_train_executor_v1');
  const admitted = await hostedVerify(d, item);
  assert.equal(admitted.train_queue, 'not_queued', JSON.stringify(admitted));
  assert.ok(typeof admitted.reason === 'string' && admitted.reason.length > 0, '缺 reason：' + JSON.stringify(admitted));
});

test('S4 T5（壬）：FRONT_NEEDS_MAIN_MERGE 退回成员，批作废、该成员待办行 released、队列不含它', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'FRONT_NEEDS_MAIN_MERGE', observedBaseSha: d.sha('base'), blockedMember: membersOf(item)[0] });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  assert.deepEqual((await s.joins()).map(entry => [entry.pr, entry.state]), [[1787, 'released']]);
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue, [], JSON.stringify(pending.queue));
});

// 同一 head 退队后再入队（PLAN-train-requeue-check1-20261203 第 3 节）：复用旧行、换代、期限随入队时刻重置。
// 修前 on conflict 只写 expires_at 不写 deadline_at，旧行期限还是首次入队时刻，撞 ci_train_work_v2_check1，答 not_queued。
const joinRowOf = (d, item) => d.one(d.admin, `select generation::int,state,claim_fence::int,
    expires_at=deadline_at and expires_at=queued_at as same_instant,extract(epoch from queued_at)::float8 as queued_epoch
  from clued_private.ci_train_work_v2 where claim_id=$1 and pr=$2 and action='merge_queue_join'`, [item.claim_id, item.pr]);

test('重入队 ①：FRONT_NEEDS_MAIN_MERGE 退回后同 head 再准入答 queued，待办行换代、三时刻重置，回到队列并能成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const first = await joinRowOf(d, item);
  assert.deepEqual([first.generation, first.state, first.same_instant], [1, 'completed', true], JSON.stringify(first));
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'FRONT_NEEDS_MAIN_MERGE', observedBaseSha: d.sha('base'), blockedMember: membersOf(item)[0] });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  assert.deepEqual((await s.joins()).map(entry => [entry.pr, entry.state]), [[1787, 'released']]);
  assert.deepEqual((await d.command(hx, 'work_pending')).queue, [], '前提：退回后队列不含它');
  const again = await hostedVerify(d, item);
  assert.deepEqual([again.verdict, again.train_queue], ['ADMITTED', 'queued'], '退回后同 head 再准入没入队：' + JSON.stringify(again));
  const second = await joinRowOf(d, item);
  assert.deepEqual([second.generation, second.state, second.same_instant], [2, 'completed', true], JSON.stringify(second));
  assert.ok(second.queued_epoch > first.queued_epoch, '重入队没排到队尾：' + JSON.stringify([first, second]));
  assert.equal((await s.joins()).length, 1, '重入队多写了一行');
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(pending.queue));
  // 批键由（基线、成员、源码摘要、策略版本）定：同基线同成员的批已作废，再组必答 ci_head_lease_completed；main 前进后才是新批。
  const rebatch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('main moved'), members: membersOf(item) });
  assert.equal(rebatch.state, 'forming', '重入队后组不了批：' + JSON.stringify(rebatch));
});

test('重入队 ②：待办行仍 completed 但记的认领 fence 是旧值，同 head 再准入答 queued，fence 回现值、换代', async t => {
  const s = await setup(t), { d } = s;
  await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const first = await joinRowOf(d, item);
  await d.admin.query(`update clued_private.ci_train_work_v2 set claim_fence=claim_fence-1
    where claim_id=$1 and pr=$2 and action='merge_queue_join'`, [item.claim_id, item.pr]);
  const again = await hostedVerify(d, item);
  assert.deepEqual([again.verdict, again.train_queue], ['ADMITTED', 'queued'], 'fence 变了的同 head 再准入没入队：' + JSON.stringify(again));
  const second = await joinRowOf(d, item);
  assert.deepEqual([second.generation, second.state, second.claim_fence, second.same_instant],
    [first.generation + 1, 'completed', first.claim_fence, true], JSON.stringify(second));
});

// S5 用例（PLAN-train-queue-chain-20261202 第 4 节 T6、T17；第 5 节 S5）：落地后收尾不许拒。
// landReadyBatch 内部发 claim_adopt；这里用只覆盖 command 的派生夹具，在第一次 claim_adopt 前动手脚并记下答复。
async function landWithAdoptHook(d, hx, item, tamper) {
  const staged = await d.stage(hx, item);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  const adopts = [];
  let tampered = false;
  const hooked = Object.create(d);
  hooked.command = async (node, action, payload) => {
    if (action === 'claim_adopt' && !tampered) { tampered = true; await tamper(); }
    const answer = await d.command(node, action, payload);
    if (action === 'claim_adopt') adopts.push(answer);
    return answer;
  };
  await landReadyBatch(hooked, hx, acquired, staged);
  return adopts;
}

test('S5 T6（辛）：落地后认领已被别的路径结清（RELEASED、证据 sha 不同），claim_adopt 答 committed、claim_gone、completed', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  const adopts = await landWithAdoptHook(d, hx, item, () => d.admin.query(`update clued_private.work_claims_v1
    set status='RELEASED',released_outcome='completed',released_evidence_ref=$2 where claim_id=$1`,
    [item.claim_id, `${d.repository}#1787@${d.sha('other merge')}`]));
  assert.deepEqual([adopts[0].status, adopts[0].state, adopts[0].completed], ['committed', 'claim_gone', true], JSON.stringify(adopts[0]));
  assert.equal((await d.command(hx, 'work_pending')).active_batch, false);
});

test('S5 T17（辛 :577）：认领仍 ACTIVE 但原生收尾答不 ok，claim_adopt 答 committed、claim_gone、completed', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  // 夹具里造不出第二条当前认领而不触发 claim_changed 分支，直接让本库的原生收尾函数答设计里的拒绝。
  const adopts = await landWithAdoptHook(d, hx, item, () => d.admin.query(`create or replace function public.clued_work_claim_adopt_v1(p_token_hash text,p_input jsonb)
    returns jsonb language sql as $$ select jsonb_build_object('status','rejected','error_code','pr_task_current_claim_ambiguous') $$`));
  assert.deepEqual([adopts[0].status, adopts[0].state, adopts[0].completed], ['committed', 'claim_gone', true], JSON.stringify(adopts[0]));
  assert.equal((await d.command(hx, 'work_pending')).active_batch, false);
});

// S6/S7 用例（PLAN-train-queue-chain-20261202 第 4 节 T7、T15；第 5 节 S6 第 1、4 条、S7）。
const bumpPolicy = (d, version) => d.admin.query(`update clued_private.ci_quota_counters_v1
  set policy=jsonb_set(policy,'{merge_train_v2,policy_version}',to_jsonb($2::text))
  where project_id=$1 and row_kind='pool_policy'`, [d.project, version]);

test('S6 T7（癸）：托管执行者续租三连（queue_action_acquire、claim_lease_extend、work_release）都不被拒，认领续到约 120 分钟后', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await d.admin.query(`update clued_private.work_claims_v1 set expires_at=clock_timestamp()+interval '10 minutes'
    where claim_id=$1`, [item.claim_id]);
  const receipts = () => d.one(d.admin, `select count(*)::int n from public.clued_audit_receipts
    where operation='work_claim_lease_extend_by_ci' and object_id=$1`, [item.claim_id]);
  const before = (await receipts()).n;
  const grant = await d.command(hx, 'queue_action_acquire', { ...item, purpose: 'claim_lease_extend' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const extended = await d.command(hx, 'claim_lease_extend', { ...leaseOf(grant), minutes: 120 });
  assert.notEqual(extended.status, 'rejected', JSON.stringify(extended));
  const released = await d.command(hx, 'work_release', leaseOf(grant));
  // 续租成功时服务端已把这条待办置 released（同甲′ ②），随后的 work_release 答 ci_work_lease_stale 是正常的。
  assert.ok(released.status !== 'rejected' || released.error_code === 'ci_work_lease_stale', JSON.stringify(released));
  const row = await d.one(d.admin, `select expires_at>=clock_timestamp()+interval '100 minutes' long_enough,
    expires_at<=hard_deadline_at within_hard from clued_private.work_claims_v1 where claim_id=$1`, [item.claim_id]);
  assert.deepEqual([row.long_enough, row.within_hard], [true, true], JSON.stringify(row));
  assert.equal((await receipts()).n, before + 1);
});

test('S7 T15（必须改 7）：换策略版本后成员仍在队里 position=1、待办行盖成新版本，能成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  await bumpPolicy(d, 'merge-train-v2/2');
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(pending.queue));
  const row = await d.one(d.admin, `select policy_version from clued_private.ci_train_work_v2
    where claim_id=$1 and action='merge_queue_join'`, [item.claim_id]);
  assert.equal(row.policy_version, 'merge-train-v2/2');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
});

test('S7 T15b（待查并入）：换版时还有旧版本的 forming 批，下一拍该批被作废、成员留队并在新版本下重新成批', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const old = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(old.state, 'forming', JSON.stringify(old));
  await bumpPolicy(d, 'merge-train-v2/2');
  const pending = await d.command(hx, 'work_pending');
  const state = await d.one(d.admin, 'select state from clued_private.ci_train_batches_v2 where batch_id=$1', [old.batchId]);
  assert.equal(state.state, 'invalidated', '旧版本批没被作废：' + JSON.stringify(pending));
  assert.deepEqual(pending.queue.map(entry => entry.pr), [1787], JSON.stringify(pending.queue));
  const again = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(again.state, 'forming', JSON.stringify(again));
});

// S8/C3 用例（PLAN-train-queue-chain-20261202 第 4 节 T16；第 5 节 S8 第 1、2 条、C3 第 4 条）。
const setHardDeadline = (d, item, minutes) => d.admin.query(`update clued_private.work_claims_v1
  set expires_at=clock_timestamp()+interval '60 minutes',hard_deadline_at=clock_timestamp()+($2||' minutes')::interval
  where claim_id=$1`, [item.claim_id, String(minutes)]);

test('S8 T16（寅）：硬期限不足 120 分钟的成员不在队列、在 held 里且不能成批；超过 120 分钟回到队列', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await setHardDeadline(d, item, 100);
  const short = await d.command(hx, 'work_pending');
  assert.deepEqual(short.queue, [], JSON.stringify(short.queue));
  assert.deepEqual(short.held?.map(entry => [entry.pr, entry.headSha, typeof entry.hardDeadlineAt]),
    [[1787, item.head_sha, 'string']], JSON.stringify(short.held));
  const refused = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(refused.status, 'rejected', JSON.stringify(refused));
  await setHardDeadline(d, item, 130);
  const back = await d.command(hx, 'work_pending');
  assert.deepEqual(back.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(back.queue));
  assert.deepEqual(back.held, [], JSON.stringify(back.held));
});

test('C3 第 4 条：batch_cleanup 以 TRAIN_CHAIN_MISMATCH 作废等检查的批，成员仍在 work_pending.queue 且待办行不动', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  const staged = await d.stage(hx, item);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  const cleaned = await d.command(hx, 'batch_cleanup', { ...batchOf(acquired), reason: 'TRAIN_CHAIN_MISMATCH' });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[1787, 1]], JSON.stringify(pending.queue));
  assert.deepEqual((await s.joins()).map(entry => [entry.pr, entry.state]), [[1787, 'completed']]);
});

// C2 用例（块 C2，PLAN-train-v3-converged-20261202 第 1 节第 5 条第一小点、第 8 节块 C 行）：退回时待办行写处置、原因、main 提交、文件名。
// 修前红：batch_cleanup 白名单没有 changedFiles（CI_COMMAND_INVALID），release_note 列也不存在。
test('C2-a（块 C2）：带 changedFiles 的退回，待办行 release_note 记 disposition/reason/mainSha/files', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  const changedFiles = ['supabase/migrations/x.sql'];
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'FRONT_NEEDS_MAIN_MERGE', observedBaseSha: d.sha('base'), blockedMember: membersOf(item)[0], changedFiles });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const row = await d.one(d.admin, `select release_note from clued_private.ci_train_work_v2
    where pr=1787 and action='merge_queue_join'`, []);
  const note = row.release_note;
  assert.deepEqual({ disposition: note?.disposition, reason: note?.reason, mainSha: note?.mainSha, files: note?.files },
    { disposition: 'released', reason: 'FRONT_NEEDS_MAIN_MERGE', mainSha: d.sha('base'), files: changedFiles },
    JSON.stringify(note));
});

// C2-b 不带 changedFiles 的退回（合并冲突路：train-maintenance 的合成冲突退回不带文件名）：files 为空数组、reason 照写。
test('C2-b（块 C2）：不带 changedFiles 的退回，release_note.files 为 []、reason 仍写入', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await subject(d, 1787);
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await ageSlot(d, item.claim_id);
  const cleaned = await d.command(hx, 'batch_cleanup', { batchId: batch.batchId, generation: batch.generation,
    reason: 'FRONT_NEEDS_MAIN_MERGE', observedBaseSha: d.sha('base'), blockedMember: membersOf(item)[0] });
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const row = await d.one(d.admin, `select release_note from clued_private.ci_train_work_v2
    where pr=1787 and action='merge_queue_join'`, []);
  const note = row.release_note;
  assert.deepEqual([note?.disposition, note?.reason, note?.files], ['released', 'FRONT_NEEDS_MAIN_MERGE', []], JSON.stringify(note));
  assert.equal(note?.mainSha, d.sha('base'), JSON.stringify(note));
});

// 队首名次（任务 92483ad3，PLAN-train-head-rank-stall-20261203 §2 A、§4.1）：batch_reserve 只要求成员在队、名次严格递增，
// 不要求批首是第 1 名（框架 2.4：没过上车门的队首留在原位、跳过本批）。修前红：只拿第 2 名组批回 ci_work_lease_stale。
test('名次 ①：队列 [first, second] 都在队，只拿 second 组批得 forming，first 仍是第 1 名', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  await claimed(d, 1787);
  const second = await claimed(d, 1788);
  const queue = async () => (await d.command(hx, 'work_pending')).queue.map(entry => [entry.pr, entry.position]);
  assert.deepEqual(await queue(), [[1787, 1], [1788, 2]]);
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second) });
  assert.deepEqual([batch.state, batch.members?.map(member => member.pr)], ['forming', [1788]], JSON.stringify(batch));
  assert.deepEqual((await queue())[0], [1787, 1], '跳过的队首仍在原位');
});

// 反向（修前修后都绿）：乱序、成员不在队仍被拒。
test('名次 ① 反向：乱序 [second, first] 与不在队的成员仍被拒', async t => {
  const s = await setup(t), { d } = s;
  const hx = await d.hostedExecutor();
  const first = await claimed(d, 1787), second = await claimed(d, 1788), third = await claimed(d, 1789);
  const disorder = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second, first) });
  assert.deepEqual([disorder.status, disorder.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(disorder));
  // 硬期限不足 120 分钟：待办行还在，但不在队列里（M/20261202120000 ci_train_queue_entries_v1）。
  await setHardDeadline(d, third, 100);
  assert.deepEqual((await d.command(hx, 'work_pending')).queue.map(entry => entry.pr), [1787, 1788]);
  const outside = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(second, third) });
  assert.deepEqual([outside.status, outside.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(outside));
});

test('名次 ② 迁移重入：同一库再执行一次 20261204010000，ci_train_batch_members_v2 函数体不变', async t => {
  const { d } = await setup(t);
  const migration = await readFile(new URL('../supabase/migrations/20261204010000_train_batch_skip_rank_v1.sql', import.meta.url), 'utf8');
  const body = async () => (await d.one(d.admin, `select pg_get_functiondef(
    'clued_private.ci_train_batch_members_v2(clued_private.ci_train_batches_v2,text,boolean)'::regprocedure) b`)).b;
  const before = await body();
  assert.match(before, /rank is null or rank<=prior_rank then return null/);
  await d.admin.query(migration);
  assert.equal(await body(), before, '重入后函数体必须不变');
});

// ---- 确切 head（任务 5f5f6ff5，PLAN-train-authz-silent-drop-20261204）：授权了新 head 但没推送，不影响队列、组批、落地 ----
// 同认领同 PR 再授权一个新 head（不撤销旧授权，与真实 agent 先授权后推送的次序一致）。
async function authorizeNewHead(d, item, head) {
  const { gateway, token, committed } = d.db;
  const { lease_version } = await d.one(d.admin, 'select lease_version from clued_private.work_claims_v1 where claim_id=$1', [item.claim_id]);
  const key = leaseKeys.get(item.claim_id);
  committed(await workerGatewayRpc(gateway, 'clued_work_renew_v1', token, { scope: d.scope, action: 'authorize_head',
    claim_id: item.claim_id, fence: item.claim_fence, lease_version: Number(lease_version), ...(key ? { lease_key: key } : {}),
    repository: d.repository, head_sha: head, target_branch: 'main', pr_number: item.pr, idempotency_key: d.uuid() }));
}

test('Q1：授权了新 head 但没推送：成员仍在队、能成批', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await authorizeNewHead(d, item, d.sha('q1 unpushed head'));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.headSha, entry.position]), [[1787, item.head_sha, 1]], JSON.stringify(pending.queue));
  const reserved = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(reserved.state, 'forming', JSON.stringify(reserved));
});

test('Q2：授权了新 head 但没推送：续租三连不被拒', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await authorizeNewHead(d, item, d.sha('q2 unpushed head'));
  const grant = await d.command(hx, 'queue_action_acquire', { ...item, purpose: 'claim_lease_extend' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const extended = await d.command(hx, 'claim_lease_extend', { ...leaseOf(grant), minutes: 120 });
  assert.notEqual(extended.status, 'rejected', JSON.stringify(extended));
});

test('Q3：在批成员授权了新 head（没推送）不挡落地', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  const staged = await d.stage(hx, item);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  await authorizeNewHead(d, item, d.sha('q3 unpushed head'));
  await landReadyBatch(d, hx, acquired, staged);
  assert.equal(d.github.totals().mainUpdates, 1);
});

test('Q4：新 head 准入入队：同一 PR 的旧 head 行离队，只剩新 head 在队', async t => {
  const { d, joins } = await setup(t);
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  const newHead = d.sha('q4 pushed head');
  await authorizeNewHead(d, item, newHead);
  const fresh = { ...item, head_sha: newHead };
  assert.equal((await hostedVerify(d, fresh)).train_queue, 'queued');
  assert.deepEqual((await joins()).map(row => `${row.head_sha}:${row.state}`).sort(),
    [`${item.head_sha}:released`, `${newHead}:completed`].sort());
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.headSha, entry.position]), [[1787, newHead, 1]], JSON.stringify(pending.queue));
  assert.equal(JSON.stringify(pending.settled ?? []).includes(item.head_sha), false, '旧 head 不进 settled');
  const old = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.notEqual(old.state, 'forming', JSON.stringify(old));
});

test('Q5：迁移重入：同一库再执行一次 20261204120000，两个函数体不变，head_claim 不再比最新授权', async t => {
  const { d } = await setup(t);
  const migration = await readFile(new URL('../supabase/migrations/20261204120000_train_queue_exact_head_v1.sql', import.meta.url), 'utf8');
  const bodies = async () => (await d.admin.query(`select pg_get_functiondef(
    'clued_private.ci_train_head_claim_v2(clued_private.ci_train_work_v2,text)'::regprocedure) h,
    pg_get_functiondef('clued_private.ci_train_executor_enqueue_v1(text,jsonb,jsonb)'::regprocedure) e`)).rows[0];
  const before = await bodies();
  assert.equal(before.h.includes('newest<>w.head_sha'), false);
  assert.equal(before.e.includes("q.head_sha<>head and q.state='completed'"), true);
  await d.admin.query(migration);
  assert.deepEqual(await bodies(), before, '重入后函数体必须不变');
});

// 68ca9952 托管兜底 7（PLAN-train-hosted-fallback-20261205 §3.2 第 7 条）；TRAIN_HOSTED_REFUSED 的两点钉子
// （PLAN-train-node-offline-park-20261205 §2.6、§3.2 第 3 条：不看 stagingRef；有 sent/unknown 恢复记录时也收）。
// 暂存引用一批定一次：staging_prepare 可选带 stagingRef（只收两条完整引用名），记进 staging_intent；运行登记按它校验。
const HOSTED_STAGING_REF = 'refs/heads/clued-train/staging-hosted';
const NODE_STAGING_REF = 'refs/heads/clued-train/staging';
const caught = promise => promise.catch(error => ({ thrown: error.message }));
const undeterminedRows = async d => (await d.one(d.admin,
  'select count(*)::int n from clued_private.ci_train_undetermined_v1 where project_id=$1', [d.project])).n;

// 托管执行者把一个成员推到暂存并进 waiting_checks，不登记运行。stagingRef 只在给了时带：缺省批的载荷与现在逐字相同。
// refusedRef 给了时先拿它发一次 staging_prepare，留下答复给用例断言。
async function stageRouted(d, hx, item, { stagingRef = null, refusedRef = null } = {}) {
  const baseSha = d.sha('base');
  const testSha = d.sha(`hosted fallback test of ${item.head_sha}`);
  const batch = await d.command(hx, 'batch_reserve', { baseSha, members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  const handle = batchOf(batch);
  const sealed = await d.command(hx, 'batch_seal', { ...handle, testSha, treeSha: d.sha('tree'),
    steps: [{ sha: testSha, firstParent: baseSha, secondParent: item.head_sha }], checksPolicyVersion: batch.policyVersion });
  assert.equal(sealed.state, 'sealed', JSON.stringify(sealed));
  const generationRefOid = d.sha(`hosted fallback marker ${testSha}`);
  const refused = refusedRef ? await caught(d.command(hx, 'staging_prepare', { ...handle, generationRefOid, stagingRef: refusedRef })) : null;
  const prepared = await caught(d.command(hx, 'staging_prepare', { ...handle, generationRefOid, ...(stagingRef ? { stagingRef } : {}) }));
  assert.equal(prepared.stagingState, 'reserved', '暂存准备被拒：' + JSON.stringify(prepared));
  assert.equal((await d.command(hx, 'staging_send', handle)).stagingState, 'sent');
  const published = await d.command(hx, 'staging_publish', { ...handle,
    observation: { testSha, generationRefOid, evidence_digest: d.digest(`hosted fallback staging ${testSha}`) } });
  assert.equal(published.state, 'waiting_checks', JSON.stringify(published));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: batch.batchId });
  const run = ref => ({ testSha, platform: 'linux', policyVersion: batch.policyVersion, runId: 8000 + item.pr, checkName: 'fixture-linux',
    checkRunId: 18000 + item.pr, appId: 15368, actorId: 501, attempt: 1, event: 'push', ref,
    workflow: '.github/workflows/clued-required-tests.yml' });
  return { batchId: batch.batchId, baseSha, testSha, handle: batchOf(acquired), prepared, refused, run };
}

test('托管兜底 7a：staging_prepare 带托管 stagingRef 记进暂存意图；带 refs/heads/main 答 CI_COMMAND_INVALID', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  // 修前红：staging_prepare 的入参白名单没有 stagingRef，托管那一次也被 ci_input_v1 拒（CI_COMMAND_INVALID）。
  const staged = await stageRouted(d, hx, await claimed(d, 1901), { stagingRef: HOSTED_STAGING_REF, refusedRef: 'refs/heads/main' });
  assert.notEqual(staged.refused.stagingState, 'reserved', JSON.stringify(staged.refused));
  assert.match(JSON.stringify(staged.refused), /CI_COMMAND_INVALID|ci_command_invalid|22023/i, JSON.stringify(staged.refused));
  assert.equal(staged.prepared.stagingIntent?.stagingRef, HOSTED_STAGING_REF, JSON.stringify(staged.prepared));
  const read = await d.command(hx, 'batch_read', { batchId: staged.batchId });
  assert.equal(read.stagingIntent?.stagingRef, HOSTED_STAGING_REF, JSON.stringify(read.stagingIntent));
});

test('托管兜底 7b：托管批的运行登记只收 staging-hosted 引用，staging 引用被拒', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const staged = await stageRouted(d, hx, await claimed(d, 1902), { stagingRef: HOSTED_STAGING_REF });
  const wrong = await caught(d.command(hx, 'required_run_register', { ...staged.handle, run: staged.run(NODE_STAGING_REF) }));
  assert.equal(wrong.status, 'rejected', '托管批收了 staging 引用的运行：' + JSON.stringify(wrong));
  // 修前红：服务端只认 refs/heads/clued-train/staging（且修前这一批连 staging_prepare 都过不去）。
  const right = await d.command(hx, 'required_run_register', { ...staged.handle, run: staged.run(HOSTED_STAGING_REF) });
  assert.equal(right.status, 'committed', JSON.stringify(right));
});

test('托管兜底 7b′（守卫）：缺省批（不带 stagingRef）的运行登记照旧只收 staging，staging-hosted 被拒', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const staged = await stageRouted(d, hx, await claimed(d, 1903));
  assert.equal(staged.prepared.stagingIntent?.stagingRef, undefined, JSON.stringify(staged.prepared.stagingIntent));
  const wrong = await caught(d.command(hx, 'required_run_register', { ...staged.handle, run: staged.run(HOSTED_STAGING_REF) }));
  assert.equal(wrong.status, 'rejected', '缺省批收了 staging-hosted 引用的运行：' + JSON.stringify(wrong));
  const right = await d.command(hx, 'required_run_register', { ...staged.handle, run: staged.run(NODE_STAGING_REF) });
  assert.equal(right.status, 'committed', JSON.stringify(right));
});

// TRAIN_HOSTED_REFUSED：同 TRAIN_CHAIN_MISMATCH 的处理，不带 blockedMember、成员留队、不记无结论。
async function refusedCleanup(d, hx, s, staged, pr) {
  const before = await undeterminedRows(d);
  // 修前红：batch_cleanup 在 waiting_checks 下的原因白名单没有 TRAIN_HOSTED_REFUSED，答 rejected / ci_effect_unknown。
  const cleaned = await caught(d.command(hx, 'batch_cleanup', { ...staged.handle, reason: 'TRAIN_HOSTED_REFUSED' }));
  assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  const pending = await d.command(hx, 'work_pending');
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.position]), [[pr, 1]], JSON.stringify(pending.queue));
  assert.deepEqual((await s.joins()).map(entry => [entry.pr, entry.state]), [[pr, 'completed']]);
  assert.equal(await undeterminedRows(d), before, 'TRAIN_HOSTED_REFUSED 记了无结论');
}

test('托管兜底 7c：等检查的托管批发 TRAIN_HOSTED_REFUSED → invalidated、成员仍在队、不记无结论', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1904);
  const staged = await stageRouted(d, hx, item, { stagingRef: HOSTED_STAGING_REF });
  await refusedCleanup(d, hx, s, staged, item.pr);
});

test('托管兜底 7c′：TRAIN_HOSTED_REFUSED 不看 stagingRef——缺省批（推的是 staging）、有已发出（sent）的重跑恢复记录时也收', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1905);
  const staged = await stageRouted(d, hx, item);
  const run = staged.run(NODE_STAGING_REF);
  assert.equal((await d.command(hx, 'required_run_register', { ...staged.handle, run })).status, 'committed');
  const repair = { ...staged.handle, runId: run.runId, attempt: 2, actorId: 41898282, testSha: staged.testSha };
  assert.equal((await d.command(hx, 'required_run_recovery_reserve', repair)).state, 'reserved');
  const sent = await d.command(hx, 'required_run_recovery_send', repair);
  assert.equal(sent.send_authorized, true, JSON.stringify(sent));
  await refusedCleanup(d, hx, s, staged, item.pr);
});

test('托管兜底 7c″：TRAIN_HOSTED_REFUSED 在重跑恢复记录为 unknown 时也收', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1906);
  const staged = await stageRouted(d, hx, item);
  const run = staged.run(NODE_STAGING_REF);
  assert.equal((await d.command(hx, 'required_run_register', { ...staged.handle, run })).status, 'committed');
  const repair = { ...staged.handle, runId: run.runId, attempt: 2, actorId: 41898282, testSha: staged.testSha };
  assert.equal((await d.command(hx, 'required_run_recovery_reserve', repair)).state, 'reserved');
  assert.equal((await d.command(hx, 'required_run_recovery_send', repair)).send_authorized, true);
  assert.equal((await d.command(hx, 'required_run_recovery_observe', repair)).state, 'unknown');
  await refusedCleanup(d, hx, s, staged, item.pr);
});

// 规划 §3.2 第 7 条末项：作废后同成员同 base 再 batch_reserve 要成功。TRAIN_HOSTED_REFUSED 经 batch_cleanup 作废、没有落地记录，
// 迁移 20261204235000_train_batch_round_v1 的找轮函数遇到这种占用者取 round+1（PLAN-train-hosted-fallback-rework-20261205 三 A）。
test('托管兜底 7d：TRAIN_HOSTED_REFUSED 作废后同成员同 base 再 batch_reserve 成功（不是 ci_head_lease_completed）：round 2、批号不同', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1907);
  const staged = await stageRouted(d, hx, item, { stagingRef: HOSTED_STAGING_REF });
  await refusedCleanup(d, hx, s, staged, item.pr);
  const again = await d.command(hx, 'batch_reserve', { baseSha: staged.baseSha, members: membersOf(item) });
  assert.equal(again.state, 'forming', JSON.stringify(again));
  assert.equal(again.round, 2, JSON.stringify(again));
  assert.notEqual(again.batchId, staged.batchId, '重组的批号带 round，不同于作废的那批');
});
