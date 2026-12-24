// What a Project merge or delete left behind (migration 20261224235000, Task 96b52978): intake candidates,
// Task delivery metadata, old-name resolution and the deletion mark. Reading follows the merge; no write
// that needs an authorization is given to a connection that lacks it.
import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowTestIssuerCredentials } from './issuer-credentials-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationName = '20261224235000_project_merge_leftovers_v1.sql';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

const owner = uuid();
const stranger = uuid();
const allToken = hash();
const strangerToken = hash();
const clients = [];
let server, directory, admin, me, gateway;

async function connect() {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  return client;
}
const rpc = async (token, name, input) => (await gateway.query(`select public.${name}($1,$2) v`, [token, input])).rows[0].v;
const committed = result => { assert.equal(result.status, 'committed', JSON.stringify(result)); return result; };
const version = async id => (await admin.query('select version::int v from public.whimwren_projects where id=$1', [id])).rows[0].v;
const send = async input => (await me.query(
  'select public.whimwren_user_project_mutate_v2($1::jsonb,$2) result', [JSON.stringify(input), sha(input)])).rows[0].result;
async function project(name) {
  const id = uuid();
  committed(await send({ operation: 'create', project_schema_version: 2, canonical_project_id: id,
    idempotency_key: uuid(), mutation: { name, progress_status: 'active' } }));
  return { id, scope: `project:${id}` };
}
const merge = async (source, target) => committed(await send({ operation: 'merge', project_schema_version: 2,
  canonical_project_id: source.id, base_version: await version(source.id), target_project_id: target.id,
  target_base_version: await version(target.id), merge_reason: 'fixture', idempotency_key: uuid(), mutation: {} }));
async function binding(scopes, { user = owner, token = hash(), access = ['context:read', 'context:write'] } = {}) {
  const id = (await admin.query(`insert into public.whimwren_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic','agent',$2,$3,$4) returning id`,
  [user, token, access, scopes])).rows[0].id;
  return { token, id };
}
const createInput = (scope, title, type = 'note', fields = { note_kind: 'log' }) => ({ operation: 'create',
  record_type: type, record_schema_version: 1, lifecycle_status: 'active', scope, idempotency_key: uuid(),
  authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
  mutation: { title, content: title, type_fields: fields, relations: {} } });
const create = async (...args) => committed(await rpc(allToken, 'whimwren_record_mutate', createInput(...args))).target_refs[0].id;
const value = async (sql, params) => (await admin.query(`select ${sql} v`, params)).rows[0].v;
const canonical = (user, key) => value('whimwren_private.event_canonical_scope($1,$2)', [user, key]);
const mergedPair = async label => {
  const source = await project(`${label} Source`);
  const target = await project(`${label} Target`);
  return { source, target };
};
// Rows a test cannot reach through a public entry, written with foreign keys and triggers off.
async function unchecked(sql, params) {
  await admin.query('set session_replication_role=replica');
  try { return await admin.query(sql, params); }
  finally { await admin.query('set session_replication_role=origin'); }
}

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-merge-read-'));
  server = newCluster({ databaseDir: directory, user: 'postgres', password: hash(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS, '--locale=C', '--encoding=UTF8'], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  await startCluster(server);
  admin = await connect();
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
  const migrations = path.join(root, 'supabase/migrations');
  const names = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
  const apply = async name => {
    try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
    catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
  };
  assert.ok(names.includes(migrationName));
  for (const name of names.filter(name => name < migrationName)) await apply(name);
  await allowRawTestBindings(admin);
  await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'merge@example.invalid',now())`, [owner]);
  me = await connect();
  const { at } = (await me.query('select floor(extract(epoch from clock_timestamp()))::int at')).rows[0];
  await me.query('set role authenticated');
  await me.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
    [owner, JSON.stringify({ sub: owner, role: 'authenticated', session_id: 'sess-owner', aal: 'aal1',
      amr: [{ method: 'password', timestamp: at }] })]);
  await admin.query(`insert into public.whimwren_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic','agent',$2,$3,$4)`,
  [owner, allToken, ['context:read', 'context:write'], ['*']]);
  gateway = await connect();
  await setWorkerGatewayCaller(gateway);
  for (const name of names.filter(name => name >= migrationName)) await apply(name);
  await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'other@example.invalid',now())`, [stranger]);
  await binding(['*'], { user: stranger, token: strangerToken });
});

after(async () => {
  await Promise.allSettled(clients.map(client => client.end()));
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

const segment = id => ({ schema_version: 'segment_input.v1', segment_id: id,
  reference_time: '2026-09-23T10:00:00+08:00', timezone: 'Asia/Shanghai',
  messages: [{ message_id: 'msg_a', evidence_id: `ev_${id}`, author_role: 'user',
    created_at: '2026-09-23T09:58:00+08:00', context_only: false, content: `The risk list ${id} is confirmed.` }] });
const documentOf = id => ({ schema_version: 'candidate_information.v1', segment_id: id,
  items: [{ candidate_local_id: 'item_fact', item_type: 'fact', claim: `The risk list ${id} is confirmed.`,
    summary: 'risk list', action_level: 'reference', priority: null, entity_mentions: [], topics: [],
    temporal_mentions: [], source_anchors: [{ message_id: 'msg_a', exact_quote: 'risk list' }],
    confidence: 0.9, uncertainties: [], sensitivity_hint: 'none' }] });
async function candidate(token, scope) {
  const id = `seg_${uuid()}`;
  const submitted = committed(await rpc(token, 'whimwren_intake_submit',
    { idempotency_key: uuid(), scope, segment: segment(id), candidates: documentOf(id) }));
  return (await value('(select id from whimwren_private.information_candidates where submission_id=$1)',
    [submitted.supplemental.submission_id]));
}
async function knowledge(bindingId, scope) {
  return (await unchecked(`insert into whimwren_private.knowledge_candidates
    (user_id,scope,rule_id,assertion,sources,source_kind,binding_id,input_digest,idempotency_key,created_receipt_id,last_receipt_id)
    values($1,$2,'knowledge.dedup.v1','fixture assertion',$3,'agent_binding',$4,$5,$6,$7,$7) returning id`,
  [owner, scope, JSON.stringify([{ id: uuid(), version: 1 }]), bindingId, hash(), uuid(), uuid()])).rows[0].id;
}
const listed = async (token, scope, extra = {}) =>
  (await rpc(token, 'whimwren_intake_list', { scope, ...extra })).candidates.map(row => row.id).sort();
const withdraw = (token, scope, id) => rpc(token, 'whimwren_intake_withdraw',
  { idempotency_key: uuid(), scope, candidate_id: id, base_version: 1 });
const candidateStatus = id => value('(select status from whimwren_private.information_candidates where id=$1)', [id]);

test('candidates of a merged source are listed and withdrawn by the source and the target id', async () => {
  const { source, target } = await mergedPair('Intake');
  const mine = await binding([source.scope, target.scope, 'global']);
  const other = await binding([source.scope, target.scope]);
  const unauthorized = await binding([(await project('Intake Elsewhere')).scope]);
  const readOnly = await binding([source.scope, target.scope], { access: ['context:read'] });
  const first = await candidate(mine.token, source.scope);
  const second = await candidate(mine.token, source.scope);
  const own = await candidate(mine.token, target.scope);
  const theirs = await candidate(other.token, source.scope);
  const facts = [await knowledge(mine.id, source.scope), await knowledge(mine.id, target.scope)].sort();
  const theirFact = await knowledge(other.id, source.scope);
  await merge(source, target);

  for (const scope of [source.scope, target.scope]) {
    assert.deepEqual(await listed(mine.token, scope), [first, second, own].sort(), scope);
    assert.deepEqual(await listed(mine.token, scope, { tier: 'knowledge' }), facts, scope);
    assert.deepEqual(await listed(other.token, scope), [theirs], scope);
    assert.deepEqual(await listed(other.token, scope, { tier: 'knowledge' }), [theirFact], scope);
    for (const tier of ['information', 'knowledge']) {
      await assert.rejects(listed(unauthorized.token, scope, { tier }), undefined, `unauthorized ${tier}`);
      await assert.rejects(listed(strangerToken, scope, { tier }), /project_not_found/, `stranger ${tier}`);
    }
  }
  for (const [token, scope] of [[other.token, target.scope], [other.token, source.scope]]) {
    const refused = await withdraw(token, scope, first);
    assert.deepEqual([refused.status, refused.error_code], ['rejected', 'candidate_not_found'], JSON.stringify(refused));
  }
  // Refused at the door (raised) or by the core (a rejected receipt).
  for (const [who, token] of [['unauthorized', unauthorized.token], ['read only', readOnly.token], ['stranger', strangerToken]]) {
    const outcome = await withdraw(token, target.scope, first).catch(error => ({ status: 'raised', message: error.message }));
    assert.ok(['raised', 'rejected'].includes(outcome.status), `${who}: ${JSON.stringify(outcome)}`);
  }
  assert.equal(await candidateStatus(first), 'pending');
  const elsewhere = await withdraw(mine.token, 'global', first);
  assert.equal(elsewhere.error_code, 'candidate_not_found', JSON.stringify(elsewhere));
  committed(await withdraw(mine.token, target.scope, first));
  committed(await withdraw(mine.token, source.scope, second));
  assert.equal(await candidateStatus(first), 'withdrawn');
  assert.equal(await candidateStatus(second), 'withdrawn');
  assert.equal(await candidateStatus(theirs), 'pending');
});

const workflow = () => ({ contract: 'clued.task-goal-delivery/1', goal: 'Deliver the report', scope: 'Report file only',
  completion_level: 'artifact', input_versions: [], acceptance_mode: 'machine',
  conditions: [{ id: 'archived', kind: 'file_integrity', text: 'Archived file version', deliverable_id: 'report' }],
  deliverables: [{ id: 'report', label: 'Report', required: true }] });
const delivery = async (input, user = owner) => (await me.query('select public.whimwren_task_goal_delivery_owner_v1($1::jsonb) v',
  [JSON.stringify({ expected_owner_id: user, ...input })])).rows[0].v;
async function goalTask(scope) {
  const id = await create(scope, `task ${uuid()}`, 'task', { execution_bucket: 'next' });
  const view = await delivery({ action: 'read', id });
  committed(await delivery({ action: 'set_goal', id, base_record_version: view.record_version, workflow: workflow(),
    idempotency_key: uuid() }));
  return id;
}
const metadata = (user, bindingId, id) => value(`(select whimwren_private.task_goal_delivery_agent_metadata_v1($1,$2,t)
  from public.whimwren_memories t where t.id=$3)`, [user, bindingId, id]);
const scopeRead = (user, bindingId, scope) =>
  value('whimwren_private.task_goal_delivery_scope_read_v1($1,$2,$3)', [user, bindingId, scope]);

// A connection the Owner approved through the v12 issuer: its grants, not context_keys, decide what it reads.
async function approved(scopes) {
  await allowTestIssuerCredentials(admin);
  const issuer = hash(), token = hash(), resource = 'https://merge-fixture.invalid/mcp', clientId = `merge-client-${uuid()}`;
  await admin.query(`insert into whimwren_private.authorization_issuers_v12(token_hash,resource,name)
    values($1,$2,'Merge fixture issuer')`, [issuer, resource]);
  const prepared = (await me.query('select public.whimwren_authorization_prepare_v12($1,$2) v', [issuer, {
    request_digest: hash(), client_id: clientId, client_name: 'Merge fixture client',
    redirect_uri: 'https://merge-fixture.invalid/callback', resource, requested_scopes: ['context:read', 'context:write'] }])).rows[0].v;
  const result = (await me.query(`select public.whimwren_authorization_approve_v12($1,$2,$3,$4,$5,now()+interval '3 hours') v`,
    [issuer, prepared.request_id, prepared.version, JSON.stringify(scopes.map(scope => ({ resource_kind: 'scope',
      resource_id: scope, environment: 'canonical', actions: ['read', 'write', 'close'] }))), token])).rows[0].v;
  assert.match(result.binding_id ?? '', /^[0-9a-f-]{36}$/, JSON.stringify(result));
  return { token, id: result.binding_id, issuer, resource, clientId, requestId: prepared.request_id };
}

test('the delivery metadata of a merged source Task stays readable to whoever may read it', async () => {
  const { source, target } = await mergedPair('Goal');
  const task = await goalTask(source.scope);
  const sourceOnly = await binding([source.scope]);
  const targetOnly = await binding([target.scope]);
  const other = (await project('Goal Elsewhere')).scope;
  const elsewhere = await binding([other]);
  const approvedTarget = await approved([target.scope]);
  const approvedElsewhere = await approved([other]);
  const noRead = await binding([source.scope, target.scope], { access: ['context:write'] });
  const revoked = await binding(['*']);
  await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [revoked.id]);
  const theirs = (await admin.query('select id from public.whimwren_agent_bindings where user_id=$1', [stranger])).rows[0].id;
  await merge(source, target);

  const view = await delivery({ action: 'read', id: task });
  assert.equal(view.status, 'ok', JSON.stringify(view));
  assert.equal(view.task_workflow?.definition?.goal, 'Deliver the report', JSON.stringify(view));
  for (const reader of [sourceOnly, targetOnly, approvedTarget]) {
    const read = await metadata(owner, reader.id, task);
    assert.ok(JSON.stringify(read).includes('Deliver the report'), JSON.stringify(read));
  }
  const refused = await metadata(owner, approvedElsewhere.id, task);
  assert.ok(!JSON.stringify(refused).includes('Deliver the report'), JSON.stringify(refused));
  for (const [user, id] of [[owner, elsewhere.id], [owner, approvedElsewhere.id], [owner, noRead.id], [owner, revoked.id], [owner, theirs],
    [stranger, theirs], [stranger, null]]) {
    assert.equal(await scopeRead(user, id, source.scope), false, `${user === owner ? 'owner' : 'stranger'} ${id}`);
  }
});

test('a deleted target hides the delivery of its merged source again', async () => {
  const { source, target } = await mergedPair('Gone');
  await merge(source, target);
  assert.equal(await scopeRead(owner, null, source.scope), true);
  committed(await send({ operation: 'delete', project_schema_version: 2, canonical_project_id: target.id,
    base_version: await version(target.id), idempotency_key: uuid(), mutation: {} }));
  assert.equal(await scopeRead(owner, null, source.scope), false);
  assert.equal(await scopeRead(owner, null, target.scope), false);
});

// The delivery write guard with one Storage job filed under the merged source. The job, its connection and
// its profile carry only what the guard reads before it decides.
async function storageJob(projectId) {
  const [profile, connection, job] = [uuid(), uuid(), uuid()];
  await unchecked(`insert into whimwren_private.resource_center_profiles_v1(id,user_id,project_id,profile_version,
    policy_version,managed_root,root_folder_id,root_parent_id,source_decision_id,receipt_id)
    values($1,$2,$3,'fixture/1','clued.resource-center-mutation-policy/1','/fixture','root','parent',$4,$4)`,
  [profile, owner, projectId, uuid()]);
  await unchecked(`insert into whimwren_private.storage_connections_v1(id,owner_id,profile_id,profile_version,
    source_decision_id,decision_version,provider,receipt_id) values($1,$2,$3,1,$4,1,'google-drive',$4)`,
  [connection, owner, profile, uuid()]);
  await unchecked(`insert into whimwren_private.storage_jobs_v1(owner_id,job_id,connection_id,binding_id,grant_receipt_id,
    authorization_version,request_digest,mutation,receipt_id) values($1,$2,$3,$4,$4,1,$5,'{}',$4)`,
  [owner, job, connection, uuid(), hash()]);
  return job;
}
async function addRef(task, job, bindingId) {
  const goal = await value('(select whimwren_private.task_goal_delivery_goal_v1(t) from public.whimwren_memories t where t.id=$1)', [task]);
  const refs = JSON.stringify([{ deliverable_id: 'report', job_id: job, goal_version: goal }]);
  if (!bindingId) {
    return admin.query(`update public.whimwren_memories set type_fields=jsonb_set(type_fields,'{task_workflow,delivery_refs}',$2)
      where id=$1`, [task, refs]);
  }
  const receipt = await value(`(whimwren_private.m1_begin_receipt($1,$2,'record_mutation',$3::jsonb,
    whimwren_private.m1_sha256($3::jsonb))).id`, [owner, bindingId, { idempotency_key: uuid() }]);
  return admin.query(`update public.whimwren_memories set type_fields=jsonb_set(type_fields,'{task_workflow,delivery_refs}',$2),
    receipt_id=$3 where id=$1`, [task, refs, receipt]);
}

test('the delivery write guard refuses every connection without Storage access, and other Projects', async () => {
  const { source, target } = await mergedPair('Guard');
  const sourceTask = await goalTask(source.scope);
  const targetTask = await goalTask(target.scope);
  const sourceJob = await storageJob(source.id);
  const writers = [await binding(['*']), await binding([target.scope]), await binding([source.scope]),
    await binding([(await project('Guard Elsewhere')).scope])];
  await merge(source, target);
  const unavailable = /task_delivery_reference_unavailable/;

  // Reading the Project is not reading its Storage file.
  for (const writer of writers) await assert.rejects(addRef(sourceTask, sourceJob, writer.id), unavailable);
  // A target Task still cannot take a file of the source.
  await assert.rejects(addRef(targetTask, sourceJob, null), unavailable);
  await assert.rejects(addRef(sourceTask, uuid(), null), unavailable);
  const refs = await value(`(select count(*)::int from public.whimwren_memories where id=any($1)
    and type_fields->'task_workflow'->'delivery_refs'<>'[]')`, [[sourceTask, targetTask]]);
  assert.equal(refs, 0);
  // The Owner, who could before the merge, can file it on the source Task again.
  await addRef(sourceTask, sourceJob, null);
});

// A Resource Center root of the Project whose Google Drive connection has read turned on. No call reaches Google.
async function storageRoot(projectScope) {
  const projectId = projectScope.slice('project:'.length), location = `/merge-storage-${projectId}`, track = '20_P_产品与体验';
  // The Owner's own Decision: what the Resource Center accepts as a source, and no record entry writes it.
  const decision = uuid();
  await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,scope,project_id,record_type,status,
    record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason,content_hash)
    values($1,$2,'Storage decision','fixture','project',$3,'decision','active',1,'active',$4,'{"rationale":"fixture"}','{}','{}',
    'user_explicit','isolated fixture',$5)`, [decision, owner, projectId, projectScope, hash()]);
  const admin1 = async (name, input) => {
    const result = (await admin.query(`select public.${name}($1,$2) v`, [owner, { ...input, idempotency_key: uuid() }])).rows[0].v;
    assert.equal(result.status, 'committed', JSON.stringify(result));
    return result;
  };
  const registered = await admin1('whimwren_resource_center_admin_v1', { action: 'profile_register', project_id: projectId,
    profile_version: 'merge-fixture/1', source_decision_id: decision, managed_root: location, root_folder_id: `root-${projectId}`,
    root_parent_id: `parent-${projectId}`, root_folder_version: '1' });
  const profile = registered.target_refs.find(ref => ref.role === 'primary').id;
  await admin1('whimwren_resource_center_admin_v1', { action: 'artifact_register', profile_id: profile,
    source_decision_id: decision, path: `${location}/${track}`, provider_file_id: `track-${projectId}`,
    provider_file_version: '1', target_kind: 'directory', governance_class: 'ordinary', delete_authority: false });
  await admin1('whimwren_storage_cloud_qualify_v1',
    { profile_id: profile, base_version: 1, allowed_root_children: [track], source_decision_id: decision });
  const connection = uuid();
  await admin.query(`insert into whimwren_private.storage_connections_v1(id,owner_id,profile_id,profile_version,
    source_decision_id,decision_version,provider,provider_subject,oauth_client_id,state,credential_version,
    credential_envelope,receipt_id) values($1,$2,$3,1,$4,1,'google-drive','synthetic-provider','synthetic-client',
    'active',1,'{}',$5)`, [connection, owner, profile, decision, registered.receipt_id]);
  const policy = uuid();
  await admin.query('begin');
  try {
    await admin.query(`insert into whimwren_private.storage_account_policies_v2(id,owner_id,connection_id,provider,
      provider_subject,root_folder_id,profile_id,scope_digest,policy_generation,source_decision_id,decision_version,
      consent_source,disclosure_version,consent_receipt_id)
      select $1,c.owner_id,c.id,c.provider,c.provider_subject,p.root_folder_id,p.id,
        whimwren_private.storage_policy_scope_digest_v2(c.id),1,c.source_decision_id,c.decision_version,
        'reviewed_transition','merge-fixture/1',c.receipt_id from whimwren_private.storage_connections_v1 c
      join whimwren_private.resource_center_profiles_v1 p on p.id=c.profile_id where c.id=$2`, [policy, connection]);
    await admin.query(`update whimwren_private.storage_account_policies_v2 set state='active',activation_receipt_id=$2
      where id=$1`, [policy, registered.receipt_id]);
    await admin.query(`update whimwren_private.storage_connections_v1 set auth_mode='account_policy',account_policy_id=$2,
      auth_generation=auth_generation+1 where id=$1`, [connection, policy]);
    await admin.query(`insert into whimwren_private.storage_read_access_v1(owner_id,connection_id,account_policy_id,classes,
      read_generation,disclosure_version,consent_receipt_id) values($1,$2,$3,array['read'],1,'merge-fixture/1',$4)`,
    [owner, connection, policy, registered.receipt_id]);
    await admin.query('commit');
  } catch (error) { await admin.query('rollback'); throw error; }
  const job = uuid();
  await unchecked(`insert into whimwren_private.storage_jobs_v1(owner_id,job_id,connection_id,binding_id,grant_receipt_id,
    authorization_version,request_digest,mutation,receipt_id) values($1,$2,$3,$4,$4,1,$5,'{}',$4)`,
  [owner, job, connection, uuid(), hash()]);
  return { connection, job, receipt: registered.receipt_id };
}
// Lets an approved connection use Storage: the reviewed client registration and its capability.
async function storageClient(client, root) {
  const lineage = uuid();
  const digest = await value('whimwren_private.storage_client_request_digest_v2($1)', [client.requestId]);
  await admin.query(`insert into whimwren_private.storage_client_registrations_v2(lineage_id,generation,issuer_hash,resource,
    client_id,metadata_digest,review_receipt_id) values($1,1,$2,$3,$4,$5,$6)`,
  [lineage, client.issuer, client.resource, client.clientId, digest, root.receipt]);
  await admin.query(`insert into whimwren_private.storage_client_request_links_v2(request_id,lineage_id,
    registration_generation,metadata_digest,review_receipt_id) values($1,$2,1,$3,$4)`,
  [client.requestId, lineage, digest, root.receipt]);
  await admin.query(`insert into whimwren_private.storage_client_capabilities_v2(lineage_id,registration_generation,receipt_id)
    values($1,1,$2)`, [lineage, root.receipt]);
  return client;
}

test('a connection with Storage read still needs read on the Project to reference a merged source Task', async () => {
  const { source, target } = await mergedPair('Drive');
  const other = (await project('Drive Elsewhere')).scope;
  const task = await goalTask(source.scope);
  const root = await storageRoot(source.scope);
  const without = await storageClient(await approved([other]), root);
  const withTarget = await storageClient(await approved([other, target.scope]), root);
  await merge(source, target);
  const storageRead = id => value('whimwren_private.task_goal_delivery_storage_read_v1($1,$2,$3,$4)',
    [owner, id, root.connection, root.job]);
  assert.equal(await storageRead(without.id), true, 'Storage read without Project read');
  assert.equal(await storageRead(withTarget.id), true, 'Storage read with Project read');

  await assert.rejects(addRef(task, root.job, without.id), /task_delivery_reference_unavailable/);
  assert.equal(await value(`(select type_fields->'task_workflow'->'delivery_refs' from public.whimwren_memories where id=$1)`,
    [task]).then(JSON.stringify), '[]');
  await addRef(task, root.job, withTarget.id);
  assert.equal(await value(`(select type_fields#>>'{task_workflow,delivery_refs,0,job_id}' from public.whimwren_memories
    where id=$1)`, [task]), root.job);
});

test('a connection without write authorization on the source cannot change its Task after the merge', async () => {
  const { source, target } = await mergedPair('Locked');
  const task = await goalTask(source.scope);
  const targetOnly = await binding([target.scope]);
  const readOnly = await binding([source.scope, target.scope], { access: ['context:read'] });
  await merge(source, target);
  const stored = async () => (await admin.query('select version,content,type_fields from public.whimwren_memories where id=$1', [task])).rows[0];
  const unchanged = await stored();
  for (const [token, scope] of [[targetOnly.token, target.scope], [targetOnly.token, source.scope],
    [readOnly.token, source.scope], [strangerToken, source.scope]]) {
    let outcome;
    try {
      outcome = await rpc(token, 'whimwren_record_mutate', { operation: 'update', id: task, base_version: unchanged.version,
        record_type: 'task', record_schema_version: 1, scope, lifecycle_status: 'active', authority: 'observed',
        confidence_reason: 'fixture', idempotency_key: uuid(), mutation: { content: 'intruder' } });
    } catch (error) { outcome = { raised: error.message }; }
    assert.notEqual(outcome.status, 'committed', JSON.stringify(outcome));
    assert.deepEqual(await stored(), unchanged, JSON.stringify(outcome));
  }
});

test('an old name taken by a new Project resolves to the new Project', async () => {
  const old = await project('Harbor');
  const into = await project('Harbor Successor');
  await merge(old, into);
  committed(await send({ operation: 'update', project_schema_version: 2, canonical_project_id: into.id,
    base_version: await version(into.id), idempotency_key: uuid(), mutation: { aliases: [] } }));
  assert.equal(await canonical(owner, 'project:Harbor'), into.scope, 'only the merged source carries the name');
  const fresh = await project('Harbor');
  assert.equal(await canonical(owner, 'project:Harbor'), fresh.scope);
  assert.equal(await canonical(owner, 'project:harbor'), fresh.scope);
  assert.equal(await canonical(owner, old.scope), into.scope, 'an id is still followed to the target');
  assert.equal(await canonical(owner, fresh.scope), fresh.scope);
  assert.equal(await canonical(stranger, 'project:Harbor'), null);
  assert.equal(await canonical(stranger, old.scope), null);
});

test('two different Projects matching at the same level resolve to nothing', async () => {
  const [left, right] = [await project('Twin Left'), await project('Twin Right')];
  await unchecked(`update public.whimwren_projects set aliases=array['Twin Shared'] where id in ($1,$2)`, [left.id, right.id]);
  assert.equal(await canonical(owner, 'project:Twin Shared'), null);
  const [a, b] = [await project('Twin A'), await project('Twin B')];
  const [c, d] = [await project('Twin C'), await project('Twin D')];
  await merge(a, b);
  await merge(c, d);
  await unchecked(`update public.whimwren_projects set aliases=array['Twin Merged'] where id in ($1,$2)`, [a.id, c.id]);
  assert.equal(await canonical(owner, 'project:Twin Merged'), null);
});

test('a log written under an old name is listed for the new Project that took the name', async () => {
  const old = await project('Lantern');
  const into = await project('Lantern Successor');
  await merge(old, into);
  committed(await send({ operation: 'update', project_schema_version: 2, canonical_project_id: into.id,
    base_version: await version(into.id), idempotency_key: uuid(), mutation: { aliases: [] } }));
  const fresh = await project('Lantern');
  const reader = await binding(['*']);
  const event = (await unchecked(`insert into public.whimwren_context_events
    (user_id,binding_id,session_id,context_key,event_type,payload,base_version,idempotency_key)
    values($1,$2,$3,'project:Lantern','action','{"marker":"legacy"}',0,$4) returning id`,
  [owner, reader.id, uuid(), uuid()])).rows[0].id;
  const logs = async id => (await rpc(reader.token, 'whimwren_record_list',
    { level: 'project', project_id: id, record_type: 'log' })).records.map(row => String(row.id));
  assert.ok((await logs(fresh.id)).includes(String(event)), 'new Project');
  assert.ok(!(await logs(into.id)).includes(String(event)), 'merge target');
});

test('a deleted Project listed with include_dismissed carries dismissed_at, the others are unchanged', async () => {
  const [kept, gone] = [await project('List Kept'), await project('List Gone')];
  committed(await send({ operation: 'delete', project_schema_version: 2, canonical_project_id: gone.id,
    base_version: await version(gone.id), idempotency_key: uuid(), mutation: {} }));
  const result = await rpc(allToken, 'whimwren_project_list_v2', { include_dismissed: true });
  const find = id => result.projects.find(row => row.id === id);
  assert.ok(find(gone.id)?.dismissed_at, JSON.stringify(find(gone.id)));
  assert.ok(find(kept.id) && !('dismissed_at' in find(kept.id)), JSON.stringify(find(kept.id)));
});
