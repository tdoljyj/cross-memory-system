// Generic adapter rule, batch 2a (migration 20270102190000_adapter_claim_check_v1.sql, contract
// section 9): the registry canonical record on the server, the structured reuse declaration on a
// task, and the claim refusal for an implementation task without one that agrees with the registry.
import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const owner = uuid();
const clients = [];
let server, directory, admin, me, gateway;

async function connect() {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  return client;
}

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-adapter-claim-'));
  server = newCluster({ databaseDir: directory, user: 'postgres', password: hash(), persistent: false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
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
  for (const name of (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
    catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
  }
  await allowRawTestBindings(admin);
  await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'adapter@example.invalid',now())`, [owner]);
  me = await connect();
  const { at } = (await me.query('select floor(extract(epoch from clock_timestamp()))::int at')).rows[0];
  await me.query('set role authenticated');
  await me.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
    [owner, JSON.stringify({ sub: owner, role: 'authenticated', session_id: 'sess-owner', aal: 'aal1',
      amr: [{ method: 'password', timestamp: at }] })]);
  gateway = await connect();
  await setWorkerGatewayCaller(gateway);
});

after(async () => {
  await Promise.allSettled(clients.map(client => client.end()));
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

// ---- fixtures (the occupancy test's shapes) ----
async function project({ live = true } = {}) {
  const id = uuid();
  const input = { operation: 'create', project_schema_version: 2, canonical_project_id: id, idempotency_key: uuid(),
    mutation: { name: `Adapter ${id.slice(0, 8)}`, progress_status: 'active' } };
  const { result } = (await me.query('select public.whimwren_user_project_mutate_v2($1::jsonb,$2) result',
    [JSON.stringify(input), crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex')])).rows[0];
  assert.equal(result.status, 'committed', JSON.stringify(result));
  if (live) await admin.query(`insert into whimwren_private.task_board_policy_v1(project_id,user_id,live)
    values($1,$2,true) on conflict (project_id) do update set live=true`, [id, owner]);
  return id;
}
let minute = 0;
async function task(projectId, title, fields = {}) {
  const id = uuid();
  minute += 1;
  await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,record_type,scope,project_id,type_fields,
    relations,lifecycle_status,status,priority,created_at,record_schema_version,canonical_scope,source_refs,authority,
    confidence_reason,content_hash) values($1,$2,$3,$3,'task','project',$4,$5::jsonb,'{}'::jsonb,'active','active',0,
    timestamptz '2026-01-01'+make_interval(mins=>$6),1,'project:'||$4::uuid,'{}','observed','fixture',repeat('0',64))`,
  [id, owner, title, projectId, JSON.stringify({ execution_bucket: 'now', ...fields }), minute]);
  return id;
}
async function agent() {
  const token = hash();
  const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','adapter-agent',$2,$3,$4) returning id`,
  [owner, token, ['context:read', 'context:write'], ['*']])).rows[0].id;
  return { token, id };
}
const call = async (name, who, input) => (await gateway.query(
  `select public.${name}($1,$2::jsonb) result`, [who.token, JSON.stringify(input)])).rows[0].result;
const take = (who, projectId, extra = {}) => call('whimwren_work_next_v1', who,
  { project_id: projectId, session_ref: 'session-a', idempotency_key: uuid(), ...extra });
async function hold(who, projectId, taskId) {
  const answer = await take(who, projectId, { task_id: taskId });
  assert.deepEqual([answer.status, answer.outcome], ['ok', 'assigned'], JSON.stringify(answer));
  const acked = await take(who, projectId, { ack_occupancy_id: answer.occupancy.id });
  assert.equal(acked.outcome, 'acknowledged', JSON.stringify(acked));
}
const claimAs = (who, projectId, taskId) => call('whimwren_work_claim_v1', who,
  { scope: `project:${projectId}`, idempotency_key: uuid(), task_id: taskId,
    write_set: [`work/${taskId}/**`], holder_session_ref: 'session-a' });
const mutate = async (who, input) => call('whimwren_record_mutate', who, input);
const create = (who, projectId, type_fields, title = `t ${uuid()}`) => mutate(who, { operation: 'create', record_type: 'task',
  record_schema_version: 1, lifecycle_status: 'active', scope: `project:${projectId}`, idempotency_key: uuid(),
  authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
  mutation: { title, content: 'fixture', type_fields: { execution_bucket: 'now', ...type_fields },
    relations: {} } });
const committed = answer => { assert.equal(answer.status, 'committed', JSON.stringify(answer)); return answer; };
const rejected = (answer, error) => assert.deepEqual([answer.status, answer.error_code], ['rejected', error], JSON.stringify(answer));
const claimsOf = async taskId => (await admin.query(
  'select * from whimwren_private.work_claims_v1 where task_id=$1', [taskId])).rows;
const declaration = (extra = {}) => ({ core_id: 'whimwren.core.server', core_interface_version: 1,
  adapter_id: 'adapter.claude-code', capability_level: 'L3',
  degradation_notice: 'shell writes to local memory are not reliably intercepted',
  new_product_semantics: { present: false, ref: null },
  conformance_test_plan: 'core semantic suite plus adapter L3 tier', ...extra });
const implementation = (extra = {}) => ({ adapter_task_kind: 'implementation',
  adapter_reuse_declaration: declaration(extra) });

// ---- the canonical record ----
test('注册表正本：bootstrap 种子生效，连接角色写不进去', async () => {
  const cores = (await admin.query(
    'select core_id,status,approved_by,extraction_deadline::text deadline from whimwren_private.adapter_registry_core_v1 order by core_id')).rows;
  assert.deepEqual(cores, [
    { core_id: 'whimwren.core.server', status: 'effective', approved_by: 'owner', deadline: '2027-01-16' },
    { core_id: 'whimwren.core.shared', status: 'planned_extraction', approved_by: 'owner', deadline: '2027-01-16' }]);
  const hosts = (await admin.query(
    `select adapter_id,capability_level,registration_status,status,jsonb_array_length(gaps) gaps
     from whimwren_private.adapter_registry_host_v1 order by adapter_id`)).rows;
  assert.deepEqual(hosts, [
    { adapter_id: 'adapter.claude-code', capability_level: 'L3', registration_status: 'registered', status: 'effective', gaps: 2 },
    { adapter_id: 'adapter.codex', capability_level: 'L1', registration_status: 'capability_only', status: 'effective', gaps: 2 }]);
  // An implementer connection cannot write the canonical record, whatever role it arrives as.
  for (const role of ['authenticated', 'service_role', 'anon']) {
    const client = await connect();
    await client.query(`set role ${role}`);
    await assert.rejects(client.query(
      `insert into whimwren_private.adapter_registry_host_v1(adapter_id,host_kind,core_id,core_interface_version,
        capability_level,registration_status,status)
       values('adapter.invented','invented','whimwren.core.server',1,'L3','registered','effective')`),
    /permission denied/, role);
    await assert.rejects(client.query(
      `update whimwren_private.adapter_registry_host_v1 set capability_level='L3' where adapter_id='adapter.codex'`),
    /permission denied/, role);
  }
});

// ---- claim check ----
test('认领：实施类无声明拒 work_claim_adapter_declaration_required 并带可照做的 next_step', async () => {
  const who = await agent();
  const id = await project();
  const bare = await task(id, '无声明实施', { adapter_task_kind: 'implementation' });
  await hold(who, id, bare);
  const refused = await claimAs(who, id, bare);
  rejected(refused, 'work_claim_adapter_declaration_required');
  assert.ok(refused.next_step.includes('adapter_reuse_declaration'), refused.next_step);
  assert.ok(refused.next_step.includes('config/adapter-registry.json'), refused.next_step);
  assert.deepEqual(refused.missing_fields, ['core_id', 'core_interface_version', 'adapter_id',
    'capability_level', 'degradation_notice', 'new_product_semantics', 'conformance_test_plan']);
  assert.deepEqual(await claimsOf(bare), []);
  // A direct claim in a project that has not switched (no occupancy first) is refused the same way.
  const unswitched = await project({ live: false });
  const direct = await task(unswitched, '直接认领无声明', { adapter_task_kind: 'implementation' });
  rejected(await claimAs(who, unswitched, direct), 'work_claim_adapter_declaration_required');
});

test('认领：合法声明可认领；讨论/摸底/填清单/无类型不拒', async () => {
  const who = await agent();
  const id = await project();
  const declared = await task(id, '有声明实施', implementation());
  await hold(who, id, declared);
  committed(await claimAs(who, id, declared));
  for (const kind of ['discussion', 'survey', 'capability_inventory', undefined]) {
    const other = await agent();
    const plain = await task(id, `不拒 ${kind}`, kind ? { adapter_task_kind: kind } : {});
    await hold(other, id, plain);
    committed(await claimAs(other, id, plain));
  }
});

test('认领：未登记 core_id、未登记 adapter、等级与注册表不一致都拒 invalid', async () => {
  const who = await agent();
  const id = await project();
  const cases = [
    [{ core_id: 'whimwren.core.invented' }, 'core_not_registered'],
    [{ core_interface_version: 2 }, 'core_interface_version_mismatch'],
    [{ adapter_id: 'adapter.invented' }, 'adapter_not_registered'],
    [{ capability_level: 'L1' }, 'capability_level_mismatch'],
    [{ adapter_id: 'adapter.codex', capability_level: 'L3' }, 'capability_level_mismatch']];
  for (const [extra, reason] of cases) {
    const one = await task(id, `不一致 ${reason}`, implementation(extra));
    await hold(who, id, one);
    const refused = await claimAs(who, id, one);
    rejected(refused, 'work_claim_adapter_declaration_invalid');
    assert.equal(refused.reason, reason, JSON.stringify(refused));
    assert.ok(refused.next_step, JSON.stringify(refused));
    assert.deepEqual(await claimsOf(one), []);
  }
  // Codex at its registered L1 is a lawful declaration.
  const codex = await task(id, 'Codex L1 声明',
    implementation({ adapter_id: 'adapter.codex', capability_level: 'L1' }));
  await hold(who, id, codex);
  committed(await claimAs(who, id, codex));
});

// ---- write-time shape ----
test('写任务：声明与类型字段形状不对拒 adapter_declaration_invalid，形状对可写', async () => {
  const who = await agent();
  const id = await project();
  const badKind = await create(who, id, { adapter_task_kind: 'coding' });
  rejected(badKind, 'adapter_declaration_invalid');
  assert.deepEqual(badKind.fields, ['adapter_task_kind'], JSON.stringify(badKind));
  const badDeclaration = await create(who, id, { adapter_task_kind: 'implementation',
    adapter_reuse_declaration: declaration({ capability_level: 'L9', extra_key: 1,
      new_product_semantics: { present: true, ref: null } }) });
  rejected(badDeclaration, 'adapter_declaration_invalid');
  assert.deepEqual([...badDeclaration.fields].sort(), [
    'adapter_reuse_declaration.capability_level', 'adapter_reuse_declaration.extra_key',
    'adapter_reuse_declaration.new_product_semantics'], JSON.stringify(badDeclaration));
  committed(await create(who, id, implementation()));
  // Shape only at write time: an implementation task may be created before its declaration exists,
  // and the claim check is what refuses it.
  const title = `later ${uuid()}`;
  committed(await create(who, id, { adapter_task_kind: 'implementation' }, title));
  const taskId = (await admin.query('select id from public.whimwren_memories where title=$1', [title])).rows[0].id;
  await hold(who, id, taskId);
  rejected(await claimAs(who, id, taskId), 'work_claim_adapter_declaration_required');
});
