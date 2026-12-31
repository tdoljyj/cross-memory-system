// CI trace retention v1 (design: PLAN-ci-trace-retention-20261205, T1).
// A real PostgreSQL replays every migration before the retention one, takes stock rows, and applies the
// retention migration the way the release workflow's migrate mode does (one plpgsql EXECUTE in one transaction).
// The four new rules hang off the existing daily retention_sweep_v1 by name; no cron job, index or stock cleanup here.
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
const CI_TRACE_MIGRATION = '20261205180000_retention_ci_trace_rules_v1.sql';
const NEW_RULES = ['retention_rule_ci_expired_effects_v1', 'retention_rule_execution_admissions_v1',
  'retention_rule_projection_refresh_attempts_v1', 'retention_rule_storage_attempts_v1'];
const uuid = () => crypto.randomUUID();
const sha1 = (v) => crypto.createHash('sha1').update(v).digest('hex');
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const day = 86400e3;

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

test('CI trace retention: the four rules clear what is due and leave the rest', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-retention-ci-trace-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: uuid(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(message + '\n'); } });
  const clients = [];
  const connect = async () => { const db = server.getPgClient(); clients.push(db); await db.connect(); return db; };
  try {
    await startCluster(server);
    const admin = await connect();
    await admin.query(PLATFORM_SQL);
    await admin.query('create table cron.job_run_details(runid bigint, status text, start_time timestamptz, end_time timestamptz)');
    const migrations = path.join(root, 'supabase/migrations');
    const names = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const name of names.filter(name => name < CI_TRACE_MIGRATION)) {
      try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);

    const owner = uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'ci-trace@example.invalid',now())", [owner]);
    const binding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','ci-trace',$2,array['context:read'],array['*']) returning id`, [owner, sha256(uuid())])).rows[0].id;
    const task = (await admin.query(`insert into public.whimwren_memories(id,user_id,title,content)
      values($1,$2,'ci trace fixture','synthetic') returning id`, [uuid(), owner])).rows[0].id;

    // Fixture rows are written with their foreign-key parents absent (the storage/CI tables below); the
    // sweep itself must run as origin, so every subtest toggles around it.
    await admin.query('set session_replication_role=replica');
    const one = async (sql, args) => (await admin.query(sql, args)).rows[0];
    const now = async () => (await one('select clock_timestamp() t')).t;
    const at = (ref, d) => new Date(ref.getTime() - d * day);
    const sweep = async (ref) => {
      await admin.query('set session_replication_role=origin');
      const r = (await admin.query('select whimwren_private.retention_sweep_v1($1) v', [ref])).rows[0].v;
      await admin.query('set session_replication_role=replica');
      return r;
    };

    // ---- fixture helpers (rows are written old; p_at is never moved) -------------------------------
    const claim = async (ref, { status, updatedDays }) => {
      const id = uuid();
      const t = at(ref, updatedDays);
      await admin.query(`insert into whimwren_private.work_claims_v1(claim_id,user_id,task_id,context_key,holder_binding_id,write_set,fence,
          issued_at,expires_at,hard_deadline_at,status,idempotency_key,updated_at)
        values($1,$2,$3,'global',$4,array['work/fixture/**'],1,$5,$5::timestamptz+interval '1 day',$5::timestamptz+interval '2 days',$6,$7,$5)`,
      [id, owner, task, binding, t, status, 'fixture-claim-' + id]);
      return id;
    };
    const admission = async (ref, { claimId, createdDays, prRef }) => {
      const id = uuid();
      await admin.query(`insert into whimwren_private.work_claim_execution_admissions_v1(admission_id,user_id,claim_id,execution_epoch,ci_binding_id,
          repository,head_sha,target_branch,pr_ref,resources_digest,created_at)
        values($1,$2,$3,1,$4,'fixture/repository-12345',$5,'main',$6,$7,$8)`,
      [id, owner, claimId, binding, sha1(id), prRef, sha256(id), at(ref, createdDays)]);
      return id;
    };
    const ciJob = async (ref, { admissionId, createdDays }) => {
      const id = uuid();
      const inserted = await admin.query(`insert into whimwren_private.ci_jobs_v1(user_id,project_id,registration_ref,repository_id,repository_name,
          job_key_sha256,kind,task_id,claim_id,claim_fence,execution_epoch,target_branch,head_authorization_id,admission_id,pr_ref,
          head_sha,base_sha,test_sha,source_sha,combination_sha256,role,created_at)
        values($1,$2,$3,12345,'fixture/repository-12345',$4,'combination_execution',$5,$6,1,1,'main',$7,$8,
          'fixture/repository-12345#1',$9,$9,$9,$9,$10,'batch',$11) returning job_id`,
      [owner, uuid(), uuid(), sha256(id), task, uuid(), uuid(), admissionId, sha1(id), sha256('comb-' + id), at(ref, createdDays)]);
      return inserted.rows[0].job_id;
    };

    const jobs = async () => (await admin.query('select jobname,schedule,command from cron.job order by jobname')).rows;
    const jobsBefore = await jobs();
    const migrationText = await fs.readFile(path.join(migrations, CI_TRACE_MIGRATION), 'utf8').catch(() => '');
    if (migrationText) await migrate(admin, migrationText);
    const jobsAfter = await jobs();

    // ---- 1. the sweep discovers the four rules by name and their counts are what they changed -------
    await t.test('the sweep picks up the four rules by name with the deleted counts', async () => {
      const ref = await now();
      const c = await claim(ref, { status: 'RELEASED', updatedDays: 36 });
      await admission(ref, { claimId: c, createdDays: 37, prRef: 'fixture/repository-12345#1' });
      await admission(ref, { claimId: c, createdDays: 36, prRef: 'fixture/repository-12345#1' });
      await admin.query(`insert into whimwren_private.ci_nonce_ledger_v1(user_id,project_id,nonce_hash,purpose,subject_digest,node_id,key_fingerprint,issued_at,expires_at)
        values($1,$2,$3,'fixture',$4,$5,$6,$7,$7::timestamptz+interval '1 hour')`,
      [owner, uuid(), sha256('nonce-1'), sha256('subject-1'), uuid(), sha1('finger-1'), at(ref, 36)]);
      await admin.query(`insert into whimwren_private.storage_refresh_attempts_v1(id,connection_id,issuer_hash,delegation_version,credential_version,state,expires_at)
        values($1,$2,$3,1,1,'committed',$4)`, [uuid(), uuid(), sha256('issuer-1'), at(ref, 36)]);
      await admin.query(`insert into whimwren_private.projection_refresh_attempts(user_id,target_scope,projection_key,target_invalidation_revision,attempt_number,lease_id,outcome,started_at)
        values($1,'global','global.priority_frontier',1,1,$2,'SUCCEEDED',$3)`, [owner, uuid(), at(ref, 36)]);
      const result = await sweep(ref);
      for (const rule of NEW_RULES) assert.ok(rule in result, `${rule} is in the sweep result`);
      assert.equal(result.retention_rule_execution_admissions_v1, 1);
      assert.equal(result.retention_rule_ci_expired_effects_v1, 1);
      assert.equal(result.retention_rule_storage_attempts_v1, 1);
      assert.equal(result.retention_rule_projection_refresh_attempts_v1, 1);
    });

    // ---- 2. an ended claim keeps only the newest admission of each (claim, repo, branch, pr) group --
    await t.test('execution admissions keep only the newest row of each group', async () => {
      const ref = await now();
      const c = await claim(ref, { status: 'RELEASED', updatedDays: 36 });
      const pr1a = await admission(ref, { claimId: c, createdDays: 38, prRef: 'fixture/repository-12345#1' });
      const pr1b = await admission(ref, { claimId: c, createdDays: 37, prRef: 'fixture/repository-12345#1' });
      const pr1c = await admission(ref, { claimId: c, createdDays: 36, prRef: 'fixture/repository-12345#1' });
      const pr2 = await admission(ref, { claimId: c, createdDays: 36, prRef: 'fixture/repository-12345#2' });
      const nullPr = await admission(ref, { claimId: c, createdDays: 36, prRef: null });
      const result = await sweep(ref);
      assert.equal(result.retention_rule_execution_admissions_v1, 2);
      const kept = (await admin.query('select admission_id from whimwren_private.work_claim_execution_admissions_v1 where claim_id=$1', [c])).rows.map(r => r.admission_id);
      assert.deepEqual(kept.sort(), [pr1c, pr2, nullPr].sort());
      assert.ok(!kept.includes(pr1a) && !kept.includes(pr1b));
    });

    // ---- 3. ACTIVE claims and claims ended less than 35 days ago are untouched ----------------------
    await t.test('ACTIVE and 34-day ended claims are not touched', async () => {
      const ref = await now();
      const active = await claim(ref, { status: 'ACTIVE', updatedDays: 40 });
      const aId = await admission(ref, { claimId: active, createdDays: 40, prRef: 'fixture/repository-12345#1' });
      const recent = await claim(ref, { status: 'RELEASED', updatedDays: 34 });
      const rId = await admission(ref, { claimId: recent, createdDays: 34, prRef: 'fixture/repository-12345#1' });
      const result = await sweep(ref);
      assert.equal(result.retention_rule_execution_admissions_v1, 0);
      const kept = (await admin.query('select admission_id from whimwren_private.work_claim_execution_admissions_v1 where claim_id=any($1::uuid[])', [[active, recent]])).rows.map(r => r.admission_id);
      assert.deepEqual(kept.sort(), [aId, rId].sort());
    });

    // ---- 4. an admission referenced by ci_jobs_v1 stays and does not break the batch ---------------
    await t.test('an admission referenced by ci_jobs_v1 is kept and the batch still runs', async () => {
      const ref = await now();
      const c = await claim(ref, { status: 'RELEASED', updatedDays: 36 });
      const oldest = await admission(ref, { claimId: c, createdDays: 38, prRef: 'fixture/repository-12345#1' });
      const middle = await admission(ref, { claimId: c, createdDays: 37, prRef: 'fixture/repository-12345#1' });
      const newest = await admission(ref, { claimId: c, createdDays: 36, prRef: 'fixture/repository-12345#1' });
      await ciJob(ref, { admissionId: oldest, createdDays: 36 });
      await admin.query(`insert into whimwren_private.ci_nonce_ledger_v1(user_id,project_id,nonce_hash,purpose,subject_digest,node_id,key_fingerprint,issued_at,expires_at)
        values($1,$2,$3,'fixture',$4,$5,$6,$7,$7::timestamptz+interval '1 hour')`,
      [owner, uuid(), sha256('nonce-4'), sha256('subject-4'), uuid(), sha1('finger-4'), at(ref, 36)]);
      const result = await sweep(ref);
      assert.equal(result.retention_rule_execution_admissions_v1, 1, 'the referenced row is skipped, the other non-newest row is deleted');
      assert.equal(result.retention_rule_ci_expired_effects_v1, 1, 'other rules still count');
      const kept = (await admin.query('select admission_id from whimwren_private.work_claim_execution_admissions_v1 where claim_id=$1', [c])).rows.map(r => r.admission_id);
      assert.deepEqual(kept.sort(), [oldest, newest].sort());
    });

    // ---- 5. the two readers see the same answer after cleanup --------------------------------------
    await t.test('the merge-ref and pr-served readers are unchanged', async () => {
      const ref = await now();
      const c = await claim(ref, { status: 'RELEASED', updatedDays: 36 });
      await admission(ref, { claimId: c, createdDays: 38, prRef: 'fixture/repository-12345#1' });
      const kept = await admission(ref, { claimId: c, createdDays: 36, prRef: 'fixture/repository-12345#1' });
      const receipt = (await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type)
        values($1,'global','fixture','fixture') returning id`, [owner])).rows[0].id;
      await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
        values($1,$2,'ci-admission',clock_timestamp(),$3,clock_timestamp(),'resident-node')`, [owner, binding, receipt]);
      const prServed = async () => (await one('select whimwren_private.work_claim_pr_served_at_v1(c,$2) v from whimwren_private.work_claims_v1 c where c.claim_id=$1', [c, 'fixture/repository-12345#1'])).v;
      const mergeServed = async () => (await one('select whimwren_private.work_claim_merge_ref_served_v1($1,$2) v', [owner, 'merge:fixture/repository-12345:main'])).v;
      const beforePr = await prServed(), beforeMerge = await mergeServed();
      assert.equal(beforeMerge, true);
      const result = await sweep(ref);
      assert.equal(result.retention_rule_execution_admissions_v1, 1);
      assert.equal((await prServed()).getTime(), beforePr.getTime());
      assert.equal(await mergeServed(), true);
      assert.ok((await one('select count(*)::int n from whimwren_private.work_claim_execution_admissions_v1 where admission_id=$1', [kept])).n === 1);
    });

    // ---- 6. the rule removes at most 5000 rows a run -------------------------------------------------
    await t.test('the execution rule removes at most 5000 rows a run', async () => {
      const ref = await now();
      const c = await claim(ref, { status: 'RELEASED', updatedDays: 36 });
      await admin.query(`insert into whimwren_private.work_claim_execution_admissions_v1(user_id,claim_id,execution_epoch,ci_binding_id,
          repository,head_sha,target_branch,pr_ref,resources_digest,created_at)
        select $1,$2,1,$3,'fixture/repository-12345',lpad(g::text,40,'0'),'main','fixture/repository-12345#1',$4,
          $5::timestamptz - ((5003-g) * interval '1 second') from generate_series(1,5002) g`,
      [owner, c, binding, sha256(uuid()), ref]);
      const r1 = await sweep(ref), r2 = await sweep(ref), r3 = await sweep(ref);
      assert.equal(r1.retention_rule_execution_admissions_v1, 5000);
      assert.equal(r2.retention_rule_execution_admissions_v1, 1);
      assert.equal(r3.retention_rule_execution_admissions_v1, 0);
      assert.equal((await one('select count(*)::int n from whimwren_private.work_claim_execution_admissions_v1 where claim_id=$1', [c])).n, 1);
    });

    // ---- 7. the three CI expired-effect tables drop rows 36 days past expiry, keep 34 ---------------
    await t.test('the three CI effect tables delete 36-day-expired rows and keep 34-day rows', async () => {
      const ref = await now();
      for (const [nonceHash, t] of [['nonce-36', 36], ['nonce-34', 34]]) {
        await admin.query(`insert into whimwren_private.ci_nonce_ledger_v1(user_id,project_id,nonce_hash,purpose,subject_digest,node_id,key_fingerprint,issued_at,expires_at)
          values($1,$2,$3,'fixture',$4,$5,$6,$7,$7::timestamptz+interval '1 hour')`,
        [owner, uuid(), sha256(nonceHash), sha256('subject-' + nonceHash), uuid(), sha1('finger-' + nonceHash), at(ref, t)]);
      }
      for (const [t, tag] of [[36, 'r36'], [34, 'r34']]) {
        await admin.query(`insert into whimwren_private.ci_result_index_v1(user_id,project_id,job_id,execution_generation,producer_node_id,result_kind,result_digest,
            certificate_digest,signature_envelope,source_sha,combination_sha256,qualification_ref,produced_at,expires_at)
          values($1,$2,$3,1,$4,'fixture',$5,$6,'{}'::jsonb,$7,$8,'fixture',$9,$9::timestamptz+interval '6 hours')`,
        [owner, uuid(), uuid(), uuid(), sha256(tag), sha256('cert-' + tag), sha1('src-' + tag), sha256('comb-' + tag), at(ref, t)]);
        await admin.query(`insert into whimwren_private.ci_sealed_drop_v1(user_id,project_id,request_group_id,request_digest,purpose,sender_node_id,recipient_node_id,
            recipient_fingerprint,job_id,execution_generation,ciphertext_sha256,crypto_envelope_version,state,created_at,expires_at)
          values($1,$2,$3,$4,'fixture',$5,$6,$7,$8,1,$9,'fixture','expired',$10,$10::timestamptz+interval '1 hour')`,
        [owner, uuid(), uuid(), sha256('drop-' + tag), uuid(), uuid(), sha1('fp-' + tag), uuid(), sha256('ct-' + tag), at(ref, t)]);
      }
      const result = await sweep(ref);
      assert.equal(result.retention_rule_ci_expired_effects_v1, 3);
      assert.equal((await one('select count(*)::int n from whimwren_private.ci_nonce_ledger_v1 where nonce_hash=$1', [sha256('nonce-34')])).n, 1);
      assert.equal((await one('select count(*)::int n from whimwren_private.ci_nonce_ledger_v1 where nonce_hash=$1', [sha256('nonce-36')])).n, 0);
    });

    // ---- 8. refresh attempts: committed rows 36 days past expiry go, claimed rows stay ---------------
    await t.test('refresh attempts delete committed and keep claimed', async () => {
      const ref = await now();
      await admin.query(`insert into whimwren_private.storage_refresh_attempts_v1(id,connection_id,issuer_hash,delegation_version,credential_version,state,expires_at)
        values($1,$2,$3,1,1,'committed',$4)`, [uuid(), uuid(), sha256('issuer-8a'), at(ref, 36)]);
      await admin.query(`insert into whimwren_private.storage_refresh_attempts_v1(id,connection_id,issuer_hash,delegation_version,credential_version,state,expires_at)
        values($1,$2,$3,1,1,'claimed',$4)`, [uuid(), uuid(), sha256('issuer-8b'), at(ref, 36)]);
      const result = await sweep(ref);
      assert.equal(result.retention_rule_storage_attempts_v1, 1);
      assert.equal((await one("select count(*)::int n from whimwren_private.storage_refresh_attempts_v1 where state='claimed'")).n, 1);
      assert.equal((await one("select count(*)::int n from whimwren_private.storage_refresh_attempts_v1 where state='committed'")).n, 0);
    });

    // ---- 9. directory probes and projection refresh attempts drop 36-day rows, keep 34 ---------------
    await t.test('directory probes and projection refresh attempts honor the 35-day line', async () => {
      const ref = await now();
      for (const t of [36, 34]) {
        await admin.query(`insert into whimwren_private.storage_directory_probes_v1(owner_id,session_id,issuer_hash,connection_id,descriptor,credential_digest,created_at,expires_at)
          values($1,$2,$3,$4,'{}'::jsonb,$5,$6,$6::timestamptz+interval '90 seconds')`,
        [owner, uuid(), sha256('issuer-9-' + t), uuid(), sha256('cred-9-' + t), at(ref, t)]);
        await admin.query(`insert into whimwren_private.projection_refresh_attempts(user_id,target_scope,projection_key,target_invalidation_revision,attempt_number,lease_id,outcome,started_at)
          values($1,'global','global.priority_frontier',1,1,$2,'SUCCEEDED',$3)`, [owner, uuid(), at(ref, t)]);
      }
      const result = await sweep(ref);
      assert.equal(result.retention_rule_storage_attempts_v1, 1, 'only the 36-day probe is deleted');
      assert.equal(result.retention_rule_projection_refresh_attempts_v1, 1, 'only the 36-day attempt is deleted');
      assert.equal((await one('select count(*)::int n from whimwren_private.storage_directory_probes_v1')).n, 1);
      assert.equal((await one('select count(*)::int n from whimwren_private.projection_refresh_attempts')).n, 1);
    });

    // ---- 10. the ledger tables are not touched and the append-only guard still fires -----------------
    await t.test('the ledger tables are untouched and ci_node_commands stays append-only', async () => {
      const ref = await now();
      const jobId = await ciJob(ref, { admissionId: uuid(), createdDays: 400 });
      await admin.query(`insert into whimwren_private.ci_green_ledger_v1(user_id,project_id,repository_id,head_sha,publish_key_id,job_id,publisher_node_id,state,external_id,landing_deadline_at,created_at)
        values($1,$2,12345,$3,$4,$5,$6,'proposed','fixture',$7,$8)`,
      [owner, uuid(), sha1('green-10'), uuid(), uuid(), uuid(), at(ref, 400), at(ref, 399)]);
      const nonce = sha256('cmd-10');
      await admin.query(`insert into whimwren_private.ci_node_commands_v1(nonce_sha256,user_id,project_id,node_id,binding_id,operation,command,payload_sha256,result)
        values($1,$2,$3,$4,$5,'fixture','{}'::jsonb,$6,'{}'::jsonb)`,
      [nonce, owner, uuid(), uuid(), binding, sha256('payload-10')]);
      const result = await sweep(ref);
      assert.equal(result.retention_rule_execution_admissions_v1, 0);
      assert.equal((await one('select count(*)::int n from whimwren_private.ci_jobs_v1 where job_id=$1', [jobId])).n, 1);
      assert.equal((await one('select count(*)::int n from whimwren_private.ci_green_ledger_v1')).n, 1);
      await admin.query('set session_replication_role=origin');
      await assert.rejects(admin.query('delete from whimwren_private.ci_node_commands_v1 where nonce_sha256=$1', [nonce]), /CI_PERMANENT_HISTORY/);
      await admin.query('set session_replication_role=replica');
    });

    // ---- 11. the only foreign key into the seven rule tables is ci_jobs_v1 -> admissions --------------
    await t.test('the foreign keys into the seven rule tables are exactly one', async () => {
      const fks = (await admin.query(`select conrelid::regclass::text child, confrelid::regclass::text parent, conname
        from pg_constraint where contype='f' and confrelid in (
          'whimwren_private.work_claim_execution_admissions_v1'::regclass,'whimwren_private.ci_nonce_ledger_v1'::regclass,
          'whimwren_private.ci_sealed_drop_v1'::regclass,'whimwren_private.ci_result_index_v1'::regclass,
          'whimwren_private.storage_refresh_attempts_v1'::regclass,'whimwren_private.storage_directory_probes_v1'::regclass,
          'whimwren_private.projection_refresh_attempts'::regclass) order by 1`)).rows;
      assert.deepEqual(fks, [{ child: 'whimwren_private.ci_jobs_v1', parent: 'whimwren_private.work_claim_execution_admissions_v1', conname: 'ci_jobs_v1_admission_id_fkey' }]);
    });

    // ---- 12. no API role can execute a new rule ------------------------------------------------------
    await t.test('no API role can execute a new retention rule', async () => {
      assert.equal((await one("select count(*)::int n from pg_proc where pronamespace='whimwren_private'::regnamespace and proname = any($1::text[])", [NEW_RULES])).n, 4);
      const rows = (await admin.query(`select p.oid::regprocedure::text signature, r.rolname
        from pg_proc p cross join unnest(array['anon','authenticated','service_role']) r(rolname)
        where p.pronamespace='whimwren_private'::regnamespace and p.proname = any($1::text[])
          and has_function_privilege(r.rolname, p.oid, 'execute')`, [NEW_RULES])).rows;
      assert.deepEqual(rows, []);
    });

    // ---- 13. the migration does not change the pg_cron jobs ------------------------------------------
    await t.test('the migration leaves cron.job unchanged', () => {
      assert.deepEqual(jobsAfter, jobsBefore);
    });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    await stopCluster(server);
  }
});
