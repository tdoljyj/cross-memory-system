import { stopCluster, startCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import pg from 'pg';

// Release door v1 in the production release workflow (FABLE-release-identity-
// autonomous-20261119 §1.2, §2 and §3.1 tests 8 to 12). The workflow's own
// bash steps run unchanged against a throwaway database: `docker` on PATH hands
// `postgres:17-alpine psql ...` to release-door-psql-fixture.mjs, because the
// embedded package has no psql binary.
//
// The door here is a stand-in with the agreed signature,
// whimwren_private.release_door_v1(p_input jsonb) returns jsonb, and the agreed
// answers ({status, consumed, grant} or {status, consumed: false,
// owner_request}; probe and request_only). The real door is PR-A's install
// migration; these tests prove what the workflow does around any door.

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(appRoot, '../..');
const workflow = (await fs.readFile(path.join(repoRoot, '.github/workflows/whimwren-cloud-production-release.yml'), 'utf8'))
  .replace(/\r\n?/g, '\n');
const psqlFixture = fileURLToPath(new URL('./release-door-psql-fixture.mjs', import.meta.url)).split(path.sep).join('/');
const REPOSITORY = 'tdoljyj/cross-memory-system';
const SHA = 'c'.repeat(40);
const md5 = (text) => crypto.createHash('md5').update(text).digest('hex');

const steps = workflow.split(/\n      - /).slice(1);
function stepScript(name) {
  const step = steps.find((s) => s.startsWith(`name: ${name}\n`));
  assert.ok(step, `workflow step ${name}`);
  const body = step.slice(step.indexOf('run: |\n') + 'run: |\n'.length);
  return body.split('\n').map((line) => line.replace(/^ {10}/, '')).join('\n');
}

const DOOR_INSTALL = `create schema if not exists whimwren_private;
create table whimwren_private.release_door_fixture_settings(auto_approve boolean not null);
insert into whimwren_private.release_door_fixture_settings values (true);
create table whimwren_private.release_door_fixture_grants(grant_id uuid primary key default gen_random_uuid(),
  action text not null, resources jsonb not null, uses integer not null default 0, max_uses integer not null);
create table whimwren_private.release_door_fixture_requests(request_id uuid primary key default gen_random_uuid(),
  action text not null, resources jsonb not null);
create table whimwren_private.release_door_fixture_receipts(n bigserial primary key, grant_id uuid not null, input jsonb not null);
create table whimwren_private.release_identity_v1(repository text primary key);
insert into whimwren_private.release_identity_v1 values ('tdoljyj/cross-memory-system');
create function whimwren_private.release_door_v1(p_input jsonb) returns jsonb language plpgsql as $door$
declare
  v_grant whimwren_private.release_door_fixture_grants;
  v_request uuid;
begin
  -- Input checks as PR-A's door (20261119130000_release_door_db_identity_v1): known keys only, probe alone.
  if exists(select 1 from jsonb_object_keys(p_input) k
        where k not in ('action', 'resources', 'with', 'probe', 'request_only', 'run_id', 'run_attempt'))
      or (p_input ? 'probe' and exists(select 1 from jsonb_object_keys(p_input) k where k not in ('probe', 'run_id', 'run_attempt')))
      or (p_input ? 'run_id' and p_input->>'run_id' !~ '^[1-9][0-9]{0,19}$')
      or (p_input ? 'run_attempt' and p_input->>'run_attempt' !~ '^[1-9][0-9]{0,5}$') then
    raise exception 'release_door_input_invalid';
  end if;
  -- The door's own configuration, as PR-A's door: the registered identity, read before a probe is answered.
  if not exists(select 1 from whimwren_private.release_identity_v1) then
    raise exception 'release_door_identity_missing' using errcode = '55000';
  end if;
  if coalesce((p_input->>'probe')::boolean, false) then
    return jsonb_build_object('status', 'ok', 'probe', true);
  end if;
  if jsonb_typeof(p_input->'resources') is distinct from 'array' or p_input->>'action' is null then
    raise exception 'release_door_input_invalid';
  end if;
  if not coalesce((p_input->>'request_only')::boolean, false) then
    if (select auto_approve from whimwren_private.release_door_fixture_settings) then
      insert into whimwren_private.release_door_fixture_grants(action, resources, max_uses)
        values (p_input->>'action', p_input->'resources', 1) returning * into v_grant;
    else
      select * into v_grant from whimwren_private.release_door_fixture_grants
        where action = p_input->>'action' and resources = p_input->'resources' and uses < max_uses
        order by grant_id limit 1 for update;
    end if;
    if v_grant.grant_id is not null then
      update whimwren_private.release_door_fixture_grants set uses = uses + 1 where grant_id = v_grant.grant_id;
      insert into whimwren_private.release_door_fixture_receipts(grant_id, input) values (v_grant.grant_id, p_input);
      return jsonb_build_object('status', 'ok', 'consumed', true,
        'grant', jsonb_build_object('grant_id', v_grant.grant_id, 'use', v_grant.uses + 1, 'max_uses', v_grant.max_uses));
    end if;
  end if;
  select request_id into v_request from whimwren_private.release_door_fixture_requests
    where action = p_input->>'action' and resources = p_input->'resources';
  if v_request is null then
    insert into whimwren_private.release_door_fixture_requests(action, resources)
      values (p_input->>'action', p_input->'resources') returning request_id into v_request;
  end if;
  return jsonb_build_object('status', 'ok', 'consumed', false, 'owner_request', jsonb_build_object(
    'request_id', v_request, 'status', 'pending', 'confirm_path', '/confirm/' || v_request));
end
$door$;
`;
const INSTALL = '20990101000000_fixture_release_door.sql';

test('release door v1: the release workflow consumes, probes and boots the door inside the migration transaction',
  { timeout: 600000 }, async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-release-door-flow-'));
    const password = crypto.randomBytes(16).toString('hex');
    const server = newCluster({ databaseDir: path.join(directory, 'db'), user: 'postgres', password,
      persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS], onLog() {}, onError(message) { process.stderr.write(message + '\n'); } });
    const clients = [];
    try {
      await startCluster(server);
      const admin = server.getPgClient();
      clients.push(admin);
      await admin.connect();

      // A fake `docker` whose only image is the workflow's psql.
      const bin = path.join(directory, 'bin');
      await fs.mkdir(bin);
      await fs.writeFile(path.join(bin, 'docker'), '#!/usr/bin/env bash\n' +
        'while [ "$#" -gt 0 ] && [ "$1" != postgres:17-alpine ]; do shift; done\n' +
        '[ "$#" -ge 2 ] && [ "$2" = psql ] || { echo "docker stand-in: only postgres:17-alpine psql" >&2; exit 97; }\n' +
        `shift 2\nexec node "${psqlFixture}" "$@"\n`, { mode: 0o755 });

      let databases = 0, scripts = 0;
      // One database and one checkout per case: migrations under
      // apps/whimwren-cloud/supabase/migrations, the grant script under scripts/ci.
      async function fresh({ door = false, autoApprove = true } = {}) {
        const name = `flow_${++databases}`;
        await admin.query(`create database ${name}`);
        const db = new pg.Client({ connectionString: `postgresql://postgres:${password}@127.0.0.1:${server.options.port}/${name}` });
        clients.push(db);
        await db.connect();
        await db.query('create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[])');
        if (door) {
          await db.query(DOOR_INSTALL);
          await db.query('update whimwren_private.release_door_fixture_settings set auto_approve = $1', [autoApprove]);
        }
        const checkout = path.join(directory, name);
        const migrations = path.join(checkout, 'apps/whimwren-cloud/supabase/migrations');
        await fs.mkdir(migrations, { recursive: true });
        await fs.mkdir(path.join(checkout, 'scripts/ci'), { recursive: true });
        await fs.copyFile(path.join(repoRoot, 'scripts/ci/whimwren-release-door.mjs'), path.join(checkout, 'scripts/ci/whimwren-release-door.mjs'));
        const summary = path.join(checkout, 'summary.md');
        const write = (file, text) => fs.writeFile(path.join(migrations, file), text);
        const run = (stepName, cwd, env) => {
          const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|node_options|github_.*|clued_.*|whimwren_.*|release_.*|migrations)$/i.test(key)));
          // From a file, not -c: on Windows a command line ends at 8191 characters and the step is longer than that.
          const script = path.join(checkout, `step-${++scripts}.sh`);
          writeFileSync(script, stepScript(stepName));
          const result = spawnSync('bash', [script.split(path.sep).join('/')], { cwd, encoding: 'utf8', env: { ...base,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ''}`,
            WHIMWREN_MIGRATION_DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:${server.options.port}/${name}`,
            WHIMWREN_CONFIRM_ORIGIN: 'https://whimwren.com', GITHUB_REPOSITORY: REPOSITORY, GITHUB_SHA: SHA,
            GITHUB_RUN_ID: '4242', GITHUB_RUN_ATTEMPT: '1', GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: checkout.split(path.sep).join('/'), ...env } });
          return { status: result.status, out: `${result.stdout}\n${result.stderr}` };
        };
        const migrate = (files) => run('Apply the named migrations', path.join(checkout, 'apps/whimwren-cloud'), { MIGRATIONS: files.join(',') });
        const deploy = () => run('Consume the Owner Grant for this commit', checkout, {});
        const value = async (sql, params = []) => Object.values((await db.query(sql, params)).rows[0] ?? {})[0];
        const ledger = () => value('select count(*)::int from supabase_migrations.schema_migrations');
        const doorExists = () => value("select to_regprocedure('whimwren_private.release_door_v1(jsonb)') is not null");
        const receipts = () => value('select count(*)::int from whimwren_private.release_door_fixture_receipts');
        const halt = () => fs.readFile(path.join(checkout, 'apps/whimwren-cloud/.sites-runtime/release-evidence/migrate-halt.json'), 'utf8')
          .then(JSON.parse, () => null);
        return { db, write, migrate, deploy, value, ledger, doorExists, receipts, summary, halt };
      }
      const resource = (file) => `repo:${REPOSITORY}/${SHA}/apps/whimwren-cloud/supabase/migrations/${file}`;

      // PR-C (FABLE-release-identity-autonomous-20261119 §3): the bootstrap is done, the install branch is gone.
      await t.test('8: without the door no migration runs, not even one that would bring the door', async () => {
        const c = await fresh();
        await c.write(INSTALL, DOOR_INSTALL);
        const r = c.migrate([INSTALL]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /发布门 whimwren_private\.release_door_v1 不在生产库里/);
        assert.deepEqual([await c.doorExists(), await c.ledger()], [false, 0]);
      });

      // Task 57445713 hardening: a short name counts as applied only when it is recorded exactly once with this text,
      // and as not applied only when it is not recorded at all; anything else is refused and every md5 it has is named.
      // The old reading joined the md5s with string_agg, which drops a row with no statements, and read the row back
      // after the commit by its version alone, which misses a second row of the same name.
      await t.test('md5: a file must be recorded exactly once, before it runs and after it committed', async () => {
        const c = await fresh({ door: true });
        const twice = '20990107000000_twice.sql', twiceText = 'create table twice_table(x int);\n';
        await c.write(twice, twiceText);
        await c.db.query(`insert into supabase_migrations.schema_migrations(version, name, statements)
          values ('20990107000001', 'twice', null), ('20990107000002', 'twice', array[$1])`, [twiceText]);
        let r = c.migrate([twice]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, new RegExp(`twice is recorded in production 2 times \\(md5 null,${md5(twiceText)}\\)`));
        assert.deepEqual([await c.ledger(), await c.receipts(), await c.value("select to_regclass('twice_table') is null")], [2, 0, true]);

        // Recorded once without statements: not "not applied", so it is not run a second time.
        const blank = '20990107000003_blank.sql';
        await c.write(blank, 'create table blank_table(x int);\n');
        await c.db.query(`insert into supabase_migrations.schema_migrations(version, name, statements) values ('20990107000004', 'blank', null)`);
        r = c.migrate([blank]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /blank is recorded in production with other text \(md5 null\)/);
        assert.deepEqual([await c.ledger(), await c.receipts(), await c.value("select to_regclass('blank_table') is null")], [3, 0, true]);

        // A file that records its own name a second time commits, but the run reads both rows back and fails.
        const sneaky = '20990107000005_sneaky.sql';
        await c.write(sneaky, "insert into supabase_migrations.schema_migrations(version, name, statements) values ('20990107000006', 'sneaky', array['x']);\n");
        r = c.migrate([sneaky]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /sneaky is recorded 2 times after this run \(md5 [0-9a-f]{32},[0-9a-f]{32}\)/);
        assert.doesNotMatch(r.out, /Applied sneaky/);
      });

      await t.test('9: no grant and auto-approval off: the first migration rolls back and leaves one pending request with its link', async () => {
        const c = await fresh({ door: true, autoApprove: false });
        const file = '20990102000000_add_table.sql';
        await c.write(file, 'create table pending_table(x int);\n');
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const r = c.migrate([file]);
          assert.notEqual(r.status, 0, r.out);
          assert.match(r.out, /https:\/\/whimwren\.com\/confirm\/[0-9a-f-]{36}/);
          assert.deepEqual([await c.ledger(), await c.value("select to_regclass('pending_table') is null"), await c.receipts()], [0, true, 0]);
          assert.equal(await c.value('select count(*)::int from whimwren_private.release_door_fixture_requests'), 1, `attempt ${attempt} reuses one request`);
        }
        assert.deepEqual(await c.value('select resources from whimwren_private.release_door_fixture_requests'), [resource(file)]);
      });

      await t.test('10: a migration that breaks the door cannot commit', async () => {
        const c = await fresh({ door: true });
        for (const [file, text] of [['20990103000000_drop_door.sql', 'drop function whimwren_private.release_door_v1(jsonb);\n'],
          ['20990103000001_hollow_door.sql', "create or replace function whimwren_private.release_door_v1(p_input jsonb) returns jsonb language sql as $$ select '{\"status\": \"broken\"}'::jsonb $$;\n"]]) {
          await c.write(file, text);
          const r = c.migrate([file]);
          assert.notEqual(r.status, 0, r.out);
          assert.equal(await c.doorExists(), true);
          assert.equal(await c.ledger(), 0);
          assert.equal(await c.receipts(), 0, 'its grant consumption rolled back with it');
          assert.equal(await c.value("select whimwren_private.release_door_v1('{\"probe\": true}')->>'status'"), 'ok');
        }
      });

      await t.test('11: a first migration that fails uses no grant', async () => {
        // No step of migrate mode reaches the door outside the transaction that applies the files.
        const migrateSteps = steps.filter((s) => /inputs\.mode == 'migrate'/.test(s.split('\n').find((line) => /^\s*if:/.test(line)) ?? ''));
        const code = (s) => s.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
        const doorSteps = migrateSteps.filter((s) => /clued-release-(grant|door)\.mjs|release_door_v1/.test(code(s))).map((s) => s.split('\n')[0]);
        assert.deepEqual(doorSteps, ['name: Apply the named migrations']);

        const c = await fresh({ door: true, autoApprove: false });
        const broken = '20990104000000_broken.sql', good = '20990104000001_good.sql';
        await c.write(broken, 'select * from no_such_table;\n');
        await c.write(good, 'create table good_table(x int);\n');
        await c.db.query(`insert into whimwren_private.release_door_fixture_grants(action, resources, max_uses)
          values ('migration.production', $1, 1), ('migration.production', $2, 1)`, [JSON.stringify([resource(broken)]), JSON.stringify([resource(good)])]);
        const r = c.migrate([broken]);
        assert.notEqual(r.status, 0, r.out);
        assert.equal(await c.value('select uses from whimwren_private.release_door_fixture_grants where resources = $1', [JSON.stringify([resource(broken)])]), 0);
        assert.equal(await c.receipts(), 0);
        // The same grant shape is consumed when the file succeeds.
        const ok = c.migrate([good]);
        assert.equal(ok.status, 0, ok.out);
        assert.equal(await c.value('select uses from whimwren_private.release_door_fixture_grants where resources = $1', [JSON.stringify([resource(good)])]), 1);
        assert.equal(await c.ledger(), 1);
      });

      await t.test('normal order: one consumption covers every named file, each file commits with its probe and ledger row', async () => {
        const c = await fresh({ door: true });
        const files = ['20990105000000_a.sql', '20990105000001_b.sql'];
        await c.write(files[0], 'create table normal_a(x int);\n');
        await c.write(files[1], 'create table normal_b(x int);\n');
        const r = c.migrate(files);
        assert.equal(r.status, 0, r.out);
        assert.equal(await c.ledger(), 2);
        assert.equal(await c.receipts(), 1);
        assert.deepEqual((await c.value('select input from whimwren_private.release_door_fixture_receipts')).resources, files.map(resource));
        // A file already recorded with the same text is passed over before any door call (migrate on main, 7ed7aa16).
        const again = c.migrate([files[0]]);
        assert.equal(again.status, 0, again.out);
        assert.match(again.out, /already applied/);
        assert.deepEqual([await c.ledger(), await c.receipts()], [2, 1]);
      });

      // Migrate on main (Task 7ed7aa16, PLAN-migrate-on-merge-20261201 §1.3): the plan and the apply both go by short
      // name and text, so a list that names an applied file passes over it; the same name with other text is refused;
      // a file whose SQL fails leaves a halt record, which a missing grant does not.
      await t.test('migrate on main: an applied file is passed over, the next consumes for the whole list, a failing SQL leaves the halt', async () => {
        let c = await fresh({ door: true });
        const files = ['20990106000000_on_main_a.sql', '20990106000001_on_main_b.sql'];
        await c.write(files[0], 'create table on_main_a(x int);\n');
        let r = c.migrate([files[0]]);
        assert.equal(r.status, 0, r.out);
        await c.write(files[1], 'create table on_main_b(x int);\n');
        r = c.migrate(files);
        assert.equal(r.status, 0, r.out);
        assert.deepEqual([await c.ledger(), await c.receipts()], [2, 2]);
        // The second file is the first applied: it consumes, inside its own transaction, the grant for the whole list.
        assert.deepEqual((await c.value('select input from whimwren_private.release_door_fixture_receipts order by n desc limit 1')).resources,
          files.map(resource));
        assert.equal(await c.halt(), null);

        // The same short name with other text: refused before any door call; nothing changes and no halt is left.
        const other = '20990106000002_on_main_a.sql';
        await c.write(other, 'create table on_main_a_again(x int);\n');
        r = c.migrate([other]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /recorded in production with other text/);
        assert.deepEqual([await c.ledger(), await c.receipts(), await c.halt()], [2, 2, null]);

        // A file whose SQL fails: rolled back, and the halt names it with its md5, this commit and this run.
        const broken = '20990106000003_on_main_broken.sql', brokenText = 'select * from no_such_on_main_table;\n';
        const good = '20990106000004_on_main_good.sql';
        await c.write(broken, brokenText);
        await c.write(good, 'create table on_main_good(x int);\n');
        r = c.migrate([good, broken]);
        assert.notEqual(r.status, 0, r.out);
        assert.equal(await c.ledger(), 3, 'the good file committed; the broken one rolled back');
        assert.deepEqual(await c.halt(), { contract: 'whimwren.migrate-halt.v1', file: broken, md5: md5(brokenText), source_commit: SHA, run_id: '4242' });
        assert.match(r.out, /ERROR: +migration_sql_failed: .*no_such_on_main_table/);

        // No grant: the run fails without a halt, so a later grant goes through on the next run.
        c = await fresh({ door: true, autoApprove: false });
        await c.write(good, 'create table on_main_good(x int);\n');
        r = c.migrate([good]);
        assert.notEqual(r.status, 0, r.out);
        assert.deepEqual([await c.ledger(), await c.halt()], [0, null]);
      });

      // Addendum §1.2: the halt goes by two positive marks only, the file's own SQL failing and the door not answering
      // after it ran. Anything else (the door's configuration, a transient server condition) is not the file's fault:
      // a halt there could only be let go by changing a text that has nothing wrong with it.
      await t.test('migrate on main: only the file\'s own failure halts; a door configuration error or a transient error does not', async () => {
        const haltOf = (file, text) => ({ contract: 'whimwren.migrate-halt.v1', file, md5: md5(text), source_commit: SHA, run_id: '4242' });
        const good = '20990107000000_halt_good.sql', goodText = 'create table halt_good(x int);\n';

        // The door refuses the first file's consumption for its own configuration (no registered identity): the file
        // never ran. The run fails and nothing halts.
        let c = await fresh({ door: true });
        await c.db.query('delete from whimwren_private.release_identity_v1');
        await c.write(good, goodText);
        let r = c.migrate([good]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /ERROR: +release_door_identity_missing/);
        assert.deepEqual([await c.ledger(), await c.value("select to_regclass('halt_good') is null"), await c.halt()], [0, true, null]);

        // The file's text removes the door, hollows it, or takes away what the door stands on: the probe after it
        // fails, in the door's own words too, and that is the file's fault. Rolled back and halted.
        for (const [file, text, said] of [
          ['20990107000001_drop_door.sql', 'drop function whimwren_private.release_door_v1(jsonb);\n', /ERROR: +release_door_probe_failed/],
          ['20990107000002_hollow_door.sql', "create or replace function whimwren_private.release_door_v1(p_input jsonb) returns jsonb language sql as $$ select '{\"status\": \"broken\"}'::jsonb $$;\n", /ERROR: +release_door_probe_failed/],
          ['20990107000003_drop_identity.sql', 'delete from whimwren_private.release_identity_v1;\n', /ERROR: +release_door_probe_failed: release_door_identity_missing/],
          // An ASSERT inside the door is not among `others`: the probe names it all the same.
          ['20990107000006_assert_door.sql', "create or replace function whimwren_private.release_door_v1(p_input jsonb) returns jsonb language plpgsql as $$ begin assert false, 'door asserts'; return null; end $$;\n", /ERROR: +release_door_probe_failed: door asserts/]]) {
          c = await fresh({ door: true });
          await c.write(file, text);
          r = c.migrate([file]);
          assert.notEqual(r.status, 0, r.out);
          assert.match(r.out, said, file);
          assert.deepEqual([await c.ledger(), await c.receipts()], [0, 0], file);
          assert.equal(await c.value("select whimwren_private.release_door_v1('{\"probe\": true}')->>'status'"), 'ok', file);
          assert.deepEqual(await c.halt(), haltOf(file, text), file);
        }

        // A file that raises the door's own words is still a failing file: halted, and not taken for a missing grant
        // (no request is opened for it).
        c = await fresh({ door: true });
        const mimic = '20990107000004_mimic.sql', mimicText = "do $$ begin raise exception 'release_grant_not_consumed'; end $$;\n";
        await c.write(mimic, mimicText);
        r = c.migrate([mimic]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /ERROR: +migration_sql_failed: release_grant_not_consumed/);
        assert.deepEqual(await c.halt(), haltOf(mimic, mimicText));
        assert.equal(await c.value('select count(*)::int from whimwren_private.release_door_fixture_requests'), 0);

        // A failing ASSERT is the file's own failure (PLAN-migrate-assert-halt-20261201 §2.1): `others` does not
        // cover assert_failure, so the handler names it. Without the mark every landing would try the file again,
        // with one more backup each time.
        c = await fresh({ door: true });
        const asserts = '20990107000007_assert.sql', assertsText = "do $$ begin assert false, 'simulated assert'; end $$;\n";
        await c.write(asserts, assertsText);
        r = c.migrate([asserts]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /ERROR: +migration_sql_failed: simulated assert/);
        assert.deepEqual([await c.ledger(), await c.receipts()], [0, 0]);
        assert.deepEqual(await c.halt(), haltOf(asserts, assertsText));

        // A deferred constraint the file leaves violated would only fail at commit, outside the handler: it is
        // checked right after the file's text, so it is the file's failure too.
        c = await fresh({ door: true });
        const deferred = '20990107000008_deferred.sql', deferredText = 'create table halt_parent(id int primary key);\n'
          + 'create table halt_child(parent int references halt_parent(id) deferrable initially deferred);\n'
          + 'insert into halt_child values (1);\n';
        await c.write(deferred, deferredText);
        r = c.migrate([deferred]);
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /ERROR: +migration_sql_failed: .*violates foreign key constraint/);
        assert.deepEqual([await c.ledger(), await c.receipts(), await c.value("select to_regclass('halt_child') is null")], [0, 0, true]);
        assert.deepEqual(await c.halt(), haltOf(deferred, deferredText));

        // A transient server condition while the file runs (a deadlock, a lock timeout; raised here by SQLSTATE, since
        // a real one needs a second session): the error passes as it is and nothing halts; the next run tries again.
        // A cancel (57014, a statement timeout too) is never handled at all and must stop at once.
        for (const [code, name] of [['40P01', 'deadlock'], ['55P03', 'lock_timeout'], ['53200', 'out_of_memory'], ['08006', 'connection'], ['57P01', 'shutdown'],
          ['57014', 'query_canceled']]) {
          c = await fresh({ door: true });
          const file = `20990107000005_${name}.sql`;
          await c.write(file, `do $$ begin raise exception 'simulated ${name}' using errcode = '${code}'; end $$;\n`);
          r = c.migrate([file]);
          assert.notEqual(r.status, 0, r.out);
          assert.match(r.out, new RegExp(`ERROR: +simulated ${name}`), code);
          assert.doesNotMatch(r.out, /migration_sql_failed/, code);
          assert.deepEqual([await c.ledger(), await c.halt()], [0, null], code);
        }
      });

      await t.test('12: deploy consumes through the database login role and fails when the door does not exist', async () => {
        let c = await fresh();
        let r = c.deploy();
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /发布门/);
        c = await fresh({ door: true });
        r = c.deploy();
        assert.equal(r.status, 0, r.out);
        const receipt = await c.value('select input from whimwren_private.release_door_fixture_receipts');
        assert.deepEqual([receipt.action, receipt.resources], ['release.production', [`repo:${REPOSITORY}/${SHA}`]]);
        c = await fresh({ door: true, autoApprove: false });
        r = c.deploy();
        assert.notEqual(r.status, 0, r.out);
        assert.match(r.out, /https:\/\/whimwren\.com\/confirm\/[0-9a-f-]{36}/);
      });
    } finally {
      for (const client of clients.reverse()) await client.end().catch(() => {});
      await stopCluster(server);
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  });
