// whimwren_work_next (migration *_work_next_v1.sql, Task 503ec706, PLAN-503ec706-step3 §3-§5): taking the next task
// with an occupancy, on a real database with real connections. Time never passes here: rows are moved into the past.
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
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-work-next-'));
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

// ---- tests ----
test('权限：新函数只给两个网关角色，新表开行级安全且谁都读不到', async () => {
  const signature = 'public.whimwren_work_next_v1(text,jsonb)';
  for (const role of ['anon', 'authenticated', 'service_role', 'authenticator', 'whimwren_worker_gateway']) {
    const { allowed } = (await admin.query("select has_function_privilege($1,$2,'EXECUTE') allowed", [role, signature])).rows[0];
    assert.equal(allowed, role === 'whimwren_worker_gateway', role);
  }
  for (const table of ['task_board_policy_v1', 'task_occupancies_v1']) {
    const { rls } = (await admin.query('select relrowsecurity rls from pg_class where oid=$1::regclass',
      [`whimwren_private.${table}`])).rows[0];
    assert.equal(rls, true, table);
    await assert.rejects(() => gateway.query(`select 1 from whimwren_private.${table}`), /permission denied/, table);
  }
  const { rows } = await admin.query(`select p.oid::regprocedure::text f from pg_proc p join pg_roles r on not r.rolsuper
    and r.rolname !~ '^pg_' and has_function_privilege(r.oid,p.oid,'EXECUTE')
    where p.pronamespace='whimwren_private'::regnamespace and (p.proname like '%occupanc%' or p.proname like 'board\\_%'
      or p.proname like 'work\\_next%') and has_schema_privilege(r.oid,p.pronamespace,'USAGE')`);
  assert.deepEqual(rows, []);
});

test('开关默认关：领下一件拒 work_next_not_open；不落占住行，看板照旧', async () => {
  const who = await agent();
  const id = await project({ live: false });
  const plain = await task(id, '关着', { fields: { board_level: 'P0', board_pause: { note: '暂停' } } });
  const before = await readBoard(id);
  assert.deepEqual([before.tasks[0].state, before.tasks[0].level], ['todo', undefined], '关着时不读新字段');
  rejected(await take(who, id), 'work_next_not_open');
  rejected(await take(who, id, { task_id: plain }), 'work_next_not_open');
  assert.deepEqual(await occupancies(plain), []);
  assert.deepEqual(await readBoard(id), before);
  // Claims and closes go on as before.
  await claim(who, plain, { lifetime: '-1 second' });
  const closed = await mutate(who, await closing(id, plain));
  assert.equal(closed.status, 'committed', JSON.stringify(closed));
});

test('领到一件：任务、原因、占住、规则索引、下一步；同会话未确认时再领给回同一件', async () => {
  const who = await agent();
  const id = await project();
  const first = await task(id, '第一件', { fields: { board_level: 'P1', board_progress: '做了一半' } });
  await task(id, '第二件', { fields: { board_level: 'P2' } });
  const rule = uuid();
  await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,record_type,scope,project_id,type_fields,relations,
    lifecycle_status,status,record_schema_version,canonical_scope,source_refs,authority,confidence_reason,content_hash)
    values($1,$2,'规则甲',repeat('很长的规则。',60),'decision','project',$3,'{"constraint":true}'::jsonb,'{}','active','active',1,
    'project:'||$3::uuid,'{}','user_explicit','fixture',repeat('0',64))`, [rule, owner, id]);
  const answer = assigned(await take(who, id, { holder_label: '甲机' }));
  assert.deepEqual([answer.task.id, answer.task.title, answer.task.kind, answer.task.level, answer.task.progress],
    [first, '第一件', 'new', 'P1', '做了一半']);
  assert.equal(typeof answer.task.version, 'number');
  assert.ok(answer.why && answer.next_step);
  assert.ok(answer.occupancy.id && answer.occupancy.expires_at && answer.occupancy.confirm_by);
  about(await secondsLeft(answer.occupancy.id), 300);
  assert.equal(answer.rules.status, 'ok', JSON.stringify(answer.rules));
  const entry = answer.rules.active_constraints.find(item => item.id === rule);
  assert.ok(entry, JSON.stringify(answer.rules));
  assert.deepEqual(Object.keys(entry).sort(), ['id', 'scope', 'summary', 'summary_is_full_text', 'title', 'updated_at', 'version']);
  assert.equal(entry.summary_is_full_text, false);
  const onBoard = await boardTask(id, first);
  assert.deepEqual([onBoard.state, onBoard.holder], ['in_progress', '甲机']);
  const again = await take(who, id);
  assert.deepEqual([again.outcome, again.task.id, again.occupancy.id], ['unconfirmed', first, answer.occupancy.id]);
});

test('两个真实连接同时领：拿到不同的任务；只有一件时一个拿到一个落空', async () => {
  for (const count of [2, 1]) {
    const id = await project();
    for (let n = 0; n < count; n += 1) await task(id, `并发 ${n}`);
    const who = [await agent(), await agent()];
    const holder = await connect();
    const pids = await Promise.all([gateway, second].map(async client =>
      (await client.query('select pg_backend_pid() pid')).rows[0].pid));
    await holder.query('begin');
    await holder.query('select whimwren_private.work_claim_lock($1)', [owner]);
    const pending = [take(who[0], id, { session_ref: 'one' }, gateway), take(who[1], id, { session_ref: 'two' }, second)];
    await until(async () => (await admin.query(`select count(*)::int n from pg_stat_activity
      where pid=any($1) and wait_event_type='Lock'`, [pids])).rows[0].n === 2, 'both callers waiting on the claim lock');
    await holder.query('commit');
    const answers = await Promise.all(pending);
    assert.deepEqual(answers.map(answer => answer.outcome).sort(), count === 2 ? ['assigned', 'assigned'] : ['assigned', 'none'],
      JSON.stringify(answers));
    if (count === 2) assert.notEqual(answers[0].task.id, answers[1].task.id);
  }
});

test('确认：300 秒内不确认回待做；确认后租期 7200 秒', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const only = await task(id, '唯一');
  const first = assigned(await take(who, id));
  none(await take(other, id, { session_ref: 'session-b' }));
  await age(first.occupancy.id, '301 seconds');
  assert.equal((await boardTask(id, only)).state, 'todo');
  const taken = assigned(await take(other, id, { session_ref: 'session-b' }));
  assert.deepEqual([taken.task.id, taken.task.kind], [only, 'new']);
  assert.equal((await occupancies(only))[0].end_reason, 'unconfirmed');
  rejected(await take(who, id, { ack_occupancy_id: first.occupancy.id }), 'occupancy_lapsed');
  rejected(await take(who, id, { ack_occupancy_id: taken.occupancy.id }), 'occupancy_not_found');
  const acked = await take(other, id, { session_ref: 'session-b', ack_occupancy_id: taken.occupancy.id });
  assert.deepEqual([acked.status, acked.outcome, acked.occupancy.id], ['ok', 'acknowledged', taken.occupancy.id]);
  about(await secondsLeft(taken.occupancy.id), 7200);
});

test('幂等键：重放给回同一占住，换内容拒，失效后回 lapsed；没活不落行', async () => {
  const who = await agent();
  const id = await project();
  const only = await task(id, '幂等');
  const input = { project_id: id, session_ref: 'session-a', idempotency_key: uuid() };
  const first = assigned(await next(who, input));
  const replay = assigned(await next(who, input));
  assert.deepEqual([replay.occupancy.id, replay.task.id], [first.occupancy.id, only]);
  assert.equal((await occupancies(only)).length, 1);
  rejected(await next(who, { ...input, session_ref: 'session-z' }), 'idempotency_conflict');
  await age(first.occupancy.id, '301 seconds');
  const lapsed = await next(who, input);
  assert.deepEqual([lapsed.status, lapsed.outcome, lapsed.occupancy.id], ['ok', 'lapsed', first.occupancy.id]);
  const empty = await project();
  const nothing = { project_id: empty, session_ref: 'session-a', idempotency_key: uuid() };
  none(await next(who, nothing));
  const later = await task(empty, '后来');
  assert.equal(assigned(await next(who, nothing)).task.id, later);
});

test('租期过了别人能领（接手记 resume）；没过领不到；放手立即回待做', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const only = await task(id, '接手');
  const first = await hold(who, id, only);
  await age(first, '7100 seconds');
  none(await take(other, id, { session_ref: 'session-b' }));
  await age(first, '200 seconds');
  const taken = assigned(await take(other, id, { session_ref: 'session-b' }));
  assert.deepEqual([taken.task.id, taken.task.kind], [only, 'resume']);
  rejected(await take(who, id, { release_occupancy_id: taken.occupancy.id }), 'occupancy_not_found');
  for (let n = 0; n < 2; n += 1) {
    const released = await take(other, id, { session_ref: 'session-b', release_occupancy_id: taken.occupancy.id });
    assert.deepEqual([released.status, released.outcome], ['ok', 'released'], JSON.stringify(released));
  }
  assert.equal((await boardTask(id, only)).state, 'todo');
});

test('续期：带 session_ref 领下一件续该会话；读看板只续同连接同会话；record_mutate 续占住方', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const one = await task(id, '续一');
  const two = await task(id, '续二');
  const a = await hold(who, id, one);
  const b = await hold(who, id, two);
  await age(a, '3600 seconds');
  await age(b, '3600 seconds');
  const read = (token, session_ref) => gateway.query('select public.whimwren_board_read_v1($1,$2::jsonb) result',
    [token, JSON.stringify({ project_id: id, session_ref })]);
  await read(other.token, 'session-a');
  await read(who.token, 'session-b');
  about(await secondsLeft(a), 3600);
  await read(who.token, 'session-a');
  about(await secondsLeft(a), 7200);
  about(await secondsLeft(b), 7200);
  await age(a, '3600 seconds');
  await age(b, '3600 seconds');
  await take(who, id);
  about(await secondsLeft(a), 7200);
  about(await secondsLeft(b), 7200);
  await age(a, '3600 seconds');
  await age(b, '3600 seconds');
  const update = async by => mutate(by, { operation: 'update', id: one, record_type: 'task', record_schema_version: 1,
    base_version: Number((await admin.query('select version from public.whimwren_memories where id=$1', [one])).rows[0].version),
    scope: `project:${id}`, idempotency_key: uuid(), authority: 'observed', confidence_reason: 'fixture', mutation: { title: `续一 ${uuid()}` } });
  const byOther = await update(other);
  assert.equal(byOther.status, 'committed', JSON.stringify(byOther));
  about(await secondsLeft(a), 3600);
  const byHolder = await update(who);
  assert.equal(byHolder.status, 'committed', JSON.stringify(byHolder));
  about(await secondsLeft(a), 7200);
  about(await secondsLeft(b), 3600);
});

test('认领：同会话认领即确认，占住不短于认领；别的会话认领不动它；移交确认后占住跟着走', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const one = await task(id, '认领');
  const answer = assigned(await take(who, id));
  const elsewhere = await claim(who, one, { session: 'session-b' });
  assert.equal((await open(one))[0].confirmed_at, null);
  // A task has one live claim: that one goes before the holder claims it.
  await admin.query('delete from whimwren_private.work_claims_v1 where claim_id=$1', [elsewhere]);
  const claimId = await claim(who, one, { lifetime: '3 hours' });
  assert.ok((await open(one))[0].confirmed_at);
  about(await secondsLeft(answer.occupancy.id), 10800);
  await admin.query(`update whimwren_private.work_claims_v1 set expires_at=clock_timestamp()+interval '5 hours' where claim_id=$1`, [claimId]);
  about(await secondsLeft(answer.occupancy.id), 18000);
  await admin.query(`update whimwren_private.work_claims_v1 set holder_binding_id=$2,holder_session_ref='session-c',holder_label='丙机'
    where claim_id=$1`, [claimId, other.id]);
  const [moved] = await open(one);
  assert.deepEqual([moved.binding_id, moved.session_ref, moved.holder_label], [other.id, 'session-c', '丙机']);
});

test('等你：占住过期仍显示等你、不回待做、清理跳过；解除后顺延 2 小时', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const one = await task(id, '等回话');
  const two = await task(id, '等批准');
  const a = await hold(who, id, one);
  const b = await hold(who, id, two);
  await fields(one, { board_waiting: { on: 'owner', note: '等你' } });
  const request = await ownerRequest(who, two);
  await age(a, '3 hours');
  await age(b, '3 hours');
  await admin.query(`update whimwren_private.owner_requests_v1 set created_at=created_at-interval '3 hours' where id=$1`, [request]);
  none(await take(other, id, { session_ref: 'session-b' }));
  assert.deepEqual([(await boardTask(id, one)).state, (await boardTask(id, two)).state], ['waiting_owner', 'waiting_owner']);
  assert.deepEqual([(await open(one)).length, (await open(two)).length], [1, 1]);
  await fields(one, {});
  await admin.query(`update whimwren_private.owner_requests_v1 set status='rejected',decided_at=clock_timestamp() where id=$1`, [request]);
  about(await secondsLeft(a), 7200);
  about(await secondsLeft(b), 7200);
  assert.deepEqual([(await boardTask(id, one)).state, (await boardTask(id, two)).state], ['in_progress', 'in_progress']);
});

test('等你：请求自己过期也算解除，从过期时刻起还有 2 小时', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const one = await task(id, '请求过期');
  const a = await hold(who, id, one);
  const request = await ownerRequest(who, one);
  await age(a, '3 hours');
  await admin.query(`update whimwren_private.owner_requests_v1 set created_at=created_at-interval '3 hours',
    expires_at=clock_timestamp()-interval '1 hour' where id=$1`, [request]);
  assert.equal((await boardTask(id, one)).state, 'in_progress');
  none(await take(other, id, { session_ref: 'session-b' }));
  await admin.query(`update whimwren_private.owner_requests_v1 set expires_at=clock_timestamp()-interval '121 minutes' where id=$1`, [request]);
  assert.equal(assigned(await take(other, id, { session_ref: 'session-b' })).task.id, one);
});

test('红 PR 与顺序：Owner 优先级先，接手 PR 和收尾先于新任务，再按分区、级别、挡别人、登记时间', async () => {
  const who = await agent();
  const id = await project();
  const t = {};
  t.laterP0 = await task(id, 'laterP0', { fields: { board_lane: 'later', board_level: 'P0' } });
  t.toolP0 = await task(id, 'toolP0', { fields: { board_lane: 'tool', board_level: 'P0' } });
  t.queueP2 = await task(id, 'queueP2', { fields: { board_lane: 'queue', board_level: 'P2' } });
  t.blocker = await task(id, 'blocker', { fields: { board_lane: 'queue', board_level: 'P1' } });
  t.queueP1 = await task(id, 'queueP1', { fields: { board_lane: 'queue', board_level: 'P1' } });
  t.waits = await task(id, 'waits', { depends_on: [t.blocker] });
  t.external = await task(id, 'external', { fields: { board_waiting: { on: 'external', note: '等外部' } } });
  t.paused = await task(id, 'paused', { fields: { board_pause: { note: '搁置' } } });
  t.asks = await task(id, 'asks', { fields: { board_waiting: { on: 'owner', note: '等你' } } });
  t.merging = await task(id, 'merging');
  t.red = await task(id, 'red');
  t.phantom = await task(id, 'phantom');
  t.merged = await task(id, 'merged');
  t.owner = await task(id, 'owner', { priority: 3, fields: { board_lane: 'later' } });
  await claim(who, t.merging);
  await pull(t.merging);
  await pull(t.red);
  // The claim lapsed with the pull request never reported by CI, so the number may be wrong: with nobody holding the task
  // it counts as having no pull request (PLAN §12 a) and is resumed in its ordinary place, never as fix_pr.
  await claim(who, t.phantom, { lifetime: '-1 hour' });
  await pull(t.phantom, 'unknown');
  await claim(who, t.merged, { lifetime: '-1 hour' });
  await pull(t.merged, 'merged');
  const board = Object.fromEntries((await readBoard(id, { limit: 50 })).tasks.map(entry => [entry.title, entry.state]));
  assert.deepEqual(board, { laterP0: 'todo', toolP0: 'todo', queueP2: 'todo', blocker: 'todo', queueP1: 'todo',
    waits: 'waiting_dependency', external: 'waiting_dependency', paused: 'paused', asks: 'waiting_owner', merging: 'merging',
    red: 'todo', phantom: 'todo', merged: 'todo', owner: 'todo' });
  const order = [];
  const kinds = {};
  let phantomPulls = null;
  for (let n = 0; n < 20; n += 1) {
    const answer = await take(who, id, { session_ref: `order-${n}` });
    if (answer.outcome === 'none') break;
    assigned(answer);
    order.push(answer.task.title);
    kinds[answer.task.title] = answer.task.kind;
    if (answer.task.title === 'phantom') phantomPulls = answer.task.pull_requests;
    if (answer.task.title === 'red') assert.deepEqual(answer.task.pull_requests.map(p => p.status), ['active']);
  }
  assert.deepEqual(order, ['owner', 'red', 'merged', 'blocker', 'queueP1', 'queueP2', 'laterP0', 'toolP0', 'phantom']);
  assert.deepEqual(kinds, { owner: 'new', red: 'fix_pr', phantom: 'resume', merged: 'close_out', blocker: 'new', queueP1: 'new',
    queueP2: 'new', laterP0: 'new', toolP0: 'new' });
  assert.equal(phantomPulls, undefined);
  // Held by an occupancy, the open pull request is being worked on: it waits to merge again.
  assert.equal((await boardTask(id, t.red)).state, 'merging');
  assert.equal((await boardTask(id, t.phantom)).state, 'merging');
});

test('上限：每会话 3 件在做后落空，点名不受限；每连接 60 个活占住', async () => {
  const who = await agent();
  const id = await project();
  const tasks = [];
  for (let n = 0; n < 62; n += 1) tasks.push(await task(id, `上限 ${n}`));
  for (let n = 0; n < 3; n += 1) await hold(who, id, tasks[n]);
  none(await take(who, id), 'session_limit');
  assert.equal(assigned(await take(who, id, { session_ref: 'session-b' })).task.id, tasks[3]);
  for (let n = 4; n < 59; n += 1) await hold(who, id, tasks[n]);
  assigned(await take(who, id, { task_id: tasks[60] }));
  // 3 + 1 + 55 + 1 are live now.
  rejected(await take(who, id, { task_id: tasks[61] }), 'occupancy_limit');
});

test('点名：关了、暂停、别人认领或占住的都拒；Owner 点名且无活认领时转移并记回执', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const done = await task(id, '完成', { status: 'completed' });
  const paused = await task(id, '暂停', { fields: { board_pause: { note: '搁置' } } });
  const claimed = await task(id, '别人认领');
  const held = await task(id, '别人占住');
  await claim(other, claimed, { session: 'session-b' });
  await hold(other, id, held, { session_ref: 'session-b' });
  rejected(await take(who, id, { task_id: done }), 'task_closed');
  rejected(await take(who, id, { task_id: paused }), 'task_paused');
  rejected(await take(who, id, { task_id: uuid() }), 'task_not_found');
  rejected(await take(who, id, { task_id: claimed }), 'work_held');
  rejected(await take(who, id, { task_id: claimed, owner_named: true }), 'work_held');
  rejected(await take(who, id, { task_id: held }), 'work_held');
  const moved = assigned(await take(who, id, { task_id: held, owner_named: true }));
  const rows = await occupancies(held);
  assert.deepEqual(rows.map(row => row.end_reason), ['transferred', null]);
  assert.equal(rows[1].id, moved.occupancy.id);
  const { n } = (await admin.query(`select count(*)::int n from public.whimwren_audit_receipts
    where operation='task_occupancy_transfer' and object_id=$1`, [rows[0].id])).rows[0];
  assert.equal(n, 1);
});

test('关单：别的连接关被占住的任务被拒，占住方关单结束占住，Owner 取消不受限', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const one = await task(id, '关单');
  const two = await task(id, '取消');
  await hold(who, id, one);
  await hold(who, id, two);
  const refused = await mutate(other, await closing(id, one));
  rejected(refused, 'task_close_open_work');
  assert.equal(refused.occupancies.length, 1, JSON.stringify(refused));
  assert.ok(refused.next_step);
  const mine = await mutate(who, await closing(id, one));
  assert.equal(mine.status, 'committed', JSON.stringify(mine));
  assert.deepEqual((await occupancies(one)).map(row => row.end_reason), ['task_closed']);
  const cancelled = await mutate(other, await closing(id, two,
    { lifecycle_status: 'cancelled', authority: 'user_explicit', user_confirmed: true }));
  assert.equal(cancelled.status, 'committed', JSON.stringify(cancelled));
  assert.deepEqual((await occupancies(two)).map(row => row.end_reason), ['task_closed']);
});

test('开过又关：占住不再影响看板和关单', async () => {
  const who = await agent();
  const other = await agent();
  const id = await project();
  const one = await task(id, '又关');
  await hold(who, id, one);
  await setLive(id, false);
  assert.equal((await boardTask(id, one)).state, 'todo');
  assert.equal((await boardTask(id, one)).holder, undefined);
  const closed = await mutate(other, await closing(id, one));
  assert.equal(closed.status, 'committed', JSON.stringify(closed));
});

test('输入与权限：缺字段、多字段、没有写权限、别的项目都拒', async () => {
  const who = await agent();
  const id = await project();
  const base = { project_id: id, session_ref: 'session-a', idempotency_key: uuid() };
  for (const input of [{ ...base, session_ref: undefined }, { ...base, idempotency_key: undefined }, { ...base, idempotency_key: 'short' },
    { ...base, extra: 1 }, { ...base, owner_named: true }, { ...base, task_id: 'x' },
    { ...base, release_occupancy_id: uuid(), task_id: uuid() }, { ...base, ack_occupancy_id: 'x' }]) {
    const answer = await next(who, input);
    rejected(answer, 'invalid_input');
  }
  await assert.rejects(() => next(who, { session_ref: 'a', idempotency_key: uuid() }), /invalid_input/);
  const reader = await agent(['context:read']);
  await assert.rejects(() => take(reader, id), /binding_not_authorized/);
  const elsewhere = await agent(['context:write'], [`project:${uuid()}`]);
  await assert.rejects(() => take(elsewhere, id), /binding_not_authorized/);
  rejected(await take(who, uuid()), 'project_not_found');
  // A connection without the read scope still gets its task; it is told that the rules were not read.
  const writer = await agent(['context:write']);
  await task(id, '只写');
  assert.equal(assigned(await take(writer, id)).rules.status, 'unread');
});
