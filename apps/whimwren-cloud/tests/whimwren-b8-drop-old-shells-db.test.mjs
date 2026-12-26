// Whimwren rename B8, drop the old-name shells (20261227020000): the clued_private, clued_watchdog and
// clued_storage_source schemas and the public clued_* functions and views are dropped after their definitions,
// owners, privileges and comments are saved; the clued_ policy and sequence names and the two clued.* setting names
// become whimwren names. The file stops while anything else still uses a shell, a second run changes nothing, and
// the rollback file brings everything back exactly, after which the migration applies again. One shell stays: the
// Grant door, which registered nodes still call by its old name.
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION = '20261227020000_whimwren_b8_drop_old_shells_v1.sql';
const hex = () => crypto.randomBytes(16).toString('hex');

// A small production-shaped database: whimwren objects, their forwarding shells under the old names, clued_ policy
// and sequence names, and functions that set and read the two clued.* settings.
const FIXTURE = `
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create role authenticator nologin noinherit; create role clued_release_turing nologin;
  create schema if not exists extensions; create schema if not exists whimwren_private;
  create schema if not exists whimwren_watchdog;
  create table if not exists whimwren_private.b8_fn14_backup_v1(
    kind text not null, row_key text not null, old_value jsonb not null, new_value jsonb,
    saved_at timestamptz not null default now(), primary key (kind, row_key));

  create sequence public.clued_context_events_id_seq;
  create table public.whimwren_context_events(
    id bigint primary key default nextval('public.clued_context_events_id_seq'), user_id text not null, body text);
  alter sequence public.clued_context_events_id_seq owned by public.whimwren_context_events.id;
  alter table public.whimwren_context_events enable row level security;
  create policy clued_events_owner_select on public.whimwren_context_events for select to authenticated
    using (user_id = current_user);
  create policy clued_v12_no_legacy_oauth on public.whimwren_context_events as restrictive for all to authenticated
    using (true);
  create policy whimwren_events_owner_insert on public.whimwren_context_events for insert to authenticated
    with check (true);

  create function whimwren_private.event_count_v1(p_user text) returns bigint
    language sql stable set search_path = '' as
    $f$select count(*) from public.whimwren_context_events where user_id = p_user$f$;
  create function public.whimwren_event_count_v1(p_user text) returns bigint
    language sql stable set search_path = '' as $f$select whimwren_private.event_count_v1(p_user)$f$;
  create view public.whimwren_events_v1 with (security_invoker = true) as
    select id, user_id, body from public.whimwren_context_events;
  create function whimwren_watchdog.projection_watchdog_snapshot() returns jsonb
    language sql stable set search_path = '' as $f$select '{"ok":true}'::jsonb$f$;

  create schema clued_private; create schema clued_watchdog; create schema clued_storage_source;
  grant usage on schema clued_private, clued_watchdog to clued_release_turing;
  grant usage on schema clued_storage_source to authenticated;
  comment on schema clued_private is 'old private schema';
  create function clued_private.event_count_v1(p_user text) returns bigint
    language sql stable set search_path = '' as $f$select whimwren_private.event_count_v1(p_user)$f$;
  create view clued_private.events_v1 with (security_invoker = true) as select * from public.whimwren_events_v1;
  create function clued_watchdog.projection_watchdog_snapshot() returns jsonb
    language sql stable set search_path = '' as $f$select whimwren_watchdog.projection_watchdog_snapshot()$f$;
  grant execute on function clued_watchdog.projection_watchdog_snapshot() to clued_release_turing;
  create function public.clued_event_count_v1(p_user text) returns bigint
    language sql stable set search_path = '' as $f$select public.whimwren_event_count_v1(p_user)$f$;
  revoke all on function public.clued_event_count_v1(text) from public;
  grant execute on function public.clued_event_count_v1(text) to authenticated;
  comment on function public.clued_event_count_v1(text) is 'old name of whimwren_event_count_v1';
  create view public.clued_events_v1 with (security_invoker = true) as select * from public.whimwren_events_v1;
  comment on column public.clued_events_v1.body is 'event text';
  grant select on public.clued_events_v1 to authenticated;
  -- A shell that takes a shell view's row type: the rollback has to create the view first.
  create function public.clued_event_bodies_v1(p_row public.clued_events_v1) returns text
    language sql stable set search_path = '' as $f$select p_row.body || '' -- whimwren$f$;
  create procedure public.clued_event_add_v1(p_user text) language sql set search_path = '' as
    $f$insert into public.whimwren_context_events(user_id, body) values (p_user, 'whimwren')$f$;

  -- The Grant door: the one shell the migration keeps (upgrader/src still calls it).
  create function public.whimwren_owner_grant_door_consume_v1(p_token_hash text, p_input jsonb) returns jsonb
    language sql stable set search_path = '' as $f$select jsonb_build_object('token', p_token_hash)$f$;
  create function public.clued_owner_grant_door_consume_v1(p_token_hash text, p_input jsonb) returns jsonb
    language sql stable set search_path = '' as
    $f$select public.whimwren_owner_grant_door_consume_v1(p_token_hash, p_input)$f$;
  revoke all on function public.clued_owner_grant_door_consume_v1(text, jsonb) from public;
  grant execute on function public.clued_owner_grant_door_consume_v1(text, jsonb) to anon;

  -- A dispatcher that still accepts an old RPC name as a key but calls the whimwren function: not a shell user.
  create function public.whimwren_dispatch_v1(p_rpc text, p_user text) returns bigint
    language plpgsql stable set search_path = '' as $f$
    begin
      if p_rpc not in ('whimwren_event_count_v1', 'clued_event_count_v1') then return null; end if;
      return case p_rpc when 'clued_event_count_v1' then public.whimwren_event_count_v1(p_user)
                        else public.whimwren_event_count_v1(p_user) end;
    end $f$;

  create function whimwren_private.internal_mark_v1(p_value text) returns void
    language plpgsql set search_path = '' as $f$
    begin
      perform pg_catalog.set_config('clued.credential_internal_v1', p_value, true);
      perform pg_catalog.set_config('clued.issuer_credential_context_v1', p_value, true);
    end $f$;
  create function whimwren_private.internal_read_v1() returns text
    language plpgsql stable set search_path = '' as $f$
    begin
      return coalesce(pg_catalog.current_setting('clued.credential_internal_v1', true), '') || '/'
          || coalesce(pg_catalog.current_setting('clued.issuer_credential_context_v1', true), '');
    end $f$;
`;

test('B8 drop old shells: shells dropped after a full backup, old names renamed, rollback restores it all',
  { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-b8-drop-shells-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hex(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let admin;
  try {
    await startCluster(server);
    admin = server.getPgClient();
    await admin.connect();
    // The client translates to the old names until whimwren_private exists (legacy-name-fixture.mjs); a $expand$ block
    // passes through untranslated, so the schema is created that way first and nothing after it is translated.
    await admin.query('do $expand$ begin create schema whimwren_private; end $expand$');
    await admin.query(FIXTURE);
    const sql = await fs.readFile(path.join(root, 'supabase/migrations', MIGRATION), 'utf8');
    const rollbackSql = await fs.readFile(path.join(root, 'supabase/rollback', MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8');
    const one = async (text, values) => (await admin.query(text, values)).rows[0];
    const rows = async (text, values) => (await admin.query(text, values)).rows;

    // What the rollback must bring back exactly.
    const SNAPSHOT = `
      select 'fn' k, p.oid::regprocedure::text name, pg_catalog.pg_get_functiondef(p.oid) def,
             p.proacl::text acl, p.proowner::regrole::text owner, obj_description(p.oid, 'pg_proc') cmt
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('clued_private', 'clued_watchdog', 'clued_storage_source', 'whimwren_private', 'public')
      union all
      select 'view', c.oid::regclass::text, pg_get_viewdef(c.oid) || coalesce(array_to_string(c.reloptions, ','), ''),
             c.relacl::text, c.relowner::regrole::text, obj_description(c.oid, 'pg_class')
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where c.relkind = 'v' and n.nspname in ('clued_private', 'public')
      union all
      select 'col', c.oid::regclass::text || '.' || a.attname, col_description(c.oid, a.attnum), null, null, null
        from pg_class c join pg_attribute a on a.attrelid = c.oid
       where c.relname = 'clued_events_v1' and a.attnum > 0
      union all
      select 'schema', nspname, null, nspacl::text, nspowner::regrole::text, obj_description(oid, 'pg_namespace')
        from pg_namespace where nspname like 'clued%'
      union all
      select 'policy', polrelid::regclass::text || ' ' || polname, null, null, null, null from pg_policy
      union all
      select 'seq', oid::regclass::text, null, null, null, null from pg_class where relkind = 'S'
      order by 1, 2`;
    const before = await rows(SNAPSHOT);
    const backups = async () => Object.fromEntries((await rows(
      `select kind, count(*)::int n from whimwren_private.b8_fn14_backup_v1 group by kind`)).map((r) => [r.kind, r.n]));
    const marks = async () => {
      await admin.query('begin');
      try {
        await admin.query(`select whimwren_private.internal_mark_v1('x')`);
        return (await one(`select whimwren_private.internal_read_v1() v`)).v;
      } finally { await admin.query('rollback'); }
    };

    await t.test('the file stops while a function or a view outside the shell set still uses a shell', async () => {
      for (const user of [
        `create function public.whimwren_uses_shell_v1() returns bigint language sql stable
           as $f$select public.clued_event_count_v1('a')$f$`,
        `create view public.whimwren_uses_shell_view_v1 as select * from public.clued_events_v1`,
        `create function public.whimwren_uses_private_v1() returns bigint language plpgsql stable
           as $f$begin return clued_private.event_count_v1('a'); end $f$`,
      ]) {
        await admin.query('begin');
        try {
          await admin.query(user);
          await assert.rejects(admin.query(sql), /whimwren_b8drop_still_used/);
        } finally { await admin.query('rollback'); }
      }
      assert.deepEqual(await rows(SNAPSHOT), before, 'nothing changed');
    });

    await t.test('the migration drops every shell, keeps every whimwren object, and renames the old names', async () => {
      await admin.query(`insert into public.whimwren_context_events(user_id, body) values ('a', 'one')`);
      // Another session's temporary function is not the database's: the setting rename leaves it alone.
      await admin.query(`create function pg_temp.mine() returns text language sql
                           as $f$select current_setting('clued.credential_internal_v1', true)$f$`);
      await admin.query(sql);
      assert.match((await one(`select prosrc from pg_proc where proname = 'mine'`)).prosrc,
        /clued\.credential_internal_v1/);
      await admin.query('drop function pg_temp.mine()');
      assert.deepEqual(await backups(), { b8drop_schema: 3, b8drop_function: 5, b8drop_view: 2, b8drop_policy: 2,
        b8drop_sequence: 1, b8drop_setting_function: 2 });
      assert.equal((await one(`select count(*)::int n from pg_namespace where nspname like 'clued%'`)).n, 0);
      assert.deepEqual((await rows(`select oid::regprocedure::text f from pg_proc where proname like 'clued\\_%'`))
        .map((r) => r.f), ['clued_owner_grant_door_consume_v1(text,jsonb)']);
      assert.deepEqual((await one(`select public.clued_owner_grant_door_consume_v1('h', '{}') r`)).r, { token: 'h' });
      assert.equal((await one(`select has_function_privilege('anon',
        'public.clued_owner_grant_door_consume_v1(text,jsonb)', 'execute') x`)).x, true);
      assert.equal((await one(`select count(*)::int n from pg_class where relname like 'clued\\_%'`)).n, 0);
      assert.equal((await one(`select count(*)::int n from pg_type where typname like '%clued\\_%'`)).n, 0);
      assert.deepEqual((await rows(`select polname from pg_policy order by 1`)).map((r) => r.polname),
        ['whimwren_events_owner_insert', 'whimwren_events_owner_select', 'whimwren_v12_no_legacy_oauth']);
      assert.equal((await one(`select pg_get_serial_sequence('public.whimwren_context_events', 'id') s`)).s,
        'public.whimwren_context_events_id_seq');
      await admin.query(`insert into public.whimwren_context_events(user_id, body) values ('a', 'two')`);
      assert.equal((await one(`select public.whimwren_event_count_v1('a')::int n`)).n, 2);
      assert.equal((await one(`select public.whimwren_dispatch_v1('clued_event_count_v1', 'a')::int n`)).n, 2,
        'the dispatcher still maps the old key to the whimwren function');
      assert.deepEqual((await one(`select whimwren_watchdog.projection_watchdog_snapshot() s`)).s, { ok: true });
      assert.equal(await marks(), 'x/x', 'the setting is set and read under the new name');
      const left = await one(`select count(*)::int n from pg_proc where prosrc like '%clued.credential%'
                                or prosrc like '%clued.issuer%'`);
      assert.equal(left.n, 0);
      assert.match((await one(`select prosrc from pg_proc where proname = 'internal_read_v1'`)).prosrc,
        /whimwren\.credential_internal_v1[\s\S]*whimwren\.issuer_credential_context_v1/);
    });

    await t.test('a second run changes nothing', async () => {
      const once = await rows(SNAPSHOT);
      const saved = await backups();
      await admin.query(sql);
      assert.deepEqual(await rows(SNAPSHOT), once);
      assert.deepEqual(await backups(), saved);
    });

    await t.test('the rollback file restores the shells exactly, and the migration applies again', async () => {
      await admin.query(rollbackSql);
      assert.deepEqual(await rows(SNAPSHOT), before, 'definitions, owners, privileges, comments and names as before');
      assert.equal((await one(`select public.clued_event_count_v1('a')::int n`)).n, 2);
      assert.equal((await one(`select count(*)::int n from public.clued_events_v1`)).n, 2);
      assert.equal((await one(`select has_function_privilege('anon', 'public.clued_event_count_v1(text)', 'execute') x`)).x,
        false, 'still not executable by anon');
      assert.equal((await one(`select has_function_privilege('clued_release_turing',
        'clued_watchdog.projection_watchdog_snapshot()', 'execute') x`)).x, true);
      assert.equal(await marks(), 'x/x', 'the old setting names work again');
      await admin.query(`insert into public.whimwren_context_events(user_id, body) values ('a', 'three')`);
      await admin.query(sql);
      assert.equal((await one(`select count(*)::int n from pg_namespace where nspname like 'clued%'`)).n, 0);
      assert.equal(await marks(), 'x/x');
    });
  } finally {
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
