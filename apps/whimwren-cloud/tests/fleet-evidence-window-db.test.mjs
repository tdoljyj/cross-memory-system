// 任务 b684bc4d（PLAN-b684bc4d-return-window-20261213 §3）：回岗窗口与刷新周期错配的端到端用例。
// 节点侧三项证据各按约 10 分钟刷新，旧 5 分钟窗口只能靠相位重叠：回岗空等，cancel/repair_complete 直接误拒。
// 迁移 20261213150000_fleet_evidence_window_v1.sql 把 broker/Linux/自检三处窗口放宽到 20 分钟。
// 回拨时钟沿用 fleet-delivery-release-db.test.mjs:1030 的写法：证据时刻由心跳载荷给出（早于此刻几分钟），
// 维护行时刻（started_at/verify_started_at）与登记时刻（created_at）用 admin update 回拨。
// 修前（5 分钟窗口）E2E-1/2/3 必红；修后全绿；三条反例修前修后都绿；E2E-3b 钉住 20 分钟上界（窗口改成 60 分钟必红）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureId as id } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/delivery-release-fixture.mjs';
import { sha } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/fleet-fixtures.mjs';
import { dbValue, installedSource, otherProject, owner, primary, project, seedPreviousSchema, seedSealedPackage, standby, testDelivery } from './fleet-delivery-db-fixture.mjs';

async function openDb(t) {
  const db = await seedPreviousSchema(t);
  await db.upgrade();
  return db;
}

// 证据时刻按库内时钟回拨 minutes 分钟（负数即未来时刻）。
const ago = (nowMs, minutes) => new Date(nowMs - Math.round(minutes * 60_000)).toISOString();

async function beat(db, node, token, { broker, linux, selfcheck, version = 25, receipt = sha('fresh receipt') }) {
  const nowMs = (await dbValue(db.admin, 'select clock_timestamp() v')).getTime();
  return dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v', [token, {
    action: 'ci_node_heartbeat', scope: 'global', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held',
    ci_source_manifest_sha256: installedSource, snapshot_age_seconds: 0, service_running: true,
    fleet_delivery: { ...testDelivery(node, installedSource, version, new Date(nowMs).toISOString()),
      installReceiptSha256: receipt, brokerObservedAt: ago(nowMs, broker), linuxObservedAt: ago(nowMs, linux) },
    fleet_runtime: { idle: true, selfcheckAt: ago(nowMs, selfcheck) },
  }]);
}

const maintenanceCall = (db, token, node, pkg, command, fields = {}) =>
  dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v', [token, {
    action: 'fleet_maintenance', scope: 'global', command, node_id: node, binding_generation: 1,
    grant_id: pkg.grantId, ...fields }]);

test('E2E-1 回岗：三项证据在旧 5 分钟窗口外、20 分钟窗口内，delisted 经 tick 回岗', async t => {
  const db = await openDb(t);
  try {
    const { admin } = db;
    const pkg = await seedSealedPackage(db, 25, installedSource);
    const token = sha('fixture-standby');
    const call = (command, fields) => maintenanceCall(db, token, standby, pkg, command, fields);
    assert.equal((await call('status')).has_other_healthy, true);
    assert.equal((await call('delist', { method: 'in_place', operation_id: id(701) })).state, 'delisted');
    await call('verify_started', { operation_id: id(701) });
    // 回拨时钟：verify_started 推到 12 分钟前；broker 8 分钟前、Linux 5 分半前、自检 1 分钟前。
    // 修前窗口 5 分钟：broker 时刻落在 greatest(since_at, now-5min)=now-5min 之下，停在 delisted。
    // 修后窗口 20 分钟：下限是 since_at=now-12min，三项都在窗内，tick 转 returned。
    await admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=verify_started_at-interval '12 minutes' where node_id=$1", [standby]);
    assert.equal((await beat(db, standby, token, { broker: 8, linux: 5.5, selfcheck: 1 })).status, 'ok');
    await admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [owner]);
    assert.equal((await call('status')).state, 'returned');
  } finally { await db.close(); }
});

test('E2E-2a cancel：broker 证据在旧窗口外、新窗口内，cancel 不再误拒', async t => {
  const db = await openDb(t);
  try {
    const { admin } = db;
    const pkg = await seedSealedPackage(db, 25, installedSource);
    const token = sha('fixture-standby');
    const call = (command, fields) => maintenanceCall(db, token, standby, pkg, command, fields);
    // 先一次新鲜证据心跳再摘牌：initial_receipt 取那拍的收据。
    assert.equal((await beat(db, standby, token, { broker: 1, linux: 1, selfcheck: 1 })).status, 'ok');
    assert.equal((await call('delist', { method: 'in_place', operation_id: id(711) })).state, 'delisted');
    // 回拨时钟：started_at 推到 10 分钟前。cancel 的一次性判定用 started_at 当下限：
    // 修前 greatest(started_at, now-5min)=now-5min，broker now-8min 在窗外 → 抛 fleet_maintenance_cancel_not_verified；
    // 修后 greatest(started_at, now-20min)=started_at=now-10min，broker now-8min 在窗内 → returned。
    await admin.query("update whimwren_private.fleet_maintenance_v1 set started_at=clock_timestamp()-interval '10 minutes' where node_id=$1", [standby]);
    // cancel 的清理许可要求 landing/工作租约/准入安静期答复三者其一。landing 支路要求
    // landing.started_at 在 5 分钟内且 ≤ started_at，与回拨到 10 分钟前的 started_at 矛盾，只能用租约支路：
    // 一条摘牌前签发、仍未到期、未释放的工作租约（照 ci-node-binding-rebind-db.test.mjs:251 的先例种 FK 父行）。
    // 父行链：whimwren_memories → work_claims_v1（claim_id 外键）→ head_authorizations/admissions → ci_jobs_v1
    // （registration_ref 外键指向 ci_quota_counters_v1）→ ci_job_leases_v1（holder_node_id 外键要求与节点同项目：
    // standby 节点在 otherProject 下，job/租约/计数器都放 otherProject）。
    const head = sha('cancel head').slice(0, 40);
    const digest = sha('cancel digest');
    const task = await dbValue(admin, `insert into public.whimwren_memories(id,user_id,title,content)
      values($1,$2,'cancel fixture','synthetic') returning id v`, [id(910), owner]);
    await admin.query(`insert into whimwren_private.work_claims_v1(claim_id,user_id,task_id,context_key,holder_binding_id,write_set,fence,
        issued_at,expires_at,hard_deadline_at,status,idempotency_key)
      values($1,$2,$3,'global',$4,array['work/fixture/**'],1,clock_timestamp()-interval '11 minutes',
        clock_timestamp()-interval '10 minutes',clock_timestamp()-interval '9 minutes','ACTIVE',$5)`,
      [id(911), owner, task, id(12), 'fixture-cancel-claim-' + id(911)]);
    await admin.query(`insert into whimwren_private.ci_quota_counters_v1(counter_id,user_id,project_id,row_kind,repository_id,repository_name,
        metric,subject_key,unit_key,accepted_ref,amount)
      values($1,$2,$3,'repo_registration',1,'fixture/repository-12345','repository','fixture/cancel','fixture/cancel',$4,0)`,
      [id(913), owner, otherProject, digest]);
    const authorization = await dbValue(admin, `insert into whimwren_private.work_claim_head_authorizations_v1(user_id,claim_id,execution_epoch,binding_id,
      repository,head_sha,target_branch,pr_ref,idempotency_key,request_digest)
      values($1,$2,$3,$4,'fixture/repository-12345',$5,'main','fixture/repository-12345#1',$6,$7) returning authorization_id v`,
      [owner, id(911), 1, id(12), head, id(912), digest]);
    const admission = await dbValue(admin, `insert into whimwren_private.work_claim_execution_admissions_v1(user_id,claim_id,execution_epoch,ci_binding_id,
      repository,head_sha,target_branch,resources_digest)
      values($1,$2,$3,$4,'fixture/repository-12345',$5,'main',$6) returning admission_id v`,
      [owner, id(911), 1, id(12), head, digest]);
    const job = await dbValue(admin, `insert into whimwren_private.ci_jobs_v1(user_id,project_id,registration_ref,repository_id,repository_name,
      job_key_sha256,kind,task_id,claim_id,claim_fence,execution_epoch,target_branch,head_authorization_id,admission_id,pr_ref,
      head_sha,base_sha,test_sha,source_sha,combination_sha256,role)
      values($1,$2,$3,1,'fixture/repository-12345',$4,'combination_execution',$5,$6,$7,$8,'main',$9,$10,
        'fixture/repository-12345#1',$11,$11,$11,$11,$4,'batch') returning job_id v`,
      [owner, otherProject, id(913), digest, task, id(911), 1, 1, authorization, admission, head]);
    await admin.query(`insert into whimwren_private.ci_job_leases_v1(user_id,project_id,job_id,generation,holder_node_id,holder_binding_id,origin,issued_at,reservation_at,expires_at)
      values($1,$2,$3,1,$4,$5,'queued',clock_timestamp()-interval '11 minutes',clock_timestamp()-interval '11 minutes',clock_timestamp()+interval '10 minutes')`,
      [owner, otherProject, job, standby, id(12)]);
    // 第二次心跳：broker 8 分钟前（旧窗外、新窗内）、Linux 2 分钟前、自检 1 分钟前，收据与 initial_receipt 相同。
    assert.equal((await beat(db, standby, token, { broker: 8, linux: 2, selfcheck: 1 })).status, 'ok');
    assert.equal((await call('cancel', { operation_id: id(711), method: 'in_place' })).state, 'returned');
  } finally { await db.close(); }
});

test('E2E-2b repair_complete：broker 证据在旧窗口外、新窗口内，Owner 修复完成不再误拒', async t => {
  const db = await openDb(t);
  try {
    const { admin, human } = db;
    const pkg = await seedSealedPackage(db, 25, installedSource);
    const token = sha('fixture-standby');
    assert.equal((await beat(db, standby, token, { broker: 1, linux: 1, selfcheck: 1 })).status, 'ok');
    assert.equal((await maintenanceCall(db, token, standby, pkg, 'delist', { method: 'in_place', operation_id: id(721) })).state, 'delisted');
    // 转 Owner 修复：owner_repair_required 平时由看门狗在需要人工修复时置位，这里直接置；started_at 回拨 10 分钟。
    await admin.query("update whimwren_private.fleet_maintenance_v1 set owner_repair_required=true,started_at=clock_timestamp()-interval '10 minutes' where node_id=$1", [standby]);
    // 修前 selfcheck(started_at) 下限 now-5min，broker now-8min 在窗外 → 抛 fleet_repair_not_verified；修后在窗内 → returned。
    assert.equal((await beat(db, standby, token, { broker: 8, linux: 2, selfcheck: 1 })).status, 'ok');
    // repair_complete 走 Owner 会话（caller 为空）：public.whimwren_fleet_maintenance_v1。
    const repaired = await dbValue(human, 'select public.whimwren_fleet_maintenance_v1($1) v', [{
      action: 'repair_complete', scope: 'global', node_id: standby, binding_generation: 1,
      grant_id: pkg.grantId, operation_id: id(721), method: 'in_place' }]);
    assert.equal(repaired.state, 'returned');
  } finally { await db.close(); }
});

test('E2E-3 首装：pending 节点登记回拨 30 分钟、broker 证据 8 分钟前，心跳当拍转 active', async t => {
  const db = await openDb(t);
  try {
    const { admin } = db;
    await seedSealedPackage(db, 25, installedSource);
    // 回拨时钟：登记时刻推到 30 分钟前。首装转合格用 fleet_selfcheck_inline_v1(u,node,created_at)：
    // 修前下限 now-5min，broker now-8min 在窗外，停在 pending；修后下限 now-20min，在窗内，当拍转 active。
    // 首装判定还要求 ci_train_route_v2 为真（20261130150000_train_executor_v1.sql:425）：种一行含
    // merge_train_v2 的池策略计数器（20261126174100_merge_train_control_v2.sql:133 的判定只查这一行）。
    await admin.query(`insert into whimwren_private.ci_quota_counters_v1(counter_id,user_id,project_id,row_kind,metric,subject_key,unit_key,policy,amount)
      values($1,$2,$3,'pool_policy','policy','fixture','fixture',$4,0)`,
      [id(920), owner, project, JSON.stringify({ merge_train_v2: { policy_version: 'fixture' } })]);
    await admin.query("update whimwren_private.ci_nodes_v1 set created_at=clock_timestamp()-interval '30 minutes' where node_id=$1", [primary]);
    const token = sha('fixture-primary');
    assert.equal((await beat(db, primary, token, { broker: 8, linux: 1, selfcheck: 1 })).status, 'ok');
    assert.equal(await dbValue(admin, 'select state v from whimwren_private.ci_nodes_v1 where node_id=$1', [primary]), 'active');
  } finally { await db.close(); }
});

test('E2E-3b 首装窗口上界：pending 节点 broker 证据 21 分钟前不转 active，同一登记时刻下 8 分钟前转 active', async t => {
  const db = await openDb(t);
  try {
    const { admin } = db;
    await seedSealedPackage(db, 25, installedSource);
    // 首装转合格的下限只有窗口（since_at=created_at 已回拨 30 分钟，早于窗口下限），所以它是唯一能钉住 20 分钟上界的路径：
    // 窗口改大、改无穷、删掉，broker now-21min 都会被放行转 active。
    await admin.query(`insert into whimwren_private.ci_quota_counters_v1(counter_id,user_id,project_id,row_kind,metric,subject_key,unit_key,policy,amount)
      values($1,$2,$3,'pool_policy','policy','fixture','fixture',$4,0)`,
      [id(921), owner, project, JSON.stringify({ merge_train_v2: { policy_version: 'fixture' } })]);
    await admin.query("update whimwren_private.ci_nodes_v1 set created_at=clock_timestamp()-interval '30 minutes' where node_id=$1", [primary]);
    const token = sha('fixture-primary');
    const stateOf = () => dbValue(admin, 'select state v from whimwren_private.ci_nodes_v1 where node_id=$1', [primary]);
    // 第一次心跳：broker 21 分钟前（比窗口还旧）、Linux 与自检新鲜：仍 pending。
    assert.equal((await beat(db, primary, token, { broker: 21, linux: 1, selfcheck: 1 })).status, 'ok');
    assert.equal(await stateOf(), 'pending');
    // 同一 created_at 下再发 broker 8 分钟前（窗内）：转 active。
    assert.equal((await beat(db, primary, token, { broker: 8, linux: 1, selfcheck: 1 })).status, 'ok');
    assert.equal(await stateOf(), 'active');
  } finally { await db.close(); }
});

test('反例：证据早于 since_at、超出 20 分钟窗口或来自未来，都不回岗', async t => {
  const db = await openDb(t);
  try {
    const { admin } = db;
    const pkg = await seedSealedPackage(db, 25, installedSource);
    const token = sha('fixture-standby');
    const call = (command, fields) => maintenanceCall(db, token, standby, pkg, command, fields);
    assert.equal((await call('delist', { method: 'in_place', operation_id: id(731) })).state, 'delisted');
    await call('verify_started', { operation_id: id(731) });
    await admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=verify_started_at-interval '12 minutes' where node_id=$1", [standby]);
    const tick = () => admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [owner]);

    // 反例 1：broker 时刻早于 verify_started_at（now-13min < since_at=now-12min）：不回岗。
    assert.equal((await beat(db, standby, token, { broker: 13, linux: 1, selfcheck: 1 })).status, 'ok');
    await tick();
    assert.equal((await call('status')).state, 'delisted');

    // 反例 2：broker 时刻 now-21min，早于 since_at=now-12min：测的是 since_at 下限（窗口上界由 E2E-3b 证明）；不回岗，cancel 仍拒。
    assert.equal((await beat(db, standby, token, { broker: 21, linux: 1, selfcheck: 1 })).status, 'ok');
    await tick();
    assert.equal((await call('status')).state, 'delisted');
    await assert.rejects(call('cancel', { operation_id: id(731), method: 'in_place' }), /fleet_maintenance_cancel_not_verified/);

    // 反例 3：broker 时刻来自未来（now+1min）：上界 statement_timestamp 拦下，不回岗。
    assert.equal((await beat(db, standby, token, { broker: -1, linux: 1, selfcheck: 1 })).status, 'ok');
    await tick();
    assert.equal((await call('status')).state, 'delisted');
  } finally { await db.close(); }
});
