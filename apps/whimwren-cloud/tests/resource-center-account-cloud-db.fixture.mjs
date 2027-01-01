import { internalStringBrand } from './legacy-name-fixture.mjs';
import { allowTestIssuerCredentials } from './issuer-credentials-fixture.mjs';
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createResourceCenterCloudExecutor } from "../../../kernel/host/resource-center-cloud-executor.mjs";
import { createGoogleDriveMetadataApi } from "../../../kernel/host/resource-center-google-drive-metadata.mjs";
import { createGoogleDriveCreatePostconditionVerifier } from "../../../kernel/host/resource-center-google-drive-postcondition.mjs";
import {setWorkerGatewayCaller} from './worker-gateway-caller-fixture.mjs';

const sha = value => createHash("sha256").update(value).digest("hex");
const ACTIONS = ["inspect", "create_file", "create_topic"];
const CLOUD = "public.whimwren_storage_cloud_worker_router_v2";
const JOBS = "public.whimwren_storage_jobs_router_v2";
const SCOPES = "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.metadata.readonly";

// Synthetic, disposable PostgreSQL only. These trusted setup facts model the
// already-tested registration/transition contracts, not a production backfill.
// All provider operations below use an in-memory fake, never Google or a disk.
// Whimwren rename B8 cloud step 2: the writers emit whimwren.* ids once 20261224210000 is in the chain. Suites
// that build only an older chain (for example issuer-credentials) still see clued.* ids.
async function writerIdPrefix(admin) {
  return (await admin.query(`select exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'whimwren_private' and p.proname = 'storage_policy_scope_digest_v3'
      and p.prosrc like '%whimwren.storage-account-scope/3%') v`)).rows[0].v ? "whimwren" : "clued";
}
// The kernel writes whimwren.* ids. A suite that builds only a pre-rename chain models history, when the writers sent
// clued.*: such a chain cannot read the new spelling, so every request goes to it in the old spelling, and the replies the kernel reads come back in the new one.
const WRITER_ID = /^whimwren\.((?:storage|resource-center)-[a-z0-9-]+\/[0-9]+)$/;
function legacyWriterIds(value) {
  if (typeof value === "string") return value.replace(WRITER_ID, "clued.$1");
  if (Array.isArray(value)) return value.map(legacyWriterIds);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, legacyWriterIds(v)]));
  return value;
}
const LEGACY_WRITER_ID = /^clued\.((?:storage|resource-center)-[a-z0-9-]+\/[0-9]+)$/;
function currentWriterIds(value) {
  if (typeof value === "string") return value.replace(LEGACY_WRITER_ID, "whimwren.$1");
  if (Array.isArray(value)) return value.map(currentWriterIds);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, currentWriterIds(v)]));
  return value;
}
export async function testAccountCloud(t, admin, server, user, decision, {handoverOnly=false,demandRenewal=false}={}) {
  const WRITER_IDS = await writerIdPrefix(admin);
  await allowTestIssuerCredentials(admin);
  const issuerSecret = randomUUID() + randomUUID();
  const clients = [], session = randomUUID(), issuer = sha(issuerSecret), clientIssuer = sha(randomUUID());
  const oauthClient = `account-cloud-${randomUUID()}`, resource = "https://account-cloud.invalid/mcp";
  const project = (await admin.query("select project_id from public.whimwren_memories where id=$1", [decision])).rows[0].project_id;
  const connect = async role => {
    const database = server.getPgClient(); clients.push(database); await database.connect();
    await database.query("set statement_timeout='10s'");
    if (role) await database.query(`set role ${role}`);
    database.fixturePid = (await database.query("select pg_backend_pid() pid")).rows[0].pid;
    return database;
  };
  const native = await connect("authenticated"), caller = await connect(handoverOnly?"whimwren_worker_gateway":"anon"), competing = await connect("anon"), operator = await connect();
  if(handoverOnly)await setWorkerGatewayCaller(caller);
  await admin.query("insert into auth.sessions(id,user_id) values($1,$2)", [session, user]);
  await native.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",
    [user, JSON.stringify({ sub: user, session_id: session })]);
  await admin.query("insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name) values($1,$2,'account-cloud-fixture')", [clientIssuer, resource]);
  await admin.query("insert into whimwren_private.storage_oauth_apps_v1(issuer_hash,oauth_client_id,redirect_uri,execution_enabled) values($1,$2,'https://account-cloud.invalid/storage/google/callback',true)", [issuer, oauthClient]);
  const account = async input => (await native.query("select public.whimwren_storage_account_v1($1::jsonb) value", [JSON.stringify(input)])).rows[0].value;
  const register = async input => {
    const result = (await admin.query("select public.whimwren_resource_center_admin_v1($1,$2::jsonb) value", [user,
      JSON.stringify({ source_decision_id: decision, idempotency_key: randomUUID(), ...input })])).rows[0].value;
    assert.equal(result.status, "committed", JSON.stringify(result)); return result;
  };
  const createRoot = async () => {
    const suffix = randomUUID(), root = `/account-cloud-${suffix}/Whimwren_资料中心`, rootId = `cloud-root-${suffix}`;
    const registered = await register({ action: "profile_register", project_id: project, profile_version: `account-cloud/${suffix}`,
      managed_root: root, root_folder_id: rootId, root_parent_id: `cloud-parent-${suffix}`, root_folder_version: "1" });
    const profile = registered.target_refs.find(ref => ref.role === "primary").id;
    await register({ action: "artifact_register", profile_id: profile, path: root + "/20_P_产品与体验", provider_file_id: `cloud-track-${suffix}`,
      provider_file_version: "1", target_kind: "directory", governance_class: "ordinary", delete_authority: false });
    const qualified = (await admin.query("select public.whimwren_storage_cloud_qualify_v1($1,$2::jsonb) value", [user, JSON.stringify({
      profile_id: profile, base_version: 1, allowed_root_children: ["20_P_产品与体验"], source_decision_id: decision, idempotency_key: randomUUID() })])).rows[0].value;
    assert.equal(qualified.status, "committed");
    const connected = await account({ action: "register", profile_id: profile, source_decision_id: decision, idempotency_key: randomUUID() });
    assert.equal(connected.status, "committed");
    const connection = connected.target_refs.find(ref => ref.role === "primary").id;
    await admin.query("update whimwren_private.storage_connections_v1 set state='active',provider_subject='account-cloud-subject',oauth_client_id=$2,credential_version=1,credential_envelope='{}' where id=$1", [connection, oauthClient]);
    return { root, rootId, parentId: `cloud-parent-${suffix}`, trackId: `cloud-track-${suffix}`, profile, connection, receipt: connected.receipt_id };
  };
  const bind = async target => {
    const token = sha(randomUUID()), clientId = `cloud-client-${randomUUID()}`;
    const prepared = (await native.query("select public.whimwren_authorization_prepare_v12($1,$2::jsonb) value", [clientIssuer, JSON.stringify({
      request_digest: sha(randomUUID()), client_id: clientId, client_name: "Account cloud fixture", redirect_uri: "https://account-cloud.invalid/client-callback",
      resource, requested_scopes: ["context:write"] })])).rows[0].value;
    const approved = (await native.query("select public.whimwren_authorization_approve_v12($1,$2,$3,$4::jsonb,$5,$6) value", [clientIssuer,
      prepared.request_id, prepared.version, JSON.stringify([{ resource_kind: "scope", resource_id: "project:" + project, environment: "canonical", actions: ["write", "close"] }]),
      token, new Date(Date.now() + 3 * 3600000).toISOString()])).rows[0].value;
    const lineage = randomUUID(), digest = (await admin.query("select whimwren_private.storage_client_request_digest_v2($1) value", [prepared.request_id])).rows[0].value;
    await admin.query("insert into whimwren_private.storage_client_registrations_v2(lineage_id,generation,issuer_hash,resource,client_id,metadata_digest,review_receipt_id) values($1,1,$2,$3,$4,$5,$6)",
      [lineage, clientIssuer, resource, clientId, digest, target.receipt]);
    await admin.query("insert into whimwren_private.storage_client_request_links_v2(request_id,lineage_id,registration_generation,metadata_digest,review_receipt_id) values($1,$2,1,$3,$4)",
      [prepared.request_id, lineage, digest, target.receipt]);
    const capability = (await admin.query("insert into whimwren_private.storage_client_capabilities_v2(lineage_id,registration_generation,receipt_id) values($1,1,$2) returning id", [lineage, target.receipt])).rows[0].id;
    return { token, id: approved.binding_id, lineage, capability };
  };
  const activate = async target => {
    const policy = randomUUID(); await admin.query("begin");
    try {
      await admin.query(`insert into whimwren_private.storage_account_policies_v2(id,owner_id,connection_id,provider,provider_subject,root_folder_id,profile_id,
        scope_digest,policy_generation,source_decision_id,decision_version,consent_source,disclosure_version,consent_receipt_id)
        select $1,c.owner_id,c.id,c.provider,c.provider_subject,p.root_folder_id,p.id,whimwren_private.storage_policy_scope_digest_v2(c.id),1,
          c.source_decision_id,c.decision_version,'reviewed_transition','account-cloud-fixture/2',c.receipt_id
        from whimwren_private.storage_connections_v1 c join whimwren_private.resource_center_profiles_v1 p on p.id=c.profile_id where c.id=$2`, [policy, target.connection]);
      await admin.query("update whimwren_private.storage_account_policies_v2 set state='active',activation_receipt_id=$2 where id=$1", [policy, target.receipt]);
      await admin.query("update whimwren_private.storage_connections_v1 set auth_mode='account_policy',account_policy_id=$2,auth_generation=auth_generation+1 where id=$1", [target.connection, policy]);
      await admin.query("commit");
    } catch (error) { await admin.query("rollback"); throw error; }
    return { ...target, policy };
  };
  const cloud = async (input, database = caller) => (await database.query(`select ${CLOUD}($1,$2::jsonb) value`, [issuer, JSON.stringify(WRITER_IDS === "clued" ? legacyWriterIds(input) : input)])).rows[0].value;
  const submit = async (target, client, suffix = randomUUID(), extra={}) => {
    const reference = { connection_id: target.connection, job_id: randomUUID() };
    const mutation = { operation: "create", target_kind: "file", destination_path: target.root + `/20_P_产品与体验/${suffix}.txt`, content: "isolated account cloud UTF-8 fixture" };
    const result = (await caller.query(`select ${JOBS}($1,$2::jsonb) value`, [client.token, JSON.stringify({ action: "submit", ...reference, mutation, ...extra })])).rows[0].value;
    assert.equal(result.status, "queued", JSON.stringify(result)); return { reference, mutation, result };
  };
  const legacyGrant = async (target, client) => {
    const result = await account({ action: "grant_client", connection_id: target.connection, binding_id: client.id,
      base_version: 1, authorization_version: 1, actions: ACTIONS, expires_at: new Date(Date.now() + 3600000).toISOString(), idempotency_key: randomUUID() });
    assert.equal(result.status, "committed", JSON.stringify(result)); return result;
  };
  const revoke = async (target, database = operator) => {
    await database.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [`${user}:${target.rootId}`]);
    await database.query("update whimwren_private.storage_connections_v1 set state='revoked',revoked_at=clock_timestamp(),auth_mode='revoked',auth_generation=auth_generation+1,version=version+1 where id=$1", [target.connection]);
    await database.query("update whimwren_private.storage_account_policies_v2 set state='revoked',revoked_at=clock_timestamp(),revocation_receipt_id=$2 where id=$1", [target.policy, target.receipt]);
    await database.query("insert into whimwren_private.storage_root_denies_v2(owner_id,provider,provider_subject,root_folder_id,receipt_id) values($1,'google-drive','account-cloud-subject',$2,$3)", [user, target.rootId, target.receipt]);
  };
  const waitForLock = async database => {
    for (let i = 0; i < 200; i++) {
      if ((await admin.query("select exists(select 1 from pg_locks where pid=$1 and not granted) waiting", [database.fixturePid])).rows[0].waiting) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("account cloud request did not reach its intended lock wait");
  };
  const counters = async () => (await admin.query(`select
    (select count(*)::int from whimwren_private.storage_jobs_v1) jobs,
    (select count(*)::int from whimwren_private.resource_center_mutations_v1) intents,
    (select count(*)::int from whimwren_private.resource_center_writer_bindings_v1) writers,
    (select count(*)::int from public.whimwren_audit_receipts) receipts,
    (select count(*)::int from public.whimwren_context_events) events`)).rows[0];
  const jobRow = async job => (await admin.query("select * from whimwren_private.storage_jobs_v1 where owner_id=$1 and job_id=$2", [user, job.reference.job_id])).rows[0];
  const journal = async job => (await admin.query("select m.* from whimwren_private.storage_jobs_v1 j join whimwren_private.resource_center_mutations_v1 m on m.id=j.intent_id where j.owner_id=$1 and j.job_id=$2", [user, job.reference.job_id])).rows[0];
  const provider = target => {
    const directory = (id, name, parent) => ({ id, name, parents: parent ? [parent] : [], version: "1", trashed: false, mimeType: "application/vnd.google-apps.folder" });
    const files = new Map([[target.parentId, directory(target.parentId, target.root.split("/").at(-2))],
      [target.rootId, directory(target.rootId, "Whimwren_资料中心", target.parentId)], [target.trackId, directory(target.trackId, "20_P_产品与体验", target.rootId)]]);
    const state = { posts: 0, losePost: false, files };
    state.fetch = async (url, init = {}) => {
      const u = new URL(url); assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-account-cloud-access");
      assert.equal(u.hostname, "www.googleapis.com");
      if (init.method === "POST") {
        state.posts++;
        const raw = init.body, match = /\{[^\r\n]+"appProperties":\{[^\r\n]+\}\}/.exec(raw), metadata = JSON.parse(match?.[0] ?? raw);
        const attempt = (await admin.query("select provider_attempt from whimwren_private.resource_center_mutations_v1 where id=$1", [metadata.appProperties.whimwren_intent_id])).rows[0].provider_attempt;
        assert.equal(attempt.provider_file_id, metadata.id);
        const created = { ...metadata, version: "1", trashed: false, size: attempt.size, sha256Checksum: attempt.sha256 };
        files.set(metadata.id, created);
        if (state.losePost) throw new Error("synthetic lost provider response");
        return Response.json(created);
      }
      assert.equal(init.method ?? "GET", "GET");
      if (u.pathname.endsWith("/generateIds")) return Response.json({ ids: ["cloud-object-" + randomUUID()] });
      const query = u.searchParams.get("q");
      if (query) {
        const parent = /'([^']+)' in parents/.exec(query)?.[1], name = /name = '([^']+)'/.exec(query)?.[1];
        return Response.json({ files: [...files.values()].filter(file => file.parents.includes(parent) && (!name || name === file.name)), incompleteSearch: false });
      }
      const found = files.get(u.pathname.split("/").at(-1));
      return found ? Response.json(found) : new Response("", { status: 404 });
    };
    return state;
  };
  const executor = (target, storage, database = caller, observe = async () => {}) => {
    let loaded;
    return createResourceCenterCloudExecutor({
      load_job: async ref => {
        loaded = await cloud({ action: "load", ...ref }, database);
        const descriptor = { ...loaded }; delete descriptor.credential_envelope; delete descriptor.oauth_client_id;
        return descriptor;
      },
      get_credential: async expected => ({ ...expected, access_token: "fixture-account-cloud-access", scope: SCOPES, expires_at_ms: Date.now() + 3600000 }),
      drive_fetch: storage.fetch,
      rpc: async input => {
        const { connection_id, job_id, action, ...body } = input;
        const request = { connection_id, job_id, action, credential_version: loaded.credential_version,
          ...(action === "finalize" ? { finish: { action, ...body } } : body) };
        await observe(request);
        return WRITER_IDS === "clued" ? currentWriterIds(await cloud(request, database)) : cloud(request, database);
      },
    });
  };
  const captureBegin = async (target, job, storage) => {
    let request;
    await executor(target, storage, caller, async input => {
      if (input.action === "begin") { request = structuredClone(input); throw new Error("fixture stops before start"); }
    }).run(job.reference);
    assert.ok(request?.prepare, "real Host must derive the exact prepare before race setup");
    assert.equal(storage.posts, 0); assert.equal((await jobRow(job)).intent_id, null);
    return request;
  };
  const captureVerified = async workClaimSetup => {
    const initial = await createRoot(), client = await bind(initial), target = await activate(initial);
    const extra=workClaimSetup?await workClaimSetup(target,client):{};
    const job = await submit(target, client, randomUUID(), extra), storage = provider(target);
    const fetch = storage.fetch; storage.io = 0;
    storage.fetch = async (...args) => { storage.io++; return fetch(...args); };
    let captured;
    await executor(target, storage, caller, async request => {
      if (["finalize", "verified_record"].includes(request.action)) { captured = structuredClone(request); throw new Error("fixture stops before verified-result storage"); }
    }).run(job.reference);
    assert.ok(captured?.finish?.postcondition, "real executor must finish provider verification first");
    assert.equal(storage.posts, 1);
    const original = await journal(job); assert.equal(original.state, "started"); assert.ok(original.provider_attempt);
    const metadata = createGoogleDriveMetadataApi({ get_credential: async () => ({ access_token: "fixture-account-cloud-access", scope: SCOPES }), fetch: storage.fetch });
    const verify = createGoogleDriveCreatePostconditionVerifier({ managed_root: target.root, root_folder_id: target.rootId, root_parent_id: target.parentId,
      get_file: metadata.getFile, list_children: metadata.listChildren, require_effect_provider_id: true, include_verified_proof: true });
    const verification = await verify({ profile: { managed_root: target.root }, mutation: job.mutation,
      provider_before: original.authority_request.provider_identity,
      effect_result: { operation: "create", destination_path: job.mutation.destination_path, provider_file_id: original.provider_attempt.provider_file_id } });
    const { verified_proof: proof, ...postcondition } = verification;
    assert.equal(proof?.contract, "whimwren.storage-create-verified/2", "complete proof must come from the real verifier, never fixture-created flags");
    const record = { action: "verified_record", ...job.reference, credential_version: 1,
      finish: { ...captured.finish, postcondition }, proof };
    return { target, client, job, storage, original, record };
  };
  const settleInput = (sample, recorded) => ({ action: "settle_verified", ...sample.job.reference,
    intent_id: sample.original.id, base_version: Number(sample.original.version), request_sha256: sample.original.request_sha256,
    verified_receipt_id: recorded.verified_receipt_id, verified_digest: recorded.verified_digest });
  try {
    if(handoverOnly){
      await admin.query("update whimwren_private.work_claim_execution_policy_v1 set activated_at=clock_timestamp(),qualification_commit=$1",['f'.repeat(40)]);
      await t.test('activation refuses an unmapped old job; an unclaimed new job keeps its original collision proof',async()=>{
        const initial=await createRoot(),client=await bind(initial),target=await activate(initial);
        const job=await submit(target,client);
        const proof=(await admin.query('select * from whimwren_private.work_claim_storage_authorizations_v1 where owner_id=$1 and job_id=$2',
          [user,job.reference.job_id])).rows[0];
        assert.ok(proof);assert.equal(proof.claim_id,null);assert.equal(proof.execution_epoch,null);
        assert.ok(proof.resources.length>0);await cloud({action:'load',...job.reference});
        // Removing the synthetic capture models a job that predates the
        // staging migration. No backfill manufactures execution authority.
        await admin.query('delete from whimwren_private.work_claim_storage_authorizations_v1 where owner_id=$1 and job_id=$2',
          [user,job.reference.job_id]);
        const before=await counters();
        await assert.rejects(cloud({action:'load',...job.reference}),/work_claim_job_authorization_missing/);
        await assert.rejects(admin.query('select whimwren_private.storage_job_begin_v2($1,$2,$3,$4::jsonb)',
          [user,job.reference.job_id,sha(randomUUID()),{}]),/work_claim_job_authorization_missing/);
        await assert.rejects(admin.query('select whimwren_private.storage_job_provider_attempt_v2($1,$2,$3,$4::jsonb)',
          [user,job.reference.job_id,sha(randomUUID()),{}]),/work_claim_job_authorization_missing/);
        assert.equal((await jobRow(job)).intent_id,null);assert.deepEqual(await counters(),before);
      });
      const claimFor=async(target,client)=>{
        const task=randomUUID();
        await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,scope,project_id,record_type,status,
          record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason)
          values($1,$2,'cloud handover','fixture','project',$3,'task','active',1,'active',$4,
          '{"execution_bucket":"next"}','{}','{}','observed','isolated fixture')`,[task,user,project,'project:'+project]);
        const claim=(await admin.query(`insert into whimwren_private.work_claims_v1
          (user_id,task_id,context_key,holder_binding_id,holder_session_ref,holder_label,write_set,fence,
          issued_at,expires_at,hard_deadline_at,status,idempotency_key)
          values($1,$2,$3,$4,'original-cloud-agent','cloud handover fixture',$5,1,clock_timestamp(),
            clock_timestamp()+interval '2 hours',clock_timestamp()+interval '1 day','ACTIVE',$6) returning *`,
          [user,task,'project:'+project,client.id,[`storage:${target.connection}/20_P_产品与体验/**`],randomUUID()])).rows[0];
        const key=(await admin.query('select whimwren_private.work_claim_lease_key_issue_v1($1) v',[claim.claim_id])).rows[0].v;
        return {claim,key,ref:{claim_id:claim.claim_id,fence:Number(claim.fence),lease_key:key}};
      };
      const handover=async claim=>{
        const preview=(await native.query('select public.whimwren_work_claim_handover_confirmation_issue_v1($1::jsonb) v',
          [{claim_id:claim.claim_id}])).rows[0].v;
        assert.equal(preview.status,'issued');
        const result=(await native.query('select public.whimwren_work_claim_handover_v1($1::jsonb) v',
          [{confirmation_token:preview.confirmation_token,view_digest:preview.view_digest}])).rows[0].v;
        assert.equal(result.status,'committed');return result;
      };
      await t.test('a later claim colliding with an unclaimed job prevents new execution under its frozen resources',async()=>{
        const initial=await createRoot(),client=await bind(initial),target=await activate(initial);
        const job=await submit(target,client);await cloud({action:'load',...job.reference});
        await claimFor(target,client);
        const before=await counters();
        await assert.rejects(cloud({action:'load',...job.reference}),/work_claim_job_resources_changed/);
        assert.equal((await jobRow(job)).intent_id,null);assert.deepEqual(await counters(),before);
      });
      await t.test('closing the declared Task refuses its queued job before a new journal or provider attempt',async()=>{
        const initial=await createRoot(),client=await bind(initial),target=await activate(initial);
        const original=await claimFor(target,client),job=await submit(target,client,randomUUID(),{work_claim:original.ref});
        await cloud({action:'load',...job.reference});
        await admin.query("update public.whimwren_memories set lifecycle_status='completed' where id=$1",[original.claim.task_id]);
        const before=await counters();
        await assert.rejects(cloud({action:'load',...job.reference}),/work_claim_task_unavailable/);
        await assert.rejects(admin.query('select whimwren_private.storage_job_provider_attempt_v2($1,$2,$3,$4::jsonb)',
          [user,job.reference.job_id,sha(randomUUID()),{}]),/work_claim_task_unavailable/);
        assert.equal((await jobRow(job)).intent_id,null);assert.deepEqual(await counters(),before);
      });
      await t.test('handover invalidates queued job load, begin and provider_attempt before any new journal or provider effect',async()=>{
        const initial=await createRoot(),client=await bind(initial),target=await activate(initial);
        const original=await claimFor(target,client),job=await submit(target,client,randomUUID(),{work_claim:original.ref});
        const proof=(await admin.query('select * from whimwren_private.work_claim_storage_authorizations_v1 where owner_id=$1 and job_id=$2',
          [user,job.reference.job_id])).rows[0];
        assert.equal(proof.claim_id,original.claim.claim_id);assert.equal(proof.execution_epoch,'1');
        assert.equal(proof.request_digest,(await jobRow(job)).request_digest);assert.ok(proof.resources.length>0);
        await cloud({action:'load',...job.reference});
        await handover(original.claim);
        const before=await counters();
        await assert.rejects(cloud({action:'load',...job.reference}),/work_claim_job_epoch_stale/);
        await assert.rejects(admin.query('select whimwren_private.storage_job_begin_v2($1,$2,$3,$4::jsonb)',
          [user,job.reference.job_id,sha(randomUUID()),{}]),/work_claim_job_epoch_stale/);
        await assert.rejects(admin.query('select whimwren_private.storage_job_provider_attempt_v2($1,$2,$3,$4::jsonb)',
          [user,job.reference.job_id,sha(randomUUID()),{}]),/work_claim_job_epoch_stale/);
        assert.equal((await jobRow(job)).intent_id,null);assert.deepEqual(await counters(),before);
        const persisted=JSON.stringify([await jobRow(job),proof]);
        assert.equal(persisted.includes(original.key),false);
        assert.equal(persisted.includes(sha(original.key)),false);
      });
      await t.test('an attempted old job is recovery-only after handover and never POSTs again',async()=>{
        let original;
        const captured=await captureVerified(async(target,client)=>{
          original=await claimFor(target,client);return {work_claim:original.ref};
        });
        assert.equal(captured.storage.posts,1);assert.ok(captured.original.provider_attempt);
        await handover(original.claim);
        await assert.rejects(cloud({action:'load',...captured.job.reference}),/work_claim_job_epoch_stale/);
        await executor(captured.target,captured.storage).run(captured.job.reference);
        assert.equal(captured.storage.posts,1,'restarting an old executor cannot repeat provider POST');
        await admin.query("update public.whimwren_audit_receipts set created_at=clock_timestamp()-interval '20 minutes' where id=$1",
          [captured.original.provider_attempt_receipt_id]);
        // Recovery is the existing Native Owner path, never a client command.
        await admin.query('begin');
        let recovered;
        try{
          await admin.query('update whimwren_private.storage_connections_v1 set credential_envelope=$2::jsonb where id=$1',
            [captured.target.connection,{contract:'clued.storage-credential/1',key_id:'fixture',nonce:'A'.repeat(16),ciphertext:'B'.repeat(24)}]);
          await admin.query('set local role authenticated');
          await admin.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",
            [user,JSON.stringify({sub:user,session_id:session})]);
          recovered=(await admin.query('select public.whimwren_storage_native_recovery_load_v2($1,$2::jsonb) v',
            [issuerSecret,{action:'recovery_load',...captured.job.reference}])).rows[0].v;
        }finally{await admin.query('rollback');}
        assert.equal(recovered.status,'recovery_only');assert.notEqual(recovered.execution_permitted,true);
        assert.equal(recovered.intent_id,captured.original.id);
        assert.deepEqual((await journal(captured.job)).provider_attempt,captured.original.provider_attempt);
      });
      await t.test('an original verified result settles after handover without provider I/O or a replacement writer',async()=>{
        let original;
        const sample=await captureVerified(async(target,client)=>{
          original=await claimFor(target,client);return {work_claim:original.ref};
        });
        const recorded=await cloud(sample.record);assert.equal(recorded.status,'verified');
        await handover(original.claim);
        const before=await counters(),beforeIo=sample.storage.io;
        sample.storage.fetch=async()=>{sample.storage.io++;throw new Error('provider I/O forbidden during settlement');};
        const result=await cloud(settleInput(sample,recorded));
        assert.equal(result.status,'committed');assert.equal(result.intent_id,sample.original.id);
        assert.equal((await journal(sample.job)).state,'committed');
        const after=await counters();assert.equal(after.writers,before.writers);assert.equal(after.intents,before.intents);
        assert.equal(sample.storage.io,beforeIo);assert.equal(sample.storage.posts,1);
        assert.deepEqual((await journal(sample.job)).provider_attempt,sample.original.provider_attempt);
      });
      return;
    }
    await t.test("cloud and job routers have exact mode/snapshot quadrants and no API access to private cores", async () => {
      for (const signature of ["storage_cloud_worker_v2(text,jsonb)", "storage_jobs_policy_core_v2(text,jsonb)",
        "storage_cloud_job_current_v2(uuid,uuid)", "storage_job_begin_v2(uuid,uuid,text,jsonb)",
        "storage_verified_result_v2(text,jsonb)", "storage_cloud_execution_router_v2(text,jsonb)"]) {
        const permissions = (await admin.query(`select has_function_privilege('anon',p.oid,'EXECUTE') anon,
          has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,has_function_privilege('service_role',p.oid,'EXECUTE') service,
          exists(select 1 from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where a.grantee=0 and a.privilege_type='EXECUTE') public
          from pg_proc p where p.oid=$1::regprocedure`, ["whimwren_private." + signature])).rows[0];
        assert.deepEqual(permissions, { anon: false, authenticated: false, service: false, public: false }, signature);
      }
      const legacy = await createRoot(), legacyClient = await bind(legacy); await legacyGrant(legacy, legacyClient);
      const legacyJob = await submit(legacy, legacyClient);
      const initialPolicy = await createRoot(), policyClient = await bind(initialPolicy); await legacyGrant(initialPolicy, policyClient);
      const policy = await activate(initialPolicy), policyJob = await submit(policy, policyClient);
      assert.equal((await jobRow(legacyJob)).authority_snapshot_v2, null);
      assert.ok((await jobRow(policyJob)).authority_snapshot_v2);
      for (const job of [legacyJob, policyJob]) {
        const loaded = await cloud({ action: "load", ...job.reference });
        assert.equal(loaded.status, "queued");
        // Both the legacy (v1) and the account-policy (v2) descriptor name sibling roots (Decision b18eff80).
        assert.deepEqual(loaded.registered_sibling_roots, []);
      }
      for (const [target, client, original, snapshot] of [[legacy, legacyClient, legacyJob, {}], [policy, policyClient, policyJob, null]]) {
        const wrong = randomUUID();
        await admin.query(`insert into whimwren_private.storage_jobs_v1(owner_id,job_id,connection_id,binding_id,grant_receipt_id,
          authorization_version,request_digest,mutation,receipt_id,authority_snapshot_v2)
          select owner_id,$3,connection_id,binding_id,grant_receipt_id,authorization_version,request_digest,mutation,receipt_id,$4::jsonb
          from whimwren_private.storage_jobs_v1 where owner_id=$1 and job_id=$2`, [user, original.reference.job_id, wrong, snapshot === null ? null : JSON.stringify(snapshot)]);
        const before = await counters(), request = { connection_id: target.connection, job_id: wrong };
        await assert.rejects(cloud({ action: "load", ...request }), /storage_cloud_mode_denied/);
        await assert.rejects(caller.query(`select ${JOBS}($1,$2::jsonb)`, [client.token, { action: "inspect", ...request }]), /storage_job_mode_denied/);
        assert.deepEqual(await counters(), before);
      }
      for (const action of ["recovery_load", "recovery_finalize"]) {
        const before = await counters();
        await assert.rejects(cloud({ action, ...policyJob.reference }), /storage_cloud_recovery_unavailable/);
        assert.deepEqual(await counters(), before);
      }
      // A trap core proves a V2 rejection is not retried through the legacy
      // implementation, even with a previously valid legacy grant present.
      await admin.query("begin");
      try {
        await admin.query("create or replace function public.whimwren_storage_cloud_worker_v1(p_issuer_hash text,p_input jsonb) returns jsonb language plpgsql security definer set search_path='' as $$ begin raise exception 'fixture_forbidden_legacy_fallback'; end $$");
        await admin.query("create or replace function public.whimwren_storage_jobs_v1(p_token_hash text,p_input jsonb) returns jsonb language plpgsql security definer set search_path='' as $$ begin raise exception 'fixture_forbidden_legacy_fallback'; end $$");
        await admin.query("update whimwren_private.storage_client_capabilities_v2 set state='revoked',revoked_at=clock_timestamp(),version=version+1,receipt_id=$2 where id=$1", [policyClient.capability, legacy.receipt]);
        const before = await counters();
        for (const invoke of [() => cloud({ action: "load", ...policyJob.reference }, admin),
          () => admin.query(`select ${JOBS}($1,$2::jsonb)`, [policyClient.token, { action: "submit", connection_id: policy.connection, job_id: randomUUID(), mutation: policyJob.mutation }])]) {
          await admin.query("savepoint no_fallback");
          await assert.rejects(invoke(), /storage_policy_denied/);
          await admin.query("rollback to savepoint no_fallback");
        }
        assert.deepEqual(await counters(), before);
      } finally { await admin.query("rollback"); }
    });
    await t.test("dispatch report stores a strict optional reason in the Owner's job, receipt and event; inspect sees its code only", async () => {
      const initial = await createRoot(), client = await bind(initial), target = await activate(initial);
      const [job, plainJob, codeJob] = [await submit(target, client), await submit(target, client), await submit(target, client)];
      const report = (reference, outcome) => cloud({ action: "report", ...reference, credential_version: 1, outcome });
      const island = { path: target.root.replace(/\/[^/]+$/, "/Clued_岛.md"), reason: "resource_center_parent_or_sibling_island" };
      const finding = (overrides = {}) => ({ ...island, ...overrides });
      const code = "UNAUTHORIZED_WORKSPACE_MUTATION";
      const before = await counters();
      for (const outcome of [
        { status: "denied", extra: true }, { status: "denied", reason: code }, { status: "denied", reason: null },
        { status: "denied", reason: {} }, { status: "denied", reason: { code: "lower_case" } }, { status: "denied", reason: { code: "AB" } },
        { status: "denied", reason: { code: "X".repeat(65) } }, { status: "denied", reason: { code, extra: 1 } },
        { status: "attention_required", reason: { code, findings: [finding()] } },
        { status: "denied", reason: { code, findings: [] } }, { status: "denied", reason: { code, findings: finding() } },
        { status: "denied", reason: { code, findings: Array.from({ length: 11 }, () => finding()) } },
        { status: "denied", reason: { code, findings: [finding({ path: "x".repeat(1001) })] } },
        { status: "denied", reason: { code, findings: [finding({ path: "" })] } },
        { status: "denied", reason: { code, findings: [finding({ managed_root: target.root })] } },
        { status: "denied", reason: { code, findings: [finding({ reason: "Not_A_Label" })] } },
        { status: "denied", reason: { code, findings: [finding({ path: 7 })] } }, { status: "committed", reason: { code } },
      ]) await assert.rejects(report(job.reference, outcome), /storage_cloud_denied/, JSON.stringify(outcome).slice(0, 120));
      assert.deepEqual(await counters(), before); assert.equal((await jobRow(job)).dispatch_outcome, null);
      // The embedded test cluster may use SQL_ASCII, where length() counts bytes; production is UTF8.
      const outcome = { status: "denied", reason: { code, findings: [finding(), finding({ path: "x".repeat(1000) }), finding({ path: "资料/岛.md" })] } };
      const reported = await report(job.reference, outcome);
      assert.equal(reported.status, "denied"); assert.equal(reported.reason_code, code); assert.equal(reported.findings, undefined);
      const row = await jobRow(job); assert.deepEqual(row.dispatch_outcome, outcome); assert.equal(row.intent_id, null);
      const receipt = (await admin.query("select operation,status from public.whimwren_audit_receipts where id=$1", [row.dispatch_outcome_receipt_id])).rows[0];
      assert.deepEqual(receipt, { operation: "storage_dispatch_outcome", status: "committed" });
      const event = (await admin.query("select canonical_event_type,change_summary from public.whimwren_context_events where receipt_id=$1", [row.dispatch_outcome_receipt_id])).rows[0];
      assert.equal(event.canonical_event_type, "extension:storage:dispatch_outcome");
      // The exported event never carries Drive paths: code and finding count only.
      assert.deepEqual(event.change_summary.outcome, { status: "denied", reason: { code, finding_count: 3 } });
      assert.equal(JSON.stringify(event.change_summary).includes("岛"), false); assert.equal(JSON.stringify(event.change_summary).includes("xxxx"), false);
      // The first journal wins; a later report never rewrites the stored reason.
      const again = await report(job.reference, { status: "attention_required" });
      assert.equal(again.status, "denied"); assert.deepEqual((await jobRow(job)).dispatch_outcome, outcome);
      const inspected = (await caller.query(`select ${JOBS}($1,$2::jsonb) value`, [client.token, JSON.stringify({ action: "inspect", ...job.reference })])).rows[0].value;
      assert.equal(inspected.status, "denied"); assert.equal(inspected.reason_code, code);
      assert.equal(JSON.stringify(inspected).includes("Clued_岛"), false);
      // Backward compatible: an outcome without a reason is stored and inspected exactly as before.
      const plain = await report(plainJob.reference, { status: "attention_required" });
      assert.equal(plain.status, "attention_required"); assert.equal("reason_code" in plain, false);
      assert.deepEqual((await jobRow(plainJob)).dispatch_outcome, { status: "attention_required" });
      const codeOnly = await report(codeJob.reference, { status: "attention_required", reason: { code: "DRIVE_BOUNDARY_CHANGED" } });
      assert.equal(codeOnly.status, "attention_required"); assert.equal(codeOnly.reason_code, "DRIVE_BOUNDARY_CHANGED");
      assert.deepEqual((await jobRow(codeJob)).dispatch_outcome, { status: "attention_required", reason: { code: "DRIVE_BOUNDARY_CHANGED" } });
    });
    await t.test("root revoke and cloud load serialize in both winning orders without issuing post-revoke writers", async () => {
      for (const loadWins of [false, true]) {
        const initial = await createRoot(), client = await bind(initial), target = await activate(initial), job = await submit(target, client);
        let pending; await operator.query("begin");
        try {
          if (loadWins) {
            await caller.query("begin");
            assert.equal((await cloud({ action: "load", ...job.reference })).status, "queued");
            pending = revoke(target).then(value => ({ value }), error => ({ error }));
            await waitForLock(operator); await caller.query("commit");
            assert.equal((await pending).error, undefined); await operator.query("commit");
          } else {
            await revoke(target);
            pending = cloud({ action: "load", ...job.reference }).then(value => ({ value }), error => ({ error }));
            await waitForLock(caller); await operator.query("commit");
            assert.match((await pending).error?.message ?? "", /storage_policy_denied|storage_cloud_mode_denied/);
            assert.equal((await jobRow(job)).cloud_writer_binding_id, null);
          }
          const before = await counters();
          await assert.rejects(cloud({ action: "load", ...job.reference }), /storage_cloud_mode_denied/);
          assert.deepEqual(await counters(), before); assert.equal((await jobRow(job)).intent_id, null);
        } finally { await caller.query("rollback"); await operator.query("rollback"); if (pending) await pending; }
      }
    });
    await t.test("exact begin and root revoke serialize in both orders and never grant a second start", async () => {
      for (const startWins of [false, true]) {
        const initial = await createRoot(), client = await bind(initial), target = await activate(initial), job = await submit(target, client), storage = provider(target);
        const request = await captureBegin(target, job, storage); let pending, started;
        await operator.query("begin");
        try {
          if (startWins) {
            await caller.query("begin"); started = await cloud(request);
            assert.equal(started.state, "started"); assert.equal(started.execution_permitted, true);
            pending = revoke(target).then(value => ({ value }), error => ({ error }));
            await waitForLock(operator); await caller.query("commit");
            assert.equal((await pending).error, undefined); await operator.query("commit");
            const row = await journal(job); assert.equal(row.id, started.intent_id); assert.equal(row.state, "started");
          } else {
            await revoke(target);
            pending = cloud(request).then(value => ({ value }), error => ({ error }));
            await waitForLock(caller); await operator.query("commit");
            assert.match((await pending).error?.message ?? "", /storage_policy_denied|storage_cloud_mode_denied/);
            assert.equal((await jobRow(job)).intent_id, null);
          }
          const before = await counters();
          await assert.rejects(cloud(request), /storage_cloud_mode_denied/);
          assert.deepEqual(await counters(), before); assert.equal(storage.posts, 0);
        } finally { await caller.query("rollback"); await operator.query("rollback"); if (pending) await pending; }
      }
    });
    await t.test("two independent V2 executors share one exact start, provider attempt and file effect", async () => {
      const initial = await createRoot(), client = await bind(initial), target = await activate(initial), job = await submit(target, client), storage = provider(target);
      const requests = [];
      const observe = async request => { requests.push(structuredClone(request)); };
      const results = await Promise.all([executor(target, storage, caller, observe).run(job.reference), executor(target, storage, competing, observe).run(job.reference)]);
      assert.equal(results.filter(value => value.status === "committed").length, 1, JSON.stringify(results)); assert.equal(storage.posts, 1);
      const row = await journal(job); assert.equal(row.state, "committed"); assert.ok(row.provider_attempt);
      const before = await counters(), originalJob = await jobRow(job);
      const repeated = await cloud(requests.find(request => request.action === "begin"));
      assert.equal(repeated.execution_permitted, false); assert.equal(repeated.replayed, true); assert.equal(repeated.intent_id, row.id);
      assert.equal((await executor(target, storage).run(job.reference)).status, "inspection_required");
      assert.equal(storage.posts, 1); assert.deepEqual(await counters(), before); assert.deepEqual(await jobRow(job), originalJob);
      const loaded = await cloud({ action: "load", ...job.reference });
      assert.equal(loaded.credential_envelope, undefined); assert.equal(loaded.mutation, undefined);
      assert.equal(loaded.execution_permitted, false); assert.equal(loaded.intent_id, row.id);
    });
    await t.test("a root-relative text create is stored with the full path and commits (production relative-path denial)", async () => {
      const initial = await createRoot(), client = await bind(initial), target = await activate(initial), storage = provider(target);
      const name = `${randomUUID()}.txt`, full = target.root + `/20_P_产品与体验/${name}`;
      const reference = { connection_id: target.connection, job_id: randomUUID() };
      const mutation = { operation: "create", target_kind: "file", destination_path: `20_P_产品与体验/${name}`, content: "relative path fixture" };
      const result = (await caller.query(`select ${JOBS}($1,$2::jsonb) value`, [client.token, JSON.stringify({ action: "submit", ...reference, mutation })])).rows[0].value;
      assert.equal(result.status, "queued", JSON.stringify(result));
      const job = { reference, mutation: { ...mutation, destination_path: full }, result };
      assert.equal((await jobRow(job)).mutation.destination_path, full);
      const ran = await executor(target, storage).run(reference);
      assert.equal(ran.status, "committed", JSON.stringify(ran)); assert.equal(storage.posts, 1);
      assert.equal((await journal(job)).state, "committed");
    });
    await t.test("descriptors name the owner's other active roots under the same Drive parent, never revoked or elsewhere (Decision b18eff80)", async () => {
      const initial = await createRoot(), client = await bind(initial), target = await activate(initial), job = await submit(target, client);
      const loadSiblings = async () => (await cloud({ action: "load", ...job.reference })).registered_sibling_roots;
      const probeSiblings = async () => (await admin.query("select whimwren_private.storage_directory_descriptor_v1($1,$2) value",
        [user, target.connection])).rows[0].value.registered_sibling_roots;
      assert.deepEqual(await loadSiblings(), []); assert.deepEqual(await probeSiblings(), []);
      const sibling = async parent => {
        const suffix = randomUUID();
        const registered = await register({ action: "profile_register", project_id: project, profile_version: `account-cloud-sibling/${suffix}`,
          managed_root: `/account-cloud-sibling-${suffix}/Whimwren_资料中心`, root_folder_id: `sibling-${suffix}`, root_parent_id: parent, root_folder_version: "1" });
        return { id: registered.target_refs.find(ref => ref.role === "primary").id, rootId: `sibling-${suffix}` };
      };
      const near = await sibling(target.parentId), far = await sibling(`elsewhere-${randomUUID()}`);
      assert.deepEqual(await loadSiblings(), [near.rootId]); assert.deepEqual(await probeSiblings(), [near.rootId]);
      assert.ok(!(await loadSiblings()).includes(far.rootId));
      // A root whose folder is the scanned parent itself is never named.
      const self = await register({ action: "profile_register", project_id: project, profile_version: `account-cloud-sibling/${randomUUID()}`,
        managed_root: `/account-cloud-parent-${randomUUID()}/Whimwren_资料中心`, root_folder_id: target.parentId, root_parent_id: target.parentId, root_folder_version: "1" });
      assert.deepEqual(await loadSiblings(), [near.rootId]);
      await register({ action: "profile_revoke", profile_id: self.target_refs.find(ref => ref.role === "primary").id, base_version: 1 });
      // Another owner's active root under the same parent is never named.
      const stranger = randomUUID();
      await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())", [stranger, `sibling-${stranger}@example.invalid`]);
      await admin.query("update whimwren_private.resource_center_profiles_v1 set user_id=$2 where id=$1", [near.id, stranger]);
      assert.deepEqual(await loadSiblings(), []); assert.deepEqual(await probeSiblings(), []);
      await admin.query("update whimwren_private.resource_center_profiles_v1 set user_id=$2 where id=$1", [near.id, user]);
      assert.deepEqual(await loadSiblings(), [near.rootId]);
      await register({ action: "profile_revoke", profile_id: near.id, base_version: 1 });
      assert.deepEqual(await loadSiblings(), []); assert.deepEqual(await probeSiblings(), []);
      await register({ action: "profile_revoke", profile_id: far.id, base_version: 1 });
      // Never callable from API roles.
      for (const role of ["anon", "authenticated", "service_role"]) {
        const db = await connect(role);
        await assert.rejects(db.query("select whimwren_private.storage_registered_sibling_roots_v1($1,$2)", [user, target.profile]), /permission denied/);
      }
    });
    await t.test("lost V2 provider reply retains original attempt and root fence across replay, conflicts and restart", async () => {
      const initial = await createRoot(), client = await bind(initial), target = await activate(initial), job = await submit(target, client), storage = provider(target);
      storage.losePost = true; const requests = [];
      const result = await executor(target, storage, caller, async request => { requests.push(structuredClone(request)); }).run(job.reference);
      assert.equal(result.status, "unreconciled", JSON.stringify(result)); assert.equal(storage.posts, 1);
      const row = await journal(job), originalJob = await jobRow(job); assert.equal(row.state, "started"); assert.ok(row.provider_attempt);
      const routerAcl = (await admin.query(`select has_function_privilege('anon',$1,'EXECUTE') anon,
        has_function_privilege('authenticated',$1,'EXECUTE') authenticated`,
        ['public.whimwren_storage_cloud_worker_router_v2(text,jsonb)'])).rows[0];
      assert.deepEqual(routerAcl,{anon:true,authenticated:false});
      const verifiedStatus = await cloud({action:"verified_inspect",...job.reference});
      assert.equal(verifiedStatus.status,"inspection_required");
      assert.equal(verifiedStatus.job_id,job.reference.job_id);
      // In the isolated database, load only the exact original attempt under a
      // native Owner session and fixed issuer. The temporary envelope is not a
      // usable token and the surrounding transaction rolls back all fixture IO.
      await admin.query("begin");
      try {
        await admin.query("update whimwren_private.storage_connections_v1 set credential_envelope=$2::jsonb where id=$1", [target.connection,
          JSON.stringify({contract:"clued.storage-credential/1",key_id:"fixture",nonce:"A".repeat(16),ciphertext:"B".repeat(24)})]);
        await admin.query("set local role authenticated");
        await admin.query("select set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claims',$2,true)",
          [user,JSON.stringify({sub:user,session_id:session})]);
        const original = {action:"recovery_load",...job.reference};
        const loaded = (await admin.query("select public.whimwren_storage_native_recovery_load_v2($1,$2::jsonb) value",
          [issuerSecret,JSON.stringify(original)])).rows[0].value;
        assert.equal(loaded.status,"recovery_only"); assert.equal(loaded.intent_id,row.id);
        assert.equal(loaded.attempt.provider_file_id,row.provider_attempt.provider_file_id);
        assert.equal(loaded.job_id,job.reference.job_id);
        await admin.query("reset role");
        await admin.query("update whimwren_private.resource_center_mutations_v1 set created_at=clock_timestamp()-interval '20 minutes' where id=$1", [row.id]);
        await admin.query("update public.whimwren_audit_receipts set created_at=clock_timestamp()-interval '30 seconds' where id=$1", [row.provider_attempt_receipt_id]);
        await admin.query("set local role anon");
        const scheduled = async input => (await admin.query("select public.whimwren_storage_scheduled_recovery_v2($1,$2::jsonb) value",
          [issuer,JSON.stringify(input)])).rows[0].value;
        const due = await scheduled({action:"due"});
        assert.equal(due.status,"ok");
        assert.deepEqual(due.jobs.filter(item => item.job_id===job.reference.job_id),[job.reference]);
        const scheduledDescriptor = await scheduled({action:"load",...job.reference});
        assert.equal(scheduledDescriptor.status,"recovery_only");
        assert.equal(scheduledDescriptor.intent_id,row.id);
        assert.deepEqual(scheduledDescriptor.attempt,loaded.attempt);
        if(demandRenewal){
        // Latest-schema caller explicitly opts in; historical issuer fixtures
        // still validate their own pre-demand database boundary.
        // Demand renewal must use this dedicated recovery evaluator. The
        // generic account-policy router explicitly rejects recovery_load.
        await admin.query("reset role");
        const beforeDemandRecovery = await journal(job);
        const preparedRecovery = (await admin.query("select whimwren_private.storage_demand_prepare_v1($1,$2,'recovery',null,null,$3::jsonb) value",
          [issuer,target.connection,JSON.stringify(job.reference)])).rows[0].value;
        assert.equal(preparedRecovery.contract,WRITER_IDS+".storage-demand-preflight/1");
        assert.equal(preparedRecovery.connection_id,target.connection);
        assert.match(preparedRecovery.proof,new RegExp(`^${await internalStringBrand(admin)}_srp_[0-9a-f]{64}$`));
        assert.deepEqual(await journal(job),beforeDemandRecovery,"preflight cannot replace or settle the original provider effect");
        assert.equal(storage.posts,1,"recovery preflight cannot dispatch another file write");
        await admin.query("savepoint invalid_demand_job");
        await assert.rejects(admin.query("select whimwren_private.storage_demand_prepare_v1($1,$2,'recovery',null,null,$3::jsonb)",
          [issuer,target.connection,JSON.stringify({...job.reference,job_id:randomUUID()})]),/storage_scheduled_recovery_denied/);
        await admin.query("rollback to savepoint invalid_demand_job");
        await admin.query("set local role anon");
        }
        await admin.query("savepoint expired_scheduled_attempt");
        await admin.query("reset role");
        await admin.query("update public.whimwren_audit_receipts set created_at=clock_timestamp()-interval '20 minutes' where id=$1", [row.provider_attempt_receipt_id]);
        await admin.query("set local role anon");
        // BUG-20261007-005: an older attempt is still loaded (it was refused past 10 minutes).
        assert.equal((await scheduled({action:"load",...job.reference})).status,"recovery_only");
        await admin.query("rollback to savepoint expired_scheduled_attempt");
        await admin.query("savepoint bad_scheduled_recovery");
        await assert.rejects(scheduled({action:"load",...job.reference,mutation:{operation:"create"}}),/storage_scheduled_recovery_denied/);
        await admin.query("rollback to savepoint bad_scheduled_recovery");
        await admin.query("savepoint malformed_scheduled_reference");
        await assert.rejects(scheduled({action:"load",connection_id:"not-a-uuid",job_id:job.reference.job_id}),
          /storage_scheduled_recovery_denied/);
        await admin.query("rollback to savepoint malformed_scheduled_reference");
        await admin.query("savepoint wrong_scheduled_issuer");
        await assert.rejects(admin.query("select public.whimwren_storage_scheduled_recovery_v2($1,$2::jsonb)",
          [sha("wrong-issuer"),JSON.stringify({action:"load",...job.reference})]),/storage_scheduled_recovery_denied/);
        await admin.query("rollback to savepoint wrong_scheduled_issuer");
        await admin.query("set local role authenticated");
        const oauth = async (name, input) => (await admin.query(`select public.${name}($1,$2::jsonb) value`,
          [issuerSecret, JSON.stringify(input)])).rows[0].value;
        const description = await oauth("whimwren_storage_recovery_oauth_start_v2",
          {action:"describe",...job.reference});
        assert.equal(description.connection_id,target.connection);
        assert.equal(description.provider_subject,"account-cloud-subject");
        assert.match(description.recovery_binding,/^[0-9a-f]{64}$/);
        assert.equal(description.credential_envelope,undefined);
        const stateHash = sha(randomUUID()), oauthAttempt = randomUUID();
        const verifierEnvelope = {contract:"clued.storage-credential/1",key_id:"fixture",
          nonce:"A".repeat(16),ciphertext:"B".repeat(24)};
        const prepared = await oauth("whimwren_storage_recovery_oauth_start_v2",{
          action:"prepare",...job.reference,connection_version:description.connection_version,
          attempt_id:oauthAttempt,state_hash:stateHash,verifier_envelope:verifierEnvelope,
          recovery_binding:description.recovery_binding});
        assert.equal(prepared.status,"prepared");
        const claimed = await oauth("whimwren_storage_oauth_callback_v2",{action:"claim",state_hash:stateHash});
        assert.equal(claimed.status,"claimed");assert.equal(claimed.purpose,"credential_recovery");
        assert.equal(claimed.attempt_id,oauthAttempt);assert.equal(claimed.credential_envelope,undefined);
        const completed = await oauth("whimwren_storage_oauth_callback_v2",{action:"complete",
          state_hash:stateHash,provider_subject:"account-cloud-subject",credential_envelope:verifierEnvelope});
        assert.equal(completed.status,"completed");assert.equal(completed.purpose,"credential_recovery");
        const replay = await oauth("whimwren_storage_oauth_callback_v2",{action:"claim",state_hash:stateHash});
        assert.equal(replay.receipt_id,completed.receipt_id);
        await admin.query("reset role");
        const freshConnection = (await admin.query("select credential_version from whimwren_private.storage_connections_v1 where id=$1",
          [target.connection])).rows[0];
        assert.equal(Number(freshConnection.credential_version),2);
        assert.equal((await journal(job)).state,"started","consent never settles or repeats the provider effect");
        assert.equal(storage.posts,1);
        await admin.query("set local role authenticated");
        await admin.query("savepoint wrong_recovery_issuer");
        await assert.rejects(admin.query("select public.whimwren_storage_recovery_oauth_start_v2($1,$2::jsonb)",
          ["wrong-secret".repeat(4),JSON.stringify({action:"describe",...job.reference})]),/storage_credential_recovery_denied/);
        await admin.query("rollback to savepoint wrong_recovery_issuer");
        await assert.rejects(admin.query("select public.whimwren_storage_native_recovery_load_v2($1,$2::jsonb)",
          ["wrong-secret".repeat(4),JSON.stringify(original)]),/storage_recovery_denied/);
      } finally { await admin.query("rollback"); }
      const request = requests.find(item => item.action === "provider_attempt"); assert.ok(request);
      const before = await counters(), replay = await cloud(request);
      assert.equal(replay.status, "replayed"); assert.equal(replay.attempt_recorded, false); assert.equal(replay.execution_permitted, false);
      assert.equal(replay.receipt_id, row.provider_attempt_receipt_id);
      await assert.rejects(cloud({ ...request, attempt: { ...request.attempt, provider_file_id: "conflicting-object" } }), /storage_attempt_conflict/);
      await assert.rejects(cloud({ ...request, attempt: { ...request.attempt, destination_path: target.root + "/outside.txt" } }), /storage_attempt_mismatch/);
      assert.equal((await executor(target, storage, competing).run(job.reference)).status, "inspection_required");
      assert.deepEqual(await counters(), before); assert.deepEqual(await journal(job), row); assert.deepEqual(await jobRow(job), originalJob); assert.equal(storage.posts, 1);
      const next = await submit(target, client), nextBefore = await counters();
      await assert.rejects(cloud({ action: "load", ...next.reference }), /storage_root_has_unresolved_mutation/);
      assert.deepEqual(await counters(), nextBefore); assert.equal((await jobRow(next)).cloud_writer_binding_id, null);
      await operator.query("begin"); try { await revoke(target); await operator.query("commit"); } catch (error) { await operator.query("rollback"); throw error; }
      const revokedBefore = await counters();
      await assert.rejects(cloud(request), /storage_cloud_mode_denied/);
      assert.deepEqual(await counters(), revokedBefore); assert.deepEqual(await journal(job), row); assert.deepEqual(await jobRow(job), originalJob);
      await assert.rejects(cloud({ action: "finalize", ...job.reference, credential_version: 1, finish: {} }), /storage_cloud_mode_denied/);
      assert.deepEqual(await counters(), revokedBefore); assert.deepEqual(await journal(job), row); assert.equal(storage.posts, 1);
    });
    await t.test("an unsettled attempted create stays due with backoff, gets a job-bound refresh and is released only when proven absent (BUG-20261007-005)", async () => {
      const initial = await createRoot(), client = await bind(initial), target = await activate(initial), job = await submit(target, client), storage = provider(target);
      storage.losePost = true;
      assert.equal((await executor(target, storage).run(job.reference)).status, "unreconciled");
      const row = await journal(job); assert.equal(row.state, "started"); assert.ok(row.provider_attempt);
      // A well-formed (not usable) sealed credential, as recovery loads require.
      await admin.query("update whimwren_private.storage_connections_v1 set credential_envelope=$2::jsonb where id=$1", [target.connection,
        JSON.stringify({ contract: "clued.storage-credential/1", key_id: "fixture", nonce: "A".repeat(16), ciphertext: "B".repeat(24) })]);
      const rpc = async (name, input, hash = issuer) => (await caller.query(`select public.${name}($1,$2::jsonb) value`, [hash, JSON.stringify(input)])).rows[0].value;
      const scheduled = input => rpc("whimwren_storage_scheduled_recovery_v2", input);
      const refresh = input => rpc("whimwren_storage_refresh_worker_v1", input);
      const absent = (input, hash) => rpc("whimwren_storage_recovery_absent_v1", input, hash);
      const listed = async () => (await scheduled({ action: "due" })).jobs.some(item => item.job_id === job.reference.job_id);
      const backoff = async () => (await admin.query("select attempts,next_at>clock_timestamp() waiting from whimwren_private.storage_recovery_backoff_v1 where owner_id=$1 and job_id=$2",
        [user, job.reference.job_id])).rows[0];
      const age = interval => admin.query(`update public.whimwren_audit_receipts set created_at=clock_timestamp()-interval '${interval}' where id=$1`, [row.provider_attempt_receipt_id]);

      // 1. Due inside the first 10 minutes without backoff; afterwards with backoff, never dropped.
      await age("30 seconds"); assert.equal(await listed(), true); assert.equal(await backoff(), undefined);
      await age("20 minutes");
      assert.equal(await listed(), true); assert.deepEqual(await backoff(), { attempts: 1, waiting: true });
      assert.equal(await listed(), false, "waits for its backoff");
      await admin.query("update whimwren_private.storage_recovery_backoff_v1 set next_at=clock_timestamp()-interval '1 second' where job_id=$1", [job.reference.job_id]);
      assert.equal(await listed(), true); assert.deepEqual(await backoff(), { attempts: 2, waiting: true });
      // Storage step 1 (Task ce5c725e): however often it was listed, the next wait is at most 10 minutes plus 30 s of jitter.
      await admin.query("update whimwren_private.storage_recovery_backoff_v1 set attempts=9,next_at=clock_timestamp()-interval '1 second' where job_id=$1", [job.reference.job_id]);
      assert.equal(await listed(), true);
      const wait = Number((await admin.query("select extract(epoch from next_at-clock_timestamp()) s from whimwren_private.storage_recovery_backoff_v1 where job_id=$1",
        [job.reference.job_id])).rows[0].s);
      assert.ok(wait > 590 && wait <= 630, `capped wait ${wait}`);
      assert.equal((await scheduled({ action: "load", ...job.reference })).status, "recovery_only");

      // 4. The ordinary refresh is skipped and counted while the root is fenced.
      await admin.query(`insert into whimwren_private.storage_refresh_delegations_v1(connection_id,issuer_hash,enabled,version,next_refresh_at,failures,receipt_id)
        values($1,$2,true,1,clock_timestamp()-interval '1 minute',0,$3)`, [target.connection, issuer, target.receipt]);
      const due = await refresh({ action: "due" });
      assert.equal(due.connections.includes(target.connection), false); assert.ok(due.root_busy >= 1);
      await assert.rejects(refresh({ action: "claim", connection_id: target.connection, attempt_id: randomUUID() }), /storage_root_has_unresolved_mutation/);

      // 2. A recovery-only refresh bound to the exact attempted job is accepted for the account-policy connection.
      const queued = await submit(target, client);
      await assert.rejects(refresh({ action: "claim", connection_id: target.connection, attempt_id: randomUUID(), recovery_job_id: queued.reference.job_id }),
        /storage_refresh_denied/, "a job without a provider attempt has nothing to recover");
      const attempt = randomUUID();
      const claimed = await refresh({ action: "claim", connection_id: target.connection, attempt_id: attempt, recovery_job_id: job.reference.job_id });
      assert.equal(claimed.status, "acquired"); assert.equal(claimed.attempt_id, attempt);
      const pending = (await admin.query("select recovery_job_id,recovery_intent_id,recovery_attempt_digest from whimwren_private.storage_refresh_attempts_v1 where id=$1", [attempt])).rows[0];
      assert.equal(pending.recovery_job_id, job.reference.job_id); assert.equal(pending.recovery_intent_id, row.id); assert.match(pending.recovery_attempt_digest, /^[0-9a-f]{64}$/);
      const envelope = { contract: "clued.storage-credential/1", key_id: "fixture", nonce: "A".repeat(16), ciphertext: "C".repeat(24) };
      const commit = { action: "commit", connection_id: target.connection, attempt_id: attempt, credential_envelope: envelope,
        expires_at: new Date(Date.now() + 3600000).toISOString() };
      await assert.rejects(refresh({ ...commit, recovery_job_id: queued.reference.job_id }), /storage_refresh_denied/);
      assert.equal((await refresh({ ...commit, recovery_job_id: job.reference.job_id })).status, "committed");
      assert.equal(Number((await admin.query("select credential_version from whimwren_private.storage_connections_v1 where id=$1", [target.connection])).rows[0].credential_version), 2);
      assert.equal((await journal(job)).state, "started", "a refresh never settles or repeats the provider effect");

      // 3. Absence settles only an expired, old create with the exact attempt.
      const settle = { action: "settle_absent", ...job.reference, intent_id: row.id, base_version: Number(row.version), request_sha256: row.request_sha256,
        proof: { contract: "clued.storage-create-absent/1", provider_file_id: row.provider_attempt.provider_file_id,
          parent_id: row.provider_attempt.parent_id, intent_id: row.id } };
      await admin.query("update whimwren_private.resource_center_mutations_v1 set expires_at=clock_timestamp()-interval '2 minutes' where id=$1", [row.id]);
      await assert.rejects(absent(settle), /storage_absent_release_denied/, "its create may still have been running 10 minutes ago");
      await admin.query("update whimwren_private.resource_center_mutations_v1 set expires_at=clock_timestamp()-interval '15 minutes' where id=$1", [row.id]);
      for (const bad of [{ ...settle, proof: { ...settle.proof, provider_file_id: "other-object" } }, { ...settle, base_version: 9 },
        { ...settle, request_sha256: "f".repeat(64) }, { ...settle, proof: { ...settle.proof, contract: "clued.storage-create-verified/2" } },
        { ...settle, extra: true }, { ...settle, job_id: queued.reference.job_id }]) {
        await assert.rejects(absent(bad), /storage_absent_release_denied|storage_scheduled_recovery_denied/);
      }
      await assert.rejects(absent(settle, sha(randomUUID())), /storage_absent_release_denied/);
      await age("5 minutes");
      await assert.rejects(absent(settle), /storage_absent_release_denied|storage_scheduled_recovery_denied/, "the attempt is too recent");
      await age("20 minutes");
      const released = await absent(settle);
      assert.equal(released.status, "committed"); assert.equal(released.state, "cancelled"); assert.equal(released.replayed, false);
      assert.equal(released.execution_permitted, false); assert.equal(released.intent_id, row.id);
      const settled = await journal(job);
      assert.equal(settled.state, "cancelled");
      assert.deepEqual(settled.final_result, { outcome: "released_not_effected", reason_code: "PROVIDER_EFFECT_ABSENT" });
      assert.deepEqual((await admin.query("select operation,status from public.whimwren_audit_receipts where id=$1", [released.receipt_id])).rows[0],
        { operation: "storage_absent_release", status: "committed" });
      assert.equal((await admin.query("select count(*)::int n from public.whimwren_context_events where receipt_id=$1 and canonical_event_type='extension:storage:absent_released'",
        [released.receipt_id])).rows[0].n, 1);
      const replay = await absent(settle);
      assert.equal(replay.replayed, true); assert.equal(replay.receipt_id, released.receipt_id);
      assert.equal(await backoff(), undefined); assert.equal(await listed(), false);
      const inspected = (await caller.query(`select ${JOBS}($1,$2::jsonb) value`, [client.token, JSON.stringify({ action: "inspect", ...job.reference })])).rows[0].value;
      assert.equal(inspected.status, "cancelled"); assert.equal(inspected.reason_code, "PROVIDER_EFFECT_ABSENT");
      // The root is quiet again, and a late attempt record is refused.
      await admin.query("select whimwren_private.storage_root_quiet_v1($1,$2)", [user, target.rootId]);
      await assert.rejects(cloud({ action: "provider_attempt", ...job.reference, credential_version: 2, attempt: row.provider_attempt }));
      for (const role of ["authenticated", "service_role"]) {
        const db = await connect(role);
        await assert.rejects(db.query("select public.whimwren_storage_recovery_absent_v1($1,$2::jsonb)", [issuer, JSON.stringify(settle)]), /permission denied/);
        await assert.rejects(db.query("select whimwren_private.storage_account_recovery_refresh_v1($1,$2,$3,$4,true,null,null,null)",
          [target.connection, user, target.profile, job.reference.job_id]), /permission denied/);
      }
    });
    await t.test("a complete persisted verification settles after root revocation with one original result and no provider I/O", async () => {
      const sample = await captureVerified(), { target, job, storage, original, record } = sample;
      const startReceipt = (await admin.query("select * from public.whimwren_audit_receipts where id=$1", [original.receipt_id])).rows[0];
      assert.equal(startReceipt.status, "committed"); assert.equal(startReceipt.operation, "resource_center_journal");
      assert.equal(startReceipt.idempotency_key, `account-job:${job.reference.job_id}:start`);
      const recorded = await cloud(record); assert.equal(recorded.status, "verified"); assert.equal(recorded.execution_permitted, false);
      assert.equal(recorded.intent_id, original.id); assert.equal(recorded.version, Number(original.version));
      const verified = await journal(job); assert.equal(verified.state, "started"); assert.equal(verified.version, original.version);
      assert.equal(verified.verified_receipt_id_v2, recorded.verified_receipt_id); assert.equal(verified.verified_digest_v2, recorded.verified_digest);
      assert.equal(verified.verified_result_v2.start_receipt_id, startReceipt.id, "persisted verification retains the original durable start evidence");
      assert.deepEqual(verified.provider_attempt, original.provider_attempt); assert.equal(verified.writer_binding_id, original.writer_binding_id);
      const beforeRecordReplay = await counters(); assert.deepEqual(await cloud(record), recorded); assert.deepEqual(await counters(), beforeRecordReplay);
      await operator.query("begin");
      try { await revoke(target); await operator.query("commit"); } catch (error) { await operator.query("rollback"); throw error; }
      // Pure Canonical settlement does not revalidate by fetching the provider
      // or issue a replacement writer after its former one was revoked.
      await admin.query("update whimwren_private.resource_center_writer_bindings_v1 set revoked_at=clock_timestamp() where id=$1", [original.writer_binding_id]);
      const before = await counters(), beforeIo = storage.io, request = settleInput(sample, recorded), originalJob = await jobRow(job);
      storage.fetch = async () => { storage.io++; throw new Error("provider I/O forbidden after disconnect"); };
      const settled = await cloud(request);
      assert.equal(settled.status, "committed"); assert.equal(settled.state, "committed"); assert.equal(settled.intent_id, original.id); assert.equal(settled.execution_permitted, false);
      assert.equal(storage.io, beforeIo); assert.equal(storage.posts, 1);
      const after = await counters();
      assert.equal(after.jobs, before.jobs); assert.equal(after.intents, before.intents); assert.equal(after.writers, before.writers);
      assert.equal(after.receipts, before.receipts + 2, "one Artifact receipt and one settlement receipt commit atomically");
      const final = await journal(job); assert.equal(final.state, "committed"); assert.equal(final.receipt_id, settled.receipt_id);
      assert.deepEqual(final.provider_attempt, original.provider_attempt); assert.deepEqual(final.verified_result_v2, verified.verified_result_v2);
      assert.equal(final.verified_result_v2.start_receipt_id, startReceipt.id);
      assert.deepEqual((await admin.query("select * from public.whimwren_audit_receipts where id=$1", [startReceipt.id])).rows[0], startReceipt);
      assert.deepEqual((await jobRow(job)).authority_snapshot_v2, originalJob.authority_snapshot_v2);
      const replay = await cloud(request);
      assert.equal(replay.receipt_id, settled.receipt_id, "a lost settlement reply reads the exact original receipt");
      assert.equal(replay.intent_id, settled.intent_id); assert.equal(replay.state, "committed"); assert.equal(replay.execution_permitted, false);
      assert.deepEqual(replay.final_result, settled.final_result);
      assert.deepEqual(await counters(), after); assert.equal(storage.io, beforeIo); assert.equal(storage.posts, 1);
      assert.equal((await admin.query("select count(*)::int n from public.whimwren_audit_receipts where id=$1 and status='committed'", [settled.receipt_id])).rows[0].n, 1);
    });
    await t.test("root revocation winning before verification storage rejects recording and retains the exact unknown-effect fence", async () => {
      const sample = await captureVerified(), { target, job, storage, original, record } = sample;
      const before = await counters(), beforeIo = storage.io; let pending;
      await operator.query("begin");
      try {
        await revoke(target);
        pending = cloud(record).then(value => ({ value }), error => ({ error }));
        await waitForLock(caller); await operator.query("commit");
        const outcome = await pending; assert.ok(outcome.error); assert.equal(outcome.error.message, "storage_verified_denied");
        assert.deepEqual(await journal(job), original); assert.deepEqual(await counters(), before); assert.equal(storage.io, beforeIo); assert.equal(storage.posts, 1);
        await assert.rejects(cloud(settleInput(sample, { verified_receipt_id: randomUUID(), verified_digest: sha("not recorded") })), { message: "storage_verified_mismatch" });
        assert.deepEqual(await journal(job), original); assert.deepEqual(await counters(), before);
        await assert.rejects(admin.query("select whimwren_private.storage_root_quiet_v1($1,$2)", [user, target.rootId]), /storage_root_has_unresolved_mutation/);
      } finally { await operator.query("rollback"); if (pending) await pending; }
    });
    await t.test("POST identity alone, incomplete proof and exact content, parent, version, attempt, writer or start-receipt mismatches never become settled evidence", async () => {
      const sample = await captureVerified(), { job, storage, original, record } = sample;
      const before = await counters(), beforeIo = storage.io;
      const invalid = [
        { ...record, proof: undefined },
        { ...record, proof: { path: record.proof.path, provider_file_id: record.proof.provider_file_id } },
        { ...record, proof: { ...record.proof, checks: { ...record.proof.checks, content: false } } },
        { ...record, proof: { ...record.proof, sha256: sha("wrong content") } },
        { ...record, proof: { ...record.proof, parent_id: "wrong-parent" } },
        { ...record, proof: { ...record.proof, provider_file_version: "2" } },
        { ...record, proof: { ...record.proof, provider_file_id: "wrong-attempt-object" }, finish: { ...record.finish,
          postcondition: { ...record.finish.postcondition, provider_file_id: "wrong-attempt-object" } } },
        { ...record, finish: { ...record.finish, base_version: Number(original.version) + 1 } },
      ];
      for (const request of invalid) {
        await assert.rejects(cloud(request), { message: "storage_verified_mismatch" });
        assert.deepEqual(await journal(job), original); assert.deepEqual(await counters(), before);
      }
      // Rollback-only corruption probes in the disposable database. A wrong
      // current receipt cannot stand in for the start; a missing exact start
      // key cannot be inferred from a provider POST or the journal state.
      for (const change of [
        ["update whimwren_private.resource_center_mutations_v1 set receipt_id=$2 where id=$1", [original.id, sample.target.receipt]],
        ["update public.whimwren_audit_receipts set idempotency_key=$2 where id=$1", [original.receipt_id, `missing-start:${randomUUID()}`]],
      ]) {
        await admin.query("begin");
        try {
          await admin.query(...change);
          const corrupted = await journal(job), unchanged = await counters();
          for (const request of [record, { action: "settle_verified", ...job.reference }]) {
            await admin.query("savepoint invalid_start_evidence");
            await assert.rejects(cloud(request, admin), { message: "storage_verified_mismatch" });
            await admin.query("rollback to savepoint invalid_start_evidence");
            assert.deepEqual(await journal(job), corrupted); assert.deepEqual(await counters(), unchanged);
            assert.equal(corrupted.verified_result_v2, null); assert.equal(corrupted.verified_receipt_id_v2, null);
          }
        } finally { await admin.query("rollback"); }
        assert.deepEqual(await journal(job), original); assert.deepEqual(await counters(), before);
      }
      await admin.query("begin");
      try {
        const otherWriter = (await admin.query(`insert into whimwren_private.resource_center_writer_bindings_v1(authority_binding_id,token_hash,source_decision_id,expires_at,receipt_id)
          select authority_binding_id,$2,source_decision_id,expires_at,receipt_id from whimwren_private.resource_center_writer_bindings_v1 where id=$1 returning id`,
          [original.writer_binding_id, sha(randomUUID())])).rows[0].id;
        await admin.query("update whimwren_private.storage_jobs_v1 set cloud_writer_binding_id=$3 where owner_id=$1 and job_id=$2", [user, job.reference.job_id, otherWriter]);
        const changed = await counters(); await admin.query("savepoint bad_writer");
        await assert.rejects(cloud(record, admin), { message: "storage_verified_mismatch" });
        await admin.query("rollback to savepoint bad_writer");
        assert.deepEqual(await counters(), changed); assert.deepEqual(await journal(job), original);
      } finally { await admin.query("rollback"); }
      await assert.rejects(cloud(settleInput(sample, { verified_receipt_id: randomUUID(), verified_digest: sha("post-only") })), { message: "storage_verified_mismatch" });
      assert.deepEqual(await journal(job), original); assert.deepEqual(await counters(), before); assert.equal(storage.io, beforeIo); assert.equal(storage.posts, 1);
      await assert.rejects(admin.query("select whimwren_private.storage_root_quiet_v1($1,$2)", [user, sample.target.rootId]), /storage_root_has_unresolved_mutation/);
    });
    await t.test("a queued job whose dispatch never started is dispatched again on a quiet root, refused on a stuck root and settled after 2 hours (BUG-20261008-001)", async () => {
      const initial = await createRoot(), client = await bind(initial), target = await activate(initial), storage = provider(target);
      const sweep = async (input, hash = issuer) => (await caller.query("select public.whimwren_storage_queued_sweep_v1($1,$2::jsonb) value",
        [hash, JSON.stringify(input)])).rows[0].value;
      const due = { action: "due", dispatch: true };
      const listed = (result, job) => result.jobs.some(item => item.job_id === job.reference.job_id && item.connection_id === job.reference.connection_id);
      // Older than every queued job other tests left behind, so the oldest-first limits reach it.
      const age = (job, interval) => admin.query(`update whimwren_private.storage_jobs_v1 set created_at=clock_timestamp()-interval '${interval}' where owner_id=$1 and job_id=$2`,
        [user, job.reference.job_id]);
      const counts = async job => { const row = await jobRow(job); return { attempts: row.redispatch_attempts, outcome: row.dispatch_outcome }; };

      // The fixed issuer and the exact shape only; no API role may call it.
      for (const bad of [{ action: "due" }, { action: "due", dispatch: "yes" }, { action: "due", dispatch: true, extra: 1 }, { action: "load", dispatch: true }])
        await assert.rejects(sweep(bad), /storage_queued_sweep_denied/);
      await assert.rejects(sweep(due, sha(randomUUID())), /storage_queued_sweep_denied/);
      for (const role of ["authenticated", "service_role"]) {
        const db = await connect(role);
        await assert.rejects(db.query("select public.whimwren_storage_queued_sweep_v1($1,$2::jsonb)", [issuer, JSON.stringify(due)]), /permission denied/);
      }
      for (const signature of ["storage_root_stuck_v1(uuid,text)", "storage_queued_timeout_v1(uuid,uuid)"]) {
        const permissions = (await admin.query(`select has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,
          has_function_privilege('service_role',p.oid,'EXECUTE') service from pg_proc p where p.oid=$1::regprocedure`, ["whimwren_private." + signature])).rows[0];
        assert.deepEqual(permissions, { anon: false, authenticated: false, service: false }, signature);
      }

      // 1. Not before 90 seconds; then listed once, with backoff; never without the dispatch flag.
      const queued = await submit(target, client);
      assert.equal(listed(await sweep(due), queued), false, "the dispatch after submit runs first");
      await age(queued, "100 minutes");
      assert.equal(listed(await sweep({ action: "due", dispatch: false }), queued), false);
      assert.deepEqual(await counts(queued), { attempts: 0, outcome: null });
      assert.equal(listed(await sweep(due), queued), true);
      assert.deepEqual(await counts(queued), { attempts: 1, outcome: null });
      assert.equal(listed(await sweep(due), queued), false, "waits for its backoff");
      await admin.query("update whimwren_private.storage_jobs_v1 set redispatch_at=clock_timestamp()-interval '3 minutes' where owner_id=$1 and job_id=$2", [user, queued.reference.job_id]);
      assert.equal(listed(await sweep(due), queued), true);
      assert.equal((await counts(queued)).attempts, 2);
      // Storage step 1 (Task ce5c725e): after many listings the next one is at most 10 minutes later.
      await admin.query("update whimwren_private.storage_jobs_v1 set redispatch_attempts=9,redispatch_at=clock_timestamp()-interval '9 minutes' where owner_id=$1 and job_id=$2", [user, queued.reference.job_id]);
      assert.equal(listed(await sweep(due), queued), false, "not before 10 minutes");
      await admin.query("update whimwren_private.storage_jobs_v1 set redispatch_at=clock_timestamp()-interval '10 minutes 5 seconds' where owner_id=$1 and job_id=$2", [user, queued.reference.job_id]);
      assert.equal(listed(await sweep(due), queued), true, "listed again after 10 minutes, not 60");
      await admin.query("update whimwren_private.storage_jobs_v1 set redispatch_attempts=2,redispatch_at=clock_timestamp() where owner_id=$1 and job_id=$2", [user, queued.reference.job_id]);
      // A listed job runs through the ordinary load, which still sees it queued.
      assert.equal((await cloud({ action: "load", ...queued.reference })).status, "queued");

      // 2. An unsettled journal on the root: the job is counted as root_busy, not listed, and its load is refused.
      const fence = await submit(target, client); storage.losePost = true;
      assert.equal((await executor(target, storage).run(fence.reference)).status, "unreconciled");
      const fenced = await journal(fence); assert.equal(fenced.state, "started");
      await admin.query("update whimwren_private.storage_jobs_v1 set redispatch_at=clock_timestamp()-interval '10 minutes' where owner_id=$1 and job_id=$2", [user, queued.reference.job_id]);
      const busy = await sweep(due);
      assert.equal(listed(busy, queued), false); assert.ok(busy.root_busy >= 1);
      assert.equal((await counts(queued)).attempts, 2, "a fenced root does not spend the backoff");
      await assert.rejects(cloud({ action: "load", ...queued.reference }), /storage_root_has_unresolved_mutation/);

      // 3. A submit while that job is inside its admission still queues; once the admission is 60 s past, the root is stuck
      //    and submit is refused before any Receipt or job.
      const waiting = await submit(target, client);
      await admin.query("update whimwren_private.resource_center_mutations_v1 set expires_at=clock_timestamp()-interval '2 minutes' where id=$1", [fenced.id]);
      const before = await counters(), refusedJob = randomUUID();
      const refused = (await caller.query(`select ${JOBS}($1,$2::jsonb) value`, [client.token, JSON.stringify({ action: "submit",
        connection_id: target.connection, job_id: refusedJob, mutation: { ...waiting.mutation, destination_path: target.root + "/20_P_产品与体验/refused.txt" } })])).rows[0].value;
      assert.deepEqual(refused, { status: "rejected", error_code: "storage_root_busy", job_id: refusedJob, connection_id: target.connection, execution_permitted: false });
      assert.deepEqual(await counters(), before);
      // A replay of a job that already exists is answered from its history, stuck root or not.
      const replay = (await caller.query(`select ${JOBS}($1,$2::jsonb) value`, [client.token, JSON.stringify({ action: "submit",
        ...waiting.reference, mutation: waiting.mutation })])).rows[0].value;
      assert.equal(replay.status, "queued"); assert.equal(replay.replayed, true);

      // 4. Still queued 2 hours after submit: settled as attention_required (DISPATCH_NOT_STARTED), once, and never executed.
      await age(queued, "3 hours");
      const timedOut = await sweep(due);
      assert.ok(timedOut.settled >= 1); assert.equal(listed(timedOut, queued), false);
      const row = await jobRow(queued);
      assert.deepEqual(row.dispatch_outcome, { status: "attention_required", reason: { code: "DISPATCH_NOT_STARTED" } });
      assert.equal(row.intent_id, null);
      assert.deepEqual((await admin.query("select operation,status,idempotency_key from public.whimwren_audit_receipts where id=$1", [row.dispatch_outcome_receipt_id])).rows[0],
        { operation: "storage_dispatch_outcome", status: "committed", idempotency_key: `cloud-dispatch-outcome:${queued.reference.job_id}` });
      assert.equal((await admin.query("select count(*)::int n from public.whimwren_context_events where receipt_id=$1 and canonical_event_type='extension:storage:dispatch_outcome'",
        [row.dispatch_outcome_receipt_id])).rows[0].n, 1);
      const inspected = (await caller.query(`select ${JOBS}($1,$2::jsonb) value`, [client.token, JSON.stringify({ action: "inspect", ...queued.reference })])).rows[0].value;
      assert.equal(inspected.status, "attention_required"); assert.equal(inspected.reason_code, "DISPATCH_NOT_STARTED");
      const loaded = await cloud({ action: "load", ...queued.reference });
      assert.equal(loaded.status, "attention_required", "load answers the settled status and never a queued descriptor");
      // A late executor report cannot settle it a second time.
      const reported = await cloud({ action: "report", ...queued.reference, credential_version: 1, outcome: { status: "denied" } });
      assert.equal(reported.status, "attention_required");
      assert.deepEqual((await jobRow(queued)).dispatch_outcome, row.dispatch_outcome);
      const again = await sweep(due);
      assert.deepEqual(await jobRow(queued), row); assert.equal(listed(again, queued), false);
      // A started job is never settled by the timeout, whatever its age.
      await age(fence, "3 hours"); await sweep(due);
      assert.equal((await jobRow(fence)).dispatch_outcome, null); assert.equal((await journal(fence)).state, "started");

      // 5. Production 2026-10-07 (20261008010000): four text jobs past 2 hours on a quiet root. The timeout settles
      //    3 per call; the fourth must wait for the next call and is never listed for dispatch meanwhile.
      const quietRoot = await createRoot(), quietClient = await bind(quietRoot), quietTarget = await activate(quietRoot);
      const old = [];
      for (let i = 0; i < 4; i++) { const job = await submit(quietTarget, quietClient); await age(job, `${3 * 60 + i} minutes`); old.push(job); }
      const first = await sweep(due);
      assert.equal(old.some(job => listed(first, job)), false, "a text job past 2 hours is never dispatched");
      const outcomes = async () => Promise.all(old.map(async job => (await jobRow(job)).dispatch_outcome?.reason?.code ?? null));
      assert.ok((await outcomes()).filter(Boolean).length >= 3);
      const second = await sweep(due);
      assert.equal(old.some(job => listed(second, job)), false);
      assert.deepEqual(await outcomes(), ["DISPATCH_NOT_STARTED", "DISPATCH_NOT_STARTED", "DISPATCH_NOT_STARTED", "DISPATCH_NOT_STARTED"]);
      assert.ok((await Promise.all(old.map(jobRow))).every(row => row.intent_id === null && row.redispatch_attempts === 0));
    });
  } finally {
    await admin.query("rollback");
    for (const database of clients) { await database.query("rollback").catch(() => {}); await database.end(); }
  }
}
