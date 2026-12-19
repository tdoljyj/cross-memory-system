// 489152fa B6 PR-3a (task 738ae4ea) + PR-3b/3c: credential prefixes.
// PR-3a test: after 20261219000000 no live function keeps a single-prefix ses or
// lk format check. PR-3b test (N7/N8 below): after 20261219020000 the live
// issuing literals of ses, lk, p5s and the one-time wch/oaa/ogr/apc are
// `whimwren_`, while headless bnd is still issued as `clued_bnd_`.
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
const KEPT_OLD = ['bnd', 'inv', 'cft', 'cpt', 'cwt', 'wce', 'wcm', 'srp', 'ci', 'hbt', 'hbc', 'brl', 'brh', 'rfo'];

test('credential prefix issuance (20261219020000): switched literals issue whimwren_, headless bnd stays clued_', async () => {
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

    // N8: headless bnd is not switched in this release, and the other prefixes
    // outside PR-3b/3c keep their old issuing literal.
    assert.ok(defs.some((row) => row.def.includes(`'clued_bnd_'`)),
      'headless binding issuance must still issue clued_bnd_ (B7 switches it with the node side)');
    assert.deepEqual(defs.filter((row) => row.def.includes(`'whimwren_bnd_'`)).map((row) => row.proname), [],
      'the database must not issue whimwren_bnd_ before B7');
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
      if (name === ISSUE_MIGRATION || name === EXPAND_MIGRATION) continue;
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
