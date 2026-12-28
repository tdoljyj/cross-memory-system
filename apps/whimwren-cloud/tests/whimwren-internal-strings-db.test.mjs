// Whimwren rename, strings only the database uses (20261227080000): lock keys, issued token prefixes, labels and tool
// hints get the new brand on the database the migration chain builds; whimwren_oauth_call takes both tool names;
// owner, privileges and settings stay; a second run changes nothing; the rollback file restores the database exactly.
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
const MIGRATION = '20261227080000_whimwren_internal_strings_v1.sql';

const FUNCTIONS = `
  select p.oid::text oid, s.nspname schema, p.proname name, pg_get_function_identity_arguments(p.oid) args,
         pg_get_userbyid(p.proowner) owner, coalesce(p.proacl, acldefault('f', p.proowner))::text acl,
         pg_get_functiondef(p.oid) def
    from pg_proc p join pg_namespace s on s.oid = p.pronamespace
   where s.nspname in ('public', 'whimwren_private') and p.prokind = 'f'
   order by p.oid`;
const SAVED = `select kind, count(*)::int n from whimwren_private.b8_fn14_backup_v1 where kind = 'istr_function' group by kind order by kind`;

test('internal strings: new brand in every function that shares one, both tool names accepted, repeatable, undone exactly',
  { timeout: 600000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-internal-strings-'));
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
    const saved = async () => (await rows(SAVED))[0]?.n ?? 0;
    const def = (list, name) => list.find(f => f.name === name).def;
    let after, changed;

    await t.test('only bodies change, and none of the replaced strings is left', async () => {
      await apply();
      after = await rows(FUNCTIONS);
      const identity = list => list.map(({ def: _, ...rest }) => rest);
      assert.deepEqual(identity(after), identity(before));
      // The words apart from the brand are the same everywhere except in the four functions that take both spellings.
      const neutral = text => text.replace(/clued|whimwren/gi, '~');
      changed = after.filter((f, i) => f.def !== before[i].def).map(f => f.name);
      assert.deepEqual(after.filter((f, i) => neutral(f.def) !== neutral(before[i].def)).map(f => f.name).sort(),
        ['ii_pub_whimwren_storage_refresh_worker_v1', 'storage_demand_proof_current_v1', 'whimwren_oauth_call', 'whimwren_storage_owner_lifecycle_v1']);
      const live = after.filter(f => !['reconcile_approved_legacy_continuity_once_v1', 'm1_migrate_current_legacy_records'].includes(f.name));
      for (const old of [/'clued-[a-z-]+:/, /clued-ci-flaky/, /all-contexts-writer/, /'clued_[a-z]{2,3}_'/, /clued-headless/, /'clued:/,
        /'clued-storage'/, /clued-cloud\/supabase['`]/, /reached_clued/, /--[^\n]*\bClued\b/]) {
        const left = live.filter(f => old.test(f.def) && !/'whimwren\.all-contexts-writer/.test(f.def));
        assert.deepEqual(left.map(f => f.name), [], String(old));
      }
      assert.equal(await saved(), changed.length);
    });

    await t.test('every function that takes one lock uses one key for it', async () => {
      const keys = list => list.flatMap(f => [...f.def.matchAll(/'((?:clued|whimwren)[-.][a-z0-9.-]+:|(?:clued|whimwren)-ci-flaky-quarantine')/g)].map(m => `${f.oid} ${m[1]}`));
      const locks = list => keys(list.filter(f => /advisory|hashtextextended/.test(f.def)));
      assert.ok(locks(before).length > 20);
      assert.deepEqual(locks(after), locks(before).map(k => k.replace(' clued', ' whimwren')));
    });

    await t.test('the OAuth dispatcher takes each tool under both names', async () => {
      const names = [...def(before, 'whimwren_oauth_call').matchAll(/when 'clued_([a-z0-9_]+)' then return (public\.\w+)/g)];
      assert.equal(names.length, 24);
      for (const [, tool, target] of names)
        assert.ok(def(after, 'whimwren_oauth_call').includes(`when 'whimwren_${tool}','clued_${tool}' then return ${target}`), tool);
      assert.equal([...def(after, 'whimwren_oauth_call').matchAll(/when 'clued_/g)].length, 0);
    });

    await t.test('a root confirmation prepared under the old key still compares equal', () => {
      const text = def(after, 'whimwren_storage_owner_lifecycle_v1');
      assert.equal(text.split("'created_by_clued'").length - 1, 1);
      assert.match(text, /m\.authority_result in \(jsonb_build_object\('native_owner_confirmed',true,'created_by_whimwren',true\),jsonb_build_object\('native_owner_confirmed',true,'created_by_clued',true\)\)/);
    });

    await t.test('the demand proof check takes the new and the old spelling', () => {
      assert.match(def(after, 'storage_demand_prepare_v1'), /'whimwren_srp_'\|\|/);
      assert.match(def(after, 'storage_demand_proof_current_v1'), /'\^\(\?:clued\|whimwren\)_srp_\[0-9a-f\]\{64\}\$'/);
    });

    await t.test('a second run changes nothing', async () => {
      await apply();
      assert.deepEqual(await rows(FUNCTIONS), after);
      assert.equal(await saved(), changed.length);
    });

    await t.test('the rollback file stops, changing nothing, when a function was changed later', async () => {
      const f = after.find(x => x.name === 'work_claim_lock');
      await db.query(f.def.replace('hashtextextended', 'hashtextextended /* later change */'));
      const later = await rows(FUNCTIONS);
      await assert.rejects(db.query(rollbackSql), /whimwren_istr_function_changed: .*work_claim_lock/);
      await db.query('rollback');
      assert.deepEqual(await rows(FUNCTIONS), later);
      await db.query(f.def);
    });

    await t.test('the rollback file restores the database exactly, and the migration applies again', async () => {
      await db.query(rollbackSql);
      assert.deepEqual(await rows(FUNCTIONS), before);
      assert.equal(await saved(), 0);
      await apply();
      assert.deepEqual(await rows(FUNCTIONS), after);
    });
  } finally {
    await db?.end().catch(() => {});
    await stopCluster(server);
  }
});
