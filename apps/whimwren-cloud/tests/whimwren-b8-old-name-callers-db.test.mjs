// Whimwren rename B8, the callers of the dropped old names: on the full migration chain (B8 included) every piece of
// SQL the release and maintenance scripts generate runs as it is, the upgrader's grant-client still passes the Grant
// door, now by its new name, and the execution_current read answers under the new name. The same database holds no old
// schema, no old view and no old function.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import test from 'node:test';
import { schedulingFixture, uuid, digest, sha } from './ci-scheduling-stage1-fixture.mjs';
import { buildStateSql, buildStageSql, buildActivateSql, proofOf, verifierOf } from '../scripts/issuer-provision.mjs';
import { ISSUERS } from '../scripts/alt-issuer-provision.mjs';
import { seedFixtures } from '../scripts/drill-test-sync.mjs';
import { buildPreflightSql, buildCutoverSql, GOOGLE_CLIENT_ID, OLD_CALLBACK, NEW_CALLBACK, WHIMWREN_CALLBACK }
  from '../scripts/storage-google-redirect-cutover.mjs';
import { grantClient, DOOR_RPC } from '../../../work/independent-ci-resident-v1/upgrader/src/grant-client.mjs';
import { executionEpochCurrent } from '../../../scripts/ci/whimwren-work-admission.mjs';
import { batchOf, drill, landReadyBatch } from './merge-train-rollout-db.test.mjs';
import { trainHeadWorkKey, trainLandingSlotKey }
  from '../../../work/actions-hosted-migration/independent-ci-v1/src/merge-train-v2-contract.mjs';

// raw-binding-grants: the one Binding inserted here comes after schedulingFixture(), which calls allowRawTestBindings.
// issuer-credentials: the one storage app row has execution_enabled=false and only the redirect-cutover SQL reads and moves
// it; no storage authorization is issued or used here.
const URL_BASE = 'https://b8callers.supabase.co';
// A multi-statement script answers one result per statement.
const rowsOf = (answer) => (Array.isArray(answer) ? answer.flatMap((one) => one.rows) : answer.rows);

test('B8: the generated SQL, the Grant door and execution_current work where the old names are gone',
  { timeout: 600000 }, async (t) => {
  const f = await schedulingFixture();
  t.after(() => f.close());
  const { admin } = f;
  const one = async (text, values) => (await admin.query(text, values)).rows[0];

  await t.test('no old schema, no old view and no old function', async () => {
    assert.deepEqual((await admin.query(`select nspname from pg_namespace
      where nspname in ('clued_private', 'clued_watchdog', 'clued_storage_source')`)).rows, []);
    assert.deepEqual((await admin.query(`select oid::regprocedure::text f from pg_proc where proname like 'clued\\_%'`)).rows, []);
    assert.equal((await one(`select count(*)::int n from pg_class where relkind in ('v', 'm') and relname like 'clued\\_%'`)).n, 0);
  });

  await t.test('issuer-provision: the state, stage and activate scripts', async () => {
    const { resource } = ISSUERS.find((row) => row.slot === 'com');
    const state = async () => JSON.parse(rowsOf(await admin.query(buildStateSql(resource)))
      .find((r) => r.json_build_object !== undefined).json_build_object);
    const identityKey = crypto.randomBytes(32).toString('hex');
    const verifier = verifierOf(proofOf(crypto.randomBytes(32).toString('hex')));
    assert.equal((await state()).registrations, 0);
    const generation = Number(rowsOf(await admin.query(buildStageSql({ resource, identityKey, verifier })))
      .find((r) => r.generation !== undefined).generation);
    assert.deepEqual(await state(), { registrations: 1, identity_key: identityKey, revoked: false, active: 0 });
    const activate = buildActivateSql({ resource, identityKey, verifier, generation });
    await admin.query(activate);
    assert.equal((await state()).active, 1);
    await admin.query(activate);
    assert.equal((await state()).active, 1, 'replaying the activation changes nothing');
  });

  await t.test('drill-test-sync: the parking spots and the kit project', async () => {
    await admin.query('alter table auth.users add column created_at timestamptz default clock_timestamp()');
    const scope = `project:${uuid()}`;
    const seeded = await seedFixtures(admin, { scope });
    assert.equal(seeded.users, 2);
    assert.equal(seeded.seeded, 2);
    assert.equal(seeded.project, 'seeded');
    assert.equal((await seedFixtures(admin, { scope })).seeded, 0, 'a second run adds nothing');
  });

  await t.test('storage-google-redirect-cutover: preflight and both directions', async () => {
    const issuer = uuid();
    const key = digest('b8-storage-issuer');
    await admin.query(`insert into whimwren_private.issuer_identities_v1(id,kind,legacy_key) values($1,'storage',$2)`, [issuer, key]);
    await admin.query(`insert into whimwren_private.storage_oauth_apps_v1
      (issuer_hash,oauth_client_id,redirect_uri,execution_enabled,read_enabled,onboard_open)
      values($1,$2,$3,false,true,true)`, [key, GOOGLE_CLIENT_ID, OLD_CALLBACK]);
    const redirect = async () => rowsOf(await admin.query(buildPreflightSql()))
      .find((r) => r.redirect_uri !== undefined).redirect_uri;
    const move = (from, to) => admin.query(buildCutoverSql({ contract: 'whimwren.storage-google-redirect-cutover/2',
      storage_issuer_id: issuer, from, to,
      expected_flags: { execution_enabled: false, read_enabled: true, onboard_open: true } }));
    assert.equal(await redirect(), OLD_CALLBACK);
    await move(OLD_CALLBACK, NEW_CALLBACK);
    assert.equal(await redirect(), NEW_CALLBACK);
    await move(NEW_CALLBACK, WHIMWREN_CALLBACK);
    assert.equal(await redirect(), WHIMWREN_CALLBACK);
  });

  await t.test('the upgrader grant-client consumes a Grant through the door', async () => {
    const agent = 'b8-upgrader';
    const token = `clued_bnd_${crypto.randomBytes(24).toString('hex')}`;
    const binding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic',$2,$3,array['context:read'],array['global']) returning id`,
    [f.user, agent, crypto.createHash('sha256').update(token).digest('hex')])).rows[0].id;
    await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id,effective_at,purpose)
      values($1,$2,'resident-upgrade',clock_timestamp(),$3,clock_timestamp(),'unspecified')`,
    [f.user, binding, f.claimResult.receipt_id]);
    const anon = await f.connect('anon');
    const called = [];
    // PostgREST's answer for this one RPC: the function the URL names, run as anon.
    const fetchImpl = async (url, init) => {
      const name = String(url).slice(`${URL_BASE}/rest/v1/rpc/`.length);
      assert.equal(name, DOOR_RPC);
      called.push(name);
      const body = JSON.parse(init.body);
      const v = (await anon.query(`select public.${name}($1, $2::jsonb) v`, [body.p_token_hash, JSON.stringify(body.p_input)])).rows[0].v;
      return new Response(JSON.stringify(v), { status: 200 });
    };
    const client = grantClient({ supabaseUrl: URL_BASE, publishableKey: 'sb_publishable_fixture',
      confirmOrigin: 'https://confirm.example.invalid', fetchImpl, readToken: async () => token });
    const answer = await client.consume({ opId: uuid(), resource: `ci-resident:${agent}/${'d'.repeat(64)}` });
    assert.equal(answer.kind, 'consumed', JSON.stringify(answer));
    assert.deepEqual(called, ['whimwren_owner_grant_door_consume_v1']);
  });

  // The server answers this read only with no token hash (20261011131755): the way the admission script asks
  // (executionEpochCurrent, anon key and a null hash).
  await t.test('execution_current answers under the new name', async () => {
    const ci = await f.connect('anon');
    const repository = 'fixture/repository-12345';
    const env = { WHIMWREN_SUPABASE_URL: URL_BASE, WHIMWREN_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture' };
    let asked = 0;
    const fetchImpl = async (url, init) => {
      const name = String(url).slice(`${URL_BASE}/rest/v1/rpc/`.length);
      assert.equal(name, 'whimwren_work_verify_v1');
      const body = JSON.parse(init.body);
      assert.equal(body.p_token_hash, null);
      const v = (await ci.query(`select public.${name}($1, $2::jsonb) v`, [body.p_token_hash, JSON.stringify(body.p_input)])).rows[0].v;
      asked += 1;
      return new Response(JSON.stringify(v), { status: 200 });
    };
    // No execution is guarded for this head, which the reader takes as current.
    assert.equal(await executionEpochCurrent(fetchImpl, env, process.cwd(), { repository, head_sha: sha('b8-head'),
      pr_ref: `${repository}#1`, target_branch: 'main' }), true);
    assert.equal(asked, 1);
  });

  // Last, because it puts the old names back for a moment: the hand-run rollback works on the real chain, and the
  // migration applies again after it.
  await t.test('the one-switch rollback restores the earlier bodies, and the migration applies again', async () => {
    const read = (path) => fs.readFile(new URL(`../supabase/${path}`, import.meta.url), 'utf8');
    const migration = await read('migrations/20270101170000_whimwren_one_switch_v1.sql');
    const state = async () => one(`select strpos(pg_get_functiondef('whimwren_private.authorization_writer_gateway_hint_v2(text)'::regprocedure), 'clued_worker_gateway') > 0 gateway,
      (select pg_get_constraintdef(oid) like '%kooyumi%' from pg_constraint where conname = 'ci_publish_keys_v1_check_name_check') names`);
    const bodies = async () => (await one(`select md5(string_agg(oid::regprocedure::text || prosrc, '' order by oid::regprocedure::text)) h
      from pg_proc where pronamespace in ('public'::regnamespace, 'whimwren_private'::regnamespace)`)).h;
    const switched = await bodies();
    assert.deepEqual(await state(), { gateway: false, names: false });
    // A later migration patches a body the switch saved (work_claim_receiver_collect_v1): it goes back first and
    // comes again last, as rollbacks run in reverse order.
    const later = '20270102150000_work_claim_drop_resend_key_v1';
    await admin.query(await read(`rollback/${later}.rollback.sql`));
    await admin.query(await read('rollback/20270101170000_whimwren_one_switch_v1.rollback.sql'));
    assert.deepEqual(await state(), { gateway: true, names: true });
    await admin.query(`begin;\n${migration}\ncommit;`);
    await admin.query(`begin;\n${await read(`migrations/${later}.sql`)}\ncommit;`);
    assert.deepEqual(await state(), { gateway: false, names: false });
    assert.equal(await bodies(), switched, 'every function body is the switched one again');
  });
});

// Whimwren rename, the last two database names (20270101200000, 20270101210000): the Grant door's earlier name is gone,
// and the merge train key is derived from whimwren.merge-train/2 by the CI and the database alike. Existing work keys
// and landing slots are derived anew, an open batch is invalidated and its member forms a new one, an unsettled landing
// stops the file, and each rollback file brings the earlier state back, after which the migration applies again.
const DOOR = '20270101200000_whimwren_drop_old_door_v1';
const TRAIN_MIGRATION = '20270101210000_whimwren_train_key_v1';
const read = (path) => fs.readFile(new URL(`../supabase/${path}`, import.meta.url), 'utf8');
const earlierKey = (...parts) => crypto.createHash('sha256').update(JSON.stringify(['clued.merge-train/2', ...parts])).digest('hex');

async function run(admin, sql) {
  try { await admin.query(sql); } catch (error) { await admin.query('rollback'); throw error; }
}
const migrate = async (admin, name) => run(admin, `begin;\n${await read(`migrations/${name}.sql`)}\ncommit;`);
const rollBack = async (admin, name) => run(admin, await read(`rollback/${name}.rollback.sql`));

test('the Grant door keeps one name; the rollback brings the forwarder back with its grant', async (t) => {
  const d = await drill(t);
  const doors = async () => (await d.admin.query(`select proname, prosecdef, prosrc, proacl::text acl from pg_proc
    where pronamespace = 'public'::regnamespace and proname like '%owner_grant_door_consume_v1' order by proname`)).rows;
  const now = await doors();
  assert.deepEqual(now.map((row) => row.proname), ['whimwren_owner_grant_door_consume_v1']);
  await rollBack(d.admin, DOOR);
  const back = await doors();
  assert.deepEqual(back.map((row) => row.proname), ['clued_owner_grant_door_consume_v1', 'whimwren_owner_grant_door_consume_v1']);
  assert.deepEqual([back[0].prosecdef, back[0].prosrc], [false, 'select public.whimwren_owner_grant_door_consume_v1($1,$2)']);
  assert.deepEqual((await d.admin.query(`select r.rolname, has_function_privilege(r.rolname,
      'public.clued_owner_grant_door_consume_v1(text,jsonb)', 'execute') may
    from pg_roles r where r.rolname in ('anon', 'authenticated', 'service_role') order by 1`)).rows,
  [{ rolname: 'anon', may: true }, { rolname: 'authenticated', may: false }, { rolname: 'service_role', may: false }]);
  await migrate(d.admin, DOOR);
  assert.deepEqual(await doors(), now);
  // A body of its own under that name is never dropped.
  await d.admin.query(`create function public.clued_owner_grant_door_consume_v1(text, jsonb) returns jsonb language sql
    as $$select '{}'::jsonb$$`);
  await assert.rejects(migrate(d.admin, DOOR), /whimwren_drop_old_door_not_a_forwarder/);
  await d.admin.query('drop function public.clued_owner_grant_door_consume_v1(text, jsonb)');
});

test('the train key moves both ways with its rows, and the queue goes on with the new key', async (t) => {
  const d = await drill(t);
  const { admin, keyScope } = d;
  const fields = Object.values({ a: keyScope.tenantId, b: keyScope.projectId, c: keyScope.repositoryId, d: keyScope.targetBranch });
  const works = async () => (await admin.query(`select work_key, pr::int pr, head_sha "headSha", action, state
    from whimwren_private.ci_train_work_v2 order by pr, head_sha, action`)).rows;
  const batches = async () => (await admin.query(`select batch_id, state, receipt_id from whimwren_private.ci_train_batches_v2
    order by state desc`)).rows;
  const slots = async () => (await admin.query('select landing_slot_key, state from whimwren_private.ci_train_landing_v2')).rows;
  const label = async () => (await d.one(admin, `select case when strpos(prosrc, 'whimwren.merge-train/2') > 0 then 'whimwren'
    when strpos(prosrc, 'clued.merge-train/2') > 0 then 'clued' end value from pg_proc
    where oid = 'whimwren_private.ci_train_key_v2(jsonb)'::regprocedure`)).value;
  const assertKeys = async (name) => {
    assert.equal(await label(), name);
    const rows = await works();
    assert.ok(rows.length >= 2, `${rows.length} work rows`);
    for (const row of rows) assert.equal(row.work_key, name === 'whimwren' ? trainHeadWorkKey({ ...keyScope, ...row })
      : earlierKey('head', ...fields, row.pr, row.headSha, row.action), row.action);
    for (const row of await slots()) assert.equal(row.landing_slot_key, name === 'whimwren' ? trainLandingSlotKey(keyScope)
      : earlierKey('landing-slot', ...fields));
    return rows.map(({ pr, headSha, action, state }) => ({ pr, headSha, action, state }));
  };

  const node = await d.addNode('rename-train-key');
  const subject = d.head();
  await d.authorize(subject);
  await d.enableV2();
  const first = await d.joinAndStage(node, subject);
  assert.equal(first.state, 'waiting_checks');
  const work = await assertKeys('whimwren');

  // An open batch: invalidated with a receipt; the queued member and its state stay.
  await rollBack(admin, TRAIN_MIGRATION);
  assert.deepEqual(await assertKeys('clued'), work);
  const [dropped] = await batches();
  assert.deepEqual([dropped.batch_id, dropped.state], [first.batchId, 'invalidated']);
  assert.deepEqual((await d.one(admin, `select operation from public.whimwren_audit_receipts where id = $1`,
    [dropped.receipt_id])).operation, 'ci_train_batch_cleanup');
  await migrate(admin, TRAIN_MIGRATION);
  assert.deepEqual(await assertKeys('whimwren'), work);
  await migrate(admin, TRAIN_MIGRATION);
  assert.deepEqual(await assertKeys('whimwren'), work, 'a second run changes nothing');

  // The same member forms, checks and lands a new batch.
  const second = await d.stage(node, subject, { baseSha: d.sha('main moved on') });
  const acquired = await d.command(node, 'batch_acquire', { batchId: second.batchId });
  await landReadyBatch(d, node, acquired, second);
  assert.deepEqual(batchOf(acquired).batchId, second.batchId);
  const landed = await assertKeys('whimwren');
  assert.deepEqual((await batches()).map((row) => row.state), ['invalidated', 'completed']);
  assert.equal((await slots()).length, 1);

  // A landing that has not settled stops the file and changes nothing.
  for (const state of ['reserved', 'sent', 'unknown']) {
    await admin.query('update whimwren_private.ci_train_landing_v2 set state = $1', [state]);
    await assert.rejects(rollBack(admin, TRAIN_MIGRATION), /whimwren_train_key_rollback_landing_under_way/);
  }
  assert.deepEqual(await assertKeys('whimwren'), landed);
  await admin.query("update whimwren_private.ci_train_landing_v2 set state = 'settled'");
  await rollBack(admin, TRAIN_MIGRATION);
  assert.deepEqual(await assertKeys('clued'), landed);
  await admin.query("update whimwren_private.ci_train_landing_v2 set state = 'unknown'");
  await assert.rejects(migrate(admin, TRAIN_MIGRATION), /whimwren_train_key_landing_under_way/);
  assert.equal(await label(), 'clued');

  // A landed batch whose claims were not released yet is completed.
  await admin.query("update whimwren_private.ci_train_landing_v2 set state = 'settled'");
  await admin.query("update whimwren_private.ci_train_batches_v2 set state = 'landed' where batch_id = $1", [second.batchId]);
  await migrate(admin, TRAIN_MIGRATION);
  assert.deepEqual(await assertKeys('whimwren'), landed);
  assert.deepEqual((await batches()).map((row) => row.state), ['invalidated', 'completed']);
});
