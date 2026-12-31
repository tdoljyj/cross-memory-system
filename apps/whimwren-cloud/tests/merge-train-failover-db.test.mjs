// Task 53326f79 PR-C (migration 20261212030000): the three public.whimwren_resident_failover_* RPCs and the
// /bindings/failover page are gone; the role-handover RPC they used to hand over to stays. The former
// takeover-flow cases in this file died with the RPCs they drove; this file now pins the drop itself.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { removeTestDirectory, startCluster, stopCluster } from './cluster-cleanup.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';
import { existsSync, readFileSync } from 'node:fs';

const uuid = () => crypto.randomUUID();
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const migrations = new URL('../supabase/migrations/', import.meta.url);

let directory;
let server;
const clients = [];
let admin;
const connect = async () => {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  return client;
};

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-merge-train-failover-'));
  server = newCluster({ databaseDir: directory, user: 'postgres', password: digest(uuid()), persistent: false,
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  await startCluster(server);
  admin = await connect();
  await admin.query(`create role anon nologin; create role authenticated nologin;
    create role service_role nologin bypassrls; create role authenticator nologin noinherit;
    create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
      banned_until timestamptz,deleted_at timestamptz);
    create table auth.sessions(id uuid primary key,user_id uuid not null references auth.users(id),not_after timestamptz);
    create function auth.uid() returns uuid language sql stable as
      $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as
      $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
    grant usage on schema auth,extensions to anon,authenticated,service_role;
    grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
  for (const name of (await fs.readdir(migrations)).filter((file) => file.endsWith('.sql')).sort()) {
    try { await admin.query(await fs.readFile(new URL(name, migrations), 'utf8')); }
    catch (error) { throw new Error(`migration ${name}: ${error.message}`, { cause: error }); }
  }
});

after(async () => {
  for (const client of clients.reverse()) await client.end().catch(() => {});
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

test('the three takeover RPCs are dropped and the handover RPC stays', async () => {
  const { rows: [row] } = await admin.query(`select
    to_regprocedure('public.whimwren_resident_failover_v1(jsonb)') is null as view_gone,
    to_regprocedure('public.whimwren_resident_failover_confirmation_issue_v1(jsonb)') is null as issue_gone,
    to_regprocedure('public.whimwren_resident_failover_set_v1(jsonb)') is null as set_gone,
    to_regprocedure('public.whimwren_binding_role_handover_v1(jsonb)') is not null as handover_stays`);
  assert.equal(row.view_gone, true, 'public.whimwren_resident_failover_v1 must be dropped');
  assert.equal(row.issue_gone, true, 'public.whimwren_resident_failover_confirmation_issue_v1 must be dropped');
  assert.equal(row.set_gone, true, 'public.whimwren_resident_failover_set_v1 must be dropped');
  assert.equal(row.handover_stays, true, 'public.whimwren_binding_role_handover_v1 stays (Owner decision)');
});

test('the takeover page and its entry are gone from the app', async () => {
  assert.equal(existsSync(new URL('../app/bindings/failover/page.tsx', import.meta.url)), false);
  const source = readFileSync(new URL('../app/bindings/page.tsx', import.meta.url), 'utf8');
  assert.ok(!/failover/i.test(source), 'no failover entry may remain on /bindings');
});


test('列车 v2：未签名的 Binding 无法领用或绕过首次入队闸口', async t => {
  const { schedulingFixture, sha } = await import('./ci-scheduling-stage1-fixture.mjs');
  const f = await schedulingFixture();
  t.after(f.close);
  f.committed(await f.pool());
  await f.admin.query(`update whimwren_private.ci_quota_counters_v1
    set policy=policy||'{"merge_train_v2":{}}'::jsonb where project_id=$1 and row_kind='pool_policy'`, [f.project]);
  const anon = await f.connect('anon');
  const { rows: [{ result }] } = await anon.query('select public.whimwren_work_verify_v1($1,$2) result', [
    f.token, { action: 'merge_queue_join', scope: 'project:'+f.project, pr_ref: 'fixture/repository-12345#42', head_sha: sha('test head') },
  ]);
  assert.equal(result.error_code, 'ci_work_lease_stale');
  for (const role of ['anon', 'authenticated', 'service_role', 'whimwren_worker_gateway']) {
    const { rows: [acl] } = await f.admin.query(`select
      has_table_privilege($1,'whimwren_private.ci_train_call_v2','INSERT') context_write,
      has_table_privilege($1,'whimwren_private.ci_train_work_v2','UPDATE') lease_write,
      has_table_privilege($1,'whimwren_private.ci_train_check_effects_v2','UPDATE') effect_write`, [role]);
    assert.deepEqual(acl, { context_write: false, lease_write: false, effect_write: false });
  }
});


test('列车 v2：目标分支只有一个未结束批次，按作用域隔离', async t => {
  const { schedulingFixture, digest, sha } = await import('./ci-scheduling-stage1-fixture.mjs');
  const f = await schedulingFixture();
  t.after(f.close);
  const nodes = [await f.register(), await f.register(f.project2)];
  const insert = (key, project, node, state) => f.admin.query(`insert into whimwren_private.ci_train_batches_v2(
    batch_id,user_id,project_id,repository_id,target_branch,base_sha,source_manifest_sha256,policy_version,members,
    state,node_id,binding_id,binding_generation,key_version,expires_at,receipt_id)
    values($1,$2,$3,12345,'main',$4,$5,'fixture',$6,$7,$8,$9,1,1,clock_timestamp(),$10)`,
  [digest(key), f.user, project, sha(key), digest('source'), JSON.stringify([{ pr: 42 }]), state, node.node_id, f.binding, f.claimResult.receipt_id]);
  await insert('a', f.project, nodes[0], 'forming');
  await assert.rejects(insert('b', f.project, nodes[0], 'waiting_checks'),
    error => error.code === '23505' && error.constraint === 'ci_train_batches_v2_open_target');
  await insert('other project', f.project2, nodes[1], 'forming');
  await f.admin.query("update whimwren_private.ci_train_batches_v2 set state='invalidated' where batch_id=$1", [digest('a')]);
  await insert('replacement', f.project, nodes[0], 'forming');
  const { rows } = await f.admin.query(`select count(*)::int n from whimwren_private.ci_train_batches_v2
    where user_id=$1 and target_branch='main' and state='forming'`, [f.user]);
  assert.equal(rows[0].n, 2);
});

// 任务 a1710ee1（迁移 20261224130000）：接班看门狗的定时作业改为每 10 分钟，真有活时由节点心跳（匿名角色）触发同一个
// tick；没活时看门狗行零写入、零行锁（xmin、xmax、ticks 都不变）。
async function heartbeatFleet(t) {
  const { drill } = await import('./merge-train-rollout-db.test.mjs');
  const { installReleaseDoor } = await import('./fleet-delivery-release-db-fixtures.mjs');
  const { dbValue, seedSealedPackage, testDelivery } = await import('./fleet-delivery-db-fixture.mjs');
  const d = await drill(t);
  const { admin, user } = d.db;
  const holder = await d.addNode('cron-holder', { legacy: true });
  const standby = await d.addNode('cron-standby');
  await d.enableV2();
  await installReleaseDoor(d.db);
  async function report(node, { source = d.source, generation = 23, mode, failures } = {}) {
    const at = (await dbValue(admin, 'select clock_timestamp() v')).toISOString();
    const reply = await d.legacy(node, { action: 'ci_node_heartbeat', state: 'NORMAL', mode,
      probe: mode === 'ACTIVE' ? 'held' : 'not-held', service_running: true, snapshot_age_seconds: 0,
      ci_source_manifest_sha256: source, fleet_delivery: testDelivery(node.id, source, generation, at),
      fleet_runtime: { idle: true, selfcheckAt: at, ...(failures ? { failures: failures.map(code => ({ code, at })) } : {}) } });
    assert.equal(reply.status, 'ok', JSON.stringify(reply));
    return reply;
  }
  const beatHolder = extra => report(holder, { mode: 'ACTIVE', ...extra });
  const beatStandby = extra => report(standby, { mode: 'STANDBY', ...extra });
  for (let i = 0; i < 2; i++) { await beatHolder(); await beatStandby(); }
  await admin.query(`insert into whimwren_private.ci_failover_members_v1 values
    ($1,$2,1,now()-interval '1 hour',$4),($1,$3,2,now()-interval '1 hour',$4)`,
  [user, holder.binding, standby.binding, d.db.claimResult.receipt_id]);
  await admin.query(`insert into whimwren_private.ci_failover_settings_v1 values
    ($1,true,now()-interval '1 hour',1,now(),$2)`, [user, d.db.claimResult.receipt_id]);
  await admin.query('select whimwren_private.ci_admission_failover_tick_v1()');
  const watchdog = async () => (await admin.query(
    'select xmin::text,xmax::text,ticks::int ticks from whimwren_private.ci_failover_watchdog_v1')).rows[0];
  const age = () => admin.query("update whimwren_private.ci_failover_watchdog_v1 set last_tick_at=now()-interval '2 minutes'");
  const roleHolder = () => dbValue(admin, `select binding_id v from whimwren_private.binding_roles_v1
    where user_id=$1 and role='ci-admission' and revoked_at is null`, [user]);
  const maintenance = node => dbValue(admin, `select coalesce((select state from whimwren_private.fleet_maintenance_v1
    where node_id=$1),'none') v`, [node.id]);
  const silence = node => admin.query(`update whimwren_private.ci_node_liveness_v1
    set last_heartbeat_at=now()-interval '6 minutes',heartbeat_previous_at=null,steady_since=null where node_id=$1`, [node.id]);
  const source27 = d.digest('heartbeat-g27');
  async function seal() {
    await seedSealedPackage(d.db, 25, d.digest('uninstalled-g25'));
    return seedSealedPackage(d.db, 27, source27, { commit: d.sha('source') });
  }
  return { d, admin, user, holder, standby, beatHolder, beatStandby, watchdog, age, roleHolder, maintenance,
    silence, seal, source27, dbValue };
}

test('心跳触发接班：没活时零写入零行锁；静默、服务停、HALTED 的当班各由一次心跳换下', async t => {
  const f = await heartbeatFleet(t);
  const { admin, holder, standby, watchdog, age, roleHolder } = f;
  await age();
  const idle = await watchdog();
  await f.beatStandby();
  await f.beatHolder();
  assert.deepEqual(await watchdog(), idle, '没活时看门狗行不写、不锁');
  assert.equal(await roleHolder(), holder.binding);

  await f.silence(holder);
  await age();
  await f.beatHolder();
  assert.equal(await roleHolder(), holder.binding, '刚恢复的当班不被自己的心跳换掉');
  assert.equal((await watchdog()).ticks, idle.ticks);

  for (const [name, fault] of [
    ['静默', () => f.silence(holder)],
    ['服务停', () => admin.query(`update whimwren_private.ci_node_liveness_v1
      set unhealthy_since=now()-interval '6 minutes' where node_id=$1`, [holder.id])],
    ['HALTED', () => admin.query(`update whimwren_private.ci_node_liveness_v1 set reported_state='HALTED',
      readable_state='HALTED',readable_at=last_heartbeat_at,halted_since=now()-interval '6 minutes' where node_id=$1`, [holder.id])],
  ]) {
    await admin.query('begin');
    try {
      // 在事务里造现场，心跳也走同一会话（匿名角色），整段回滚后再造下一种。
      await fault();
      await age();
      await admin.query('set local role anon');
      const reply = await f.dbValue(admin, 'select public.whimwren_work_verify_v1($1,$2) v', [standby.tokenHash,
        { action: 'ci_node_heartbeat', scope: f.d.scope, state: 'NORMAL', mode: 'STANDBY', probe: 'not-held',
          service_running: true, snapshot_age_seconds: 0 }]);
      assert.equal(reply.status, 'ok', JSON.stringify(reply));
      await admin.query('reset role');
      assert.equal(await roleHolder(), standby.binding, name);
    } finally { await admin.query('rollback'); }
  }
});

test('心跳触发接班：当班上报节点故障，一次心跳即换下', async t => {
  const f = await heartbeatFleet(t);
  await f.seal();
  await f.beatHolder({ source: f.source27, generation: 27 });
  await f.beatStandby({ source: f.source27, generation: 27 });
  await f.age();
  await f.beatHolder({ source: f.source27, generation: 27, failures: ['PROCESS_CRASH'] });
  assert.equal(await f.roleHolder(), f.standby.binding);
});

test('滚动升级：发新版本后备班升级上报，一次心跳即预约旧版当班', async t => {
  const f = await heartbeatFleet(t);
  await f.seal();
  await f.age();
  const before = await f.watchdog();
  await f.beatHolder();
  assert.deepEqual(await f.watchdog(), before, '还没有节点升级完：没有可做的事，看门狗不动');
  await f.beatStandby({ source: f.source27, generation: 27 });
  assert.equal(await f.maintenance(f.holder), 'reserve');
  assert.equal(await f.roleHolder(), f.standby.binding);
});

test('滚动升级：A 归队（维护行已是 returned），一次心跳预约下一台 B', async t => {
  const f = await heartbeatFleet(t);
  const current = await f.seal();
  await f.admin.query(`insert into whimwren_private.fleet_maintenance_v1
    (node_id,user_id,binding_generation,operation_id,grant_id,state,method)
    select node_id,user_id,binding_generation,$2,$3,'returned','in_place' from whimwren_private.ci_nodes_v1 where node_id=$1`,
  [f.standby.id, f.d.uuid(), current.grantId]);
  await f.beatHolder();
  await f.age();
  await f.beatStandby({ source: f.source27, generation: 27 });
  assert.equal(await f.maintenance(f.holder), 'reserve');
  assert.equal(await f.roleHolder(), f.standby.binding);
});

test('心跳不因接班出错或超时而失败', async t => {
  const f = await heartbeatFleet(t);
  const { admin, holder, standby, roleHolder, age } = f;
  await admin.query('create sequence public.test_heartbeat_probe');
  const probed = async () => Number(await f.dbValue(admin,
    'select case when is_called then last_value else 0 end v from public.test_heartbeat_probe'));
  const tick = body => admin.query(`create or replace function whimwren_private.ci_admission_failover_tick_v1() returns jsonb
    language plpgsql security definer set search_path='' as $$begin perform nextval('public.test_heartbeat_probe'); ${body}; return '{}'; end$$`);
  await f.silence(holder);
  await tick("raise exception 'probe_failure'");
  await age();
  await f.beatStandby();
  assert.equal(await probed(), 1, 'tick 被心跳调用过');
  // 语句超时与取消是同一个 query_canceled，others 捕不到它；直接抛出该条件，不真等。
  await tick('raise query_canceled');
  await f.beatStandby();
  assert.equal(await probed(), 2);
  assert.equal(await roleHolder(), holder.binding);
  assert.ok(standby.binding);
});

// 任务 a1710ee1 锁顺序：other 持认领锁，beating 按心跳的次序先拿角色锁，other 随后等角色锁，beating 这时跑心跳触发。
// 旧写法在此互等成环，other 报 40P01。新写法立即跳过，并放掉已试拿到的锁（other 只占认领锁一把时，currentness 锁
// 不得留在心跳事务里）。
async function lockOrderProbe(other, beating, admin, user, watchdog) {
  const one = async (c, text, args = []) => (await c.query(text, args)).rows[0];
  // xmax 不比：取过行锁后即使子事务回滚，行头仍记着那个已回滚的事务号；是否还锁着用 nowait 另核。
  const row = async () => { const { xmax, ...rest } = await watchdog(); return rest; };
  const before = await row();
  const pid = (await one(other, 'select pg_backend_pid() v')).v;
  await other.query('begin');
  await beating.query('begin');
  try {
    // 成环时让 other 先查出死锁（默认 1s 与心跳里的 lock_timeout 同长，报给谁不定）。
    await other.query("set local deadlock_timeout = '500ms'");
    await other.query('select whimwren_private.work_claim_lock($1)', [user]);
    await beating.query('select whimwren_private.fleet_role_lock_v1($1)', [user]);
    const wanted = other.query('select whimwren_private.fleet_role_lock_v1($1)', [user]).then(() => null, error => error);
    let waiting = false;
    for (let i = 0; i < 2000 && !waiting; i++) waiting = (await one(admin,
      'select exists(select 1 from pg_locks where pid=$1 and not granted) v', [pid])).v;
    assert.ok(waiting, '对方在等角色锁');
    await beating.query('select whimwren_private.ci_heartbeat_due_v1()');
    await beating.query('commit');
    const error = await wanted;
    assert.equal(error, null, `对方不得被死锁打断: ${error?.code} ${error?.message}`);
  } finally { await beating.query('rollback'); await other.query('rollback'); }
  assert.deepEqual(await row(), before, '跳过的一拍：看门狗不写');
  // 只占认领锁这一把（不占 currentness）：跳过后心跳事务里不得留下已试拿到的 currentness 锁。
  await other.query('begin');
  await beating.query('begin');
  try {
    await other.query("select pg_advisory_xact_lock(hashtextextended('whimwren-work-claim:'||$1::text,0))", [user]);
    await beating.query('select whimwren_private.ci_heartbeat_due_v1()');
    assert.equal((await one(admin,
      "select pg_try_advisory_xact_lock(hashtextextended('whimwren-currentness-user:'||$1::text,0)) v", [user])).v, true);
    assert.deepEqual(await row(), before);
    for (const table of ['ci_failover_watchdog_v1', 'ci_lease_sweep_watchdog_v1'])
      await admin.query(`select 1 from whimwren_private.${table} for update nowait`);
  } finally { await beating.query('rollback'); await other.query('rollback'); }
}

test('心跳触发接班：别的会话持认领锁又要角色锁时这一拍跳过，两边都不报错；下一拍照常换下', async t => {
  const f = await heartbeatFleet(t);
  await f.silence(f.holder);
  await f.age();
  const before = await f.watchdog();
  await lockOrderProbe(await f.d.db.connect(), await f.d.db.connect(), f.admin, f.user, f.watchdog);
  assert.equal(await f.roleHolder(), f.holder.binding);
  await f.beatStandby();
  assert.equal((await f.watchdog()).ticks, before.ticks + 1);
  assert.equal(await f.roleHolder(), f.standby.binding);
});

// 任务 a1710ee1：托管锚点授权到期即拒。清扫改为 10 分钟后，过期未清扫的授权不得被托管调用续活。
test('托管身份：授权已过期、清扫还没跑时调用被拒且到期时间不变；未过期照常续期', async t => {
  const { drill } = await import('./merge-train-rollout-db.test.mjs');
  const { setWorkerGatewayCaller } = await import('./worker-gateway-caller-fixture.mjs');
  const { TRAIN_PROTOCOL_VERSION } = await import('../../../work/actions-hosted-migration/independent-ci-v1/src/merge-train-v2-contract.mjs');
  const d = await drill(t);
  await d.addNode('executor-node-0');
  await d.enableV2({ landingRef: true });
  const { admin } = d, { native, committed, gateway } = d.db;
  const one = async (q, args) => (await admin.query(q, args)).rows[0];
  const selected = ['global', d.scope].map(resource_id => ({ resource_kind: 'scope', resource_id, environment: 'canonical', actions: ['read'] }));
  const preview = await native('whimwren_headless_binding_confirmation_issue_v1', { label: 'hosted-identity-anchor', days: 30, selected });
  const anchor = committed(await native('whimwren_headless_binding_issue_v1', {
    confirmation_token: preview.confirmation_token, view_digest: preview.view_digest })).binding_id;
  await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
    select user_id,$2,role,clock_timestamp(),granted_receipt_id,clock_timestamp(),'other'
    from whimwren_private.binding_roles_v1 where binding_id=$1 and role='ci-admission' and revoked_at is null`, [d.db.binding, anchor]);
  await setWorkerGatewayCaller(gateway);
  const hosted = async () => (await gateway.query('select public.whimwren_ci_hosted_rpc_v1($1::jsonb,$2::text,$3::jsonb) v', [
    JSON.stringify({ repository_id: String(d.repositoryId), repository: d.repository, environment: 'whimwren-admission',
      job_workflow_ref: `${d.repository}/.github/workflows/whimwren-train-hosted.yml@refs/heads/main`, ref: 'refs/heads/main',
      run_id: '1', run_attempt: '1' }), 'whimwren_work_verify_v1',
    JSON.stringify({ action: 'hosted_train_command', repository_id: d.repositoryId, repository: d.repository,
      command: { protocol_version: TRAIN_PROTOCOL_VERSION, action: 'role_probe', scope: d.scope, repository: d.repository,
        repository_id: d.repositoryId, target_branch: 'main', source_manifest_sha256: d.digest('hosted train source') } })])).rows[0].v;
  const request = await hosted();
  const p = await native('whimwren_owner_grant_confirmation_issue_v1', { request_id: request.request_id, choice: 'once' });
  committed(await native('whimwren_owner_grant_v1', { confirmation_token: p.confirmation_token, view_digest: p.view_digest }));
  const remaining = interval => admin.query(
    'update whimwren_private.authorizations_v12 set expires_at=clock_timestamp()+$2::interval where binding_id=$1', [anchor, interval]);
  const row = () => one(`select a.expires_at,a.version::int version,b.revoked_at,
    (select count(*)::int from whimwren_private.authorization_audit_v12 x
      where x.binding_id=b.id and x.operation='hosted_identity_extend') extended
    from whimwren_private.authorizations_v12 a join public.whimwren_agent_bindings b on b.id=a.binding_id where b.id=$1`, [anchor]);

  await remaining('1 day');
  const ok = await hosted();
  assert.deepEqual([ok.hosted_identity, ok.result?.status], ['ok', 'ok'], JSON.stringify(ok));
  assert.ok(ok.extended_to, '未过期照常续期');

  await remaining('-1 second');
  const before = await row();
  const late = await hosted();
  assert.deepEqual([late.hosted_identity, late.error_code, late.missing, late.result],
    ['refused', 'HOSTED_IDENTITY_UNREGISTERED', ['admission_connection_missing'], undefined], JSON.stringify(late));
  assert.deepEqual(await row(), before, '不续期、不写审计、清扫还没跑');
});

// 任务 a1710ee1：清扫的定时作业改为每 10 分钟；真有过期租约时由节点心跳（匿名角色，超时 3 秒）触发同一个清扫。
// 放在本文件是因为 ci-scheduling-t2a2-db 在 ci-uncovered-tests.json 里，任何必需套件都不跑它。
test('心跳触发租约清扫：有过期租约才写；没活时看门狗零写入零行锁；出错、超时、等锁、并发都不拖垮心跳', async t => {
  const { schedulingFixture, sha } = await import('./ci-scheduling-stage1-fixture.mjs');
  const f = await schedulingFixture();
  t.after(f.close);
  const { admin, user, project } = f;
  const one = async (text, args = [], c = admin) => (await c.query(text, args)).rows[0];
  // raw-binding-grants: schedulingFixture 已通过 allowRawTestBindings 配置了隔离库。
  const node = async binding => {
    const id = binding ?? (await one(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','cron-lease-node',$2,array['context:read','context:write'],array['*']) returning id`,
    [user, randomBytes(32).toString('hex')])).id;
    const { node_id } = f.committed(await f.native('whimwren_ci_node_registration_v1', { ...f.registration(), binding_id: id }));
    await f.approve(node_id);
    await admin.query(`update whimwren_private.ci_nodes_v1 set qualification_status='verified',qualification_verified_at=now(),
      qualification_expires_at=now()+interval '1 hour',eligible_until=now()+interval '1 hour',hardening_observed=true,
      qualification_receipt_ref='fixture-reviewed-qualification' where node_id=$1`, [node_id]);
    await f.live(node_id);
    return node_id;
  };
  await node(f.binding);
  const worker = await node();
  await f.pool();
  await f.modelMode();
  await admin.query(`update whimwren_private.ci_quota_counters_v1 set policy=policy||'{"mode":"active"}'::jsonb
    where project_id=$1 and row_kind='pool_policy'`, [project]);
  const anon = await f.connect('anon');
  await anon.query("set statement_timeout='3s'");
  const beat = async () => {
    const reply = (await one('select public.whimwren_work_verify_v1($1,$2) v', [f.token, { scope: `project:${project}`,
      action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'ACTIVE', probe: 'held', service_running: true,
      snapshot_age_seconds: 0 }], anon)).v;
    assert.equal(reply.status, 'ok', JSON.stringify(reply));
  };
  const sweep = () => admin.query('select whimwren_private.ci_job_lease_sweep_v1()');
  const watchdog = () => one('select xmin::text,xmax::text,ticks::int ticks,last_tick_at from whimwren_private.ci_lease_sweep_watchdog_v1');
  const age = () => admin.query("update whimwren_private.ci_lease_sweep_watchdog_v1 set last_tick_at=now()-interval '2 minutes'");
  const state = async id => (await one('select state from whimwren_private.ci_jobs_v1 where job_id=$1', [id])).state;
  // 夹具的 f.enqueue 仍用 PR 绑定迁移（20261108161615）之前的核验入参，这里按现行入参登记准入后入队。
  async function enqueue() {
    const { workerGatewayRpc } = await import('./worker-gateway-caller-fixture.mjs');
    const data = { repository_id: 12345, kind: 'combination_execution', task_id: f.task, claim_id: f.claim.claim_id,
      claim_fence: Number(f.claim.fence), execution_epoch: Number(f.claim.execution_epoch), target_branch: 'main',
      pr_ref: 'fixture/repository-12345#1', head_sha: randomBytes(20).toString('hex'), base_sha: 'b'.repeat(40),
      test_sha: 'c'.repeat(40), source_sha: sha('source'), combination_sha256: randomBytes(32).toString('hex'), role: 'batch' };
    const auth = f.committed(await workerGatewayRpc(f.gateway, 'whimwren_work_renew_v1', f.token, { scope: `project:${project}`,
      action: 'authorize_head', claim_id: data.claim_id, fence: data.claim_fence, lease_version: Number(f.claim.lease_version),
      ...(f.claimResult.lease_key ? { lease_key: f.claimResult.lease_key } : {}), repository: 'fixture/repository-12345',
      head_sha: data.head_sha, target_branch: 'main', pr_ref: data.pr_ref, idempotency_key: crypto.randomUUID() }));
    // 先把 PR 绑到本认领的任务上（核验要求 Task 绑定），再做带 claim_id 的核验登记准入。
    const bound = (await one('select public.whimwren_work_verify_v1($1,$2) v', [f.token, { action: 'resolve_pr_claim',
      scope: `project:${project}`, pr_ref: data.pr_ref, head_sha: data.head_sha, base_sha: data.base_sha,
      target_branch: 'main' }], anon)).v;
    assert.equal(bound.binding_status, 'bound', JSON.stringify(bound));
    const verified = (await one('select public.whimwren_work_verify_v1($1,$2) v', [f.token, { scope: `project:${project}`,
      claim_id: data.claim_id, pr_ref: data.pr_ref, head_sha: data.head_sha, base_sha: data.base_sha, target_branch: 'main' }], anon)).v;
    assert.equal(verified.verdict, 'ADMITTED', JSON.stringify(verified));
    data.head_authorization_id = auth.authorization_id;
    data.admission_id = (await one(`select admission_id from whimwren_private.work_claim_execution_admissions_v1
      where claim_id=$1 and head_sha=$2 order by created_at desc limit 1`, [data.claim_id, data.head_sha])).admission_id;
    return (await one('select whimwren_private.ci_job_enqueue_v1($1,$2,$3::jsonb) id', [user, project, JSON.stringify(data)])).id;
  }
  async function expiredLease() {
    await f.live(worker);
    const id = await enqueue();
    const leased = (await one('select whimwren_private.ci_job_lease_next_v1($1,$2,$3) v', [user, project, worker])).v;
    assert.equal(leased.job_id, id, JSON.stringify(leased));
    await admin.query(`update whimwren_private.ci_job_leases_v1 set issued_at=now()-interval '11 minutes',
      expires_at=now()-interval '1 second' where job_id=$1 and state='current'`, [id]);
    return id;
  }

  await sweep(); await age();
  const idle = await watchdog();
  await beat();
  assert.deepEqual(await watchdog(), idle, '没有过期租约：不写、不锁');

  const first = await expiredLease();
  await admin.query('update whimwren_private.ci_lease_sweep_watchdog_v1 set last_tick_at=now()');
  const fresh = await watchdog();
  await beat();
  assert.deepEqual(await watchdog(), fresh, '一分钟内跑过：不重复跑');
  await age();
  const before = await watchdog();
  await beat();
  assert.equal(await state(first), 'queued', '一次心跳回收过期租约');
  assert.equal((await watchdog()).ticks, before.ticks + 1);
  const drop = () => admin.query("update whimwren_private.ci_jobs_v1 set state='canceled' where state in ('queued','leased')");
  const release = () => admin.query("update whimwren_private.ci_job_leases_v1 set state='released',terminal_at=now() where state='current'");
  await release(); await drop();

  // 锁顺序：别的会话持认领锁、心跳期间再要角色锁，清扫这一拍跳过，两边都不报错。
  await expiredLease(); await age();
  await lockOrderProbe(await f.connect(), await f.connect(), admin, user, watchdog);
  assert.equal((await watchdog()).ticks, before.ticks + 1);
  await beat();
  assert.equal((await watchdog()).ticks, before.ticks + 2, '对方放锁后下一拍照常清扫');
  await release(); await drop();

  // 并发：另一次清扫正在进行时，本次心跳立即返回，只跑一次。
  await expiredLease(); await age();
  const counted = await watchdog();
  const holder = await f.connect();
  await holder.query('begin');
  try {
    await holder.query('select whimwren_private.ci_heartbeat_due_v1()');
    const clock = async () => Number((await one('select extract(epoch from clock_timestamp())*1000 v')).v);
    const at = await clock();
    await beat();
    assert.ok((await clock()) - at < 900, '不等另一个清扫');
  } finally { await holder.query('commit'); }
  assert.equal((await watchdog()).ticks, counted.ticks + 1);
  await release(); await drop();

  // 等锁：过期租约的行被别的事务锁着，心跳照样成功。
  const locked = await expiredLease(); await age();
  await holder.query('begin');
  try {
    await holder.query('select 1 from whimwren_private.ci_job_leases_v1 where job_id=$1 for update', [locked]);
    await beat();
  } finally { await holder.query('rollback'); }
  assert.equal(await state(locked), 'leased');

  // 清扫抛错或超过心跳角色的语句超时。
  await admin.query('create sequence public.test_lease_probe');
  const probed = async () => Number((await one('select case when is_called then last_value else 0 end v from public.test_lease_probe')).v);
  for (const [n, body] of [[1, "raise exception 'probe_failure'"], [2, 'raise query_canceled']]) {
    await admin.query(`create or replace function whimwren_private.ci_job_lease_sweep_v1() returns jsonb
      language plpgsql security definer set search_path='' as $$begin perform nextval('public.test_lease_probe'); ${body}; return '{}'; end$$`);
    await age();
    await beat();
    assert.equal(await probed(), n, '清扫被心跳调用过');
  }
});
