// Whimwren rename B8, independent CI contract ids step 1 (20261225020000): the five database checks of
// clued.independent-ci.<x> also accept whimwren.independent-ci.<x>, the job id hash follows the contract the job
// carries, the fleet release probe text of the heartbeat check is unchanged, the old bodies are backed up, and the
// work-claim begin refuses the same job sent again under the other contract id (switch-over guard), under its locks.
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION = '20261225020000_whimwren_b8_ci_contract_ids_dual_v1.sql';
const hash = () => crypto.randomBytes(32).toString('hex');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const json = JSON.stringify;
const FUNCTIONS = ['ci_green_record_valid_v1', 'ci_node_heartbeat_v1', 'fleet_backfill_previous_v1',
  'ci_train_command_v2', 'work_claim_independent_identity_valid_v1'];
const BACKED_UP = [...FUNCTIONS, 'work_claim_independent_begin_v1'];

// A job/3 independent identity as job-v2.mjs builds it, with the contract id `contract` in the job and
// `hashContract` as the first element of the array the job id hashes.
function identity({ family = 'clued', contract = `${family}.independent-ci.job/3`, hashContract = contract,
  attempt = 1, claimId = crypto.randomUUID(), createdAt = '2026-12-16T00:00:00Z' } = {}) {
  const head = 'a'.repeat(40), base = 'b'.repeat(40), testSha = 'c'.repeat(40), manifest = 'd'.repeat(64);
  const jobId = sha256('[' + json(hashContract) + ',' + [json('tdoljyj/cross-memory-system'), '7', json(head), json(base),
    json(testSha), json(manifest), json('gitleaks'), String(attempt)].join(',') + ']');
  const effectKey = sha256('{"action":"native-independent-publication/1","app_id":5368905,"check_name":"gitleaks","job_id":' + json(jobId) + '}');
  const k = sha256('{"action":"native-independent-publication-key/1","effect_key":' + json(effectKey) + '}').slice(0, 32);
  return { schema: `${family}.independent-ci.publication-identity/1`, provider: 'independent-ci',
    job: { contract, id: jobId, repo: 'tdoljyj/cross-memory-system', pr: 7, headSha: head, baseSha: base, testSha,
      role: 'gitleaks', sourceManifestSha256: manifest, createdAt, attempt },
    claim: { claim_id: claimId, fence: 1, execution_epoch: 1 },
    app_id: 5368905, check_name: 'gitleaks', controller_id: crypto.randomUUID(), effect_key: effectKey,
    publication_key: `${k.slice(0, 8)}-${k.slice(8, 12)}-${k.slice(12, 16)}-${k.slice(16, 20)}-${k.slice(20, 32)}` };
}
// The same job under `family`, with job id, effect key and publication key recomputed from its fields.
function rebuilt(v, family) {
  const contract = `${family}.independent-ci.job/3`, j = { ...v.job, contract };
  j.id = sha256('[' + json(contract) + ',' + [json(j.repo), String(j.pr), json(j.headSha), json(j.baseSha), json(j.testSha),
    json(j.sourceManifestSha256), json(j.role), String(j.attempt)].join(',') + ']');
  const effectKey = sha256('{"action":"native-independent-publication/1","app_id":' + v.app_id + ',"check_name":'
    + json(v.check_name) + ',"job_id":' + json(j.id) + '}');
  const k = sha256('{"action":"native-independent-publication-key/1","effect_key":' + json(effectKey) + '}').slice(0, 32);
  return { ...v, schema: `${family}.independent-ci.publication-identity/1`, job: j, effect_key: effectKey,
    publication_key: `${k.slice(0, 8)}-${k.slice(8, 12)}-${k.slice(12, 16)}-${k.slice(16, 20)}-${k.slice(20, 32)}` };
}
const green = (contract) => ({ contract, phase: 'intent', repo: 'fixture/repo', pr: 1, headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40), testTree: 'c'.repeat(40), testMergeSha: null, effectKey: 'e'.repeat(64),
  externalId: 'independent-ci:control:x', checkRunId: null, at: '2026-12-25T00:00:00Z', detail: null });

test('B8 independent CI contract ids: both names accepted, job id hash follows the contract, old bodies backed up',
  { timeout: 420000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-b8-ci-dual-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hash(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let admin;
  try {
    await startCluster(server);
    admin = server.getPgClient();
    await admin.connect();
    await admin.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
        banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as
        $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as
        $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    const bodies = async () => Object.fromEntries((await admin.query(`select p.proname, pg_get_functiondef(p.oid) body
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='whimwren_private' and p.proname = any($1)`, [BACKED_UP])).rows.map((r) => [r.proname, r.body]));
    let before;
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((n) => n.endsWith('.sql') && n < '20261231180000').sort()) { // later removal of the old names is not under test
      if (name === MIGRATION) before = await bodies();
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    assert.ok(before, `${MIGRATION} must be in the migration folder`);
    const after = await bodies();
    const sql = async (text, args = []) => (await admin.query(text, args)).rows[0];

    await t.test('every check takes both names; the heartbeat keeps the fleet release probe text', () => {
      for (const name of FUNCTIONS) {
        assert.ok(after[name].includes('clued.independent-ci.'), `${name} still accepts the old name`);
        assert.ok(after[name].includes('whimwren.independent-ci.'), `${name} accepts the new name`);
      }
      assert.ok(after.ci_node_heartbeat_v1.includes("v_facts->>'contract'='clued.independent-ci.fleet-facts/1'"),
        'release-migrations.mjs nodeFacts probe text is unchanged');
      assert.ok(!after.work_claim_independent_identity_valid_v1.includes('["clued.independent-ci.job/3",'),
        'the job id hash no longer pins the old name');
    });

    await t.test('the old definitions are saved before the change, and a second run changes nothing', async () => {
      const saved = (await admin.query(`select row_key, old_value->>'definition' definition
        from whimwren_private.b8_fn14_backup_v1 where kind='b8ci_function'`)).rows;
      assert.equal(saved.length, BACKED_UP.length);
      for (const { row_key, definition } of saved) {
        const name = BACKED_UP.find((f) => row_key.startsWith(`whimwren_private.${f}(`));
        assert.ok(name, 'each saved row is one of the changed functions');
        assert.equal(definition, before[name], `${name} backup is the definition from before the migration`);
      }
      await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', MIGRATION), 'utf8'));
      assert.deepEqual(await bodies(), after, 'running the file again leaves every body as it was');
    });

    await t.test('green ledger records: old and new accepted, anything else refused', async () => {
      for (const [contract, ok] of [['clued.independent-ci.green-ledger/1', true], ['whimwren.independent-ci.green-ledger/1', true],
        ['kooyumi.independent-ci.green-ledger/1', false], ['whimwren.independent-ci.green-ledger/2', false]]) {
        assert.equal((await sql('select whimwren_private.ci_green_record_valid_v1($1::jsonb) ok', [json(green(contract))])).ok, ok, contract);
      }
    });

    await t.test('independent identity: each name verifies against the id hashed with that name, and only that one', async () => {
      const valid = async (v) => (await sql('select whimwren_private.work_claim_independent_identity_valid_v1($1::jsonb) ok', [json(v)])).ok;
      assert.equal(await valid(identity({ family: 'clued' })), true, 'an old job/3 identity still verifies');
      assert.equal(await valid(identity({ family: 'whimwren' })), true, 'a new job/3 identity verifies');
      assert.equal(await valid(identity({ family: 'clued', hashContract: 'whimwren.independent-ci.job/3' })), false,
        'an old contract with an id hashed over the new name is refused');
      assert.equal(await valid(identity({ family: 'whimwren', hashContract: 'clued.independent-ci.job/3' })), false,
        'a new contract with an id hashed over the old name is refused');
      assert.equal(await valid(identity({ family: 'clued', contract: 'kooyumi.independent-ci.job/3' })), false,
        'any other contract id is refused, whatever it hashes to');
      const mixed = identity({ family: 'whimwren' });
      mixed.schema = 'kooyumi.independent-ci.publication-identity/1';
      assert.equal(await valid(mixed), false, 'any other identity schema is refused');
    });

    // Fixture rows for the switch-over guard: one user, one claim, publications inserted the way begin inserts them.
    // session_replication_role=replica skips the foreign keys of the claim row only; every CHECK still runs.
    const user = crypto.randomUUID(), claimId = crypto.randomUUID();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'b8ci@example.invalid',now())`, [user]);
    await admin.query(`set session_replication_role = replica;
      insert into whimwren_private.work_claims_v1(claim_id,user_id,task_id,context_key,holder_binding_id,write_set,fence,
        expires_at,hard_deadline_at,status,idempotency_key)
      values('${claimId}','${user}',gen_random_uuid(),'global',gen_random_uuid(),'{apps/whimwren-cloud}',1,now()+interval '1 hour',
        now()+interval '2 hours','ACTIVE','b8ci-fixture-claim');
      set session_replication_role = origin;`);
    const publish = (client, v) => client.query(`insert into whimwren_private.work_claim_publications_v1
      (user_id,claim_id,execution_epoch,repository,head_sha,pr_ref,run_id,publication_key,independent_identity)
      values($1,$2,1,'tdoljyj/cross-memory-system',$3,'tdoljyj/cross-memory-system#7',null,$4,$5::jsonb)
      on conflict do nothing returning publication_id`, [user, claimId, v.job.headSha, v.publication_key, json(v)]);
    const otherName = async (client, v) =>
      (await client.query('select whimwren_private.work_claim_independent_other_name_v1($1,$2::jsonb) hit', [user, json(v)])).rows[0].hit;

    await t.test('begin runs the switch-over guard after its locks and before it writes', () => {
      const body = after.work_claim_independent_begin_v1;
      const at = (text) => body.indexOf(text);
      assert.ok(at('work_claim_independent_other_name_v1(b.user_id,identity)') > 0, 'begin calls the guard');
      assert.ok(at('work_claim_lock(b.user_id)') < at('work_claim_independent_other_name_v1'), 'the per-user lock comes first');
      assert.ok(at('for update') < at('work_claim_independent_other_name_v1'), 'the claim row lock comes first');
      assert.ok(at('work_claim_independent_other_name_v1') < at('insert into whimwren_private.work_claim_publications_v1'),
        'the guard runs before the insert');
      assert.ok(body.includes("'work_claim_publication_idempotency_conflict'"), 'a hit is refused as an idempotency conflict');
    });

    await t.test('only the same job under the other name is a hit; same-name replays and retries are not', async () => {
      const old1 = identity({ family: 'clued', claimId });
      assert.equal((await publish(admin, old1)).rows.length, 1, 'the old-name publication is written');
      assert.equal(await otherName(admin, old1), false, 'a same-name replay is left to the effect key path');
      assert.equal(await otherName(admin, { ...old1, controller_id: crypto.randomUUID() }), false,
        'a same-name replay from another controller is not a hit either');
      assert.equal(await otherName(admin, identity({ family: 'whimwren', claimId })), true,
        'the same job under the new name is a hit');
      assert.equal(await otherName(admin, identity({ family: 'whimwren', claimId, createdAt: '2026-12-25T01:00:00Z' })), true,
        'a later createdAt does not make it another job');
      assert.equal(await otherName(admin, identity({ family: 'whimwren', claimId, attempt: 2 })), false,
        'a retry (attempt 2) under the new name is another job and goes on');
      const differentCheck = identity({ family: 'whimwren', claimId });
      differentCheck.job = { ...differentCheck.job, role: 'work-admission' };
      assert.equal(await otherName(admin, differentCheck), false, 'another role is another job');
      const otherUser = crypto.randomUUID();
      assert.equal((await admin.query('select whimwren_private.work_claim_independent_other_name_v1($1,$2::jsonb) hit',
        [otherUser, json(identity({ family: 'whimwren', claimId }))])).rows[0].hit, false, 'other users are never matched');
      const new2 = identity({ family: 'whimwren', claimId, attempt: 2 });
      assert.equal((await publish(admin, new2)).rows.length, 1, 'the retry is written');
      assert.equal(await otherName(admin, identity({ family: 'clued', claimId, attempt: 2 })), true,
        'the retry sent again under the old name is a hit too');
    });

    await t.test('two copies at the same moment: the second waits for the per-user lock and then sees the first', async () => {
      const a = server.getPgClient(), b = server.getPgClient();
      await a.connect(); await b.connect();
      try {
        await a.query('begin');
        await a.query('select whimwren_private.work_claim_lock($1)', [user]);
        const job = identity({ family: 'clued', claimId });
        job.job = { ...job.job, testSha: 'e'.repeat(40) };
        // A job not used above; its ids are rebuilt for each name so each row passes the provider CHECK.
        const first = rebuilt(job, 'clued'), second = rebuilt(job, 'whimwren');
        assert.equal(await otherName(a, first), false, 'nothing is there yet');
        assert.equal((await publish(a, first)).rows.length, 1);
        const bPid = Number((await b.query('select pg_backend_pid() pid')).rows[0].pid);
        let secondSaw;
        await b.query('begin');
        const waiting = (async () => {
          await b.query('select whimwren_private.work_claim_lock($1)', [user]);
          secondSaw = await otherName(b, second);
          await b.query('rollback');
        })().then(() => ({}), (error) => ({ error }));
        // Read the wait graph instead of sleeping; each poll is one round trip, no clock involved.
        let blocked = false;
        for (let n = 0; n < 20000 && !blocked; n += 1) {
          blocked = (await admin.query('select exists(select 1 from pg_locks where pid=$1 and not granted) blocked',
            [bPid])).rows[0].blocked;
        }
        assert.equal(blocked, true, 'the second copy waits on the per-user lock');
        assert.equal(secondSaw, undefined, 'the second copy has not looked yet');
        await a.query('commit');
        const done = await waiting;
        if (done.error) throw done.error;
        assert.equal(secondSaw, true, 'once the first commits, the second copy is refused');
      } finally {
        await a.query('rollback').catch(() => {});
        await a.end().catch(() => {}); await b.end().catch(() => {});
      }
    });
  } finally {
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
