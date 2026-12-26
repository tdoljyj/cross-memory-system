// Task 53326f79 PR-C migration 3 (20261212050000): the merge queue page keeps only the train view
// (whimwren_merge_train_view_v1); public.whimwren_merge_queue_v1 and public.whimwren_merge_queue_ordering_set_v1
// are dropped. merge_queue_ordering_v1 and the D3-D6 base stay.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { removeTestDirectory, startCluster, stopCluster } from './cluster-cleanup.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';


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
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-pr-c-merge-queue-page-off-'));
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

test('the merge queue page only reads the train view', () => {
  const source = readFileSync(new URL('../app/merge-queue/page.tsx', import.meta.url), 'utf8');
  assert.ok(!source.includes('clued_merge_queue_v1'), 'the page must not call clued_merge_queue_v1');
  assert.ok(!source.includes('clued_merge_queue_ordering_set_v1'), 'the page must not call clued_merge_queue_ordering_set_v1');
  assert.ok(source.includes('whimwren_merge_train_view_v1'), 'the train view read stays');
});

test('the two page RPCs are dropped and the ordering base stays', async () => {
  const gone = await admin.query(`select to_regprocedure('public.whimwren_merge_queue_v1(jsonb)')::text is null as queue_gone,
    to_regprocedure('public.whimwren_merge_queue_ordering_set_v1(jsonb)')::text is null as ordering_set_gone`).then((r) => r.rows[0]);
  assert.equal(gone.queue_gone, true, 'public.whimwren_merge_queue_v1 must be dropped');
  assert.equal(gone.ordering_set_gone, true, 'public.whimwren_merge_queue_ordering_set_v1 must be dropped');
  const base = await admin.query(`select to_regprocedure('whimwren_private.merge_queue_ordering_v1(uuid)') is not null as ordering,
    (select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='whimwren_private' and p.proname='merge_queue_setting_view_v1') > 0 as setting_view`).then((r) => r.rows[0]);
  assert.equal(base.ordering, true, 'whimwren_private.merge_queue_ordering_v1 must stay');
  assert.equal(base.setting_view, true, 'whimwren_private.merge_queue_setting_view_v1 must stay');
});
