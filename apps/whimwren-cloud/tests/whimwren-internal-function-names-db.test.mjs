// Whimwren rename, internal function names (20261227060000): on the database the migration chain builds, the 21
// ii_pub_clued_* / ii_priv_clued_* functions of whimwren_private get their new name in place, every caller calls the
// new name and is otherwise unchanged, a second run changes nothing, and the rollback file restores the database
// exactly, or stops without changing anything when a caller has moved on since.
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
const MIGRATION = '20261227060000_whimwren_internal_function_names_v1.sql';
const OLD = /\b(ii_(?:pub|priv))_clued_/g;
const renamed = (text) => text.replace(OLD, '$1_whimwren_');

const FUNCTIONS = `
  select p.oid::text oid, s.nspname schema, p.proname name, pg_get_function_identity_arguments(p.oid) args,
         pg_get_userbyid(p.proowner) owner, coalesce(p.proacl, acldefault('f', p.proowner))::text acl,
         pg_get_functiondef(p.oid) def
    from pg_proc p join pg_namespace s on s.oid = p.pronamespace
   where s.nspname in ('public', 'whimwren_private') and p.prokind = 'f'
   order by p.oid`;
const SAVED = `select kind, count(*)::int n from whimwren_private.b8_fn14_backup_v1 where kind like 'iiname%' group by kind order by kind`;

test('internal function names: renamed in place with their callers, repeatable, and undone exactly by the rollback file',
  { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-internal-names-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: crypto.randomBytes(16).toString('hex'),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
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
    const rows = async (text) => (await db.query(text)).rows;
    const apply = async () => { await db.query('begin'); await db.query(sql); await db.query('commit'); };
    const before = await rows(FUNCTIONS);
    const old = before.filter(f => f.name.search(OLD) === 0);
    const callers = before.filter(f => f.name.search(OLD) !== 0 && f.def.search(OLD) >= 0);
    assert.equal(old.length, 21);
    assert.equal(callers.length, 29);
    let after;

    await t.test('each function keeps its identity, owner, privileges and body, and only the names change', async () => {
      await apply();
      after = await rows(FUNCTIONS);
      assert.deepEqual(after, before.map(f => ({ ...f, name: renamed(f.name), def: renamed(f.def) })));
      assert.deepEqual(after.filter(f => f.def.search(OLD) >= 0), []);
      assert.deepEqual(await rows(SAVED), [{ kind: 'iiname_caller', n: 29 }, { kind: 'iiname_function', n: 21 }]);
    });

    await t.test('an entry point reaches its renamed function', async () => {
      // The issuer is unknown, so the renamed function behind the entry point refuses the call itself.
      await assert.rejects(db.query(`select public.whimwren_storage_onboard_sweep_v1('no such issuer')`), /storage_onboard_denied/);
    });

    await t.test('a second run changes nothing', async () => {
      await apply();
      assert.deepEqual(await rows(FUNCTIONS), after);
      assert.deepEqual(await rows(SAVED), [{ kind: 'iiname_caller', n: 29 }, { kind: 'iiname_function', n: 21 }]);
    });

    await t.test('the rollback file stops, changing nothing, when a caller was changed later', async () => {
      const caller = after.find(f => f.name === 'whimwren_storage_oauth_callback_v2');
      await db.query(caller.def.replace(/\bbegin\b/i, 'begin /* later change */'));
      const changed = await rows(FUNCTIONS);
      await assert.rejects(db.query(rollbackSql), /whimwren_iiname_caller_changed: .*whimwren_storage_oauth_callback_v2/);
      await db.query('rollback');
      assert.deepEqual(await rows(FUNCTIONS), changed);
      await db.query(caller.def);
    });

    await t.test('the rollback file restores the database exactly, and the migration applies again', async () => {
      await db.query(rollbackSql);
      assert.deepEqual(await rows(FUNCTIONS), before);
      assert.deepEqual(await rows(SAVED), []);
      await apply();
      assert.deepEqual(await rows(FUNCTIONS), after);
    });
  } finally {
    await db?.end().catch(() => {});
    await stopCluster(server);
  }
});
