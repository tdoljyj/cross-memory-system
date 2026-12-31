// What the capacity gate (scripts/migration-size-gate.mjs) relies on when it does not count SELECT ... INTO tokenized from
// a string literal (FABLE-prod-db-shrink-v2-20261124 §13): PL/pgSQL's EXECUTE refuses SELECT ... INTO with SQLSTATE 0A000
// ("EXECUTE of SELECT ... INTO is not implemented"), so a migration cannot create a table that way.
// If this test turns red, PostgreSQL has started to accept it: the gate must then count SELECT ... INTO in the literal of
// an EXECUTE again (tighten the rule in the same change).
import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { missingMigrations, readbackSql, releaseRequirements } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs';
import { MIGRATE_MODE_SQL, PLATFORM_SQL } from '../scripts/production-schema-drift.mjs';
import { judgeMigration, judgeRewrites, main as sizeGate } from '../scripts/migration-size-gate.mjs';


test('EXECUTE of SELECT ... INTO fails with 0A000 and creates no table', { timeout: 300000 }, async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-size-gate-db-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: crypto.randomUUID(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let db;
  try {
    await startCluster(server);
    db = server.getPgClient();
    await db.connect();
    for (const sql of [
      "do $$ begin execute 'select 1 as a into public.size_gate_probe'; end $$",
      "do $$ declare q text := 'select 1 as a into public.size_gate_probe'; begin execute q; end $$",
    ]) {
      await assert.rejects(db.query(sql), (error) => {
        assert.equal(error.code, '0A000', `${sql}: ${error.message}`);
        return true;
      });
      const { rows } = await db.query("select to_regclass('public.size_gate_probe') as probe");
      assert.equal(rows[0].probe, null, sql);
    }
    // The same text at top level does create the table: that is the only SELECT ... INTO the gate counts.
    await db.query('select 1 as a into public.size_gate_probe');
    const { rows } = await db.query("select to_regclass('public.size_gate_probe')::text as probe");
    assert.equal(rows[0].probe, 'size_gate_probe');
  } finally {
    await db?.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

test('舰队回读在隔离 PostgreSQL 中仅用只读身份核验账本摘要和接口', async () => {
  const databaseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-migration-readback-'));
  const server = newCluster({ databaseDir, user: 'postgres', password: 'fixture-local', persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS], onLog() {} });
  const root = new URL('../../../', import.meta.url);
  const plan = releaseRequirements('a'.repeat(40), file => readFileSync(new URL(file, root)));
  let client;
  try {
    await startCluster(server);
    client = server.getPgClient();
    await client.connect();
    await client.query(`
      create schema whimwren_private;
      create schema supabase_migrations;
      create role fleet_test_reader;
      create role fleet_test_caller login;
      create role anon;
      create role authenticated;
      create role service_role;
      create role clued_worker_gateway;
      grant usage on schema whimwren_private, supabase_migrations to fleet_test_reader;
      grant usage on schema whimwren_private to fleet_test_caller;
      create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[]);
      grant select on supabase_migrations.schema_migrations to fleet_test_reader;
      create type whimwren_private.ci_nodes_v1 as (id integer);
      create type public.whimwren_agent_bindings as (id integer);
      create function whimwren_private.release_door_v1(jsonb) returns jsonb language sql security definer as $$select null::jsonb$$;
      create function whimwren_private.fleet_accept_door_v1(jsonb) returns jsonb language sql security definer as $$select null::jsonb$$;
      alter function whimwren_private.release_door_v1(jsonb) owner to fleet_test_caller;
      revoke all on function whimwren_private.release_door_v1(jsonb), whimwren_private.fleet_accept_door_v1(jsonb) from public;
      grant execute on function whimwren_private.release_door_v1(jsonb), whimwren_private.fleet_accept_door_v1(jsonb) to fleet_test_caller;
    `);
    const snapshot = async () => {
      await client.query('set role fleet_test_reader');
      try { return (await client.query(readbackSql(plan)))[1].rows[0].jsonb_build_object; }
      finally { await client.query('reset role'); }
    };
    assert.deepEqual(missingMigrations(plan, await snapshot()), plan.map(row => row.file));
    const first = plan[0];
    const bytes = await fs.readFile(new URL(`../supabase/migrations/${first.file}`, import.meta.url), 'utf8');
    await client.query(`
      create table whimwren_private.ci_train_batches_v2 (batch_id text, state text, test_sha text, tree_sha text, receipt_id uuid);
      create function whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)
        returns jsonb language sql as $$select null::jsonb$$;
      revoke all on function whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb) from public;
    `);
    await client.query('insert into supabase_migrations.schema_migrations values ($1, $2, array[$3])', [first.version, first.name, bytes]);
    const partial = await snapshot();
    assert.deepEqual(partial.applied, [{ version: first.version, name: first.name, digest: first.digest }]);
    assert.deepEqual(missingMigrations(plan, partial), plan.slice(1).map(row => row.file));
    await client.query('revoke execute on function whimwren_private.fleet_accept_door_v1(jsonb) from fleet_test_caller');
    const revoked = await snapshot();
    assert.deepEqual(revoked.applied, partial.applied);
    assert.throws(() => missingMigrations(plan, revoked), { code: 'FLEET_MIGRATION_SNAPSHOT_REFUSED' });
    await client.query('grant execute on function whimwren_private.fleet_accept_door_v1(jsonb) to fleet_test_caller');
    await client.query('alter function whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb) rename to old_train');
    await client.query(`create function whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)
      returns text language sql as $$select null::text$$;
      revoke all on function whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb) from public`);
    const wrongReturn = await snapshot();
    assert.deepEqual(wrongReturn.applied, partial.applied);
    assert.throws(() => missingMigrations(plan, wrongReturn), { code: 'FLEET_MIGRATION_INTERFACE_MISMATCH' });
    await client.query('update supabase_migrations.schema_migrations set statements = array[$1]', ['select 1;']);
    const changed = await snapshot();
    assert.throws(() => missingMigrations(plan, changed), { code: 'FLEET_MIGRATION_LEDGER_CONFLICT' });
  } finally {
    try { await client?.end(); } finally { await stopCluster(server); }
  }
});

// Task d4fe747a: the two REINDEX files give index space back so a release fits under the size gate again. A real
// PostgreSQL replays every migration before them and applies each file the way the release workflow's migrate mode does.
const migrations = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'supabase/migrations');
const FILES = ['20261231210000_reindex_events_and_measurements_v1.sql', '20261231211000_reindex_receipts_v1.sql'];
const read = name => fs.readFile(path.join(migrations, name), 'utf8');
const uuid = () => crypto.randomUUID();

test('the size gate lets both files through at any database size', async () => {
  for (const name of FILES) {
    const text = await read(name);
    const judged = judgeMigration(text);
    assert.equal(judged.error, undefined, `${name}: ${judged.error}`);
    assert.deepEqual(judged.additions, [], name);
    assert.deepEqual(judgeRewrites(text), [], name);
  }
  assert.equal(sizeGate(['--size-bytes', String(499 * 1024 * 1024), '--files', FILES.map(name => path.join(migrations, name)).join(',')],
    { log() {}, error() {} }), 0);
});

test('release room: all ten listed indexes are rebuilt, the bloated one shrinks, nothing else changes', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-reindex-room-'));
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
    for (const name of names.filter(name => name < FILES[0])) {
      try { await admin.query(await read(name)); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    const listed = [];
    for (const name of FILES) listed.push(...[...(await read(name)).matchAll(/^\s*reindex index ([a-z0-9_.]+);$/gm)].map(m => m[1]));
    assert.equal(listed.length, 10);

    const owner = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'room@example.invalid','2026-01-01T00:00:00Z')", [owner]);
    await admin.query('set session_replication_role=replica');
    await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version)
      select $1, 'ctx-' || md5(g::text), 'room_probe', 'probe', gen_random_uuid()::text, 1 from generate_series(1, 20000) g`, [owner]);
    await admin.query("delete from public.whimwren_audit_receipts where operation = 'room_probe' and random() < 0.7");
    await admin.query('set session_replication_role=origin');

    const definitions = async () => (await admin.query(`select i.indexrelid::regclass::text n, pg_get_indexdef(i.indexrelid) d,
      i.indisvalid, i.indisunique from pg_index i order by 1`)).rows;
    const receipts = async () => (await admin.query(`select count(*)::int n, md5(string_agg(to_jsonb(x)::text, ',' order by x.id)) d
      from public.whimwren_audit_receipts x`)).rows[0];
    const size = async name => Number((await admin.query('select pg_relation_size($1::regclass) n', [name])).rows[0].n);
    const before = { definitions: await definitions(), receipts: await receipts() };
    const bloated = 'public.whimwren_audit_receipts_stream_idx';
    // A rebuilt index gets a new file, however small the table: this is what shows each listed index was rebuilt.
    const filenodes = async () => Object.fromEntries(await Promise.all(listed.map(async name =>
      [name, (await admin.query('select pg_relation_filenode($1::regclass) n', [name])).rows[0].n])));
    const oldFiles = await filenodes();
    const was = await size(bloated);

    for (const name of FILES) {
      await admin.query('begin');
      await admin.query("select set_config('whimwren.migration_text', $1, true)", [await read(name)]);
      await admin.query(MIGRATE_MODE_SQL);
      await admin.query('commit');
    }

    const is = await size(bloated);
    t.diagnostic(`${bloated}: ${was} -> ${is} bytes`);
    assert.ok(is < was * 0.7, `${was} -> ${is}`);
    assert.deepEqual(await definitions(), before.definitions);
    assert.deepEqual(await receipts(), before.receipts);
    const newFiles = await filenodes();
    for (const name of listed) assert.notEqual(newFiles[name], oldFiles[name], name);
  } finally {
    for (const db of clients) await db.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
