// Storage compaction (Task 204962b1): the migrations give back the space of the memory table and the two large receipt
// indexes (batch 1) and of five smaller tables (batch 2) without removing a row. A real PostgreSQL replays every
// migration before them, and each one is applied the way the release workflow's migrate mode does (one plpgsql EXECUTE
// in one transaction).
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
import { judgeRewrites, main as sizeGate } from '../scripts/migration-size-gate.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrations = path.join(root, 'supabase/migrations');
const MEMORIES_MIGRATION = '20261224060000_memories_compact_v1.sql';
const INDEXES_MIGRATION = '20261224061000_receipt_indexes_rebuild_v1.sql';
const INDEXES = ['clued_audit_receipts_object_lookup_idx', 'clued_audit_receipts_stream_idx'];
// What a statement may commonly run for. The whole file is one DO statement in migrate mode, so its attempts and
// pauses together must end inside this; a session that ran longer would fail with 57014 instead of 55P03.
const STATEMENT_LIMIT = '120s';
// The one table of batch 2 whose schema is not built by migrations/: the production ledger holds it as history only.
const MTPE_SCHEMA = path.join(root, 'supabase/ledger/history-only/20260917050022_mtpe_m0_p1_schema.sql');
// Batch 2, one file a table. `seed` fills $1 rows of the owner $2; `rewrite` then writes a new version of every row,
// with the large column written again, and leaves the old ones as holes.
const LARGE = `(select string_agg(md5(g::text || '-' || i), '') from generate_series(1, 80) i)`;
const BATCH_2 = [
  { file: '20261224225000_sessions_compact_v1.sql', table: 'public.whimwren_continuity_sessions', rows: 1000,
    seed: `insert into public.whimwren_continuity_sessions(user_id,binding_id,context_key,token_hash,restored_version,
        restored_currentness_vector)
      select $2::uuid, gen_random_uuid(), 'compact', md5(g::text) || md5('t' || g), 1, jsonb_build_object('v', ${LARGE})
      from generate_series(1, $1::int) g`,
    rewrite: "set restored_currentness_vector = restored_currentness_vector || '{}'::jsonb" },
  { file: '20261224225100_claim_admissions_compact_v1.sql', table: 'whimwren_private.work_claim_execution_admissions_v1',
    rows: 3000,
    seed: `insert into whimwren_private.work_claim_execution_admissions_v1(user_id,claim_id,execution_epoch,ci_binding_id,
        repository,head_sha,target_branch,resources_digest)
      select $2::uuid, gen_random_uuid(), 1, gen_random_uuid(), 'fixture/compact', md5(g::text) || '00000000', 'main',
        md5(g::text) from generate_series(1, $1::int) g`,
    rewrite: 'set execution_epoch = execution_epoch + 1' },
  { file: '20261224225200_verdict_table_compact_v1.sql', table: 'mtpe_m0.verdict_table', rows: 1000,
    seed: `insert into mtpe_m0.verdict_table(snapshot_id,object_key,object_source_kind,object_source_id,classification,
        evidence_note)
      select $2::uuid, 'compact:' || g, 'receipt', g::text, 'NON_GOVERNANCE', ${LARGE} from generate_series(1, $1::int) g`,
    rewrite: "set evidence_note = evidence_note || ''" },
  { file: '20261224225300_imprint_history_compact_v1.sql', table: 'whimwren_private.imprint_record_history_v1', rows: 1000,
    seed: `insert into whimwren_private.imprint_record_history_v1(user_id,record_id,version,scope,envelope,envelope_sha256)
      select $2::uuid, r.id, 1, 'global', jsonb_build_object('id', r.id, 'version', 1, 'content', ${LARGE}),
        md5(g::text) || md5('e' || g) from generate_series(1, $1::int) g,
        lateral (select md5('record' || g)::uuid id) r`,
    rewrite: "set envelope = envelope || '{}'::jsonb" },
  { file: '20261224225400_work_claims_compact_v1.sql', table: 'whimwren_private.work_claims_v1', rows: 3000,
    seed: `insert into whimwren_private.work_claims_v1(user_id,task_id,context_key,holder_binding_id,write_set,fence,
        expires_at,hard_deadline_at,status,idempotency_key)
      select $2::uuid, gen_random_uuid(), 'compact', gen_random_uuid(), array[md5(g::text)], 1, now() + interval '1 hour',
        now() + interval '2 hours', 'RELEASED', 'compact-' || g from generate_series(1, $1::int) g`,
    rewrite: 'set lease_version = lease_version + 1' },
];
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
    const qualified = table => (table.includes('.') ? table : `public.${table}`);
    const digest = async table => one(`select count(*)::int n, md5(string_agg(to_jsonb(x)::text, ',' order by x.id)) d
      from ${qualified(table)} x`);
    // Everything about a table's constraints, triggers and indexes that a rewrite must leave as it was.
    const shape = async table => ({
      constraints: (await admin.query(`select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d, convalidated
        from pg_constraint where conrelid = $1::regclass or confrelid = $1::regclass order by 1, 2`, [qualified(table)])).rows,
      triggers: (await admin.query(`select tgname, tgenabled, pg_get_triggerdef(oid) d from pg_trigger
        where tgrelid = $1::regclass and not tgisinternal order by 1`, [qualified(table)])).rows,
      indexes: (await admin.query(`select c.relname, pg_get_indexdef(i.indexrelid) d, i.indisvalid, i.indisclustered
        from pg_index i join pg_class c on c.oid = i.indexrelid where i.indrelid = $1::regclass order by 1`, [qualified(table)])).rows,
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
    const waits = async (table, observer = watcher) => (await observer.query(`select waitstart::text w from pg_locks
      where relation = $1::regclass and not granted and waitstart is not null`, [qualified(table)])).rows.map(row => row.w);
    const state = async table => ({ shape: await shape(table), heap: await size(qualified(table)),
      rows: await one(`select count(*)::int n, md5(string_agg(to_jsonb(x)::text, ',' order by to_jsonb(x)::text)) d
        from ${qualified(table)} x`),
      indexes: (await one('select pg_indexes_size($1::regclass) n', [qualified(table)])).n });
    const heldThroughout = async (table, name, { runner = admin, blocker = holder, observer = watcher } = {}) => {
      const sql = await text(name);
      const before = await state(table);
      await blocker.query(`begin; lock table ${qualified(table)} in row exclusive mode`); // a writer that does not finish
      let done = false, idle = 0;
      const seen = new Set();
      const outcome = migrate(runner, sql).then(() => null, error => error).finally(() => { done = true; });
      try {
        await until(async () => {
          const now = await waits(table, observer);
          now.forEach(wait => seen.add(wait));
          if (seen.size > 0 && now.length === 0 && !done) idle += 1; // out of the queue between two attempts
          return done || seen.size > ATTEMPTS;
        }, `${name} to give up`);
        assert.equal((await outcome)?.code, '55P03');
      } finally {
        await blocker.query('rollback');
        await outcome;
      }
      assert.equal(seen.size, ATTEMPTS, 'attempts');
      assert.ok(idle > 0, 'readers are not kept behind it between attempts');
      assert.deepEqual(await state(table), before);
    };
    const releasedMidway = async (table, name, before) => {
      const sql = await text(name);
      await holder.query(`begin; lock table ${qualified(table)} in row exclusive mode`);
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

    // Batch 2: everything released before it, on a database that does not have the mtpe_m0 schema yet.
    await admin.query('reset statement_timeout');
    for (const name of names.filter(name => name > INDEXES_MIGRATION && name < BATCH_2[0].file)) {
      try { await admin.query(await text(name)); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }

    await t.test('verdict table: a database built without the mtpe_m0 schema applies the file and stays without it', async () => {
      const { file, table } = BATCH_2.find(item => item.table === 'mtpe_m0.verdict_table');
      assert.equal((await one('select to_regclass($1) r', [table])).r, null);
      await migrate(admin, await text(file));
      assert.equal((await one('select to_regclass($1) r', [table])).r, null);
    });

    await admin.query(await fs.readFile(MTPE_SCHEMA, 'utf8'));
    await admin.query('set session_replication_role=replica'); // the rows need no parents and no trigger runs
    for (const { table, rows, seed, rewrite } of BATCH_2) {
      await admin.query(seed, [rows, owner]);
      await admin.query(`update ${table} ${rewrite}`);
    }
    await admin.query('set session_replication_role=origin');
    await admin.query(`set statement_timeout = '${STATEMENT_LIMIT}'`);

    // Row contents and everything about the table that a rewrite must leave as it was.
    const kept = async table => ({
      rows: await one(`select count(*)::int n, md5(string_agg(to_jsonb(x)::text, ',' order by to_jsonb(x)::text)) d
        from ${table} x`),
      shape: await shape(table),
      table: await one(`select relacl::text acl, relrowsecurity, relforcerowsecurity, reloptions,
        (select jsonb_agg(to_jsonb(p) order by p.polname) from pg_policy p where p.polrelid = c.oid) policies,
        (select jsonb_agg(a.attname || ' ' || a.attacl::text order by a.attnum) from pg_attribute a
          where a.attrelid = c.oid and a.attacl is not null) columns
        from pg_class c where c.oid = $1::regclass`, [table]),
    });
    const total = async table => Number((await one('select pg_total_relation_size($1::regclass) n', [table])).n);

    await t.test('batch 2: a lock held throughout ends each file in 55P03 after five attempts and nothing changed', async () => {
      // The five files wait at the same time, each on its own connections.
      await Promise.all(BATCH_2.map(async ({ file, table }) => {
        const runner = await connect(), blocker = await connect(), observer = await connect();
        await runner.query(`set statement_timeout = '${STATEMENT_LIMIT}'`);
        await heldThroughout(table, file, { runner, blocker, observer });
      }));
    });

    for (const { file, table, rows } of BATCH_2) {
      await t.test(`${table}: after the lock is released a retry rewrites it smaller and keeps everything`, async () => {
        const before = await kept(table), size = await total(table);
        assert.equal(before.rows.n, rows);
        assert.ok(before.shape.indexes.length > 0 && before.shape.constraints.some(c => /PRIMARY KEY/.test(c.d)));
        await releasedMidway(table, file);
        const after = await total(table);
        t.diagnostic(`${table}: ${size} -> ${after} bytes`);
        assert.ok(after <= size * 3 / 4, `${table} ${size} -> ${after}`);
        assert.deepEqual(await kept(table), before);
        assert.ok(before.shape.indexes.every(index => !index.indisclustered), 'no clustering mark left behind');
      });
    }

    await t.test('the capacity gate passes every file above its threshold and finds no unfiltered update', async () => {
      const files = [MEMORIES_MIGRATION, INDEXES_MIGRATION, ...BATCH_2.map(item => item.file)];
      const output = [];
      const code = sizeGate(['--size-bytes', '445644800', '--files', files.map(name => path.join(migrations, name)).join(',')],
        { log: line => output.push(line), error: line => output.push(line) });
      assert.equal(code, 0, output.join('\n'));
      for (const name of files) assert.deepEqual(judgeRewrites(await text(name)), [], name);
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
