// Whimwren rename, database roles (20261231233000): three earlier roles are gone, the earlier gateway role stays for the
// sealed node package, the gateway keeps working, and the rollback file brings the removed roles back. Then the last
// earlier role, the gateway one, goes too (20270101220000), with the same checks at the end of the chain before it.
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
const MIGRATION = '20261231233000_whimwren_drop_old_roles_v1.sql';
const GATEWAY_MIGRATION = '20270101220000_whimwren_drop_old_gateway_role_v1.sql';
const hex = () => crypto.randomBytes(16).toString('hex');
const OLD = ['clued_release_turing', 'clued_storage_source_reader_v2', 'clued_storage_source_runtime_v2'];

test('the earlier database roles are removed, the successors keep working, and the rollback brings them back',
  { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-drop-old-roles-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hex(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let db;
  try {
    await startCluster(server);
    db = server.getPgClient();
    await db.connect();
    await db.query(PLATFORM_SQL);
    // Production made the two logins by hand, before the chain mirrored them.
    await db.query('create role clued_release_turing login noinherit; create role clued_storage_source_runtime_v2 login connection limit 2');
    for (const setting of ['default_transaction_read_only = on', "statement_timeout = '15s'",
      "idle_in_transaction_session_timeout = '15s'", "lock_timeout = '5s'"]) {
      await db.query(`alter role clued_storage_source_runtime_v2 set ${setting}`);
    }
    const migrations = path.join(root, 'supabase/migrations');
    for (const name of (await fs.readdir(migrations)).filter(n => n.endsWith('.sql') && n < MIGRATION).sort()) {
      try { await db.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await db.query('reset statement_timeout; reset lock_timeout; reset search_path');
    // Also made by hand in production: the policies that name both release logins.
    await db.query(`create policy release_turing_probe_v1 on whimwren_private.currentness_transport_attestations
      for select to clued_release_turing, whimwren_release_turing using (true)`);
    const sql = await fs.readFile(path.join(migrations, MIGRATION), 'utf8');
    const rollbackSql = await fs.readFile(path.join(root, 'supabase/rollback', MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8');
    const state = async () => (await db.query(`select
      (select coalesce(jsonb_agg(rolname order by rolname), '[]') from pg_roles where rolname = any($1)) roles,
      (select count(*)::int from pg_proc where prosrc ~ 'clued_(release_turing|storage_source_reader_v2|storage_source_runtime_v2)') functions,
      (select coalesce(jsonb_agg(schemaname || '.' || policyname || ' ' || roles::text order by 1), '[]') from pg_policies
        where roles::text ~ 'release_turing') policies`, [OLD])).rows[0];
    const due = async (role) => {
      await db.query('begin');
      try {
        await db.query(`set local role ${role}`);
        return (await db.query(`select public.whimwren_worker_due_v1('not-a-token')->>'status' s`)).rows[0].s;
      } catch (error) { return error.message; } finally { await db.query('rollback'); }
    };
    const before = await state();
    assert.deepEqual(before.roles, OLD);
    assert.equal(before.functions, 0);
    const successorBefore = await due('whimwren_worker_gateway');

    await t.test('after the migration the three roles are gone and both gateway names answer as before', async () => {
      await db.query(sql);
      const after = await state();
      assert.deepEqual(after.roles, []);
      assert.equal(after.functions, 0);
      assert.ok(after.policies.length > 0 && after.policies.every(p => !p.includes('clued_')), after.policies.join());
      assert.equal(await due('whimwren_worker_gateway'), successorBefore);
      assert.equal(await due('clued_worker_gateway'), successorBefore);
    });

    await t.test('a second run changes nothing', async () => {
      const once = await state();
      await db.query(sql);
      assert.deepEqual(await state(), once);
    });

    await t.test('the rollback file restores the roles and policies, and the migration applies again', async () => {
      await db.query(rollbackSql);
      assert.deepEqual(await state(), before);
      await db.query(sql);
      assert.deepEqual((await state()).roles, []);
    });

    await t.test('the earlier gateway role goes with its privileges, the successor answers as before, and the rollback works', async () => {
      for (const name of (await fs.readdir(migrations)).filter(n => n.endsWith('.sql') && n > MIGRATION && n < GATEWAY_MIGRATION).sort()) {
        try { await db.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
        catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      }
      await db.query('reset statement_timeout; reset lock_timeout; reset search_path');
      const gatewaySql = await fs.readFile(path.join(migrations, GATEWAY_MIGRATION), 'utf8');
      const gatewayRollback = await fs.readFile(path.join(root, 'supabase/rollback', GATEWAY_MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8');
      // What the role holds directly, its memberships and its attributes. The rollback gives the privileges back through
      // membership of the successor, so they are compared as effective ones.
      const mayRun = async (names) => (await db.query(`select bool_and(has_function_privilege('clued_worker_gateway', f, 'EXECUTE')) ok
        from unnest($1::text[]) f`, [names])).rows[0].ok;
      const held = async () => (await db.query(`select
        (select jsonb_agg(p.oid::regprocedure::text order by p.oid::regprocedure::text) from pg_proc p
          join pg_roles o on o.rolname = 'clued_worker_gateway'
          where exists (select from aclexplode(p.proacl) a where a.grantee = o.oid)) functions,
        (select jsonb_agg(m.roleid::regrole::text order by 1) from pg_auth_members m
          join pg_roles o on o.oid = m.member and o.rolname = 'clued_worker_gateway') member_of,
        (select to_jsonb(o) - 'oid' from pg_roles o where o.rolname = 'clued_worker_gateway') role`)).rows[0];
      const start = await held();
      assert.ok(start.role && start.functions.length > 0);
      const answer = await due('whimwren_worker_gateway');
      assert.equal(await due('clued_worker_gateway'), answer);

      await db.query(gatewaySql);
      assert.equal((await held()).role, null);
      assert.equal(await due('whimwren_worker_gateway'), answer);
      // SET ROLE cannot show this here: the test client retries a missing old role name with the new one.
      assert.equal((await db.query(`select count(*)::int n from pg_roles where rolname = 'clued_worker_gateway'`)).rows[0].n, 0);
      await db.query(gatewaySql);

      await db.query(gatewayRollback);
      const back = await held();
      assert.deepEqual(back.role, start.role);
      assert.deepEqual(back.member_of, [...new Set([...(start.member_of ?? []), 'whimwren_worker_gateway'])].sort());
      assert.equal(await mayRun(start.functions), true);
      assert.equal(await due('clued_worker_gateway'), answer);
      await db.query(gatewaySql);
      assert.equal((await held()).role, null);

      // A function that still names the role is moved to the new name before the role goes.
      await db.query(gatewayRollback);
      await db.query(`create function public.zz_names_old_role() returns text language sql as $$ select 'clued_worker_gateway' $$`);
      await db.query(gatewaySql);
      assert.equal((await db.query('select public.zz_names_old_role() name')).rows[0].name, 'whimwren_worker_gateway');
      assert.equal((await held()).role, null);
    });
  } finally {
    await db?.end().catch(() => {});
    await stopCluster(server);
  }
});
