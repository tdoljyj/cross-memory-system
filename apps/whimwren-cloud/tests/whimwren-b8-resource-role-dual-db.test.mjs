// Whimwren rename B8, Resource Center artifact role step 1 (20261226002000): the fourteen database checks of
// mutation.artifact_role = 'clued_resource' also accept 'whimwren_resource', the resolved and settled authorities echo
// the value the request carried, the journal-versus-job comparisons ignore which of the two values the request
// carried, the old bodies are backed up, and running the file again changes nothing.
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
const MIGRATION = '20261226002000_whimwren_b8_resource_role_dual_v1.sql';
// The stored-names migration ends the dual acceptance this file tests; the last subtest applies it.
const STORED_NAMES = '20261231040000_whimwren_stored_names_v1.sql';
const hash = () => crypto.randomBytes(32).toString('hex');
const json = JSON.stringify;
const PRIVATE = ['storage_cloud_job_mutation_v2', 'storage_conflict_verified_v1', 'storage_current_registration_plan_v1',
  'storage_job_begin_v1', 'storage_job_begin_v2', 'storage_job_provider_attempt_v1', 'storage_job_provider_attempt_v2',
  'storage_legacy_create_absent_candidate_v1', 'storage_legacy_directory_candidate_v1',
  'storage_native_load_before_conflict_v1', 'storage_scheduled_before_conflict_v1', 'storage_settle_authority_v1',
  'storage_verified_before_conflict_v1'];
const AUTHORITY = 'whimwren_resource_center_authority_v1';
const ALL = [AUTHORITY, ...PRIVATE];
// Every form of the old single-value check; none may remain after the file.
const OLD_CHECKS = [
  /->>'artifact_role' is distinct from 'clued_resource'/,
  /->>'artifact_role',''\)<>'clued_resource'/,
  /->>'artifact_role'='clued_resource'/,
  /,'clued_resource'\)='clued_resource'/,
  /jsonb_build_object\('artifact_role','clued_resource'\)\)/,
  /'artifact_role','clued_resource','governance_class'/,
];

test('B8 Resource Center artifact role: both values accepted, authority echoes the request, old bodies backed up',
  { timeout: 420000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-b8-res-dual-'));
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
      where (n.nspname='whimwren_private' and p.proname = any($1)) or (n.nspname='public' and p.proname=$2)`,
      [PRIVATE, AUTHORITY])).rows.map((r) => [r.proname, r.body]));
    let before;
    for (const name of (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((n) => n.endsWith('.sql')).sort()) {
      if (name === MIGRATION) before = await bodies();
      if (name === STORED_NAMES) break;
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    assert.ok(before, `${MIGRATION} must be in the migration folder`);
    assert.deepEqual(Object.keys(before).sort(), [...ALL].sort(), 'all fourteen functions exist before the file');
    const after = await bodies();
    const one = async (text, args = []) => (await admin.query(text, args)).rows[0];

    await t.test('no single-value check of the old artifact role remains; each function takes the new value', () => {
      for (const name of ALL) {
        for (const re of OLD_CHECKS) assert.doesNotMatch(after[name], re, `${name}: ${re}`);
        assert.notEqual(after[name], before[name], `${name} changed`);
      }
      for (const name of ['storage_conflict_verified_v1', 'storage_job_begin_v1', 'storage_job_begin_v2',
        'storage_job_provider_attempt_v1', 'storage_job_provider_attempt_v2', 'storage_native_load_before_conflict_v1',
        'storage_scheduled_before_conflict_v1', 'storage_verified_before_conflict_v1']) {
        assert.match(after[name], /whimwren_private\.resource_mutation_differs_v1\(/, `${name} compares through the helper`);
      }
      assert.match(after[AUTHORITY], /'artifact_role',v_mutation->>'artifact_role','governance_class'/,
        'the resolved authority echoes the request value');
      assert.match(after.storage_settle_authority_v1,
        /when m\.exact_request->'mutation'->>'artifact_role'='whimwren_resource' then 'whimwren_resource' else 'clued_resource' end/,
        'the settled authority echoes the journalled request value');
    });

    await t.test('the old definitions are saved before the change, and a second run changes nothing', async () => {
      const saved = (await admin.query(`select row_key, old_value->>'definition' definition
        from whimwren_private.b8_fn14_backup_v1 where kind='b8res_function'`)).rows;
      assert.equal(saved.length, ALL.length);
      for (const { row_key, definition } of saved) {
        const name = ALL.find((f) => row_key.startsWith(`whimwren_private.${f}(`) || row_key.startsWith(`${f}(`)
          || row_key.startsWith(`public.${f}(`));
        assert.ok(name, `${row_key} is one of the changed functions`);
        assert.equal(definition, before[name], `${name} backup is the definition from before the migration`);
      }
      await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', MIGRATION), 'utf8'));
      assert.deepEqual(await bodies(), after, 'running the file again leaves every body as it was');
    });

    await t.test('journal-versus-job comparison: either accepted value matches, anything else differs', async () => {
      const differs = async (a, b) => (await one('select whimwren_private.resource_mutation_differs_v1($1::jsonb,$2::jsonb) d',
        [a === null ? null : json(a), b === null ? null : json(b)])).d;
      const job = { operation: 'create', destination_path: '/r/a.txt', target_kind: 'file' };
      assert.equal(await differs({ ...job, artifact_role: 'clued_resource' }, job), false, 'old value matches its job');
      assert.equal(await differs({ ...job, artifact_role: 'whimwren_resource' }, job), false, 'new value matches its job');
      assert.equal(await differs({ ...job, artifact_role: 'whimwren_resource' }, { ...job, artifact_role: 'clued_resource' }), false,
        "a job's own artifact_role is overridden, as before");
      assert.equal(await differs({ ...job, artifact_role: 'kooyumi_resource' }, job), true, 'any other value differs');
      assert.equal(await differs(job, job), true, 'a journalled mutation without artifact_role differs, as before');
      assert.equal(await differs({ ...job, artifact_role: 'clued_resource', destination_path: '/r/b.txt' }, job), true,
        'any other field difference still differs');
      assert.equal(await differs(null, job), true, 'a missing journalled mutation differs');
      assert.equal(await differs('x', job), true, 'a non-object journalled mutation differs without an error');
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await one(`select has_function_privilege($1,'whimwren_private.resource_mutation_differs_v1(jsonb,jsonb)','EXECUTE') yes`,
          [role])).yes, false, `${role} cannot call the helper`);
      }
    });

    await t.test('Resource Center authority: both values pass the request check, any other value is request_invalid', async () => {
      const request = (role) => ({ contract: 'whimwren.resource-center-authority/1', nonce: crypto.randomUUID(),
        policy_version: 'whimwren.resource-center-mutation-policy/1', profile_id: crypto.randomUUID(), profile_version: 'g6/1',
        provider_identity: { root_folder_id: 'r', root_parent_id: 'p', root_folder_version: '1', source_file_id: null,
          source_file_version: null, destination_parent_id: 't', destination_parent_version: '1', destination_file_id: null,
          destination_file_version: null, provider_version: 'a'.repeat(64) },
        mutation: { operation: 'create', source_path: null, destination_path: '/r/t/current.txt', artifact_role: role,
          target_kind: 'file', directory_semantics: null, artifact_id: null, governance_class: null, delete_authority: false,
          artifact_authority_version: null, duplicate_bytes: false, currentness_identity: null, workspace_version: null } });
      const call = async (role) => (await one(`select public.${AUTHORITY}($1,$2::jsonb) v`, [hash(), json(request(role))])).v;
      for (const role of ['kooyumi_resource', '', 'whimwren_resource ']) {
        assert.deepEqual(await call(role), { status: 'denied', reason: 'request_invalid' }, `${json(role)} is refused`);
      }
      for (const role of ['clued_resource', 'whimwren_resource']) {
        const v = await call(role);
        assert.equal(v.status, 'denied', 'an unbound token is still denied');
        assert.notEqual(v.reason, 'request_invalid', `${role} passes the request check`);
      }
      await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', STORED_NAMES), 'utf8'));
      assert.deepEqual(await call('clued_resource'), { status: 'denied', reason: 'request_invalid' }, 'afterwards the old value is refused');
      assert.notEqual((await call('whimwren_resource')).reason, 'request_invalid', 'and the new one still passes');
    });
  } finally {
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
