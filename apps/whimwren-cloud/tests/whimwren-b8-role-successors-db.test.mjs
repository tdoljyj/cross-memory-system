// Whimwren rename B8, successor roles (20261227021000): whimwren_worker_gateway and whimwren_release_turing get
// exactly the old roles' memberships, settings, privileges and policy targets, the gateway functions accept either
// role name, a second run changes nothing, and the rollback file brings the database back exactly, also when it is
// run by a non-superuser like the hosted postgres. A second test replays the migration chain and calls the real
// whimwren_worker_due_v1 the way the release step's probe does.
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { PLATFORM_SQL } from '../scripts/production-schema-drift.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION = '20261227021000_whimwren_b8_role_successors_v1.sql';
const hex = () => crypto.randomBytes(16).toString('hex');

// Production-shaped: the gateway role holds function grants and public usage, authenticator may switch into it and
// it has a statement timeout; the release login holds column grants, a function grant, schema usage, CONNECT and
// is the target of a policy. One gateway function checks the role by name.
const FIXTURE = `
  create role anon nologin; create role authenticated nologin; create role authenticator login noinherit;
  create role clued_worker_gateway nologin noinherit;
  grant clued_worker_gateway to authenticator;
  alter role clued_worker_gateway set statement_timeout = '3s';
  create role clued_release_turing login noinherit;
  create schema if not exists extensions;
  create table if not exists whimwren_private.b8_fn14_backup_v1(kind text not null, row_key text not null,
    old_value jsonb, new_value jsonb, saved_at timestamptz not null default now(), primary key (kind, row_key));
  create table whimwren_private.attestations(id bigint generated always as identity primary key, digest text, note text);
  alter table whimwren_private.attestations enable row level security;
  create policy turing_insert_v1 on whimwren_private.attestations for insert to clued_release_turing with check (true);
  grant usage on schema whimwren_private to clued_release_turing;
  grant select (id, digest), insert (digest) on whimwren_private.attestations to clued_release_turing;
  grant connect on database postgres to clued_release_turing;
  create function whimwren_private.turing_ping_v1() returns int language sql as 'select 1';
  revoke all on function whimwren_private.turing_ping_v1() from public;
  grant execute on function whimwren_private.turing_ping_v1() to clued_release_turing;
  grant usage on schema public to clued_worker_gateway;
  create function public.whimwren_worker_due_v1(bearer text) returns text language plpgsql as $f$
  declare
    claims jsonb := bearer::jsonb;
  begin
    if current_setting('role', true) is distinct from 'clued_worker_gateway'
       or bearer is null or claims->>'role' is distinct from 'clued_worker_gateway' then
      raise exception 'gateway only';
    end if;
    return 'due';
  end
  $f$;
  revoke all on function public.whimwren_worker_due_v1(text) from public;
  grant execute on function public.whimwren_worker_due_v1(text) to clued_worker_gateway;
`;

const STATE = `
  select 'role' k, r.rolname name, r.rolcanlogin::text || r.rolinherit::text || r.rolconnlimit::text v from pg_roles r
   where r.rolname ~ 'gateway|turing'
  union all select 'member', m.member::regrole::text || '>' || m.roleid::regrole::text,
    m.inherit_option::text || m.set_option::text || m.admin_option::text
    from pg_auth_members m where m.roleid::regrole::text ~ 'gateway|turing' and m.member::regrole::text <> 'postgres'
  union all select 'setting', s.setrole::regrole::text, array_to_string(s.setconfig, ',') from pg_db_role_setting s
   where s.setrole::regrole::text ~ 'gateway|turing'
  union all select 'acl', c.oid::regclass::text, coalesce(c.relacl, acldefault('r', c.relowner))::text from pg_class c where c.relname = 'attestations'
  union all select 'colacl', a.attname, a.attacl::text from pg_attribute a
   where a.attrelid = 'whimwren_private.attestations'::regclass and a.attnum > 0
  union all select 'fnacl', p.oid::regprocedure::text, coalesce(p.proacl, acldefault('f', p.proowner))::text from pg_proc p where p.proname in ('turing_ping_v1', 'whimwren_worker_due_v1')
  union all select 'fndef', p.oid::regprocedure::text, pg_get_functiondef(p.oid) from pg_proc p where p.proname = 'whimwren_worker_due_v1'
  union all select 'nspacl', n.nspname, coalesce(n.nspacl, acldefault('n', n.nspowner))::text from pg_namespace n where n.nspname in ('public', 'whimwren_private')
  union all select 'dbacl', d.datname, coalesce(d.datacl, acldefault('d', d.datdba))::text from pg_database d where d.datname = current_database()
  union all select 'policy', y.polname, array_to_string(array(select g.rolname from unnest(y.polroles) o join pg_roles g on g.oid = o order by 1), ',')
    from pg_policy y
  union all select 'backup', kind, count(*)::text from whimwren_private.b8_fn14_backup_v1 group by kind
  order by 1, 2`;

test('B8 role successors: new roles mirror the old ones, gateway accepts both names, rollback restores it all',
  { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-b8-role-successors-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hex(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let admin;
  try {
    await startCluster(server);
    admin = server.getPgClient();
    await admin.connect();
    // The client translates to the old names until whimwren_private exists (legacy-name-fixture.mjs).
    await admin.query('do $expand$ begin create schema whimwren_private; end $expand$');
    await admin.query(FIXTURE);
    const sql = await fs.readFile(path.join(root, 'supabase/migrations', MIGRATION), 'utf8');
    const rollbackSql = await fs.readFile(path.join(root, 'supabase/rollback', MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8');
    const rows = async (text) => (await admin.query(text)).rows;
    const before = await rows(STATE);
    const asRole = async (role, text) => {
      await admin.query('begin');
      try { await admin.query(`set local role ${role}`); return (await admin.query(text)).rows; }
      finally { await admin.query('rollback'); }
    };

    await t.test('the new roles get the old roles\' memberships, settings, privileges and policy targets', async () => {
      await admin.query(sql);
      const after = await rows(STATE);
      const get = (k, name) => after.find((r) => r.k === k && r.name === name)?.v;
      assert.equal(get('role', 'whimwren_worker_gateway'), 'falsefalse-1');
      assert.equal(get('role', 'whimwren_release_turing'), 'truefalse-1');
      assert.equal(get('member', 'authenticator>whimwren_worker_gateway'), get('member', 'authenticator>clued_worker_gateway'));
      assert.equal(get('setting', 'whimwren_worker_gateway'), 'statement_timeout=3s');
      assert.equal(get('policy', 'turing_insert_v1'), 'clued_release_turing,whimwren_release_turing');
      assert.match(get('colacl', 'digest'), /whimwren_release_turing=ar\/postgres/);
      assert.match(get('colacl', 'id'), /whimwren_release_turing=r\/postgres/);
      assert.match(get('fnacl', 'whimwren_private.turing_ping_v1()'), /whimwren_release_turing=X\/postgres/);
      assert.match(get('fnacl', 'whimwren_worker_due_v1(text)'), /whimwren_worker_gateway=X\/postgres/);
      assert.match(get('nspacl', 'public'), /whimwren_worker_gateway=U/);
      assert.match(get('nspacl', 'whimwren_private'), /whimwren_release_turing=U/);
      assert.match(get('dbacl', 'postgres'), /whimwren_release_turing=c\/postgres/);
      assert.equal(get('backup', 'b8role_gateway_fn'), '1');
      assert.equal(get('backup', 'b8role_policy'), '1');
      // the gateway function runs for either role and refuses anyone else
      assert.deepEqual(await asRole('whimwren_worker_gateway', `select public.whimwren_worker_due_v1('{"role":"whimwren_worker_gateway"}') v`), [{ v: 'due' }]);
      assert.deepEqual(await asRole('clued_worker_gateway', `select public.whimwren_worker_due_v1('{"role":"clued_worker_gateway"}') v`), [{ v: 'due' }]);
      await assert.rejects(admin.query(`select public.whimwren_worker_due_v1('{"role":"whimwren_worker_gateway"}')`), /gateway only/);
      await assert.rejects(asRole('whimwren_worker_gateway', `select public.whimwren_worker_due_v1('{"role":"anon"}')`), /gateway only/);
      assert.deepEqual(await asRole('whimwren_release_turing', 'select whimwren_private.turing_ping_v1() v'), [{ v: 1 }]);
    });

    await t.test('a second run changes nothing', async () => {
      const once = await rows(STATE);
      await admin.query(sql);
      assert.deepEqual(await rows(STATE), once);
    });

    await t.test('the rollback file restores the database exactly, and the migration applies again', async () => {
      const applied = await rows(STATE);
      await admin.query(rollbackSql);
      assert.deepEqual(await rows(STATE), before);
      await admin.query(sql);
      assert.deepEqual(await rows(STATE), applied);
    });

    // The hosted postgres is not a superuser: it created the new roles, so it holds them with admin but without
    // inherit. Here such a role owns the database objects, runs the migration and then the rollback file.
    await t.test('a non-superuser holding the new roles with admin but without inherit can roll back', async () => {
      await admin.query(rollbackSql);
      await admin.query(`create role managed login createrole nosuperuser;
        alter database postgres owner to managed;
        alter schema public owner to managed;
        alter schema whimwren_private owner to managed;
        alter table whimwren_private.attestations owner to managed;
        alter table whimwren_private.b8_fn14_backup_v1 owner to managed;
        alter function whimwren_private.turing_ping_v1() owner to managed;
        alter function public.whimwren_worker_due_v1(text) owner to managed`);
      const owned = await rows(STATE);
      await admin.query('set session authorization managed');
      try {
        await admin.query(sql);
        assert.deepEqual(await rows(`select r.rolsuper, m.roleid::regrole::text role, m.admin_option, m.inherit_option
          from pg_roles r join pg_auth_members m on m.member = r.oid
          where r.rolname = current_user and m.roleid::regrole::text like 'whimwren%' order by 2`), [
          { rolsuper: false, role: 'whimwren_release_turing', admin_option: true, inherit_option: false },
          { rolsuper: false, role: 'whimwren_worker_gateway', admin_option: true, inherit_option: false },
        ]);
        await admin.query(rollbackSql);
      } finally {
        await admin.query('rollback').catch(() => {});
        await admin.query('reset session authorization; reset search_path; reset lock_timeout');
      }
      assert.deepEqual(await rows(`select rolname from pg_roles where rolname like 'whimwren%'`), []);
      assert.deepEqual(await rows(STATE), owned);
    });
  } finally {
    await admin?.end().catch(() => {});
    await stopCluster(server);
  }
});

// The release step (scripts/gateway-token-rotate.mjs) takes a new gateway token only if this call, made as
// whimwren_worker_gateway with the request body { p_token_hash: sha256(token) }, answers status ok
// (tests/gateway-token-rotate.test.mjs holds the probe to that body). The function is the one the migrations build.
test('B8 role successors: the real whimwren_worker_due_v1 answers the new gateway role for the probe\'s request',
  { timeout: 600000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-b8-worker-due-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hex(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let db;
  try {
    await startCluster(server);
    db = server.getPgClient();
    await db.connect();
    await db.query(PLATFORM_SQL);
    const migrations = path.join(root, 'supabase/migrations');
    for (const name of (await fs.readdir(migrations)).filter(n => n.endsWith('.sql') && n <= MIGRATION).sort()) {
      try { await db.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await db.query('reset statement_timeout; reset lock_timeout; reset search_path');
    const token = `${hex()}.${hex()}.${hex()}`;
    const probe = async (body) => {
      await db.query('begin');
      try {
        await db.query('set local role whimwren_worker_gateway');
        await db.query("select set_config('request.headers', $1, true)", [JSON.stringify({ authorization: `Bearer ${token}` })]);
        const names = Object.keys(body);
        return (await db.query(`select public.whimwren_worker_due_v1(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) v`,
          Object.values(body))).rows[0].v;
      } finally { await db.query('rollback'); }
    };
    const sha = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
    const answer = await probe({ p_token_hash: sha(token) });
    assert.equal(answer.status, 'ok');
    assert.ok(answer.due);
    await assert.rejects(probe({ p_token_hash: sha('another token') }), { code: '42501' });
    await assert.rejects(probe({ bearer: null }), { code: '42883' });
  } finally {
    await db?.end().catch(() => {});
    await stopCluster(server);
  }
});
