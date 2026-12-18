// 489152fa B6 PR-3a (task 738ae4ea): credential prefixes, acceptance only.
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

test('credential prefix acceptance (20261219000000): live ses and lk checks accept both prefixes', { timeout: 300000 }, async () => {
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
