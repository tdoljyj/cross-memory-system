// Account Binding storage admission (Task 611fcad3, Owner decision 07e3dff5): a live OAuth Binding of the account
// uses its storage by the connection's account policy with no client registration. Synthetic, disposable PostgreSQL.
import { stopCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowTestIssuerCredentials } from './issuer-credentials-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { PLATFORM_SQL } from '../scripts/production-schema-drift.mjs';

const app = path.resolve(import.meta.dirname, '..');
const sha = value => createHash('sha256').update(value).digest('hex');
const READ_DISCLOSURE = 'whimwren.storage-read-disclosure/1';
const ADMISSION = '20270102120000_storage_account_binding_admission_v1.sql';

test('an unregistered account Binding uses the account policy', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-account-binding-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: randomBytes(16).toString('hex'), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS], onLog() {}, onError() {} });
  const clients = [];
  const connect = async role => {
    const database = server.getPgClient(); clients.push(database); await database.connect();
    await database.query("set statement_timeout='20s'");
    if (role) await database.query(`set role ${role}`);
    return database;
  };
  try {
    await startCluster(server);
    const admin = server.getPgClient(); clients.push(admin); await admin.connect(); await admin.query(PLATFORM_SQL);
    const apply = async file => {
      try { await admin.query(await fs.readFile(path.join(app, 'supabase', file), 'utf8')); }
      catch (error) { throw new Error(`${file}: ${error.message}`, { cause: error }); }
    };
    const definitions = async () => (await admin.query(`select proname, replace(pg_get_functiondef(oid), chr(13), '') body from pg_proc
      where pronamespace in ('whimwren_private'::regnamespace,'public'::regnamespace) and proname in ('whimwren_storage_owner_manage_v2',
      'whimwren_storage_read_access_v1','storage_client_request_link_v3','storage_policy_evaluate_v2',
      'storage_read_evaluate_v1','storage_job_history_v2','storage_account_redirect_v1','storage_account_lineage_v1',
      'storage_client_deny_lineages_v1') order by proname`)).rows;
    for (const name of (await fs.readdir(path.join(app, 'supabase/migrations'))).filter(n => n.endsWith('.sql')).sort()) {
      if (name !== ADMISSION) { await apply(`migrations/${name}`); continue; }
      // The rollback restores every replaced body exactly, and the migration applies again after it.
      const before = await definitions();
      await apply(`migrations/${name}`);
      await apply(`rollback/${name.replace(/\.sql$/, '.rollback.sql')}`);
      assert.deepEqual(await definitions(), before);
      await apply(`migrations/${name}`);
    }
    await admin.query('reset statement_timeout; reset lock_timeout; reset search_path');
    await allowRawTestBindings(admin);
    await allowTestIssuerCredentials(admin);

    const storageIssuer = sha(randomUUID()), clientIssuer = sha(randomUUID()), resource = 'https://account-binding.invalid/mcp';
    const oauthClient = `account-binding-${randomUUID()}`;
    await admin.query("insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,'account-binding-test')", [clientIssuer, resource]);
    await admin.query("insert into whimwren_private.storage_oauth_apps_v1(issuer_hash,oauth_client_id,redirect_uri,read_enabled,execution_enabled) values($1,$2,'https://account-binding.invalid/storage/google/callback',true,true)", [storageIssuer, oauthClient]);
    const caller = await connect('whimwren_worker_gateway');

    const account = async () => {
      const user = randomUUID(), session = randomUUID(), project = randomUUID(), decision = randomUUID();
      await admin.query('insert into auth.users(id,email) values($1,$2)', [user, `account-binding-${user}@example.invalid`]);
      await admin.query('insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,certainty_status,confirmed_at)' +
        " values($1,$2,'Account binding','account binding',$3,'confirmed',now())", [project, user, 'project:' + project]);
      await admin.query('insert into public.whimwren_memories(id,user_id,title,content,scope,project_id,record_type,status,record_schema_version,lifecycle_status,' +
        "canonical_scope,type_fields,relations,source_refs,authority,confidence_reason) values($1,$2,'Owner approval','Temporary test objects only','project',$3," +
        "'decision','active',1,'active',$4,'{\"rationale\":\"Test registration\"}','{}','{}','user_explicit','Owner confirmed')", [decision, user, project, 'project:' + project]);
      await admin.query('insert into auth.sessions(id,user_id) values($1,$2)', [session, user]);
      const native = await connect('authenticated');
      await native.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
        [user, JSON.stringify({ sub: user, session_id: session })]);
      return { user, project, decision, native };
    };
    const call = async (database, fn, input) => (await database.query(`select ${fn}($1::jsonb) value`, [JSON.stringify(input)])).rows[0].value;
    const owner = await account(), stranger = await account();

    const register = async input => {
      const result = (await admin.query('select public.whimwren_resource_center_admin_v1($1,$2::jsonb) value', [owner.user,
        JSON.stringify({ source_decision_id: owner.decision, idempotency_key: randomUUID(), ...input })])).rows[0].value;
      assert.equal(result.status, 'committed', JSON.stringify(result)); return result;
    };
    const suffix = randomUUID(), rootId = `account-binding-root-${suffix}`, root = `/account-binding-${suffix}/Whimwren_资料中心`;
    const profile = (await register({ action: 'profile_register', project_id: owner.project, profile_version: `account-binding/${suffix}`,
      managed_root: root, root_folder_id: rootId, root_parent_id: `parent-${suffix}`, root_folder_version: '1' }))
      .target_refs.find(ref => ref.role === 'primary').id;
    await register({ action: 'artifact_register', profile_id: profile, path: root + '/20_P_产品与体验', provider_file_id: `track-${suffix}`,
      provider_file_version: '1', target_kind: 'directory', governance_class: 'ordinary', delete_authority: false });
    assert.equal((await admin.query('select public.whimwren_storage_cloud_qualify_v1($1,$2::jsonb) value', [owner.user, JSON.stringify({
      profile_id: profile, base_version: 1, allowed_root_children: ['20_P_产品与体验'], source_decision_id: owner.decision,
      idempotency_key: randomUUID() })])).rows[0].value.status, 'committed');
    const connected = await call(owner.native, 'public.whimwren_storage_account_v1', { action: 'register', profile_id: profile,
      source_decision_id: owner.decision, idempotency_key: randomUUID() });
    assert.equal(connected.status, 'committed');
    const connection = connected.target_refs.find(ref => ref.role === 'primary').id, receipt = connected.receipt_id;
    await admin.query("update whimwren_private.storage_connections_v1 set state='active',provider_subject='account-binding-subject',oauth_client_id=$2,credential_version=1,credential_envelope='{}' where id=$1", [connection, oauthClient]);
    const policy = randomUUID();
    await admin.query('begin');
    await admin.query(`insert into whimwren_private.storage_account_policies_v2(id,owner_id,connection_id,provider,provider_subject,root_folder_id,profile_id,
      scope_digest,policy_generation,source_decision_id,decision_version,consent_source,disclosure_version,consent_receipt_id)
      select $1,c.owner_id,c.id,c.provider,c.provider_subject,p.root_folder_id,p.id,whimwren_private.storage_policy_scope_digest_v2(c.id),1,
        c.source_decision_id,c.decision_version,'reviewed_transition','account-binding-test/1',c.receipt_id
      from whimwren_private.storage_connections_v1 c join whimwren_private.resource_center_profiles_v1 p on p.id=c.profile_id where c.id=$2`, [policy, connection]);
    await admin.query("update whimwren_private.storage_account_policies_v2 set state='active',activation_receipt_id=$2 where id=$1", [policy, receipt]);
    await admin.query("update whimwren_private.storage_connections_v1 set auth_mode='account_policy',account_policy_id=$2,auth_generation=auth_generation+1 where id=$1", [connection, policy]);
    await admin.query('commit');
    const enabled = await call(owner.native, 'public.whimwren_storage_read_access_v1', { action: 'set_classes', connection_id: connection,
      classes: ['read'], base_generation: 0, disclosure_version: READ_DISCLOSURE, idempotency_key: randomUUID() });
    assert.equal(enabled.status, 'committed', JSON.stringify(enabled));

    // An approved OAuth authorization with no registration, link or capability. Loopback by default, as Claude Code.
    const bind = async ({ who = owner, redirect = 'http://127.0.0.1:50123/callback', clientId = `client-${randomUUID()}`,
      scopes = ['context:write'], actions = ['write', 'close'] } = {}) => {
      const token = sha(randomUUID());
      const prepared = (await who.native.query('select public.whimwren_authorization_prepare_v12($1,$2::jsonb) value', [clientIssuer, JSON.stringify({
        request_digest: sha(randomUUID()), client_id: clientId, client_name: 'Account binding test', redirect_uri: redirect,
        resource, requested_scopes: scopes })])).rows[0].value;
      const approved = (await who.native.query('select public.whimwren_authorization_approve_v12($1,$2,$3,$4::jsonb,$5,clock_timestamp()+interval \'3 hours\') value', [clientIssuer,
        prepared.request_id, prepared.version, JSON.stringify([{ resource_kind: 'scope', resource_id: 'project:' + who.project, environment: 'canonical', actions }]),
        token])).rows[0].value;
      return { token, id: approved.binding_id, request: prepared.request_id, clientId, redirect };
    };
    const list = async client => (await caller.query('select public.whimwren_storage_connections_v1($1) value', [client.token])).rows[0].value;
    const ids = async client => (await list(client)).connections.map(item => item.connection_id);
    const browse = async client => (await caller.query('select public.whimwren_storage_read_v1($1,$2,$3::jsonb) value', [storageIssuer, client.token,
      JSON.stringify({ action: 'admit', connection_id: connection, operation: 'list', object_id: rootId })])).rows[0].value;
    const jobs = async (client, input) => (await caller.query('select public.whimwren_storage_jobs_router_v2($1,$2::jsonb) value', [client.token, JSON.stringify(input)])).rows[0].value;
    const evaluate = async (client, action) => (await admin.query('select whimwren_private.storage_policy_evaluate_v2(whimwren_private.credential_internal_proof_v1(b.token_hash),$2,$3,$4) value from public.whimwren_agent_bindings b where b.id=$1',
      [client.id, connection, action, randomUUID()])).rows[0].value;
    const registrations = async () => (await admin.query(`select (select count(*)::int from whimwren_private.storage_client_registrations_v2) r,
      (select count(*)::int from whimwren_private.storage_client_request_links_v2) l,
      (select count(*)::int from whimwren_private.storage_client_capabilities_v2) c`)).rows[0];
    const refused = async (client, why) => {
      assert.deepEqual(await ids(client), [], why);
      await assert.rejects(browse(client), /storage_read_denied/, why);
      await assert.rejects(evaluate(client, 'create_file'), /storage_policy_denied/, why);
    };
    const revokeClient = async client => {
      const result = await call(owner.native, 'public.whimwren_storage_owner_manage_v2',
        { action: 'revoke_client', binding_id: client.id, base_generation: 0, idempotency_key: randomUUID() });
      assert.equal(result.status, 'committed', JSON.stringify(result));
    };

    const client = await bind();
    let job;

    await t.test('an unregistered Binding lists, browses, writes and reads its job history; nothing is registered', async () => {
      const before = await registrations();
      const [entry] = (await list(client)).connections;
      assert.equal(entry.connection_id, connection);
      assert.deepEqual(entry.write_levels, ['create_file', 'create_topic']);
      assert.deepEqual(entry.read, ['read']);
      assert.equal((await browse(client)).binding_id, client.id);
      job = { connection_id: connection, job_id: randomUUID() };
      const submitted = await jobs(client, { action: 'submit', ...job,
        mutation: { operation: 'create', target_kind: 'file', destination_path: '20_P_产品与体验/note.txt', content: 'account binding' } });
      assert.equal(submitted.status, 'queued', JSON.stringify(submitted));
      assert.equal((await jobs(client, { action: 'inspect', ...job })).status, 'queued');
      const row = (await admin.query('select mutation,authority_snapshot_v2 s from whimwren_private.storage_jobs_v1 where job_id=$1', [job.job_id])).rows[0];
      assert.equal(row.mutation.destination_path, `${root}/20_P_产品与体验/note.txt`, 'a root-relative path resolves');
      assert.equal(row.s.registration_generation, 0);
      assert.equal(row.s.capability_id, null);
      assert.deepEqual(await registrations(), before);
    });

    await t.test('account policy limits still apply', async () => {
      for (const action of ['modify', 'overwrite', 'destructive', 'modify_subtree']) {
        await assert.rejects(evaluate(client, action), /storage_policy_denied/, action);
      }
      await assert.rejects(jobs(client, { action: 'submit', connection_id: connection, job_id: randomUUID(),
        mutation: { operation: 'rename', target_kind: 'file', source_path: '20_P_产品与体验/note.txt',
          source_file_version: '1', destination_path: '20_P_产品与体验/other.txt' } }), /storage_(policy_denied|job_input_invalid)/);
      await assert.rejects(jobs(client, { action: 'submit', connection_id: connection, job_id: randomUUID(),
        mutation: { operation: 'create', target_kind: 'file', destination_path: '/somewhere/else.txt', content: 'x' } }), /storage_/);
    });

    await t.test('an account client is bounded by the scopes the account granted it', async () => {
      const mutation = { operation: 'create', target_kind: 'file', destination_path: '20_P_产品与体验/scope.txt', content: 'x' };
      const readOnly = [
        await bind({ scopes: ['context:read'], actions: ['read'] }),
        // Asked for write, granted read: the grant counts.
        await bind({ scopes: ['context:read', 'context:write'], actions: ['read'] })];
      for (const reader of readOnly) {
        const [entry] = (await list(reader)).connections;
        assert.deepEqual([entry.write_levels, entry.inspect, entry.read], [[], true, ['read']]);
        assert.equal((await browse(reader)).binding_id, reader.id);
        for (const action of ['create_file', 'create_topic']) await assert.rejects(evaluate(reader, action), /storage_policy_denied/);
        const jobId = randomUUID();
        await assert.rejects(jobs(reader, { action: 'submit', connection_id: connection, job_id: jobId, mutation }), /storage_policy_denied/);
        assert.equal((await admin.query('select count(*)::int n from whimwren_private.storage_jobs_v1 where job_id=$1', [jobId])).rows[0].n, 0);
      }
      await refused(await bind({ scopes: ['audit:read'], actions: ['audit'] }), 'audit only');
      // A scope withdrawn after submit stops the queued job when it is run.
      const writer = await bind(), jobId = randomUUID();
      assert.equal((await jobs(writer, { action: 'submit', connection_id: connection, job_id: jobId, mutation })).status, 'queued');
      const run = () => admin.query('select whimwren_private.storage_cloud_job_current_v2($1,$2) value', [owner.user, jobId]);
      assert.equal((await run()).rows[0].value.registration_generation, 0);
      await admin.query("update public.whimwren_agent_bindings set scopes=array['context:read'] where id=$1", [writer.id]);
      await assert.rejects(run(), /storage_policy_denied/);
    });

    await t.test('another account is refused', async () => {
      await refused(await bind({ who: stranger }), 'another account');
    });

    await t.test('a revoked Binding or authorization is refused at once', async () => {
      const revoked = await bind();
      assert.deepEqual(await ids(revoked), [connection]);
      await admin.query('update public.whimwren_agent_bindings set revoked_at=clock_timestamp() where id=$1', [revoked.id]);
      await assert.rejects(list(revoked), /storage_connections_denied/);
      await assert.rejects(browse(revoked), /storage_read_denied/);
      await assert.rejects(jobs(revoked, { action: 'inspect', ...job }), /storage_|authorization/);
      const withdrawn = await bind();
      await admin.query('update whimwren_private.authorizations_v12 set revoked_at=clock_timestamp() where binding_id=$1', [withdrawn.id]);
      await assert.rejects(browse(withdrawn), /storage_read_denied/);
    });

    await t.test('an explicit deny stops the client, its job history and its reconnect', async () => {
      await revokeClient(client);
      await refused(client, 'denied client');
      await assert.rejects(jobs(client, { action: 'inspect', ...job }), /storage_policy_denied/);
      await refused(await bind({ clientId: client.clientId }), 'same client ID again');
      assert.deepEqual(await ids(await bind()), [connection], 'another loopback client is unaffected');

      const hosted = await bind({ redirect: 'https://hosted.example.com/cb' });
      assert.deepEqual(await ids(hosted), [connection]);
      await revokeClient(hosted);
      await refused(await bind({ redirect: 'https://hosted.example.com/cb' }), 'hosted reconnect with a fresh client ID');
    });

    await t.test('a revoked qualification stays a refusal for that client', async () => {
      const first = await bind({ redirect: 'https://qualified.example.com/cb' });
      const lineage = randomUUID(), digest = (await admin.query('select whimwren_private.storage_client_request_digest_v2($1) value', [first.request])).rows[0].value;
      await admin.query(`insert into whimwren_private.storage_client_registrations_v2(lineage_id,generation,issuer_hash,resource,client_id,metadata_digest,
        review_receipt_id,source_request_id) values($1,1,$2,$3,$4,$5,$6,$7)`, [lineage, clientIssuer, resource, first.clientId, digest, receipt, first.request]);
      await admin.query('insert into whimwren_private.storage_client_request_links_v2(request_id,lineage_id,registration_generation,metadata_digest,review_receipt_id) values($1,$2,1,$3,$4)',
        [first.request, lineage, digest, receipt]);
      const capability = (await admin.query('insert into whimwren_private.storage_client_capabilities_v2(lineage_id,registration_generation,receipt_id) values($1,1,$2) returning id', [lineage, receipt])).rows[0].id;
      assert.deepEqual(await ids(first), [connection]);
      const other = (await admin.query("select id from public.whimwren_audit_receipts where status='committed' and id<>$1 limit 1", [receipt])).rows[0].id;
      await admin.query("update whimwren_private.storage_client_capabilities_v2 set state='revoked',revoked_at=clock_timestamp(),version=version+1,receipt_id=$2 where id=$1", [capability, other]);
      await refused(first, 'reviewed request');
      await refused(await bind({ redirect: 'https://qualified.example.com/cb' }), 'reconnect');
    });

    // A reviewed and qualified lineage anchored at this request, as the offline operator leaves it.
    const qualify = async anchor => {
      const lineage = randomUUID(), digest = (await admin.query('select whimwren_private.storage_client_request_digest_v2($1) value', [anchor.request])).rows[0].value;
      await admin.query(`insert into whimwren_private.storage_client_registrations_v2(lineage_id,generation,issuer_hash,resource,client_id,metadata_digest,
        review_receipt_id,source_request_id) values($1,1,$2,$3,$4,$5,$6,$7)`, [lineage, clientIssuer, resource, anchor.clientId, digest, receipt, anchor.request]);
      await admin.query('insert into whimwren_private.storage_client_request_links_v2(request_id,lineage_id,registration_generation,metadata_digest,review_receipt_id) values($1,$2,1,$3,$4)',
        [anchor.request, lineage, digest, receipt]);
      await admin.query('insert into whimwren_private.storage_client_capabilities_v2(lineage_id,registration_generation,receipt_id) values($1,1,$2)', [lineage, receipt]);
      return lineage;
    };
    const both = ['context:read', 'context:write'];
    const lineageOf = async binding => (await admin.query('select lineage_id from whimwren_private.storage_client_request_link_v3($1)', [binding.request])).rows[0].lineage_id;

    await t.test('a deny on the account lineage also stops the inherited lineage', async () => {
      const redirect = 'https://inherit-a.example.com/cb';
      const anchor = await bind({ redirect });
      const lineage = await qualify(anchor);
      const inherited = await bind({ redirect });
      assert.equal(await lineageOf(inherited), lineage);
      const other = await bind({ redirect, scopes: both });
      assert.notEqual(await lineageOf(other), lineage);
      await revokeClient(other);
      for (const client of [other, inherited, anchor, await bind({ redirect }), await bind({ redirect, scopes: both })]) {
        await refused(client, 'denied through a related lineage');
      }
    });

    await t.test('a deny on a lineage another account reviewed holds after reconnecting with other scopes', async () => {
      const redirect = 'https://inherit-b.example.com/cb';
      const lineage = await qualify(await bind({ who: stranger, redirect }));
      const inherited = await bind({ redirect });
      assert.equal(await lineageOf(inherited), lineage);
      assert.deepEqual(await ids(inherited), [connection]);
      await revokeClient(inherited);
      await refused(await bind({ redirect, scopes: both }), 'other scopes');
      await refused(await bind({ redirect }), 'same scopes');
    });

    await t.test('every deny on every related lineage applies', async () => {
      const redirect = 'https://inherit-c.example.com/cb';
      const lineage = await qualify(await bind({ redirect }));
      const account = await bind({ redirect, scopes: both });
      const denial = await call(owner.native, 'public.whimwren_storage_read_access_v1',
        { action: 'deny_class', binding_id: account.id, class: 'read', denied: true, base_generation: 0, idempotency_key: randomUUID() });
      assert.equal(denial.status, 'committed', JSON.stringify(denial));
      const writer = await bind({ redirect });
      await assert.rejects(browse(writer), /storage_read_denied/);
      assert.equal((await evaluate(writer, 'create_file')).binding_id, writer.id);
      await admin.query(`insert into whimwren_private.storage_root_denies_v2(owner_id,provider,provider_subject,root_folder_id,lineage_id,receipt_id)
        select owner_id,provider,provider_subject,root_folder_id,$2,$3 from whimwren_private.storage_account_policies_v2 where id=$1`,
        [policy, lineage, receipt]);
      for (const client of [writer, account, await bind({ redirect }), await bind({ redirect, scopes: both })]) {
        await refused(client, 'both denies');
      }
    });

    await t.test('the default https port written out is the same redirect URI', async () => {
      for (const [denied, again] of [['https://port-a.example.com:443/cb', 'https://port-a.example.com/cb'],
        ['https://port-b.example.com/cb', 'https://port-b.example.com:443/cb']]) {
        const first = await bind({ redirect: denied });
        assert.equal(await lineageOf(first), await lineageOf(await bind({ redirect: again })));
        await revokeClient(first);
        await refused(await bind({ redirect: again }), again);
      }
    });

    await t.test('revoking a client linked to a sibling deny also denies its own redirect URI', async () => {
      const localhost = 'http://localhost:7777/cb';
      const denyRead = async (binding, denied, generation) => {
        const result = await call(owner.native, 'public.whimwren_storage_read_access_v1',
          { action: 'deny_class', binding_id: binding.id, class: 'read', denied, base_generation: generation, idempotency_key: randomUUID() });
        assert.equal(result.status, 'committed', JSON.stringify(result));
      };
      for (const how of ['revoke_client', 'deny_class']) {
        const redirect = `https://multi-${how.replace('_', '-')}.example.com/cb`, clientId = `client-${randomUUID()}`;
        const local = await bind({ clientId, redirect: localhost }), https = await bind({ clientId, redirect });
        await denyRead(local, true, 0);
        assert.equal(await lineageOf(https), await lineageOf(local), 'linked to the sibling that has a deny');
        if (how === 'revoke_client') {
          const input = { action: 'revoke_client', binding_id: https.id, base_generation: 0, idempotency_key: randomUUID() };
          const first = await call(owner.native, 'public.whimwren_storage_owner_manage_v2', input);
          assert.equal(first.status, 'committed', JSON.stringify(first));
          assert.deepEqual(await call(owner.native, 'public.whimwren_storage_owner_manage_v2', input), first, 'replay');
          await refused(await bind({ redirect }), 'revoked redirect URI, fresh client ID');
        } else {
          // The sibling's class deny already covers this client; denying it here records it on its own redirect URI.
          await denyRead(https, true, 1);
          await assert.rejects(browse(await bind({ redirect })), /storage_read_denied/, how);
          await denyRead(https, false, 1);
        }
        // The account owner can still lift the original class deny.
        await denyRead(local, false, 1);
        if (how === 'revoke_client') {
          // The revoked client ID stays refused on its other redirect URI too.
          await refused(local, 'same client ID');
        } else {
          assert.equal((await browse(local)).binding_id, local.id);
          assert.equal((await browse(https)).binding_id, https.id);
        }
      }
    });

    await t.test('disconnecting the storage refuses every client', async () => {
      const last = await bind();
      const version = (await admin.query('select version from whimwren_private.storage_connections_v1 where id=$1', [connection])).rows[0].version;
      const result = await call(owner.native, 'public.whimwren_storage_owner_manage_v2',
        { action: 'disconnect', connection_id: connection, base_version: Number(version), idempotency_key: randomUUID() });
      assert.equal(result.status, 'committed', JSON.stringify(result));
      await refused(last, 'disconnected');
    });
  } finally {
    for (const database of clients.reverse()) await database.end().catch(() => {});
    await stopCluster(server, { directory, removeDirectory: true });
  }
});
