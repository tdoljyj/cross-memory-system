// Project rename (migration 20261224220000, Task c713fafc): the old name stays an alias, names and aliases are
// unique across the account's recognized unmerged Projects, and both project lists find a Project by alias.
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
import { setWorkerGatewayCaller, workerGatewayRpc } from './worker-gateway-caller-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationName = '20261224220000_project_rename_keeps_old_name_v1.sql';
const LISTS = ['whimwren_private.project_list_v2_for_owner(uuid,jsonb)', 'public.whimwren_project_list_v2(text,jsonb)'];
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const human = (sub, timestamp, extra = {}) => ({ sub, role: 'authenticated', session_id: 'sess-owner', aal: 'aal1',
  amr: [{ method: 'password', timestamp }], ...extra });

const owner = uuid();
const stranger = uuid();
const tokenHash = hash();
const clients = [];
let server, directory, admin, me, me2, other, delegated, gateway;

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
const send = async (input, client = me) => (await client.query(
  'select public.whimwren_user_project_mutate_v2($1::jsonb,$2) result', [JSON.stringify(input), sha(input)])).rows[0].result;
const row = async id => (await admin.query(
  'select name,normalized_name,aliases,version::int version,progress_status from public.whimwren_projects where id=$1', [id])).rows[0];
const mutate = async (id, operation, mutation = {}, extra = {}, client = me) => send({ operation, project_schema_version: 2,
  canonical_project_id: id, base_version: (await row(id)).version, idempotency_key: uuid(), mutation, ...extra }, client);
const rename = (id, name, client = me) => mutate(id, 'update', { name }, {}, client);
const createInput = (id, name, extra = {}) => ({ operation: 'create', project_schema_version: 2, canonical_project_id: id,
  idempotency_key: uuid(), mutation: { name, progress_status: 'active', ...extra } });
const committed = result => { assert.equal(result.status, 'committed', JSON.stringify(result)); return result; };
const rejected = (result, code) => {
  assert.equal(result.status, 'rejected', JSON.stringify(result));
  assert.equal(result.error_code, code);
};
async function project(name, extra, client = me) {
  const id = uuid();
  committed(await send(createInput(id, name, extra), client));
  return id;
}
const listed = async query => (await me.query('select public.whimwren_user_project_list_v2($1::jsonb) result',
  [JSON.stringify({ query })])).rows[0].result.projects.map(entry => entry.id);
const tokenListed = async query => (await workerGatewayRpc(gateway, 'whimwren_project_list_v2', tokenHash, { query }))
  .projects.map(entry => entry.id);
const scope = async name => (await admin.query('select whimwren_private.event_canonical_scope($1,$2) scope',
  [owner, `project:${name}`])).rows[0].scope;

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-project-rename-'));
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
  const apply = async name => {
    try { await admin.query(await fs.readFile(path.join(migrations, name), 'utf8')); }
    catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
  };
  for (const name of names.filter(name => name < migrationName)) await apply(name);
  // Production keeps some function bodies with CRLF line breaks; the migration must still patch them.
  for (const signature of LISTS) {
    const body = (await admin.query('select pg_get_functiondef($1::regprocedure) v', [signature])).rows[0].v;
    await admin.query(body.replace(/\r?\n/g, '\r\n'));
  }
  for (const name of names.filter(name => name >= migrationName)) await apply(name);
  await allowRawTestBindings(admin);
  await admin.query(`insert into auth.users(id,email,email_confirmed_at)
    values($1,'rename@example.invalid',now()),($2,'rename-other@example.invalid',now())`, [owner, stranger]);
  me = await signIn(owner);
  me2 = await signIn(owner);
  other = await signIn(stranger);
  delegated = await signIn(owner, { client_id: uuid() });
  await admin.query(`insert into public.whimwren_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic','rename-agent',$2,$3,$4)`,
  [owner, tokenHash, ['context:read', 'context:write'], ['*']]);
  gateway = await connect();
  await setWorkerGatewayCaller(gateway);
});

after(async () => {
  await Promise.allSettled(clients.map(client => client.end()));
  if (server) await stopCluster(server);
  if (directory) await removeTestDirectory(directory);
});

test('a renamed Project is still found by its old name', async () => {
  const id = await project('clued');
  committed(await rename(id, 'Whimwren'));
  assert.deepEqual((await row(id)).aliases, ['clued']);
  assert.equal(await scope('clued'), `project:${id}`);
  assert.equal(await scope('Whimwren'), `project:${id}`);
  for (const query of ['clued', 'CLUE', 'Whimwren']) {
    assert.deepEqual(await listed(query), [id], `owner list: ${query}`);
    assert.deepEqual(await tokenListed(query), [id], `token list: ${query}`);
  }
});

test('an old name with spaces keeps its normalized text key too', async () => {
  const id = await project('Old Spaced Name');
  committed(await rename(id, 'Fresh Spaced'));
  assert.deepEqual((await row(id)).aliases, ['Old Spaced Name', 'oldspacedname']);
  assert.equal(await scope('oldspacedname'), `project:${id}`);
  assert.equal(await scope('old spaced name'), `project:${id}`);
});

test('a rename that only drops spaces keeps the old spelling findable', async () => {
  const id = await project('Probe Cloud');
  committed(await rename(id, 'ProbeCloud'));
  assert.deepEqual((await row(id)).aliases, ['Probe Cloud']);
  assert.equal(await scope('Probe Cloud'), `project:${id}`);
  assert.deepEqual(await listed('Probe Cloud'), [id]);
  assert.deepEqual(await tokenListed('Probe Cloud'), [id]);
});

test('an old spelling survives a later rename to the same letters', async () => {
  const id = await project('Zed Core');
  committed(await rename(id, 'Interim'));
  committed(await rename(id, 'zed-core'));
  assert.deepEqual((await row(id)).aliases, ['Zed Core', 'zedcore', 'Interim']);
  assert.equal(await scope('Zed Core'), `project:${id}`);
});

test('a merge into a renamed Project keeps every old spelling of the target', async () => {
  const source = await project('Small Source');
  const target = await project('Big Target');
  committed(await rename(target, 'New Target'));
  committed(await mutate(source, 'merge', {}, { target_project_id: target, target_base_version: (await row(target)).version }));
  assert.deepEqual((await row(target)).aliases, ['Big Target', 'bigtarget', 'Small Source']);
  assert.equal(await scope('Big Target'), `project:${target}`);
  assert.equal(await scope('bigtarget'), `project:${target}`);
});

test('a new name may not be another Project name or alias, dismissed ones included', async () => {
  const holder = await project('Holder', { aliases: ['Kept Alias'] });
  const gone = await project('Gone', { aliases: ['Gone Alias'] });
  committed(await mutate(gone, 'delete'));
  const mover = await project('Mover');
  for (const [name, taken] of [['kept-alias', holder], ['KEPTALIAS', holder], ['gone alias', gone], ['holder', holder]]) {
    rejected(await rename(mover, name), `project_name_taken:${taken}`);
  }
  rejected(await mutate(mover, 'update', { aliases: ['Kept Alias'] }), `project_name_taken:${holder}`);
  assert.equal((await row(mover)).name, 'Mover');
  // Another account's names are its own.
  await project('Theirs', { aliases: ['Their Alias'] }, other);
  committed(await rename(mover, 'Their Alias'));
});

test('a new Project may not take another Project name or alias', async () => {
  const holder = await project('Taken Holder', { aliases: ['Taken Alias'] });
  rejected(await send(createInput(uuid(), 'taken-alias')), `project_name_taken:${holder}`);
  rejected(await send(createInput(uuid(), 'Distinct', { aliases: ['TAKEN ALIAS'] })), `project_name_taken:${holder}`);
  rejected(await send(createInput(uuid(), 'Distinct', { aliases: ['takenholder'] })), `project_name_taken:${holder}`);
  // The bounded v1 client path: a confirmed insert is recognized right after it.
  await assert.rejects(admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
    certainty_status,confirmed_at,lifecycle_status) values($1,$2,'Taken Alias','takenalias',$3,'confirmed',now(),'active')`,
  [uuid(), owner, `project:${uuid()}`]), new RegExp(`project_name_taken:${holder}`));
});

test('a punctuation-only name is invalid', async () => {
  const id = await project('Punctuated');
  rejected(await rename(id, '---'), 'invalid_project_name');
  rejected(await send(createInput(uuid(), '!!!')), 'invalid_project_name');
});

test('rename is refused when the alias list is full', async () => {
  const aliases = Array.from({ length: 20 }, (_, index) => `full-alias-${index}`);
  const id = await project('Full House', { aliases });
  rejected(await rename(id, 'Fuller House'), 'rename_alias_limit_exceeded');
  assert.equal((await row(id)).name, 'Full House');
  assert.equal((await row(id)).aliases.length, 20);
});

test('two concurrent writers cannot both take one name', async () => {
  const first = await project('Race One');
  const second = await project('Race Two');
  const input = { operation: 'update', project_schema_version: 2, canonical_project_id: second, base_version: 1,
    idempotency_key: uuid(), mutation: { aliases: ['contested'] } };
  await me.query('begin');
  let pending;
  try {
    committed(await rename(first, 'Contested'));
    pending = send(input, me2);
    await until(async () => (await admin.query(
      `select count(*)::int n from pg_locks where locktype='advisory' and not granted`)).rows[0].n === 1,
    'the second writer waiting on the first');
    await me.query('commit');
  } catch (error) { await me.query('rollback'); throw error; }
  rejected(await pending, `project_name_taken:${first}`);
  assert.deepEqual((await row(second)).aliases, []);
});

test('renaming back, case changes and repeated updates', async () => {
  const id = await project('Alpha');
  committed(await rename(id, 'Beta'));
  committed(await rename(id, 'Alpha'));
  assert.deepEqual((await row(id)).aliases, ['Beta']);
  committed(await rename(id, 'ALPHA'));
  assert.equal((await row(id)).name, 'ALPHA');
  assert.deepEqual((await row(id)).aliases, ['Beta']);
});

test('version, terminal state, other accounts and OAuth clients are still refused', async () => {
  const id = await project('Guarded');
  rejected(await mutate(id, 'update', { name: 'Stale' }, { base_version: 9 }), 'project_version_conflict');
  rejected(await rename(id, 'Stolen', other), 'project_not_found');
  await assert.rejects(rename(id, 'Delegated', delegated), /direct_human_session_required/);
  committed(await mutate(id, 'complete'));
  rejected(await rename(id, 'Finished'), 'terminal_project_read_only');
  assert.equal((await row(id)).name, 'Guarded');
});

test('merge still moves the source names onto the target', async () => {
  const source = await project('Merge Source', { aliases: ['Merge Nickname'] });
  const target = await project('Merge Target');
  committed(await mutate(source, 'merge', {}, { target_project_id: target, target_base_version: 1 }));
  assert.deepEqual((await row(target)).aliases, ['Merge Source', 'Merge Nickname']);
  assert.deepEqual(await listed('Merge Nickname'), [target]);
});

test('an existing name collision does not block unrelated updates', async () => {
  const one = await project('Historic One');
  const two = await project('Historic Two');
  await admin.query('set session_replication_role=replica');
  await admin.query(`update public.whimwren_projects set aliases=array['Historic Two'] where id=$1`, [one]);
  await admin.query('set session_replication_role=origin');
  committed(await mutate(one, 'update', { progress_status: 'paused' }));
  committed(await mutate(two, 'update', { progress_status: 'paused' }));
  committed(await mutate(one, 'update', { aliases: ['Historic Two', 'Historic Extra'] }));
});

// A name that was already shared before the guard existed cannot be written through it.
async function collide(id, alias) {
  await admin.query('set session_replication_role=replica');
  await admin.query('update public.whimwren_projects set aliases=array[$2] where id=$1', [id, alias]);
  await admin.query('set session_replication_role=origin');
}
const mergeInto = async (source, target, client = me) => mutate(source, 'merge', {},
  { target_project_id: target, target_base_version: (await row(target)).version }, client);

test('two sources that share a historical name are merged one after the other', async () => {
  const [one, two, target] = [await project('Twin One'), await project('Twin Two'), await project('Twin Target')];
  await collide(one, 'Twin Shared');
  await collide(two, 'Twin Shared');
  committed(await mergeInto(one, target));
  committed(await mergeInto(two, target));
  assert.deepEqual([...(await row(target)).aliases].sort(), ['Twin One', 'Twin Shared', 'Twin Two']);
});

test('after a merge a third Project still cannot take a merged name by rename or alias', async () => {
  const [source, target, third] = [await project('Lift Source'), await project('Lift Target'), await project('Lift Third')];
  committed(await mergeInto(source, target));
  rejected(await rename(third, 'Lift Source'), `project_name_taken:${target}`);
  rejected(await rename(third, 'lift-source'), `project_name_taken:${target}`);
  rejected(await mutate(third, 'update', { aliases: ['Lift Source'] }), `project_name_taken:${target}`);
  assert.deepEqual([(await row(third)).name, (await row(third)).aliases], ['Lift Third', []]);
});

test('ten Projects merged into one and renamed leave one Project that answers to every name', async () => {
  const account = uuid();
  await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'rename-ten@example.invalid',now())`,
    [account]);
  const mine = await signIn(account);
  const target = await project('clued', {}, mine);
  const sources = [];
  for (let i = 0; i < 10; i += 1) sources.push(await project(`Ten Source ${i}`, {}, mine));
  for (const source of sources) committed(await mergeInto(source, target, mine));
  committed(await rename(target, 'Whimwren', mine));
  const left = (await admin.query(`select id,name,aliases from public.whimwren_projects
    where user_id=$1 and merged_into_project_id is null`, [account])).rows;
  assert.deepEqual(left.map(entry => [entry.id, entry.name]), [[target, 'Whimwren']]);
  const names = ['clued', 'Whimwren', ...sources.map((_, i) => `Ten Source ${i}`)];
  for (const name of names) {
    assert.equal((await admin.query('select whimwren_private.event_canonical_scope($1,$2) scope',
      [account, `project:${name}`])).rows[0].scope, `project:${target}`, name);
  }
});

test('a source already called by the new name does not block the rename', async () => {
  const [source, target] = [await project('Coming Name'), await project('Present Name')];
  committed(await mergeInto(source, target));
  committed(await rename(target, 'Coming Name'));
  const value = await row(target);
  assert.equal(value.name, 'Coming Name');
  assert.ok(value.aliases.includes('Present Name') && !value.aliases.includes('Coming Name'),
    JSON.stringify(value.aliases));
  assert.equal(await scope('Coming Name'), `project:${target}`);
  assert.equal(await scope('Present Name'), `project:${target}`);
});

test('patched list functions carry no CRLF', async () => {
  const left = (await admin.query(`select s from unnest($1::text[]) s
    where strpos(pg_get_functiondef(s::regprocedure),chr(13))>0`, [LISTS])).rows;
  assert.deepEqual(left, []);
});

test('the guard function is not callable by API roles', async () => {
  const roles = (await admin.query(`select r, has_function_privilege(r,'whimwren_private.project_name_guard_v1()','execute') ok
    from unnest(array['anon','authenticated','service_role']) r`)).rows;
  assert.deepEqual(roles.filter(entry => entry.ok), []);
});
