// Project overview and task board, first read-only version (migration
// 20261223130000, Task 3f060b53): two signed-in Owner reads, one display
// setting, and the backfill that marks the three known test projects.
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
import { setWorkerGatewayCaller, workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationName = '20261223130000_project_board_read_v1.sql';
const TEST_PROJECTS = ['ea9ae94b-64e2-4322-9fa5-a16096c0da8d', '9511821b-81c9-47a7-9424-11d5db75390e',
  '9866df63-46a5-44e7-815c-3e99773bd8f4'];
const PUBLIC = ['whimwren_project_overview_v1', 'whimwren_project_board_v1', 'whimwren_project_listing_set_v1'];
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const human = (sub, timestamp, extra = {}) => ({ sub, role: 'authenticated', session_id: 'sess-owner', aal: 'aal1',
  amr: [{ method: 'password', timestamp }], ...extra });

const owner = uuid();
const stranger = uuid();
const ids = { main: uuid(), empty: uuid(), dismissed: uuid(), merged: uuid(), archived: uuid(), foreign: uuid() };
const task = {};
const clients = [];
let server, directory, admin, me, other;

async function connect() {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  return client;
}
async function signIn(sub, extra) {
  const client = await connect();
  const { at } = (await client.query('select floor(extract(epoch from clock_timestamp()))::int at')).rows[0];
  await client.query('set role authenticated');
  await client.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
    [sub, JSON.stringify(human(sub, at, extra))]);
  return client;
}
const call = async (client, name, input) =>
  (await client.query(`select public.${name}($1::jsonb) result`, [JSON.stringify(input)])).rows[0].result;
const overview = (client = me) => call(client, 'whimwren_project_overview_v1', {});
const board = (project_id, extra = {}, client = me) => call(client, 'whimwren_project_board_v1', { project_id, ...extra });
const card = async id => (await overview()).projects.find(project => project.id === id);
const column = (value, key) => value.columns.find(entry => entry.key === key);
const titles = (value, key) => column(value, key).tasks.map(entry => entry.title);

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-project-board-'));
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
  const names = (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
  assert.ok(names.includes(migrationName), `${migrationName} is missing`);
  const apply = async name => {
    try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
    catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
  };
  for (const name of names.filter(name => name < migrationName)) await apply(name);
  await allowRawTestBindings(admin);
  await admin.query(`insert into auth.users(id,email,email_confirmed_at)
    values($1,'board@example.invalid',now()),($2,'board-other@example.invalid',now())`, [owner, stranger]);
  me = await signIn(owner);
  other = await signIn(stranger);

  const project = async (client, id, name) => {
    const input = { operation: 'create', project_schema_version: 2, canonical_project_id: id, idempotency_key: uuid(),
      mutation: { name, progress_status: 'active' } };
    const result = (await client.query('select public.whimwren_user_project_mutate_v2($1::jsonb,$2) result',
      [JSON.stringify(input), crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex')])).rows[0].result;
    assert.equal(result.status, 'committed', JSON.stringify(result));
  };
  for (const [key, id] of Object.entries(ids)) {
    await project(key === 'foreign' ? other : me, id, `Project ${key}`);
  }
  for (const [index, id] of TEST_PROJECTS.entries()) await project(me, id, `Known test ${index}`);

  // The migration under test, then everything after it.
  for (const name of names.filter(name => name >= migrationName)) await apply(name);

  const tokens = { host: hash(), foreign: hash() };
  const bindings = {};
  for (const [name, user] of [['host', owner], ['foreign', stranger]]) {
    bindings[name] = (await admin.query(`insert into public.whimwren_agent_bindings
      (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic',$2,$3,$4,$5) returning id`,
    [user, `${name}-agent`, tokens[name], ['context:read', 'context:write'], ['*']])).rows[0].id;
  }
  const gateway = await connect();
  await setWorkerGatewayCaller(gateway);
  const mutate = async (who, input) => {
    const result = await workerGatewayRpc(gateway, 'whimwren_record_mutate', tokens[who], { record_type: 'task',
      record_schema_version: 1, idempotency_key: uuid(), authority: 'user_explicit', user_confirmed: true,
      confidence_reason: 'project board fixture', ...input });
    assert.equal(result.status, 'committed', JSON.stringify(result));
    return result;
  };
  const create = async (title, projectId, bucket, who = 'host') => (await mutate(who, { operation: 'create',
    lifecycle_status: 'active', scope: `project:${projectId}`, source_refs: [], source_unavailable_reason: null,
    mutation: { title, content: title, type_fields: { execution_bucket: bucket }, relations: {} } })).target_refs[0].id;
  const close = (id, status) => mutate('host', { operation: 'close', id, base_version: 1, scope: `project:${ids.main}`,
    lifecycle_status: status, mutation: { closure_summary: 'fixture' } });

  for (const [key, bucket] of [['claimed', 'now'], ['expired', 'now'], ['blocked', 'blocked'], ['next', 'next'],
    ['later', 'later'], ['unsorted', 'later'], ['done', 'next'], ['cancelled', 'now'], ['archived', 'now'],
    ['superseded', 'now'], ['absorbed', 'now']]) {
    task[key] = await create(`Task ${key}`, ids.main, bucket);
  }
  await close(task.done, 'completed');
  await close(task.cancelled, 'cancelled');
  await admin.query(`update public.whimwren_memories set type_fields=type_fields-'execution_bucket' where id=$1`, [task.unsorted]);
  await admin.query('update public.whimwren_memories set archived_at=clock_timestamp() where id=$1', [task.archived]);
  await admin.query('update public.whimwren_memories set supersedes_id=$2 where id=$1', [task.blocked, task.superseded]);
  await admin.query('update public.whimwren_memories set merged_into_record_id=$2 where id=$1', [task.absorbed, task.next]);
  task.foreign = await create('Foreign task', ids.foreign, 'now', 'foreign');

  await call(me, 'whimwren_priority_custom_set_v1', { record_id: task.expired, priority: 60, base_version: 0 });

  const claim = async (taskId, offset, label) => admin.query(`insert into whimwren_private.work_claims_v1(claim_id,user_id,
    task_id,context_key,holder_binding_id,write_set,fence,issued_at,expires_at,hard_deadline_at,status,idempotency_key,holder_label)
    values($1,$2,$3,'global',$4,array['work/fixture/**'],1,clock_timestamp()-interval '1 day',
      clock_timestamp()+$5::interval,clock_timestamp()+interval '1 day','ACTIVE',$6,$7)`,
  [uuid(), owner, taskId, bindings.host, offset, `fixture-claim-${uuid()}`, label]);
  await claim(task.claimed, '1 hour', '看板页 · 台式机');
  await claim(task.expired, '-1 hour', '过期的占用');

  const request = async ({ user = owner, binding = bindings.host, taskId = null, bundle = null, context = 'global',
    status = 'pending', lifetime = '1 hour' } = {}) => admin.query(`with receipt as (
      insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
      values($1,$2,$3,'owner_request_create','owner_request','fixture',1,'{}'::jsonb) returning id)
    insert into whimwren_private.owner_requests_v1(user_id,binding_id,idempotency_key,action,resources,task_id,bundle_id,status,
      created_at,expires_at,receipt_id)
    select $1,$2,'fixture-'||gen_random_uuid(),'work_claim.extra_claims',array['record:'||gen_random_uuid()],$4,$5,$6,
      clock_timestamp()-interval '2 hours',clock_timestamp()+$7::interval,receipt.id from receipt`,
  [user, binding, context, taskId, bundle, status, lifetime]);
  const bundle = uuid();
  await request({ taskId: task.blocked, bundle });
  await request({ taskId: task.blocked, bundle });
  await request({ context: `project:${ids.main}` });
  await request({ taskId: task.next, status: 'rejected' });
  await request({ taskId: task.next, lifetime: '-1 hour' });
  await request();
  await request({ user: stranger, binding: bindings.foreign, taskId: task.foreign });

  await admin.query('update public.whimwren_projects set dismissed_at=now() where id=$1', [ids.dismissed]);
  await admin.query('update public.whimwren_projects set merged_into_project_id=$2 where id=$1', [ids.merged, ids.main]);
});

after(async () => {
  await Promise.allSettled(clients.map(client => client.end()));
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

test('overview lists only the caller\'s projects and counts', async () => {
  const value = await overview();
  assert.equal(value.status, 'ok');
  assert.deepEqual(value.projects.map(project => project.id).sort(),
    [ids.main, ids.empty, ids.archived, ...TEST_PROJECTS].sort());
  const main = value.projects.find(project => project.id === ids.main);
  assert.deepEqual([main.name, main.progress_status, main.listing, main.view], ['Project main', 'active', 'normal', 'generic']);
  assert.ok(!Number.isNaN(Date.parse(main.updated_at)));
  assert.deepEqual(value.projects.filter(project => project.listing === 'test').map(project => project.id).sort(),
    [...TEST_PROJECTS].sort());
  assert.deepEqual(value.projects.find(project => project.id === ids.empty).counts,
    { in_progress: 0, blocked: 0, owner_waiting: 0 });
  assert.deepEqual((await overview(other)).projects.map(project => project.id), [ids.foreign]);
});

test('other user, anon and delegated OAuth are refused', async () => {
  const inputs = [{}, { project_id: ids.main }, { project_id: ids.main, listing: 'test' }];
  const delegated = await signIn(owner, { client_id: 'delegated-app' });
  const anon = await connect();
  await anon.query('set role anon');
  for (const [index, name] of PUBLIC.entries()) {
    await assert.rejects(() => call(delegated, name, inputs[index]), /direct_human_session_required/, name);
    await assert.rejects(() => call(anon, name, inputs[index]), /permission denied/, name);
    const acl = (await admin.query(`select has_function_privilege('anon',$1,'EXECUTE') anon,
      has_function_privilege('service_role',$1,'EXECUTE') service,
      has_function_privilege('whimwren_worker_gateway',$1,'EXECUTE') gateway,
      has_function_privilege('authenticated',$1,'EXECUTE') authenticated`, [`public.${name}(jsonb)`])).rows[0];
    assert.deepEqual(acl, { anon: false, service: false, gateway: false, authenticated: true }, name);
    // Owner resolution reads the account FOR SHARE, so the API must not run these read-only (stable).
    assert.equal((await admin.query('select provolatile from pg_proc where oid=$1::regprocedure',
      [`public.${name}(jsonb)`])).rows[0].provolatile, 'v', name);
  }
});

test('the old names are gone and the overview keeps its default argument', async () => {
  for (const name of PUBLIC) {
    const old = `public.${name.replace('whimwren_', 'clued_')}(jsonb)`;
    assert.equal((await admin.query('select to_regprocedure($1) found', [old])).rows[0].found, null, old);
  }
  assert.equal((await me.query('select public.whimwren_project_overview_v1() result')).rows[0].result.status, 'ok');
});

test('foreign project id is indistinguishable from a random id', async () => {
  const random = uuid();
  const refused = { status: 'rejected', error_code: 'project_not_found' };
  for (const id of [ids.foreign, random, 'not-a-uuid']) {
    assert.deepEqual(await board(id), refused, id);
    assert.deepEqual(await call(me, 'whimwren_project_listing_set_v1', { project_id: id, listing: 'test' }), refused, id);
  }
  for (const extra of [{ column: 'nope' }, { offset: -1 }, { limit: 0 }, { limit: 201 }, { other: 1 }]) {
    await assert.rejects(() => board(ids.main, extra), /invalid_input/, JSON.stringify(extra));
  }
});

test('dismissed is hidden and merged reports moved', async () => {
  const listed = (await overview()).projects.map(project => project.id);
  assert.ok(!listed.includes(ids.dismissed) && !listed.includes(ids.merged));
  assert.deepEqual(await board(ids.dismissed), { status: 'rejected', error_code: 'project_not_found' });
  assert.deepEqual(await board(ids.merged), { status: 'moved', project_id: ids.main });
  assert.deepEqual(await board(ids.merged, {}, other), { status: 'rejected', error_code: 'project_not_found' });
});

test('counts follow execution bucket and exclude closed tasks', async () => {
  const value = await board(ids.main);
  assert.equal(value.status, 'ok');
  assert.deepEqual(value.project, { id: ids.main, name: 'Project main', progress_status: 'active' });
  assert.equal(value.view, 'generic');
  assert.deepEqual(value.columns.map(entry => entry.key),
    ['in_progress', 'blocked', 'next', 'later', 'unsorted', 'completed']);
  assert.deepEqual(titles(value, 'in_progress'), ['Task expired', 'Task claimed']);
  assert.equal(column(value, 'in_progress').tasks[0].priority, 60);
  for (const key of ['blocked', 'next', 'later', 'unsorted']) assert.deepEqual(titles(value, key), [`Task ${key}`]);
  assert.deepEqual([column(value, 'completed').total, column(value, 'completed').tasks], [1, []]);
  const completed = await board(ids.main, { column: 'completed' });
  assert.deepEqual(completed.columns.map(entry => entry.key), ['completed']);
  assert.deepEqual(titles(completed, 'completed'), ['Task done']);
  const empty = await board(ids.empty);
  assert.deepEqual(empty.columns.map(entry => [entry.key, entry.total]),
    [['in_progress', 0], ['blocked', 0], ['next', 0], ['later', 0], ['completed', 0]]);
});

test('column totals equal card counts', async () => {
  const value = await board(ids.main);
  const { counts } = await card(ids.main);
  assert.deepEqual([counts.in_progress, counts.blocked],
    [column(value, 'in_progress').total, column(value, 'blocked').total]);
});

test('live claim names the owner and expired claim does not', async () => {
  const byTitle = new Map(column(await board(ids.main), 'in_progress').tasks.map(entry => [entry.title, entry]));
  assert.deepEqual(byTitle.get('Task claimed').owner, { label: '看板页 · 台式机' });
  assert.equal(byTitle.get('Task expired').owner, null);
});

test('copy claims of one task make one row that names every holder once', async () => {
  const binding = (await admin.query('select id from public.whimwren_agent_bindings where user_id=$1 limit 1', [owner])).rows[0].id;
  const claims = [];
  for (const [index, label] of ['乙 · 副本', '甲 · 副本', '乙 · 副本'].entries()) {
    claims.push(uuid());
    await admin.query(`insert into whimwren_private.work_claims_v1(claim_id,user_id,task_id,context_key,holder_binding_id,write_set,
      fence,issued_at,expires_at,hard_deadline_at,status,idempotency_key,holder_label,copy_index)
      values($1,$2,$3,'global',$4,array['work/fixture/**'],1,clock_timestamp(),clock_timestamp()+interval '1 hour',
        clock_timestamp()+interval '1 day','ACTIVE',$5,$6,$7)`,
    [claims[index], owner, task.next, binding, `fixture-copy-${uuid()}`, label, index + 1]);
  }
  try {
    const next = column(await board(ids.main), 'next');
    assert.deepEqual([next.total, next.tasks.map(entry => entry.title)], [1, ['Task next']]);
    // Distinct names in code point order (U+4E59 before U+7532).
    assert.deepEqual(next.tasks[0].owner, { label: '乙 · 副本、甲 · 副本' });
  } finally {
    await admin.query('delete from whimwren_private.work_claims_v1 where claim_id=any($1)', [claims]);
  }
});

test('owner requests count pending only, by bundle, with unassigned remainder', async () => {
  const value = await overview();
  assert.equal(value.projects.find(project => project.id === ids.main).counts.owner_waiting, 2);
  assert.equal(value.unassigned_owner_requests, 1);
  const tasks = await board(ids.main);
  assert.equal(column(tasks, 'blocked').tasks[0].owner_waiting, true);
  assert.equal(column(tasks, 'next').tasks[0].owner_waiting, false);
});

test('columns page past fifty without loss or repeat', async () => {
  await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,record_type,scope,project_id,type_fields,lifecycle_status,status)
    select gen_random_uuid(),$1,'Bulk '||n,'bulk','task','project',$2,'{"execution_bucket":"later"}'::jsonb,'active','active'
      from generate_series(1,60) n`, [owner, ids.archived]);
  const first = column(await board(ids.archived), 'later');
  assert.deepEqual([first.total, first.tasks.length], [60, 50]);
  const rest = await board(ids.archived, { column: 'later', offset: 50 });
  assert.deepEqual(rest.columns.map(entry => entry.key), ['later']);
  assert.deepEqual([rest.columns[0].total, rest.columns[0].tasks.length], [60, 10]);
  assert.equal(new Set([...first.tasks, ...rest.columns[0].tasks].map(entry => entry.id)).size, 60);
});

test('listing defaults without a row and only the owner can set it', async () => {
  assert.equal((await card(ids.empty)).listing, 'normal');
  const set = listing => call(me, 'whimwren_project_listing_set_v1', { project_id: ids.empty, listing });
  assert.deepEqual(await set('test'), { status: 'ok', project_id: ids.empty, listing: 'test', version: 1 });
  assert.equal((await card(ids.empty)).listing, 'test');
  assert.deepEqual(await set('normal'), { status: 'ok', project_id: ids.empty, listing: 'normal', version: 2 });
  assert.equal((await card(ids.empty)).listing, 'normal');
  await assert.rejects(() => set('hidden'), /invalid_input/);
  assert.deepEqual(await call(other, 'whimwren_project_listing_set_v1', { project_id: ids.empty, listing: 'test' }),
    { status: 'rejected', error_code: 'project_not_found' });
  assert.equal((await card(ids.empty)).listing, 'normal');
});

test('board table is not directly readable', async () => {
  const anon = await connect();
  await anon.query('set role anon');
  for (const client of [me, anon]) {
    await assert.rejects(() => client.query('select * from whimwren_private.project_boards_v1'), /permission denied/);
  }
  assert.equal((await admin.query(`select relrowsecurity from pg_class
    where oid='whimwren_private.project_boards_v1'::regclass`)).rows[0].relrowsecurity, true);
});

test('a paused task shows why, and after unpausing shows the words that did it', async () => {
  const set = fields => admin.query(`update public.whimwren_memories
    set type_fields=(type_fields-'board_pause'-'board_unpause')||$2::jsonb where id=$1`, [task.next, JSON.stringify(fields)]);
  const row = async () => column(await board(ids.main), 'next').tasks.find(entry => entry.id === task.next);
  await set({ board_pause: { note: '等决定' }, board_unpause: { words: '上一次的话' } });
  assert.equal((await row()).pause_note, '等决定');
  assert.equal('unpause_words' in await row(), false);
  const listed = async () => (await board(ids.main)).pauses.find(entry => entry.id === task.next);
  assert.deepEqual(Object.keys(await listed()).sort(), ['id', 'pause_note', 'title']);
  await set({ board_unpause: { words: '解除吧' } });
  assert.equal((await row()).unpause_words, '解除吧');
  assert.equal('pause_note' in await row(), false);
  assert.equal((await listed()).unpause_words, '解除吧');
  await set({});
  assert.equal(await listed(), undefined);
});
