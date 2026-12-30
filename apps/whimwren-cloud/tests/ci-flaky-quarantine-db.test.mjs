import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { allowRawTestBindings } from './raw-binding-grants-fixture.mjs';
import { installReleaseIdentityFixture } from './release-identity-fixture.mjs';
import { GATEWAY_ROLE, FLAKY_QUARANTINE_SIGNATURE, assertGatewayCloseoutBoundary } from './worker-gateway-caller-fixture.mjs';

// Flaky tests on the server (migration 20261130160000_ci_flaky_quarantine_v1, Task 53bab9eb, plan
// PLAN-cicd-endstate-v3-20261130 section 2.2 庚′): the train records each run's "red, then green on the run
// again" fingerprints; one fingerprint on 3 different days, the last within 3 days, enters the quarantine
// list and opens a Whimwren defect; 3 days without a failure releases it and closes the defect. Jobs read the
// list anonymously. The entries of scripts/ci/ci-known-failures.json at the migration (that file is now deleted) were
// imported once as manual entries (the snapshot in the migration).

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '..', '..');
const MIGRATION = '20261130160000_ci_flaky_quarantine_v1.sql';
const REPO = 'tdoljyj/cross-memory-system';
const uuid = () => crypto.randomUUID();
const hash = () => crypto.randomBytes(32).toString('hex');
// The run times: day 0 is a constant 10:00 Beijing time (02:00 UTC), later than the migration's own time (when
// the manual entries entered); days are Beijing calendar days.
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const D0 = Date.parse('2099-01-01T02:00:00Z');
const at = (offset) => new Date(D0 + offset).toISOString();
const key = (name, extra = {}) => ({ suite: 'whimwren-cloud', file: `apps/whimwren-cloud/tests/${name}.test.mjs`,
  path: [name, 'a case'], fingerprint: crypto.createHash('sha256').update(name).digest('hex').slice(0, 16), ...extra });
const same = (a, b) => a.suite === b.suite && a.file === b.file && JSON.stringify(a.path) === JSON.stringify(b.path)
  && a.fingerprint === b.fingerprint;

test('ci flaky quarantine: three days in, three quiet days out, a defect each way, read anonymously', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-ci-flaky-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hash(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  const connect = async (role) => {
    const client = server.getPgClient(); clients.push(client); await client.connect();
    if (role) await client.query(`set role ${role}`);
    return client;
  };
  try {
    await startCluster(server);
    const admin = await connect();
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
    const names = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((name) => name.endsWith('.sql')).sort();
    for (const name of names) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await allowRawTestBindings(admin);
    assert.ok(names.includes(MIGRATION), 'the flaky quarantine migration is present');

    const anon = await connect('anon');
    // What a job reads: PostgREST, anon, no token, no identity needed.
    const list = async () => (await anon.query('select public.whimwren_ci_flaky_quarantine_v1() v')).rows[0].v.entries;
    const listed = async (k) => (await list()).filter((entry) => same(entry, k));
    // What the train records after a run on S: its source, its time and the job records' events.
    const record = async (source, offset, events, now = offset) => (await admin.query(
      'select whimwren_private.ci_flaky_record_v1($1,$2) v',
      [JSON.stringify({ source, at: at(offset), events }), at(now)])).rows[0].v;
    const flaky = (k) => ({ kind: 'flaky', ...k });
    const held = (k) => ({ kind: 'quarantined', ...k });
    const entry = async (k) => (await admin.query(`select entry_id,origin,released_at,defect_record_id,defect_problem
      from whimwren_private.ci_flaky_quarantine_v1 where suite=$1 and file=$2 and test_path=$3 and fingerprint=$4
      order by entered_at desc limit 1`, [k.suite, k.file, k.path, k.fingerprint])).rows[0];
    const defect = async (id) => (await admin.query(`select user_id,canonical_scope,record_type,lifecycle_status,title,content,
      type_fields->>'note_kind' kind from public.whimwren_memories where id=$1`, [id])).rows[0];

    // --- ④ The import: every entry of the snapshot the migration embeds is a manual entry, compared one by one. The list
    // lives on the server only, one source. ---
    const sql = await fs.readFile(path.join(root, 'supabase', 'migrations', MIGRATION), 'utf8');
    const known = JSON.parse(/\$clued_known_failures\$([\s\S]*?)\$clued_known_failures\$/.exec(sql)[1]);
    const imported = Object.entries(known).flatMap(([suite, entries]) => entries.map((e) => ({ suite, ...e })));
    const first = await list();
    assert.ok(imported.length > 0);
    for (const e of imported) {
      assert.deepEqual(first.filter((x) => same(x, e)).map((x) => x.origin), ['manual'], `${e.suite} ${e.file} ${e.path.join(' > ')}`);
    }
    assert.equal(first.length, imported.length, 'nothing but the imported entries before any run');
    assert.deepEqual(Object.keys(first[0]).sort(), ['file', 'fingerprint', 'origin', 'path', 'suite'], 'no defect id or reason in the read');
    assert.equal((await admin.query(`select count(*)::int n from whimwren_private.ci_flaky_quarantine_v1
      where origin='manual' and reason is not null and defect_record_id is null`)).rows[0].n, imported.length,
    'manual entries keep their reason and open no defect');

    // --- No identity yet: an entry still enters; the defect it cannot open is noted, not raised. ---
    const lone = key('lone');
    for (const day of [0, 1, 2]) await record(`lone-${day}`, day * DAY, [flaky(lone)]);
    assert.equal((await listed(lone)).length, 1, 'entered without the release identity');
    assert.equal((await entry(lone)).defect_problem, 'release_identity_missing');
    assert.equal((await entry(lone)).defect_record_id, null);

    // The identity of 20261119130000, written directly (20261211120000 retired the role it came from).
    const owner = uuid();
    await admin.query(`insert into auth.users(id,email,email_confirmed_at) values($1,'ci-flaky@example.invalid',now())`, [owner]);
    const release = (await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','old-release',$2,array['context:write'],array['*']) returning id`, [owner, hash()])).rows[0].id;
    await installReleaseIdentityFixture(admin, release, REPO);

    // No project configured for CI notices: the entry says so and nothing is written (ScopeModel §2.3).
    await admin.query("select whimwren_private.ci_flaky_defect_v1($1,'open')", [(await entry(lone)).entry_id]);
    assert.equal((await entry(lone)).defect_problem, 'ci_notice_project_missing');
    assert.equal((await entry(lone)).defect_record_id, null);
    const noticeProject = '0597aa60-9b98-4da6-a4ab-63d7705b632f'; // the one ci_notice_scope_v1 names
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
      certainty_status,confirmed_at,lifecycle_status) values($1,$2,'CI notices','ci notices',$3,'confirmed',now(),'active')`,
      [noticeProject, owner, `project:${noticeProject}`]);

    // --- ① Red then green on 3 different days, the last within 3 days: in the list, a defect opened. ---
    const k = key('flaky-one');
    let result = await record('run-1', 0, [flaky(k)]);
    assert.equal(result.status, 'recorded');
    assert.deepEqual(await listed(k), [], 'one day is not enough');
    result = await record('run-1', 0, [flaky(k)]);
    assert.equal(result.status, 'replayed', 'a run is recorded once');
    assert.equal((await admin.query('select count(*)::int n from whimwren_private.ci_flaky_events_v1 where file=$1', [k.file])).rows[0].n, 1);
    await record('run-2', 7 * HOUR, [flaky(k)]);
    assert.deepEqual(await listed(k), [], 'twice on one day is one day');
    // 23:30 Beijing (15:30 UTC) and 00:30 Beijing the next morning (16:30 UTC) are two Beijing days.
    await record('run-3', 13.5 * HOUR, [flaky(k)]);
    assert.deepEqual(await listed(k), [], 'still one Beijing day');
    await record('run-4', 14.5 * HOUR, [flaky(k)]);
    assert.deepEqual(await listed(k), [], 'two days are not enough');
    result = await record('run-5', 2 * DAY, [flaky(k)]);
    assert.deepEqual((await listed(k)).map((x) => x.origin), ['auto'], 'the third day enters it');
    const entered = await entry(k);
    assert.deepEqual(result.entered, [entered.entry_id]);
    assert.equal(entered.defect_problem, null);
    const opened = await defect(entered.defect_record_id);
    assert.deepEqual([opened.user_id, opened.canonical_scope, opened.record_type, opened.lifecycle_status, opened.kind],
      [owner, `project:${noticeProject}`, 'note', 'active', 'DEFECT']);
    assert.match(opened.title, /flaky-one/);
    assert.match(opened.content, new RegExp(k.fingerprint));
    // Another suite, file, path or fingerprint is another key: none of them entered.
    for (const other of [{ suite: 'source-v2-node' }, { file: 'apps/whimwren-cloud/tests/other.test.mjs' }, { path: ['flaky-one'] },
      { fingerprint: '0123456789abcdef' }]) assert.deepEqual(await listed({ ...k, ...other }), [], JSON.stringify(other));

    // 3 different days whose last is older than 3 days do not enter.
    const stale = key('stale');
    for (const day of [-12, -11, -10]) await record(`stale-${day}`, day * DAY, [flaky(stale)], 2 * DAY);
    assert.deepEqual(await listed(stale), [], 'the last time is more than 3 days back');

    // --- ② Quarantined, it still fails: that keeps it in; 3 days with no failure release it. ---
    await record('run-6', 3 * DAY, []);
    await record('run-7', 4 * DAY, [held(k)]);
    await record('run-8', 7 * DAY - HOUR, []);
    assert.equal((await listed(k)).length, 1, 'a failure on day 4 keeps it until day 7');
    result = await record('run-9', 7 * DAY + HOUR, []);
    assert.deepEqual(await listed(k), [], 'three days without a failure release it');
    assert.deepEqual(result.released.includes(entered.entry_id), true);
    assert.equal((await entry(k)).released_at !== null, true);
    assert.equal((await defect(entered.defect_record_id)).lifecycle_status, 'completed', 'its defect is closed');
    // Released, a new failure is not quarantined: the job blocks it. Earlier days do not count again.
    await record('run-10', 8 * DAY, [flaky(k)]);
    assert.deepEqual(await listed(k), [], 'one day after the release');
    await record('run-11', 9 * DAY, [flaky(k)]);
    result = await record('run-12', 10 * DAY, [flaky(k)]);
    assert.equal((await listed(k)).length, 1, 'three new days enter it again');
    const again = await entry(k);
    assert.notEqual(again.entry_id, entered.entry_id);
    assert.notEqual(again.defect_record_id, entered.defect_record_id, 'a new defect');
    assert.equal((await defect(again.defect_record_id)).lifecycle_status, 'active');

    // Manual entries leave by the same rule, counted from the first recorded run (no history before it).
    assert.equal((await list()).filter((x) => x.origin === 'manual').length, 0, 'no failure of a manual entry for 3 days');
    // The entry without a defect leaves without one.
    assert.deepEqual(await listed(lone), []);
    assert.equal((await entry(lone)).defect_record_id, null);

    // --- The input is checked; a bad call writes nothing. ---
    for (const events of [[{ ...flaky(k), fingerprint: 'XYZ' }], [{ ...flaky(k), kind: 'red' }], [{ ...flaky(k), path: [] }],
      [{ ...flaky(k), suite: '' }], 'x']) {
      await assert.rejects(() => record(`bad-${uuid()}`, 11 * DAY, events), /ci_flaky_record_input_invalid/);
    }
    await assert.rejects(() => admin.query('select whimwren_private.ci_flaky_record_v1($1)', [JSON.stringify({ at: at(0), events: [] })]),
      /ci_flaky_record_input_invalid/);

    // --- The surface: one anonymous reader, named in the boundary fixture; the rest is private. ---
    for (const role of ['anon', 'authenticated', 'service_role', GATEWAY_ROLE]) {
      assert.equal((await admin.query(`select has_function_privilege($1,'whimwren_private.ci_flaky_record_v1(jsonb,timestamptz)','EXECUTE') f`,
        [role])).rows[0].f, false, role);
      for (const table of ['ci_flaky_runs_v1', 'ci_flaky_events_v1', 'ci_flaky_quarantine_v1', 'ci_flaky_quarantine_list_v1']) {
        assert.equal((await admin.query(`select has_table_privilege($1,$2,'SELECT') t`, [role, `whimwren_private.${table}`])).rows[0].t,
          false, `${role} ${table}`);
      }
      assert.equal((await admin.query(`select has_function_privilege($1,$2,'EXECUTE') f`, [role, `public.${FLAKY_QUARANTINE_SIGNATURE}`]))
        .rows[0].f, role === 'anon', `${role} read`);
    }
    await assertGatewayCloseoutBoundary(admin);
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
