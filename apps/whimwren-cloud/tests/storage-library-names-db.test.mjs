// Whimwren Library folder names (20270101060000): the storage functions reserve Start-Here and place a stray file in
// Inbox; the former names are ordinary names now, a second run changes nothing and the rollback file restores them.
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
const MIGRATION = '20270101060000_storage_library_names_v1.sql';
const FORMER = { guide: '00_从这里开始', inbox: '90_待归类' };
const NAMES = { guide: 'Start-Here', inbox: 'Inbox' };

test('storage functions use the Whimwren Library folder names', { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-library-names-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: crypto.randomBytes(16).toString('hex'), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let db;
  try {
    await startCluster(server);
    db = server.getPgClient();
    await db.connect();
    await db.query(PLATFORM_SQL);
    const migrations = path.join(root, 'supabase/migrations');
    for (const name of (await fs.readdir(migrations)).filter(n => n.endsWith('.sql') && n < MIGRATION).sort()) {
      try { await db.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await db.query('reset statement_timeout; reset lock_timeout; reset search_path');
    const sql = await fs.readFile(path.join(migrations, MIGRATION), 'utf8');
    const rollbackSql = await fs.readFile(path.join(root, 'supabase/rollback', MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8');
    const definitions = async () => (await db.query(`select p.oid::regprocedure::text name, pg_get_functiondef(p.oid) body
      from pg_proc p where p.proname in ('storage_directory_descriptor_v1', 'storage_onboard_tracks_valid_v1',
        'whimwren_storage_cloud_qualify_v1', 'storage_route_destination_v1') order by 1`)).rows;
    const naming = async (names) => (await definitions()).filter(f => f.body.includes(names.guide) || f.body.includes(names.inbox)).length;
    const valid = async (...tracks) => (await db.query('select whimwren_private.storage_onboard_tracks_valid_v1($1::jsonb) v',
      [JSON.stringify(tracks)])).rows[0].v;
    const before = await definitions();
    assert.equal(before.length, 4);
    assert.equal(await naming(FORMER), 4);

    await t.test('the migration changes the four functions and nothing keeps a former name', async () => {
      await db.query(sql);
      assert.equal(await naming(FORMER), 0);
      assert.equal(await naming(NAMES), 4);
      assert.equal(await valid('资料', 'Inbox'), true);
      assert.equal(await valid('资料', 'Start-Here'), false, 'the guide folder cannot be a track');
      assert.equal(await valid('资料', FORMER.guide), true, 'the former name is an ordinary name');
    });

    await t.test('a second run changes nothing', async () => {
      const once = await definitions();
      await db.query(sql);
      assert.deepEqual(await definitions(), once);
    });

    await t.test('the rollback file restores the exact definitions, and the migration applies again', async () => {
      await db.query(rollbackSql);
      assert.deepEqual(await definitions(), before);
      await db.query(sql);
      assert.equal(await naming(FORMER), 0);
    });
  } finally {
    await db?.end().catch(() => {});
    await stopCluster(server);
  }
});
