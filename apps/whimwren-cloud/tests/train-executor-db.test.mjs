// 甲′ 服务端执行者入口与丙′ 批上限自适应的服务端事实（规划 PLAN-cicd-endstate-v3-20261130 第 2.2 节）。
// 全部走真实签名网关与真实托管入口（whimwren_work_verify_v1 的 hosted_train_command），库为隔离库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { drill, landReadyBatch, batchOf } from './merge-train-rollout-db.test.mjs';
import { leaseOf, membersOf, hostedVerify, subject, claimed, setup } from './train-executor-db-fixtures.mjs';

// ①
test('甲′ ①：托管执行者入口只收用途为“其他”的 ci-admission 托管连接，别的连接拒且换不走托管行', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  assert.equal(hx.probe.status, 'ok', JSON.stringify(hx.probe));
  const bound = () => d.one(d.admin, 'select binding_id,binding_generation::int from whimwren_private.ci_nodes_v1 where node_id=$1', [hx.id]);
  const before = await bound();
  assert.equal(before.binding_id, d.db.binding);
  // 另一条 ci-admission 在效的连接，用途不是“其他”（节点的连接就是这样）。
  const tokenHash = d.digest('resident-node purpose connection');
  // raw-binding-grants: drill (merge-train-rollout-db) builds on schedulingFixture, which calls allowRawTestBindings(admin) after applying the migrations.
  const { id: binding } = await d.one(d.admin, `insert into public.whimwren_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','resident purpose connection',$2,array['context:read'],array['*']) returning id`, [d.user, tokenHash]);
  await d.admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
    select user_id,$2,role,clock_timestamp(),granted_receipt_id,clock_timestamp(),'resident-node'
    from whimwren_private.binding_roles_v1 where binding_id=$1 and role='ci-admission' and revoked_at is null`, [d.db.binding, binding]);
  const resident = { hosted: true, tokenHash, source: hx.source };
  const failures = [];
  for (const purpose of ['resident-node', 'unspecified']) {
    await d.admin.query(`update whimwren_private.binding_roles_v1 set purpose=$2 where binding_id=$1 and role='ci-admission'`, [binding, purpose]);
    for (const action of ['role_probe', 'work_pending']) {
      const reply = await d.command(resident, action);
      if (reply.status !== 'rejected' || reply.error_code !== 'admission_binding_required')
        failures.push(`${purpose} ${action} ${JSON.stringify(reply)}`);
    }
    const after = await bound();
    if (after.binding_id !== before.binding_id || after.binding_generation !== before.binding_generation)
      failures.push(`${purpose} 用途的连接把托管行换绑到了自己名下 ${JSON.stringify(after)}`);
    await d.admin.query('update whimwren_private.ci_nodes_v1 set binding_id=$2,binding_generation=$3 where node_id=$1',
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
      where s.nspname in ('whimwren_private','public') and c.relkind in ('r','v','m','p')
        and (c.relname like 'ci_admission_mode%' or c.relname like 'ci_admission_rejudge%' or c.relname like 'ci_admission_node_duty%')
    union all
    select 'function '||p.proname from pg_proc p join pg_namespace s on s.oid=p.pronamespace
      where s.nspname in ('whimwren_private','public') and (p.proname like 'ci_admission_mode%' or p.proname like '%admission_flip%'
        or p.proname like 'ci_admission_rejudge%' or p.proname like 'ci_admission_agreement%' or p.proname like 'ci_admission_node_duty%'
        or p.proname in ('ci_admission_landed_v1','ci_admission_advance_v1','ci_admission_issued_v1','ci_admission_inquiry_v1',
          'ci_admission_void_batches_v1','ci_admission_is_hosted_v1','ci_admission_cfg_v1'))
    union all
    select 'column '||a.attrelid::regclass||'.'||a.attname from pg_attribute a
      where a.attname in ('parked_streak','agreement_reported_at','agree_heads','unclaimed','unissued_heads') and not a.attisdropped
        and a.attrelid in (select c.oid from pg_class c join pg_namespace s on s.oid=c.relnamespace where s.nspname='whimwren_private')
    order by 1`);
  assert.deepEqual(rows.map(row => row.found), [], '模式、翻转、计数类的表、函数或列仍在');
  const present = await d.one(d.admin, `select to_regclass('whimwren_private.ci_train_executor_v1') is not null executor`);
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
  assert.equal((await d.one(d.admin, `select count(*)::int n from whimwren_private.ci_train_batches_v2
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
  assert.equal((await d.one(d.admin, `select count(*)::int n from public.whimwren_audit_receipts where operation='ci_train_batch_limit'`)).n, 0);
});

test('D：批上限的表与 limited/step/read 三个函数都不存在', async t => {
  const d = await drill(t);
  const gone = await d.one(d.admin, `select to_regclass('whimwren_private.ci_train_batch_limit_v1') is null tbl,
    to_regprocedure('whimwren_private.ci_train_batch_limited_v1(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)') is null limited,
    to_regprocedure('whimwren_private.ci_train_batch_limit_step_v1(whimwren_private.ci_train_batches_v2,text)') is null step,
    to_regprocedure('whimwren_private.ci_train_batch_limit_read_v1(uuid,uuid,bigint,text)') is null read`);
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
  await d.admin.query(`update whimwren_private.ci_train_work_v2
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
// 任务 5a93b325：没取到的答 null（不是没有），与真的没有（[]）区分开。
test('V2 R1b：ci_train_settled_v1 抛错时 work_pending 仍答 ok，settled 为 null（没取到，不是没有）', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  await d.admin.query(`create or replace function whimwren_private.ci_train_settled_v1(u uuid,p uuid,repo_id bigint,branch text)
    returns jsonb language plpgsql set search_path='' as $$ begin raise exception 'settled_probe_failure'; end $$`);
  const pending = await d.command(hx, 'work_pending').catch(error => ({ thrown: error.message }));
  assert.deepEqual([pending.status, pending.settled], ['ok', null], JSON.stringify(pending));
});

// 任务 5a93b325 用例 1：合并列车的数据库命令撞语句超时（57014）。修前：exception when others 接不住 57014，整条 work_pending 抛错（500）。
// 修后：settled 单独捕获，答 null；队列与主答复照常。
test('5a93b325 ①：ci_train_settled_v1 抛 57014（语句超时）时 work_pending 仍答 ok、settled 为 null，队列照常含该成员', async t => {
  const s = await setup(t, { nodes: 0 }), { d } = s;
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1787);
  await d.admin.query(`create or replace function whimwren_private.ci_train_settled_v1(u uuid,p uuid,repo_id bigint,branch text)
    returns jsonb language plpgsql set search_path='' as $$ begin
      raise exception 'canceling statement due to statement timeout' using errcode='57014'; end $$`);
  const pending = await d.command(hx, 'work_pending').catch(error => ({ thrown: error.message }));
  assert.deepEqual([pending.status, pending.settled], ['ok', null], JSON.stringify(pending));
  assert.deepEqual(pending.queue.map(entry => [entry.pr, entry.claimId]), [[item.pr, item.claim_id]], JSON.stringify(pending.queue));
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
    checkRunId: 17000 + items[0].pr, appId: 15368, actorId: 501, attempt: 1, event: 'push', ref: 'refs/heads/whimwren-train/staging',
    workflow: '.github/workflows/whimwren-required-tests.yml' };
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
  const children = (await d.admin.query('select batch_id from whimwren_private.ci_train_batches_v2 where parent_batch_id=$1', [staged.batchId])).rows;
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

// 任务 5a93b325 锁顺序：有封条时，执行者资格核对拿共享角色锁。两条连接都拿着共享锁排在池锁后面，先拿到池锁的托管命令
// 再要排他角色锁，就与后者互等成环（40P01）。统一次序是 账户 → 角色（排他）→ 池 → 节点行。
async function sealFleet(d) {
  const grant = d.uuid();
  await d.admin.query('set session_replication_role=replica');
  try {
    await d.admin.query(`insert into whimwren_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,expires_at,
        auto_approve_id,receipt_id,granted_session_id)
      values($1,$2,$3,'fixture.seal',array['fixture'],clock_timestamp()+interval '1 day',$4,$5,'fixture')`,
    [grant, d.user, d.db.binding, d.uuid(), d.uuid()]);
    await d.admin.query(`insert into whimwren_private.fleet_accepted_v1(user_id,repository,version,archive_sha256,request_sha256,grant_id,
        receipt_id,binding_id,accepted_at,sealed_at,acceptance_sha256,source_sha256,source_commit)
      values($1,$2,'g000026',$3,$4,$5,$6,$7,clock_timestamp(),clock_timestamp(),$8,$9,$10)`,
    [d.user, d.repository, d.digest('lock archive'), d.digest('lock request'), grant, d.uuid(), d.db.binding,
      d.digest('lock acceptance'), d.digest('lock source'), d.sha('lock commit')]);
  } finally { await d.admin.query('set session_replication_role=origin'); }
  assert.equal((await d.admin.query('select 1 from whimwren_private.fleet_seals_v1($1)', [d.user])).rowCount, 1, '封条在效');
}

// 第三条连接占着池锁，依次放 first、second 进来并等到各自在等锁，再放开池锁；返回两者的结果或错误。
async function collide(d, first, second) {
  const holder = await d.db.connect();
  const settle = promise => promise.then(value => ({ value }), error => ({ error: `${error.code} ${error.message}` }));
  const waiting = async (client, label) => {
    let seen = false;
    for (let i = 0; i < 2000 && !seen; i++) seen = (await d.one(d.admin,
      'select exists(select 1 from pg_locks where pid=$1 and not granted) v', [client.processID])).v;
    assert.ok(seen, `${label}在等锁`);
  };
  await holder.query('begin');
  let one, two;
  try {
    await holder.query('select whimwren_private.ci_policy_v1($1,$2)', [d.user, d.project]);
    one = settle(first.run());
    await waiting(first.client, '先到的一方');
    two = settle(second.run());
    await waiting(second.client, '后到的一方');
  } finally { await holder.query('rollback'); }
  return [await one, await two];
}

// 普通准入核验（另一条连接）：先账户锁，再共享角色锁，再等池锁入队。
async function admission(d, pr) {
  const item = await subject(d, pr), client = await d.db.connect('anon');
  const at = { pr_ref: `${d.repository}#${pr}`, head_sha: item.head_sha, base_sha: d.sha('base'), target_branch: 'main' };
  await d.legacy({ tokenHash: d.db.token }, { action: 'resolve_pr_claim', ...at, read_only: false });
  return { client, run: async () => (await d.one(client, 'select public.whimwren_work_verify_v1($1,$2) value',
    [d.db.token, { scope: d.scope, claim_id: item.claim_id, ...at }])).value };
}
const queued = result => assert.deepEqual([result.error, result.value?.verdict, result.value?.train_queue],
  [undefined, 'ADMITTED', 'queued'], JSON.stringify(result));

test('锁顺序：托管列车命令与普通准入核验同时排在池锁后面，两边都成功、不死锁', async t => {
  const { d } = await setup(t, { nodes: 0 });
  const hx = await d.hostedExecutor();
  await sealFleet(d);
  const [read, verified] = await collide(d, { client: d.anon, run: () => d.command(hx, 'work_pending') }, await admission(d, 1794));
  assert.equal(read.error, undefined, JSON.stringify(read));
  assert.ok(Array.isArray(read.value.queue), JSON.stringify(read));
  queued(verified);
});

test('锁顺序：会拿账户锁的托管命令（延长认领）与普通准入核验对撞，两边都成功、不死锁', async t => {
  const { d } = await setup(t, { nodes: 0 });
  const hx = await d.hostedExecutor();
  const item = await claimed(d, 1795);
  await sealFleet(d);
  const grant = await d.command(hx, 'queue_action_acquire', { ...item, purpose: 'claim_lease_extend' });
  assert.equal(grant.status, 'leased', JSON.stringify(grant));
  const [extended, verified] = await collide(d, { client: d.anon,
    run: () => d.command(hx, 'claim_lease_extend', { ...leaseOf(grant), minutes: 120 }) }, await admission(d, 1796));
  assert.equal(extended.error, undefined, JSON.stringify(extended));
  assert.notEqual(extended.value.status, 'rejected', JSON.stringify(extended));
  queued(verified);
});

test('锁顺序：节点网关命令与托管列车命令对撞，两边都成功、不死锁', async t => {
  const { d, nodes: [node] } = await setup(t);
  const hx = await d.hostedExecutor();
  await sealFleet(d);
  const [viaNode, hosted] = await collide(d, { client: d.transport, run: () => d.command(node, 'work_pending') },
    { client: d.anon, run: () => d.command(hx, 'work_pending') });
  assert.equal(viaNode.error, undefined, JSON.stringify(viaNode));
  assert.equal(hosted.error, undefined, JSON.stringify(hosted));
  assert.ok(Array.isArray(hosted.value.queue), JSON.stringify(hosted));
});
