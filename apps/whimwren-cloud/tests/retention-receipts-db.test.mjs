// Receipt retention v1 (design: audit receipts split into trace vs evidence; trace receipts expire with their
// subject and evidence receipts are permanent). A real PostgreSQL replays every migration before the retention
// one, applies the retention migration the way the release workflow's migrate mode does, and then exercises the
// daily rule and the delete guard. Rows are made old by writing created_at back in time; p_at is never moved
// forward (the delete guard evaluates against the current time).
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
const RETENTION_MIGRATION = '20261205190000_retention_audit_receipts_v1.sql';
// Rule isolation: applied after every earlier migration, so it is exercised on the chain production has.
const ISOLATION_MIGRATION = '20261224110000_retention_sweep_isolation_v1.sql';
const SWEEP_JOB = 'clued-retention-sweep';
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

test('receipt retention: trace receipts expire with their subject; evidence receipts are permanent',
  { timeout: 600000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-receipt-retention-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: uuid(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(message + '\n'); } });
  const clients = [];
  const connect = async () => { const db = server.getPgClient(); clients.push(db); await db.connect(); return db; };
  try {
    await startCluster(server);
    const admin = await connect();
    await admin.query(PLATFORM_SQL);
    const migrations = path.join(root, 'supabase/migrations');
    const names = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const name of names.filter(name => name < RETENTION_MIGRATION)) {
      try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    // The retention migration is applied when it exists; without it the rule function is absent and the
    // sweep result has no receipt key, which is the red state this file asserts against.
    const migrationText = await fs.readFile(path.join(migrations, RETENTION_MIGRATION), 'utf8').catch(() => null);
    if (migrationText) await migrate(admin, migrationText);
    const other = await connect();

    const owner = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'retention@example.invalid',now())", [owner]);
    const binding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','retention',$2,array['context:read'],array['*']) returning id`, [owner, hash()])).rows[0].id;
    const one = async (sql, args) => (await admin.query(sql, args)).rows[0];
    const rule = async (at, db = admin) => (await db.query('select whimwren_private.retention_rule_audit_receipts_v1($1) n', [at])).rows[0].n;
    const sweep = async (at, db = admin) => (await db.query('select whimwren_private.retention_sweep_v1($1) v', [at])).rows[0].v;
    const now = async () => (await one('select clock_timestamp() t')).t;
    const receipt = async (op, objectId, at, extra = {}) => (await admin.query(
      `insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata,created_at)
       values($1,$2,'global',$3,$4,$5,coalesce($6::bigint,1),coalesce($7::jsonb,'{}'::jsonb),$8) returning id`,
      [owner, binding, op, extra.objectType ?? 'session', objectId, extra.version, extra.metadata, at])).rows[0].id;
    const session = async (at, endedDays, expiresDays) => (await admin.query(`insert into public.whimwren_continuity_sessions
      (user_id,binding_id,context_key,token_hash,restored_version,started_at,expires_at,ended_at,delivered_constraint_refs,constraint_view)
      values($1,$2,'global',$3,0,$4::timestamptz-interval '90 days',$4::timestamptz+$6::float8*interval '1 day',
        $4::timestamptz+$5::float8*interval '1 day','[{"id":"c1","version":1}]','index') returning id`,
    [owner, binding, hash(), at, endedDays, expiresDays])).rows[0].id;
    const memory = async () => (await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,scope,record_type,status,
        record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason)
      values($1,$2,'receipt fixture task','fixture','global','task','active',1,'active','global','{"execution_bucket":"next"}','{}','{}','observed','fixture')
      returning id`, [uuid(), owner])).rows[0].id;
    const claim = async (status = 'ACTIVE') => (await admin.query(`insert into whimwren_private.work_claims_v1
        (user_id,task_id,context_key,holder_binding_id,holder_session_ref,write_set,fence,issued_at,expires_at,hard_deadline_at,status,idempotency_key)
      values($1,$2,'global',$3,'fixture-session',array['global:fixture'],1,clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour',
        clock_timestamp()+interval '1 day',$4,$5) returning claim_id`, [owner, await memory(), binding, status, uuid()])).rows[0].claim_id;
    const reference = async (receiptId, sessionId) => {
      await admin.query('set session_replication_role=replica');
      try {
        const eventId = (await one(`insert into public.whimwren_context_events(user_id,context_key,session_id,binding_id,event_type,payload)
          values($1,'global',$2,$3,'note','{"marker":"retention"}') returning id`, [owner, sessionId, binding])).id;
        await admin.query(`insert into whimwren_private.event_truth_carriers(event_id,user_id,canonical_scope,dimensions,visibility,source_kind,carrier_state,transition_receipt_id)
          values($1,$2,'global',array['marker'],'audit_only','direct','ACTIVE_TYPED',$3)`, [eventId, owner, receiptId]);
      } finally {
        await admin.query('set session_replication_role=origin');
      }
    };
    const receiptCount = async id => (await one('select count(*)::int n from public.whimwren_audit_receipts where id=$1', [id])).n;

    await t.test('case 1: the daily rule clears trace receipts of an ended session and reports its count', async () => {
      const at = await now();
      const ended = await session(at, -36, -36);
      const ids = [];
      for (const op of ['restore', 'session_renew', 'currentness_reconcile']) {
        ids.push(await receipt(op, ended, new Date(at - 36 * 86400e3)));
      }
      const result = await sweep(at);
      assert.equal(result.retention_rule_audit_receipts_v1, 3, JSON.stringify(result));
      for (const id of ids) assert.equal(await receiptCount(id), 0);
    });

    await t.test('case 2: evidence receipts stay; a superseded projection_refresh is replaced by the newest', async () => {
      const at = await now();
      const subject = 'global.__aggregate__';
      const evidenceIds = [];
      for (const [op, objectType] of [['record_mutation', 'record'], ['checkpoint', 'checkpoint'], ['owner_grant_use', 'owner_grant']]) {
        evidenceIds.push(await receipt(op, subject, new Date(at - 400 * 86400e3), { objectType }));
      }
      const oldProjection = await receipt('projection_refresh', subject, new Date(at - 400 * 86400e3), { objectType: 'projection' });
      const newProjection = await receipt('projection_refresh', subject, new Date(at - 5 * 86400e3), { objectType: 'projection' });
      assert.equal(await rule(at), 1, 'only the superseded projection_refresh is due');
      assert.equal(await receiptCount(oldProjection), 0, 'the superseded old projection_refresh is gone');
      assert.equal(await receiptCount(newProjection), 1, 'the newest projection_refresh stays');
      for (const id of evidenceIds) assert.equal(await receiptCount(id), 1, 'evidence receipts stay');
    });

    await t.test('case 3: a trace receipt whose subject has not ended stays', async () => {
      const at = await now();
      const activeSession = await session(at, null, 1);
      const restoreId = await receipt('restore', activeSession, new Date(at - 36 * 86400e3));
      const activeClaim = await claim('ACTIVE');
      const renewId = await receipt('work_claim_renew', activeClaim, new Date(at - 36 * 86400e3), { objectType: 'work_claim' });
      assert.equal(await rule(at), 0);
      assert.equal(await receiptCount(restoreId), 1);
      assert.equal(await receiptCount(renewId), 1);
    });

    await t.test('case 4: a referenced trace receipt is left behind and does not trip the run', async () => {
      const at = await now();
      const ended = await session(at, -36, -36);
      const referenced = await receipt('currentness_reconcile', ended, new Date(at - 36 * 86400e3));
      await reference(referenced, ended);
      const free = await receipt('restore', ended, new Date(at - 36 * 86400e3));
      const result = await sweep(at);
      assert.equal(result.retention_rule_audit_receipts_v1, 1, JSON.stringify(result));
      assert.equal(await receiptCount(referenced), 1, 'the referenced row is left for a later run');
      assert.equal(await receiptCount(free), 0);
    });

    await t.test('case 5: a foreign key created in the same transaction is seen by the rule', async () => {
      const at = await now();
      const ended = await session(at, -36, -36);
      const dueId = await receipt('restore', ended, new Date(at - 36 * 86400e3));
      await admin.query('begin');
      try {
        await admin.query(`create table retention_fixture_refs_v1(id uuid primary key, receipt_id uuid references public.whimwren_audit_receipts(id))`);
        await admin.query(`insert into retention_fixture_refs_v1 values($1,$2)`, [uuid(), dueId]);
        assert.equal(await rule(at), 0, 'the new foreign key is computed from pg_constraint');
        assert.equal(await receiptCount(dueId), 1);
      } finally {
        await admin.query('rollback');
      }
      assert.equal(await rule(at), 1, 'after the rollback the row is unreferenced and due');
      assert.equal(await receiptCount(dueId), 0);
    });

    await t.test('case 6: at most 2000 rows a run, then 0 with no writes', async () => {
      const at = await now();
      const ended = await session(at, -36, -36);
      await admin.query(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata,created_at)
        select $1,$2,'global','restore','session',$3,1,'{}'::jsonb,$4 from generate_series(1,2001) g`,
        [owner, binding, ended, new Date(at - 36 * 86400e3)]);
      assert.equal(await rule(at), 2000);
      assert.equal(await rule(at), 1);
      assert.equal(await rule(at), 0);
      const fresh = await connect();
      await fresh.query('begin');
      await rule(at, fresh);
      const written = (await fresh.query(`select schemaname||'.'||relname relation, (n_tup_ins+n_tup_upd+n_tup_del)::int n
        from pg_stat_xact_user_tables where n_tup_ins+n_tup_upd+n_tup_del<>0 order by 1`)).rows;
      await fresh.query('commit');
      assert.deepEqual(written, [], 'a run with nothing to delete writes nothing');
    });

    await t.test('case 7: the delete guard allows only the daily rule and account erasure', async () => {
      const at = await now();
      const evidence = await receipt('record_mutation', uuid(), new Date(at - 36 * 86400e3), { objectType: 'record' });
      await assert.rejects(admin.query('delete from public.whimwren_audit_receipts where id=$1', [evidence]), /audit_receipt_permanent/);
      const activeSession = await session(at, null, 1);
      const freshTrace = await receipt('restore', activeSession, at);
      await assert.rejects(admin.query('delete from public.whimwren_audit_receipts where id=$1', [freshTrace]), /audit_receipt_permanent/);
      // Erasure must run on a fresh user without memories: the historical whimwren_memory_audit
      // deletion trigger cannot insert its user FK after auth.users is removed (same note as the
      // merge-measurement history test), so erasing a user who owns memories fails there first.
      const erased = uuid();
      await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'erasure@example.invalid',now())", [erased]);
      const erasedBinding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','erasure',$2,array['context:read'],array['*']) returning id`, [erased, hash()])).rows[0].id;
      const doomed = (await admin.query(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata,created_at)
        values($1,$2,'global','record_mutation','record',$3,1,'{}'::jsonb,now()) returning id`, [erased, erasedBinding, uuid()])).rows[0].id;
      await admin.query('delete from auth.users where id=$1', [erased]);
      assert.equal(await receiptCount(doomed), 0, 'account erasure cascades through the guard');
      const owner2 = uuid();
      await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'rebind@example.invalid',now())", [owner2]);
      const binding2 = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic','rebind',$2,array['context:read'],array['*']) returning id`, [owner2, hash()])).rows[0].id;
      const rebind = (await admin.query(`insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata,created_at)
        values($1,$2,'global','ci_node_binding_rebind','ci_connection_expiry',$3,1,'{}'::jsonb,now()) returning id`, [owner2, binding2, uuid()])).rows[0].id;
      await assert.rejects(admin.query('delete from public.whimwren_audit_receipts where id=$1', [rebind]), /CI_PERMANENT_HISTORY/);
    });

    const assertNoApiExecute = async names => {
      const rows = (await admin.query(`select p.oid::regprocedure::text signature, r.rolname
        from pg_proc p cross join unnest(array['anon','authenticated','service_role']) r(rolname)
        where p.pronamespace='whimwren_private'::regnamespace and p.proname = any($1::text[])
          and has_function_privilege(r.rolname, p.oid, 'execute')`, [names])).rows;
      assert.deepEqual(rows, []);
      const publicGrants = (await one(`select count(*)::int n from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where p.pronamespace='whimwren_private'::regnamespace and p.proname = any($1::text[]) and a.grantee=0`, [names])).n;
      assert.equal(publicGrants, 0);
    };
    const RECEIPT_FUNCTIONS = ['retention_receipt_expired_v1', 'retention_receipt_trace_operations_v1',
      'retention_rule_audit_receipts_v1', 'receipt_delete_guard_v1'];

    await t.test('case 8: no API role can execute the new retention functions', async () => {
      await assertNoApiExecute(RECEIPT_FUNCTIONS);
    });

    await t.test('supp a: an unreferenced train step receipt is cleared; a referenced one stays', async () => {
      const at = await now();
      const ended = await session(at, -36, -36);
      const free = await receipt('ci_train_work_acquire', uuid(), new Date(at - 36 * 86400e3), { objectType: 'ci_scheduling' });
      const held = await receipt('ci_train_work_acquire', uuid(), new Date(at - 36 * 86400e3), { objectType: 'ci_scheduling' });
      await reference(held, ended);
      assert.equal(await rule(at), 1);
      assert.equal(await receiptCount(free), 0, 'an unreferenced superseded train step receipt is gone');
      assert.equal(await receiptCount(held), 1, 'a referenced train step receipt stays');
    });

    await t.test('supp d: claim authorisation evidence is refused even after 35 days', async () => {
      const at = await now();
      for (const op of ['work_claim_authorize_head', 'work_claim_admit_head']) {
        const id = await receipt(op, uuid(), new Date(at - 36 * 86400e3), { objectType: 'work_claim' });
        await assert.rejects(admin.query('delete from public.whimwren_audit_receipts where id=$1', [id]), /audit_receipt_permanent/);
      }
    });

    await t.test('supp e: restore receipts of a record or a checkpoint are not session traces', async () => {
      const at = await now();
      const recordRestore = await receipt('restore', null, new Date(at - 36 * 86400e3), { objectType: 'record' });
      const checkpointRestore = await receipt('restore', uuid(), new Date(at - 36 * 86400e3), { objectType: 'checkpoint' });
      await rule(at);
      assert.equal(await receiptCount(recordRestore), 1, 'restore of a record is not a session trace');
      assert.equal(await receiptCount(checkpointRestore), 1, 'restore of a checkpoint is not a session trace');
    });

    // ---- rule isolation ---------------------------------------------------------------------------------------
    for (const name of names.filter(name => name > RETENTION_MIGRATION && name < ISOLATION_MIGRATION)) {
      try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    // Every retention function and the delete guard, as the database holds them.
    const definitions = async () => Object.fromEntries((await admin.query(`select p.proname::text name,
        pg_get_functiondef(p.oid) body from pg_proc p where p.pronamespace='whimwren_private'::regnamespace
          and (p.proname like 'retention\\_%' or p.proname='receipt_delete_guard_v1') order by 1`))
      .rows.map(row => [row.name, row.body.replaceAll('\r\n', '\n')]));
    const guardTrigger = async () => (await one(`select pg_get_triggerdef(oid) body from pg_trigger
      where tgname='receipt_delete_guard_v1' and tgrelid='public.whimwren_audit_receipts'::regclass`)).body;
    const job = async () => (await admin.query('select schedule,command from cron.job where jobname=$1', [SWEEP_JOB])).rows;
    const manyReceipts = async (n, sessionId, at) => (await admin.query(
      `insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata,created_at)
       select $1,$2,'global','restore','session',$3,1,'{}'::jsonb,$4 from generate_series(1,$5::int) g returning id`,
      [owner, binding, sessionId, new Date(at - 36 * 86400e3), n])).rows.map(row => row.id);
    const remaining = async ids => (await one(
      'select count(*)::int n from public.whimwren_audit_receipts where id=any($1::uuid[])', [ids])).n;

    // Stock rows, taken before the migration: one receipt that is due and one that is not.
    const stockAt = await now();
    const stockDue = await receipt('restore', await session(stockAt, -36, -36), new Date(stockAt - 36 * 86400e3));
    const stockKept = await receipt('restore', await session(stockAt, null, 1), new Date(stockAt - 36 * 86400e3));
    const before = await definitions();
    const triggerBefore = await guardTrigger();
    const jobBefore = await job();
    // As in the other migrations: without the file the old functions stay, which is the red state.
    const isolationText = await fs.readFile(path.join(migrations, ISOLATION_MIGRATION), 'utf8').catch(() => null);
    if (isolationText) await migrate(admin, isolationText);

    // Runs before anything below calls a rule, so only the migration can have cleared the stock.
    await t.test('T7 the migration clears the due stock once and keeps what is not due', async () => {
      assert.equal(await receiptCount(stockDue), 0);
      assert.equal(await receiptCount(stockKept), 1);
    });

    // Leaves no rule anything to remove, so each case below counts only its own rows.
    const drain = async () => {
      for (let i = 0; i < 50; i++) {
        if (!Object.values(await sweep(await now())).some(n => typeof n === 'number' && n > 0)) return;
      }
      assert.fail('the rules still remove rows after 50 sweeps');
    };
    const dueAudit = async at => (await one(`insert into public.whimwren_memory_audit(user_id,memory_id,action,details,occurred_at)
      values($1,gen_random_uuid(),'update','{}'::jsonb,$2) returning id`, [owner, new Date(at - 31 * 86400e3)])).id;
    const auditCount = async id => (await one('select count(*)::int n from public.whimwren_memory_audit where id=$1', [id])).n;
    const payload = async id => (await one('select delivered_constraint_refs r from public.whimwren_continuity_sessions where id=$1', [id])).r;
    // A real statement timeout without sleeping: a fixture trigger waits for an advisory lock another connection
    // holds. It turns the lock timeout off for itself, so the statement timeout is what ends the wait. The
    // registered command runs as pg_cron runs it, only with a shorter timeout.
    const LOCK = 804658;
    const whileBlocked = async (table, body, run) => {
      await other.query('select pg_advisory_lock($1)', [LOCK]);
      try {
        await admin.query(`create function pg_temp.retention_wait() returns trigger language plpgsql set lock_timeout='0' as
          $f$ begin ${body} return old; end $f$;
          create trigger retention_wait before delete on ${table} for each row execute function pg_temp.retention_wait()`);
        const cron = await connect();
        const warnings = [];
        cron.on('notice', notice => warnings.push(notice.message));
        const [{ command }] = await job();
        assert.ok(command.startsWith("set local statement_timeout='60s';"), command);
        await run(() => cron.query(command.replace("'60s'", "'5s'")), warnings);
      } finally {
        await admin.query(`drop trigger if exists retention_wait on ${table}; drop function if exists pg_temp.retention_wait()`);
        await other.query('select pg_advisory_unlock($1)', [LOCK]);
      }
    };
    const WAIT = `perform pg_advisory_xact_lock(${LOCK});`;
    const AUDIT_TIMED_OUT = /retention_rule_memory_audit_v1 failed: 57014 .*statement timeout/;

    await t.test('T1 a rule that times out rolls back alone; the receipt rule then takes one step', async () => {
      await drain();
      const at = await now();
      const auditId = await dueAudit(at);
      const ended = await session(at, -36, -36);
      const ids = await manyReceipts(101, ended, at);
      await whileBlocked('public.whimwren_memory_audit', WAIT, async (command, warnings) => {
        await command();
        assert.match(warnings.join('\n'), AUDIT_TIMED_OUT);
        assert.equal(await auditCount(auditId), 1, 'the cancelled rule removed nothing');
        assert.equal(await payload(ended), null, 'the session payload rule committed');
        assert.equal(await remaining(ids), 1, 'one step of 100 receipts after the timeout');
      });
    });

    await t.test('T2 a timeout inside the receipt rule keeps the steps already deleted', async () => {
      await drain();
      const at = await now();
      const ended = await session(at, -36, -36);
      const ids = await manyReceipts(201, ended, at);
      await admin.query('create sequence public.retention_fixture_seq_v1');
      try {
        await whileBlocked('public.whimwren_audit_receipts',
          `if nextval('public.retention_fixture_seq_v1') = 101 then ${WAIT} end if;`, async command => {
            await command();
            assert.equal(await remaining(ids), 101, 'the first 100 stay deleted');
            assert.equal(await payload(ended), null, 'the session payload rule committed');
          });
      } finally {
        await admin.query('drop sequence public.retention_fixture_seq_v1');
      }
    });

    await t.test('T3 a run that removes nothing and has a failed rule still fails', async () => {
      await drain();
      const auditId = await dueAudit(await now());
      await whileBlocked('public.whimwren_memory_audit', WAIT, async command => {
        await assert.rejects(command(), error => error.code === '57014');
        assert.equal(await auditCount(auditId), 1);
      });
    });

    await t.test('T4 the expiry predicate answers as before for every form of object id', async () => {
      const at = await now();
      const old = new Date(at - 36 * 86400e3);
      const forms = id => [id, id.toUpperCase(), `{${id}}`, id.replaceAll('-', ''), 'not-a-uuid', null];
      for (const sessionId of [await session(at, null, 1), await session(at, -36, -36)]) {
        for (const objectId of forms(sessionId)) await receipt('restore', objectId, old);
      }
      for (const status of ['ACTIVE', 'DRAINING', 'RELEASED']) {
        for (const objectId of forms(await claim(status))) {
          await receipt('work_claim_renew', objectId, old, { objectType: 'work_claim' });
        }
      }
      await admin.query(before.retention_receipt_expired_v1.replace(
        'whimwren_private.retention_receipt_expired_v1(', 'pg_temp.retention_receipt_expired_before('));
      const answers = await one(`select count(*) filter (where pg_temp.retention_receipt_expired_before(r, $1)
          is distinct from whimwren_private.retention_receipt_expired_v1(r, $1))::int differ,
        count(*) filter (where whimwren_private.retention_receipt_expired_v1(r, $1))::int due,
        count(*) filter (where not whimwren_private.retention_receipt_expired_v1(r, $1))::int kept
        from public.whimwren_audit_receipts r`, [at]);
      assert.equal(answers.differ, 0, JSON.stringify(answers));
      assert.ok(answers.due > 0 && answers.kept > 0, JSON.stringify(answers));
    });

    await t.test('T5 retention periods, delete guard and the registered job are unchanged', async () => {
      const after = await definitions();
      const rewritten = ['retention_receipt_expired_v1', 'retention_rule_audit_receipts_v1', 'retention_sweep_v1'];
      assert.deepEqual(Object.keys(after), Object.keys(before), 'no retention function is added or removed');
      for (const name of ['retention_receipt_trace_operations_v1', 'receipt_delete_guard_v1']) assert.ok(name in before, name);
      for (const name of Object.keys(before).filter(name => !rewritten.includes(name))) {
        assert.equal(after[name], before[name], name);
      }
      assert.equal(await guardTrigger(), triggerBefore);
      assert.equal(jobBefore.length, 1);
      assert.deepEqual(await job(), jobBefore);
    });

    await t.test('T6 the receipt rule removes at most 5000 rows a run', async () => {
      await drain();
      const at = await now();
      const ids = await manyReceipts(5001, await session(at, -36, -36), at);
      assert.equal(await rule(at), 5000);
      assert.equal(await rule(at), 1);
      assert.equal(await remaining(ids), 0);
    });

    await t.test('T8 no API role can execute the rewritten functions', async () => {
      await assertNoApiExecute(['retention_sweep_v1', ...RECEIPT_FUNCTIONS]);
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server);
  }
});
