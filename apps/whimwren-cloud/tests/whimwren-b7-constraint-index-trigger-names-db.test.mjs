// Whimwren rename B7 (task 489152fa): 20261225010000 renames the constraints, indexes and triggers of the public
// whimwren_* tables that still start with clued_. A real PostgreSQL replays every migration before it; the file is
// applied the way the release workflow's migrate mode does (one plpgsql EXECUTE in one transaction).
import { stopCluster, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { MIGRATE_MODE_SQL, PLATFORM_SQL } from '../scripts/production-schema-drift.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrations = path.join(root, 'supabase/migrations');
const MIGRATION = '20261225010000_whimwren_b7_rename_constraint_index_trigger_names_v1.sql';
// Repository-only objects (never-applied P5 tables, PostgreSQL 18 NOT NULL names) whose whimwren_ name would be
// over 63 bytes: the file leaves them as they are.
const OVER_LONG = [
  'whimwren_context_checkpoints constraint clued_context_checkpoints_legacy_absorbed_through_even_not_null',
  'whimwren_pending_intents constraint clued_pending_intents_organization_id_workspace_id_binding__key',
  'whimwren_workspace_memberships constraint clued_workspace_memberships_organization_id_workspace_id_fkey',
];
// Trigger names in firing order (name order) after the rename, on the four tables whose clued_ triggers moved.
const TRIGGERS_AFTER = {
  whimwren_agent_bindings: ['credential_verifier_normalize_v1', 'information_flow_manifest_binding_change',
    'information_flow_manifest_binding_delete', 'whimwren_agent_bindings_session_revoke_only'],
  whimwren_context_checkpoints: ['enforce_checkpoint_currentness', 'whimwren_context_checkpoints_search_text_truncate_v1',
    'whimwren_context_checkpoints_search_text_v1'],
  whimwren_context_events: ['currentness_direct_event_insert', 'whimwren_context_events_search_text_truncate_v1',
    'whimwren_context_events_search_text_v1'],
  whimwren_memories: ['currentness_record_change', 'execution_intent_identity_immutable_v2', 'imprint_auto_canonical_create_v1',
    'imprint_history_capture_v1', 'information_flow_record_evidence_on_insert', 'information_flow_record_evidence_on_update',
    'information_flow_source_change', 'information_flow_source_delete', 'task_goal_delivery_guard_v1',
    'whimwren_m1_record_priority_sync', 'whimwren_memories_audit_trigger', 'whimwren_memories_search_text_truncate_v1',
    'whimwren_memories_search_text_v1', 'whimwren_mtpe_intake_sync', 'zz_record_content_changed_at_v1'],
};
const text = name => fs.readFile(path.join(migrations, name), 'utf8');

// Every constraint, index and trigger of the public whimwren_* tables, keyed by kind, table and name, with its
// definition; `clued` maps each clued_ name to the whimwren_ one first, so a pure rename compares equal.
const CATALOG_SQL = `
select 'constraint' kind, t.relname tbl, c.conname::text name, c.contype::text sub, pg_get_constraintdef(c.oid) def,
    c.convalidated::text extra
  from pg_constraint c join pg_class t on t.oid = c.conrelid
  where t.relnamespace = 'public'::regnamespace and t.relname like 'whimwren\\_%'
union all
select 'index', t.relname, i.relname::text, x.indisvalid::text, pg_get_indexdef(x.indexrelid), x.indisprimary::text
  from pg_index x join pg_class i on i.oid = x.indexrelid join pg_class t on t.oid = x.indrelid
  where t.relnamespace = 'public'::regnamespace and t.relname like 'whimwren\\_%'
union all
select 'trigger', t.relname, g.tgname::text, g.tgenabled::text, pg_get_triggerdef(g.oid), g.tgisinternal::text
  from pg_trigger g join pg_class t on t.oid = g.tgrelid
  where t.relnamespace = 'public'::regnamespace and t.relname like 'whimwren\\_%' and not g.tgisinternal
order by 1, 2, 3`;
const renamed = (value, keep) => keep.has(value) ? value : value.replace(/^clued_/, 'whimwren_');
const normalise = (rows, keep = new Set()) => rows.map(row => ({
  ...row,
  name: renamed(row.name, keep),
  def: row.def.replace(/\bclued_[a-z0-9_]+/g, match => renamed(match, keep)),
}));

test('B7 names: constraints, indexes and triggers of the whimwren_* tables lose the clued_ prefix and nothing else changes',
  { timeout: 600000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-b7-names-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: crypto.randomUUID(),
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  const clients = [];
  const connect = async () => { const db = server.getPgClient(); clients.push(db); await db.connect(); return db; };
  try {
    await startCluster(server);
    const admin = await connect();
    const notices = [];
    admin.on('notice', notice => notices.push(String(notice.message)));
    await admin.query(PLATFORM_SQL);
    const names = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    assert.ok(names.includes(MIGRATION));
    for (const name of names.filter(name => name < MIGRATION)) {
      try { await admin.query(await text(name)); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await admin.query('reset statement_timeout; reset lock_timeout');
    const sql = await text(MIGRATION);
    const catalog = async () => (await admin.query(CATALOG_SQL)).rows;
    const migrate = async () => {
      await admin.query('begin');
      try {
        await admin.query("select set_config('whimwren.migration_text', $1, true)", [sql]);
        await admin.query(MIGRATE_MODE_SQL);
        await admin.query('set constraints all immediate');
        await admin.query('commit');
      } catch (error) {
        await admin.query('rollback').catch(() => {});
        throw error;
      }
    };
    const before = await catalog();
    const clued = before.filter(row => row.name.startsWith('clued_'));
    assert.ok(clued.length > 171, `clued_ names before: ${clued.length}`);
    const keep = new Set(OVER_LONG.map(entry => entry.split(' ').pop()));

    await t.test('a lock held on one of the tables throughout ends in 55P03 and nothing changed', async () => {
      const holder = await connect();
      await holder.query('begin');
      await holder.query('lock table public.whimwren_memories in access share mode');
      try {
        await assert.rejects(migrate, error => error.code === '55P03');
      } finally { await holder.query('rollback'); }
      assert.deepEqual(await catalog(), before);
    });

    await t.test('the file renames every clued_ name but the over-long ones, and no definition changes', async () => {
      notices.length = 0;
      await migrate();
      const after = await catalog();
      const left = after.filter(row => row.name.startsWith('clued_')).map(row => `${row.tbl} ${row.kind} ${row.name}`);
      // the unique constraint among them keeps its index's name with its own
      const ownedIndex = 'whimwren_pending_intents index clued_pending_intents_organization_id_workspace_id_binding__key';
      assert.deepEqual([...new Set(left)].sort(), [...OVER_LONG, ownedIndex].sort());
      for (const entry of OVER_LONG) {
        assert.ok(Buffer.byteLength(`whimwren_${entry.split(' ').pop().slice(6)}`) > 63, entry);
      }
      // the catalog is ordered by kind, table and name in the C collation (code point order)
      const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
      const order = (a, b) => cmp(a.kind, b.kind) || cmp(a.tbl, b.tbl) || cmp(a.name, b.name);
      assert.deepEqual(after, normalise(before, keep).sort(order));
      const notice = notices.find(message => message.startsWith('whimwren_b7_names:'));
      assert.match(notice ?? '', /\b\d+ tables, \d+ constraints, \d+ indexes, \d+ triggers renamed/);
      for (const entry of OVER_LONG) assert.ok(notice.includes(entry), notice);
    });

    await t.test('triggers fire in the new name order', async () => {
      for (const [table, expected] of Object.entries(TRIGGERS_AFTER)) {
        const rows = (await admin.query(`select tgname from pg_trigger where tgrelid = $1::regclass and not tgisinternal
          order by tgname collate "C"`, [`public.${table}`])).rows.map(row => row.tgname);
        assert.deepEqual(rows, expected, table);
      }
    });

    await t.test('a constraint violation names the new constraint', async () => {
      const user = crypto.randomUUID();
      await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'b7-names@example.invalid',now())`, [user]);
      // raw-binding-grants: this insert is meant to fail its scopes check, so no Binding is ever created to grant.
      await assert.rejects(admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','b7 names',$2,array['ci:heartbeat','context:read'],array['global'])`,
      [user, crypto.randomBytes(32).toString('hex')]), error => {
        assert.equal(error.constraint, 'whimwren_agent_bindings_scopes_check');
        assert.match(error.message, /"whimwren_agent_bindings_scopes_check"/);
        return true;
      });
    });

    await t.test('a second run changes nothing, and the later migrations still apply', async () => {
      const after = await catalog();
      await migrate();
      assert.deepEqual(await catalog(), after);
      for (const name of names.filter(name => name > MIGRATION)) {
        try { await admin.query(await text(name)); }
        catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      }
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
