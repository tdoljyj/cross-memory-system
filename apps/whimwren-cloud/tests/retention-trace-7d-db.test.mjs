// Retention 7 days (Owner 2027-01-01): every migration before this one is replayed, rows are made old, then the
// migration is applied the way the release workflow's migrate mode applies it.
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { MIGRATE_MODE_SQL, PLATFORM_SQL } from '../scripts/production-schema-drift.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEVEN_DAY_MIGRATION = '20270101150000_retention_trace_7d_v1.sql';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');

// The release workflow's migrate mode: the whole file is one EXECUTE inside one transaction.
async function migrate(client, text) {
  await client.query('begin');
  try {
    await client.query("select set_config('whimwren.migration_text', $1, true)", [text]);
    await client.query(MIGRATE_MODE_SQL);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }
}

test('retention: machine trace receipts and expired sessions are kept 7 days', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-retention-7d-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: uuid(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(message + '\n'); } });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient(); clients.push(admin); await admin.connect();
    await admin.query(PLATFORM_SQL);
    const migrations = path.join(root, 'supabase/migrations');
    const names = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const name of names.filter(name => name < SEVEN_DAY_MIGRATION)) {
      try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    const owner = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'retention7@example.invalid',now())", [owner]);
    const one = async (sql, args) => (await admin.query(sql, args)).rows[0];
    const binding = (await one(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','retention',$2,array['context:read'],array['*']) returning id`, [owner, hash()])).id;
    const now = (await one('select clock_timestamp() t')).t;
    const ago = days => new Date(now - days * 86400e3);
    const session = async (endedDays, expiresDays) => (await one(`insert into public.whimwren_continuity_sessions
      (user_id,binding_id,context_key,token_hash,restored_version,started_at,expires_at,ended_at)
      values($1,$2,'global',$3,0,$4,$5,$6) returning id`,
    [owner, binding, hash(), ago(60), ago(expiresDays), endedDays === null ? null : ago(endedDays)])).id;
    const receipt = async (op, objectId, days, objectType = 'session') => (await one(
      `insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata,created_at)
       values($1,$2,'global',$3,$4,$5,1,'{}'::jsonb,$6) returning id`,
      [owner, binding, op, objectType, objectId, ago(days)])).id;
    const count = async (table, id) => (await one(`select count(*)::int n from public.${table} where id=$1`, [id])).n;

    const due = await session(8, 8);
    const expiredNeverEnded = await session(null, 8);
    const recent = await session(6, 6);
    const active = await session(null, -1);
    const oldTrace = await receipt('restore', due, 8);
    const recentTrace = await receipt('ci_train_work_renew', uuid(), 6, 'work_claim');
    const oldTrain = await receipt('ci_train_work_renew', uuid(), 8, 'work_claim');
    const evidence = await receipt('record_mutation', uuid(), 400, 'record');
    await admin.query('set session_replication_role=replica');
    const event = (await one(`insert into public.whimwren_context_events(user_id,context_key,session_id,binding_id,event_type,payload)
      values($1,'global',$2,$3,'note','{"marker":"retention"}') returning id`, [owner, due, binding])).id;
    await admin.query('set session_replication_role=origin');

    await migrate(admin, await fs.readFile(path.join(migrations, SEVEN_DAY_MIGRATION), 'utf8'));

    await t.test('the release itself deletes nothing', async () => {
      for (const id of [due, expiredNeverEnded, recent, active]) assert.equal(await count('whimwren_continuity_sessions', id), 1);
      for (const id of [oldTrace, oldTrain, recentTrace, evidence]) assert.equal(await count('whimwren_audit_receipts', id), 1);
    });

    await t.test('the daily sweep clears what is older than 7 days and keeps the rest', async () => {
      const result = (await one('select whimwren_private.retention_sweep_v1(clock_timestamp()) v')).v;
      assert.equal(result.retention_rule_expired_sessions_v1, 2, JSON.stringify(result));
      for (const id of [due, expiredNeverEnded]) assert.equal(await count('whimwren_continuity_sessions', id), 0);
      for (const id of [recent, active]) assert.equal(await count('whimwren_continuity_sessions', id), 1);
      for (const id of [oldTrace, oldTrain]) assert.equal(await count('whimwren_audit_receipts', id), 0);
      for (const id of [recentTrace, evidence]) assert.equal(await count('whimwren_audit_receipts', id), 1);
    });

    await t.test('the event of a deleted session is unchanged', async () => {
      assert.deepEqual(await one('select session_id from public.whimwren_context_events where id=$1', [event]), { session_id: due });
    });

    await t.test('no reference to sessions is left on events or checkpoints, and the rollback restores both', async () => {
      const refs = async () => (await one(`select count(*)::int n from pg_constraint where contype='f'
        and confrelid='public.whimwren_continuity_sessions'::regclass and conrelid in
        ('public.whimwren_context_events'::regclass,'public.whimwren_context_checkpoints'::regclass)`)).n;
      assert.equal(await refs(), 0);
      await migrate(admin, await fs.readFile(path.join(root, '../..', 'docs/maintenance/rollback',
        SEVEN_DAY_MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8'));
      assert.equal(await refs(), 2);
    });

    await t.test('a young trace receipt still cannot be deleted by hand', async () => {
      await assert.rejects(admin.query('delete from public.whimwren_audit_receipts where id=$1', [recentTrace]), /audit_receipt_permanent/);
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
