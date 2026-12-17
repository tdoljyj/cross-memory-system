// Task 53326f79 PR-C (migration 20261212030000): the three public.clued_resident_failover_* RPCs and the
// /bindings/failover page are gone; the role-handover RPC they used to hand over to stays. The former
// takeover-flow cases in this file died with the RPCs they drove; this file now pins the drop itself.
import assert from 'node:assert/strict';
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
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-merge-train-failover-'));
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
    to_regprocedure('public.clued_resident_failover_v1(jsonb)') is null as view_gone,
    to_regprocedure('public.clued_resident_failover_confirmation_issue_v1(jsonb)') is null as issue_gone,
    to_regprocedure('public.clued_resident_failover_set_v1(jsonb)') is null as set_gone,
    to_regprocedure('public.whimwren_binding_role_handover_v1(jsonb)') is not null as handover_stays`);
  assert.equal(row.view_gone, true, 'public.clued_resident_failover_v1 must be dropped');
  assert.equal(row.issue_gone, true, 'public.clued_resident_failover_confirmation_issue_v1 must be dropped');
  assert.equal(row.set_gone, true, 'public.clued_resident_failover_set_v1 must be dropped');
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
  for (const role of ['anon', 'authenticated', 'service_role', 'clued_worker_gateway']) {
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
