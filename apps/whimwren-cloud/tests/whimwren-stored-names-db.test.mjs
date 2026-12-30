// issuer-credentials: disposable embedded PostgreSQL; every issuer gets its credential row directly, in the state under test.
// Whimwren rename, stored names (20261231040000): one transaction renames the values kept in integration, evidence and
// verification rows together with the functions that write and compare them, so only the new names are accepted
// afterwards. An issuer credential stored as cv1 becomes cv2 when its proof is next presented. Everything replaced is
// saved first, a second run changes nothing, and the rollback file puts it back.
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
const MIGRATION = '20261231040000_whimwren_stored_names_v1.sql';
const hex = () => crypto.randomBytes(32).toString('hex');
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const cv1 = (proof) => `cv1:${sha256(`clued.credential-verifier.v1:${proof}`)}`;
const cv2 = (proof) => `cv2:${sha256(`whimwren.credential-verifier.v2:${proof}`)}`;
const OLD_MIME = 'application/vnd.clued.segment-input.v1+json';
const NEW_MIME = 'application/vnd.whimwren.segment-input.v1+json';

test('stored names: rows, constraint and functions move to the whimwren names in one transaction', { timeout: 600000 }, async (t) => {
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
    const cut = names.indexOf(MIGRATION);
    assert.ok(cut > 0, `${MIGRATION} must be in the migration folder`);
    const read = (name) => fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8');
    const apply = async (name) => {
      try { await admin.query(await read(name)); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    };
    for (const name of names.slice(0, cut)) await apply(name);
    const sql = await read(MIGRATION);
    const rollbackSql = await fs.readFile(path.join(root, 'supabase/rollback', MIGRATION.replace(/\.sql$/, '.rollback.sql')), 'utf8');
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

    await apply(MIGRATION);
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
    for (const name of names.slice(cut + 1)) await apply(name);
  } finally {
    await other?.end().catch(() => {});
    await admin?.end().catch(() => {});
    await stopCluster(server);
    await fs.rm(directory, { recursive: true, force: true });
  }
});
