// 合并排队页终态视图的服务端事实（任务 68ca9952，PLAN-merge-queue-endstate-20261204 §4.2 PR-B）：
// 列车一拍报告 beat_report 走托管执行者同一入口、同一鉴权；clued_merge_train_view_v1 只给 authenticated，
// 在班合格节点 N 只数在班节点，托管执行者那一行不进节点列表。全部走真实托管入口（clued_work_verify_v1），库为隔离库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { drill } from './merge-train-rollout-db.test.mjs';

async function setup(t) {
  const d = await drill(t);
  await d.enableV2();
  return d;
}

// 报告不带时刻：服务端以收到时的时钟记 at。
const report = overrides => ({
  outcome: 'ok', visibility: 'private',
  placement: { admission: 'hosted', trainBeat: 'hosted', boarding: 'node', required: 'node', targeted: { overflow: 'node', reason: null } },
  runners: { online: [], qualified: [] }, runners_reason: null, hosted_refused: false, park: null, ...overrides,
});
const view = d => d.db.native('clued_merge_train_view_v1', {});
const beatRows = async d => (await d.admin.query('select repository_id::int,target_branch,outcome,visibility from clued_private.ci_train_beat_v1 where user_id=$1',
  [d.user])).rows;

test('beat_report 只收托管连接：用途不是“其他”的 ci-admission 连接被拒、不写报告；托管连接写一行并出现在视图里', async t => {
  const d = await setup(t);
  const hx = await d.hostedExecutor();
  assert.equal(hx.probe.status, 'ok', JSON.stringify(hx.probe));
  // 节点用途的同角色连接：与 train-executor-db ① 同一造法。
  const tokenHash = d.digest('resident-node purpose connection for beat report');
  // raw-binding-grants: drill (merge-train-rollout-db) builds on schedulingFixture, which calls allowRawTestBindings(admin) after applying the migrations.
  const { id: binding } = await d.one(d.admin, `insert into public.clued_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','resident purpose connection',$2,array['context:read'],array['*']) returning id`, [d.user, tokenHash]);
  await d.admin.query(`insert into clued_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
    select user_id,$2,role,clock_timestamp(),granted_receipt_id,clock_timestamp(),'resident-node'
    from clued_private.binding_roles_v1 where binding_id=$1 and role='ci-admission' and revoked_at is null`, [d.db.binding, binding]);
  const refused = await d.command({ hosted: true, tokenHash, source: hx.source }, 'beat_report', { report: report() });
  assert.deepEqual([refused.status, refused.error_code], ['rejected', 'admission_binding_required'], JSON.stringify(refused));
  assert.deepEqual(await beatRows(d), []);

  const accepted = await d.command(hx, 'beat_report', { report: report({ outcome: 'TRAIN_SOURCE_UNREADABLE', park: 'hostedStandby' }) });
  assert.equal(accepted.status, 'ok', JSON.stringify(accepted));
  assert.deepEqual(await beatRows(d), [{ repository_id: d.repositoryId, target_branch: 'main', outcome: 'TRAIN_SOURCE_UNREADABLE', visibility: 'private' }]);
  const seen = await view(d);
  assert.equal(seen.status, 'ok', JSON.stringify(seen));
  const [train] = seen.trains;
  assert.deepEqual([train.repository, train.target_branch, train.beat.outcome, train.beat.park, train.beat.visibility, train.beat.hosted_refused],
    [d.repository, 'main', 'TRAIN_SOURCE_UNREADABLE', 'hostedStandby', 'private', false]);
  // 报告的形状不对就拒，不写半行。
  await assert.rejects(d.command(hx, 'beat_report', { report: report({ visibility: 'secret' }) }), /ci_train_beat_report_invalid/);
});

test('在班合格节点 N：待批准与摘牌节点即使报了合格 runner 也不计入，节点行写各自的在班状态', async t => {
  const d = await setup(t);
  await d.addNode('on-shift');
  const pending = await d.addNode('not-installed');
  const delisted = await d.addNode('delisted');
  await d.admin.query(`update clued_private.ci_nodes_v1 set state='pending' where node_id=$1`, [pending.id]);
  await d.admin.query(`insert into clued_private.fleet_maintenance_v1(node_id,user_id,binding_generation,operation_id,state,method)
    select node_id,user_id,binding_generation,$2,'delisted','reinstall' from clued_private.ci_nodes_v1 where node_id=$1`,
  [delisted.id, d.uuid()]);
  const hx = await d.hostedExecutor();
  const fleet = Object.fromEntries((hx.probe.fleet ?? []).map(node => [node.name, node.in_shift]));
  assert.deepEqual(fleet, { 'delisted': false, 'not-installed': false, 'on-shift': true }, JSON.stringify(hx.probe.fleet));
  const qualified = ['on-shift', 'not-installed', 'delisted'].map(node => ({ name: `runner-${node}`, node, groups: ['linux', 'linux_docker', 'windows'] }));
  const reply = await d.command(hx, 'beat_report', { report: report({ runners: { online: qualified.map(each => each.name), qualified } }) });
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  const seen = await view(d);
  assert.equal(seen.qualified_nodes, 1, JSON.stringify(seen));
  const rows = Object.fromEntries(seen.nodes.map(node => [node.name, [node.status, node.qualified]]));
  assert.deepEqual(rows, { 'on-shift': ['in_shift', true], 'not-installed': ['not_installed', false], 'delisted': ['delisted', false] });
});

test('视图只授权 authenticated，节点列表里没有托管执行者那一行', async t => {
  const d = await setup(t);
  await d.addNode('desk');
  const hx = await d.hostedExecutor();
  const executor = await d.one(d.admin, 'select name from clued_private.ci_nodes_v1 where node_id=$1', [hx.id]);
  assert.equal(executor.name, 'hosted-train-executor');
  const seen = await view(d);
  assert.deepEqual(seen.nodes.map(node => node.name), ['desk']);
  const grants = await d.one(d.admin, `select
    has_function_privilege('authenticated','public.clued_merge_train_view_v1(jsonb)','execute') authenticated,
    has_function_privilege('anon','public.clued_merge_train_view_v1(jsonb)','execute') anon,
    has_function_privilege('service_role','public.clued_merge_train_view_v1(jsonb)','execute') service_role,
    has_function_privilege('clued_worker_gateway','public.clued_merge_train_view_v1(jsonb)','execute') gateway`);
  assert.deepEqual(grants, { authenticated: true, anon: false, service_role: false, gateway: false });
  await assert.rejects(d.db.native('clued_merge_train_view_v1', { project_id: d.project }), /merge_train_view_input_invalid/);
});

// 独审返修 1：在班口径只有设计 1.5 的三条（active、有 qualification_source、维护不在 delisted/repair）。qualification_status 在换绑、
// 续连接时被重置成 unverified（M/20261118010000、M/20261119033000），不进口径：这样的节点照算在班、计入 N。
test('换绑或续连接后 qualification_status 为 unverified 的 active 节点照算在班并计入 N', async t => {
  const d = await setup(t);
  const node = await d.addNode('renewed');
  await d.admin.query(`update clued_private.ci_nodes_v1 set qualification_status='unverified',qualification_verified_at=null
    where node_id=$1 and qualification_source is not null and state='active'`, [node.id]);
  const hx = await d.hostedExecutor();
  assert.deepEqual((hx.probe.fleet ?? []).map(each => [each.name, each.status, each.in_shift]), [['renewed', 'in_shift', true]],
    JSON.stringify(hx.probe.fleet));
  const qualified = [{ name: 'runner-renewed', node: 'renewed', groups: ['linux', 'linux_docker', 'windows'] }];
  const reply = await d.command(hx, 'beat_report', { report: report({ runners: { online: ['runner-renewed'], qualified } }) });
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  const seen = await view(d);
  assert.equal(seen.qualified_nodes, 1, JSON.stringify(seen));
  assert.deepEqual(seen.nodes.map(each => [each.name, each.status, each.qualified]), [['renewed', 'in_shift', true]]);
});

// 任务 02bdc70a（PLAN-merge-queue-generation-20261204 §2.2）：节点代号只取通用包代号，即派活、接班用的同一判定
// clued_private.fleet_node_package_v1 的 version。本机升级计数（ci_node_queue_view_v1.view.node.generation，重装归 1）
// 不是代号；交付证据按 node_id 覆盖写，上一次登记留下的那行不属于当前登记，也不算。
test('节点代号取通用包代号：不用本机计数、不用旧登记的交付证据', async t => {
  const d = await setup(t);
  const desk = await d.addNode('desk');
  const stranger = await d.addNode('stranger');
  const s36 = d.digest('fleet package g000036 source');
  const report = (node, source) => d.admin.query('update clued_private.ci_node_liveness_v1 set reported_source_sha256=$2 where node_id=$1',
    [node, source]);
  await report(desk.id, s36);
  await report(stranger.id, d.digest('source of no sealed package'));
  // 已封存的 g000036，Source 与 desk 心跳报的一致。接受与封存各有自己的门和测试（fleet-delivery-release-db），
  // 这里只要结果行：外键指向的批准与回执不造，写入时关掉外键触发器（同 train-executor-db 的 seal）。
  const grant = d.uuid();
  await d.admin.query('set session_replication_role=replica');
  try {
    await d.admin.query(`insert into clued_private.owner_grants_v1(id,user_id,grantee_binding_id,action,resources,expires_at,
        auto_approve_id,receipt_id,granted_session_id)
      values($1,$2,$3,'fixture.seal',array['fixture'],clock_timestamp()+interval '1 day',$4,$5,'fixture')`,
    [grant, d.user, d.db.binding, d.uuid(), d.uuid()]);
    await d.admin.query(`insert into clued_private.fleet_accepted_v1(user_id,repository,version,archive_sha256,request_sha256,grant_id,
        receipt_id,binding_id,accepted_at,sealed_at,acceptance_sha256,source_sha256,source_commit)
      values($1,$2,'g000036',$3,$4,$5,$6,$7,clock_timestamp(),clock_timestamp(),$8,$9,$10)`,
    [d.user, d.repository, d.digest('archive 36'), d.digest('request 36'), grant, d.uuid(), d.db.binding, d.digest('acceptance 36'),
      s36, d.sha('commit 36')]);
  } finally { await d.admin.query('set session_replication_role=origin'); }
  // 节点自己上报的本机升级计数：重装后是 1。
  await d.admin.query(`insert into clued_private.ci_node_queue_view_v1(node_id,user_id,reported_at,changed_at,view_digest,view)
    select node_id,user_id,now(),now(),$2,$3 from clued_private.ci_nodes_v1 where node_id=$1`,
  [desk.id, d.digest('queue view'), { node: { generation: 1 } }]);
  // 上一次登记（registration_version 比当前小）留下的交付证据，自报第 35 代。
  await d.admin.query(`insert into clued_private.fleet_node_delivery_evidence_v1(node_id,user_id,registration_version,binding_generation,
      heartbeat_sequence,observed_at,evidence_sha256,evidence)
    select n.node_id,n.user_id,n.version-1,n.binding_generation,l.heartbeat_sequence,l.last_heartbeat_at,$2,$3
    from clued_private.ci_nodes_v1 n join clued_private.ci_node_liveness_v1 l using(node_id,user_id) where n.node_id=$1`,
  [desk.id, d.digest('stale evidence'), { schemaVersion: 1, nodeId: desk.id, packageGeneration: 35, windowsSourceSha256: s36,
    linuxSourceSha256: s36 }]);
  const seen = await view(d);
  assert.equal(seen.status, 'ok', JSON.stringify(seen));
  const generation = Object.fromEntries(seen.nodes.map(node => [node.name, node.generation]));
  // 对照（保回归）：Source 对不上任何封存包、也没有证据，就没有代号，不猜。
  assert.deepEqual(generation, { desk: 36, stranger: null }, JSON.stringify(seen.nodes));
});

// 任务 5fb01d08（PLAN-5fb01d08-queue-display-20261211 §三 A）：页面的批号是 PR 上能核对的 S（test_sha），视图要把它交出来；
// batch_id 仍原样返回，只多一个字段。
test('视图的批带 test_sha，batch_id 原样返回；还没定 S 的批 test_sha 为 null', async t => {
  const d = await setup(t);
  const hx = await d.hostedExecutor();
  const reply = await d.command(hx, 'beat_report', { report: report() });
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  const batchId = d.digest('d30493a4 batch');
  const testSha = d.sha('3459992c5428 staging merge');
  const insert = (id, state, sha, members) => d.admin.query(`insert into clued_private.ci_train_batches_v2(
    batch_id,user_id,project_id,repository_id,target_branch,base_sha,source_manifest_sha256,policy_version,members,
    state,node_id,binding_id,binding_generation,key_version,expires_at,receipt_id,test_sha)
    values($1,$2,$3,$4,'main',$5,$6,'fixture',$7,$8,$9,$10,1,1,clock_timestamp()+interval '1 hour',$11,$12)`,
  [id, d.user, d.project, d.repositoryId, d.sha('base'), d.digest('source'), JSON.stringify(members), state, hx.id, d.db.binding, d.uuid(), sha]);
  // 外键指向的回执与节点代次不造，写入时关掉外键触发器（同本文件封存包那一例）。
  await d.admin.query('set session_replication_role=replica');
  try { await insert(batchId, 'waiting_checks', testSha, [{ pr: 1682 }, { pr: 1683 }]); }
  finally { await d.admin.query('set session_replication_role=origin'); }
  const seen = await view(d);
  assert.equal(seen.status, 'ok', JSON.stringify(seen));
  const [batch] = seen.trains[0].batches;
  assert.equal(batch.test_sha, testSha, JSON.stringify(seen.trains[0].batches));
  assert.equal(batch.batch_id, batchId);
  assert.equal(batch.state, 'waiting_checks');
  assert.deepEqual(batch.members.map(member => member.pr), [1682, 1683]);
  assert.deepEqual(Object.keys(batch).sort(), ['batch_id', 'checks_started_at', 'members', 'state', 'test_sha']);
  await d.admin.query(`update clued_private.ci_train_batches_v2 set state='forming',test_sha=null where batch_id=$1`, [batchId]);
  const forming = (await view(d)).trains[0].batches[0];
  assert.equal(forming.test_sha, null);
  assert.equal(forming.batch_id, batchId);
});
