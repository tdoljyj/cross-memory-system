// Task d4fe747a: the two REINDEX files give index space back so a release fits under the size gate again. A real
// PostgreSQL replays every migration before them and applies each file the way the release workflow's migrate mode does.
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { MIGRATE_MODE_SQL, PLATFORM_SQL } from '../scripts/production-schema-drift.mjs';
import { judgeMigration, judgeRewrites, main as sizeGate } from '../scripts/migration-size-gate.mjs';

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

test('release room: the listed indexes are rebuilt smaller and nothing else changes', async t => {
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
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'room@example.invalid',now())", [owner]);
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
    for (const name of listed) assert.ok(await size(name) >= 0, name);
  } finally {
    for (const db of clients) await db.end().catch(() => {});
    await stopCluster(server);
  }
});
