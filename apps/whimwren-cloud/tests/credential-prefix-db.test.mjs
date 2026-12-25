// 489152fa B6 PR-3a (task 738ae4ea) + PR-3b/3c: credential prefixes.
// PR-3a test: after 20261219000000 no live function keeps a single-prefix ses or
// lk format check. PR-3b test (N7/N8 below): after 20261219020000 the live
// issuing literals of ses, lk, p5s and the one-time wch/oaa/ogr/apc are
// `whimwren_`; headless bnd follows in 20261224231000, hbt in 20261225030000.
// Real PostgreSQL cluster fixture (same shape as the other *-db tests): no fake
// regex evaluator and no fake catalog.
// (The first line of the original file is kept for the earlier test below.)
// N6: after the 20261219000000 acceptance migration no live database function
// keeps a single-prefix ses or lk format check; the check each function now
// carries accepts a `whimwren_`-prefixed token and still refuses a 63-hex one.
// Real PostgreSQL cluster fixture (same shape as the other *-db tests): no fake
// regex evaluator and no fake catalog.
import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import { EXPAND_MIGRATION } from './legacy-name-fixture.mjs';
import { catalogSqlPath, readRepository, readSnapshot } from '../scripts/production-schema-chain.mjs';
import { runCheck } from '../scripts/production-schema-drift.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hex = () => crypto.randomBytes(32).toString('hex');
const MIGRATION = '20261219000000_whimwren_credential_prefix_accept_v1.sql';
const SCHEMAS = ['public', 'clued_private', 'whimwren_private'];

// The check literals of a function definition: '^...$' strings that are a
// 64-hex credential format rule for the given token kind.
function checksOf(defs, kind) {
  const rules = new Set();
  for (const row of defs) {
    for (const match of row.def.matchAll(/'(\^[^']*\$)'/g)) {
      const literal = match[1];
      if (literal.includes(`_${kind}_`) && literal.includes('[0-9a-f]{64}')) rules.add(literal);
    }
  }
  return [...rules];
}

test('credential prefix acceptance (20261219000000): live ses and lk checks accept both prefixes', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-credential-prefix-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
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

    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(MIGRATION), `${MIGRATION} must exist`);
    for (const name of migrations) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      // the acceptance migration must apply on the chain it was written for
      if (name === MIGRATION) break;
    }

    const defs = (await admin.query(`
      select p.proname, pg_get_functiondef(p.oid) as def
      from pg_proc p
      where p.pronamespace in (select oid from pg_namespace where nspname = any ($1))
        and p.prokind in ('f', 'p')
        and not exists (select 1 from pg_depend d
          where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')`,
    [SCHEMAS])).rows;
    assert.ok(defs.length > 100, `the fixture applied the whole chain (${defs.length} functions visible)`);

    for (const kind of ['ses', 'lk']) {
      // 1. no live function may still carry a single-prefix check
      const single = `^clued_${kind}_[0-9a-f]{64}$`;
      assert.deepEqual(checksOf(defs, kind).filter((rule) => rule === single), [],
        `no live function may keep the single-prefix ${kind} check`);
      assert.deepEqual(defs.filter((row) => row.def.includes(`'${single}'`)).map((row) => row.proname), []);

      // 2. the check that is there accepts both prefixes and refuses a 63-hex token
      const rules = checksOf(defs, kind);
      assert.ok(rules.length >= 1, `a live ${kind} format check must exist`);
      for (const rule of rules) {
        assert.match(rule, /whimwren/, `${rule}: the ${kind} check must name the new prefix`);
        const cases = [
          [`clued_${kind}_${'a'.repeat(64)}`, true],
          [`whimwren_${kind}_${'b'.repeat(64)}`, true],
          [`clued_${kind}_${'a'.repeat(63)}`, false],
          [`whimwren_${kind}_${'b'.repeat(63)}`, false],
          [`other_${kind}_${'b'.repeat(64)}`, false],
        ];
        for (const [token, expected] of cases) {
          const row = (await admin.query(`select ($1::text ~ $2::text) as matched`, [token, rule])).rows[0];
          assert.equal(row.matched, expected, `${rule} must ${expected ? 'accept' : 'refuse'} ${token.slice(0, 16)}...`);
        }
      }
    }
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

// N7 (PR-3b) + N8 (headless bnd guard): the issuing migration switches the
// literals the database issues. Directory driven: read every live function.
const ISSUE_MIGRATION = '20261219020000_whimwren_credential_prefix_issue_v1.sql';
// PR-3b: ses, lk, p5s; PR-3c: one-time wch, ogr, apc (`oaa` has no live issuer).
const SWITCHED = ['ses', 'lk', 'p5s', 'wch', 'ogr', 'apc'];
// Deliberately not switched here (see the migration header and the rename map).
const KEPT_OLD = ['inv', 'cft', 'cpt', 'cwt', 'wce', 'wcm', 'srp', 'ci', 'hbc', 'brl', 'brh', 'rfo'];

test('credential prefix issuance (20261219020000, 20261224231000, 20261225030000): switched literals, headless bnd and hbt issue whimwren_', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-credential-prefix-issue-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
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

    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(ISSUE_MIGRATION), `${ISSUE_MIGRATION} must exist`);
    assert.ok(migrations.indexOf(ISSUE_MIGRATION) > migrations.indexOf(MIGRATION),
      'the issuing migration must come after the acceptance migration');
    for (const name of migrations) {
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }

    const defs = (await admin.query(`
      select p.proname, pg_get_functiondef(p.oid) as def
      from pg_proc p
      where p.pronamespace in (select oid from pg_namespace where nspname = any ($1))
        and p.prokind in ('f', 'p')
        and not exists (select 1 from pg_depend d
          where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')`,
    [SCHEMAS])).rows;
    assert.ok(defs.length > 100, `the fixture applied the whole chain (${defs.length} functions visible)`);

    // N7: every switched prefix is issued as whimwren_ and no live function
    // keeps the old issuing literal.
    for (const kind of SWITCHED) {
      const oldLiteral = `'clued_${kind}_'`;
      const issue = new RegExp(`'whimwren_${kind}_'\\s*\\|\\|`);
      assert.deepEqual(defs.filter((row) => row.def.includes(oldLiteral)).map((row) => row.proname), [],
        `no live function may still issue ${oldLiteral}`);
      const issuing = defs.filter((row) => issue.test(row.def)).map((row) => row.proname);
      assert.ok(issuing.length >= 1, `the database must issue 'whimwren_${kind}_'|| from this migration on`);
      // the issued literal still produces a token the dual check accepts
      const token = `whimwren_${kind}_${'a'.repeat(64)}`;
      const matched = (await admin.query(`select ($1::text ~ $2::text) as ok`,
        [token, kind === 'p5s' ? '^whimwren_p5s_[0-9a-f]{64}$' : `^(?:clued|whimwren)_${kind}_[0-9a-f]{64}$`])).rows[0].ok;
      assert.equal(matched, true, `the ${kind} issuing shape must match the live format rule`);
    }

    // N8: 20261224231000 switches headless bnd too; the other prefixes outside
    // PR-3b/3c keep their old issuing literal.
    assert.deepEqual(defs.filter((row) => row.def.includes(`'clued_bnd_'`)).map((row) => row.proname), [],
      'no live function may still issue clued_bnd_');
    assert.deepEqual(defs.filter((row) => /'whimwren_bnd_'\s*\|\|/.test(row.def)).map((row) => row.proname),
      ['whimwren_headless_binding_issue_v1'], 'headless binding issuance must issue whimwren_bnd_');
    // 20261225030000 does the same for the resident-node heartbeat token.
    assert.deepEqual(defs.filter((row) => row.def.includes(`'clued_hbt_'`)).map((row) => row.proname), [],
      'no live function may still issue clued_hbt_');
    assert.deepEqual(defs.filter((row) => /'whimwren_hbt_'\s*\|\|/.test(row.def)).map((row) => row.proname),
      ['whimwren_headless_heartbeat_binding_issue_v1'], 'heartbeat issuance must issue whimwren_hbt_');
    for (const kind of KEPT_OLD) {
      assert.deepEqual(defs.filter((row) => row.def.includes(`'whimwren_${kind}_'`)).map((row) => row.proname), [],
        `the database must not issue 'whimwren_${kind}_' yet`);
    }
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

// 2026-12-19 rework (CI production-schema): production never installed the P5
// function set (no p5_ object in the schema snapshot), so there the issuing
// migration matches nothing for 'p5s'. It must skip that one prefix there, and
// only there. The skip condition reads the catalog: no
// clued_p5_session_open / whimwren_p5_session_open function in the application
// schemas, and no live function body carrying a 'clued_p5s_' or 'whimwren_p5s_'
// literal. This test builds the three catalog shapes on the real chain.
const BOOTSTRAP_SQL = `create role anon nologin; create role authenticated nologin;
  create role service_role nologin bypassrls; create role authenticator nologin noinherit;
  create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
  create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
    banned_until timestamptz,deleted_at timestamptz);
  create function auth.uid() returns uuid language sql stable as
    $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
  create function auth.jwt() returns jsonb language sql stable as
    $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
  grant usage on schema auth,extensions to anon,authenticated,service_role;
  grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`;

async function liveFunctionDefs(admin) {
  return (await admin.query(`
    select p.proname, pg_get_functiondef(p.oid) as def
    from pg_proc p
    where p.pronamespace in (select oid from pg_namespace where nspname = any ($1))
      and p.prokind in ('f', 'p')
      and not exists (select 1 from pg_depend d
        where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')`,
  [SCHEMAS])).rows;
}

// the directory shape the skip condition reads
const p5Names = (defs) => defs
  .filter((row) => row.proname === 'clued_p5_session_open' || row.proname === 'whimwren_p5_session_open')
  .map((row) => row.proname).sort();
const p5Literals = (defs) => defs
  .filter((row) => row.def.includes(`'clued_p5s_'`) || row.def.includes(`'whimwren_p5s_'`))
  .map((row) => row.proname);

test('credential prefix issuance (20261219020000): p5s is skipped only when P5 is absent, and the other five prefixes still switch', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-credential-prefix-p5-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
    await admin.connect();
    await admin.query(BOOTSTRAP_SQL);

    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(ISSUE_MIGRATION), `${ISSUE_MIGRATION} must exist`);
    for (const name of migrations) {
      if (name === ISSUE_MIGRATION) break;
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    const issueSql = await fs.readFile(path.join(root, 'supabase/migrations', ISSUE_MIGRATION), 'utf8');

    // The repository chain has the P5 issuer: the P5 function is there and it
    // carries the issuing literal (the switch itself is asserted by the test above).
    const chain = await liveFunctionDefs(admin);
    assert.ok(chain.length > 100, `the fixture applied the chain (${chain.length} functions visible)`);
    // 20261217000000 renamed the issuer to whimwren_p5_session_open (it holds
    // the p5s literal) and left a clued_p5_session_open shim calling it.
    assert.deepEqual(p5Names(chain), ['clued_p5_session_open', 'whimwren_p5_session_open'],
      'the repository chain must hold the P5 session functions before the migration');
    assert.deepEqual(p5Literals(chain), ['whimwren_p5_session_open'],
      'the repository chain must hold exactly one p5s issuing literal');

    // Shape 1: the P5 functions exist but issue nothing swappable. The names
    // alone must refuse the skip, so the migration still raises.
    await admin.query(`create or replace function public.whimwren_p5_session_open(p_token_hash text,p_input jsonb)
      returns jsonb language plpgsql security definer set search_path='' as $body$
      begin
        return jsonb_build_object('status','rejected',
          'error',jsonb_build_object('type','P5_TEST_NO_ISSUING_LITERAL'));
      end $body$;`);
    const shape1 = await liveFunctionDefs(admin);
    assert.deepEqual(p5Names(shape1), ['clued_p5_session_open', 'whimwren_p5_session_open']);
    assert.deepEqual(p5Literals(shape1), [], 'shape 1 must carry no p5s literal at all');
    await assert.rejects(() => admin.query(issueSql), (error) => {
      assert.match(error.message, /credential_prefix_issue_no_match:p5s/);
      return true;
    }, 'a P5 function without an issuing literal must not be skipped silently');

    // Shape 2: no P5 function, but some other live body still names a p5s
    // literal. That is not the production shape either, so the skip is refused.
    // The clued_ shim calls the whimwren_ issuer, so the shim goes first.
    await admin.query(`drop function public.clued_p5_session_open(text,jsonb)`);
    await admin.query(`drop function public.whimwren_p5_session_open(text,jsonb)`);
    await admin.query(`create function public.credential_prefix_p5s_literal_probe() returns text
      language sql as $body$ select 'whimwren_p5s_'::text $body$;`);
    const shape2 = await liveFunctionDefs(admin);
    assert.deepEqual(p5Names(shape2), []);
    assert.deepEqual(p5Literals(shape2), ['credential_prefix_p5s_literal_probe']);
    await assert.rejects(() => admin.query(issueSql), (error) => {
      assert.match(error.message, /credential_prefix_issue_no_match:p5s/);
      return true;
    }, 'a live p5s literal without the P5 function must not be skipped silently');

    // Shape 3: the production shape - no P5 function and no p5s literal. Only
    // here the migration may pass, and the other five prefixes still switch.
    await admin.query(`drop function public.credential_prefix_p5s_literal_probe()`);
    const shape3 = await liveFunctionDefs(admin);
    assert.deepEqual(p5Names(shape3), []);
    assert.deepEqual(p5Literals(shape3), []);

    await admin.query(issueSql);

    const after = await liveFunctionDefs(admin);
    for (const kind of ['ses', 'lk', 'wch', 'ogr', 'apc']) {
      assert.deepEqual(after.filter((row) => row.def.includes(`'clued_${kind}_'`)).map((row) => row.proname), [],
        `no live function may still issue 'clued_${kind}_' when p5s is skipped`);
      assert.ok(after.some((row) => new RegExp(`'whimwren_${kind}_'\\s*\\|\\|`).test(row.def)),
        `the database must still issue 'whimwren_${kind}_'|| when p5s is skipped`);
    }
    // the skipped prefix was not invented into existence
    assert.deepEqual(p5Names(after), []);
    assert.deepEqual(p5Literals(after), []);
    // and the headless bnd guard still holds on this chain
    assert.ok(after.some((row) => row.def.includes(`'clued_bnd_'`)),
      'headless binding issuance must still issue clued_bnd_');
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

// The CI job production-schema replays the committed production snapshot plus
// every pending migration (the "production chain"). Production never installed
// the P5 function set, so this is the shape in which the issuing migration has
// to skip 'p5s' - the failure this rework fixes. Same check the job runs.
test('production chain replay (committed snapshot + pending migrations): the issuing migration applies although production has no P5', async () => {
  const catalogSql = await fs.readFile(catalogSqlPath, 'utf8');
  const snapshot = await readSnapshot();
  const repository = await readRepository();
  const report = await runCheck({ repository, snapshot, catalogSql });
  const detail = report.pending_failure ?? report.production_failure ?? report.errors;
  assert.deepEqual(report.errors, [], `the production chain must apply: ${JSON.stringify(detail)}`);
  assert.ok(report.pending.includes(`migrations/${ISSUE_MIGRATION}`),
    'the issuing migration must be one of the pending migrations on the production snapshot');
  assert.equal(report.status, 'PASS');
  // the snapshot really has no P5 object: that is why 'p5s' is skipped there
  assert.deepEqual((snapshot.objects ?? []).filter((row) => JSON.stringify(row).includes('p5_')), [],
    'the production snapshot must hold no p5_ object');
});

// B6 PR-3b rework (CI task-goal-delivery-production-schema): a database whose rename
// expand never ran has no whimwren_private, so the legacy-name client translates every
// whimwren_* token to clued_* before the SQL reaches the server. The issuing prefixes
// are credential literals, not object names: written whole, 'whimwren_bnd_' became
// 'clued_bnd_' and the headless bnd guard counted the old issuer as switched. This test
// replays the chain without the expand and runs the issuing migration through that
// client: the guard must pass and the switched prefixes must still become whimwren_.
test('credential prefix issuance (20261219020000) through the legacy-name client before the rename expand: no headless bnd false positive, switched literals still issue whimwren_', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-credential-prefix-legacy-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
    await admin.connect();
    await admin.query(BOOTSTRAP_SQL);

    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(ISSUE_MIGRATION), `${ISSUE_MIGRATION} must exist`);
    assert.ok(migrations.includes(EXPAND_MIGRATION), `${EXPAND_MIGRATION} must exist`);
    for (const name of migrations) {
      // Later migrations only ever run on a renamed database, so this pre-rename replay stops at the issuing one.
      if (name >= ISSUE_MIGRATION || name === EXPAND_MIGRATION) continue;
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    // The rename expand was skipped: the client is still translating new names to old ones.
    await admin.query('select 1');
    assert.equal(admin.legacyNames?.(), true, 'the database must still be on the old names');

    const issueSql = await fs.readFile(path.join(root, 'supabase/migrations', ISSUE_MIGRATION), 'utf8');
    // Must not raise credential_prefix_issue_headless_bnd_switched.
    await admin.query(issueSql);

    const after = await liveFunctionDefs(admin);
    for (const kind of ['ses', 'lk', 'p5s', 'wch', 'ogr', 'apc']) {
      assert.deepEqual(after.filter((row) => row.def.includes(`'clued_${kind}_'`)).map((row) => row.proname), [],
        `no live function may still issue 'clued_${kind}_'`);
      assert.ok(after.some((row) => new RegExp(`'whimwren_${kind}_'\\s*\\|\\|`).test(row.def)),
        `the database must issue 'whimwren_${kind}_'||`);
    }
    // headless bnd kept its old prefix and the guard did not misread it as switched
    assert.ok(after.some((row) => row.def.includes(`'clued_bnd_'`)),
      'headless binding issuance must still issue clued_bnd_ (B7 switches it with the node side)');
    assert.deepEqual(after.filter((row) => row.def.includes(`'whimwren_bnd_'`)).map((row) => row.proname), [],
      'the database must not issue whimwren_bnd_ before B7');
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

// B8 cloud storage step 1 (task 489152fa): after 20261223150000 every CHECK constraint and every live comparison
// of a storage / resource-center contract id accepts the whimwren.<x> id next to clued.<x>, and an unrelated
// prefix still fails. Writers are not switched there. Kept in this file because it is the rename's database
// acceptance suite (the required-suite list names this file).
const CONTRACT_IDS_MIGRATION = '20261223150000_whimwren_b8_cloud_contract_ids_dual_v1.sql';
const ID_OLD = 'clued.';
const ID_NEW = 'whimwren.';
const ID_OTHER = 'other.';

// Functions in which the id is an input of a digest: they keep the exact string they are given, so they still
// compare the clued.* form only (listed in the migration header).
const ID_HASH_INPUT = new Set(['storage_policy_scope_digest_v2', 'storage_policy_scope_digest_v3',
  'storage_client_redirect_identity_v3', 'storage_client_request_digest_v2', 'ii_pub_clued_storage_staging_v1']);

// Each relaxed CHECK constraint: its name, the row fields that make it pass for the clued form, the field that
// carries the id (its value is `prefix + suffix`), and its table.
const ID_CONSTRAINTS = [
  ['resource_center_profiles_v1_policy_version_check', {}, 'policy_version', 'resource-center-mutation-policy/1',
    'resource_center_profiles_v1'],
  ['storage_account_policies_v2_scope_contract_check', {}, 'scope_contract', 'storage-account-scope/2',
    'storage_account_policies_v2'],
  ['storage_account_policies_v2_scope_contract_check', {}, 'scope_contract', 'storage-account-scope/3',
    'storage_account_policies_v2'],
  ['storage_account_policies_v2_actions_check', { actions: ['inspect', 'create_file', 'create_topic', 'modify'] }, 'scope_contract', 'storage-account-scope/3',
    'storage_account_policies_v2'],
  ['storage_client_capabilities_v2_protocol_check', {}, 'protocol', 'storage-agent/1',
    'storage_client_capabilities_v2'],
  ['storage_oauth_full_scope_v1', { requested_scope_profile: 'full', purpose: 'connection', normal_use_requested: false }, 'disclosure_version', 'storage-full-scope-disclosure/1',
    'storage_oauth_attempts_v1'],
  ['storage_oauth_full_scope_v1', { requested_scope_profile: 'full', purpose: 'connection', normal_use_requested: false }, 'disclosure_version', 'storage-master-disclosure/1',
    'storage_oauth_attempts_v1'],
  ['storage_oauth_master_intent_v1', { master_requested: true, purpose: 'connection', requested_scope_profile: 'full', master_status_digest: 'a'.repeat(64) }, 'disclosure_version', 'storage-master-disclosure/1',
    'storage_oauth_attempts_v1'],
  ['storage_onboard_attempts_v1_disclosure_version_check', {}, 'disclosure_version', 'storage-onboard-disclosure/1',
    'storage_onboard_attempts_v1'],
  ['storage_onboard_attempts_v1_disclosure_version_check', {}, 'disclosure_version', 'storage-onboard-disclosure/2',
    'storage_onboard_attempts_v1'],
  ['storage_policy_transition_manifests_v2_disclosure_version_check', {}, 'disclosure_version', 'storage-account-consent/2',
    'storage_policy_transition_manifests_v2'],
];

// A scalar comparison of a value with a clued.* id literal. The value is a column, variable or JSON field path, or
// coalesce(<path>,''); `case <value> when <id>` counts too. After the migration each such value is wrapped in
// regexp_replace(...,'^whimwren\.(storage-|resource-center-)','clued.\1').
const ID_PATH = String.raw`[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?(?:->'[a-z_]+')*(?:->>'[a-z_]+')?`;
const ID_VALUE = String.raw`(?:coalesce\(\s*${ID_PATH}\s*,\s*''\s*\)|${ID_PATH})`;
const ID_LITERAL = String.raw`'clued\.(?:storage|resource-center)[a-z0-9./_-]*'`;
const ID_RAW = new RegExp(String.raw`(?<![a-z0-9_.(])(?!(?:not|and|or|is|in|when|then|else)\b)${ID_VALUE}(?:\s*(?:=|<>|!=)\s*|\s+is\s+(?:not\s+)?distinct\s+from\s+|\s+(?:not\s+)?in\s*\(\s*)${ID_LITERAL}`
  + String.raw`|case\s+${ID_VALUE}\s+when\s+${ID_LITERAL}`, 'g');

test('whimwren contract ids (20261223150000): CHECKs and comparisons accept clued.* and whimwren.*', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-whimwren-contract-ids-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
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

    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(CONTRACT_IDS_MIGRATION), `${CONTRACT_IDS_MIGRATION} must exist`);
    const sql = await fs.readFile(path.join(root, 'supabase/migrations', CONTRACT_IDS_MIGRATION), 'utf8');
    let before = null;
    for (const name of migrations) {
      if (name === CONTRACT_IDS_MIGRATION) {
        before = (await admin.query(`select p.oid::regprocedure::text sig, p.prosrc from pg_proc p
          where p.prosrc ~ 'clued\\.(storage|resource-center)'`)).rows;
      }
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      if (name === CONTRACT_IDS_MIGRATION) break;
    }

    await t.test('every relaxed CHECK passes both forms and refuses another prefix', async () => {
      for (const [name, fields, column, suffix, table] of ID_CONSTRAINTS) {
        const def = (await admin.query(`select pg_get_constraintdef(k.oid) def, k.convalidated from pg_constraint k
          where k.conrelid=$1::regclass and k.conname=$2`, [`whimwren_private.${table}`, name])).rows[0];
        assert.ok(def, `${table}.${name} exists`);
        assert.equal(def.convalidated, true, `${name} is validated`);
        const expression = def.def.replace(/^CHECK /, '');
        for (const [prefix, expected] of [[ID_OLD, true], [ID_NEW, true], [ID_OTHER, false]]) {
          const row = { ...fields, [column]: prefix + suffix };
          const { ok } = (await admin.query(`select (${expression}) as ok
            from jsonb_populate_record(null::whimwren_private.${table}, $1::jsonb) t`, [JSON.stringify(row)])).rows[0];
          assert.equal(ok, expected, `${name} with ${prefix}${suffix}`);
        }
      }
    });

    await t.test('no live comparison keeps a clued-only id, except where the id is a digest input', async () => {
      const defs = (await admin.query(`select p.proname, p.prosrc from pg_proc p
        where p.prosrc ~ 'clued\\.(storage|resource-center)'`)).rows;
      assert.ok(defs.length > 50, `the fixture applied the whole chain (${defs.length} functions name an id)`);
      const raw = defs.filter((row) => !ID_HASH_INPUT.has(row.proname))
        .flatMap((row) => [...row.prosrc.matchAll(ID_RAW)].map((match) => `${row.proname}: ${match[0].slice(0, 90)}`));
      assert.deepEqual(raw, []);
      for (const name of ID_HASH_INPUT) {
        assert.ok(defs.some((row) => row.proname === name && !row.prosrc.includes('whimwren\\.(storage-')),
          `${name} keeps its digest inputs untouched`);
      }
    });

    await t.test('the patch changes only comparisons: removing the wrappers gives back the earlier bodies', async () => {
      const after = new Map((await admin.query(`select p.oid::regprocedure::text sig, p.prosrc from pg_proc p
        where p.prosrc ~ 'clued\\.(storage|resource-center)'`)).rows.map((row) => [row.sig, row.prosrc]));
      let changed = 0;
      for (const row of before) {
        const now = after.get(row.sig);
        assert.ok(now !== undefined, `${row.sig} still exists`);
        const unwrapped = now
          .replace(/regexp_replace\(((?:[^()']|'[^']*'|\((?:[^()']|'[^']*')*\))+?),'\^whimwren\\\.\(storage-\|resource-center-\)','clued\.\\1'\)/g, '$1')
          .replace(/whimwren_private\.storage_contract_ids_fold_v1\(((?:[^()']|'[^']*')+?)\)/g, '$1');
        assert.equal(unwrapped, row.prosrc, `${row.sig}: only wrappers added`);
        if (now !== row.prosrc) changed += 1;
      }
      assert.equal(changed, 39, 'functions patched by the file');
    });

    await t.test('storage_envelope_valid_v1 accepts both credential contracts', async () => {
      const envelope = (contract) => ({ contract, key_id: 'v1', nonce: 'A'.repeat(16), ciphertext: 'B'.repeat(40) });
      for (const [prefix, expected] of [[ID_OLD, true], [ID_NEW, true], [ID_OTHER, false]]) {
        const { ok } = (await admin.query('select whimwren_private.storage_envelope_valid_v1($1::jsonb) ok',
          [JSON.stringify(envelope(`${prefix}storage-credential/1`))])).rows[0];
        assert.equal(ok, expected, `${prefix}storage-credential/1`);
      }
    });

    await t.test('issuer_verified_identity_matches_v1 reads a saved verification of either form', async () => {
      for (const [prefix, expected] of [[ID_OLD, true], [ID_NEW, true], [ID_OTHER, false]]) {
        const saved = { contract: `${prefix}storage-persisted-verification/2`, issuer_hash: 'h1' };
        const { ok } = (await admin.query('select whimwren_private.issuer_verified_identity_matches_v1($1::jsonb, $2) ok',
          [JSON.stringify(saved), 'h1'])).rows[0];
        assert.equal(ok, expected, `${prefix}storage-persisted-verification/2`);
      }
    });

    await t.test('storage_onboard_view_v1 reads a stored onboard disclosure of either form', async () => {
      for (const [prefix, expected] of [[ID_OLD, 'full'], [ID_NEW, 'full'], [ID_OTHER, 'normal']]) {
        const row = { normal_use_requested: true, disclosure_version: `${prefix}storage-onboard-disclosure/2` };
        const { view } = (await admin.query(`select whimwren_private.storage_onboard_view_v1(
          jsonb_populate_record(null::whimwren_private.storage_onboard_attempts_v1, $1::jsonb)) view`, [JSON.stringify(row)])).rows[0];
        assert.equal(view.requested_scope_profile, expected, `${prefix}storage-onboard-disclosure/2`);
      }
    });

    await t.test('storage_contract_ids_fold_v1 folds only contract-id shaped strings', async () => {
      const fold = async (value) => (await admin.query('select whimwren_private.storage_contract_ids_fold_v1($1::jsonb) v',
        [value === null ? null : JSON.stringify(value)])).rows[0].v;
      assert.deepEqual(await fold({ contract: `${ID_NEW}storage-owner-confirmation/2`, root_folder_id: 'r', confirmed: true,
        nested: [{ observed_by: `${ID_NEW}resource-center-provider-attempt/1` }, `${ID_NEW}storage-create-verified/3`, 1, null] }),
      { contract: `${ID_OLD}storage-owner-confirmation/2`, root_folder_id: 'r', confirmed: true,
        nested: [{ observed_by: `${ID_OLD}resource-center-provider-attempt/1` }, `${ID_OLD}storage-create-verified/3`, 1, null] });
      assert.deepEqual(await fold({ contract: `${ID_OLD}storage-owner-confirmation/2` }), { contract: `${ID_OLD}storage-owner-confirmation/2` });
      for (const kept of [`${ID_OTHER}storage-owner-confirmation/2`, `${ID_NEW}storage-owner-confirmation`, `${ID_NEW}storage-x/1 `,
        `/a/${ID_NEW}storage-x/1`, `${ID_NEW}other-x/1`]) {
        assert.deepEqual(await fold({ name: kept }), { name: kept }, kept);
      }
      assert.equal(await fold(null), null);
      // whole-object comparisons in the patched functions go through the fold
      const owner = (await admin.query(`select prosrc from pg_proc
        where oid='public.whimwren_storage_owner_lifecycle_v1(text,jsonb)'::regprocedure`)).rows[0].prosrc;
      assert.equal(owner.split('storage_contract_ids_fold_v1(confirmation) is distinct from jsonb_build_object(').length - 1, 3);
      assert.ok(sql.includes('revoke all on function whimwren_private.storage_contract_ids_fold_v1(jsonb) from public'));
    });

    await t.test('a second run of the file changes nothing', async () => {
      const read = async () => (await admin.query(`select string_agg(p.oid::regprocedure::text||md5(p.prosrc),',' order by 1) h
        from pg_proc p where p.prosrc ~ 'clued\\.(storage|resource-center)'`)).rows[0].h;
      const first = await read();
      await admin.query(sql);
      assert.equal(await read(), first);
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

// B8 cloud storage step 2 (task 489152fa): after 20261224210000 the database writers emit whimwren.<x>. Scope
// digests keep their bytes for every stored clued policy (also once the profile's policy_version is respelled) and
// sign a whimwren policy over whimwren ids; ids that are digest inputs or inside m1 receipt requests stay.
const WRITERS_MIGRATION = '20261224210000_whimwren_b8_cloud_contract_ids_writers_v1.sql';

// [function, text its body holds after the file]: one writer per line of the migration's first block.
const WRITER_SITES = [
  ['whimwren_resource_center_admin_v1', `'whimwren.resource-center-mutation-policy/1',v_root,`],
  ['whimwren_storage_access_digest_attention_v1', `'contract','whimwren.storage-access-digest-attention/1'`],
  ['whimwren_storage_budget_v1', `'contract','whimwren.storage-budget/1'`],
  ['whimwren_storage_cloud_qualify_v1', `'contract','whimwren.storage-cloud-runtime/1'`],
  ['whimwren_storage_connections_v1', `'contract','whimwren.storage-connections/1'`],
  ['whimwren_storage_normal_use_v1', `disclosure constant text:='whimwren.storage-normal-use-disclosure/1'`],
  ['whimwren_storage_read_access_v1', `content_disclosure constant text:='whimwren.storage-read-content-disclosure/1'`],
  ['whimwren_storage_write_access_v1', `subtree_disclosure constant text:='whimwren.storage-subtree-disclosure/1'`],
  ['whimwren_storage_write_access_v1', `storage_policy_scope_digest_v3(c.id,'whimwren.storage-account-scope/3',actions)`],
  ['whimwren_storage_owner_lifecycle_v1', `'contract','whimwren.storage-owner-lifecycle/1'`],
  ['whimwren_storage_owner_lifecycle_v1', `'whimwren.storage-account-scope/2') returning * into policy`],
  ['ii_priv_storage_read_reserve_v1', `'contract','whimwren.storage-read-reservation/1'`],
  ['ii_pub_clued_storage_cloud_worker_v1', `'contract','whimwren.storage-job-execution/1'`],
  ['ii_pub_clued_storage_oauth_v1', `normal_disclosure constant text:='whimwren.storage-normal-use-disclosure/1'`],
  ['ii_pub_clued_storage_policy_transition_v2', `'contract','whimwren.storage-policy-transition-status/2'`],
  ['ii_pub_clued_storage_read_v1', `'contract','whimwren.storage-read-admission/1'`],
  ['ii_pub_clued_storage_staging_v1', `'contract','whimwren.storage-staging/1'`],
  ['storage_client_capability_admin_v2', `'contract','whimwren.storage-client-qualification/2'`],
  ['storage_cloud_before_registration_v1', `'contract','whimwren.storage-job-execution/1'`],
  ['storage_current_registration_plan_v1', `'contract','whimwren.storage-registration-plan/1'`],
  ['storage_legacy_create_registration_plan_v1', `'contract','whimwren.storage-registration-plan/1'`],
  ['storage_demand_prepare_v1', `'contract','whimwren.storage-demand-preflight/1'`],
  ['storage_directory_descriptor_v1', `'contract','whimwren.storage-directory-layout/1'`],
  ['storage_recovery_reader_v1', `'contract','whimwren.storage-recovery-reader/1'`],
  ['storage_recovery_reader_snapshot_v1', `'contract','whimwren.storage-recovery-reader/1'`],
  ['storage_registration_program_authority_v1', `'contract','whimwren.storage-registration-program-authority/1'`],
  ['storage_registration_recovery_v1', `'contract','whimwren.storage-registration-recovery/1'`],
  ['storage_conflict_verified_v1', `saved:=jsonb_build_object('contract','whimwren.storage-persisted-verification/3'`],
  ['storage_verified_before_conflict_v1', `'observed_by','whimwren.storage-adopt-verified/1'`],
  ['storage_normal_use_write_v1', `else 'whimwren.storage-read-disclosure/1' end`],
  ['storage_master_apply_v1', `'active',policy.expires_at,'whimwren.storage-account-scope/3')`],
  ['storage_master_snapshot_v1', `'contract','whimwren.storage-master-control/1'`],
  ['storage_onboard_activate_v1', `values(u,project,'whimwren.storage-onboard/1','whimwren.resource-center-mutation-policy/1',`],
  ['storage_onboard_activate_v1', `'active','whimwren.storage-account-scope/2')`],
];
// Ids that stay: digest inputs and m1 receipt requests (a replay of a pre-file idempotency key must hash the same).
const KEPT_SITES = [
  ['storage_client_redirect_identity_v3', `'contract','clued.storage-client-redirect-identity/2'`],
  ['storage_client_request_digest_v2', `'contract','clued.storage-client-registration/3'`],
  ['storage_policy_scope_digest_v2', `'contract','clued.storage-account-scope/2'`],
  ['storage_master_initialize_v1', `'disclosure_version','clued.storage-master-disclosure/1'`],
  ['storage_onboard_activate_v1', `else 'clued.storage-read-disclosure/1' end,'base_generation',0`],
  ['storage_conflict_verified_v1', `attempt_expected:=jsonb_build_object('contract','clued.resource-center-provider-attempt/1'`],
];

test('whimwren contract ids (20261224210000): writers emit whimwren.*, digests keep stored policies valid', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-whimwren-contract-writers-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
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

    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(WRITERS_MIGRATION), `${WRITERS_MIGRATION} must exist`);
    const sql = await fs.readFile(path.join(root, 'supabase/migrations', WRITERS_MIGRATION), 'utf8');
    // One profile with one registered track and one connection; scope digests are computed over these rows.
    const PROFILE = '11111111-1111-4111-8111-111111111111';
    const CONNECTION = '22222222-2222-4222-8222-222222222222';
    const fixture = `set session_replication_role = replica;
      insert into whimwren_private.resource_center_profiles_v1(id,user_id,project_id,profile_version,policy_version,
        managed_root,root_folder_id,root_parent_id,source_decision_id,receipt_id,cloud_runtime)
      values('${PROFILE}','00000001-0000-4000-8000-000000000000','00000002-0000-4000-8000-000000000000',
        'daily/1','clued.resource-center-mutation-policy/1','RR','rootid','parentid',
        '00000003-0000-4000-8000-000000000000','00000004-0000-4000-8000-000000000000',
        '{"contract":"clued.storage-cloud-runtime/1","allowed_root_children":["A"]}');
      insert into whimwren_private.storage_connections_v1(id,owner_id,profile_id,profile_version,source_decision_id,
        decision_version,provider,receipt_id,provider_subject)
      values('${CONNECTION}','00000001-0000-4000-8000-000000000000','${PROFILE}',1,
        '00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000','subj');
      insert into whimwren_private.resource_center_artifacts_v1(user_id,profile_id,path,provider_file_id,
        provider_file_version,target_kind,governance_class,source_decision_id,receipt_id,state)
      values('00000001-0000-4000-8000-000000000000','${PROFILE}','RR/A','fidA','1','directory','ordinary',
        '00000007-0000-4000-8000-000000000000','00000008-0000-4000-8000-000000000000','active');
      set session_replication_role = origin;`;
    const WRITE = ['inspect', 'create_file', 'create_topic', 'modify'];
    const BASE = ['inspect', 'create_file', 'create_topic'];
    const digest = async (contract, actions) => (await admin.query(
      'select whimwren_private.storage_policy_scope_digest_v3($1::uuid,$2,$3::text[]) d',
      [CONNECTION, contract, `{${actions.join(',')}}`])).rows[0].d;
    let before = null;
    for (const name of migrations) {
      if (name === WRITERS_MIGRATION) {
        await admin.query(fixture);
        before = { c2: await digest(`${ID_OLD}storage-account-scope/2`, BASE), c3: await digest(`${ID_OLD}storage-account-scope/3`, WRITE) };
      }
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
      if (name === WRITERS_MIGRATION) break;
    }
    const bodies = new Map();
    for (const row of (await admin.query(`select p.proname, p.prosrc from pg_proc p
      where p.prosrc ~ '(clued|whimwren)\\.(storage|resource-center)'`)).rows) {
      bodies.set(row.proname, (bodies.get(row.proname) ?? '') + row.prosrc);
    }

    await t.test('each switched writer emits the whimwren id; digest inputs and receipt requests keep clued', async () => {
      for (const [name, text] of WRITER_SITES) assert.ok(bodies.get(name)?.includes(text), `${name}: ${text}`);
      for (const [name, text] of KEPT_SITES) assert.ok(bodies.get(name)?.includes(text), `${name} keeps ${text}`);
      // the mutation journal compares the kernel's bound policy_version with the profile's in one form
      const journal = (await admin.query(`select prosrc from pg_proc where proname='whimwren_resource_center_mutation_journal_v1'`)).rows[0].prosrc;
      assert.ok(journal.includes(`regexp_replace(v_exact_binding->>'policy_version','^whimwren\\.(storage-|resource-center-)','clued.\\1') is distinct from regexp_replace(v_profile.policy_version,`),
        'mutation journal folds the bound and the stored policy_version');
      const registration = bodies.get('storage_registration_recovery_v1');
      assert.equal(registration.split(`'${ID_OLD}storage-registration-recovery/1'`).length - 1, 0);
      assert.equal(registration.split(`'${ID_NEW}storage-registration-recovery/1'`).length - 1, 19);
      const protocol = (await admin.query(`select column_default d from information_schema.columns
        where table_schema='whimwren_private' and table_name='storage_client_capabilities_v2' and column_name='protocol'`)).rows[0].d;
      assert.equal(protocol, `'${ID_NEW}storage-agent/1'::text`);
    });

    await t.test('a stored clued policy keeps its digest, also after its profile policy_version is respelled', async () => {
      assert.match(before.c2, /^[0-9a-f]{64}$/);
      assert.match(before.c3, /^[0-9a-f]{64}$/);
      assert.equal(await digest(`${ID_OLD}storage-account-scope/2`, BASE), before.c2);
      assert.equal(await digest(`${ID_OLD}storage-account-scope/3`, WRITE), before.c3);
      const w2 = await digest(`${ID_NEW}storage-account-scope/2`, BASE);
      const w3 = await digest(`${ID_NEW}storage-account-scope/3`, WRITE);
      assert.match(w2, /^[0-9a-f]{64}$/);
      assert.match(w3, /^[0-9a-f]{64}$/);
      assert.equal(new Set([before.c2, before.c3, w2, w3]).size, 4, 'whimwren policies are signed over whimwren ids');
      assert.equal(await digest(`${ID_NEW}storage-account-scope/2`, WRITE), null, 'scope/2 keeps its fixed actions');
      assert.equal(await digest(`${ID_OTHER}storage-account-scope/3`, WRITE), null);
      await admin.query(`update whimwren_private.resource_center_profiles_v1 set policy_version=$1,
        cloud_runtime=jsonb_set(cloud_runtime,'{contract}',to_jsonb($2::text)) where id=$3::uuid`,
      [`${ID_NEW}resource-center-mutation-policy/1`, `${ID_NEW}storage-cloud-runtime/1`, PROFILE]);
      assert.equal(await digest(`${ID_OLD}storage-account-scope/2`, BASE), before.c2);
      assert.equal(await digest(`${ID_OLD}storage-account-scope/3`, WRITE), before.c3);
      assert.equal(await digest(`${ID_NEW}storage-account-scope/2`, BASE), w2);
      assert.equal(await digest(`${ID_NEW}storage-account-scope/3`, WRITE), w3);
    });

    await t.test('the authority lookup matches a profile whichever form the request and the row use', async () => {
      const body = bodies.get('whimwren_resource_center_authority_v1');
      assert.ok(body.includes(`and regexp_replace(policy_version,'^clued\\.(storage-|resource-center-)','whimwren.\\1')=`
        + `regexp_replace(p_request->>'policy_version','^clued\\.(storage-|resource-center-)','whimwren.\\1');`));
    });

    await t.test('a second run of the file changes nothing', async () => {
      const read = async () => (await admin.query(`select string_agg(p.oid::regprocedure::text||md5(p.prosrc),',' order by 1) h
        from pg_proc p where p.prosrc ~ '(clued|whimwren)\\.(storage|resource-center)'`)).rows[0].h;
      const first = await read();
      await admin.query(sql);
      assert.equal(await read(), first);
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});


// B8 cloud storage step 3 (task 489152fa): 20261224211000 moves the policy_version of every profile still in use to
// whimwren.*, leaves revoked connections' profiles as history, keeps every active policy's scope digest, and refuses
// to run before 20261224210000.
const MOVE_MIGRATION = '20261224211000_whimwren_b8_cloud_contract_ids_migrate_v1.sql';

test('whimwren contract ids (20261224211000): stored profile ids move, active policy digests stay valid', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-whimwren-contract-move-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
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
    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(MOVE_MIGRATION), `${MOVE_MIGRATION} must exist`);
    const sql = await fs.readFile(path.join(root, 'supabase/migrations', MOVE_MIGRATION), 'utf8');
    for (const name of migrations) {
      if (name === WRITERS_MIGRATION) {
        // the guard refuses the move while the readers still compare a single form
        await admin.query('begin');
        await assert.rejects(admin.query(sql), /whimwren_b8m_requires_20261224210000/);
        await admin.query('rollback');
      }
      if (name === MOVE_MIGRATION) break;
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    // live connection (reauthorization_required) + revoked connection + a profile without a connection, and one
    // active clued scope/3 policy signed before the move
    await admin.query(`set session_replication_role = replica;
insert into whimwren_private.resource_center_profiles_v1(id,user_id,project_id,profile_version,policy_version,managed_root,root_folder_id,root_parent_id,source_decision_id,receipt_id,cloud_runtime)
values('11111111-1111-4111-8111-111111111111','00000001-0000-4000-8000-000000000000','00000002-0000-4000-8000-000000000000','daily/1','clued.resource-center-mutation-policy/1','RR','rootid','parentid','00000003-0000-4000-8000-000000000000','00000004-0000-4000-8000-000000000000','{"contract":"clued.storage-cloud-runtime/1","allowed_root_children":["A"]}'),
('11111111-1111-4111-8111-111111111112','00000001-0000-4000-8000-000000000000','00000002-0000-4000-8000-000000000000','daily/1','clued.resource-center-mutation-policy/1','RS','rootid2','parentid','00000003-0000-4000-8000-000000000000','00000004-0000-4000-8000-000000000000','{"contract":"clued.storage-cloud-runtime/1","allowed_root_children":["A"]}'),
('11111111-1111-4111-8111-111111111113','00000001-0000-4000-8000-000000000000','00000002-0000-4000-8000-000000000000','g6/1','clued.resource-center-mutation-policy/1','RT','rootid3','parentid','00000003-0000-4000-8000-000000000000','00000004-0000-4000-8000-000000000000',null);
insert into whimwren_private.storage_connections_v1(id,owner_id,profile_id,profile_version,source_decision_id,decision_version,provider,receipt_id,provider_subject,state,revoked_at)
values('22222222-2222-4222-8222-222222222222','00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111111111',1,'00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000','subj','reauthorization_required',null),
('22222222-2222-4222-8222-222222222223','00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111111112',1,'00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000','subj2','revoked',now());
insert into whimwren_private.resource_center_artifacts_v1(user_id,profile_id,path,provider_file_id,provider_file_version,target_kind,governance_class,source_decision_id,receipt_id,state)
values('00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111111111','RR/A','fidA','1','directory','ordinary','00000007-0000-4000-8000-000000000000','00000008-0000-4000-8000-000000000000','active');
set session_replication_role = origin;
set session_replication_role = replica;
insert into whimwren_private.storage_account_policies_v2(id,owner_id,connection_id,provider,provider_subject,root_folder_id,profile_id,actions,scope_digest,policy_generation,source_decision_id,decision_version,consent_source,disclosure_version,consent_receipt_id,activation_receipt_id,state,scope_contract)
select '89731ab3-0000-4000-8000-000000000001','00000001-0000-4000-8000-000000000000','22222222-2222-4222-8222-222222222222','google-drive','subj','rootid','11111111-1111-4111-8111-111111111111',
 array['inspect','create_file','create_topic','modify'],
 whimwren_private.storage_policy_scope_digest_v3('22222222-2222-4222-8222-222222222222','clued.storage-account-scope/3',array['inspect','create_file','create_topic','modify']),
 2,'00000005-0000-4000-8000-000000000000',1,'native_connection','clued.storage-master-disclosure/1','00000009-0000-4000-8000-000000000000','0000000a-0000-4000-8000-000000000000','active','clued.storage-account-scope/3';
set session_replication_role = origin;`);
    const versions = async () => Object.fromEntries((await admin.query(`select id::text, policy_version
      from whimwren_private.resource_center_profiles_v1 where id::text like '11111111-%'`)).rows.map((r) => [r.id, r.policy_version]));
    const valid = async () => (await admin.query(`select bool_and(scope_digest = whimwren_private.storage_policy_scope_digest_v3(
      connection_id, scope_contract, actions)) ok from whimwren_private.storage_account_policies_v2 where state = 'active'`)).rows[0].ok;
    assert.equal(await valid(), true);
    await admin.query(sql);

    await t.test('profiles in use move; a revoked connection keeps its profile as history', async () => {
      assert.deepEqual(await versions(), {
        '11111111-1111-4111-8111-111111111111': 'whimwren.resource-center-mutation-policy/1',
        '11111111-1111-4111-8111-111111111112': 'clued.resource-center-mutation-policy/1',
        '11111111-1111-4111-8111-111111111113': 'whimwren.resource-center-mutation-policy/1',
      });
    });
    await t.test('the active clued policy keeps its scope id, disclosure and digest', async () => {
      assert.equal(await valid(), true);
      const policy = (await admin.query(`select scope_contract, disclosure_version
        from whimwren_private.storage_account_policies_v2 where state = 'active'`)).rows[0];
      assert.deepEqual(policy, { scope_contract: 'clued.storage-account-scope/3', disclosure_version: 'clued.storage-master-disclosure/1' });
    });
    await t.test('a second run changes nothing', async () => {
      const before = await versions();
      await admin.query(sql);
      assert.deepEqual(await versions(), before);
      assert.equal(await valid(), true);
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

// B8 cloud storage step 3b (task 489152fa): 20261224212000 clears, by the Owner's decision, the clued-sealed ciphertext
// that can never be used again: the credential envelope of a revoked connection (to null) and the verifier envelope
// of an expired or completed OAuth attempt (to a fixed marker, the column is NOT NULL). It leaves a connection that is
// not revoked, whimwren-sealed envelopes and every row's other columns alone, refuses while a targeted row is still
// live or open, refuses to run before 20261224210000, and a rerun changes nothing.
const PURGE_MIGRATION = '20261224212000_whimwren_b8_cloud_purge_legacy_ciphertext_v1.sql';
const purgeEnvelope = (contract) => JSON.stringify({ contract, key_id: 'k1', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'B'.repeat(40) });
const purgeSeedSql = `set session_replication_role = replica;
insert into auth.users(id) values('00000001-0000-4000-8000-000000000000') on conflict do nothing;
insert into whimwren_private.storage_connections_v1(id,owner_id,profile_id,profile_version,source_decision_id,decision_version,provider,receipt_id,provider_subject,oauth_client_id,state,revoked_at,auth_mode,version,credential_version,credential_envelope)
values('22222222-2222-4222-8222-222222220001','00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111111111',1,'00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000','subj','client','reauthorization_required',null,'legacy',3,1,'${purgeEnvelope('clued.storage-credential/1')}'),
('22222222-2222-4222-8222-222222220002','00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111111112',1,'00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000','subj2','client','revoked',now(),'revoked',5,2,'${purgeEnvelope('clued.storage-credential/1')}'),
('22222222-2222-4222-8222-222222220003','00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111111113',1,'00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000','subj3','client','revoked',now(),'revoked',2,1,'${purgeEnvelope('whimwren.storage-credential/1')}'),
('22222222-2222-4222-8222-222222220004','00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111111114',1,'00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000',null,null,'revoked',now(),'revoked',1,0,null);
insert into whimwren_private.storage_oauth_attempts_v1(id,connection_id,owner_id,session_id,issuer_hash,connection_version,state_hash,verifier_envelope,expires_at,status)
values('33333333-3333-4333-8333-333333333301','22222222-2222-4222-8222-222222220002','00000001-0000-4000-8000-000000000000','00000010-0000-4000-8000-000000000000',repeat('a',64),1,repeat('1',64),'${purgeEnvelope('clued.storage-credential/1')}',now()-interval '1 day','prepared'),
('33333333-3333-4333-8333-333333333302','22222222-2222-4222-8222-222222220002','00000001-0000-4000-8000-000000000000','00000010-0000-4000-8000-000000000000',repeat('a',64),1,repeat('2',64),'${purgeEnvelope('clued.storage-credential/1')}',now()-interval '1 day','claimed'),
('33333333-3333-4333-8333-333333333303','22222222-2222-4222-8222-222222220001','00000001-0000-4000-8000-000000000000','00000010-0000-4000-8000-000000000000',repeat('a',64),1,repeat('3',64),'${purgeEnvelope('clued.storage-credential/1')}',now()+interval '5 minutes','completed'),
('33333333-3333-4333-8333-333333333304','22222222-2222-4222-8222-222222220001','00000001-0000-4000-8000-000000000000','00000010-0000-4000-8000-000000000000',repeat('a',64),1,repeat('4',64),'${purgeEnvelope('whimwren.storage-credential/1')}',now()-interval '1 day','prepared'),
('33333333-3333-4333-8333-333333333305','22222222-2222-4222-8222-222222220001','00000001-0000-4000-8000-000000000000','00000010-0000-4000-8000-000000000000',repeat('a',64),1,repeat('5',64),'${purgeEnvelope('clued.storage-credential/1')}',now()+interval '10 minutes','prepared');
set session_replication_role = origin;`;

test('whimwren contract ids (20261224212000): old-name ciphertext of revoked connections and finished attempts is cleared', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-whimwren-ciphertext-purge-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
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
    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(PURGE_MIGRATION), `${PURGE_MIGRATION} must exist`);
    const sql = await fs.readFile(path.join(root, 'supabase/migrations', PURGE_MIGRATION), 'utf8');
    for (const name of migrations) {
      if (name === WRITERS_MIGRATION) {
        // the guard refuses the purge while the writers still seal under clued ids
        await admin.query('begin');
        await assert.rejects(admin.query(sql), /whimwren_b8p_requires_20261224210000/);
        await admin.query('rollback');
      }
      if (name === PURGE_MIGRATION) break;
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await admin.query(purgeSeedSql);
    const snapshot = async () => (await admin.query(`select 'c:'||id::text k, state||'/'||auth_mode||'/'||version s,
        coalesce(credential_envelope->>'contract', credential_envelope::text) e from whimwren_private.storage_connections_v1
      union all select 'x:'||id::text, status||'/'||connection_id::text, coalesce(verifier_envelope->>'contract', verifier_envelope::text)
        from whimwren_private.storage_oauth_attempts_v1 order by 1`)).rows;
    const before = await snapshot();

    await t.test('an open attempt with a clued verifier is left alone, so a sign-in under way still finishes', async () => {
      await admin.query('begin');
      try {
        await admin.query(sql);
        assert.equal((await admin.query(`select verifier_envelope->>'contract' c from whimwren_private.storage_oauth_attempts_v1
          where id = '33333333-3333-4333-8333-333333333305'`)).rows[0].c, 'clued.storage-credential/1');
      } finally { await admin.query('rollback'); }
      assert.deepEqual(await snapshot(), before);
    });
    await t.test('a revoked connection that still has an active policy makes it refuse', async () => {
      await admin.query(`update whimwren_private.storage_oauth_attempts_v1 set expires_at = now() - interval '1 minute'
        where id = '33333333-3333-4333-8333-333333333305'`);
      await admin.query(`set session_replication_role = replica;
insert into whimwren_private.storage_account_policies_v2(id,owner_id,connection_id,provider,provider_subject,root_folder_id,profile_id,actions,scope_digest,policy_generation,source_decision_id,decision_version,consent_source,disclosure_version,consent_receipt_id,activation_receipt_id,state,scope_contract)
values('89731ab3-0000-4000-8000-000000000002','00000001-0000-4000-8000-000000000000','22222222-2222-4222-8222-222222220002','google-drive','subj2','rootid2','11111111-1111-4111-8111-111111111112',
 array['inspect','create_file','create_topic','modify'],repeat('0',64),1,'00000005-0000-4000-8000-000000000000',1,'native_connection','clued.storage-master-disclosure/1','00000009-0000-4000-8000-000000000000','0000000a-0000-4000-8000-000000000000','active','clued.storage-account-scope/3');
set session_replication_role = origin;`);
      await assert.rejects(admin.query(sql), /whimwren_b8p_live_connection: 1 /);
      await admin.query(`set session_replication_role = replica;
delete from whimwren_private.storage_account_policies_v2 where id = '89731ab3-0000-4000-8000-000000000002';
set session_replication_role = origin;`);
    });
    await t.test('only clued ciphertext on revoked connections and finished attempts is cleared', async () => {
      await admin.query(`set session_replication_role = replica;
update whimwren_private.storage_oauth_attempts_v1 set disclosure_version = 'clued.storage-read-disclosure/1'
  where id in ('33333333-3333-4333-8333-333333333303', '33333333-3333-4333-8333-333333333304');
set session_replication_role = origin;`);
      await admin.query(sql);
      // the consent id a finished attempt recorded is respelled
      assert.deepEqual((await admin.query(`select id::text, disclosure_version from whimwren_private.storage_oauth_attempts_v1
        where disclosure_version is not null order by 1`)).rows, [
        { id: '33333333-3333-4333-8333-333333333303', disclosure_version: 'whimwren.storage-read-disclosure/1' },
        { id: '33333333-3333-4333-8333-333333333304', disclosure_version: 'whimwren.storage-read-disclosure/1' },
      ]);
      const after = Object.fromEntries((await snapshot()).map((r) => [r.k, [r.s, r.e]]));
      assert.deepEqual(after, {
        // the live connection keeps its envelope; the revoked one loses it with no other change
        'c:22222222-2222-4222-8222-222222220001': ['reauthorization_required/legacy/3', 'clued.storage-credential/1'],
        'c:22222222-2222-4222-8222-222222220002': ['revoked/revoked/5', null],
        'c:22222222-2222-4222-8222-222222220003': ['revoked/revoked/2', 'whimwren.storage-credential/1'],
        'c:22222222-2222-4222-8222-222222220004': ['revoked/revoked/1', null],
        // expired (prepared, claimed, and the one that just ran out) and completed attempts carry the marker; the
        // rows stay, so the refresh token count keeps them
        'x:33333333-3333-4333-8333-333333333301': ['prepared/22222222-2222-4222-8222-222222220002', '{"purged": true}'],
        'x:33333333-3333-4333-8333-333333333302': ['claimed/22222222-2222-4222-8222-222222220002', '{"purged": true}'],
        'x:33333333-3333-4333-8333-333333333303': ['completed/22222222-2222-4222-8222-222222220001', '{"purged": true}'],
        'x:33333333-3333-4333-8333-333333333304': ['prepared/22222222-2222-4222-8222-222222220001', 'whimwren.storage-credential/1'],
        'x:33333333-3333-4333-8333-333333333305': ['prepared/22222222-2222-4222-8222-222222220001', '{"purged": true}'],
      });
      const marker = (await admin.query(`select whimwren_private.storage_envelope_valid_v1('{"purged":true}'::jsonb) ok`)).rows[0].ok;
      assert.equal(marker, false);
    });
    await t.test('a second run changes nothing', async () => {
      const first = await snapshot();
      await admin.query(sql);
      assert.deepEqual(await snapshot(), first);
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

// B8 cloud storage step 4 ("contract", task 489152fa): after 20261224230000 code names only whimwren.(storage|
// resource-center)-<x>. The old spelling is left in the translation helpers alone: storage_contract_id_v1 and
// storage_contract_ids_fold_v2 read historical values, storage_contract_id_legacy_v1 spells the bytes a stored hash was
// computed over. Historical rows (a revoked clued policy, a clued profile of a revoked connection) still verify and
// still pass the CHECKs, which now name only the whimwren id; fold_v1 is gone, and a second run changes nothing.
const CONTRACT_MIGRATION = '20261224230000_whimwren_b8_cloud_contract_ids_contract_v1.sql';
const CONTRACT_HELPERS = ['storage_contract_id_v1', 'storage_contract_id_legacy_v1', 'storage_contract_ids_fold_v2'];
const contractSeedSql = `set session_replication_role = replica;
insert into whimwren_private.resource_center_profiles_v1(id,user_id,project_id,profile_version,policy_version,managed_root,root_folder_id,root_parent_id,source_decision_id,receipt_id,cloud_runtime)
values('11111111-1111-4111-8111-111111110001','00000001-0000-4000-8000-000000000000','00000002-0000-4000-8000-000000000000','daily/1','whimwren.resource-center-mutation-policy/1','RR','rootid','parentid','00000003-0000-4000-8000-000000000000','00000004-0000-4000-8000-000000000000','{"contract":"whimwren.storage-cloud-runtime/1","allowed_root_children":["A"]}'),
('11111111-1111-4111-8111-111111110002','00000001-0000-4000-8000-000000000000','00000002-0000-4000-8000-000000000000','daily/1','clued.resource-center-mutation-policy/1','RS','rootid2','parentid','00000003-0000-4000-8000-000000000000','00000004-0000-4000-8000-000000000000','{"contract":"clued.storage-cloud-runtime/1","allowed_root_children":["A"]}');
insert into whimwren_private.storage_connections_v1(id,owner_id,profile_id,profile_version,source_decision_id,decision_version,provider,receipt_id,provider_subject,state,revoked_at)
values('22222222-2222-4222-8222-222222230001','00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111110001',1,'00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000','subj','reauthorization_required',null),
('22222222-2222-4222-8222-222222230002','00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111110002',1,'00000005-0000-4000-8000-000000000000',1,'google-drive','00000006-0000-4000-8000-000000000000','subj2','revoked',now());
insert into whimwren_private.resource_center_artifacts_v1(user_id,profile_id,path,provider_file_id,provider_file_version,target_kind,governance_class,source_decision_id,receipt_id,state)
values('00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111110001','RR/A','fidA','1','directory','ordinary','00000007-0000-4000-8000-000000000000','00000008-0000-4000-8000-000000000000','active'),
('00000001-0000-4000-8000-000000000000','11111111-1111-4111-8111-111111110002','RS/A','fidB','1','directory','ordinary','00000007-0000-4000-8000-000000000000','00000008-0000-4000-8000-000000000000','active');
insert into whimwren_private.storage_account_policies_v2(id,owner_id,connection_id,provider,provider_subject,root_folder_id,profile_id,actions,scope_digest,policy_generation,source_decision_id,decision_version,consent_source,disclosure_version,consent_receipt_id,activation_receipt_id,state,scope_contract,revoked_at,revocation_receipt_id)
select v.id::uuid,'00000001-0000-4000-8000-000000000000',v.conn::uuid,'google-drive',v.subj,v.root,v.profile::uuid,v.actions,
 whimwren_private.storage_policy_scope_digest_v3(v.conn::uuid,v.scope,v.actions),v.gen,'00000005-0000-4000-8000-000000000000',1,'native_connection',v.disclosure,
 '00000009-0000-4000-8000-000000000000','0000000a-0000-4000-8000-000000000000',v.state,v.scope,
 case when v.state = 'revoked' then now() end, case when v.state = 'revoked' then '0000000b-0000-4000-8000-000000000000'::uuid end
from (values
 ('44444444-0000-4000-8000-000000000001','22222222-2222-4222-8222-222222230001','subj','rootid','11111111-1111-4111-8111-111111110001',array['inspect','create_file','create_topic','modify'],'whimwren.storage-account-scope/3','whimwren.storage-master-disclosure/1','active',3),
 ('44444444-0000-4000-8000-000000000002','22222222-2222-4222-8222-222222230001','subj','rootid','11111111-1111-4111-8111-111111110001',array['inspect','create_file','create_topic','modify'],'clued.storage-account-scope/3','clued.storage-master-disclosure/1','revoked',2),
 ('44444444-0000-4000-8000-000000000003','22222222-2222-4222-8222-222222230002','subj2','rootid2','11111111-1111-4111-8111-111111110002',array['inspect','create_file','create_topic'],'clued.storage-account-scope/2','clued.storage-normal-use-disclosure/1','revoked',1)
) v(id,conn,subj,root,profile,actions,scope,disclosure,state,gen);
set session_replication_role = origin;`;

test('whimwren contract ids (20261224230000): code names only whimwren.*, historical clued rows still verify', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clued-whimwren-contract-only-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
    await admin.connect();
    await admin.query(BOOTSTRAP_SQL);
    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(CONTRACT_MIGRATION), `${CONTRACT_MIGRATION} must exist`);
    const sql = await fs.readFile(path.join(root, 'supabase/migrations', CONTRACT_MIGRATION), 'utf8');
    for (const name of migrations) {
      if (name === CONTRACT_MIGRATION) break;
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    await admin.query(contractSeedSql);
    const digests = async () => (await admin.query(`select id::text, scope_digest,
        scope_digest = whimwren_private.storage_policy_scope_digest_v3(connection_id, scope_contract, actions) ok
      from whimwren_private.storage_account_policies_v2 where id::text like '44444444-%' order by 1`)).rows;
    const before = await digests();
    assert.ok(before.every((row) => row.ok), 'the seeded policies verify before the step');
    await admin.query(sql);

    const state = async () => (await admin.query(`select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')' k,
        md5(p.prosrc) v from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('whimwren_private','public')
      union all select conrelid::regclass::text||'.'||conname, md5(pg_get_constraintdef(oid)) from pg_constraint
        where connamespace = 'whimwren_private'::regnamespace and contype = 'c'
      union all select 'profile:'||id::text, policy_version||'|'||coalesce(cloud_runtime->>'contract','') from whimwren_private.resource_center_profiles_v1
      union all select 'policy:'||id::text, scope_contract||'|'||disclosure_version||'|'||scope_digest from whimwren_private.storage_account_policies_v2
      order by 1`)).rows;

    await t.test('the helpers map the old spelling to the new one and back, and leave anything else alone', async () => {
      const r = (await admin.query(`select whimwren_private.storage_contract_id_v1('clued.storage-account-scope/3') a,
          whimwren_private.storage_contract_id_v1('whimwren.storage-account-scope/3') b,
          whimwren_private.storage_contract_id_v1('clued.google-drive-boundary/1') c,
          whimwren_private.storage_contract_id_v1('other.storage-account-scope/3') d,
          whimwren_private.storage_contract_id_legacy_v1('whimwren.resource-center-mutation-policy/1') e,
          whimwren_private.storage_contract_ids_fold_v2('{"contract":"clued.storage-adopt-attempt/1","x":["clued.resource-center-provider-attempt/1","clued.storage-x"],"n":1}'::jsonb) f`)).rows[0];
      assert.deepEqual(r, { a: 'whimwren.storage-account-scope/3', b: 'whimwren.storage-account-scope/3',
        c: 'clued.google-drive-boundary/1', d: 'other.storage-account-scope/3', e: 'clued.resource-center-mutation-policy/1',
        f: { contract: 'whimwren.storage-adopt-attempt/1', x: ['whimwren.resource-center-provider-attempt/1', 'clued.storage-x'], n: 1 } });
      assert.equal((await admin.query(`select to_regprocedure('whimwren_private.storage_contract_ids_fold_v1(jsonb)') is null gone`)).rows[0].gone, true);
    });
    await t.test('no function body, CHECK or default but the helpers names a clued storage id', async () => {
      const left = (await admin.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('whimwren_private','public') and p.prosrc ~ 'clued\\.(storage|resource-center)-'
          and p.proname <> all($1::text[]) order by 1`, [CONTRACT_HELPERS])).rows.map((r) => r.proname);
      assert.deepEqual(left, []);
      const checks = (await admin.query(`select conname, pg_get_constraintdef(oid) def from pg_constraint
        where connamespace = 'whimwren_private'::regnamespace and contype = 'c' and pg_get_constraintdef(oid) ~ '(storage|resource-center)-'`)).rows;
      assert.equal(checks.length >= 8, true);
      for (const c of checks) {
        assert.doesNotMatch(c.def, /clued\./, c.conname);
        assert.match(c.def, /storage_contract_id_v1\(/, c.conname);
      }
      const defaults = (await admin.query(`select count(*)::int n from pg_attrdef d where pg_get_expr(d.adbin, d.adrelid) ~ 'clued\\.(storage|resource-center)-'`)).rows[0].n;
      assert.equal(defaults, 0);
    });
    await t.test('historical policies keep their digest; the clued profile of a revoked connection is respelled', async () => {
      assert.deepEqual(await digests(), before);
      const profiles = Object.fromEntries((await admin.query(`select id::text, policy_version from whimwren_private.resource_center_profiles_v1
        where id::text like '11111111-1111-4111-8111-11111111000%'`)).rows.map((r) => [r.id, r.policy_version]));
      assert.deepEqual(profiles, { '11111111-1111-4111-8111-111111110001': 'whimwren.resource-center-mutation-policy/1',
        '11111111-1111-4111-8111-111111110002': 'whimwren.resource-center-mutation-policy/1' });
      const policies = (await admin.query(`select scope_contract from whimwren_private.storage_account_policies_v2
        where id::text like '44444444-%' order by id`)).rows.map((r) => r.scope_contract);
      assert.deepEqual(policies, ['whimwren.storage-account-scope/3', 'clued.storage-account-scope/3', 'clued.storage-account-scope/2']);
    });
    await t.test('the CHECKs still take a historical clued row and refuse another prefix', async () => {
      const insert = (version, id) => admin.query(`set session_replication_role = replica;
insert into whimwren_private.resource_center_profiles_v1(id,user_id,project_id,profile_version,policy_version,managed_root,root_folder_id,root_parent_id,source_decision_id,receipt_id)
values('${id}','00000001-0000-4000-8000-000000000000','00000002-0000-4000-8000-000000000000','g6/1','${version}','RZ${id.slice(-1)}','r${id.slice(-1)}','parentid','00000003-0000-4000-8000-000000000000','00000004-0000-4000-8000-000000000000');
set session_replication_role = origin;`);
      await admin.query('begin');
      try {
        await insert('clued.resource-center-mutation-policy/1', '11111111-1111-4111-8111-111111110003');
        await insert('whimwren.resource-center-mutation-policy/1', '11111111-1111-4111-8111-111111110004');
        await assert.rejects(insert('other.resource-center-mutation-policy/1', '11111111-1111-4111-8111-111111110005'), (e) => e.code === '23514');
      } finally { await admin.query('rollback'); }
    });
    await t.test('readers take both spellings of a stored value; writers emit whimwren', async () => {
      const envelope = (contract) => JSON.stringify({ contract, key_id: 'k1', nonce: 'AAAAAAAAAAAAAAAA', ciphertext: 'B'.repeat(40) });
      const valid = async (contract) => (await admin.query(`select whimwren_private.storage_envelope_valid_v1($1::jsonb) ok`, [envelope(contract)])).rows[0].ok;
      assert.equal(await valid('whimwren.storage-credential/1'), true);
      assert.equal(await valid('clued.storage-credential/1'), true);
      assert.equal(await valid('other.storage-credential/1'), false);
      const writers = (await admin.query(`select p.proname, p.prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'whimwren_private' and p.proname in ('storage_destructive_attempt_v1','storage_adopt_attempt_v1','storage_master_snapshot_v1')`)).rows;
      assert.equal(writers.length, 3);
      for (const w of writers) assert.match(w.prosrc, /'contract','whimwren\.(storage|resource-center)-/, w.proname);
    });
    await t.test('a second run changes nothing', async () => {
      const first = await state();
      await admin.query(sql);
      assert.deepEqual(await state(), first);
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});

// B8 cloud brand and consent text (task 489152fa): 20261224233000 says Whimwren in the onboarding Project/Decision
// names (the integration revoke hint is left as it is); 20261224234000 adds the Whimwren onboarding disclosure /3 next to /2 (whose
// renderers are unchanged, so a /2 attempt still verifies) and has the fresh-reconnect Decision record the Whimwren
// master and refresh wording. Both run again without a change, in either order.
const BRAND_TEXT_MIGRATION = '20261224233000_whimwren_b8_cloud_brand_text_v1.sql';
const CONSENT_TEXT_MIGRATION = '20261224234000_whimwren_b8_cloud_consent_text_v1.sql';
test('whimwren brand and consent text (20261224233000, 20261224234000): /3 says Whimwren, /2 still verifies', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-consent-text-db-'));
  const server = newCluster({
    databaseDir: directory, user: 'postgres', password: hex(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); },
  });
  const clients = [];
  try {
    await startCluster(server);
    const admin = server.getPgClient();
    clients.push(admin);
    await admin.connect();
    await admin.query(BOOTSTRAP_SQL);
    const migrations = (await fs.readdir(path.join(root, 'supabase/migrations')))
      .filter((name) => name.endsWith('.sql')).sort();
    assert.ok(migrations.includes(BRAND_TEXT_MIGRATION) && migrations.includes(CONSENT_TEXT_MIGRATION));
    const brand = await fs.readFile(path.join(root, 'supabase/migrations', BRAND_TEXT_MIGRATION), 'utf8');
    const consent = await fs.readFile(path.join(root, 'supabase/migrations', CONSENT_TEXT_MIGRATION), 'utf8');
    const render = async (fn, input) => (await admin.query(`select whimwren_private.${fn}($1::jsonb) txt`, [JSON.stringify(input)])).rows[0].txt;
    const input = { root: { mode: 'new', name: 'Whimwren_资料中心' }, tracks: ['资料', '项目', '归档'], normal_use_requested: true, default_refresh_requested: true };
    for (const name of migrations) {
      if (name === BRAND_TEXT_MIGRATION) break;
      try { await admin.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    const previous = await render('storage_onboard_master_disclosure_v1', input);
    const revokeBefore = (await admin.query(`select md5(p.prosrc) m from pg_proc p where p.proname = 'integration_revoke_core_v1'
      and p.pronamespace = 'whimwren_private'::regnamespace`)).rows[0].m;
    await admin.query(brand);
    await admin.query(consent);
    const body = async (sig) => (await admin.query(`select prosrc from pg_proc where oid = $1::regprocedure`, [sig])).rows[0].prosrc;
    const state = async () => (await admin.query(`select n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')' k,
        md5(p.prosrc) v from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('whimwren_private','public')
      union all select conrelid::regclass::text||'.'||conname, md5(pg_get_constraintdef(oid)) from pg_constraint
        where connamespace = 'whimwren_private'::regnamespace and contype = 'c' order by 1`)).rows;

    await t.test('/2 renders exactly as before; /3 is the same text in the Whimwren wording', async () => {
      assert.equal(await render('storage_onboard_master_disclosure_v1', input), previous);
      assert.match(previous, /^点击“确认并连接 Google Drive”即表示你确认：Clued 使用你/);
      const current = await render('storage_onboard_master_disclosure_v2', input);
      assert.doesNotMatch(current, /Clued/);
      assert.equal(current.replaceAll('Whimwren 使用你', 'Clued 使用你').replaceAll('Whimwren 服务端', 'Clued 服务端')
        .replaceAll('Whimwren 会在后台', 'Clued 会在后台'), previous);
    });
    await t.test('onboarding accepts /3 against the Whimwren text and reads it as full scope, as /2', async () => {
      const onboard = await body('public.whimwren_storage_onboard_v1(text,jsonb)');
      assert.match(onboard, /'whimwren\.storage-onboard-disclosure\/3' and p_input->>'disclosure_text' is distinct from\s+whimwren_private\.storage_onboard_master_disclosure_v2\(p_input\)/);
      assert.match(onboard, /'whimwren\.storage-onboard-disclosure\/2' and p_input->>'disclosure_text' is distinct from\s+whimwren_private\.storage_onboard_master_disclosure_v1\(p_input\)/);
      const profiles = (await admin.query(`select v, whimwren_private.storage_onboard_view_v1(jsonb_populate_record(null::whimwren_private.storage_onboard_attempts_v1,
          jsonb_build_object('normal_use_requested', true, 'disclosure_version', v)))->>'requested_scope_profile' p
        from unnest(array['whimwren.storage-onboard-disclosure/1','whimwren.storage-onboard-disclosure/2','whimwren.storage-onboard-disclosure/3']) v`)).rows;
      assert.deepEqual(profiles.map((r) => r.p), ['normal', 'full', 'full']);
      const check = (await admin.query(`select pg_get_constraintdef(oid) d from pg_constraint where conname = 'storage_onboard_attempts_v1_disclosure_version_check'`)).rows[0].d;
      assert.match(check, /storage-onboard-disclosure\/3/);
      const activate = await body('whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)');
      assert.equal(activate.split("in ('whimwren.storage-onboard-disclosure/2','whimwren.storage-onboard-disclosure/3')").length - 1, 3);
      assert.match(activate, /'Whimwren 资料中心：'/);
      assert.match(activate, /作为 Whimwren 资料根/);
    });
    await t.test('the reconnect Decision says Whimwren; the integration revoke hint is left as it is', async () => {
      const lifecycle = await body('public.whimwren_storage_owner_lifecycle_v1(text,jsonb)');
      assert.match(lifecycle, /whimwren_private\.storage_master_disclosure_v2\(coalesce\(p\.display_name,p\.managed_root\)\)/);
      assert.match(lifecycle, /允许 Whimwren 在后台自动续签此连接/);
      assert.doesNotMatch(lifecycle, /允许 Clued|storage_master_disclosure_v1\(/);
      const master = (await admin.query(`select whimwren_private.storage_master_disclosure_v2('R') txt`)).rows[0].txt;
      assert.match(master, /Whimwren 服务端将操作限制在这个目录内/);
      assert.doesNotMatch(master, /Clued/);
      const revoke = (await admin.query(`select p.prosrc from pg_proc p where p.proname = 'integration_revoke_core_v1'
        and p.pronamespace = 'whimwren_private'::regnamespace`)).rows[0].prosrc;
      // Not part of B8-S/T: these two files leave integration_revoke_core_v1 exactly as the chain before them has it.
      assert.equal(crypto.createHash('md5').update(revoke).digest('hex'), revokeBefore);
    });
    await t.test('a second run of either file, in either order, changes nothing', async () => {
      const first = await state();
      await admin.query(consent);
      await admin.query(brand);
      await admin.query(consent);
      assert.deepEqual(await state(), first);
    });
  } finally {
    for (const client of clients.reverse()) await client.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
