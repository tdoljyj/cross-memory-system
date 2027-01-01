// Whimwren rename B8, the callers of the dropped old names: on the full migration chain (B8 included) every piece of
// SQL the release and maintenance scripts generate runs as it is, the upgrader's grant-client still passes the Grant
// door, now by its new name, and the execution_current read answers under the new name. The same database holds no old
// schema, no old view and one old function: the door's alias, which the sealed node package before this one still calls.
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

  await t.test('no old schema, no old view, and one old function: the Grant door alias', async () => {
    assert.deepEqual((await admin.query(`select nspname from pg_namespace
      where nspname in ('clued_private', 'clued_watchdog', 'clued_storage_source')`)).rows, []);
    assert.deepEqual((await admin.query(`select oid::regprocedure::text f from pg_proc where proname like 'clued\\_%'`)).rows
      .map((r) => r.f), ['clued_owner_grant_door_consume_v1(text,jsonb)']);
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
    await admin.query(await read('rollback/20270101170000_whimwren_one_switch_v1.rollback.sql'));
    assert.deepEqual(await state(), { gateway: true, names: true });
    await admin.query(`begin;\n${migration}\ncommit;`);
    assert.deepEqual(await state(), { gateway: false, names: false });
    assert.equal(await bodies(), switched, 'every function body is the switched one again');
  });
});
