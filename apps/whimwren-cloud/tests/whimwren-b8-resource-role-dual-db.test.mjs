// issuer-credentials: disposable embedded PostgreSQL; every issuer gets its credential row directly, in the state under test.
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
import { CV1_STOP } from './issuer-credentials-fixture.mjs';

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

// Whimwren rename, stored names (20261231040000): one transaction renames the values kept in integration, evidence and
// verification rows together with the functions that write and compare them, so only the new names are accepted
// afterwards. An issuer credential stored as cv1 becomes cv2 when its proof is next presented. Everything replaced is
// saved first, a second run changes nothing, and the rollback file puts it back.
const hex = () => crypto.randomBytes(32).toString('hex');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const cv1 = (proof) => `cv1:${sha256(`clued.credential-verifier.v1:${proof}`)}`;
const cv2 = (proof) => `cv2:${sha256(`whimwren.credential-verifier.v2:${proof}`)}`;
const OLD_MIME = 'application/vnd.clued.segment-input.v1+json';
const NEW_MIME = 'application/vnd.whimwren.segment-input.v1+json';

test('stored names: rows, constraint and functions move to the whimwren names in one transaction', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-stored-names-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: hex(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let admin;
  let other;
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
    const names = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((n) => n.endsWith('.sql')).sort();
    const cut = names.indexOf(STORED_NAMES);
    assert.ok(cut > 0, `${STORED_NAMES} must be in the migration folder`);
    const read = (name) => fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8');
    const apply = async (name) => {
      try { await admin.query(await read(name)); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    };
    for (const name of names.slice(0, cut)) await apply(name);
    const sql = await read(STORED_NAMES);
    const rollbackSql = await fs.readFile(path.join(root, 'supabase/rollback', STORED_NAMES.replace(/\.sql$/, '.rollback.sql')), 'utf8');
    const one = async (text, args = []) => (await admin.query(text, args)).rows[0];

    // Rows as production holds them.
    const owner = crypto.randomUUID();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'stored-names@example.invalid',now())`, [owner]);
    const receipt = crypto.randomUUID();
    const host = (await one('select host from whimwren_private.integration_hosts_v1 limit 1')).host;
    const policy = (await one('select max(policy_version) v from whimwren_private.integration_policy_v1')).v;
    const integration = (await one(`insert into whimwren_private.integrations_v1(owner_id,host,provider,tenant_status,account_status,
        connection_status,active_binding_domain,identity_completeness,identity_claim_state,current_identity_snapshot_id,adapter_family,
        adapter_version,install_status,recovery_policy,first_authorization_required,policy_version,created_receipt_id,last_receipt_id)
      values($1,$2,'clued.oauth.v12','UNAVAILABLE','UNAVAILABLE','UNAVAILABLE','clued.default.v1','INCOMPLETE','INCOMPLETE_UNCLAIMED',
        $3,'generic','1','PENDING','PERMITS_REAUTH',true,$4,$3,$3) returning integration_id`, [owner, host, receipt, policy])).integration_id;
    const connection = (await one(`insert into whimwren_private.integration_connections_v1(integration_id,binding_id,connection_kind,
        link_status,scopes_at_link,provider,provider_connection_id,link_authority,link_receipt_id)
      values($1,$2,'OAUTH_V12','CURRENT',array['context:read'],'clued.oauth.v12','x','CREATE',$3) returning connection_id`,
    [integration, crypto.randomUUID(), receipt])).connection_id;
    await admin.query(`insert into whimwren_private.integration_canonical_verifications_v1(integration_id,verification_contract,result,
        checks,subject_digest,connection_id,evidence_sha256,receipt_id,valid_until)
      values($1,'clued.crv.v1','PASS','{}',$2,$3,$2,$4,now()+interval '1 day')`, [integration, hex(), connection, receipt]);
    for (const mime of [OLD_MIME, 'text/plain']) {
      await admin.query(`insert into public.whimwren_evidence(user_id,evidence_schema_version,evidence_type,storage_ref,content_hash,receipt_id,mime_type)
        values($1,1,'file','ref',$2,$3,$4)`, [owner, hex(), receipt, mime]);
    }
    const issuer = async (verifier, state = 'active') => {
      const key = hex();
      await admin.query(`insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,'t')`,
        [key, `https://${key.slice(0, 12)}.example.invalid/mcp`]);
      const { id } = await one(`select id from whimwren_private.issuer_identities_v1 where kind='authorization' and legacy_key=$1`, [key]);
      await admin.query(`insert into whimwren_private.issuer_credentials_v1(issuer_id,generation,verifier,state,activated_at,retired_at)
        values($1,1,$2,$3,now(),case when $3='retired' then now() end)`, [id, verifier, state]);
      return { id, key };
    };

    const snapshot = async () => ({
      functions: Object.fromEntries((await admin.query(`select p.oid::regprocedure::text sig, pg_get_functiondef(p.oid) def from pg_proc p
        where p.pronamespace in ('public'::regnamespace,'whimwren_private'::regnamespace) and p.prokind='f'`)).rows.map((r) => [r.sig, r.def])),
      providers: (await admin.query('select * from whimwren_private.integration_providers_v1 order by provider')).rows,
      domains: (await admin.query('select * from whimwren_private.integration_binding_domains_v1 order by domain')).rows,
      integrations: (await admin.query('select * from whimwren_private.integrations_v1')).rows,
      connections: (await admin.query('select * from whimwren_private.integration_connections_v1')).rows,
      verifications: (await admin.query('select * from whimwren_private.integration_canonical_verifications_v1')).rows,
      evidence: (await admin.query('select * from public.whimwren_evidence order by mime_type')).rows,
      check: (await one(`select pg_get_constraintdef(oid) d from pg_constraint
        where conname='integration_canonical_verifications_verification_contract_check'`)).d,
    });
    const before = await snapshot();

    await t.test('the file stops while a claim key made from the old names exists', async () => {
      await admin.query('begin');
      try {
        await admin.query(`update whimwren_private.integrations_v1 set claim_key_sha256=$1, identity_completeness='COMPLETE',
          identity_claim_state='CURRENT_CLAIM_HOLDER', tenant_status='NOT_APPLICABLE', account_status='NOT_APPLICABLE',
          connection_status='NOT_APPLICABLE'`, [hex()]);
        await assert.rejects(admin.query(sql), /whimwren_stored_names_claim_key_exists/);
      } finally { await admin.query('rollback'); }
    });

    await apply(STORED_NAMES);
    const after = await snapshot();

    await t.test('current rows and functions hold no replaced name, and no other column changed', async () => {
      const rename = (value) => JSON.parse(JSON.stringify(value).replaceAll('clued.oauth.v12', 'whimwren.oauth.v12')
        .replaceAll('clued.binding.v1', 'whimwren.binding.v1').replaceAll('clued.default.v1', 'whimwren.default.v1')
        .replaceAll('clued.crv.v1', 'whimwren.crv.v1').replaceAll(OLD_MIME, NEW_MIME));
      const plain = (value) => JSON.parse(JSON.stringify(value));
      const order = (rows) => [...rows].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
      for (const key of ['providers', 'domains', 'integrations', 'connections', 'verifications', 'evidence']) {
        assert.deepEqual(order(plain(after[key])), order(rename(before[key])), key);
        assert.doesNotMatch(JSON.stringify(after[key]), /clued/, key);
      }
      assert.equal(after.integrations[0].provider, 'whimwren.oauth.v12');
      assert.equal(after.check, "CHECK ((verification_contract = 'whimwren.crv.v1'::text))");
      const changed = Object.keys(before.functions).filter((sig) => after.functions[sig] !== before.functions[sig]).sort();
      assert.equal(changed.length, 23, changed.join('\n'));
      assert.deepEqual((await admin.query(`select row_key from whimwren_private.b8_fn14_backup_v1 where kind='stored_function' order by 1`))
        .rows.map((r) => r.row_key).sort(), changed);
      const allowed = ['resource_mutation_differs_v1', 'storage_current_registration_plan_v1', 'storage_legacy_create_absent_candidate_v1',
        'storage_legacy_directory_candidate_v1', 'storage_settle_authority_v1'];
      for (const [sig, def] of Object.entries(after.functions)) {
        if (!def.includes('clued_resource')) continue;
        assert.ok(allowed.some((name) => sig.includes(name)), `${sig} accepts clued_resource, but only readers of the journal may`);
      }
    });

    await t.test('the new names are the only ones a new value can use', async () => {
      await assert.rejects(admin.query(`update whimwren_private.integration_canonical_verifications_v1 set verification_contract='clued.crv.v1'`), /verification_contract_check/);
      await assert.rejects(admin.query(`update whimwren_private.integrations_v1 set provider='clued.oauth.v12'`), /provider_fkey/);
      const hash = (await one(`select whimwren_private.ci_heartbeat_token_hash_v1($1) h`, [hex()])).h;
      assert.match(hash, /^cv[02]:/);
      await assert.rejects(admin.query(`select whimwren_private.issuer_credential_stage_v1($1,$2)`, [crypto.randomUUID(), cv1(hex())]), /issuer_verifier_required/);
      const material = (await one(`select whimwren_private.integration_claim_key_material_v1($1,'h','p','a','b','c','d','e','f','g')::text m`, [owner])).m;
      assert.match(material, /whimwren\.integration-claim-key\.v1/);
      assert.match(material, /whimwren_principal_id/);
      assert.doesNotMatch(material, /clued/);
    });

    await t.test('an issuer credential becomes cv2 when the transaction that presented its proof commits', async () => {
      const stored = async (id) => (await one('select verifier, state, generation::int from whimwren_private.issuer_credentials_v1 where issuer_id=$1', [id]));
      const queued = async () => (await one('select count(*)::int n from whimwren_private.issuer_credential_upgrades_v2')).n;
      const resolve = (proof, client = admin) => client.query(`select whimwren_private.issuer_resolve_identity_v1($1,'authorization') k`, [proof]);
      const proof = hex();
      const { id, key } = await issuer(cv1(proof));
      await admin.query('begin');
      assert.equal((await resolve(proof)).rows[0].k, key);
      assert.equal((await stored(id)).verifier, cv1(proof), 'unchanged while the request runs');
      await admin.query('rollback');
      assert.equal((await stored(id)).verifier, cv1(proof), 'unchanged after a rollback');

      other = server.getPgClient();
      await other.connect();
      await other.query('begin');
      await resolve(proof, other); // holds the credential row for share
      assert.equal((await resolve(proof)).rows[0].k, key, 'the request succeeds while another one holds the row');
      assert.equal((await stored(id)).verifier, cv1(proof), 'left for a later use');
      await other.query('rollback');

      assert.equal((await resolve(proof)).rows[0].k, key);
      assert.deepEqual(await stored(id), { verifier: cv2(proof), state: 'active', generation: 1 });
      assert.equal(await queued(), 0);
      assert.equal((await resolve(proof)).rows[0].k, key, 'the same proof still resolves');
      await assert.rejects(resolve(hex()), (error) => error.code === '42501');

      const change = (set, where) => admin.query(`update whimwren_private.issuer_credentials_v1 set ${set} where issuer_id=$1`, [where]);
      const second = await issuer(cv1(hex()));
      await assert.rejects(change(`verifier='${cv2(hex())}', generation=2`, second.id), /issuer_credential_history_immutable/);
      await assert.rejects(change(`verifier='${cv1(hex())}'`, second.id), /issuer_credential_history_immutable/);
      await assert.rejects(change(`verifier='${cv2(hex())}'`, id), /issuer_credential_history_immutable/, 'cv2 stays');
      const retired = await issuer(cv1(hex()), 'retired');
      await assert.rejects(change(`verifier='${cv2(hex())}'`, retired.id), /issuer_credential_history_immutable/);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await one(`select has_table_privilege($1,'whimwren_private.issuer_credential_upgrades_v2','SELECT,INSERT,UPDATE,DELETE')
          or has_function_privilege($1,'whimwren_private.issuer_credential_upgrade_v2(uuid,bigint,text,text)','EXECUTE')
          or has_function_privilege($1,'whimwren_private.issuer_credential_upgrade_apply_v2()','EXECUTE') yes`, [role])).yes, false, role);
      }
    });

    await t.test('a second run changes nothing; the rollback restores everything; the file applies again', async () => {
      await admin.query(sql);
      assert.deepEqual(await snapshot(), after);
      await admin.query(rollbackSql);
      const restored = await snapshot();
      assert.deepEqual(restored, before);
      assert.equal((await one(`select to_regclass('whimwren_private.issuer_credential_upgrades_v2') is null gone`)).gone, true);
      await admin.query(sql);
      assert.deepEqual(await snapshot(), after);
    });
    // The later file that ends cv1 needs every issuer in use converted; whimwren-cv1-stop-db covers it.
    for (const name of names.slice(cut + 1, names.indexOf(CV1_STOP))) await apply(name);

    await t.test('the Worker can present an issuer by itself, which renews the stored form; nobody else can', async () => {
      const present = (proof, kind = 'authorization') => admin.query('select public.whimwren_issuer_present_v1($1,$2) r', [proof, kind]);
      const proof = hex();
      const { id } = await issuer(cv1(proof));
      await assert.rejects(present(hex()), (error) => error.code === '42501');
      await assert.rejects(present(proof, 'storage'), (error) => error.code === '42501', 'an issuer of the other kind');
      await admin.query('set role whimwren_worker_gateway');
      try { assert.deepEqual((await present(proof)).rows[0].r, { status: 'ok' }); } finally { await admin.query('reset role'); }
      assert.equal((await one('select verifier from whimwren_private.issuer_credentials_v1 where issuer_id=$1', [id])).verifier, cv2(proof));
      assert.deepEqual((await present(proof)).rows[0].r, { status: 'ok' }, 'and stays accepted');
      for (const role of ['anon', 'authenticated', 'service_role']) {
        assert.equal((await one(`select has_function_privilege($1,'public.whimwren_issuer_present_v1(text,text)','EXECUTE') yes`, [role])).yes, false, role);
      }
    });
  } finally {
    await other?.end().catch(() => {});
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
