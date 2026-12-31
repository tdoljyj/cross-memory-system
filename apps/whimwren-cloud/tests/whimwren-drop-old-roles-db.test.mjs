// Whimwren rename, last database roles (20261231233000): the four earlier roles are gone, the gateway functions
// accept only the successor's name, the successor keeps working, and the rollback file brings the earlier roles back.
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
const hex = () => crypto.randomBytes(16).toString('hex');
const OLD = ['clued_release_turing', 'clued_storage_source_reader_v2', 'clued_storage_source_runtime_v2', 'clued_worker_gateway'];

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
      (select count(*)::int from pg_proc where prosrc ~ 'clued_(release_turing|storage_source_reader_v2|storage_source_runtime_v2|worker_gateway)') functions,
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
    assert.ok(before.functions >= 5, `functions naming an old role before: ${before.functions}`);
    const successorBefore = await due('whimwren_worker_gateway');

    await t.test('after the migration nothing names the earlier roles and the successor answers as before', async () => {
      await db.query(sql);
      const after = await state();
      assert.deepEqual(after.roles, []);
      assert.equal(after.functions, 0);
      assert.ok(after.policies.length > 0 && after.policies.every(p => !p.includes('clued_')), after.policies.join());
      assert.equal(await due('whimwren_worker_gateway'), successorBefore);
    });

    await t.test('a second run changes nothing', async () => {
      const once = await state();
      await db.query(sql);
      assert.deepEqual(await state(), once);
    });

    await t.test('the rollback file restores the roles, functions and policies, and the migration applies again', async () => {
      await db.query(rollbackSql);
      assert.deepEqual(await state(), before);
      assert.equal(await due('clued_worker_gateway'), successorBefore);
      await db.query(sql);
      assert.deepEqual((await state()).roles, []);
    });
  } finally {
    await db?.end().catch(() => {});
    await stopCluster(server);
  }
});
