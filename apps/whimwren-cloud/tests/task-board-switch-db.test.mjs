// whimwren_task_board_switch_v1 (migration *_task_board_switch_v1.sql, Task 4a303e9d, PLAN-503ec706-step3 §7): the
// Owner moves one project from the board kept as text to task fields and back, on a real database.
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
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const owner = uuid();
const clients = [];
let server, directory, admin, me;

async function connect() {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  return client;
}
async function signedIn(role, extra = {}) {
  const client = await connect();
  const { at } = (await client.query('select floor(extract(epoch from clock_timestamp()))::int at')).rows[0];
  await client.query(`set role ${role}`);
  await client.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
    [role === 'anon' ? '' : owner, JSON.stringify(role === 'anon' ? { role } : { sub: owner, role,
      session_id: 'sess-owner', aal: 'aal1', amr: [{ method: 'password', timestamp: at }], ...extra })]);
  return client;
}

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-board-switch-'));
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
  await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'board-switch@example.invalid',now())`, [owner]);
  me = await signedIn('authenticated');
});

after(async () => {
  await Promise.allSettled(clients.map(client => client.end()));
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

// ---- fixtures ----
async function project() {
  const id = uuid();
  const input = { operation: 'create', project_schema_version: 2, canonical_project_id: id, idempotency_key: uuid(),
    mutation: { name: `Switch ${id.slice(0, 8)}`, progress_status: 'active' } };
  const { result } = (await me.query('select public.whimwren_user_project_mutate_v2($1::jsonb,$2) result',
    [JSON.stringify(input), crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex')])).rows[0];
  assert.equal(result.status, 'committed', JSON.stringify(result));
  return id;
}
let minute = 0;
async function task(projectId, title, { priority = 0, status = 'active', fresh = false } = {}) {
  const id = uuid();
  minute += 1;
  await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,record_type,scope,project_id,type_fields,
    relations,lifecycle_status,status,priority,created_at,record_schema_version,canonical_scope,source_refs,authority,
    confidence_reason,content_hash) values($1,$2,$3,$3,'task','project',$4,'{"execution_bucket":"next"}','{}',$5,$6,0,
    case when $8 then clock_timestamp() else timestamptz '2026-01-01'+make_interval(mins=>$7) end,
    1,'project:'||$4::uuid,'{}','observed','fixture',repeat('0',64))`,
  [id, owner, title, projectId, status, status === 'completed' ? 'done' : status, minute, fresh]);
  if (priority) await me.query('select public.whimwren_priority_custom_set_v1($1::jsonb)',
    [JSON.stringify({ record_id: id, priority, base_version: 0 })]);
  return id;
}
const short = id => id.slice(0, 8);
const row = (n, level, item, now, ids) => `| ${n} | ${level} | ${item} | Claude | ${now} | ${ids} |`;
const HEAD = '| 序 | 级 | 事项 | 谁做 | 现在 | 任务号 |\n|---|---|---|---|---|---|';
async function board(projectId, lines) {
  await admin.query(`insert into whimwren_private.project_boards_v1(project_id,user_id,view_kind,content_version,board_state)
    values($1,$2,'sections',1,'open')`, [projectId, owner]);
  let position = 0;
  for (const key of ['queue', 'later', 'tool_backlog']) {
    position += 1;
    const body = `${[HEAD, ...(lines[key] ?? [])].join('\n')}\n`;
    await admin.query(`insert into whimwren_private.project_board_sections_v1(project_id,section_key,position,emoji,title,
      body,locked,whole_file,version,updated_by) values($1,$2,$3,'',$2,$4,false,false,1,'fixture')`,
    [projectId, key, position, body]);
  }
}
async function agent() {
  const token = hash();
  const id = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','switch-agent',$2,'{context:read,context:write}','{*}') returning id`, [owner, token])).rows[0].id;
  return { token, id };
}
async function claim(who, taskId, { session = 'session-a' } = {}) {
  await admin.query(`insert into whimwren_private.work_claims_v1(claim_id,user_id,task_id,context_key,holder_binding_id,write_set,
    fence,issued_at,expires_at,hard_deadline_at,status,idempotency_key,holder_label,holder_session_ref)
    values($1,$2,$3,'global',$4,array['work/fixture/**'],1,clock_timestamp()-interval '1 day',clock_timestamp()+interval '1 hour',
      clock_timestamp()+interval '1 day','ACTIVE',$5,'认领者',$6)`,
  [uuid(), owner, taskId, who.id, `switch-claim-${uuid()}`, session]);
}
let pullNumber = 0;
const pull = (taskId, status = 'active') => admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,
  pr_number,task_id,status) values($1,'fixture/switch',$2,$3,$4)`, [owner, ++pullNumber, taskId, status]);
const call = async (input, client = me) => (await client.query(
  'select public.whimwren_task_board_switch_v1($1::jsonb) result', [JSON.stringify(input)])).rows[0].result;
const request = (projectId, direction = 'to_new', dry_run = false, key = uuid()) =>
  ({ project_id: projectId, direction, dry_run, idempotency_key: key });
const switched = async (projectId, direction = 'to_new') => {
  const answer = await call(request(projectId, direction));
  assert.equal(answer.status, 'ok', JSON.stringify(answer));
  return answer;
};
const states = async projectId => Object.fromEntries((await admin.query(
  'select id,state,own_level,section_key,now_text from whimwren_private.board_states_v1($1,$2)', [owner, projectId])).rows
  .map(entry => [entry.id, { state: entry.state, level: entry.own_level ?? 5, section: entry.section_key, now: entry.now_text || null }]));
const memory = async id => (await admin.query('select * from public.whimwren_memories where id=$1', [id])).rows[0];
const sectionBody = async (projectId, key) => (await admin.query(
  'select body from whimwren_private.project_board_sections_v1 where project_id=$1 and section_key=$2', [projectId, key])).rows[0].body;
const boardRow = async projectId => (await admin.query(
  'select * from whimwren_private.project_boards_v1 where project_id=$1', [projectId])).rows[0];
const live = async projectId => (await admin.query(
  'select whimwren_private.board_live_v1($1,$2) live', [owner, projectId])).rows[0].live;
const occupancies = async projectId => (await admin.query(
  'select * from whimwren_private.task_occupancies_v1 where project_id=$1 order by issued_at,id', [projectId])).rows;
// Everything a switch may write, so that "nothing was written" is one comparison.
const snapshot = async projectId => (await admin.query(`select jsonb_build_object(
  'tasks',(select jsonb_agg(to_jsonb(m) order by m.id) from public.whimwren_memories m where m.project_id=$1),
  'policy',(select jsonb_agg(to_jsonb(w)) from whimwren_private.task_board_policy_v1 w where w.project_id=$1),
  'occupancies',(select jsonb_agg(to_jsonb(o) order by o.id) from whimwren_private.task_occupancies_v1 o where o.project_id=$1),
  'board',(select to_jsonb(b) from whimwren_private.project_boards_v1 b where b.project_id=$1),
  'sections',(select jsonb_agg(to_jsonb(s) order by s.section_key) from whimwren_private.project_board_sections_v1 s where s.project_id=$1),
  'receipts',(select count(*) from public.whimwren_audit_receipts),
  'events',(select count(*) from public.whimwren_context_events)) result`, [projectId])).rows[0].result;

// A board with one task of every kind the text board can say something about.
async function scene() {
  const id = await project();
  const who = await agent();
  const t = {};
  for (const name of ['plain', 'paused', 'asked', 'claimed', 'merging', 'waits', 'external', 'dated', 'met', 'later', 'tool',
    'offboard']) t[name] = await task(id, name, { priority: name === 'later' ? 3 : 0 });
  t.done = await task(id, 'done', { status: 'completed' });
  await claim(who, t.claimed);
  await claim(who, t.merging, { session: 'session-b' });
  await pull(t.merging);
  await board(id, {
    queue: [row(1, '🔴', '普通', '刚登记', short(t.plain)), row(2, '🟠', '暂停', '⏸️ 先停', short(t.paused)),
      row(3, '🟡', '问你', '🙋 要你定', short(t.asked)), row(4, '🔵', '认领', '在写', short(t.claimed)),
      row(5, '', '合入', 'PR 开着', short(t.merging)), row(6, '🔴', '等前置', `⛔ 等 ${short(t.plain)}`, short(t.waits)),
      row(7, '🔴', '等外部', '⛔ 等 deadbeef 上线', short(t.external)), row(8, '🟠', '等日期', '📏 01-05 再看', short(t.dated)),
      row(9, '🟡', '前置已完', `⛔ 等 ${short(t.done)}`, short(t.met))],
    later: [row(1, '🔵', '以后', '', short(t.later))],
    tool_backlog: [row(1, '🟠', '工具', '', short(t.tool))],
  });
  return { id, who, t };
}

// ---- tests ----
test('切换函数自带 60 秒语句超时：登录角色的 8 秒不够搬完整个项目', async () => {
  const { proconfig } = (await admin.query(
    "select proconfig from pg_proc where oid = 'public.whimwren_task_board_switch_v1(jsonb)'::regprocedure")).rows[0];
  assert.ok(proconfig.includes('statement_timeout=60s'), String(proconfig));
  assert.ok(proconfig.some(entry => entry.startsWith('search_path=')), String(proconfig));
});

test('权限：只有登录的 Owner 调得动；agent 连接、匿名和网关都不行', async () => {
  const { id } = await scene();
  const signature = 'public.whimwren_task_board_switch_v1(jsonb)';
  for (const role of ['anon', 'authenticated', 'service_role', 'authenticator', 'whimwren_worker_gateway']) {
    const { allowed } = (await admin.query("select has_function_privilege($1,$2,'EXECUTE') allowed", [role, signature])).rows[0];
    assert.equal(allowed, role === 'authenticated', role);
  }
  const agentSession = await signedIn('authenticated', { client_id: 'some-agent-client' });
  const anonymous = await signedIn('anon');
  const before_ = await snapshot(id);
  await assert.rejects(() => call(request(id), agentSession),
    error => error.code === '42501' && /direct_human_session_required/.test(error.message));
  await assert.rejects(() => call(request(id), anonymous), /permission denied/);
  assert.deepEqual(await snapshot(id), before_);
  const { rows } = await admin.query(`select p.oid::regprocedure::text f from pg_proc p join pg_roles r on not r.rolsuper
    and r.rolname !~ '^pg_' and has_function_privilege(r.oid,p.oid,'EXECUTE')
    where p.pronamespace='whimwren_private'::regnamespace and p.proname like 'task\\_board\\_switch%'
      and has_schema_privilege(r.oid,p.pronamespace,'USAGE')`);
  assert.deepEqual(rows, []);
});

test('预演：给出条数和前后值，什么都不写', async () => {
  const { id, t } = await scene();
  const before_ = await snapshot(id);
  const answer = await call(request(id, 'to_new', true));
  assert.deepEqual([answer.status, answer.dry_run, answer.problems], ['ok', true, []], JSON.stringify(answer));
  assert.equal(answer.counts.tasks, 12);
  assert.equal(answer.counts.occupancies_added, 2);
  const item = answer.items.find(entry => entry.task_id === t.paused);
  assert.deepEqual([item.before.state, item.after.state, item.after.level], ['paused', 'paused', 'P1']);
  assert.equal(item.written.type_fields.board_pause.note, '⏸️ 先停');
  assert.deepEqual(await snapshot(id), before_);
  assert.equal(await live(id), false);
});

test('切换：每条任务的状态和级别与切换前逐条一致，旧看板只读，活认领补上占住，级别不进 priority', async () => {
  const { id, who, t } = await scene();
  const before_ = await states(id);
  const priorities = {};
  for (const x of Object.values(t)) priorities[x] = (await memory(x)).priority;
  const answer = await switched(id);
  assert.equal(await live(id), true);
  const now = await states(id);
  assert.deepEqual(now, before_);
  for (const [name, expected] of Object.entries({ plain: 'todo', paused: 'paused', asked: 'waiting_owner',
    claimed: 'in_progress', merging: 'merging', waits: 'waiting_dependency', external: 'waiting_dependency',
    dated: 'waiting_dependency', met: 'waiting_dependency', done: 'completed' })) assert.equal(now[t[name]].state, expected, name);
  assert.deepEqual(answer.items.filter(entry => entry.state_changed || entry.level_changed), []);
  // A prerequisite that names a task of the project becomes depends_on; anything else stays an external wait.
  assert.deepEqual((await memory(t.waits)).relations.depends_on, [t.plain]);
  assert.equal((await memory(t.waits)).type_fields.board_waiting, undefined);
  assert.equal((await memory(t.external)).type_fields.board_waiting.on, 'external');
  assert.equal((await memory(t.external)).relations.depends_on, undefined);
  assert.equal((await memory(t.dated)).type_fields.board_waiting.on, 'external');
  assert.deepEqual((await memory(t.met)).relations.depends_on, [t.done]);
  assert.equal((await memory(t.met)).type_fields.board_waiting.on, 'external');
  assert.deepEqual([(await memory(t.tool)).type_fields.board_lane, (await memory(t.later)).type_fields.board_level,
    (await memory(t.asked)).type_fields.board_waiting.on], ['tool', 'P3', 'owner']);
  for (const x of Object.values(t)) {
    assert.equal((await memory(x)).priority, priorities[x], 'priority');
    assert.equal((await memory(x)).confidence_reason, 'fixture');
  }
  assert.equal((await boardRow(id)).board_state, 'read_only');
  const held = await occupancies(id);
  assert.deepEqual(held.map(o => o.task_id).sort(), [t.claimed, t.merging].sort());
  for (const o of held) {
    assert.equal(o.binding_id, who.id);
    assert.ok(o.confirmed_at && !o.ended_at);
    assert.equal(o.kind, o.task_id === t.merging ? 'fix_pr' : 'resume');
  }
});

test('预演和确认用同一把 idempotency_key：预演不占用它，确认照常执行；不带 key 的预演被拒', async () => {
  const id = await project();
  await board(id, { queue: [row(1, '🔴', '一件事', '', short(await task(id, 'one')))] });
  const { idempotency_key: key, ...keyless } = request(id, 'to_new', true);
  await assert.rejects(() => call(keyless), /invalid_input/);
  const dry = await call(request(id, 'to_new', true, key));
  assert.deepEqual([dry.status, dry.switched], ['ok', false], JSON.stringify(dry));
  const real = await call(request(id, 'to_new', false, key));
  assert.deepEqual([real.status, real.switched, real.replayed], ['ok', true, undefined], JSON.stringify(real));
  assert.equal(await live(id), true);
});

test('旧看板没有行的老任务：切换期间设的暂停和级别，退回后写成行，再切换仍在；没动过的不追加', async () => {
  const id = await project();
  const listed = await task(id, 'listed');
  const paused = await task(id, 'unlisted paused');
  const untouched = await task(id, 'unlisted untouched');
  await board(id, { queue: [row(1, '🔴', '有行的', '', short(listed))] });
  await switched(id);
  await admin.query(`update public.whimwren_memories set type_fields=type_fields||
    '{"board_pause":{"note":"等年后"},"board_level":"P1"}'::jsonb where id=$1`, [paused]);
  await admin.query(`update public.whimwren_memories set type_fields=type_fields||'{"board_level":"P2"}'::jsonb
    where id=$1`, [listed]);
  const back = await switched(id, 'to_old');
  assert.equal(back.counts.rows_appended, 1);
  const body = await sectionBody(id, 'queue');
  assert.match(body, new RegExp(`\\| 🟠 \\| unlisted paused \\|[^\\n]*⏸️ 等年后 \\| ${short(paused)} \\|`));
  assert.ok(!body.includes(short(untouched)));
  const old = await states(id);
  assert.deepEqual([old[paused].state, old[paused].level, old[listed].level], ['paused', 1, 2]);
  await switched(id);
  const again = await states(id);
  assert.deepEqual([again[paused].state, again[paused].level, again[listed].level], ['paused', 1, 2]);
});

test('一行写了几个任务：切换期间其中一个被暂停或改了级别，退回后原来的文字还在，级别不动，来回切换不堆叠', async () => {
  const id = await project();
  const first = await task(id, 'first');
  const second = await task(id, 'second');
  const third = await task(id, 'third');
  await board(id, { queue: [row(1, '🔴', '两件一起', '先做甲再做乙', `${short(first)}、${short(second)}`),
    row(2, '🟠', '又两件', '原样', `${short(third)}、${short(second)}`),
    row(3, '🟡', '再提一次', '另一段话', short(second))] });
  await switched(id);
  await admin.query(`update public.whimwren_memories set type_fields=type_fields||
    '{"board_pause":{"note":"等年后"}}'::jsonb where id=$1`, [first]);
  await admin.query(`update public.whimwren_memories set type_fields=type_fields||'{"board_level":"P3"}'::jsonb
    where id=$1`, [third]);
  await switched(id, 'to_old');
  const body = await sectionBody(id, 'queue');
  assert.ok(body.includes('| 1 | 🔴 | 两件一起 | Claude | ⏸️ 等年后；先做甲再做乙 |'), body);
  assert.ok(body.includes('| 2 | 🟠 | 又两件 | Claude | 原样 |'), body);
  // A later row that names a task again was never read: its words and level stay.
  assert.ok(body.includes('| 3 | 🟡 | 再提一次 | Claude | 另一段话 |'), body);
  await switched(id);
  await switched(id, 'to_old');
  assert.equal(await sectionBody(id, 'queue'), body);
});

test('只写了一个任务的行：切换期间被暂停或改成等待，退回后原进度还在，来回切换不重复', async () => {
  const id = await project();
  const names = ['paused', 'asked', 'external', 'already', 'dated'];
  const t = {};
  for (const name of names) t[name] = await task(id, name);
  await board(id, { queue: [row(1, '🔴', '甲', '做到第二步', short(t.paused)), row(2, '🔴', '乙', '做到第三步', short(t.asked)),
    row(3, '🔴', '丙', `做到第四步，接口见 ${short(t.paused)}`, short(t.external)),
    row(4, '🔴', '丁', '⏸️ 早就停了', short(t.already)), row(5, '🔴', '戊', '📏 01-05 再看', short(t.dated))] });
  await switched(id);
  for (const [name, value] of [['paused', { board_pause: { note: '等年后' } }],
    ['asked', { board_waiting: { on: 'owner', note: '选一个' } }],
    ['external', { board_waiting: { on: 'external', note: '等对方' } }]]) {
    await admin.query('update public.whimwren_memories set type_fields=type_fields||$2::jsonb where id=$1',
      [t[name], JSON.stringify(value)]);
  }
  await switched(id, 'to_old');
  const body = await sectionBody(id, 'queue');
  for (const text of ['⏸️ 等年后；做到第二步', '🙋 选一个；做到第三步', `⛔ 等对方；做到第四步，接口见 ${short(t.paused)}`, '⏸️ 早就停了',
    '📏 01-05 再看']) {
    assert.ok(body.includes(`| ${text} |`), body);
  }
  await switched(id);
  const now = await states(id);
  assert.deepEqual(names.map(name => now[t[name]].state), ['paused', 'waiting_owner', 'waiting_dependency', 'paused',
    'waiting_dependency']);
  // The task named in the progress is no prerequisite: finishing it must not hand out work that waits on someone else.
  const external = (await admin.query('select type_fields,relations from public.whimwren_memories where id=$1',
    [t.external])).rows[0];
  assert.deepEqual(external.type_fields.board_waiting, { on: 'external', note: '等对方' });
  assert.deepEqual(external.relations?.depends_on ?? [], []);
  await switched(id, 'to_old');
  assert.equal(await sectionBody(id, 'queue'), body);
});

test('暂停时另有外部等待，或等待原因首尾带空白：来回切换都留着，不会提前放出去', async () => {
  const id = await project();
  const open = await task(id, 'open');
  const both = await task(id, 'both');
  const spaced = await task(id, 'spaced');
  await board(id, { queue: [row(1, '🔴', '甲', '做到第二步', short(both)),
    row(2, '🔴', '乙', `接口见 ${short(open)}`, short(spaced)), row(3, '🔴', '丙', '', short(open))] });
  await switched(id);
  const given = { [both]: { board_pause: { note: '等年后' }, board_waiting: { on: 'external', note: '等对方' } },
    [spaced]: { board_waiting: { on: 'external', note: ' 等回信\n' } } };
  for (const [one, value] of Object.entries(given)) {
    await admin.query('update public.whimwren_memories set type_fields=type_fields||$2::jsonb where id=$1',
      [one, JSON.stringify(value)]);
  }
  await switched(id, 'to_old');
  const body = await sectionBody(id, 'queue');
  for (const text of ['⏸️ 等年后；做到第二步', `⛔ 等回信；接口见 ${short(open)}`]) assert.ok(body.includes(`| ${text} |`), body);
  await switched(id);
  for (const [one, value] of Object.entries(given)) {
    const kept = (await admin.query('select type_fields,relations from public.whimwren_memories where id=$1', [one])).rows[0];
    for (const [key, reason] of Object.entries(value)) assert.deepEqual(kept.type_fields[key], reason);
    assert.deepEqual(kept.relations?.depends_on ?? [], []);
  }
  await switched(id, 'to_old');
  assert.equal(await sectionBody(id, 'queue'), body);
});

test('旧格式的任务记录：照常切换，或者列进没读懂的行，不会整次报错', async () => {
  const id = await project();
  const legacy = await task(id, 'legacy');
  await admin.query('update public.whimwren_memories set record_schema_version=null,canonical_scope=null where id=$1', [legacy]);
  await board(id, { queue: [row(1, '🔴', '旧格式', '', short(legacy))] });
  const dry = await call(request(id, 'to_new', true));
  assert.equal(dry.status, 'ok', JSON.stringify(dry));
  assert.ok(dry.problems.length === 0 || dry.problems.every(p => p.kind === 'write_refused' && p.text.startsWith(short(legacy))),
    JSON.stringify(dry.problems));
});

test('看不懂或对不上的行：预演和正式切换都一次列全，正式切换拒绝且什么都不写', async () => {
  const id = await project();
  const other = await task(await project(), '别的项目');
  const good = await task(id, 'good');
  const odd = await task(id, 'odd level');
  await board(id, {
    queue: [row(1, '🔴', '好行', '', short(good)), `| 2 | 🔴 | 少一格 | Claude | ${short(good)} |`,
      row(3, '🔴', '没有任务号', '', '—'), row(4, '🔴', '查无此任务', '', '00000000'),
      row(5, '⭐', '认不得的级别', '', short(odd))],
    later: [row(1, '🔵', '别的项目的任务', '', short(other))],
  });
  const before_ = await snapshot(id);
  const expected = [['queue', 2, 'columns'], ['queue', 3, 'no_task'], ['queue', 4, 'task_not_found'],
    ['queue', 5, 'level_unknown'], ['later', 1, 'task_not_found']];
  const listed = answer => answer.problems.map(p => [p.section_key, p.row, p.kind]);
  const dry = await call(request(id, 'to_new', true));
  assert.deepEqual([dry.status, listed(dry)], ['ok', expected], JSON.stringify(dry));
  const real = await call(request(id));
  assert.deepEqual([real.status, real.error_code, listed(real)], ['rejected', 'switch_rows_unread', expected], JSON.stringify(real));
  assert.deepEqual(await snapshot(id), before_);
  assert.equal(await live(id), false);
});

test('开着 PR 而没人占住的任务：回执里点名它会从等合入变成待做', async () => {
  const id = await project();
  const orphan = await task(id, 'orphan');
  await pull(orphan);
  await board(id, { queue: [row(1, '🔴', '孤儿', '', short(orphan))] });
  const answer = await switched(id);
  const item = answer.items.find(entry => entry.task_id === orphan);
  assert.deepEqual([item.before.state, item.after.state, item.state_changed], ['merging', 'todo', true]);
});

test('开关开着时旧看板改不回 open', async () => {
  const { id } = await scene();
  await switched(id);
  const version = (await boardRow(id)).content_version;
  const { result } = (await admin.query(`select whimwren_private.project_board_write_v1($1,$2,'script','set_state',
    $3::jsonb,'{}') result`, [id, owner, JSON.stringify({ state: 'open', expected_version: version })])).rows[0];
  assert.equal(result.status, 'rejected', JSON.stringify(result));
  assert.match(JSON.stringify(result), /board_switched/);
  assert.equal((await boardRow(id)).board_state, 'read_only');
});

test('同一 idempotency_key 重放：原样返回，不重复写；同键换内容被拒', async () => {
  const { id } = await scene();
  const input = request(id);
  const first = await call(input);
  assert.equal(first.status, 'ok', JSON.stringify(first));
  const after_ = await snapshot(id);
  const again = await call(input);
  assert.equal(again.replayed, true);
  assert.deepEqual({ ...again, replayed: undefined }, { ...first, replayed: undefined });
  assert.deepEqual(await snapshot(id), after_);
  const conflict = await call({ ...input, direction: 'to_old' });
  assert.deepEqual([conflict.status, conflict.error_code], ['rejected', 'idempotency_conflict']);
  const twice = await call(request(id));
  assert.deepEqual([twice.status, twice.error_code], ['rejected', 'board_already_switched']);
  assert.deepEqual(await snapshot(id), after_);
});

test('退回：预演不写；退回后一条不少，占住写回现在列，新任务追加成行，认领和 PR 不动', async () => {
  const { id, who, t } = await scene();
  const old = await states(id);
  const refused = await call(request(id, 'to_old'));
  assert.deepEqual([refused.status, refused.error_code], ['rejected', 'board_not_switched']);
  await switched(id);
  // While switched: a new task, one paused by the Owner, one occupied without a claim.
  const fresh = await task(id, '新登记 | 带竖线', { fresh: true });
  await admin.query(`update public.whimwren_memories set type_fields=type_fields||'{"board_pause":{"note":"周末再做"}}'::jsonb
    where id=$1`, [t.later]);
  await admin.query(`insert into whimwren_private.task_occupancies_v1(user_id,task_id,project_id,binding_id,session_ref,
      holder_label,kind,idempotency_key,request_hash,confirmed_at,expires_at)
    values($1,$2,$3,$4,'session-c','执行器甲','new',$5,repeat('0',64),clock_timestamp(),clock_timestamp()+interval '1 hour')`,
  [owner, t.tool, id, who.id, `switch-held-${uuid()}`]);
  const claims = () => admin.query('select * from whimwren_private.work_claims_v1 order by claim_id').then(x => x.rows);
  const pulls = () => admin.query('select * from whimwren_private.work_claim_pr_task_bindings_v1 order by pr_number')
    .then(x => x.rows);
  const claimsBefore = await claims();
  const pullsBefore = await pulls();

  const before_ = await snapshot(id);
  const dry = await call(request(id, 'to_old', true));
  assert.deepEqual([dry.status, dry.dry_run, dry.counts.rows_appended, dry.counts.occupancies_ended], ['ok', true, 1, 3],
    JSON.stringify(dry));
  assert.deepEqual(await snapshot(id), before_);

  const input = request(id, 'to_old');
  const answer = await call(input);
  assert.equal(answer.status, 'ok', JSON.stringify(answer));
  assert.equal(await live(id), false);
  assert.equal((await boardRow(id)).board_state, 'open');
  const now = await states(id);
  assert.deepEqual(Object.keys(now).sort(), [...Object.keys(old), fresh].sort());
  for (const taskId of Object.keys(old)) {
    if (taskId === t.later) continue;
    assert.equal(now[taskId].state, old[taskId].state, taskId);
    assert.equal(now[taskId].level, old[taskId].level, taskId);
    assert.equal(now[taskId].section, old[taskId].section, taskId);
  }
  assert.equal(now[t.later].state, 'paused');
  assert.equal(now[t.later].now, '⏸️ 周末再做');
  assert.equal(now[fresh].section, 'queue');
  assert.match(await sectionBody(id, 'queue'),
    new RegExp(`\\n\\| 10 \\|  \\| 新登记 ／ 带竖线 \\|[^\\n]*\\| ${short(fresh)} \\|\\n$`));
  assert.equal(now[t.tool].now, '▶️ 占住：执行器甲');
  assert.equal(now[t.claimed].now, '▶️ 占住：认领者；在写');
  assert.equal(now[t.plain].now, old[t.plain].now);
  const held = await occupancies(id);
  assert.equal(held.length, 3);
  assert.deepEqual([...new Set(held.map(o => o.end_reason))], ['switched_off']);
  assert.deepEqual(await claims(), claimsBefore);
  assert.deepEqual(await pulls(), pullsBefore);
  assert.equal((await call(input)).replayed, true);

  // Switching again reads the board as it now is, and the occupancy text does not pile up.
  const again = await states(id);
  await switched(id);
  const reread = await states(id);
  for (const taskId of Object.keys(again)) assert.equal(reread[taskId].state, again[taskId].state, taskId);
  await switched(id, 'to_old');
  assert.equal((await states(id))[t.claimed].now, '▶️ 占住：认领者；在写');
});

// whimwren_project_hooks_v1 (migration *_project_hooks_v1.sql, Task 503ec706): the Owner registers repositories for
// record-only hooks, and a session read carries them to the plugin.
const hooks = async (input, client = me) => (await client.query(
  'select public.whimwren_project_hooks_v1($1::jsonb) result', [JSON.stringify(input)])).rows[0].result;
const hook = (projectId, repository, mode = 'record') => ({ project_id: projectId, action: 'set', repository, mode });
const sessionRead = async who => (await admin.query('select public.whimwren_work_claims_active_v1($1,$2::jsonb) result',
  [who.token, JSON.stringify({ scope: 'global' })])).rows[0].result;

test('项目钩子：只有登录网页的 Owner 能读写，agent 连接和其他角色都不行', async () => {
  const id = await project();
  const signature = 'public.whimwren_project_hooks_v1(jsonb)';
  const roles = ['anon', 'authenticated', 'service_role', 'authenticator',
    ...(await admin.query("select rolname from pg_roles where rolname='whimwren_worker_gateway'")).rows.map(x => x.rolname)];
  for (const role of roles) {
    const allowed = (await admin.query("select has_function_privilege($1,$2,'EXECUTE') allowed", [role, signature])).rows[0].allowed;
    assert.equal(allowed, role === 'authenticated', role);
    assert.equal((await admin.query(`select has_table_privilege($1,'whimwren_private.project_hook_repositories_v1',
      'SELECT,INSERT,UPDATE,DELETE') allowed`, [role])).rows[0].allowed, false, role);
  }
  assert.equal((await admin.query(`select relrowsecurity from pg_class
    where oid='whimwren_private.project_hook_repositories_v1'::regclass`)).rows[0].relrowsecurity, true);
  // An agent connection signed in through OAuth carries a client_id.
  const viaAgent = await signedIn('authenticated', { client_id: 'agent-client' });
  for (const input of [{ project_id: id, action: 'read' }, hook(id, 'github.com/octo/agent')]) {
    await assert.rejects(hooks(input, viaAgent), e => e.code === '42501' && /direct_human_session_required/.test(e.message));
  }
  assert.equal((await admin.query('select count(*)::int n from whimwren_private.project_hook_repositories_v1 where project_id=$1',
    [id])).rows[0].n, 0);
  assert.equal((await hooks({ project_id: uuid(), action: 'read' })).status, 'rejected');
  for (const bad of [{ project_id: id }, { project_id: id, action: 'delete' }, hook(id, 'github.com/octo/x', 'enforce'),
    { project_id: id, action: 'read', mode: 'off' }, { ...hook(id, 'github.com/octo/x'), extra: 1 }]) {
    await assert.rejects(hooks(bad), e => e.code === '22023', JSON.stringify(bad));
  }
});

test('项目钩子：仓库地址归一，改开关加版本号，一个仓库同时只归一个项目', async () => {
  const id = await project();
  const other = await project();
  for (const address of ['https://GitHub.com/Octo/Site.git', 'git@github.com:octo/site.git',
    'ssh://git@github.com:22/octo/site/', 'https://someone:secret@github.com/octo/site', ' github.com/octo/site ']) {
    const answer = await hooks(hook(id, address));
    assert.deepEqual(answer.repositories.map(x => [x.repository, x.mode, x.version]),
      [['github.com/octo/site', 'record', 1]], address);
  }
  for (const address of ['', 'site', 'octo/site', 'github.com/octo', 'https://github.com/a/b/c', 'github.com/octo/..',
    'C:\\work\\site']) {
    assert.equal((await hooks(hook(id, address))).error_code, 'repository_invalid', address);
  }
  const taken = await hooks(hook(other, 'github.com/octo/site'));
  assert.deepEqual([taken.status, taken.error_code, taken.project_id], ['rejected', 'repository_registered_elsewhere', id]);
  const off = await hooks(hook(id, 'github.com/octo/site', 'off'));
  assert.deepEqual(off.repositories.map(x => [x.mode, x.version]), [['off', 2]]);
  const moved = await hooks(hook(other, 'github.com/octo/site'));
  assert.deepEqual(moved.repositories.map(x => [x.repository, x.mode, x.version]), [['github.com/octo/site', 'record', 3]]);
  assert.deepEqual((await hooks({ project_id: id, action: 'read' })).repositories, []);
});

test('项目钩子：会话读取带出当前连接可读项目的设置（含 off），没有就是空数组', async () => {
  await admin.query('delete from whimwren_private.project_hook_repositories_v1');
  const who = await agent();
  assert.deepEqual((await sessionRead(who)).project_hooks, []);
  const id = await project();
  const other = await project();
  await hooks(hook(id, 'github.com/octo/one'));
  await hooks(hook(other, 'github.com/octo/two', 'off'));
  const all = (await sessionRead(who)).project_hooks;
  assert.deepEqual(all.map(x => [x.project_id, x.repository, x.mode, x.version]),
    [[id, 'github.com/octo/one', 'record', 1], [other, 'github.com/octo/two', 'off', 1]]);
  assert.equal(typeof all[0].updated_at, 'string');
  await admin.query('update public.whimwren_agent_bindings set context_keys=$2 where id=$1',
    [who.id, ['global', `project:${other}`]]);
  const narrowed = await sessionRead(who);
  assert.deepEqual(narrowed.project_hooks.map(x => x.repository), ['github.com/octo/two']);
  assert.deepEqual(narrowed.project_hooks_scope, ['global', `project:${other}`]);
  // A merged project's repository is read under the project it was merged into.
  await admin.query('update public.whimwren_projects set merged_into_project_id=$2 where id=$1', [id, other]);
  assert.deepEqual((await sessionRead(who)).project_hooks.map(x => [x.project_id, x.repository]),
    [[other, 'github.com/octo/one'], [other, 'github.com/octo/two']]);
});

test('项目钩子：一个账号最多登记 200 个仓库，已登记的还能改', async () => {
  await admin.query('delete from whimwren_private.project_hook_repositories_v1');
  const id = await project();
  await admin.query(`insert into whimwren_private.project_hook_repositories_v1(user_id,repository,project_id,mode,version)
    select $1,'github.com/octo/many'||n,$2,'record',1 from generate_series(1,200) n`, [owner, id]);
  assert.equal((await hooks(hook(id, 'github.com/octo/one-more'))).error_code, 'repository_limit');
  assert.equal((await hooks(hook(id, 'github.com/octo/many7', 'off'))).status, 'ok');
});
