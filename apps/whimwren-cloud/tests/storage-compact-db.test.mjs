// Storage compaction, batch 1 (Task 204962b1): the two migrations give back the space of the memory table and of the
// two large receipt indexes without removing a row. A real PostgreSQL replays every migration before them, and each
// one is applied the way the release workflow's migrate mode does (one plpgsql EXECUTE in one transaction).
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { until } from '../../../scripts/ci/test-clock-guard.mjs';
import { MIGRATE_MODE_SQL, PLATFORM_SQL } from '../scripts/production-schema-drift.mjs';
import { main as sizeGate } from '../scripts/migration-size-gate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrations = path.join(root, 'supabase/migrations');
const MEMORIES_MIGRATION = '20261224060000_memories_compact_v1.sql';
const INDEXES_MIGRATION = '20261224061000_receipt_indexes_rebuild_v1.sql';
const INDEXES = ['clued_audit_receipts_object_lookup_idx', 'clued_audit_receipts_stream_idx'];
// What a statement may commonly run for. The whole file is one DO statement in migrate mode, so its attempts and
// pauses together must end inside this; a session that ran longer would fail with 57014 instead of 55P03.
const STATEMENT_LIMIT = '120s';
const ATTEMPTS = 5;
const uuid = () => crypto.randomUUID();
const text = name => fs.readFile(path.join(migrations, name), 'utf8');

// The release workflow's migrate mode: the whole file is one EXECUTE inside one transaction. `before` is what that
// transaction already did when the file starts (the first file of a run consumes the grant, which writes a receipt).
async function migrate(client, sql, before) {
  await client.query('begin');
  try {
    if (before) await before(client);
    await client.query("select set_config('clued.migration_text', $1, true)", [sql]);
    await client.query(MIGRATE_MODE_SQL);
    await client.query('set constraints all immediate');
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }
}

test('storage compaction: memory table and receipt indexes are rewritten without losing anything',
  async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-storage-compact-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: uuid(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(message + '\n'); } });
  const clients = [];
  const connect = async () => { const db = server.getPgClient(); clients.push(db); await db.connect(); return db; };
  try {
    await startCluster(server);
    const admin = await connect();
    await admin.query(PLATFORM_SQL);
    const names = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const name of names.filter(name => name < MEMORIES_MIGRATION)) {
      try { await admin.query(await text(name)); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    const holder = await connect();
    const watcher = await connect();
    const one = async (sql, args) => (await admin.query(sql, args)).rows[0];
    const size = async name => Number((await one('select pg_relation_size($1::regclass) n', [name])).n);
    const digest = async table => one(`select count(*)::int n, md5(string_agg(to_jsonb(x)::text, ',' order by x.id)) d
      from public.${table} x`);
    // Everything about the two tables that a rewrite must leave as it was.
    const shape = async table => ({
      constraints: (await admin.query(`select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d, convalidated
        from pg_constraint where conrelid = $1::regclass or confrelid = $1::regclass order by 1, 2`, [`public.${table}`])).rows,
      triggers: (await admin.query(`select tgname, tgenabled, pg_get_triggerdef(oid) d from pg_trigger
        where tgrelid = $1::regclass and not tgisinternal order by 1`, [`public.${table}`])).rows,
      indexes: (await admin.query(`select c.relname, pg_get_indexdef(i.indexrelid) d, i.indisvalid, i.indisclustered
        from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass order by 1`, [`public.${table}`])).rows,
    });

    const owner = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'compact@example.invalid',now())", [owner]);
    await admin.query(`insert into public.whimwren_memories(user_id,title,content)
      select $1, 'compact ' || g, repeat(md5(g::text), 30) from generate_series(1, 3000) g`, [owner]);
    // What the profile-scope backfill did in production: one new version of every row, the old ones left as holes.
    await admin.query('set session_replication_role=replica');
    await admin.query('update public.whimwren_memories set updated_at = updated_at');
    await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version)
      select $1, 'ctx-' || md5(g::text), 'compact_probe', 'probe', gen_random_uuid()::text, 1 from generate_series(1, 40000) g`, [owner]);
    await admin.query("delete from public.whimwren_audit_receipts where operation = 'compact_probe' and random() < 0.7");
    await admin.query('set session_replication_role=origin');

    await admin.query(`set statement_timeout = '${STATEMENT_LIMIT}'`);
    // The lock waits on the table that are pending right now, one `waitstart` for each attempt that is queuing.
    const waits = async table => (await watcher.query(`select waitstart::text w from pg_locks
      where relation = $1::regclass and not granted and waitstart is not null`, [`public.${table}`])).rows.map(row => row.w);
    const state = async table => ({ rows: await digest(table), shape: await shape(table), heap: await size(`public.${table}`),
      indexes: (await one('select pg_indexes_size($1::regclass) n', [`public.${table}`])).n });
    const heldThroughout = async (table, name) => {
      const sql = await text(name);
      const before = await state(table);
      await holder.query(`begin; lock table public.${table} in row exclusive mode`); // a writer that does not finish
      let done = false, idle = 0;
      const seen = new Set();
      const outcome = migrate(admin, sql).then(() => null, error => error).finally(() => { done = true; });
      try {
        await until(async () => {
          const now = await waits(table);
          now.forEach(wait => seen.add(wait));
          if (seen.size > 0 && now.length === 0 && !done) idle += 1; // out of the queue between two attempts
          return done || seen.size > ATTEMPTS;
        }, `${name} to give up`);
        assert.equal((await outcome)?.code, '55P03');
      } finally {
        await holder.query('rollback');
        await outcome;
      }
      assert.equal(seen.size, ATTEMPTS, 'attempts');
      assert.ok(idle > 0, 'readers are not kept behind it between attempts');
      assert.deepEqual(await state(table), before);
    };
    const releasedMidway = async (table, name, before) => {
      const sql = await text(name);
      await holder.query(`begin; lock table public.${table} in row exclusive mode`);
      let done = false;
      const outcome = migrate(admin, sql, before).then(() => null, error => error).finally(() => { done = true; });
      try {
        await until(async () => done || (await waits(table)).length > 0, `${name} to queue for ${table}`);
        assert.equal(done, false, 'the migration needs the lock');
        await until(async () => done || (await waits(table)).length === 0, `${name} to leave the queue`);
      } finally { await holder.query('rollback'); }
      const error = await outcome;
      if (error) throw error;
    };

    await t.test('memories: a lock held throughout ends in 55P03 after a bounded number of attempts and nothing changed', async () => {
      await heldThroughout('whimwren_memories', MEMORIES_MIGRATION);
    });

    await t.test('memories: after the lock is released a retry rewrites the heap; rows, keys, triggers and indexes unchanged', async () => {
      const rows = await digest('whimwren_memories'), before = await shape('whimwren_memories');
      const heap = await size('public.whimwren_memories');
      assert.equal(rows.n, 3000);
      assert.ok(before.triggers.length > 0 && before.constraints.some(c => /FOREIGN KEY/.test(c.d)));
      await releasedMidway('whimwren_memories', MEMORIES_MIGRATION);
      const after = await size('public.whimwren_memories');
      t.diagnostic(`whimwren_memories heap: ${heap} -> ${after} bytes`);
      assert.ok(after <= heap * 2 / 3, `heap ${heap} -> ${after}`);
      assert.deepEqual(await digest('whimwren_memories'), rows);
      assert.deepEqual(await shape('whimwren_memories'), before);
      assert.ok(before.indexes.every(index => !index.indisclustered), 'no clustering mark left behind');
    });

    await t.test('receipt indexes: a lock held throughout ends in 55P03 after a bounded number of attempts and nothing changed', async () => {
      await heldThroughout('whimwren_audit_receipts', INDEXES_MIGRATION);
    });

    await t.test('receipt indexes: after the lock is released both are rebuilt smaller and autovacuum starts at 5%', async () => {
      const before = await shape('whimwren_audit_receipts');
      const sizes = await Promise.all(INDEXES.map(name => size(`public.${name}`)));
      const count = (await digest('whimwren_audit_receipts')).n;
      // This file can be the first of a run, where the grant's receipt is written before it in the same transaction.
      let rows;
      await releasedMidway('whimwren_audit_receipts', INDEXES_MIGRATION, async client => {
        await client.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type)
          values($1,'door','compact_probe','probe')`, [owner]);
        rows = await digest('whimwren_audit_receipts'); // same connection as the migration: sees its own insert
      });
      for (const [index, name] of INDEXES.entries()) {
        const after = await size(`public.${name}`);
        t.diagnostic(`${name}: ${sizes[index]} -> ${after} bytes`);
        assert.ok(after < sizes[index] * 0.7, `${name} ${sizes[index]} -> ${after}`);
      }
      assert.equal(rows.n, count + 1);
      assert.deepEqual(await digest('whimwren_audit_receipts'), rows);
      assert.deepEqual(await shape('whimwren_audit_receipts'), before);
      const { reloptions } = await one("select reloptions from pg_class where oid = 'public.whimwren_audit_receipts'::regclass");
      assert.ok(reloptions?.includes('autovacuum_vacuum_scale_factor=0.05'), `reloptions ${reloptions}`);
    });

    await t.test('the capacity gate passes both files above its threshold', () => {
      const output = [];
      const code = sizeGate(['--size-bytes', '445644800', '--files',
        [MEMORIES_MIGRATION, INDEXES_MIGRATION].map(name => path.join(migrations, name)).join(',')],
      { log: line => output.push(line), error: line => output.push(line) });
      assert.equal(code, 0, output.join('\n'));
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
