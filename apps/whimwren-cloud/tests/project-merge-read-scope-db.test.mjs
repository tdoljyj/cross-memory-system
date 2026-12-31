// Reading after a Project merge (migration 20261224221000, Task b6882898): search and the current action
// read the records of the Projects merged into a Project, under the scope each record already has, and
// authorization is still checked against that scope.
import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { CV1_STOP, testCredentialsToCv2 } from './issuer-credentials-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationName = '20261224221000_project_merge_read_scope_v1.sql';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

const owner = uuid();
const allToken = hash();
const clients = [];
let server, directory, admin, me, gateway, allSession;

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
// A connection that reads and writes only the given scopes.
async function binding(scopes) {
  const token = hash();
  const id = (await admin.query(`insert into public.whimwren_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic','reader',$2,$3,$4) returning id`,
  [owner, token, ['context:read', 'context:write'], scopes])).rows[0].id;
  return { token, id };
}
const restore = (token, contextKey) => rpc(token, 'whimwren_mcp_restore', { context_key: contextKey });
const createInput = (scope, title, content, type = 'note', fields = { note_kind: 'log' }) => ({ operation: 'create',
  record_type: type, record_schema_version: 1, lifecycle_status: 'active', scope, idempotency_key: uuid(),
  authority: 'observed', confidence_reason: 'fixture', source_refs: [], source_unavailable_reason: 'fixture',
  mutation: { title, content, type_fields: fields, relations: {} } });
const create = async (...args) => committed(await rpc(allToken, 'whimwren_record_mutate', createInput(...args))).target_refs[0].id;
const nowTask = (scope, title) => create(scope, title, title, 'task', { execution_bucket: 'now' });
async function appendEvent(scope, marker, eventType = 'action') {
  const resumed = await restore(allToken, scope);
  await rpc(allToken, 'whimwren_mcp_append_event', { context_key: scope, session_token: resumed.session_token,
    base_version: resumed.version, event_type: eventType, idempotency_key: uuid(), payload: { marker } });
}
const search = (input, token = allToken, session = allSession) =>
  rpc(token, 'whimwren_mcp_search_context', { session_token: session, ...input });
// A search from a session opened in the searched context itself.
async function searchIn(scope, query, token = allToken, extra = {}) {
  const session = (await restore(token, scope)).session_token;
  return search({ context_key: scope, query, include_history: true, ...extra }, token, session);
}
const records = result => result.results.filter(row => row.kind === 'record').map(row => [row.id, row.scope]).sort();
const events = result => result.results.filter(row => row.kind === 'event').map(row => row.scope).sort();
const action = async (scope, token = allToken) => (await restore(token, scope)).authoritative_current_action;

let lone, loneSession, loneBefore, loneAfter;
const loneSearches = async () => {
  const answers = [];
  for (const input of [{ query: 'lonemarker' }, { query: 'lonemarker', include_history: true },
    { query: 'lonemarker', include_history: true, limit: 2 }, { query: 'lonemarker', include_history: true, limit: 2, cursor: 2 }]) {
    answers.push(await search({ context_key: lone.scope, ...input }, allToken, loneSession));
  }
  return answers;
};

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-merge-read-'));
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
  allSession = (await restore(allToken, 'global')).session_token;
  // A Project that is never merged, searched before and after the migration.
  lone = await project('Lone');
  for (let i = 0; i < 4; i += 1) await create(lone.scope, `lonemarker ${i}`, 'lonemarker body');
  await appendEvent(lone.scope, 'lonemarker event');
  loneSession = (await restore(allToken, lone.scope)).session_token;
  loneBefore = await loneSearches();
  await apply(migrationName);
  // Later migrations may change the answer on purpose, so the comparison is with this one only.
  loneAfter = await loneSearches();
  for (const name of names.filter(name => name > migrationName)) {
    if (name === CV1_STOP) await testCredentialsToCv2(admin, [allToken]);
    await apply(name);
  }
  // The later migrations replace the gateway role, so the caller takes it again.
  await setWorkerGatewayCaller(gateway);
});

after(async () => {
  await Promise.allSettled(clients.map(client => client.end()));
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

test('a never merged Project is searched exactly as before', async () => {
  assert.ok(loneBefore[1].results.length >= 5, JSON.stringify(loneBefore[1]));
  assert.deepEqual(loneAfter, loneBefore);
});

let source, target, sourceNote, targetNote, sourceSessions;
async function mergedPair(label) {
  source = await project(`${label} Source`);
  target = await project(`${label} Target`);
  const marker = label.toLowerCase();
  sourceNote = await create(source.scope, `${marker}marker source`, `${marker}marker body`);
  targetNote = await create(target.scope, `${marker}marker target`, `${marker}marker body`);
  await appendEvent(source.scope, `${marker}marker event`);
  const sourceOnly = await binding([source.scope]);
  const targetOnly = await binding([target.scope]);
  sourceSessions = { sourceOnly, targetOnly, before: (await restore(sourceOnly.token, source.scope)).session_token };
  await merge(source, target);
}

test('a search of the target finds the records and events of the merged source under their own scope', async () => {
  await mergedPair('Find');
  const current = await searchIn(target.scope, 'findmarker', allToken, { include_history: false });
  assert.ok(records(current).some(([id]) => id === sourceNote), JSON.stringify(current));
  assert.ok(current.results.every(row => row.kind !== 'record' || row.authoritative), JSON.stringify(current));
  const result = await searchIn(target.scope, 'findmarker');
  assert.deepEqual(records(result), [[sourceNote, source.scope], [targetNote, target.scope]].sort(), JSON.stringify(result));
  assert.ok(events(result).includes(source.scope), JSON.stringify(result));
  assert.ok(result.scopes_searched.includes(source.scope), JSON.stringify(result.scopes_searched));
  assert.ok(result.scopes_searched.includes(target.scope));
});

test('a search by the source context still finds the source records', async () => {
  await mergedPair('Byold');
  const result = await searchIn(source.scope, 'byoldmarker');
  assert.ok(records(result).some(([id, scope]) => id === sourceNote && scope === source.scope), JSON.stringify(result));
});

test('a connection granted only the target sees nothing of the source', async () => {
  await mergedPair('Narrow');
  const result = await searchIn(target.scope, 'narrowmarker', sourceSessions.targetOnly.token);
  assert.deepEqual(records(result), [[targetNote, target.scope]], JSON.stringify(result));
  assert.deepEqual(events(result), [], JSON.stringify(result));
  assert.ok(!JSON.stringify(result).includes(source.id), JSON.stringify(result));
});

test('a connection granted only the source sees the source and not the target', async () => {
  await mergedPair('Only');
  const result = await search({ context_key: source.scope, query: 'onlymarker', include_history: true },
    sourceSessions.sourceOnly.token, sourceSessions.before);
  assert.deepEqual(records(result), [[sourceNote, source.scope]], JSON.stringify(result));
  assert.ok(!result.results.some(row => row.scope === target.scope), JSON.stringify(result));
  assert.ok(!JSON.stringify(result).includes(targetNote));
});

test('a search follows a chain of merges', async () => {
  const [a, b, c] = [await project('Chain A'), await project('Chain B'), await project('Chain C')];
  const note = await create(a.scope, 'chainmarker', 'chainmarker body');
  await merge(a, b);
  await merge(b, c);
  const result = await searchIn(c.scope, 'chainmarker');
  assert.deepEqual(records(result), [[note, a.scope]], JSON.stringify(result));
  const scopes = (await admin.query('select whimwren_private.project_merged_scopes_v1($1,$2) v', [owner, c.scope])).rows[0].v;
  assert.deepEqual([...scopes].sort(), [a.scope, b.scope, c.scope].sort());
});

test('a target without a now task offers the now task of the merged source', async () => {
  const [from, into] = [await project('Task Source'), await project('Task Target')];
  const task = await nowTask(from.scope, 'source now task');
  await merge(from, into);
  const value = await action(into.scope);
  assert.equal(value.status, 'RESOLVED', JSON.stringify(value));
  assert.deepEqual(value.source_refs.map(ref => [ref.id, ref.scope]), [[task, from.scope]], JSON.stringify(value));
});

test('of several merged sources the most recently updated now task is offered', async () => {
  const [first, second, into] = [await project('First Source'), await project('Second Source'), await project('Pick Target')];
  // The newer Task belongs to the source merged first, so neither merge order nor creation order decides.
  const older = await nowTask(second.scope, 'older task');
  const newer = await nowTask(first.scope, 'newer task');
  await admin.query(`update public.whimwren_memories set updated_at=case when id=$1
    then timestamptz '2026-01-01' else timestamptz '2026-01-02' end where id in ($1,$2)`, [older, newer]);
  await merge(first, into);
  await merge(second, into);
  const value = await action(into.scope);
  assert.deepEqual(value.source_refs?.map(ref => [ref.id, ref.scope]), [[newer, first.scope]], JSON.stringify(value));
});

test('a target with its own now task keeps it, whatever the source holds', async () => {
  const [from, into] = [await project('Own Source'), await project('Own Target')];
  await nowTask(from.scope, 'source task');
  await appendEvent(from.scope, 'source is blocked', 'blocker');
  const own = await nowTask(into.scope, 'own task');
  const before = await action(into.scope);
  await merge(from, into);
  const value = await action(into.scope);
  assert.equal(value.status, 'RESOLVED', JSON.stringify(value));
  assert.deepEqual(value.source_refs.map(ref => ref.id), [own], JSON.stringify(value));
  assert.deepEqual(value.action, before.action);
});

test('a source the connection may not read leaves the target result as it was', async () => {
  const [from, into] = [await project('Hidden Source'), await project('Hidden Target')];
  await nowTask(from.scope, 'hidden task');
  const targetOnly = await binding([into.scope]);
  const before = await action(into.scope, targetOnly.token);
  await merge(from, into);
  const value = await action(into.scope, targetOnly.token);
  assert.equal(value.status, before.status, JSON.stringify(value));
  assert.equal(value.status, 'NONE', JSON.stringify(value));
  assert.ok(!JSON.stringify(value).includes(from.id), JSON.stringify(value));
});

test('a connection granted only the source cannot write into the target after the merge', async (t) => {
  const [from, into] = [await project('Write Source'), await project('Write Target')];
  const sourceOnly = await binding([from.scope]);
  await merge(from, into);
  const written = async () => (await admin.query(`select count(*)::int n from public.whimwren_memories
    where user_id=$1 and canonical_scope=$2`, [owner, into.scope])).rows[0].n;
  for (const scope of [into.scope, from.scope]) {
    let outcome;
    try { outcome = await rpc(sourceOnly.token, 'whimwren_record_mutate', createInput(scope, 'intruder', 'intruder')); }
    catch (error) { outcome = { raised: error.message }; }
    t.diagnostic(`write with scope ${scope === into.scope ? 'target' : 'source'}: ${JSON.stringify(outcome).slice(0, 300)}`);
    if (scope === into.scope) assert.notEqual(outcome.status, 'committed', JSON.stringify(outcome));
    assert.equal(await written(), 0, JSON.stringify(outcome));
  }
});

test('the helper function is not callable by API roles', async () => {
  const roles = (await admin.query(`select r, has_function_privilege(r,'whimwren_private.project_merged_scopes_v1(uuid,text)','execute') ok
    from unnest(array['anon','authenticated','service_role']) r`)).rows;
  assert.deepEqual(roles.filter(entry => entry.ok), []);
});
