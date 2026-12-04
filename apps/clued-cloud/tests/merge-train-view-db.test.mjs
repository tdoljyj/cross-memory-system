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
