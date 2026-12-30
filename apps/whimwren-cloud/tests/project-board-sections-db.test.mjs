// Project board stored section by section (migration *_project_board_sections_v1.sql, Task 8e58eb40;
// PLAN-5f713213-board-single-online-r5-20261225 §3): the signed-in Owner's three web functions, the Worker gateway's two
// key functions, and the /project-board/v1 door in front of them. The door's own checks are in
// project-board-sections-worker.test.mjs.
import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto, { webcrypto } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { build, stop } from 'esbuild';
import { until } from '../../../scripts/ci/test-clock-guard.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';
// The work_next database tests run in production-schema through this import (check-tests-covered counts it).
import './work-next-db.test.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUFFIX = '_project_board_sections_v1.sql';
const WEB = ['project_board_sections_v1', 'project_board_section_set_v1', 'project_board_key_set_v1'];
const GATEWAY = ['project_board_key_trust_v1', 'project_board_key_rpc_v1'];
const TABLES = ['project_board_sections_v1', 'project_board_versions_v1', 'project_board_keys_v1'];
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const sha = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const canon = v => v === null || typeof v !== 'object' ? JSON.stringify(v)
  : Array.isArray(v) ? '[' + v.map(canon).join(',') + ']'
    : '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';

const owner = uuid();
const stranger = uuid();
const clients = [];
let server, directory, admin, me, other, gateway, door;

async function connect() {
  const client = server.getPgClient();
  clients.push(client);
  await client.connect();
  return client;
}
async function signIn(sub, extra = {}) {
  const client = await connect();
  const { at } = (await client.query('select floor(extract(epoch from clock_timestamp()))::int at')).rows[0];
  await client.query('set role authenticated');
  await client.query(`select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)`,
    [sub, JSON.stringify({ sub, role: 'authenticated', session_id: 'sess-owner', aal: 'aal1',
      amr: [{ method: 'password', timestamp: at }], ...extra })]);
  return client;
}
async function gatewayClient() {
  const client = await connect();
  await setWorkerGatewayCaller(client);
  return client;
}
const call = async (client, name, input) =>
  (await client.query(`select public.${name}($1::jsonb) result`, [JSON.stringify(input)])).rows[0].result;
const view = (project, extra = {}, client = me) =>
  call(client, 'whimwren_project_board_sections_v1', { project_id: project.id, ...extra });
const webSet = (project, section_key, input, client = me) =>
  call(client, 'whimwren_project_board_section_set_v1', { project_id: project.id, section_key, ...input });
const keySet = (project, input, client = me) =>
  call(client, 'whimwren_project_board_key_set_v1', { project_id: project.id, ...input });
const run = (project, op, input, bodies = {}, client = gateway, thumbprint = project.key.thumbprint) =>
  call(client, 'whimwren_project_board_key_rpc_v1', { project_id: project.id, thumbprint, op, input, bodies });
const read = (project, input = {}) => run(project, 'read', input);
const setState = (project, expected_version, state) => run(project, 'set_state', { expected_version, state });

const section = (section_key, position, body, extra = {}) => ({ section_key, position, emoji: '🎯',
  title: section_key, locked: false, whole_file: false, body, ...extra });
const bodiesOf = sections => Object.fromEntries(sections.map(entry => [entry.section_key, entry.body]));
const importInput = (expected_version, sections, note) => ({ expected_version, note,
  sections: sections.map(({ body, ...meta }) => ({ ...meta, body_sha256: sha(body) })) });
const importBoard = (project, expected_version, sections, note = '导入', client = gateway) =>
  run(project, 'import', importInput(expected_version, sections, note), bodiesOf(sections), client);
const writeInput = (expected_version, bodies, note) => ({ expected_version, note,
  sections: Object.entries(bodies).map(([section_key, body]) => ({ section_key, body_sha256: sha(body) })) });
const write = (project, expected_version, bodies, note = '', client = gateway) =>
  run(project, 'write', writeInput(expected_version, bodies, note), bodies, client);
const code = answer => [answer.status, answer.error_code];
const rejected = (answer, error) => assert.deepEqual(code(answer), ['rejected', error], JSON.stringify(answer));
const committed = answer => { assert.equal(answer.status, 'ok', JSON.stringify(answer)); return answer; };
const bodyOf = (answer, key) => answer.sections.find(entry => entry.section_key === key).body;

const BASE = () => [
  section('preamble', 0, '前言\n'),
  section('rules', 1, '规则一\n', { locked: true }),
  section('goals', 2, '目标一\n'),
  section('tool_backlog', 3, '# 清单\n## 小节\n内容\n', { whole_file: true, emoji: '', title: '' }),
];

async function newKey() {
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
  const jwk = { kty, crv, x, y };
  return { pair, jwk, thumbprint: sha(canon(jwk)) };
}
async function createProject(client = me) {
  const id = uuid();
  const input = { operation: 'create', project_schema_version: 2, canonical_project_id: id, idempotency_key: uuid(),
    mutation: { name: `Board ${id.slice(0, 8)}`, progress_status: 'active' } };
  const result = (await client.query('select public.whimwren_user_project_mutate_v2($1::jsonb,$2) result',
    [JSON.stringify(input), sha(JSON.stringify(input))])).rows[0].result;
  assert.equal(result.status, 'committed', JSON.stringify(result));
  return { id };
}
// A project of the Owner with one allowed key; imported and opened on request.
async function board({ imported = false, open = false } = {}) {
  const project = await createProject();
  project.key = await newKey();
  const allowed = await keySet(project, { action: 'allow', public_jwk: project.key.jwk, label: '台式机' });
  assert.equal(allowed.thumbprint, project.key.thumbprint, JSON.stringify(allowed));
  if (imported || open) committed(await importBoard(project, 0, BASE()));
  if (open) committed(await setState(project, 1, 'open'));
  return project;
}
const versions = async (project, key) => (await admin.query(`select version,kind,actor,note,body from
  whimwren_private.project_board_versions_v1 where project_id=$1 and section_key=$2 order by version`,
[project.id, key])).rows;
const row = async project => (await admin.query('select * from whimwren_private.project_boards_v1 where project_id=$1',
  [project.id])).rows[0];
const snapshot = async project => JSON.stringify((await admin.query(`select
  (select jsonb_agg(to_jsonb(b)) from whimwren_private.project_boards_v1 b where b.project_id=$1) boards,
  (select jsonb_agg(to_jsonb(s) order by s.section_key) from whimwren_private.project_board_sections_v1 s where s.project_id=$1) sections,
  (select jsonb_agg(to_jsonb(v) order by v.section_key,v.version) from whimwren_private.project_board_versions_v1 v where v.project_id=$1) versions`,
[project.id])).rows[0]);

before(async () => {
  const bundle = await build({ stdin: { contents: "export * from './worker/project-board-v1.ts';", resolveDir: root,
    loader: 'ts' }, bundle: true, platform: 'neutral', format: 'esm', write: false, logLevel: 'silent' });
  stop();
  door = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-board-sections-'));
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
  const own = names.filter(name => name.endsWith(SUFFIX));
  assert.equal(own.length, 1, `one migration ending ${SUFFIX}`);
  const apply = async name => {
    try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
    catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
  };
  for (const name of names.filter(name => name < own[0])) await apply(name);
  await allowRawTestBindings(admin);
  await admin.query(`insert into auth.users(id,email,email_confirmed_at)
    values($1,'sections@example.invalid',now()),($2,'sections-other@example.invalid',now())`, [owner, stranger]);
  for (const name of names.filter(name => name >= own[0])) await apply(name);
  me = await signIn(owner);
  other = await signIn(stranger);
  gateway = await gatewayClient();
});

after(async () => {
  await Promise.allSettled(clients.map(client => client.end()));
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

test('权限：函数和表只给该给的角色，旧名已删', async () => {
  for (const name of [...WEB, ...GATEWAY]) {
    const acl = (await admin.query(`select has_function_privilege('anon',$1,'EXECUTE') anon,
      has_function_privilege('authenticated',$1,'EXECUTE') authenticated,
      has_function_privilege('service_role',$1,'EXECUTE') service,
      has_function_privilege('clued_worker_gateway',$1,'EXECUTE') gateway`, [`public.whimwren_${name}(jsonb)`])).rows[0];
    const web = WEB.includes(name);
    assert.deepEqual(acl, { anon: false, authenticated: web, service: false, gateway: !web }, name);
    const old = `public.${`whimwren_${name}`.replace('whimwren_', 'clued_')}(jsonb)`;
    assert.equal((await admin.query('select to_regprocedure($1) found', [old])).rows[0].found, null, old);
  }
  const anon = await connect();
  await anon.query('set role anon');
  const project = await board({ imported: true });
  for (const table of TABLES) {
    for (const client of [anon, me, gateway]) {
      await assert.rejects(() => client.query(`select 1 from whimwren_private.${table}`), /permission denied/, table);
    }
    const { rls } = (await admin.query(`select relrowsecurity rls from pg_class where oid=$1::regclass`,
      [`whimwren_private.${table}`])).rows[0];
    assert.equal(rls, true, table);
  }
  // Not signed in, a delegated OAuth connection and an ordinary connection cannot reach the web functions.
  const delegated = await signIn(owner, { client_id: 'delegated-app' });
  for (const [client, refusal] of [[anon, /permission denied/], [delegated, /direct_human_session_required/],
    [gateway, /permission denied/]]) {
    await assert.rejects(() => view(project, {}, client), refusal);
    await assert.rejects(() => webSet(project, 'goals', { expected_version: 1, body: 'x\n' }, client), refusal);
    await assert.rejects(() => keySet(project, { action: 'revoke', thumbprint: project.key.thumbprint }, client), refusal);
  }
  await assert.rejects(() => run(project, 'read', {}, {}, me), /permission denied/);
  // The signed-in Owner and the gateway each reach their own functions.
  assert.equal((await call(me, 'whimwren_project_board_sections_v1', { project_id: project.id })).status, 'ok');
  assert.equal((await call(gateway, 'whimwren_project_board_key_trust_v1',
    { project_id: project.id, thumbprint: project.key.thumbprint })).status, 'ok');
});

test('权限：别的账号读写被拒；A 项目的密钥写不了 B 项目；吊销后立即被拒', async () => {
  const a = await board({ open: true });
  const b = await board({ open: true });
  rejected(await view(a, {}, other), 'project_not_found');
  rejected(await webSet(a, 'goals', { expected_version: 1, body: '别人\n' }, other), 'project_not_found');
  rejected(await keySet(a, { action: 'allow', public_jwk: b.key.jwk, label: 'x' }, other), 'project_not_found');
  const foreign = await createProject(other);
  rejected(await view(foreign), 'project_not_found');

  const trust = (project, thumbprint) => call(gateway, 'whimwren_project_board_key_trust_v1',
    { project_id: project.id, thumbprint });
  assert.deepEqual((await trust(a, a.key.thumbprint)).public_jwk, a.key.jwk);
  rejected(await trust(b, a.key.thumbprint), 'key_not_allowed');
  const before = await snapshot(b);
  rejected(await run(b, 'write', writeInput(2, { goals: '越权\n' }, ''), { goals: '越权\n' }, gateway, a.key.thumbprint),
    'key_not_allowed');
  assert.equal(await snapshot(b), before);

  const revoked = committed(await keySet(a, { action: 'revoke', thumbprint: a.key.thumbprint }));
  assert.ok(revoked.revoked_at);
  rejected(await trust(a, a.key.thumbprint), 'key_not_allowed');
  rejected(await read(a), 'key_not_allowed');
  rejected(await write(a, 2, { goals: '吊销后\n' }), 'key_not_allowed');
  assert.equal(committed(await keySet(a, { action: 'revoke', thumbprint: a.key.thumbprint })).revoked_at, revoked.revoked_at);
  rejected(await keySet(a, { action: 'revoke', thumbprint: hash() }), 'key_not_allowed');
  // Allowing it again clears the revocation; neither touches the board version.
  assert.equal(committed(await keySet(a, { action: 'allow', public_jwk: a.key.jwk, label: '笔记本' })).revoked_at, null);
  const listed = await read(a);
  assert.equal(listed.content_version, 2);
  const { keys } = await view(a);
  assert.deepEqual(keys.map(key => [key.thumbprint, key.label, key.revoked_at]), [[a.key.thumbprint, '笔记本', null]]);
  assert.ok(keys[0].added_at && keys[0].last_used_at);
});

test('权限：账号停用或删除后密钥立即失效，恢复后可用', async () => {
  const project = await board({ open: true });
  const before = await snapshot(project);
  try {
    for (const change of ["banned_until=now()+interval '1 day'", 'deleted_at=now()']) {
      await admin.query(`update auth.users set ${change} where id=$1`, [owner]);
      // key_trust only hands out the public key; the account check sits in the call that touches the board.
      rejected(await read(project), 'key_not_allowed');
      rejected(await write(project, 2, { goals: '停用后\n' }), 'key_not_allowed');
      rejected(await importBoard(project, 2, BASE()), 'key_not_allowed');
      rejected(await setState(project, 2, 'read_only'), 'key_not_allowed');
      await admin.query('update auth.users set banned_until=null,deleted_at=null where id=$1', [owner]);
    }
    // A ban that has ended no longer blocks.
    await admin.query("update auth.users set banned_until=now()-interval '1 day' where id=$1", [owner]);
    assert.equal((await read(project)).status, 'ok');
  } finally {
    await admin.query('update auth.users set banned_until=null,deleted_at=null where id=$1', [owner]);
  }
  assert.equal(await snapshot(project), before);
});

test('读：没有整板时为空；known_version 与段过滤；返回形状', async () => {
  const project = await board();
  const empty = await read(project, { sections: ['goals'] });
  assert.deepEqual(empty, { status: 'ok', project_id: project.id, content_version: 0, view_kind: 'generic',
    board_state: 'read_only', sections: [] });
  committed(await importBoard(project, 0, BASE()));
  const full = await read(project);
  assert.deepEqual([full.content_version, full.view_kind, full.board_state], [1, 'sections', 'read_only']);
  assert.deepEqual(full.sections.map(entry => entry.section_key), ['preamble', 'rules', 'goals', 'tool_backlog']);
  assert.deepEqual(Object.keys(full.sections[0]).sort(), ['body', 'body_sha256', 'emoji', 'locked', 'position',
    'section_key', 'title', 'updated_at', 'updated_by', 'version', 'whole_file']);
  assert.equal(full.sections[0].body_sha256, sha('前言\n'));
  assert.equal(full.sections[0].updated_by, 'key:台式机');
  assert.deepEqual((await read(project, { sections: ['goals', 'preamble'] })).sections.map(entry => entry.section_key),
    ['preamble', 'goals']);
  assert.deepEqual(await read(project, { known_version: 1 }), { status: 'unchanged', project_id: project.id,
    content_version: 1, view_kind: 'sections', board_state: 'read_only' });
  const missing = await read(project, { sections: ['nope', 'goals', 'gone'] });
  assert.deepEqual(missing.reasons, [{ code: 'section_not_found', section_key: 'nope' },
    { code: 'section_not_found', section_key: 'gone' }]);
  // generic still returns the sections.
  committed(await setState(project, 1, 'generic'));
  const generic = await read(project);
  assert.deepEqual([generic.view_kind, generic.sections.length], ['generic', 4]);

  const web = await view(project, { bodies: ['goals'], history: 'goals', history_version: 1 });
  assert.deepEqual(web.sections.map(entry => 'body' in entry), [false, false, true, false]);
  assert.deepEqual(web.history.map(entry => [entry.version, entry.kind, entry.actor, entry.note]),
    [[1, 'import', 'key:台式机', '导入']]);
  assert.equal(web.history_body, '目标一\n');
  assert.ok((await view(project)).sections.every(entry => 'body' in entry));
  rejected(await view(project, { history: 'goals', history_version: 9 }), 'section_not_found');
  await assert.rejects(() => view(project, { surprise: 1 }), /invalid_input/);
  await assert.rejects(() => run(project, 'read', { surprise: 1 }), /invalid_input/);
  await assert.rejects(() => run(project, 'write', writeInput(2, { goals: 'x\n' }, ''), {}), /invalid_input/);
});

test('写：整版版本加一，多段同时成败，未变不加版本，冲突带最新版本且不带正文', async () => {
  const project = await board({ open: true });
  const done = committed(await write(project, 2, { goals: '目标二\n', preamble: '前言\n' }));
  assert.deepEqual([done.content_version, done.changed], [3, [{ section_key: 'goals', version: 2 }]]);
  const same = committed(await write(project, 3, { goals: '目标二\n' }));
  assert.deepEqual([same.content_version, same.changed], [3, []]);

  const before = await snapshot(project);
  const partial = await write(project, 3, { goals: '目标三\n', absent: 'x\n', preamble: '## 越界\n' });
  rejected(partial, 'section_not_found');
  assert.deepEqual(partial.reasons, [{ code: 'section_not_found', section_key: 'absent' },
    { code: 'section_body_invalid', section_key: 'preamble' }]);
  for (const body of ['没有换行', '回车\r\n', '\ufeff有 BOM\n', '甲\n## 二级\n']) {
    rejected(await write(project, 3, { goals: body }), 'section_body_invalid');
  }
  const stale = await write(project, 2, { goals: '旧版\n' });
  assert.deepEqual(stale, { status: 'rejected', error_code: 'version_conflict', reasons: [{ code: 'version_conflict' }],
    content_version: 3, board_state: 'open' });
  assert.equal(await snapshot(project), before);
  assert.equal(bodyOf(await read(project), 'goals'), '目标二\n');
});

test('写：两个同版本的写只成一个，另一个拿到最新版本', async () => {
  const project = await board({ open: true });
  const holder = await connect();
  const writers = [await gatewayClient(), await gatewayClient()];
  // Two keys, so the two calls meet at the board and not at one key's row.
  const laptop = await newKey();
  committed(await keySet(project, { action: 'allow', public_jwk: laptop.jwk, label: '笔记本' }));
  const pids = await Promise.all(writers.map(async client =>
    (await client.query('select pg_backend_pid() pid')).rows[0].pid));
  await holder.query('begin');
  await holder.query('select 1 from whimwren_private.project_boards_v1 where project_id=$1 for update', [project.id]);
  // Each writer changes its own section, so only the whole-board version can stop the second.
  const pending = [write(project, 2, { goals: '甲\n' }, '', writers[0]), run(project, 'write', writeInput(2, { preamble: '乙\n' }, ''),
    { preamble: '乙\n' }, writers[1], laptop.thumbprint)];
  await until(async () => (await admin.query(`select count(*)::int n from pg_stat_activity
    where pid=any($1) and wait_event_type='Lock'`, [pids])).rows[0].n === 2, 'both writers waiting on a lock');
  await holder.query('commit');
  const answers = await Promise.all(pending);
  assert.deepEqual(answers.map(answer => answer.status).sort(), ['ok', 'rejected'], JSON.stringify(answers));
  const lost = answers.find(answer => answer.status === 'rejected');
  assert.deepEqual([lost.error_code, lost.content_version], ['version_conflict', 3]);
  assert.equal((await read(project)).content_version, 3);
});

test('写：锁定段要备注，备注记入版本', async () => {
  const project = await board({ open: true });
  const refused = await write(project, 2, { rules: '规则二\n' }, '  ');
  assert.deepEqual(refused.reasons, [{ code: 'locked_note_required', section_key: 'rules' }]);
  committed(await write(project, 2, { rules: '规则一\n' }, ''));
  committed(await write(project, 2, { rules: '规则二\n' }, 'Owner 12-25 定'));
  assert.deepEqual((await versions(project, 'rules')).at(-1),
    { version: 2, kind: 'edit', actor: 'key:台式机', note: 'Owner 12-25 定', body: '规则二\n' });
});

test('保留：第 51 次编辑版删最旧的编辑版，导入版仍在', async () => {
  const project = await board({ open: true });
  for (let n = 1; n <= 51; n += 1) committed(await write(project, n + 1, { goals: `第 ${n} 次\n` }));
  const kept = await versions(project, 'goals');
  assert.deepEqual(kept.filter(entry => entry.kind === 'import').map(entry => entry.version), [1]);
  assert.deepEqual(kept.filter(entry => entry.kind === 'edit').map(entry => entry.version),
    Array.from({ length: 50 }, (_, index) => index + 3));
});

test('网页：CRLF 存成 LF、补末尾换行，段版本冲突带当前段，锁定与恢复，旧整版版本的脚本写被拒', async () => {
  const project = await board({ open: true });
  const saved = committed(await webSet(project, 'goals', { expected_version: 1, body: '网页一\r\n网页二' }));
  assert.deepEqual([saved.content_version, saved.section.version, saved.section.body, saved.section.updated_by],
    [3, 2, '网页一\n网页二\n', 'owner']);
  const stale = await write(project, 2, { preamble: '旧版写\n' });
  assert.deepEqual([stale.error_code, stale.content_version], ['version_conflict', 3]);

  const conflict = await webSet(project, 'goals', { expected_version: 1, body: '覆盖\n' });
  rejected(conflict, 'version_conflict');
  assert.deepEqual([conflict.section.version, conflict.section.body], [2, '网页一\n网页二\n']);
  const unchanged = committed(await webSet(project, 'goals', { expected_version: 2, body: '网页一\n网页二\n' }));
  assert.deepEqual([unchanged.content_version, unchanged.section.version], [3, 2]);
  rejected(await webSet(project, 'goals', { expected_version: 2, body: '## 越界\n' }), 'section_body_invalid');
  rejected(await webSet(project, 'absent', { expected_version: 1, body: 'x\n' }), 'section_not_found');

  // The Owner changes a locked section without a note, and switches the lock.
  committed(await webSet(project, 'rules', { expected_version: 1, body: '网页规则\n' }));
  const unlocked = committed(await webSet(project, 'rules', { expected_version: 2, locked: false, note: '解锁' }));
  assert.deepEqual([unlocked.section.locked, unlocked.section.version, unlocked.content_version], [false, 3, 5]);
  const restored = committed(await webSet(project, 'rules', { expected_version: 3, restore_version: 1 }));
  assert.deepEqual([restored.section.body, restored.section.version, restored.section.locked], ['规则一\n', 4, false]);
  rejected(await webSet(project, 'rules', { expected_version: 4, restore_version: 99 }), 'section_not_found');
  await assert.rejects(() => webSet(project, 'rules', { expected_version: 4, body: 'x\n', locked: true }), /invalid_input/);
  await assert.rejects(() => webSet(project, 'rules', { expected_version: 4 }), /invalid_input/);

  // A whole-file section keeps its '## ' headings.
  const whole = committed(await webSet(project, 'tool_backlog', { expected_version: 1, body: '# 清单\n## 新节\n' }));
  assert.equal(whole.section.body, '# 清单\n## 新节\n');
});

test('状态表：导入、开放、只读、通用视图', async () => {
  const project = await board();
  rejected(await setState(project, 0, 'open'), 'board_not_sections');
  rejected(await write(project, 0, { goals: 'x\n' }), 'board_not_sections');
  for (const state of ['read_only', 'generic']) {
    assert.deepEqual(committed(await setState(project, 0, state)).content_version, 0);
  }
  assert.equal(await row(project), undefined);
  // A refused first import leaves no board row.
  rejected(await importBoard(project, 4, BASE()), 'version_conflict');
  assert.equal(await row(project), undefined);

  committed(await importBoard(project, 0, BASE()));
  rejected(await write(project, 1, { goals: 'x\n' }), 'board_read_only');
  rejected(await webSet(project, 'goals', { expected_version: 1, body: 'x\n' }), 'board_read_only');
  assert.equal(committed(await setState(project, 1, 'read_only')).content_version, 1);
  const opened = committed(await setState(project, 1, 'open'));
  assert.deepEqual([opened.content_version, opened.view_kind, opened.board_state, 'changed' in opened],
    [2, 'sections', 'open', false]);
  rejected(await importBoard(project, 2, BASE()), 'board_open');
  const generic = committed(await setState(project, 2, 'generic'));
  assert.deepEqual([generic.content_version, generic.view_kind, generic.board_state], [3, 'generic', 'read_only']);
  rejected(await setState(project, 3, 'open'), 'board_not_sections');
  assert.equal(committed(await setState(project, 3, 'read_only')).content_version, 3);
  assert.equal(bodyOf(await read(project), 'goals'), '目标一\n');
  const again = committed(await importBoard(project, 3, BASE()));
  assert.deepEqual([again.content_version, again.view_kind, again.board_state], [4, 'sections', 'read_only']);
});

test('导入：整板替换，版本取历史最大加一，不在清单里的段移出当前版本、历史保留', async () => {
  const project = await board({ imported: true });
  const next = [section('preamble', 0, '新前言\n'), section('principles', 1, '原则\n', { locked: true }),
    section('rules', 2, '规则一\n', { locked: true })];
  const noNote = await importBoard(project, 1, next, '');
  // rules is as it was; principles is new and locked.
  assert.deepEqual(noNote.reasons, [{ code: 'locked_note_required', section_key: 'principles' }]);
  const done = committed(await importBoard(project, 1, next, '重排'));
  assert.deepEqual(done.changed, [{ section_key: 'preamble', version: 2 }, { section_key: 'principles', version: 1 },
    { section_key: 'rules', version: 2 }]);
  const now = await read(project);
  assert.deepEqual(now.sections.map(entry => [entry.section_key, entry.version, entry.locked]),
    [['preamble', 2, false], ['principles', 1, true], ['rules', 2, true]]);
  assert.deepEqual((await versions(project, 'goals')).map(entry => entry.body), ['目标一\n']);
  assert.deepEqual((await versions(project, 'preamble')).map(entry => entry.version), [1, 2]);
  // Leaving a locked section out changes it too.
  const dropped = await importBoard(project, 2, [next[0]], ' ');
  assert.deepEqual(dropped.reasons.map(reason => reason.section_key), ['principles', 'rules']);
  // Back again: a section that returns continues its own numbering.
  committed(await importBoard(project, 2, BASE(), '回到原样'));
  assert.deepEqual((await versions(project, 'goals')).map(entry => entry.version), [1, 2]);

  const bad = await importBoard(project, 3, [section('goals', 0, '甲\n## 越界\n')], '备注');
  rejected(bad, 'section_body_invalid');
  await assert.rejects(() => importBoard(project, 3, [section('a', 0, 'x\n'), section('b', 0, 'y\n')]), /invalid_input/);
  await assert.rejects(() => importBoard(project, 3, [section('Bad-Name', 0, 'x\n')]), /invalid_input/);
  await assert.rejects(() => importBoard(project, 3, []), /invalid_input/);
});

test('导入后只有原则和规则锁定；通用板改显示设置不动内容版本', async () => {
  const project = await board();
  const names = ['preamble', 'principles', 'rules', 'goals', 'pipes', 'queue', 'division', 'nodes', 'dbbudget', 'legend',
    'howto', 'hooks', 'later', 'tool_backlog'];
  committed(await importBoard(project, 0, names.map((name, position) => section(name, position, `${name}\n`,
    { locked: name === 'principles' || name === 'rules', whole_file: name === 'tool_backlog' }))));
  assert.deepEqual((await read(project)).sections.filter(entry => entry.locked).map(entry => entry.section_key),
    ['principles', 'rules']);
  const version = (await row(project)).content_version;
  await call(me, 'whimwren_project_listing_set_v1', { project_id: project.id, listing: 'test' });
  assert.equal((await row(project)).content_version, version);
});

test('合并掉的项目：网页得 moved，密钥得 project_not_found', async () => {
  const project = await board({ imported: true });
  const target = await createProject();
  await admin.query('update public.whimwren_projects set merged_into_project_id=$2 where id=$1', [project.id, target.id]);
  assert.deepEqual(await view(project), { status: 'moved', project_id: target.id });
  rejected(await read(project), 'project_not_found');
});

test('门到库端到端：签名请求跑通四个操作，重放写、导入、改状态都不产生变化', async () => {
  const project = await board();
  const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_PUBLISHABLE_KEY: 'pk', WHIMWREN_DB_GATEWAY_TOKEN: 'gw' };
  const fetchImpl = async (url, init) => {
    const name = url.split('/rest/v1/rpc/')[1];
    try { return Response.json(await call(gateway, name, JSON.parse(init.body).p_input)); }
    catch (error) { return Response.json({ code: error.code, message: error.message }, { status: 400 }); }
  };
  const now = Date.parse('2026-12-25T00:00:00Z');
  const signed = async (op, input, bodies = {}) => {
    const body = { v: 1, project_id: project.id, thumbprint: project.key.thumbprint, op, input,
      issued_at: new Date(now).toISOString() };
    const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, project.key.pair.privateKey,
      Buffer.from(canon(body), 'utf8'));
    return JSON.stringify({ ...body, signature: Buffer.from(signature).toString('base64url'), bodies });
  };
  const send = async request => {
    const response = await door.handleProjectBoardV1(new Request('https://w.test' + door.PROJECT_BOARD_PATH,
      { method: 'POST', body: request }), env, { fetchImpl, now: () => now });
    return { http: response.status, body: await response.json() };
  };
  const sections = BASE();
  const replay = async (request, http, error) => {
    const before = await snapshot(project);
    const again = await send(request);
    assert.deepEqual([again.http, again.body.error_code], [http, error], JSON.stringify(again));
    assert.equal(await snapshot(project), before);
  };
  const imported = await signed('import', importInput(0, sections, '导入'), bodiesOf(sections));
  assert.equal((await send(imported)).http, 200);
  await replay(imported, 409, 'version_conflict');
  const opened = await signed('set_state', { expected_version: 1, state: 'open' });
  assert.equal((await send(opened)).http, 200);
  await replay(opened, 409, 'version_conflict');
  const wrote = await signed('write', writeInput(2, { goals: '端到端\n' }, ''), { goals: '端到端\n' });
  assert.equal((await send(wrote)).body.content_version, 3);
  await replay(wrote, 409, 'version_conflict');
  const got = await send(await signed('read', { sections: ['goals'] }));
  assert.deepEqual([got.http, got.body.sections[0].body], [200, '端到端\n']);
  // A database-side input refusal comes back as invalid_request.
  const invalid = await send(await signed('read', { surprise: 1 }));
  assert.deepEqual([invalid.http, invalid.body.error_code], [400, 'invalid_request']);
});

// New task board, database part (migration *_board_read_v1.sql, Task 503ec706): states, order and filters.
const readBoard = async (project, input = {}, user = owner) => (await admin.query(
  'select whimwren_private.board_read_v1($1,$2,$3::jsonb) result', [user, project.id, JSON.stringify(input)])).rows[0].result;
const titles = answer => answer.tasks.map(entry => entry.title);
const boardRow = (n, level, now, ...ids) =>
  `| ${n} | ${level} | 事项 ${n} | 执行层 | ${now} | ${ids.map(id => id.slice(0, 8)).join('、')} |\n`;
const HEAD = '| 顺序 | 级 | 事项 | 谁做 | 现在 | 编号 |\n|---|---|---|---|---|---|\n';
let minute = 0;
async function addTask(project, title, { depends_on, status = 'active' } = {}) {
  const id = uuid();
  minute += 1;
  await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,record_type,scope,project_id,type_fields,
    relations,lifecycle_status,status,created_at,record_schema_version,canonical_scope,source_refs,authority,confidence_reason,
    content_hash) values($1,$2,$3,$3,'task','project',$4,
    '{"execution_bucket":"next"}'::jsonb,$5::jsonb,$6,$7,timestamptz '2026-01-01'+make_interval(mins=>$8),1,
    'project:'||$4::uuid,'{}','observed','fixture',repeat('0',64))`,
  [id, owner, title, project.id, JSON.stringify(depends_on ? { depends_on } : {}), status,
    status === 'completed' ? 'done' : status, minute]);
  return id;
}
async function addClaim(task, { lifetime = '1 hour', label = '台式机', session = null, status = 'ACTIVE' } = {}) {
  const binding = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,
    context_keys) values($1,'synthetic','board-agent',$2,$3,$4) returning id`,
  [owner, hash(), ['context:read'], ['*']])).rows[0].id;
  await admin.query(`insert into whimwren_private.work_claims_v1(claim_id,user_id,task_id,context_key,holder_binding_id,write_set,
    fence,issued_at,expires_at,hard_deadline_at,status,idempotency_key,holder_label,holder_session_ref)
    values($1,$2,$3,'global',$4,array['work/fixture/**'],1,clock_timestamp()-interval '1 day',clock_timestamp()+$5::interval,
      clock_timestamp()+interval '1 day',$9,$6,$7,$8)`,
  [uuid(), owner, task, binding, lifetime, `board-claim-${uuid()}`, label, session, status]);
  return binding;
}
let pullNumber = 0;
async function addPull(task, status = 'active') {
  await admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status)
    values($1,'fixture/board',$2,$3,$4)`, [owner, ++pullNumber, task, status]);
}
async function withRows({ queue = '', later = '', tools = '' }) {
  const project = await board();
  return { project, fill: async () => committed(await importBoard(project, 0, [
    section('queue', 0, HEAD + (typeof queue === 'function' ? queue() : queue)),
    section('later', 1, HEAD + (typeof later === 'function' ? later() : later)),
    section('tool_backlog', 2, HEAD + (typeof tools === 'function' ? tools() : tools), { whole_file: true, emoji: '', title: '' }),
  ])) };
}

test('新看板：没有设置看板的项目也能读，六种状态加暂停各归各位', async () => {
  const plain = await createProject();
  await addTask(plain, '只有任务');
  const generic = await readBoard(plain);
  assert.deepEqual([generic.status, titles(generic), generic.tasks[0].state], ['ok', ['只有任务'], 'todo']);

  const t = {};
  const { project, fill } = await withRows({ queue: () => [
    boardRow(1, '🟠', '📋 已排队', t.todo), boardRow(2, '🟠', '▶️ 在跑', t.stale), boardRow(3, '🟠', '📋 已排队', t.claimed),
    boardRow(4, '🟠', '📋 已排队', t.queued), boardRow(5, '🟠', '🙋 等你点头', t.hand), boardRow(6, '🟠', '⛔ 卡住', t.stuck),
    boardRow(7, '🟠', '📏 等实测', t.measure), boardRow(8, '🟠', '🔔 等触发', t.bell), boardRow(9, '🟠', '⏸️ 搁置', t.paused),
    boardRow(10, '🟠', '📋 已排队', t.done),
  ].join('') });
  for (const key of ['todo', 'stale', 'claimed', 'queued', 'hand', 'stuck', 'measure', 'bell', 'paused']) t[key] = await addTask(project, key);
  t.done = await addTask(project, 'done', { status: 'completed' });
  t.asked = await addTask(project, 'asked');
  t.lapsed = await addTask(project, 'lapsed');
  t.unseen = await addTask(project, 'unseen');
  t.phantom = await addTask(project, 'phantom');
  t.nobody = await addTask(project, 'nobody');
  t.waits = await addTask(project, 'waits', { depends_on: [t.todo] });
  await fill();
  await addClaim(t.stale, { lifetime: '-1 hour' });
  await addClaim(t.queued);
  await addPull(t.queued);
  // An open pull request outlives the claim that opened it; a merged or closed one says nothing about new work.
  await addClaim(t.lapsed, { lifetime: '-1 hour' });
  await addPull(t.lapsed);
  // 'unknown' says only that CI has not reported on the pull request yet: its number may be wrong. It counts while the
  // claim that named it is live, and no longer, or the task would wait for ever.
  await addClaim(t.unseen);
  await addPull(t.unseen, 'unknown');
  await addClaim(t.phantom, { lifetime: '-1 hour' });
  await addPull(t.phantom, 'unknown');
  await addPull(t.nobody, 'unknown');
  await addPull(t.todo, 'merged');
  await addPull(t.claimed, 'closed');
  // Paused wins over a live claim.
  await addClaim(t.paused);
  const binding = await addClaim(t.claimed, { label: '甲' });
  await admin.query(`with receipt as (insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,
      object_type,object_id,version,metadata) values($1,$2,'global','owner_request_create','owner_request','fixture',1,'{}'::jsonb)
      returning id)
    insert into whimwren_private.owner_requests_v1(user_id,binding_id,idempotency_key,action,resources,task_id,status,created_at,
      expires_at,receipt_id) select $1,$2,'board-'||gen_random_uuid(),'work_claim.extra_claims',
      array['record:'||gen_random_uuid()],$3,'pending',clock_timestamp(),clock_timestamp()+interval '1 hour',receipt.id from receipt`,
  [owner, binding, t.asked]);

  const answer = await readBoard(project);
  assert.deepEqual(Object.fromEntries(answer.tasks.map(entry => [entry.title, entry.state])), {
    todo: 'todo', stale: 'todo', claimed: 'in_progress', queued: 'merging', lapsed: 'merging', unseen: 'merging',
    phantom: 'todo', nobody: 'todo',
    hand: 'waiting_owner', asked: 'waiting_owner', stuck: 'waiting_dependency', measure: 'waiting_dependency', bell: 'waiting_dependency', waits: 'waiting_dependency',
    paused: 'paused' });
  assert.deepEqual(answer.counts, { todo: 4, in_progress: 1, merging: 3, waiting_owner: 2, waiting_dependency: 4, paused: 1,
    completed: 1 });
  assert.equal(answer.tasks.find(entry => entry.title === 'claimed').holder, '甲');
  assert.equal(answer.tasks.find(entry => entry.title === 'stale').holder, undefined);
  assert.deepEqual(answer.tasks.find(entry => entry.title === 'waits').blocked_by, [{ id: t.todo, status: 'active' }]);
  assert.deepEqual(titles(await readBoard(project, { filter: 'completed' })), ['done']);
});

test('新看板：前置只认已完成；前置按它挡住的最急的任务排，互为前置也能读完', async () => {
  const t = {};
  const { project, fill } = await withRows({
    queue: () => boardRow(1, '🟡', '📋', t.plain) + boardRow(2, '🔴', '📋', t.urgent),
    later: () => boardRow(1, '🔵', '📋', t.root) + boardRow(2, '🔴', '📋', t.laterRed) });
  t.finished = await addTask(project, 'finished', { status: 'completed' });
  t.dropped = await addTask(project, 'dropped', { status: 'cancelled' });
  t.plain = await addTask(project, 'plain');
  t.laterRed = await addTask(project, 'laterRed');
  t.root = await addTask(project, 'root', { depends_on: [t.finished] });
  t.middle = await addTask(project, 'middle', { depends_on: [t.root] });
  t.urgent = await addTask(project, 'urgent', { depends_on: [t.middle] });
  t.lost = await addTask(project, 'lost', { depends_on: [t.dropped, 'not-an-id', uuid()] });
  t.ringA = await addTask(project, 'ringA');
  t.ringB = await addTask(project, 'ringB', { depends_on: [t.ringA] });
  await admin.query(`update public.whimwren_memories set relations=jsonb_build_object('depends_on',jsonb_build_array($2::text))
    where id=$1`, [t.ringA, t.ringB]);
  await fill();
  const answer = await readBoard(project);
  assert.deepEqual(titles(answer), ['root', 'plain', 'laterRed', 'middle', 'urgent', 'ringA', 'ringB', 'lost']);
  const root = answer.tasks[0];
  assert.deepEqual([root.state, root.level, root.effective_level, root.section], ['todo', 'P3', 'P0', 'later']);
  assert.deepEqual(answer.tasks.find(entry => entry.title === 'lost').blocked_by.map(entry => entry.status),
    ['cancelled', 'not_found', 'not_found']);
});

test('新看板：点名在最前，再按所在节、级别、先登记；一行多个编号都算，同一任务取第一行，坏行报数', async () => {
  const t = {};
  const { project, fill } = await withRows({
    queue: () => boardRow(1, '🔵', '📋', t.low) + boardRow(2, '🟠', '📋 一起做', t.first, t.second)
      + `| 3 | 🔴 | 多一格 | 甲 | 乙 | 📋 | ${t.broken.slice(0, 8)} |\n`,
    later: () => boardRow(1, '🔴', '⏸️', t.first) + boardRow(2, '⚪', '📋', t.white) + boardRow(3, '', '📋', t.blank),
    tools: () => boardRow(1, '🔴', '📋', t.tool) });
  for (const key of ['blank', 'white', 'tool', 'broken', 'low', 'first', 'second', 'named']) t[key] = await addTask(project, key);
  await fill();
  await call(me, 'whimwren_priority_custom_set_v1', { record_id: t.named, priority: 60, base_version: 0 });
  const answer = await readBoard(project);
  assert.deepEqual(titles(answer), ['named', 'first', 'second', 'low', 'white', 'blank', 'tool', 'broken']);
  assert.deepEqual([answer.unread_rows, answer.tasks[0].owner_priority, answer.tasks[1].progress], [1, 60, '📋 一起做']);
  assert.deepEqual(answer.tasks.map(entry => entry.position), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('新看板：几种情况碰在一起时按定好的先后；点名会带急它的前置；已完成的后完成的在前', async () => {
  const t = {};
  const { project, fill } = await withRows({ queue: () => [
    boardRow(1, '🟡', '🙋 等你点头', t.hand), boardRow(2, '🟡', '⏸️ 搁置', t.rest), boardRow(3, '🟡', '⛔ 卡住', t.stuck),
    boardRow(4, '🟡', '📋', t.alone), boardRow(5, '🟡', '📋', t.base), boardRow(6, '🟡', '📋', t.child),
  ].join('') });
  for (const key of ['hand', 'rest', 'stuck', 'alone', 'base', 'draining', 'root']) t[key] = await addTask(project, key);
  t.child = await addTask(project, 'child', { depends_on: [t.base] });
  t.named = await addTask(project, 'named', { depends_on: [t.root] });
  await addTask(project, '先完成', { status: 'completed' });
  await addTask(project, '后完成', { status: 'completed' });
  await fill();
  // Waiting for the Owner wins over a claim and a pull request; paused wins over waiting for the Owner's answer.
  await addClaim(t.hand);
  await addPull(t.hand);
  const binding = await addClaim(t.rest);
  await admin.query(`with receipt as (insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,
      object_type,object_id,version,metadata) values($1,$2,'global','owner_request_create','owner_request','fixture',1,'{}'::jsonb)
      returning id)
    insert into whimwren_private.owner_requests_v1(user_id,binding_id,idempotency_key,action,resources,task_id,status,created_at,
      expires_at,receipt_id) select $1,$2,'board-'||gen_random_uuid(),'work_claim.extra_claims',
      array['record:'||gen_random_uuid()],$3,'pending',clock_timestamp(),clock_timestamp()+interval '1 hour',receipt.id from receipt`,
  [owner, binding, t.rest]);
  // Somebody at work on a stuck row is at work; a claim being wound up still holds its task.
  await addClaim(t.stuck);
  await addClaim(t.draining, { status: 'DRAINING' });
  await call(me, 'whimwren_priority_custom_set_v1', { record_id: t.named, priority: 60, base_version: 0 });

  const answer = await readBoard(project);
  assert.deepEqual(answer.tasks.map(entry => [entry.title, entry.state]), [
    ['root', 'todo'], ['base', 'todo'], ['stuck', 'in_progress'], ['alone', 'todo'], ['draining', 'in_progress'],
    ['hand', 'waiting_owner'], ['named', 'waiting_dependency'], ['child', 'waiting_dependency'], ['rest', 'paused']]);
  assert.equal(answer.tasks[0].owner_priority, undefined);
  assert.deepEqual(titles(await readBoard(project, { filter: 'completed' })), ['后完成', '先完成']);
});

test('新看板：能按我的、待做、等你筛，分页不丢不重，错误的参数被拒', async () => {
  const project = await createProject();
  const ids = [];
  for (let n = 0; n < 25; n += 1) ids.push(await addTask(project, `第 ${n}`));
  await addClaim(ids[3], { session: 'session-a' });
  await addClaim(ids[4], { session: 'session-b' });
  const first = await readBoard(project);
  const second = await readBoard(project, { offset: 20 });
  assert.deepEqual([first.total, first.tasks.length, second.tasks.length], [25, 20, 5]);
  assert.equal(new Set([...first.tasks, ...second.tasks].map(entry => entry.id)).size, 25);
  assert.deepEqual(titles(await readBoard(project, { filter: 'mine', session_ref: 'session-a' })), ['第 3']);
  assert.equal((await readBoard(project, { filter: 'todo', limit: 1 })).total, 23);
  assert.equal((await readBoard(project, { filter: 'waiting_owner' })).total, 0);
  for (const input of [{ filter: 'mine' }, { filter: 'other' }, { filter: null }, { limit: 0 }, { limit: 51 }, { offset: -1 },
    { session_ref: 1 }, { surprise: 1 }, []]) {
    await assert.rejects(() => readBoard(project, input), /invalid_input/, JSON.stringify(input));
  }
});

test('新看板：别的账号读不到，并走的项目指向新项目，没有任何角色能直接调用', async () => {
  const project = await createProject();
  await addTask(project, '私有');
  rejected(await readBoard(project, {}, stranger), 'project_not_found');
  rejected(await readBoard({ id: uuid() }), 'project_not_found');
  const target = await createProject();
  await admin.query('update public.whimwren_projects set merged_into_project_id=$2 where id=$1', [project.id, target.id]);
  assert.deepEqual(await readBoard(project), { status: 'moved', project_id: target.id });
  const { rows } = await admin.query(`select r.rolname from pg_roles r where not r.rolsuper and r.rolname !~ '^pg_'
    and has_function_privilege(r.rolname,'whimwren_private.board_read_v1(uuid,uuid,jsonb)','EXECUTE')`);
  assert.deepEqual(rows, []);
});

// The door agents call (migration *_board_read_tool_v1.sql): the connection's own permissions decide.
const TOOL = 'whimwren_board_read';
async function addAgent(scopes, context_keys) {
  const token = hash();
  await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','board-reader',$2,$3,$4)`, [owner, token, scopes, context_keys]);
  return token;
}
const askBoard = async (token, input, client = gateway) => (await client.query(
  'select public.whimwren_board_read_v1($1,$2::jsonb) result', [token, JSON.stringify(input)])).rows[0].result;

test('读看板工具：有该项目读权限的连接读到同一块看板，没有的被拒', async () => {
  const project = await createProject();
  const elsewhere = await createProject();
  await addTask(project, '第一件');
  await addTask(project, '第二件');
  const all = await addAgent(['context:read'], ['*']);
  const one = await addAgent(['context:read'], [`project:${project.id}`]);
  const expected = await readBoard(project, { limit: 1 });
  assert.equal(expected.total, 2);
  for (const token of [all, one]) {
    assert.deepEqual(await askBoard(token, { project_id: project.id, limit: 1 }), expected);
  }
  const refused = async (token, project_id) => assert.rejects(() => askBoard(token, { project_id }),
    error => error.code === '42501', project_id);
  await refused(one, elsewhere.id);
  await refused(await addAgent(['context:write'], ['*']), project.id);
  await refused(hash(), project.id);
  // The owner comes from the connection: another account's project does not exist for it.
  const foreign = await createProject(other);
  rejected(await askBoard(all, { project_id: foreign.id }), 'project_not_found');
});

test('读看板工具：错误的参数被拒，只有网关能调用，账号授权的连接也能分发到', async () => {
  const project = await createProject();
  await addTask(project, '第一件');
  const token = await addAgent(['context:read'], ['*']);
  for (const input of [{}, { project_id: null }, { project_id: 'x' }, { project_id: [project.id] }, [], 'x', null,
    { project_id: project.id, surprise: 1 }, { project_id: project.id, filter: 'mine' }]) {
    await assert.rejects(() => askBoard(token, input), error => error.code === '22023' && error.message === 'invalid_input',
      JSON.stringify(input));
  }
  const { rows } = await admin.query(`select r.rolname from pg_roles r where not r.rolsuper and r.rolname !~ '^pg_'
    and has_function_privilege(r.rolname,'public.whimwren_board_read_v1(text,jsonb)','EXECUTE') order by 1`);
  assert.ok(rows.length >= 1 && rows.every(({ rolname }) => /^(clued|whimwren)_worker_gateway$/.test(rolname)),
    JSON.stringify(rows));
  const body = (await admin.query(
    `select pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure) body`)).rows[0].body;
  assert.equal(body.split(`when '${TOOL}' then return public.whimwren_board_read_v1(v_binding.token_hash,v_input);`).length, 2);
  assert.match(body, /when 'whimwren_response_reminders' then/);
  assert.match(body, /else raise exception 'unknown_oauth_tool'/);
});
