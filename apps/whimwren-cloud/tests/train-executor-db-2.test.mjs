// 拆自 train-executor-db.test.mjs（任务 09841669 PR-E）：用例原样搬来，共用夹具在 train-executor-db-fixtures.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import { drill, probe, landReadyBatch, batchOf } from './merge-train-rollout-db.test.mjs';
import { limits } from './ci-scheduling-stage1-fixture.mjs';
import { workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';
import { membersOf, hostedVerify, subject, claimed, setup, LIVE_REPOSITORY, LIVE_REPOSITORY_ID, production } from './train-executor-db-fixtures.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';

// 要落地的成员各用自己的任务与认领：落地后 claim_adopt 结清的是该成员自己的认领。
// 一个没有 PR 绑定、没有头授权/准入行的认领：给激活用例自建“老认领”形状用。
async function claimUnbound(d, pr) {
  const { gateway, token, committed } = d.db;
  const task = committed(await workerGatewayRpc(gateway, 'whimwren_record_mutate', token, { operation: 'create', record_type: 'task',
    record_schema_version: 1, lifecycle_status: 'active', scope: d.scope, idempotency_key: d.uuid(), authority: 'observed',
    confidence_reason: 'synthetic train executor activation fixture', source_refs: [], source_unavailable_reason: 'fixture',
    mutation: { title: `Train executor activation fixture ${pr}`, content: 'Synthetic database fixture only.',
      type_fields: { execution_bucket: 'next' }, relations: {} } })).target_refs[0].id;
  const result = committed(await workerGatewayRpc(gateway, 'whimwren_work_claim_v1', token, { scope: d.scope, idempotency_key: d.uuid(),
    task_id: task, write_set: [`work/train-executor-activation/${pr}/**`], holder_session_ref: `train-executor-activation-${pr}` }));
  const { execution_epoch: epoch } = await d.one(d.admin, 'select execution_epoch from whimwren_private.work_claims_v1 where claim_id=$1',
    [result.claim.claim_id]);
  return { task, result, claim_id: result.claim.claim_id, fence: Number(result.claim.fence),
    lease_version: Number(result.claim.lease_version), lease_key: result.lease_key, receipt_id: result.receipt_id,
    execution_epoch: Number(epoch) };
}

test('D：配置里的 batch_max 不决定批上限，写 3 仍答 5', async t => {
  const s = await setup(t), { d } = s, [a] = s.nodes;
  await d.admin.query(`update whimwren_private.ci_quota_counters_v1 set policy=jsonb_set(policy,'{merge_train_v2,batch_max}','3')
    where project_id=$1 and row_kind='pool_policy'`, [d.project]);
  assert.equal((await d.command(a, 'work_pending')).batch_max, 5);
});

test('H1：一个合格节点都没有、执行开关未启用，托管执行者从入队到批落地全程走通，落地后批上限仍为 5', async t => {
  const { d } = await setup(t, { nodes: 0, activateExecution: false });
  const policy = () => d.one(d.admin, 'select activated_at is not null active from whimwren_private.work_claim_execution_policy_v1');
  assert.equal((await policy()).active, false);
  assert.equal((await d.one(d.admin, `select count(*)::int n from whimwren_private.ci_nodes_v1 x where x.project_id=$1
    and whimwren_private.ci_node_ready_v1(x)`, [d.project])).n, 0, '本例要的是零个合格节点');
  const hx = await d.hostedExecutor();
  assert.deepEqual([hx.probe.status, hx.probe.on_duty, hx.probe.stop_scope, hx.probe.atomic_landing_qualification_ref !== null],
    ['ok', true, 'none', true], JSON.stringify(hx.probe));
  assert.equal((await policy()).active, true, '零节点时执行开关没人启用');
  assert.equal((await d.one(d.admin, 'select node_id from whimwren_private.ci_train_executor_v1 where project_id=$1', [d.project])).node_id, hx.id);
  assert.equal((await d.one(d.admin, 'select whimwren_private.ci_node_ready_v1(x) ready from whimwren_private.ci_nodes_v1 x where node_id=$1',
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
  const executor = await d.one(d.admin, 'select node_id from whimwren_private.ci_train_executor_v1 where project_id=$1', [d.project]);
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
  const revoke = item => d.admin.query(`update whimwren_private.work_claim_head_authorizations_v1 set revoked_at=clock_timestamp()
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
// 客户端据此在 waiting_checks 清批（scripts/ci/whimwren-train-hosted.test.mjs 的 C11）。
test('H7b：waiting_checks 里一个成员被撤回准入：非豁免命令拒 ci_work_lease_stale，batch_cleanup 放行，被撤回的出队列、另一个可重新成团', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  // 各自独立认领（夹具主认领是共享的：两个成员共用一条认领只会有一个原生条目）。
  const gone = await claimed(d, 1787), kept = await claimed(d, 1788);
  const staged = await d.stage(hx, [gone, kept]);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  assert.deepEqual(staged.members.map(member => member.pr), [1787, 1788]);
  const revoked = await d.admin.query(`update whimwren_private.work_claim_head_authorizations_v1 set revoked_at=clock_timestamp()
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
  const view = await d.db.native('whimwren_ci_nodes_v1', { project_id: d.project });
  const issue = await d.db.native('whimwren_ci_pool_confirmation_issue_v1', { project_id: d.project, base_version: view.pool.version,
    repository: { id: d.repositoryId, name: d.repository }, limits: limits(50), accepted_ref: 'fixture-pool-reapply' });
  assert.equal(issue.status, 'issued', JSON.stringify(issue));
  d.db.committed(await d.db.native('whimwren_ci_pool_apply_v1', { confirmation_token: issue.confirmation_token, view_digest: issue.view_digest }));
  const { policy, routed } = await d.one(d.admin, `select policy,whimwren_private.ci_train_route_v2(user_id,'project:'||project_id) routed
    from whimwren_private.ci_quota_counters_v1 where project_id=$1 and row_kind='pool_policy'`, [d.project]);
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
  const policy = () => d.one(d.admin, 'select activated_at is not null active,qualification_commit from whimwren_private.work_claim_execution_policy_v1');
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
  const release = d.db.committed(await workerGatewayRpc(d.db.gateway, 'whimwren_work_release_v1', d.db.token, {
    scope: d.scope, claim_id: claim.claim_id, fence: claim.fence,
    ...(claim.lease_key ? { lease_key: claim.lease_key } : {}),
    outcome: 'completed', evidence_ref: 'receipt:' + claim.receipt_id,
  }));
  assert.equal(release.claim.status, 'RELEASED', JSON.stringify(release));
  await d.admin.query(`update whimwren_private.work_claims_v1 set lease_key_required=true,
    admitted_heads=array[$2::text] where claim_id=$1`, [claim.claim_id, 'c'.repeat(40)]);
  const seen = await probe(d, node);
  assert.deepEqual([seen.on_duty, seen.stop_scope, seen.execution_start_error], [true, 'none', null], JSON.stringify(seen));
  assert.equal((await d.one(d.admin, 'select activated_at is not null active from whimwren_private.work_claim_execution_policy_v1')).active, true);
  assert.deepEqual(await d.one(d.admin, `select lease_key_required, execution_handover_pending,
    (select count(*)::int from whimwren_private.work_claim_revocation_outbox_v1 o where o.claim_id=$1) outbox,
    (select completed_at is not null from whimwren_private.work_claim_activation_drains_v1 x where x.claim_id=$1) drain_done
    from whimwren_private.work_claims_v1 where claim_id=$1`, [claim.claim_id]),
    { lease_key_required: true, execution_handover_pending: false, outbox: 0, drain_done: true });
});

test('活认领的未映射目标照旧拒开启；已映射的活认领照旧开启，交接不再挂起排空', async t => {
  const d = await drill(t, { activateExecution: false });
  const node = await d.addNode('active-unmapped-node');
  await d.enableV2();
  const claim = await claimUnbound(d, 1902);
  const head = 'd'.repeat(40);
  await d.admin.query(`update whimwren_private.work_claims_v1 set lease_key_required=true,
    admitted_heads=array[$2::text] where claim_id=$1`, [claim.claim_id, head]);
  let seen = await probe(d, node);
  assert.deepEqual([seen.on_duty, seen.stop_scope, seen.execution_start_error],
    [false, 'fleet', 'work_claim_activation_legacy_target_unmapped'], JSON.stringify(seen));
  assert.equal((await d.one(d.admin, 'select activated_at is not null active from whimwren_private.work_claim_execution_policy_v1')).active, false);
  d.db.committed(await workerGatewayRpc(d.db.gateway, 'whimwren_work_renew_v1', d.db.token, {
    scope: d.scope, action: 'authorize_head', claim_id: claim.claim_id, fence: claim.fence,
    lease_version: claim.lease_version, ...(claim.lease_key ? { lease_key: claim.lease_key } : {}),
    repository: d.repository, head_sha: head, target_branch: 'main', pr_number: 1902, idempotency_key: d.uuid(),
  }));
  seen = await probe(d, node);
  assert.deepEqual([seen.on_duty, seen.stop_scope, seen.execution_start_error], [true, 'none', null], JSON.stringify(seen));
  assert.equal((await d.one(d.admin, 'select activated_at is not null active from whimwren_private.work_claim_execution_policy_v1')).active, true);
  const state = await d.one(d.admin, `select lease_key_required, execution_handover_pending,
    (select count(*)::int from whimwren_private.work_claim_revocation_outbox_v1 o where o.claim_id=$1) outbox
    from whimwren_private.work_claims_v1 where claim_id=$1`, [claim.claim_id]);
  assert.equal(state.lease_key_required, true);
  // f6c8dcd7：交接当场发钥匙，capture 不再写撤销待办，激活排空随即收尾并清 pending（与上一条用例的写法一致）。
  assert.equal(state.execution_handover_pending, false);
  assert.equal(state.outbox, 0, JSON.stringify(state));
});

test('/status 的资格段带服务端登记的 profile_sha256 与 verified_at，节点据此判断要不要补报资格', async t => {
  const { d, nodes: [a] } = await setup(t);
  const facts = await d.one(d.admin, `select profile_sha256,floor(extract(epoch from qualification_verified_at)*1000)::float8 verified_at
    from whimwren_private.ci_nodes_v1 where node_id=$1`, [a.id]);
  assert.match(facts.profile_sha256, /^[0-9a-f]{64}$/);
  assert.ok(facts.verified_at > 0, JSON.stringify(facts));
  const { value: status } = await d.one(d.transport, 'select public.whimwren_ci_node_trust_v1($1,$2) value', [a.tokenHash, a.id]);
  assert.deepEqual([status.qualification.profile_sha256, status.qualification.verified_at], [facts.profile_sha256, facts.verified_at],
    JSON.stringify(status.qualification));
});

// 庚′ 尾段（PLAN-s6v3-geng-tail-20261201 §1、§5）：一拍经托管连接、whimwren_work_verify_v1 的两个新 action 给 S 上的运行记账，
// 判定次序照托管执行者入口（ci-admission、未撤销、用途“其他”），但不看列车路由：路由未配置时照记。
const FLAKY_EVENT = Object.freeze({ kind: 'flaky', suite: 'ci-suites', file: 'scripts/ci/flaky-fixture.test.mjs',
  path: ['a flaky case'], fingerprint: '0123456789abcdef' });

const FLAKY_EXECUTOR = 'whimwren_private.ci_flaky_executor_v1(text,jsonb)';

// 托管连接（夹具主连接）调用；入口抛错也作答复看，修前的红就是它。
const flakyCall = (d, input) => d.legacy({ tokenHash: d.db.token }, input).catch(error => ({ error: String(error?.message ?? error) }));

const flakyRecord = (source, at, events = [FLAKY_EVENT]) => ({ action: 'ci_flaky_record', source, at, events });

// 尝试开始时间取库的时钟（days 天前）。
const flakyAt = async (d, days = 0) => (await d.one(d.admin,
  `select to_json(clock_timestamp()-make_interval(days=>$1))#>>'{}' v`, [days])).v;

async function flakyRows(d) {
  const runs = (await d.admin.query('select source from whimwren_private.ci_flaky_runs_v1 order by source')).rows.map(row => row.source);
  const { n } = await d.one(d.admin, 'select count(*)::int n from whimwren_private.ci_flaky_events_v1');
  return { runs, events: n };
}

// A、C
test('庚′ A＋C：托管连接经 whimwren_work_verify_v1 记一次运行：首次 recorded、同 source 再记 replayed；pending 只回还没记的 source', async t => {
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
    await d.admin.query(`update whimwren_private.binding_roles_v1 set purpose=$2 where binding_id=$1 and role='ci-admission'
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
  for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway']) {
    const { f } = await d.one(d.admin, `select has_function_privilege($1,$2,'EXECUTE') f`, [role, FLAKY_EXECUTOR]);
    assert.equal(f, false, `${role} 能执行 ${FLAKY_EXECUTOR}`);
    const client = await d.db.connect(role);
    await assert.rejects(() => client.query('select whimwren_private.ci_flaky_executor_v1($1,$2)',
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
  const { value } = await d.one(d.anon, 'select public.whimwren_ci_flaky_quarantine_v1() value');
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

test('自建 T1：生产形状下托管执行者首次到达，服务端自建仓库登记、池策略与路由键，探测答 ok', async t => {
  const p = await production(t), { db } = p;
  const probe = await p.command('role_probe');
  assert.equal(probe.status, 'ok', JSON.stringify(probe));
  assert.deepEqual([probe.protocol_version, probe.tenant_id, probe.project_id, /^[0-9a-f-]{36}$/.test(probe.node_id ?? ''),
    /^[0-9a-f-]{36}$/.test(probe.atomic_landing_qualification_ref ?? '')], [2, db.user, db.project, true, true], JSON.stringify(probe));
  const { rows: registrations } = await db.admin.query(`select user_id,project_id,repository_id::float8 repository_id,repository_name,
    accepted_ref,receipt_id from whimwren_private.ci_quota_counters_v1 where row_kind='repo_registration'`);
  assert.equal(registrations.length, 1, JSON.stringify(registrations));
  const [registration] = registrations;
  assert.deepEqual([registration.user_id, registration.project_id, registration.repository_id, registration.repository_name,
    registration.accepted_ref], [db.user, db.project, LIVE_REPOSITORY_ID, LIVE_REPOSITORY, `hosted-executor:${db.binding}`]);
  const receipt = await p.one('select user_id,context_key,operation,object_id from public.whimwren_audit_receipts where id=$1',
    [registration.receipt_id]);
  assert.deepEqual(receipt, { user_id: db.user, context_key: p.scope, operation: 'ci_repository_register', object_id: String(LIVE_REPOSITORY_ID) });
  const { rows: pools } = await db.admin.query(`select project_id,policy,whimwren_private.ci_train_route_v2(user_id,'project:'||project_id) routed
    from whimwren_private.ci_quota_counters_v1 where row_kind='pool_policy'`);
  assert.equal(pools.length, 1, JSON.stringify(pools));
  assert.deepEqual([pools[0].project_id, pools[0].routed, pools[0].policy.mode], [db.project, true, 'prepared']);
  assert.deepEqual(pools[0].policy.merge_train_v2, { source_manifest_sha256: p.source.manifest, source_commit: p.source.commit,
    policy_version: 'merge-train-v2/1', stop_scope: 'none' });
  assert.deepEqual(await p.one('select user_id,project_id,node_id from whimwren_private.ci_train_executor_v1'),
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
  assert.equal((await p.one(`select policy->>'mode' mode from whimwren_private.ci_quota_counters_v1 where row_kind='pool_policy'`)).mode, 'prepared');
});

// 独立审核门批3（任务 22c5a0ff，迁移 20270101140000）：成员复核重查审核 verdict。
// 回执、门开关与 waiver 直接写表（同 H7 撤授权的夹具手法）；入队证据由服务端在
// hostedVerify 的入队里记录，测试只读它断言。
async function reviewFixture(d) {
  await allowRawTestBindings(d.admin);
  const reviewer = (await d.admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','review-gate-reviewer',$2,array['context:read','context:write'],array['*']) returning id`,
    [d.user, d.digest('review gate reviewer token')])).rows[0].id;
  const setGate = mode => d.admin.query(`insert into whimwren_private.independent_review_gate_settings_v1(user_id,mode,version,updated_at,receipt_id)
    values($1,$2,1,clock_timestamp(),$3) on conflict (user_id) do update set mode=excluded.mode,
      version=whimwren_private.independent_review_gate_settings_v1.version+1,
      updated_at=excluded.updated_at,receipt_id=excluded.receipt_id`, [d.user, mode, d.uuid()]);
  const receipt = async (item, verdict) => (await d.admin.query(`insert into whimwren_private.work_review_receipts_v1
      (user_id,claim_id,task_id,repository,pr_number,head_sha,base_ref,reviewer_binding_id,verdict,findings_summary,checked,idempotency_key)
    values($1,$2,(select task_id from whimwren_private.work_claims_v1 where claim_id=$2),$3,$4,$5,'main',$6,$7,$8,
      array['diff_read','completion_criteria','tests_evidence'],$9) returning receipt_seq`,
    [d.user, item.claim_id, d.repository, item.pr, item.head_sha, reviewer, verdict, 'x'.repeat(220), d.uuid()])).rows[0].receipt_seq;
  const voidReceipt = seq => d.admin.query(`update whimwren_private.work_review_receipts_v1
    set voided_at=clock_timestamp(),void_reason='fixture void' where receipt_seq=$1`, [seq]);
  const evidence = async item => (await d.admin.query(`select queue_settlement->'independent_review' ev
    from whimwren_private.ci_train_work_v2 where project_id=$1 and action='merge_queue_join' and pr=$2`,
    [d.project, item.pr])).rows[0].ev;
  const waive = async item => {
    await d.admin.query('set session_replication_role=replica');
    try {
      await d.admin.query(`insert into whimwren_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,max_uses,uses,granted_at,expires_at,request_id,auto_approve_id,receipt_id,granted_session_id)
        values($1,$2,$3,'repo.independent_review_waiver',array[$4],1,1,clock_timestamp(),clock_timestamp()+interval '1 hour',$5,$6,$7,'fixture')`,
        [d.uuid(), d.user, d.db.binding, `repo:${d.repository}/${item.head_sha}`, d.uuid(), d.uuid(), d.uuid()]);
    } finally { await d.admin.query('set session_replication_role=origin'); }
  };
  const cleanup = async (hx, batch) => {
    const cleaned = await d.command(hx, 'batch_cleanup',
      { ...batchOf(batch), reason: 'PR_NOT_OPEN_OR_CHANGED', observedBaseSha: d.sha('base') });
    assert.equal(cleaned.state, 'invalidated', JSON.stringify(cleaned));
  };
  return { setGate, receipt, voidReceipt, evidence, waive, cleanup };
}

test('H7c：审核门 enforce 时准入绿后改判 fail 挡 batch_reserve 并给出原因；作废 fail、准入侧满足形、waiver 各自放行', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const r = await reviewFixture(d);
  await r.setGate('enforce');
  // 准入时有 pass 回执，入队行记下 passed 证据。
  const item = await subject(d, 1787);
  await r.receipt(item, 'pass');
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const recorded = await r.evidence(item);
  assert.deepEqual([recorded.gate, recorded.verdict], ['enforce', 'passed'], JSON.stringify(recorded));
  // 准入绿后同一审核者改判 fail：组不了批，拒绝带审核原因。
  const fail = await r.receipt(item, 'fail');
  const refused = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.deepEqual([refused.status, refused.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(refused));
  assert.deepEqual([refused.independent_review_block.pr, refused.independent_review_block.verdict,
    refused.independent_review_block.recorded_verdict, refused.independent_review_block.reason],
    [1787, 'failed', 'passed', 'independent_review_failed'], JSON.stringify(refused));
  // 作废 fail 回到记录时的 passed：照常组批。
  await r.voidReceipt(fail);
  const batch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(batch.state, 'forming', JSON.stringify(batch));
  await r.cleanup(hx, batch);
  // 准入侧满足形（机械豁免/carry/waiver 服务端复现不了）：入队时 verdict 就是 required 且没变，不挡。
  const mech = await subject(d, 1788);
  assert.equal((await hostedVerify(d, mech)).train_queue, 'queued');
  assert.equal((await r.evidence(mech)).verdict, 'required');
  const mechBatch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(mech) });
  assert.equal(mechBatch.state, 'forming', JSON.stringify(mechBatch));
  await r.cleanup(hx, mechBatch);
  // 记录之后新发的 waiver 是挡住之后的出路：pass 记录后改判 fail 被挡，waiver 后放行。
  const waived = await subject(d, 1789);
  await r.receipt(waived, 'pass');
  assert.equal((await hostedVerify(d, waived)).train_queue, 'queued');
  await r.receipt(waived, 'fail');
  const refusedWaived = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(waived) });
  assert.equal(refusedWaived.independent_review_block?.verdict, 'failed', JSON.stringify(refusedWaived));
  await r.waive(waived);
  const waivedBatch = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(waived) });
  assert.equal(waivedBatch.state, 'forming', JSON.stringify(waivedBatch));
  await r.cleanup(hx, waivedBatch);
  assert.equal(d.github.totals().mainUpdates, 0);
  // 迁移重入是 no-op：同一文件再执行一遍，成员复核照常放行已作废 fail 的成员。
  const sql = await (await import('node:fs/promises')).readFile(
    new URL('../supabase/migrations/20270101140000_independent_review_train_recheck_v1.sql', import.meta.url), 'utf8');
  await d.admin.query(sql);
  const again = await d.command(hx, 'batch_reserve', { baseSha: d.sha('base'), members: membersOf(item) });
  assert.equal(again.state, 'forming', JSON.stringify(again));
  await r.cleanup(hx, again);
});

test('H7d：审核门 enforce 时 pass 在封批后被作废，landing_prepare 被挡并给出原因；切到 warn 不挡', async t => {
  const { d } = await setup(t);
  const hx = await d.hostedExecutor();
  const r = await reviewFixture(d);
  await r.setGate('enforce');
  const item = await subject(d, 1788);
  const pass = await r.receipt(item, 'pass');
  assert.equal((await hostedVerify(d, item)).train_queue, 'queued');
  const staged = await d.stage(hx, item);
  assert.equal(staged.state, 'waiting_checks', JSON.stringify(staged));
  const acquired = await d.command(hx, 'batch_acquire', { batchId: staged.batchId });
  const prepare = () => d.command(hx, 'landing_prepare', { ...batchOf(acquired), generationRefOid: staged.generationRefOid,
    successorRefOid: d.sha('h7d landed'), evidence_digest: d.digest('h7d evidence'),
    requiredRunsSha256: staged.requiredRunsSha256 });
  await r.voidReceipt(pass);
  const refused = await prepare();
  assert.deepEqual([refused.status, refused.error_code], ['rejected', 'ci_work_lease_stale'], JSON.stringify(refused));
  assert.deepEqual([refused.independent_review_block.pr, refused.independent_review_block.verdict,
    refused.independent_review_block.recorded_verdict, refused.independent_review_block.reason],
    [1788, 'required', 'passed', 'independent_review_required'], JSON.stringify(refused));
  assert.equal(d.github.totals().mainUpdates, 0);
  // warn 只提醒不挡：同一批同一成员，落地准备放行。
  await r.setGate('warn');
  const warned = await prepare();
  assert.equal(warned.state, 'reserved', JSON.stringify(warned));
});
