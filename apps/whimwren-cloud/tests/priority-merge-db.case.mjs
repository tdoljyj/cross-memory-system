// One priority order for every project (migration *_priority_merge_v1.sql, Task 5d8b72fa, plan v13). The migration
// ships with its switch off; these tests read the off state first, then turn it on in the test database.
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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let server, directory, admin;

// Writes go through the real mutation path; p_agent false is the Owner's own session.
const HELPERS = `
create schema pm_test;
create function pm_test.owner() returns uuid language sql as $$select '00000000-0000-4000-8000-000000000001'::uuid$$;
create table pm_test.ids(name text primary key, id uuid not null default gen_random_uuid());
create function pm_test.id(n text) returns uuid language sql as $$select id from pm_test.ids where name=n$$;
create function pm_test.signin() returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub',pm_test.owner()::text,false);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',pm_test.owner(),'role','authenticated','session_id','s','aal','aal1',
    'amr',jsonb_build_array(jsonb_build_object('method','password','timestamp',floor(extract(epoch from clock_timestamp()))::int)))::text,false);
end $$;
create function pm_test.project(n text) returns uuid language plpgsql as $$
declare i jsonb; r jsonb; p uuid:=gen_random_uuid();
begin
  perform pm_test.signin();
  i:=jsonb_build_object('operation','create','project_schema_version',2,'canonical_project_id',p,'idempotency_key',gen_random_uuid(),
    'mutation',jsonb_build_object('name',n,'progress_status','active'));
  r:=public.whimwren_user_project_mutate_v2(i,encode(sha256(convert_to(i::text,'UTF8')),'hex'));
  if r->>'status'<>'committed' then raise exception '%',r; end if;
  insert into pm_test.ids values(n,p);
  return p;
end $$;
create function pm_test.agent() returns uuid language plpgsql as $$
declare v uuid;
begin
  insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
  values(pm_test.owner(),'synthetic','a',encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),'{context:read,context:write}','{*}') returning id into v;
  insert into pm_test.ids values('agent',v); return v;
end $$;
-- write through the real mutation path; p_agent false = the Owner's own session
create function pm_test.write(p_name text, p_project text, p_fields jsonb, p_agent boolean default true, p_extra jsonb default '{}', p_mode text default null)
returns text language plpgsql as $$
declare i jsonb; r jsonb; t uuid:=pm_test.id(p_name); m public.whimwren_memories; s text;
begin
  s:=case when p_project is null then 'global' else 'project:'||pm_test.id(p_project) end;
  if t is null then
    i:=jsonb_build_object('operation','create','record_type','task','record_schema_version',1,'lifecycle_status','active','scope',s,
      'authority',case when p_agent then 'observed' else 'user_explicit' end,'confidence_reason','smoke','idempotency_key',gen_random_uuid(),
      'source_refs','[]'::jsonb,'source_unavailable_reason','smoke',
      'mutation',jsonb_build_object('title',p_name,'content',p_name,'type_fields',p_fields)||p_extra)
      ||case when p_agent then '{}'::jsonb else '{"user_confirmed":true}' end;
  else
    select * into m from public.whimwren_memories where id=t;
    i:=jsonb_build_object('operation','update','id',t,'record_type','task','record_schema_version',1,'base_version',m.version,'lifecycle_status','active',
      'scope',m.canonical_scope,'authority',case when p_agent then 'observed' else 'user_explicit' end,'confidence_reason','smoke',
      'idempotency_key',gen_random_uuid(),'mutation',jsonb_build_object('type_fields',p_fields)||p_extra)
      ||case when p_agent then '{}'::jsonb else '{"user_confirmed":true}' end
      ||case when p_mode is null then '{}'::jsonb else jsonb_build_object('field_mode',p_mode) end;
  end if;
  r:=whimwren_private.record_mutation_with_terminal_guard(pm_test.owner(),case when p_agent then pm_test.id('agent') end,i,
    encode(sha256(convert_to(i::text,'UTF8')),'hex'));
  if r->>'status'<>'committed' then return coalesce(r->>'error_code',r::text); end if;
  if t is null then
    select id into t from public.whimwren_memories where user_id=pm_test.owner() and title=p_name and record_type='task';
    insert into pm_test.ids values(p_name,t);
  end if;
  select * into m from public.whimwren_memories where id=t;
  if m.content_hash<>whimwren_private.m1_record_content_hash(m.record_type,m.canonical_scope,m.lifecycle_status,m.title,m.content,m.type_fields,m.relations,m.source_refs,m.source_unavailable_reason,m.authority,m.observed_at,m.closed_at,m.confidence,m.confidence_reason) then return 'HASH_MISMATCH'; end if;
  s:=null;
  if to_regclass('whimwren_private.priority_source_v1') is not null then
    execute 'select string_agg(left(field,11)||'':''||source||'':''||used,'' '' order by field) from whimwren_private.priority_source_v1 where task_id=$1' into s using t;
  end if;
  return 'ok '||coalesce(m.type_fields->>'board_lane','-')||'/'||coalesce(m.type_fields->>'board_level','-')||coalesce(' '||s,'');
end $$;
`;

const one = async (sql, values) => Object.values((await admin.query(sql, values)).rows[0])[0];
const write = (name, project, fields, { owner = false, relations, mode = null } = {}) =>
  one('select pm_test.write($1,$2,$3,$4,$5,$6) r', [name, project, JSON.stringify(fields), !owner,
    JSON.stringify(relations ? { relations } : {}), mode]);
const id = name => one('select pm_test.id($1) r', [name]);
const order = async () => (await admin.query(`select m.title,o.state,o.tier,o.reason
  from whimwren_private.priority_order_v1(pm_test.owner()) o
  join public.whimwren_memories m on m.id=o.id order by o.rank`)).rows;

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-priority-merge-'));
  server = newCluster({ databaseDir: directory, user: 'postgres', password: crypto.randomBytes(32).toString('hex'),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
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
  const migrations = path.join(root, 'supabase/migrations');
  for (const name of (await fs.readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
    catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
  }
  await allowRawTestBindings(admin);
  await admin.query(`insert into auth.users(id,email,email_confirmed_at)
    values('00000000-0000-4000-8000-000000000001','priority-merge@example.invalid',now())`);
  await admin.query(HELPERS);
  await admin.query(`select pm_test.project('plain'), pm_test.project('other'), pm_test.agent()`);
});

after(async () => {
  await admin?.end().catch(() => {});
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

test('with the switch off nothing is enforced, recorded or ordered', async () => {
  assert.equal(await write('off-blocked', 'plain', { execution_bucket: 'blocked' }), 'ok -/-');
  assert.equal(await write('off-p0', 'plain', { execution_bucket: 'later', board_level: 'P0' }), 'ok -/P0');
  assert.deepEqual(await order(), []);
});

test('new tasks get a tier and a level, and the write rules hold', async () => {
  await admin.query('update whimwren_private.priority_merge_flag_v1 set live=true');
  assert.match(await write('a', 'plain', { execution_bucket: 'later' }), /^ok later\/P2 /);
  assert.equal(await write('p0', 'plain', { execution_bucket: 'now', board_level: 'P0' }), 'priority_p0_requires_owner_words');
  assert.match(await write('p0', 'plain', { execution_bucket: 'now', board_level: 'P0',
    board_priority_words: { words: '这个最急' } }), /^ok queue\/P0 /);
  assert.equal(await write('b', 'plain', { execution_bucket: 'blocked' }), 'blocked_reason_required');
  assert.equal(await write('a', 'plain', { board_level: 'P1' }), 'priority_reason_required');
  assert.match(await write('a', 'plain', { board_level: 'P1', board_priority_reason: '挡着发布' }), /^ok later\/P1 /);
  assert.equal(await write('a', 'plain', { board_level: 'P3', board_priority_reason: '再改' }), 'priority_locked');
  assert.match(await write('a', 'plain', { board_level: 'P3' }, { owner: true }), /^ok later\/P3 /);
  assert.equal(await write('a', 'plain', { board_level: 'P2', board_priority_reason: '改回' }), 'priority_locked');
  assert.equal(await write('a', 'plain', { execution_bucket: 'now' }, { mode: 'replace' }), 'priority_field_removed');
  assert.equal(await write('a', 'plain', { board_remaining: { x: 1 } }), 'board_remaining_invalid');
});

test('one order: what holds others goes first, and says why', async () => {
  assert.match(await write('pre', 'other', { execution_bucket: 'later' }), /^ok later\/P2 /);
  assert.match(await write('w', 'plain', { execution_bucket: 'now', board_level: 'P1' }), /^ok queue\/P1 /);
  const relations = { depends_on: [await id('pre')] };
  assert.equal(await write('w', 'plain', {}, { relations }), 'priority_dependency_reason_required');
  assert.match(await write('w', 'plain', { board_priority_reason: '要先做 pre' }, { relations }), /^ok queue\/P1 /);
  const rows = await order();
  // Projects are not compared by score: the order holds within one project.
  const titles = rows.map(row => row.title);
  assert.ok(titles.indexOf('p0') < titles.indexOf('a'), titles.join());
  const pre = rows.find(row => row.title === 'pre');
  assert.equal(pre.tier, 'now');
  assert.equal(pre.reason.inherited_from, '有', 'a task of another project is not named');
  assert.equal(rows.find(row => row.title === 'w').state, 'waiting_dependency');
  assert.equal(rows.find(row => row.title === 'off-blocked').reason.waiting_reason, '原因待补');
});

test('the Owner undoes a change once', async () => {
  const change = await one(`select max(id) r from whimwren_private.priority_change_v1 where field='depends_on'`);
  await admin.query('select pm_test.signin()');
  const undone = await one('select public.whimwren_priority_undo_v1($1::jsonb) r', [JSON.stringify({ change_id: change })]);
  assert.equal(undone.outcome, 'undone', JSON.stringify(undone));
  const again = await one('select public.whimwren_priority_undo_v1($1::jsonb) r', [JSON.stringify({ change_id: change })]);
  assert.equal(again.outcome, 'already_undone');
});

test('work_next hands out the top of the one order and answers why', async () => {
  const answer = await one(`select whimwren_private.work_next_v1(
    (select b from public.whimwren_agent_bindings b where b.id=pm_test.id('agent')),pm_test.id('plain'),
    '{"session_ref":"s1","idempotency_key":"priority-merge-1"}','x') r`);
  assert.equal(answer.outcome, 'assigned', JSON.stringify(answer));
  assert.equal(answer.task.title, 'p0');
  assert.equal(answer.why_order.level, 'P0');
});

test('a task that says something remains is not a close-out until another pull request merges', async () => {
  assert.match(await write('close', 'plain', { execution_bucket: 'later', board_level: 'P3' }), /^ok later\/P3 /);
  const merged = number => admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1
    (user_id,repo_id,pr_number,task_id,status) values(pm_test.owner(),'o/r',$1,pm_test.id('close'),'merged')`, [number]);
  await merged(1);
  const closeOut = async () => (await order()).find(row => row.title === 'close').reason.close_out;
  assert.equal(await closeOut(), 'merged_pull_request');
  assert.match(await write('close', 'plain', { board_remaining: { note: '还差一半' } }), /^ok later\/P3 /);
  assert.equal(await closeOut(), undefined);
  await merged(2);
  assert.equal(await closeOut(), 'merged_pull_request');
});

test('inside the close-out class a red PR ranks ahead of a green one of the same tier and score', async () => {
  await admin.query(`select pm_test.project('rank')`);
  // green-b is created first: without the red boost age alone would send it first.
  assert.match(await write('green-b', 'rank', { execution_bucket: 'later', board_level: 'P3' }), /^ok later\/P3 /);
  assert.match(await write('red-a', 'rank', { execution_bucket: 'later', board_level: 'P3' }), /^ok later\/P3 /);
  const bind = (task, pr) => admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1
    (user_id,repo_id,pr_number,task_id,status) values(pm_test.owner(),'o/r',$1,pm_test.id($2),'merged')`, [pr, task]);
  await bind('green-b', 102);
  await bind('red-a', 101);
  const redRow = () => admin.query(`insert into whimwren_private.red_pr_states_v1
    (user_id,repo_id,pr_number,head_sha,kind,reasons,task_id,claim_id,first_red_lease_version,
     holder_binding_id,holder_session_ref,context_key,draft,first_red_at,last_red_at)
    values(pm_test.owner(),'o/r',101,repeat('a',40),'fix','[]'::jsonb,pm_test.id('red-a'),gen_random_uuid(),1,
     pm_test.id('agent'),'s','project:'||pm_test.id('rank'),false,now(),now())`);
  const titles = async () => (await admin.query(`select m.title
    from whimwren_private.priority_order_v1(pm_test.owner()) o
    join public.whimwren_memories m on m.id=o.id
    where o.project_id=pm_test.id('rank') order by o.rank`)).rows.map(row => row.title);
  const closeOuts = async () => (await admin.query(`select m.title,o.reason->'close_out' AS why
    from whimwren_private.priority_order_v1(pm_test.owner()) o
    join public.whimwren_memories m on m.id=o.id
    where o.project_id=pm_test.id('rank') order by o.rank`)).rows;
  assert.deepEqual(await titles(), ['green-b', 'red-a'], 'before the red row lands, age decides');
  await redRow();
  assert.deepEqual(await titles(), ['red-a', 'green-b'], 'same tier and score: the red one is dispatched first');
  assert.deepEqual((await closeOuts()).map(row => row.why), ['merged_pull_request', 'merged_pull_request']);
  await admin.query(`delete from whimwren_private.red_pr_states_v1 where task_id=pm_test.id('red-a')`);
  assert.deepEqual(await titles(), ['green-b', 'red-a'], 'a cleared red restores the order');
});

test('a custom board places its rows first; the rest follows the default board', async () => {
  await admin.query(`select pm_test.project('board')`);
  const names = ['q1', 'q2', 'l1', 'u0', 'need'];
  for (const name of names) {
    assert.match(await write(name, 'board', { execution_bucket: 'later', board_level: name === 'u0' ? 'P1' : 'P3' }), /^ok later/);
  }
  assert.match(await write('q1', 'board', { board_priority_reason: '要先做 need' },
    { relations: { depends_on: [await id('need')] } }), /^ok later/);
  await admin.query(`insert into whimwren_private.project_boards_v1(project_id,user_id,view_kind,content_version,board_state)
    values(pm_test.id('board'),pm_test.owner(),'sections',1,'open')`);
  const table = async rows => {
    let body = '| 顺序 | 级 | 事项 | 编号 |\n| :-: | :-: | --- | --- |\n';
    for (const [n, name] of rows.entries()) body += `| ${n + 1} | 🔴 | 事 | ${(await id(name)).slice(0, 8)} |\n`;
    return body;
  };
  for (const [key, position, rows] of [['queue', 1, ['q1', 'q2']], ['later', 2, ['l1']]]) {
    await admin.query(`insert into whimwren_private.project_board_sections_v1
      (project_id,section_key,position,emoji,title,body,locked,whole_file,version,updated_by)
      values(pm_test.id('board'),$1,$2,'',$1,$3,false,false,1,'t')`, [key, position, await table(rows)]);
  }
  const board = async () => (await admin.query(`select m.title,o.reason,o.dispatch_rank
    from whimwren_private.priority_order_v1(pm_test.owner()) o join public.whimwren_memories m on m.id=o.id
    where o.project_id=pm_test.id('board') order by o.rank`)).rows;
  const dispatched = rows => rows.filter(row => row.dispatch_rank !== null)
    .sort((a, b) => a.dispatch_rank - b.dispatch_rank).map(row => row.title);

  let rows = await board();
  assert.deepEqual(rows.map(row => row.title), ['q1', 'q2', 'u0', 'need', 'l1'], 'rows, then unplaced, then listed only');
  // The prerequisite of the first row is dispatched first although it sits further down.
  assert.deepEqual(dispatched(rows), ['need', 'q2', 'u0']);
  assert.equal(rows.find(row => row.title === 'q1').reason.do_first, await id('need'));
  assert.equal(rows.find(row => row.title === 'need').reason.pulled_for, await id('q1'));
  assert.equal(rows.find(row => row.title === 'l1').reason.not_dispatched, true);

  await admin.query(`insert into whimwren_private.project_board_rule_v1(project_id,dispatch_unplaced)
    values(pm_test.id('board'),false)`);
  assert.deepEqual(dispatched(await board()), ['q2']);

  // Only the next dispatch order is shown, numbered inside the project.
  assert.equal((await board()).find(row => row.title === 'q2').reason.dispatch, 1);

  // A later table without an id column places nothing, whatever its cells hold.
  await admin.query(`update whimwren_private.project_board_sections_v1 set body=body||E'\n| a | b | c | 来源 |\n| - | - | - | - |\n| 1 | 2 | 3 | '||$1||' |\n'
    where project_id=pm_test.id('board') and section_key='queue'`, [(await id('u0')).slice(0, 8)]);
  assert.equal((await board()).find(row => row.title === 'u0').reason.column, undefined);

  // Focus moves no row: a listed-only prerequisite of the focused Task stays where it is.
  await admin.query(`update whimwren_private.project_board_sections_v1 set body=$1
    where project_id=pm_test.id('board') and section_key='later'`, [await table(['need'])]);
  await admin.query(`insert into whimwren_private.mtpe_owner_focus(user_id,record_id,source_record_version)
    select user_id,id,version from public.whimwren_memories where id=$1`, [await id('q1')]);
  rows = await board();
  assert.equal(rows.at(-1).title, 'need', 'the listed-only row stays at the end');
  assert.equal(rows.at(-1).dispatch_rank, null);

  await admin.query(`delete from whimwren_private.mtpe_owner_focus`);
  await admin.query(`update whimwren_private.project_board_sections_v1 set body=$1
    where project_id=pm_test.id('board') and section_key='later'`, [await table(['l1'])]);
  await admin.query(`update whimwren_private.project_board_rule_v1 set ordering='default'`);
  rows = await board();
  assert.deepEqual(rows.map(row => row.title).slice(0, 2), ['u0', 'need']);
  assert.equal(rows[0].reason.column, undefined);
});

// The board on the web and a connection's board write (migration *_priority_board_v1.sql, plan v14 section 9 step 2).
const rpc = async (name, input) => {
  await admin.query('select pm_test.signin()');
  return one(`select public.${name}($1::jsonb) r`, [JSON.stringify(input)]);
};
const layout = async project => rpc('whimwren_project_board_layout_v1', { project_id: await id(project) });
const change = async (project, action, extra = {}) => {
  const { content_version: version } = await layout(project);
  return rpc('whimwren_project_board_layout_set_v1', { project_id: await id(project), expected_version: version, action, ...extra });
};
const token = crypto.createHash('sha256').update('board-write').digest('hex');
const boardWrite = async input => one('select public.whimwren_board_write_v1($1,$2::jsonb) r', [token, JSON.stringify(input)]);
const titles = answer => answer.tasks.map(task => task.title);
const keys = answer => answer.columns.map(column => column.key);

test('a default board shows its two task columns, and changing one part makes it the project\'s own', async () => {
  await admin.query(`select pm_test.project('web')`);
  await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values(pm_test.owner(),'synthetic','board',$1,'{context:read,context:write}','{*}')`, [token]);
  assert.match(await write('w-now', 'web', { execution_bucket: 'now' }), /^ok queue/);
  assert.match(await write('w-one', 'web', { execution_bucket: 'later', board_level: 'P1' }), /^ok later/);
  assert.match(await write('w-three', 'web', { execution_bucket: 'later', board_level: 'P3' }), /^ok later/);

  let answer = await layout('web');
  assert.equal(answer.custom, false);
  assert.deepEqual(keys(answer), ['~now', '~later']);
  assert.deepEqual(titles(answer), ['w-now', 'w-one', 'w-three']);
  assert.deepEqual(answer.tasks.map(task => task.column), ['~now', '~later', '~later']);
  assert.deepEqual(answer.tasks.map(task => task.dispatch), [1, 2, 3]);

  // A listed-only column is not dispatched; moved to the top and dispatched again, it comes first.
  assert.equal((await change('web', 'edit', { section_key: '~later', dispatched: false })).status, 'ok');
  answer = await layout('web');
  assert.equal(answer.custom, true);
  assert.deepEqual(answer.tasks.map(task => task.dispatch), [1, null, null]);
  await change('web', 'move', { section_key: '~later', to: 0 });
  assert.deepEqual(titles(await layout('web')), ['w-now', 'w-one', 'w-three'], 'listed-only stays behind dispatched');
  await change('web', 'edit', { section_key: '~later', dispatched: true });
  assert.deepEqual(titles(await layout('web')), ['w-one', 'w-three', 'w-now']);

  await change('web', 'edit', { section_key: '~now', title: '这周', emoji: '🔥' });
  assert.deepEqual((await layout('web')).columns.find(c => c.key === '~now').title, '这周');
  await change('web', 'remove', { section_key: '~now' });
  answer = await layout('web');
  assert.deepEqual(keys(answer), ['~later']);
  assert.deepEqual(answer.tasks.map(task => task.column), ['~later', '~later', '~later']);
  await change('web', 'undo');
  assert.deepEqual(keys(await layout('web')), ['~later', '~now']);

  await change('web', 'rules', { hidden_status: ['paused', 'paused'] });
  assert.deepEqual((await layout('web')).hidden_status, ['paused']);
  await change('web', 'restore_default');
  answer = await layout('web');
  assert.equal(answer.custom, false);
  assert.deepEqual(keys(answer), ['~now', '~later']);
});

test('added columns: rows of a task column go first, a connection adds rows and writes text', async () => {
  await change('web', 'add', { title: '排队', kind: 'tasks', dispatched: true });
  await change('web', 'add', { title: '说明', kind: 'text' });
  let answer = await layout('web');
  assert.equal(answer.board_state, 'open');
  const [queue, note] = keys(answer);
  assert.deepEqual(keys(answer).slice(2), ['~now', '~later']);
  assert.equal(answer.columns[0].dispatched, true);

  const project_id = await id('web');
  const task_id = await id('w-three');
  const add = { project_id, section_key: queue, expected_version: 1, task_id, owner_words: '把这个排进去' };
  assert.equal((await boardWrite({ ...add, expected_version: 9 })).error_code, 'version_conflict');
  assert.equal((await boardWrite({ ...add, section_key: note })).error_code, 'text_column');
  assert.deepEqual(await boardWrite(add), { status: 'ok', section_key: queue, version: 2 });
  assert.equal((await boardWrite({ ...add, expected_version: 2 })).error_code, 'task_already_placed');
  assert.deepEqual(await boardWrite({ ...add, expected_version: 2, task_id: await id('w-one') }),
    { status: 'ok', section_key: queue, version: 3 });
  answer = await layout('web');
  assert.deepEqual(titles(answer), ['w-three', 'w-one', 'w-now'], 'the order of the rows is the order');
  assert.deepEqual(answer.tasks.map(task => task.column), [queue, queue, '~now']);

  assert.equal((await boardWrite({ project_id, section_key: note, expected_version: 1, body: '先看这里' })).status, 'ok');
  assert.equal((await boardWrite({ project_id, section_key: queue, expected_version: 3, body: 'x' })).error_code, 'task_column');
  await rpc('whimwren_project_board_section_set_v1',
    { project_id, section_key: note, locked: true, expected_version: 2 });
  assert.equal((await boardWrite({ project_id, section_key: note, expected_version: 3, body: 'y' })).error_code,
    'section_locked');
  assert.equal((await change('web', 'remove', { section_key: note })).error_code, 'section_locked');

  // Deleting a task column sends its tasks back to wait; undo brings the rows and their order back.
  await change('web', 'remove', { section_key: queue });
  assert.deepEqual((await layout('web')).tasks.map(task => task.column), ['~now', '~later', '~later']);
  await change('web', 'undo');
  assert.deepEqual(titles(await layout('web')), ['w-three', 'w-one', 'w-now']);

  // With the default ordering the rows place nothing.
  await change('web', 'rules', { ordering: 'default' });
  assert.deepEqual(titles(await layout('web')), ['w-now', 'w-one', 'w-three']);
  await change('web', 'rules', { ordering: 'rows' });

  assert.equal((await rpc('whimwren_project_board_layout_set_v1',
    { project_id, expected_version: 0, action: 'undo' })).error_code, 'version_conflict');
  const refused = await one(`select whimwren_private.project_board_write_v1($1,pm_test.owner(),'key','write',
    '{}'::jsonb,'{}'::jsonb) r`, [project_id]);
  assert.match(JSON.stringify(refused), /key_write_retired/);
});

test('with the switch off the web keeps its old board and nothing writes', async () => {
  await admin.query('update whimwren_private.priority_merge_flag_v1 set live=false');
  const project_id = await id('web');
  assert.deepEqual(await layout('web'), { status: 'ok', live: false });
  // The page asks for that board only when its own read says the switch is on.
  assert.equal((await rpc('whimwren_project_board_v1', { project_id })).priority_live, undefined);
  // The preview shows the order the switch would give, and leaves nothing behind.
  const preview = await rpc('whimwren_project_board_layout_v1', { project_id, preview: true });
  assert.deepEqual([preview.live, preview.preview, preview.can_undo], [false, true, false]);
  assert.deepEqual(titles(preview), ['w-three', 'w-one', 'w-now']);
  assert.deepEqual(await layout('web'), { status: 'ok', live: false });
  assert.equal((await rpc('whimwren_project_board_layout_set_v1',
    { project_id, expected_version: 0, action: 'undo' })).error_code, 'priority_not_live');
  assert.equal((await boardWrite({ project_id, section_key: 'queue', expected_version: 1, body: 'x' })).error_code,
    'priority_not_live');
  await admin.query('update whimwren_private.priority_merge_flag_v1 set live=true');
  assert.equal((await rpc('whimwren_project_board_v1', { project_id })).priority_live, true);
});

test('the switch fills what is missing, keeps what stands, and its rollback takes it back', async () => {
  await admin.query('update whimwren_private.priority_merge_flag_v1 set live=false,switched_at=null');
  assert.match(await write('sw-now', 'board', { execution_bucket: 'now' }), /^ok -\/-/);
  assert.match(await write('sw-later', 'board', { execution_bucket: 'later' }), /^ok -\/-/);
  assert.match(await write('sw-own', 'plain', { execution_bucket: 'later', board_level: 'P3' }), /^ok -\/P3/);
  // A project whose board was switched before, its text board kept read only, and a claim held then.
  await admin.query(`insert into whimwren_private.task_board_policy_v1(project_id,user_id,live,updated_at)
    values(pm_test.id('board'),pm_test.owner(),true,now()-interval '1 day')`);
  await admin.query(`update whimwren_private.project_boards_v1 set board_state='read_only' where project_id=pm_test.id('board')`);
  await admin.query(`insert into whimwren_private.work_claims_v1(user_id,task_id,context_key,holder_binding_id,
    holder_session_ref,write_set,fence,expires_at,hard_deadline_at,status,idempotency_key)
    values(pm_test.owner(),pm_test.id('sw-now'),'project:'||pm_test.id('board'),pm_test.id('agent'),'session-1','{a}',1,
      now()+interval '1 hour',now()+interval '2 hours','ACTIVE','switch-case-claim')`);
  const state = async name => one(`select jsonb_build_object('lane',m.type_fields->>'board_lane','level',m.type_fields->>'board_level',
    'source',(select jsonb_object_agg(s.field,s.source) from whimwren_private.priority_source_v1 s where s.task_id=m.id),
    'hash_ok',m.content_hash=whimwren_private.m1_record_content_hash(m.record_type,m.canonical_scope,m.lifecycle_status,m.title,
      m.content,m.type_fields,m.relations,m.source_refs,m.source_unavailable_reason,m.authority,m.observed_at,m.closed_at,m.confidence,m.confidence_reason)) r
    from public.whimwren_memories m where m.id=pm_test.id($1)`, [name]);
  const boardState = () => one(`select board_state r from whimwren_private.project_boards_v1 where project_id=pm_test.id('board')`);

  const answer = await one('select whimwren_private.priority_switch_on_v1() r');
  assert.equal(answer.outcome, 'on', JSON.stringify(answer));
  assert.deepEqual([answer.boards, answer.occupied], [1, 1], JSON.stringify(answer));
  assert.equal((await one('select whimwren_private.priority_switch_on_v1() r')).outcome, 'already_on');
  assert.deepEqual(await state('sw-now'), { lane: 'queue', level: 'P2', hash_ok: true,
    source: { board_lane: 'server_default', board_level: 'server_default' } });
  assert.equal((await state('sw-later')).lane, 'later');
  const own = await state('sw-own');
  assert.deepEqual([own.level, own.source.board_level, own.source.board_lane], ['P3', 'agent_create', 'server_default']);
  assert.equal(await boardState(), 'open');
  const unplaced = await one(`select o.dispatch_rank is null r from whimwren_private.priority_order_v1(pm_test.owner()) o
    where o.id=pm_test.id('sw-own')`);
  assert.equal(unplaced, false, 'a default board dispatches its later column');
  // The rule the switch gives one project: its later column stays listed and is not dispatched.
  await admin.query(`insert into whimwren_private.project_board_rule_v1(project_id,default_columns)
    values(pm_test.id('plain'),'{"later":{"dispatched":false}}')`);
  assert.equal(await one(`select o.dispatch_rank is null r from whimwren_private.priority_order_v1(pm_test.owner()) o
    where o.id=pm_test.id('sw-own')`), true);
  await admin.query(`delete from whimwren_private.project_board_rule_v1 where project_id=pm_test.id('plain')`);
  // A default value may be changed once by an agent; a carried one may not.
  assert.match(await write('sw-later', 'board', { board_level: 'P1', board_priority_reason: '改一次' }), /^ok later\/P1/);
  assert.equal(await write('sw-own', 'plain', { board_level: 'P1', board_priority_reason: '带过来的' }), 'priority_locked');

  await admin.query(await fs.readFile(path.join(root, 'supabase/rollback/20270102220000_priority_switch_v1.rollback.sql'), 'utf8'));
  assert.equal(await one('select whimwren_private.priority_merge_live_v1() r'), false);
  assert.deepEqual(await state('sw-now'), { lane: null, level: null, source: null, hash_ok: true });
  assert.equal((await state('sw-own')).level, 'P3');
  assert.equal((await state('sw-own')).lane, null);
  // Changed after the switch, so it stays.
  assert.equal((await state('sw-later')).level, 'P1');
  assert.equal(await boardState(), 'read_only');
});
