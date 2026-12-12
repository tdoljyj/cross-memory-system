// Task 53326f79 PR-C migration 2 (20261212040000): the node queue view is gone. fleet_idle_v1 keeps
// only the fleet_node_delivery_evidence_v1.runtime->>'idle' criterion, fleet_selfcheck_v1 loses the
// ci_node_queue_view_v1 left join and its (b) branch, fleet_selfcheck_inline_v1 is rebuilt from the
// rewritten body, the CI command gate loses its ci_queue_report branch, and the table, its validator,
// ci_queue_report_v1 and clued_merge_queue_resident_v1 are dropped. Everything the heartbeat, the
// renewal door, the fleet state machine and the hosted train carry stays.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { removeTestDirectory, startCluster, stopCluster } from './cluster-cleanup.mjs';

// 夹具在 before() 里动态导入：select-tests 的分类只追静态导入，静态导入会把这个文件划进 db 类、
// 而 db 类只由 scripts/ci 里的名单跑（本任务不动 scripts/ci），点名运行就进不来。
let newCluster;

const uuid = () => crypto.randomUUID();
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const user = uuid();
const migrations = new URL('../supabase/migrations/', import.meta.url);

// The keep list (task 53326f79 PR-C brief): none of these may be dropped.
const KEEP = [
  'ci_failover_watchdog_view_v1', 'ci_failover_nodes_status_v1', 'ci_failover_heartbeat_caller_v1',
  'binding_role_handover_core_v1', 'binding_role_handover_check_v1', 'binding_role_handover_view_v1',
  'binding_role_resident_held_v1', 'fleet_handover_check_v1', 'ci_renewal_handover_v1',
  'fleet_role_lock_v1', 'fleet_restore_resident_duty_v1', 'ci_node_on_duty_v1',
  'ci_duty_admits_v1', 'ci_duty_holder_v1', 'ci_duty_phase_v1', 'ci_duty_project_v1',
  'work_claim_ci_queue_join_v1', 'merge_queue_ordering_v1', 'merge_queue_rank_v1', 'merge_queue_recorded_v1',
  'merge_queue_setting_view_v1', 'merge_slot_admits_v1',
  'clued_work_merge_slot_holders_v1', 'clued_work_merge_slot_return_v1', 'clued_work_merge_slot_touch_v1',
  'work_claim_merge_queue_v2', 'work_claim_merge_queue_current_v1', 'work_claim_merge_queue_refs_v1',
  'work_claim_merge_queue_yield_v1', 'work_claim_merge_queue_keepalive_v1',
];

let directory;
let server;
const clients = [];
let admin;
let nodeId;
const connect = async () => {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  return client;
};

before(async () => {
  ({ newCluster } = await import('./pg-cluster-fixture.mjs'));
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-pr-c-queue-view-off-'));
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
  await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'queue-view-owner@example.invalid',now())`, [user]);
  const project = uuid();
  await admin.query(`insert into public.clued_projects(id,user_id,name,normalized_name,context_key,project_schema_version,project_recognized_v2)
    values($1,$2,'Queue view fixture','queue view fixture',$3,2,true)`, [project, user, `project:${project}`]);
  const { rows: [node] } = await admin.query(`insert into clued_private.ci_nodes_v1
    (user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,encryption_public_jwk,
      identity_fingerprint,encryption_fingerprint,registration_digest,idempotency_key)
    values($1,$2,$3,'idle-only',$4,$5,$6,$7,$8,$9,$10,$11) returning node_id,binding_id`,
  [user, project, uuid(), '{}', digest('profile'), crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }),
    crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }),
    digest('identity'), digest('encryption'), digest('registration'), uuid()]);
  nodeId = node.node_id;
  // A sender binding for the liveness row (last_sender_binding_id references public.clued_agent_bindings).
  const { rows: [sender] } = await admin.query(`insert into public.clued_agent_bindings(id,user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,$2,'synthetic','queue view sender',$3,array['ci:heartbeat'],array['global']) returning id`, [uuid(), user, digest(uuid())]);
  await admin.query(`insert into clued_private.ci_node_liveness_v1
    (node_id,user_id,last_heartbeat_at,last_sender_binding_id,heartbeat_sequence,reported_mode,reported_state,reported_service_running)
    values($1,$2,clock_timestamp(),$3,1,'ACTIVE','NORMAL',true)`, [nodeId, user, sender.id]);
  // Delivery evidence with runtime.idle=true and no queue view row at all (the table is gone after PR-C).
  await admin.query(`insert into clued_private.fleet_node_delivery_evidence_v1
    (node_id,user_id,registration_version,binding_generation,heartbeat_sequence,observed_at,evidence_sha256,evidence,runtime)
    select n.node_id,n.user_id,n.version,n.binding_generation,l.heartbeat_sequence,l.last_heartbeat_at,$1,'{}'::jsonb,'{"idle":true}'::jsonb
    from clued_private.ci_nodes_v1 n join clued_private.ci_node_liveness_v1 l using(node_id,user_id)
    where n.node_id=$2`, [digest('evidence'), nodeId]);
});

after(async () => {
  for (const client of clients.reverse()) await client.end().catch(() => {});
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

test('the queue view objects are dropped', async () => {
  const { rows: [row] } = await admin.query(`select
    to_regprocedure('clued_private.ci_queue_report_v1(public.clued_agent_bindings,jsonb)') is null as report_gone,
    to_regprocedure('clued_private.ci_node_queue_view_valid_v1(jsonb)') is null as valid_gone,
    to_regprocedure('public.clued_merge_queue_resident_v1(jsonb)') is null as resident_gone,
    to_regclass('clued_private.ci_node_queue_view_v1') is null as table_gone`);
  assert.equal(row.report_gone, true, 'clued_private.ci_queue_report_v1 must be dropped');
  assert.equal(row.valid_gone, true, 'clued_private.ci_node_queue_view_valid_v1 must be dropped');
  assert.equal(row.resident_gone, true, 'public.clued_merge_queue_resident_v1 must be dropped');
  assert.equal(row.table_gone, true, 'clued_private.ci_node_queue_view_v1 must be dropped');
});

test('the fleet functions no longer mention the queue view; the CI command gate lost its branch', async () => {
  const { rows: [row] } = await admin.query(`select
    pg_get_functiondef('clued_private.fleet_idle_v1(uuid,uuid)'::regprocedure) as idle_body,
    pg_get_functiondef('clued_private.fleet_selfcheck_v1(uuid,uuid,timestamptz)'::regprocedure) as selfcheck_body,
    pg_get_functiondef('clued_private.fleet_selfcheck_inline_v1(uuid,uuid,timestamptz)'::regprocedure) as inline_body,
    pg_get_functiondef('clued_private.work_claim_ci_command_v1(text,jsonb)'::regprocedure) as command_body`);
  // Step 0 of the task: dump the real bodies so the rewrite is written against what the database holds.
  console.log('=== fleet_idle_v1 ===\n' + row.idle_body);
  console.log('=== fleet_selfcheck_v1 ===\n' + row.selfcheck_body);
  console.log('=== fleet_selfcheck_inline_v1 ===\n' + row.inline_body);
  assert.ok(!row.idle_body.includes('ci_node_queue_view_v1'), 'fleet_idle_v1 must not read the queue view');
  assert.ok(!row.selfcheck_body.includes('ci_node_queue_view_v1'), 'fleet_selfcheck_v1 must not read the queue view');
  assert.ok(!row.inline_body.includes('ci_node_queue_view_v1'), 'fleet_selfcheck_inline_v1 must not read the queue view');
  assert.ok(row.idle_body.includes("runtime->>'idle'"), 'fleet_idle_v1 keeps the runtime idle criterion');
  assert.ok(!row.command_body.includes('ci_queue_report'), 'the CI command gate must not route ci_queue_report');
});

test('a node that only reports runtime idle is idle without any queue view row', async () => {
  const { rows: [row] } = await admin.query('select clued_private.fleet_idle_v1($1,$2) as idle', [user, nodeId]);
  assert.equal(row.idle, true, 'runtime idle=true alone must still make the node idle');
});

test('the keep list survives PR-C', async () => {
  const missing = (await admin.query(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='clued_private' and p.proname = any($1)`, [KEEP])).rows.map((row) => row.proname);
  const absent = KEEP.filter((name) => !missing.includes(name));
  const front = (await admin.query(`select count(*)::int as n from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='clued_private' and p.proname like 'work_claim_merge_front_%'`)).rows[0].n;
  assert.ok(front >= 5, 'the work_claim_merge_front_* family stays (found ' + front + ')');
  assert.deepEqual(absent, [], 'these functions must not be dropped');
});
