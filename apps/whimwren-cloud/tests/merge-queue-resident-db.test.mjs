import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { removeTestDirectory, startCluster, stopCluster } from './cluster-cleanup.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { assertGatewayCloseoutBoundary } from './worker-gateway-caller-fixture.mjs';

const uuid = () => crypto.randomUUID();
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const user = uuid();
const binding = uuid();
const token = digest(uuid());
const heartbeatToken = digest(uuid());
const migrations = new URL('../supabase/migrations/', import.meta.url);

let directory;
let server;
const clients = [];
let admin;
let nodeId;
let ci;
const connect = async (role) => {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  if (role) await client.query(`set role ${role}`);
  return client;
};
const command = async (input, token = heartbeatToken) => (await ci.query(
  'select public.whimwren_work_verify_v1($1,$2) v', [token, { scope: 'global', ...input }])).rows[0].v;
const report = (data = { contract: 'whimwren.merge-queue-node-view/1' }, token) => command({ action: 'ci_queue_report', view: data }, token);
const beat = () => command({ action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'ACTIVE', probe: 'held',
  ci_source_manifest_sha256: digest('source'), service_running: true, snapshot_age_seconds: 5 });
const ok = (result) => {
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result;
};
const heartbeatAge = (age) => admin.query(`update whimwren_private.ci_node_liveness_v1
  set last_heartbeat_at=clock_timestamp()-$2::interval,heartbeat_previous_at=null,steady_since=null
  where node_id=$1 returning last_heartbeat_at`, [nodeId, age]);

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-merge-queue-resident-'));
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
    catch (error) { throw new Error(`迁移 ${name}：${error.message}`, { cause: error }); }
  }
  await allowRawTestBindings(admin);
  await assertGatewayCloseoutBoundary(admin);

  await admin.query(`insert into auth.users(id,email,email_confirmed_at)
    values($1,'resident-owner@example.invalid',now())`, [user]);
  const project = uuid();
  await admin.query('begin');
  await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,project_schema_version,project_recognized_v2)
    values($1,$2,'Resident queue fixture','resident queue fixture',$3,2,true)`, [project, user, `project:${project}`]);
  await admin.query(`insert into whimwren_private.project_lifecycle_v2_dispositions(project_id,user_id,disposition,disposition_reason,
    recognition_confidence,recognition_source,basis,disposition_hash)
    values($1,$2,'recognized_project','Synthetic database fixture',1,'v2_explicit_create','{}',$3)`, [project, user, digest('project')]);
  await admin.query('commit');
  await admin.query(`insert into public.whimwren_agent_bindings(id,user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,$2,'synthetic','resident CI connection',$3,array['context:read'],array['*'])`, [binding, user, token]);
  const jwk = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const { rows: [node] } = await admin.query(`insert into whimwren_private.ci_nodes_v1
    (user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,encryption_public_jwk,
      identity_fingerprint,encryption_fingerprint,registration_digest,idempotency_key)
    values($1,$2,$3,$4,'{}'::jsonb,$5,$6,$7,$8,$9,$10,$11) returning node_id`,
  [user, project, binding, 'Synthetic node', digest('profile'), jwk(), jwk(), digest('identity'), digest('encryption'),
    digest('registration'), uuid()]);
  nodeId = node.node_id;
  const { rows: [receipt] } = await admin.query(`insert into public.whimwren_audit_receipts
    (user_id,context_key,operation,object_type,object_id,version,metadata)
    values($1,'global','fixture','fixture','fixture',1,'{}') returning id`, [user]);
  await admin.query(`insert into whimwren_private.binding_roles_v1
    (user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
    values($1,$2,'ci-admission',now(),$3,now(),'resident-node')`, [user, binding, receipt.id]);
  const { id } = (await admin.query(`insert into public.whimwren_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'Headless','queue view heartbeat',whimwren_private.ci_heartbeat_token_hash_v1($2),
      array['ci:heartbeat'],array['global']) returning id`, [user, heartbeatToken])).rows[0];
  await admin.query(`insert into whimwren_private.authorizations_v12
    (binding_id,request_id,owner_id,client_id,client_name,resource,expires_at,issuance)
    values($1,null,$2,'whimwren-headless','queue view heartbeat','whimwren:ci-heartbeat',now()+interval '30 days','headless')`, [id, user]);
  await admin.query(`insert into whimwren_private.ci_node_heartbeat_link_v1
    (user_id,heartbeat_binding_id,node_binding_id,linked_at,linked_receipt_id) values($1,$2,$3,now(),$4)`,
  [user, id, binding, receipt.id]);
  ci = await connect('anon');
});

after(async () => {
  for (const client of clients.reverse()) await client.end().catch(() => {});
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

// Task 53326f79 PR-C (migration 20261212040000): the node queue view, its report door (ci_queue_report) and the resident view
// function public.whimwren_merge_queue_resident_v1 are gone. What this file still pins is what stays: the heartbeat connection beats
// through the CI command door and nothing else, and the fleet's liveness row moves with it. The report cases died with their object.
test('心跳仍经 CI 命令门推进 liveness 行', async () => {
  ok(await beat());
  const { rows: [old] } = await heartbeatAge('1 minute');
  ok(await beat());
  const { rows: [now] } = await admin.query('select last_heartbeat_at,reported_state,reported_mode,reported_source_sha256 from whimwren_private.ci_node_liveness_v1 where node_id=$1', [nodeId]);
  assert.ok(now.last_heartbeat_at > old.last_heartbeat_at);
  assert.deepEqual([now.reported_state, now.reported_mode, now.reported_source_sha256], ['NORMAL', 'ACTIVE', digest('source')]);
});

test('ci_queue_report 动作已不存在：命令门拒绝，什么也不写，心跳不受影响', async () => {
  ok(await beat());
  const { rows: [before] } = await admin.query('select last_heartbeat_at from whimwren_private.ci_node_liveness_v1 where node_id=$1', [nodeId]);
  const result = await report();
  assert.deepEqual([result.status, result.error_code], ['rejected', 'heartbeat_connection_only'], JSON.stringify(result));
  const { rows: [after] } = await admin.query('select last_heartbeat_at from whimwren_private.ci_node_liveness_v1 where node_id=$1', [nodeId]);
  assert.deepEqual(after, before);
  ok(await beat());
});

test('心跳连接只能做心跳，其余动作被拒', async () => {
  const forbidden = await command({ action: 'ci_nodes_status' });
  assert.equal(forbidden.error_code, 'heartbeat_connection_only');
});

test('常驻视图函数与队列视图表已删除，任何角色都没有它们的权限', async () => {
  const { rows: [gone] } = await admin.query(`select
    to_regprocedure('public.whimwren_merge_queue_resident_v1(jsonb)') is null as view_function_gone,
    to_regclass('whimwren_private.ci_node_queue_view_v1') is null as table_gone`);
  assert.deepEqual(gone, { view_function_gone: true, table_gone: true });
});
