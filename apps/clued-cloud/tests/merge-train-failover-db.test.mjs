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
  // 夹具动态导入的原因见 pr-c-queue-view-off-db.test.mjs 的同一处说明。
  const { newCluster } = await import('./pg-cluster-fixture.mjs');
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
    to_regprocedure('public.clued_binding_role_handover_v1(jsonb)') is not null as handover_stays`);
  assert.equal(row.view_gone, true, 'public.clued_resident_failover_v1 must be dropped');
  assert.equal(row.issue_gone, true, 'public.clued_resident_failover_confirmation_issue_v1 must be dropped');
  assert.equal(row.set_gone, true, 'public.clued_resident_failover_set_v1 must be dropped');
  assert.equal(row.handover_stays, true, 'public.clued_binding_role_handover_v1 stays (Owner decision)');
});

test('the takeover page and its entry are gone from the app', async () => {
  const { existsSync, readFileSync } = await import('node:fs');
  assert.equal(existsSync(new URL('../app/bindings/failover/page.tsx', import.meta.url)), false);
  const source = readFileSync(new URL('../app/bindings/page.tsx', import.meta.url), 'utf8');
  assert.ok(!/failover/i.test(source), 'no failover entry may remain on /bindings');
});
