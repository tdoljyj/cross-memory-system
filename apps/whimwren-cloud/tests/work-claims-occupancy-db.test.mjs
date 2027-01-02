// Claiming needs an occupancy, the close summary and the board fields (migration *_work_claim_requires_occupancy_v1.sql,
// Task 503ec706, PLAN-503ec706-step3 §6 and §12), on a real database with real connections.
import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { until } from '../../../scripts/ci/test-clock-guard.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const owner = uuid();
const clients = [];
let server, directory, admin, me, gateway, second;

async function connect() {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  return client;
}
async function gatewayClient() {
  const client = await connect();
  await setWorkerGatewayCaller(client);
  return client;
}

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-claim-occupancy-'));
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
  await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'work-next@example.invalid',now())`, [owner]);
  me = await connect();
  const { at } = (await me.query('select floor(extract(epoch from clock_timestamp()))::int at')).rows[0];
  await me.query('set role authenticated');
  await me.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
    [owner, JSON.stringify({ sub: owner, role: 'authenticated', session_id: 'sess-owner', aal: 'aal1',
      amr: [{ method: 'password', timestamp: at }] })]);
  gateway = await gatewayClient();
  second = await gatewayClient();
});

after(async () => {
  await Promise.allSettled(clients.map(client => client.end()));
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

// ---- fixtures ----
async function project({ live = true } = {}) {
  const id = uuid();
  const input = { operation: 'create', project_schema_version: 2, canonical_project_id: id, idempotency_key: uuid(),
    mutation: { name: `Next ${id.slice(0, 8)}`, progress_status: 'active' } };
  const { result } = (await me.query('select public.whimwren_user_project_mutate_v2($1::jsonb,$2) result',
    [JSON.stringify(input), crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex')])).rows[0];
  assert.equal(result.status, 'committed', JSON.stringify(result));
  if (live) await setLive(id, true);
  return id;
}
const setLive = (id, live) => admin.query(`insert into whimwren_private.task_board_policy_v1(project_id,user_id,live)
  values($1,$2,$3) on conflict (project_id) do update set live=excluded.live`, [id, owner, live]);
let minute = 0;
async function task(projectId, title, { fields = {}, priority = 0, depends_on, status = 'active' } = {}) {
  const id = uuid();
  minute += 1;
  await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,record_type,scope,project_id,type_fields,
    relations,lifecycle_status,status,priority,created_at,record_schema_version,canonical_scope,source_refs,authority,
    confidence_reason,content_hash) values($1,$2,$3,$3,'task','project',$4,$5::jsonb,$6::jsonb,$7,$8,0,
    timestamptz '2026-01-01'+make_interval(mins=>$9),1,'project:'||$4::uuid,'{}','observed','fixture',repeat('0',64))`,
  [id, owner, title, projectId, JSON.stringify({ execution_bucket: 'now', ...fields }),
    JSON.stringify(depends_on ? { depends_on } : {}), status, status === 'completed' ? 'done' : status, minute]);
  // An Owner priority, set the way the Owner sets one.
  if (priority) await me.query('select public.whimwren_priority_custom_set_v1($1::jsonb)',
    [JSON.stringify({ record_id: id, priority, base_version: 0 })]);
  return id;
}
const fields = (id, value) => admin.query('update public.whimwren_memories set type_fields=$2::jsonb where id=$1',
  [id, JSON.stringify({ execution_bucket: 'now', ...value })]);
async function agent(scopes = ['context:read', 'context:write'], context_keys = ['*']) {
  const token = hash();
  const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','next-agent',$2,$3,$4) returning id`, [owner, token, scopes, context_keys])).rows[0].id;
  return { token, id };
}
const next = async (who, input, client = gateway) => (await client.query(
  'select public.whimwren_work_next_v1($1,$2::jsonb) result', [who.token, JSON.stringify(input)])).rows[0].result;
const take = (who, projectId, extra = {}, client = gateway) => next(who,
  { project_id: projectId, session_ref: 'session-a', idempotency_key: uuid(), ...extra }, client);
const readBoard = async (projectId, input = {}) => (await admin.query(
  'select whimwren_private.board_read_v1($1,$2,$3::jsonb) result', [owner, projectId, JSON.stringify(input)])).rows[0].result;
const boardTask = async (projectId, id) => (await readBoard(projectId, { limit: 50 })).tasks.find(entry => entry.id === id);
const mutate = async (who, input) => (await gateway.query(
  'select public.whimwren_record_mutate($1,$2::jsonb) result', [who.token, JSON.stringify(input)])).rows[0].result;
const closing = async (projectId, id, extra = {}) => ({ operation: 'close', id, record_type: 'task', record_schema_version: 1,
  base_version: Number((await admin.query('select version from public.whimwren_memories where id=$1', [id])).rows[0].version),
  lifecycle_status: 'completed', scope: `project:${projectId}`, idempotency_key: uuid(), authority: 'observed',
  confidence_reason: 'fixture', mutation: { closure_summary: 'fixture' }, ...extra });
const occupancies = async id => (await admin.query(
  'select * from whimwren_private.task_occupancies_v1 where task_id=$1 order by issued_at,id', [id])).rows;
const open = async id => (await occupancies(id)).filter(row => !row.ended_at);
// The only way time passes: every instant of an occupancy moves back.
const age = (id, by) => admin.query(`update whimwren_private.task_occupancies_v1 set issued_at=issued_at-$2::interval,
  confirm_by=confirm_by-$2::interval,confirmed_at=confirmed_at-$2::interval,expires_at=expires_at-$2::interval,
  last_active_at=last_active_at-$2::interval where id=$1`, [id, by]);
const secondsLeft = async id => Number((await admin.query(`select extract(epoch from expires_at-clock_timestamp()) left_
  from whimwren_private.task_occupancies_v1 where id=$1`, [id])).rows[0].left_);
const about = (actual, expected) => assert.ok(actual > expected - 60 && actual <= expected, `${actual} is not about ${expected}`);
async function claim(who, taskId, { session = 'session-a', lifetime = '1 hour' } = {}) {
  const id = uuid();
  await admin.query(`insert into whimwren_private.work_claims_v1(claim_id,user_id,task_id,context_key,holder_binding_id,write_set,
    fence,issued_at,expires_at,hard_deadline_at,status,idempotency_key,holder_label,holder_session_ref)
    values($1,$2,$3,'global',$4,array['work/fixture/**'],1,clock_timestamp()-interval '1 day',clock_timestamp()+$5::interval,
      clock_timestamp()+interval '1 day','ACTIVE',$6,'认领者',$7)`,
  [id, owner, taskId, who.id, lifetime, `next-claim-${uuid()}`, session]);
  return id;
}
let pullNumber = 0;
const pull = (taskId, status = 'active') => admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,
  pr_number,task_id,status) values($1,'fixture/next',$2,$3,$4)`, [owner, ++pullNumber, taskId, status]);
async function ownerRequest(who, taskId) {
  return (await admin.query(`with receipt as (insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,
      object_type,object_id,version,metadata) values($1,$2,'global','owner_request_create','owner_request','fixture',1,'{}'::jsonb)
      returning id)
    insert into whimwren_private.owner_requests_v1(user_id,binding_id,idempotency_key,action,resources,task_id,status,created_at,
      expires_at,receipt_id) select $1,$2,'next-'||gen_random_uuid(),'work_claim.extra_claims',
      array['record:'||gen_random_uuid()],$3,'pending',clock_timestamp(),clock_timestamp()+interval '1 day',receipt.id from receipt
    returning id`, [owner, who.id, taskId])).rows[0].id;
}
const assigned = answer => { assert.deepEqual([answer.status, answer.outcome], ['ok', 'assigned'], JSON.stringify(answer)); return answer; };
const none = (answer, reason = 'nothing_todo') => assert.deepEqual([answer.status, answer.outcome, answer.reason],
  ['ok', 'none', reason], JSON.stringify(answer));
const rejected = (answer, error) => assert.deepEqual([answer.status, answer.error_code], ['rejected', error], JSON.stringify(answer));
// Takes the named task and confirms the occupancy.
async function hold(who, projectId, taskId, extra = {}) {
  const answer = assigned(await take(who, projectId, { task_id: taskId, ...extra }));
  const acked = await take(who, projectId, { ack_occupancy_id: answer.occupancy.id, ...extra, task_id: undefined });
  assert.equal(acked.outcome, 'acknowledged', JSON.stringify(acked));
  return answer.occupancy.id;
}

// ---- claim fixtures ----
const call = async (name, who, input, client = gateway) => (await client.query(
  `select public.${name}($1,$2::jsonb) result`, [who.token, JSON.stringify(input)])).rows[0].result;
const claimAs = (who, projectId, taskId, session = 'session-a', extra = {}) => call('whimwren_work_claim_v1', who,
  { scope: `project:${projectId}`, idempotency_key: uuid(), task_id: taskId, write_set: [`work/${taskId}/**`],
    holder_session_ref: session, ...extra });
const takeover = (who, projectId, claimId, session = 'session-a') => call('whimwren_work_takeover_v1', who,
  { scope: `project:${projectId}`, claim_id: claimId, idempotency_key: uuid(), holder_session_ref: session });
const releaseClaim = (who, projectId, c) => call('whimwren_work_release_v1', who, { scope: `project:${projectId}`,
  claim_id: c.claim_id, fence: c.fence, outcome: 'completed', evidence_ref: `commit:${uuid()}` });
const committed = answer => { assert.equal(answer.status, 'committed', JSON.stringify(answer)); return answer; };
const buckets = async taskId => (await admin.query(
  'select * from whimwren_private.work_claim_rate_buckets_v1 where key_id=$1', [taskId])).rows;
const claimsOf = async taskId => (await admin.query(
  'select * from whimwren_private.work_claims_v1 where task_id=$1 order by issued_at', [taskId])).rows;
const update = async (who, projectId, id, mutation, extra = {}) => mutate(who, { operation: 'update', id,
  record_type: 'task', record_schema_version: 1, scope: `project:${projectId}`, idempotency_key: uuid(),
  base_version: Number((await admin.query('select version from public.whimwren_memories where id=$1', [id])).rows[0].version),
  authority: 'observed', confidence_reason: 'fixture', mutation, ...extra });
const create = (who, projectId, type_fields, extra = {}) => mutate(who, { operation: 'create', record_type: 'task',
  record_schema_version: 1, lifecycle_status: 'active', scope: `project:${projectId}`, idempotency_key: uuid(),
  authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
  mutation: { title: `t ${uuid()}`, content: 'fixture', type_fields: { execution_bucket: 'now', ...type_fields },
    relations: {} }, ...extra });
const ownerSays = { authority: 'user_explicit', user_confirmed: true };
const typeFields = async id => (await admin.query('select type_fields from public.whimwren_memories where id=$1',
  [id])).rows[0].type_fields;
const ownerMutate = async input => (await me.query('select public.whimwren_user_record_mutate($1::jsonb,$2) result',
  [JSON.stringify(input), crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex')])).rows[0].result;
async function native(name, input) {
  return (await me.query(`select public.${name}($1::jsonb) result`, [JSON.stringify(input)])).rows[0].result;
}

// ---- claim needs occupancy ----
test('认领：没占住拒 work_claim_occupancy_required 并带占住者，不扣速率桶；本会话占住（含未确认）才过', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const free = await task(id, '没占');
  const refused = await claimAs(who, id, free);
  rejected(refused, 'work_claim_occupancy_required');
  assert.equal(refused.holder, undefined);
  assert.ok(refused.next_step);
  assert.deepEqual([await claimsOf(free), await buckets(free)], [[], []]);
  await hold(other, id, free, { session_ref: 'session-b', holder_label: '乙机' });
  const held = await claimAs(who, id, free);
  rejected(held, 'work_claim_occupancy_required');
  assert.deepEqual([held.holder.label, typeof held.holder.expires_at], ['乙机', 'string'], JSON.stringify(held));
  // The same connection in another session is another holder.
  rejected(await claimAs(other, id, free, 'session-c'), 'work_claim_occupancy_required');
  rejected(await claimAs(other, id, free, undefined, { holder_session_ref: undefined }), 'work_claim_occupancy_required');
  committed(await claimAs(other, id, free, 'session-b'));
  const fresh = await task(id, '未确认');
  const taken = assigned(await take(who, id, { task_id: fresh }));
  committed(await claimAs(who, id, fresh));
  assert.ok((await open(fresh))[0].confirmed_at);
  assert.equal((await open(fresh))[0].id, taken.occupancy.id);
});

test('认领：过期未确认的占住不算；任务暂停拒 work_claim_task_paused', async () => {
  const who = await agent();
  const id = await project();
  const late = await task(id, '过期');
  const taken = assigned(await take(who, id, { task_id: late }));
  await age(taken.occupancy.id, '301 seconds');
  rejected(await claimAs(who, id, late), 'work_claim_occupancy_required');
  const paused = await task(id, '后来暂停');
  await hold(who, id, paused);
  await fields(paused, { board_pause: { note: '搁置' } });
  rejected(await claimAs(who, id, paused), 'work_claim_task_paused');
  assert.deepEqual(await buckets(paused), []);
  await fields(paused, {});
  committed(await claimAs(who, id, paused));
});

test('接手：过期认领也要先占住', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const one = await task(id, '接手认领');
  const stale = await claim(other, one, { session: 'session-b', lifetime: '-1 second' });
  await admin.query(`update whimwren_private.work_claims_v1 set context_key=$2 where claim_id=$1`, [stale, `project:${id}`]);
  const spent = await buckets(one);
  rejected(await takeover(who, id, stale), 'work_claim_occupancy_required');
  assert.deepEqual(await buckets(one), spent);
  await hold(who, id, one);
  committed(await takeover(who, id, stale));
});

test('续接：占住的会话放掉认领后再认领仍是续接，不扣桶', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '续接');
  await hold(who, id, one);
  const first = committed(await claimAs(who, id, one));
  committed(await releaseClaim(who, id, first.claim));
  const spent = await buckets(one);
  const again = committed(await claimAs(who, id, one));
  assert.equal(again.continued_from, first.claim.claim_id, JSON.stringify(again));
  assert.deepEqual(await buckets(one), spent);
});

test('多方竞赛：Owner 开着竞赛的任务免占住，只限这件任务', async () => {
  const who = await agent();
  const id = await project();
  const race = await task(id, '竞赛');
  const plain = await task(id, '不竞赛');
  const issued = await native('whimwren_work_claim_multi_confirmation_issue_v1',
    { task_id: race, scope: `project:${id}`, copies: 2, shared_resources: [`work/${race}/shared/**`] });
  assert.equal(issued.status, 'issued', JSON.stringify(issued));
  const enabled = await native('whimwren_work_claim_multi_enable_v1',
    { confirmation_token: issued.confirmation_token, view_digest: issued.view_digest });
  assert.notEqual(enabled.status, 'rejected', JSON.stringify(enabled));
  committed(await claimAs(who, id, race));
  rejected(await claimAs(who, id, plain), 'work_claim_occupancy_required');
});

// ---- close summary ----
test('关单说明：连接关单为空拒 task_close_summary_required；Owner 取消、网页操作、开关关都不限', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '要说明');
  for (const mutation of [{}, { closure_summary: '  \n ' }]) {
    const refused = await mutate(who, await closing(id, one, { mutation }));
    rejected(refused, 'task_close_summary_required');
    assert.ok(refused.next_step);
  }
  committed(await mutate(who, await closing(id, one)));
  const cancelled = await task(id, '取消');
  committed(await mutate(who, await closing(id, cancelled, { lifecycle_status: 'cancelled', mutation: {}, ...ownerSays })));
  const unconfirmedCancel = await task(id, '代理取消');
  rejected(await mutate(who, await closing(id, unconfirmedCancel, { lifecycle_status: 'cancelled', mutation: {} })),
    'task_close_summary_required');
  const web = await task(id, '网页');
  committed(await ownerMutate(await closing(id, web, { mutation: {}, ...ownerSays })));
});

// ---- board fields ----
test('看板字段：五个键按固定形状校验，null 删除，别的键不管', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '字段');
  const good = { board_level: 'P3', board_lane: 'tool', board_waiting: { on: 'external', note: '等发布' },
    board_progress: '一半' };
  committed(await update(who, id, one, { type_fields: good }));
  for (const [key, value] of [['board_level', 'P4'], ['board_level', 1], ['board_lane', 'now'], ['board_waiting', 'owner'],
    ['board_waiting', { on: 'me', note: 'x' }], ['board_waiting', { on: 'owner' }], ['board_waiting', { on: 'owner', note: ' ' }],
    ['board_waiting', { on: 'owner', note: 'x', extra: 1 }], ['board_progress', ''], ['board_progress', { a: 1 }]]) {
    const refused = await update(who, id, one, { type_fields: { [key]: value } });
    rejected(refused, 'board_field_invalid');
    assert.deepEqual(refused.fields, [key], JSON.stringify(refused));
  }
  for (const value of ['x', {}, { note: '' }, { note: 'x', extra: 1 }]) {
    rejected(await update(who, id, one, { type_fields: { board_pause: value } }, ownerSays), 'board_field_invalid');
  }
  const both = await update(who, id, one, { type_fields: { board_level: 'x', board_lane: 'x' } });
  assert.deepEqual(both.fields, ['board_level', 'board_lane'], JSON.stringify(both));
  rejected(await create(who, id, { board_level: 'high' }), 'board_field_invalid');
  committed(await create(who, id, { board_level: 'P0', board_other: 7 }));
  committed(await update(who, id, one, { type_fields: { board_level: null, board_waiting: null } }));
  assert.equal((await typeFields(one)).board_level, undefined);
});

test('看板字段：board_pause 只有 user_explicit 能写和删', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '暂停键');
  rejected(await update(who, id, one, { type_fields: { board_pause: { note: '停' } } }), 'board_pause_owner_only');
  rejected(await create(who, id, { board_pause: { note: '停' } }), 'board_pause_owner_only');
  committed(await update(who, id, one, { type_fields: { board_pause: { note: '停' } } }, ownerSays));
  rejected(await update(who, id, one, { type_fields: { board_pause: null } }), 'board_pause_owner_only');
  rejected(await update(who, id, one, { type_fields: { board_pause: { note: '改' } } }), 'board_pause_owner_only');
  rejected(await update(who, id, one, { type_fields: { execution_bucket: 'now' }, relations: {} }, { field_mode: 'replace' }),
    'board_pause_owner_only');
  // Sending it again unchanged, or leaving it alone, changes nothing about the pause.
  committed(await update(who, id, one, { type_fields: { execution_bucket: 'now', board_pause: { note: '停' } } },
    { field_mode: 'replace' }));
  committed(await update(who, id, one, { title: '改名' }));
  committed(await update(who, id, one, { type_fields: { board_level: 'P1' } }));
  // Unpausing takes the Owner's words in the same write, and they stay on the task.
  rejected(await update(who, id, one, { type_fields: { board_pause: null } }, ownerSays), 'board_unpause_words_required');
  rejected(await update(who, id, one, { type_fields: { board_pause: null, board_unpause: { words: ' ' } } }, ownerSays),
    'board_field_invalid');
  rejected(await update(who, id, one, { type_fields: { board_unpause: { words: '解除' } } }, ownerSays),
    'board_unpause_not_unpausing');
  rejected(await update(who, id, one, { type_fields: { board_pause: null, board_unpause: { words: '解除' } } }),
    'board_pause_owner_only');
  assert.deepEqual((await typeFields(one)).board_pause, { note: '停' });
  committed(await update(who, id, one, { type_fields: { board_pause: null, board_unpause: { words: '解除' } } }, ownerSays));
  assert.equal((await typeFields(one)).board_pause, undefined);
  assert.deepEqual((await typeFields(one)).board_unpause, { words: '解除' });
  // Words from an earlier unpause do not serve a later one.
  // Nothing but an unpause changes or removes them.
  rejected(await update(who, id, one, { type_fields: { board_unpause: null } }), 'board_unpause_not_unpausing');
  rejected(await update(who, id, one, { type_fields: { execution_bucket: 'now' }, relations: {} }, { field_mode: 'replace' }),
    'board_unpause_not_unpausing');
  assert.deepEqual((await typeFields(one)).board_unpause, { words: '解除' });
  // A new pause drops them, even when the writer sends them back, so they never serve a later unpause.
  committed(await update(who, id, one, { type_fields: { board_pause: { note: '又停' }, board_unpause: { words: '解除' } } },
    ownerSays));
  assert.equal((await typeFields(one)).board_unpause, undefined);
  rejected(await update(who, id, one, { type_fields: { board_pause: null } }, ownerSays), 'board_unpause_words_required');
});

// ---- follow-ups of the review of the previous step (PLAN §12) ----
test('(a) unknown 绑定没有活占住或活认领时不算开着的 PR', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '空绑定');
  await pull(one, 'unknown');
  assert.equal((await boardTask(id, one)).state, 'todo');
  const answer = assigned(await take(who, id));
  assert.deepEqual([answer.task.id, answer.task.kind, answer.task.pull_requests], [one, 'new', undefined],
    JSON.stringify(answer));
});

test('(b) 3 件上限：fix_pr 占住按在做计', async () => {
  const who = await agent();
  const id = await project();
  for (let n = 0; n < 3; n += 1) {
    const one = await task(id, `红 PR ${n}`);
    await pull(one);
    assert.equal((await boardTask(id, one)).state, 'todo');
    await hold(who, id, one);
  }
  await task(id, '第四件');
  none(await take(who, id), 'session_limit');
});

test('(b) 3 件上限：只有 unknown 绑定的占住按在做计；开着真 PR 的不计', async () => {
  const who = await agent();
  const id = await project();
  const held = [];
  for (let n = 0; n < 3; n += 1) {
    const one = await task(id, `unknown ${n}`);
    await hold(who, id, one);
    await pull(one, 'unknown');
    assert.equal((await boardTask(id, one)).state, 'merging');
    held.push(one);
  }
  const spare = await task(id, '第四件');
  none(await take(who, id), 'session_limit');
  await pull(held[0], 'active');
  assert.equal((await boardTask(id, held[0])).state, 'merging');
  assert.equal(assigned(await take(who, id)).task.id, spare);
});

test('(b) 3 件上限：别的项目里等 Owner 的占住不计', async () => {
  const who = await agent();
  const there = await project();
  const here = await project();
  for (let n = 0; n < 3; n += 1) {
    const one = await task(there, `等 ${n}`);
    await hold(who, there, one);
    await ownerRequest(who, one);
    assert.equal((await boardTask(there, one)).state, 'waiting_owner');
  }
  const free = await task(here, '这边');
  assert.equal(assigned(await take(who, here)).task.id, free);
});

test('(c) 旧任务行 lifecycle_status 为空按看板推导，不当已关', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '旧行');
  await admin.query(`update public.whimwren_memories set record_schema_version=null,lifecycle_status=null,status='backlog'
    where id=$1`, [one]);
  assert.equal((await boardTask(id, one)).state, 'todo');
  await hold(who, id, one);
  await admin.query('update public.whimwren_memories set title=$2 where id=$1', [one, '旧行改名']);
  assert.equal((await open(one)).length, 1, JSON.stringify(await occupancies(one)));
});

test('(d) 领活不在用户锁里调用整份 restore；规矩与 restore 的索引一致', async () => {
  const who = await agent();
  const id = await project();
  await task(id, '规矩一');
  await task(id, '规矩二');
  for (const [scope, title] of [[`project:${id}`, '项目规矩'], ['global', '全局规矩']]) {
    await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,record_type,scope,project_id,type_fields,
      relations,lifecycle_status,status,record_schema_version,canonical_scope,source_refs,authority,confidence_reason,content_hash)
      values($1,$2,$3,repeat('很长的规则。',60),'decision',$4,$5,'{"constraint":true}'::jsonb,'{}','active','active',1,$6,'{}',
      'user_explicit','fixture',repeat('0',64))`,
    [uuid(), owner, title, scope === 'global' ? 'global' : 'project', scope === 'global' ? null : id, scope]);
  }
  const whole = (await gateway.query('select public.whimwren_mcp_restore($1,$2::jsonb) result', [who.token,
    JSON.stringify({ context_key: `project:${id}`, constraint_view: 'index', event_limit: 1, event_budget_bytes: 4096 })])).rows[0].result;
  assert.ok(whole.active_constraints.length >= 2, JSON.stringify(whole.active_constraints));
  const restore = (await admin.query(`select pg_get_functiondef(p.oid) def from pg_proc p
    where p.pronamespace='public'::regnamespace and p.proname='whimwren_mcp_restore'`)).rows;
  assert.equal(restore.length, 1);
  await admin.query(restore[0].def.replace(/AS \$function\$[\s\S]*\$function\$/,
    () => `AS $function$ begin raise exception 'restore_called'; end $function$`));
  try {
    const answer = assigned(await take(who, id));
    assert.equal(answer.rules.status, 'ok', JSON.stringify(answer.rules));
    assert.deepEqual(answer.rules.active_constraints, whole.active_constraints);
  } finally { await admin.query(restore[0].def); }
});

test('(e) 看板读取：入参不过不续期；拿不到用户锁就跳过续期，不等待', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '续期');
  const occupancy = await hold(who, id, one);
  await age(occupancy, '3600 seconds');
  const read = (input, client = second) => client.query('select public.whimwren_board_read_v1($1,$2::jsonb) result',
    [who.token, JSON.stringify({ project_id: id, session_ref: 'session-a', ...input })]).then(r => r.rows[0].result);
  const bad = await read({ limit: 0 }).then(answer => answer.status, error => error.message);
  assert.notEqual(bad, 'ok');
  about(await secondsLeft(occupancy), 3600);
  const holder = await connect();
  await second.query(`set statement_timeout='5s'`);
  try {
    for (const key of ['whimwren-work-claim:', 'whimwren-currentness-user:']) {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock(hashtextextended($1,0))', [key + owner]);
      try { assert.equal((await read({})).status, 'ok', key); } finally { await holder.query('rollback'); }
      about(await secondsLeft(occupancy), 3600);
    }
  } finally { await second.query('reset statement_timeout'); }
  assert.equal((await read({})).status, 'ok');
  about(await secondsLeft(occupancy), 7200);
});

test('(h) 关单：拿别的项目的任务 id 关单，不带出占住信息', async () => {
  const holderAgent = await agent();
  const here = await project();
  const there = await project();
  const theirs = await task(there, '别的项目');
  await hold(holderAgent, there, theirs, { holder_label: '不可见' });
  const outsider = await agent(['context:read', 'context:write'], [`project:${here}`]);
  const answer = await mutate(outsider, await closing(here, theirs)).catch(error => ({ status: 'error', message: error.message }));
  assert.notEqual(answer.status, 'committed');
  assert.equal(answer.occupancies, undefined, JSON.stringify(answer));
  assert.ok(!JSON.stringify(answer).includes('不可见'), JSON.stringify(answer));
});

test('(i) 任务改归别的项目后，点名领取结束旧占住再按现项目领取', async () => {
  const who = await agent();
  const from = await project();
  const to = await project();
  const one = await task(from, '搬家');
  const old = await hold(who, from, one);
  await admin.query(`update public.whimwren_memories set project_id=$2::uuid,canonical_scope='project:'||$2::uuid where id=$1`, [one, to]);
  const answer = assigned(await take(who, to, { task_id: one }));
  assert.notEqual(answer.occupancy.id, old);
  const rows = await occupancies(one);
  assert.deepEqual(rows.map(row => [row.project_id, row.end_reason]), [[from, 'transferred'], [to, null]]);
});

test('(j) 开关关时 board_states 不算 kind', async () => {
  const id = await project({ live: false });
  const one = await task(id, '关着');
  await pull(one);
  const kinds = async () => (await admin.query('select kind from whimwren_private.board_states_v1($1,$2)', [owner, id])).rows;
  assert.deepEqual(await kinds(), [{ kind: null }]);
  await setLive(id, true);
  assert.deepEqual(await kinds(), [{ kind: 'fix_pr' }]);
});

// ---- (g) ----
test('打开开关前已成功的写入：打开后同一请求重放得到原回执，新请求照样被拒', async () => {
  const who = await agent();
  const id = await project({ live: false });
  const closed = await closing(id, await task(id, '关单'), { mutation: {} });
  const paused = await task(id, '暂停', { fields: { board_pause: { note: '搁置' } } });
  const unpause = { operation: 'update', id: paused, record_type: 'task', record_schema_version: 1, scope: `project:${id}`,
    idempotency_key: uuid(), base_version: 1, authority: 'observed', confidence_reason: 'fixture',
    mutation: { type_fields: { board_pause: null } } };
  unpause.base_version = Number((await admin.query('select version from public.whimwren_memories where id=$1',
    [paused])).rows[0].version);
  const first = [committed(await mutate(who, closed)), committed(await mutate(who, unpause))];
  // Paused again since: without the receipt the replay would now read as an Agent lifting the pause.
  committed(await update(who, id, paused, { type_fields: { board_pause: { note: '又停' } } }));
  await setLive(id, true);
  const again = [await mutate(who, closed), await mutate(who, unpause)];
  for (const n of [0, 1]) {
    assert.notEqual(again[n].status, 'rejected', JSON.stringify(again[n]));
    assert.equal(again[n].receipt_id, first[n].receipt_id);
    assert.ok(first[n].receipt_id);
  }
  // The old key opens the door for the old request only: other words under it are refused and write nothing.
  const kept = async () => (await admin.query('select version,type_fields from public.whimwren_memories where id=$1', [paused])).rows[0];
  const before = await kept();
  const reused = await mutate(who, { ...unpause, mutation: { type_fields: { board_level: 'P9' } } });
  assert.equal(reused.error_code, 'IDEMPOTENCY_KEY_CONFLICT', JSON.stringify(reused));
  assert.deepEqual(await kept(), before);
  assert.deepEqual(before.type_fields.board_pause, { note: '又停' });
  rejected(await mutate(who, await closing(id, await task(id, '新关单'), { mutation: {} })), 'task_close_summary_required');
  rejected(await update(who, id, paused, { type_fields: { board_pause: { note: '再停' } } }), 'board_pause_owner_only');
});

test('(g) 移交函数：确认前占住不动，新会话确认后占住跟着走', async () => {
  const from = await agent();
  const to = await agent();
  const id = await project();
  const one = await task(id, '移交');
  await admin.query('select whimwren_private.work_claim_confirm_policy_set_v1(true,$1::uuid[])', [`{${from.id},${to.id}}`]);
  try {
    await hold(from, id, one);
    const issued = committed(await claimAs(from, id, one));
    const ack = (who, extra) => call('whimwren_work_renew_v1', who, { scope: `project:${id}`, action: 'ack_key',
      claim_id: issued.claim.claim_id, ...extra });
    committed(await ack(from, { lease_key: issued.lease_key }));
    const page = await native('whimwren_work_claim_handover_confirmation_issue_v1', { claim_id: issued.claim.claim_id });
    assert.equal(page.status, 'issued', JSON.stringify(page));
    const moved = committed(await native('whimwren_work_claim_handover_v1',
      { confirmation_token: page.confirmation_token, view_digest: page.view_digest }));
    assert.equal((await open(one))[0].binding_id, from.id);
    committed(await ack(to, { lease_key: moved.lease_key, holder_label: '新机', holder_session_ref: 'session-new' }));
    const rows = await open(one);
    assert.deepEqual(rows.map(row => [row.binding_id, row.session_ref, row.holder_label]), [[to.id, 'session-new', '新机']]);
  } finally {
    await admin.query('select whimwren_private.work_claim_confirm_policy_set_v1(false,$1::uuid[])', [`{${from.id},${to.id}}`]);
  }
});

test('(g) 占住触发器出错时原操作仍成功', async () => {
  const who = await agent();
  const id = await project();
  const claimed = await task(id, '认领时坏');
  const closedTask = await task(id, '关单时坏');
  await hold(who, id, claimed);
  await hold(who, id, closedTask);
  await admin.query(`create function public.test_occupancy_boom() returns trigger language plpgsql as
    $$begin raise exception 'boom'; end$$;
    create trigger test_occupancy_boom before update on whimwren_private.task_occupancies_v1
      for each row execute function public.test_occupancy_boom()`);
  try {
    committed(await claimAs(who, id, claimed));
    committed(await mutate(who, await closing(id, closedTask)));
    await ownerRequest(who, claimed);
    await admin.query(`update whimwren_private.owner_requests_v1 set status='rejected' where task_id=$1`, [claimed]);
  } finally {
    await admin.query(`drop trigger test_occupancy_boom on whimwren_private.task_occupancies_v1;
      drop function public.test_occupancy_boom()`);
  }
  assert.equal((await open(closedTask)).length, 1, 'the side job failed, the close did not');
});

test('(g) 别的用户拿不到、也确认不了本用户的占住', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '跨用户');
  const mine = assigned(await take(who, id));
  const stranger = uuid();
  await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'other@example.invalid',now())`, [stranger]);
  const theirProject = uuid();
  const them = await connect();
  await them.query('set role authenticated');
  await them.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
    [stranger, JSON.stringify({ sub: stranger, role: 'authenticated', session_id: 'sess-other', aal: 'aal1',
      amr: [{ method: 'password', timestamp: (await admin.query('select floor(extract(epoch from clock_timestamp()))::int at')).rows[0].at }] })]);
  const input = { operation: 'create', project_schema_version: 2, canonical_project_id: theirProject, idempotency_key: uuid(),
    mutation: { name: 'Stranger project', progress_status: 'active' } };
  committed((await them.query('select public.whimwren_user_project_mutate_v2($1::jsonb,$2) result',
    [JSON.stringify(input), crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex')])).rows[0].result);
  await admin.query('insert into whimwren_private.task_board_policy_v1(project_id,user_id,live) values($1,$2,true)',
    [theirProject, stranger]);
  const token = hash();
  await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','stranger',$2,'{context:read,context:write}','{*}')`, [stranger, token]);
  rejected(await take({ token }, theirProject, { ack_occupancy_id: mine.occupancy.id }), 'occupancy_not_found');
  rejected(await take({ token }, theirProject, { release_occupancy_id: mine.occupancy.id }), 'occupancy_not_found');
  rejected(await take({ token }, id, { ack_occupancy_id: mine.occupancy.id }), 'project_not_found');
  const [row] = await open(one);
  assert.deepEqual([row.id, row.confirmed_at], [mine.occupancy.id, null]);
});

test('(g) 开关关：认领、接手、关单、记录写入的返回和报错与上一步一致', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project({ live: false });
  const one = await task(id, '关着认领', { fields: { board_pause: { note: '暂停' } } });
  const first = committed(await claimAs(who, id, one));
  assert.equal(first.claim.task_id, one);
  assert.deepEqual(await occupancies(one), []);
  rejected(await claimAs(other, id, one), 'work_claim_conflict');
  await admin.query(`update whimwren_private.work_claims_v1 set issued_at=issued_at-interval '2 hours',expires_at=issued_at-interval '1 hour'
    where claim_id=$1`, [first.claim.claim_id]);
  committed(await takeover(other, id, first.claim.claim_id));
  committed(await update(who, id, one, { type_fields: { board_level: 'P9', board_lane: 3, board_waiting: 'x',
    board_progress: '', board_pause: { note: '' } } }));
  committed(await update(who, id, one, { type_fields: { board_pause: null } }));
  committed(await create(who, id, { board_pause: 'x', board_level: 'high' }));
  committed(await mutate(who, await closing(id, await task(id, '无说明'), { mutation: {} })));
});

test('交接：认领结束或租约缩短后，占住不再挂到原来的远期时刻', async () => {
  const who = await agent();
  const id = await project();
  const pin = claimId => admin.query(`update whimwren_private.work_claims_v1
    set expires_at=clock_timestamp()+interval '23 hours' where claim_id=$1`, [claimId]);
  // Released while pinned far out.
  const one = await task(id, '交接甲');
  const held = await hold(who, id, one);
  const first = committed(await claimAs(who, id, one));
  await pin(first.claim.claim_id);
  about(await secondsLeft(held), 23 * 3600);
  committed(await releaseClaim(who, id, first.claim));
  about(await secondsLeft(held), 7200);
  // Shortened while still live, as the end of a pull request does.
  const two = await task(id, '交接乙');
  const kept = await hold(who, id, two);
  const second = committed(await claimAs(who, id, two));
  await pin(second.claim.claim_id);
  await admin.query(`update whimwren_private.work_claims_v1 set expires_at=clock_timestamp()+interval '3 hours'
    where claim_id=$1`, [second.claim.claim_id]);
  about(await secondsLeft(kept), 3 * 3600);
  // Moved to another session and shortened in one statement, as a reconnect does.
  const three = await task(id, '交接丙');
  await hold(who, id, three);
  const third = committed(await claimAs(who, id, three));
  await pin(third.claim.claim_id);
  await admin.query(`update whimwren_private.work_claims_v1
    set holder_session_ref='moved-session',expires_at=clock_timestamp()+interval '1 hour' where claim_id=$1`,
  [third.claim.claim_id]);
  const moved = await open(three);
  assert.deepEqual(moved.map(row => row.session_ref), ['moved-session']);
  about(await secondsLeft(moved[0].id), 7200);
});

test('交接：看板页没有认领时写出谁占着', async () => {
  const who = await agent();
  const id = await project();
  const one = await task(id, '只占住');
  await hold(who, id, one, { holder_label: '占着的会话' });
  const board = await native('whimwren_project_board_v1', { project_id: id });
  const owners = JSON.stringify(board).match(/"owner":\{"label":"[^"]*"/g) ?? [];
  assert.deepEqual(owners, ['"owner":{"label":"占着的会话（占着，还没认领）"'], JSON.stringify(board));
});
