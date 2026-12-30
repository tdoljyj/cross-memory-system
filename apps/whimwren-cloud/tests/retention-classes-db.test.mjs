// Every table declares how long its rows live (FABLE-prod-db-shrink-v2-20261124 §7, B2).
//
// The table list is pg_class of a database that replayed every migration of the repository (as the database tests do), not
// the production snapshot catalog.json, which misses every table created after it was captured. The declarations are
// supabase/retention-classes.json:
//   schemas          the schemas this check covers: every table in them must be declared;
//   excludedSchemas  schema -> why its tables are not declared here;
//   tables           "<schema>.<table>" -> { class, ... } with class one of
//     rule       { rule }: the whimwren_private.retention_rule_*_v<n>(timestamptz) returns integer function that clears it
//                (the daily retention sweep calls every such function);
//     canonical  the user's own content;
//     state      { reason }: bounded by the number of entities, and why;
//     ledger     { reason }: a business ledger kept as such, and why;
//     pending    { owner, expiresOn }: not decided yet; red after expiresOn (Asia/Shanghai date).
// A schema with tables that neither list names, a table not declared, a declared table that no longer exists, a class
// without its field and a lapsed pending entry all fail.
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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = path.join(root, 'supabase/retention-classes.json');
const RULE_NAME = /^retention_rule_[a-z0-9_]+_v[0-9]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
const shanghaiToday = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(new Date());

// Every ordinary, partitioned and materialized relation outside the system schemas; a partition is declared through its parent.
const INVENTORY_SQL = `select n.nspname as schema, c.relname as name
  from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'm') and not c.relispartition
    and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp_|toast_temp_)'
  order by 1, 2`;
// The functions the retention sweep discovers: the same name pattern and signature.
const RULES_SQL = `select p.proname as name
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'whimwren_private' and p.proname ~ '^retention_rule_[a-z0-9_]+_v[0-9]+$'
    and p.pronargs = 1 and p.proargtypes[0] = 'timestamptz'::regtype and p.prorettype = 'integer'::regtype`;

async function inventory(db) {
  const [tables, rules] = [await db.query(INVENTORY_SQL), await db.query(RULES_SQL)];
  return { tables: tables.rows.map((row) => `${row.schema}.${row.name}`), rules: new Set(rules.rows.map((row) => row.name)) };
}

function retentionErrors(registry, { tables, rules }, today = shanghaiToday()) {
  const errors = [];
  const schemas = Array.isArray(registry?.schemas) ? registry.schemas : [];
  const excluded = registry?.excludedSchemas && typeof registry.excludedSchemas === 'object' ? registry.excludedSchemas : {};
  const declared = registry?.tables && typeof registry.tables === 'object' ? registry.tables : {};
  if (!Array.isArray(registry?.schemas) || !schemas.every(nonEmpty)) errors.push('schemas must be a list of schema names');
  for (const [schema, reason] of Object.entries(excluded)) {
    if (!nonEmpty(reason)) errors.push(`excludedSchemas.${schema}: needs a reason`);
    if (schemas.includes(schema)) errors.push(`${schema}: in both schemas and excludedSchemas`);
  }
  const present = new Set(tables);
  for (const schema of new Set(tables.map((name) => name.slice(0, name.indexOf('.'))))) {
    if (!schemas.includes(schema) && !Object.hasOwn(excluded, schema)) {
      errors.push(`${schema}: has tables (${tables.filter((name) => name.startsWith(`${schema}.`)).join(', ')}) but neither schemas nor excludedSchemas names it`);
    }
  }
  for (const name of tables) {
    if (schemas.includes(name.slice(0, name.indexOf('.'))) && !Object.hasOwn(declared, name)) errors.push(`${name}: no retention class declared`);
  }
  for (const [name, entry] of Object.entries(declared)) {
    const label = `${name} (${entry?.class})`;
    if (!schemas.includes(name.slice(0, name.indexOf('.')))) errors.push(`${name}: declared outside the checked schemas`);
    else if (!present.has(name)) errors.push(`${name}: declared but no such table after the migrations`);
    switch (entry?.class) {
      case 'rule':
        if (!RULE_NAME.test(entry.rule ?? '')) errors.push(`${label}: rule must name a whimwren_private.retention_rule_*_v<n> function`);
        else if (!rules.has(entry.rule)) errors.push(`${label}: whimwren_private.${entry.rule}(timestamptz) returns integer does not exist`);
        break;
      case 'canonical':
        break;
      case 'state':
      case 'ledger':
        if (!nonEmpty(entry.reason)) errors.push(`${label}: needs a reason`);
        // §14.4: a class the author is not sure of is pending (owner, expiry), never state or ledger.
        else if (entry.reason.includes('低把握')) errors.push(`${label}: a reason with 低把握 must be pending`);
        break;
      case 'pending':
        if (!nonEmpty(entry.owner)) errors.push(`${label}: needs an owner`);
        if (!DATE.test(entry.expiresOn ?? '') || new Date(`${entry.expiresOn}T00:00:00Z`).toISOString().slice(0, 10) !== entry.expiresOn) {
          errors.push(`${label}: expiresOn must be a date (YYYY-MM-DD)`);
        } else if (entry.expiresOn < today) {
          errors.push(`${label}: undecided since ${entry.expiresOn} (owner ${entry.owner}); declare its class`);
        }
        break;
      default:
        errors.push(`${name}: class must be one of rule, canonical, state, ledger, pending`);
    }
  }
  return errors;
}

// Receipt operations must each be registered as trace or evidence, and the trace set must equal the database list.
// The names written come from the replayed functions (receiptWrites), not from migration text: every literal name must
// be registered; every function that writes a computed name must be a receiptWriters key whose names are registered
// and include one of that site's shape; a receiptWriters key whose function writes no computed name is stale.
function receiptRegistrationErrors(registry, { traceOperations, writes }) {
  const errors = [];
  const ops = registry?.receiptOperations && typeof registry.receiptOperations === 'object' ? registry.receiptOperations : {};
  const writers = registry?.receiptWriters && typeof registry.receiptWriters === 'object' ? registry.receiptWriters : {};
  for (const [name, kind] of Object.entries(ops)) {
    if (kind !== 'trace' && kind !== 'evidence') errors.push(`receiptOperations.${name}: must be trace or evidence`);
  }
  if (Array.isArray(traceOperations)) {
    const trace = Object.entries(ops).filter(([, kind]) => kind === 'trace').map(([name]) => name).sort();
    const expected = [...traceOperations].sort();
    if (JSON.stringify(trace) !== JSON.stringify(expected)) {
      errors.push(`receiptOperations: trace set ${JSON.stringify(trace)} != database list ${JSON.stringify(expected)}`);
    }
  } else {
    errors.push('receiptOperations: the database trace list is unavailable');
  }
  for (const [fn, names] of Object.entries(writers)) {
    if (!Array.isArray(names)) { errors.push(`receiptWriters.${fn}: must list operation names`); continue; }
    for (const name of names) if (!(name in ops)) errors.push(`receiptWriters.${fn}: ${name} is not in receiptOperations`);
  }
  const computedBy = new Set((writes?.computed ?? []).map((site) => site.fn));
  for (const fn of Object.keys(writers)) {
    if (!computedBy.has(fn)) errors.push(`receiptWriters.${fn}: writes no computed operation name`);
  }
  for (const literal of writes?.literals ?? []) {
    if (!(literal in ops)) errors.push(`receiptOperations: operation literal '${literal}' is not registered`);
  }
  for (const site of writes?.computed ?? []) {
    const names = writers[site.fn];
    if (!Array.isArray(names)) {
      errors.push(`receiptWriters: ${site.fn} writes a computed operation name (${site.expr}); list the names it writes`);
    } else if (!names.some((name) => new RegExp(site.shape).test(name))) {
      errors.push(`receiptWriters.${site.fn}: no listed name has the shape of ${site.expr}`);
    }
  }
  return errors;
}

// A function under an old name that only forwards (B8 keeps one: the Grant door) is not scanned as a writer (it would
// repeat a writer under its old name); a function under an old name that does more than forward is scanned like any other,
// and the old-name test below fails on it.
const OLD_SCHEMAS = "'clued_private', 'clued_storage_source', 'clued_watchdog'";
const OLD_FUNCTIONS = `(n.nspname in (${OLD_SCHEMAS}) or (n.nspname = 'public' and p.proname like 'clued\\_%'))`;
const FORWARDER = `(p.prosrc ~ '^(select \\* from |select |call )"?(public|whimwren_[a-z_]+)"?\\."?[a-z0-9_]+"?\\((\\$[0-9]+,)*(variadic )?\\$[0-9]+\\)$'
  or p.prosrc ~ '^(select \\* from |select |call )"?(public|whimwren_[a-z_]+)"?\\."?[a-z0-9_]+"?\\(\\)$')`;

// The functions as the replayed database has them (pg_proc): migrations patch bodies by text replacement and rename
// or move functions, so the migration text is not the current body.
const RECEIPT_FUNCTIONS_SQL = `select n.nspname || '.' || p.proname as name, p.prosrc as body,
    coalesce(p.proargnames, '{}'::text[]) as names, coalesce(p.proargmodes::text[], '{}'::text[]) as modes
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  join pg_catalog.pg_language l on l.oid = p.prolang
  where l.lanname in ('sql', 'plpgsql') and n.nspname not in ('pg_catalog', 'information_schema')
    and not (${OLD_FUNCTIONS} and ${FORWARDER})`;

async function receiptFunctions(db) {
  return (await db.query(RECEIPT_FUNCTIONS_SQL)).rows.map((row) => ({ name: row.name, body: row.body,
    params: row.names.filter((_, i) => row.modes.length === 0 || ['i', 'b', 'v'].includes(row.modes[i]))
      .map((name) => name.toLowerCase()) }));
}

// text: the body with comments blanked; shape: also string contents blanked (quotes kept), so searches see only code.
function sqlText(body) {
  const text = [];
  const shape = [];
  for (let i = 0; i < body.length;) {
    let stop;
    let kind = 'code';
    if (body.startsWith('--', i)) {
      stop = body.indexOf('\n', i);
      if (stop < 0) stop = body.length;
      kind = 'comment';
    } else if (body.startsWith('/*', i)) {
      stop = body.indexOf('*/', i + 2);
      stop = stop < 0 ? body.length : stop + 2;
      kind = 'comment';
    } else if (body[i] === "'") {
      stop = i + 1;
      while (stop < body.length && !(body[stop] === "'" && body[stop + 1] !== "'")) stop += body[stop] === "'" ? 2 : 1;
      stop = Math.min(stop + 1, body.length);
      kind = 'string';
    } else {
      stop = i + 1;
      while (stop < body.length && body[stop] !== "'" && !body.startsWith('--', stop) && !body.startsWith('/*', stop)) stop += 1;
    }
    const chunk = body.slice(i, stop);
    const blank = ' '.repeat(chunk.length);
    text.push(kind === 'comment' ? blank : chunk);
    shape.push(kind === 'code' ? chunk : kind === 'string' && chunk.length > 1 ? "'" + blank.slice(2) + "'" : blank);
    i = stop;
  }
  return { text: text.join(''), shape: shape.join('') };
}

// The top-level comma-separated items of the bracket opened at shape[open], and the index of its closing bracket.
function sqlList(text, shape, open) {
  const items = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < shape.length; i += 1) {
    const c = shape[i];
    if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') {
      depth -= 1;
      if (depth === 0) { items.push(text.slice(from, i).trim()); return { items, end: i }; }
    } else if (c === ',' && depth === 1) { items.push(text.slice(from, i).trim()); from = i + 1; }
  }
  return { items, end: shape.length };
}

// An operation expression split on its top-level || into literal, parameter (its index) and opaque parts; a named
// (=>) or missing argument is opaque.
function concatParts(expr, params) {
  if (expr === undefined || expr.includes('=>')) return [{ opaque: expr ?? '(no argument)' }];
  const { text, shape } = sqlText(expr);
  const raw = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= shape.length; i += 1) {
    const c = shape[i];
    if (c === '(' || c === '[') depth += 1;
    else if (c === ')' || c === ']') depth -= 1;
    else if (i === shape.length || (c === '|' && shape[i + 1] === '|' && depth === 0)) {
      raw.push(text.slice(from, i).trim().replace(/::\s*text$/i, ''));
      from = i + 2;
      i += 1;
    }
  }
  return raw.map((part) => {
    const literal = /^'((?:[^']|'')*)'$/.exec(part);
    if (literal) return { literal: literal[1].replaceAll("''", "'") };
    const index = /^[a-z_][a-z0-9_]*$/i.test(part) ? params.indexOf(part.toLowerCase()) : -1;
    return index >= 0 ? { param: index } : { opaque: part };
  });
}

const escapeRe = (value) => value.replace(/[.*+?^{}()|[\]\\]/g, (c) => '\\' + c).replace(/[$]/g, '\\x24');

// Every place a function writes an operation name into public.whimwren_audit_receipts: each VALUES row of a direct insert,
// and each call to a writer. A writer is a function whose site is built only from literals and its own parameters, so
// its callers' arguments are substituted (to a fixpoint): ci_apply_v1's kind||'_apply' called with 'ci_node' writes
// ci_node_apply. A site of literals only is a literal name; any opaque part (a variable, CASE, call, named or missing
// argument, an insert without a column list or VALUES) makes it computed, to be declared in receiptWriters.
function receiptWrites(functions) {
  const bodies = functions.map((fn) => ({ ...fn, ...sqlText(fn.body ?? '') }));
  const writers = new Map();
  const sitesOf = (fn) => {
    const sites = [];
    for (const match of fn.shape.matchAll(/(?<![a-z0-9_$.])insert\s+into\s+(?:public\s*\.\s*)?whimwren_audit_receipts(?![a-z0-9_$])/gi)) {
      const after = match.index + match[0].length;
      const columns = /^\s*\(/.exec(fn.shape.slice(after));
      if (!columns) { sites.push([{ opaque: 'insert without a column list' }]); continue; }
      const list = sqlList(fn.text, fn.shape, after + columns[0].length - 1);
      const index = list.items.findIndex((column) => column.toLowerCase() === 'operation');
      let rest = list.end + 1;
      let values = /^\s*values\s*\(/i.exec(fn.shape.slice(rest));
      if (index < 0 || !values) { sites.push([{ opaque: 'insert without operation values' }]); continue; }
      while (values) {
        const row = sqlList(fn.text, fn.shape, rest + values[0].length - 1);
        sites.push(concatParts(row.items[index], fn.params));
        rest = row.end + 1;
        values = /^\s*,\s*\(/.exec(fn.shape.slice(rest));
      }
    }
    for (const [writer, templates] of writers) {
      const [schema, name] = writer.split('.');
      const call = new RegExp('(?<![a-z0-9_$.])(?:([a-z_][a-z0-9_]*)\\s*\\.\\s*)?' + escapeRe(name) + '\\s*\\(', 'gi');
      for (const match of fn.shape.matchAll(call)) {
        if (match[1] && match[1].toLowerCase() !== schema) continue;
        const args = sqlList(fn.text, fn.shape, match.index + match[0].length - 1).items;
        for (const template of templates.values()) {
          sites.push(template.flatMap((part) => (part.param === undefined ? [part] : concatParts(args[part.param], fn.params))));
        }
      }
    }
    return sites;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const fn of bodies) {
      for (const parts of sitesOf(fn)) {
        if (parts.some((part) => part.opaque !== undefined) || !parts.some((part) => part.param !== undefined)) continue;
        if (!writers.has(fn.name)) writers.set(fn.name, new Map());
        const key = JSON.stringify(parts);
        if (!writers.get(fn.name).has(key)) { writers.get(fn.name).set(key, parts); changed = true; }
      }
    }
  }
  const literals = new Set();
  const computed = [];
  for (const fn of bodies) {
    for (const parts of sitesOf(fn)) {
      if (parts.every((part) => part.literal !== undefined)) literals.add(parts.map((part) => part.literal).join(''));
      else if (parts.some((part) => part.opaque !== undefined)) {
        computed.push({ fn: fn.name,
          expr: parts.map((part) => (part.literal !== undefined ? "'" + part.literal + "'" : part.opaque ?? '$' + (part.param + 1))).join('||'),
          shape: '^' + parts.map((part) => (part.literal !== undefined ? escapeRe(part.literal) : '.+')).join('') + '$' });
      }
    }
  }
  return { literals: [...literals].sort(), computed };
}


test('every table the migrations create declares its retention class', { timeout: 300000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-retention-classes-'));
  const server = newCluster({ databaseDir: directory, user: 'postgres', password: crypto.randomUUID(),
    persistent: false, initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS],
    onLog() {}, onError(message) { process.stderr.write(`${message}\n`); } });
  let db;
  try {
    await startCluster(server);
    db = server.getPgClient();
    await db.connect();
    await db.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    const names = (await fs.readdir(path.join(root, 'supabase/migrations'))).filter((name) => name.endsWith('.sql')).sort();
    for (const name of names) {
      try { await db.query(await fs.readFile(path.join(root, 'supabase/migrations', name), 'utf8')); }
      catch (error) { throw new Error(`Migration ${name}: ${error.message}`, { cause: error }); }
    }
    // The row security probe below inserts a Binding straight into the table, without the v12 issuance flow.
    await allowRawTestBindings(db);
    const replayed = await inventory(db);
    assert.ok(replayed.tables.length > 200, `${replayed.tables.length} tables`);
    const registry = JSON.parse(await fs.readFile(REGISTRY, 'utf8'));
    let traceOperations = null;
    try { traceOperations = (await db.query('select whimwren_private.retention_receipt_trace_operations_v1() ops')).rows[0].ops; }
    catch { traceOperations = null; }
    const writes = receiptWrites(await receiptFunctions(db));

    await t.test('the committed declarations cover exactly the replayed tables', () => {
      assert.deepEqual(retentionErrors(registry, replayed), []);
      // The two measurement tables were undecided until 2026-12-29; nothing lapses the day after (2430e49f).
      assert.deepEqual(retentionErrors(registry, replayed, '2026-12-30'), []);
    });

    // B8 dropped the old-name shells (20261227020000). One is left: the Grant door, which registered nodes still call by
    // its old name. It stays a thin forwarder with the new function's grants, and nothing else keeps an old name.
    await t.test('the only old name left is the Grant door shell, a thin forwarder with the new function\'s grants', async () => {
      const left = (await db.query(`select p.oid::regprocedure::text as shim, ${FORWARDER} as forwards, p.prosecdef as definer,
          p.proacl::text = tg.proacl::text as same_acl, p.proowner = tg.proowner as same_owner
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        left join pg_proc tg on tg.pronamespace = p.pronamespace and tg.proname = 'whimwren_owner_grant_door_consume_v1'
          and tg.proargtypes = p.proargtypes
        where ${OLD_FUNCTIONS}`)).rows;
      assert.deepEqual(left, [{ shim: 'clued_owner_grant_door_consume_v1(text,jsonb)', forwards: true, definer: false,
        same_acl: true, same_owner: true }]);
      assert.deepEqual((await db.query(`select nspname from pg_namespace where nspname in (${OLD_SCHEMAS})`)).rows, []);
      assert.deepEqual((await db.query(`select c.oid::regclass::text as name from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('v', 'm') and c.relname like 'clued\\_%'`)).rows, []);
    });

    // A transaction that is rolled back; asKeep runs one statement as a role with a signed-in user, and an error leaves the transaction usable.
    const probe = async (body) => {
      await db.query('begin');
      try { return await body(); } finally { await db.query('rollback'); }
    };
    const asKeep = async (role, user, sql, args) => {
      await db.query('savepoint as_role');
      try {
        await db.query(`set local role ${role}`);
        await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [user ?? '']);
        const result = await db.query(sql, args);
        await db.query('reset role');
        await db.query('release savepoint as_role');
        return result;
      } catch (error) {
        await db.query('rollback to savepoint as_role');
        await db.query('release savepoint as_role');
        throw error;
      }
    };
    const denied = (sqlstate) => (error) => { assert.equal(error.code, sqlstate, error.message); return true; };
    const ALICE = '11111111-1111-4111-8111-111111111111';
    const BOB = '22222222-2222-4222-8222-222222222222';

    await t.test('reads and writes of a Binding work and row security of the table still decides', () => probe(async () => {
      await db.query(`insert into auth.users(id) values ('${ALICE}'), ('${BOB}')`);
      // a signed-in user has no whole-table writes on Bindings (credential-table-privileges); give them for this probe, so
      // that what is left to stop a stranger is the row security of the table
      await db.query('grant select, insert, update, delete on public.whimwren_agent_bindings to authenticated');
      // the rows written here carry no token_hash, so they take this default
      await db.query(`alter table public.whimwren_agent_bindings alter column token_hash set default 'cv1:' || md5(random()::text) || md5(random()::text)`);
      const id = '33333333-3333-4333-8333-333333333333';
      const insert = `insert into public.whimwren_agent_bindings(id, user_id, agent_name, vendor) values ($1, $2, 'agent', 'vendor')`;
      assert.equal((await asKeep('authenticated', ALICE, insert, [id, ALICE])).rowCount, 1);
      await assert.rejects(asKeep('authenticated', BOB, insert, ['55555555-5555-4555-8555-555555555555', ALICE]),
        denied('42501'), 'Bob cannot insert a row of Alice');
      // insert ... on conflict
      const upsert = `insert into public.whimwren_agent_bindings(id, user_id, agent_name, vendor) values ($1, $2, 'agent', 'vendor')
        on conflict (id) do update set revoked_at = now() returning id`;
      await assert.rejects(asKeep('authenticated', BOB, upsert, [id, BOB]), denied('42501'), 'Bob cannot take over a row of Alice by upsert');
      assert.equal((await db.query('select revoked_at from public.whimwren_agent_bindings where id = $1', [id])).rows[0].revoked_at, null);
      assert.deepEqual((await asKeep('authenticated', ALICE, upsert, [id, ALICE])).rows, [{ id }]);
      assert.ok((await db.query('select revoked_at from public.whimwren_agent_bindings where id = $1', [id])).rows[0].revoked_at, 'the upsert reached the renamed table');
      // select / update / delete see only the own rows
      assert.deepEqual((await asKeep('authenticated', BOB, 'select id from public.whimwren_agent_bindings')).rows, []);
      assert.equal((await asKeep('authenticated', BOB, 'update public.whimwren_agent_bindings set revoked_at = now() where id = $1', [id])).rowCount, 0);
      assert.equal((await asKeep('authenticated', BOB, 'delete from public.whimwren_agent_bindings where id = $1', [id])).rowCount, 0);
      assert.deepEqual((await asKeep('authenticated', ALICE, 'select id from public.whimwren_agent_bindings')).rows, [{ id }]);
      const second = '66666666-6666-4666-8666-666666666666';
      assert.equal((await asKeep('authenticated', ALICE, insert, [second, ALICE])).rowCount, 1);
      assert.equal((await asKeep('authenticated', ALICE, 'update public.whimwren_agent_bindings set revoked_at = now() where id = $1', [second])).rowCount, 1);
      assert.equal((await asKeep('authenticated', ALICE, 'delete from public.whimwren_agent_bindings where id = $1', [id])).rowCount, 1);
      assert.equal((await db.query('select count(*)::int n from public.whimwren_agent_bindings where id = $1', [id])).rows[0].n, 0);
      // anon has nothing on the table
      await assert.rejects(asKeep('anon', null, 'select 1 from public.whimwren_agent_bindings'), denied('42501'));
    }));

    await t.test('column grants: a signed-in user reads the Binding columns it was given, revokes, and still cannot read token_hash', () => probe(async () => {
      await db.query(`insert into auth.users(id) values ('${ALICE}'), ('${BOB}')`);
      const binding = '44444444-4444-4444-8444-444444444444';
      await db.query(`insert into public.whimwren_agent_bindings(id, user_id, token_hash, agent_name, vendor) values ($1, $2, 'cv1:' || repeat('a', 64), 'agent', 'vendor')`, [binding, ALICE]);
      // the Worker's own query (worker/continuity.ts listBindings) and revokeBinding
      const list = 'select id, vendor, agent_name, scopes, context_keys, created_at, last_used_at, revoked_at from public.whimwren_agent_bindings order by created_at desc';
      assert.deepEqual((await asKeep('authenticated', ALICE, list)).rows.map((row) => row.id), [binding]);
      assert.deepEqual((await asKeep('authenticated', BOB, list)).rows, []);
      assert.equal((await asKeep('authenticated', BOB, 'update public.whimwren_agent_bindings set revoked_at = now() where id = $1', [binding])).rowCount, 0);
      // the table refuses token_hash to a signed-in user
      await assert.rejects(asKeep('authenticated', ALICE, 'select token_hash from public.whimwren_agent_bindings'), denied('42501'));
      await assert.rejects(asKeep('authenticated', ALICE, `update public.whimwren_agent_bindings set agent_name = 'x' where id = $1`, [binding]), denied('42501'));
      assert.equal((await asKeep('authenticated', ALICE, 'update public.whimwren_agent_bindings set revoked_at = now() where id = $1 and revoked_at is null', [binding])).rowCount, 1);
      assert.ok((await db.query('select revoked_at from public.whimwren_agent_bindings where id = $1', [binding])).rows[0].revoked_at);
    }));

    // Fixture migrations run in a transaction that is rolled back, so each case sees the replayed database plus its own change.
    const withFixture = async (sql, body) => {
      await db.query('begin');
      try {
        await db.query(sql);
        return await body(await inventory(db));
      } finally {
        await db.query('rollback');
      }
    };
    const edited = (change) => { const copy = structuredClone(registry); change(copy); return copy; };

    await t.test('a new table is red until it is declared', () => withFixture(
      'create table whimwren_private.retention_fixture_unlisted_v1(id bigint primary key)', (state) => {
        assert.deepEqual(retentionErrors(registry, state), ['whimwren_private.retention_fixture_unlisted_v1: no retention class declared']);
        const declared = edited((copy) => { copy.tables['whimwren_private.retention_fixture_unlisted_v1'] = { class: 'canonical' }; });
        assert.deepEqual(retentionErrors(declared, state), []);
      }));

    await t.test('a new schema with a table is red until one of the schema lists names it', () => withFixture(
      'create schema retention_fixture; create table retention_fixture.t(id int)', (state) => {
        const [error, ...rest] = retentionErrors(registry, state);
        assert.deepEqual(rest, []);
        assert.match(error, /^retention_fixture: has tables \(retention_fixture\.t\) but neither schemas nor excludedSchemas names it$/);
        assert.deepEqual(retentionErrors(edited((copy) => { copy.excludedSchemas.retention_fixture = 'fixture'; }), state), []);
        assert.deepEqual(retentionErrors(edited((copy) => { copy.excludedSchemas.retention_fixture = ' '; }), state),
          ['excludedSchemas.retention_fixture: needs a reason']);
        const covered = edited((copy) => { copy.schemas.push('retention_fixture'); });
        assert.deepEqual(retentionErrors(covered, state), ['retention_fixture.t: no retention class declared']);
        covered.tables['retention_fixture.t'] = { class: 'state', reason: 'fixture' };
        assert.deepEqual(retentionErrors(covered, state), []);
      }));

    await t.test('a declared table that no longer exists is red', () => {
      const stale = edited((copy) => { copy.tables['whimwren_private.retention_fixture_dropped_v1'] = { class: 'canonical' }; });
      assert.deepEqual(retentionErrors(stale, replayed), ['whimwren_private.retention_fixture_dropped_v1: declared but no such table after the migrations']);
      const outside = edited((copy) => { copy.tables['auth.users'] = { class: 'canonical' }; });
      assert.deepEqual(retentionErrors(outside, replayed), ['auth.users: declared outside the checked schemas']);
    });

    const someTable = replayed.tables.find((name) => registry.tables[name]?.class === 'state');
    await t.test('state and ledger need a reason', () => {
      for (const kind of ['state', 'ledger']) {
        for (const reason of [undefined, '', '  ']) {
          const copy = edited((r) => { r.tables[someTable] = { class: kind, reason }; });
          assert.deepEqual(retentionErrors(copy, replayed), [`${someTable} (${kind}): needs a reason`]);
        }
      }
      // FABLE-prod-db-shrink-v2-20261124 §14.4: a class the author is not sure of is pending, not state or ledger.
      for (const kind of ['state', 'ledger']) {
        const copy = edited((r) => { r.tables[someTable] = { class: kind, reason: '估计有界（低把握）' }; });
        assert.deepEqual(retentionErrors(copy, replayed), [`${someTable} (${kind}): a reason with 低把握 must be pending`]);
      }
      assert.deepEqual(retentionErrors(edited((r) => { r.tables[someTable] = { class: 'kept' }; }), replayed),
        [`${someTable}: class must be one of rule, canonical, state, ledger, pending`]);
    });

    await t.test('pending needs an owner and turns red after its date', () => {
      // Fixture dates before every committed pending date, so only the edited entry can lapse.
      const pending = (entry) => edited((r) => { r.tables[someTable] = { class: 'pending', ...entry }; });
      assert.deepEqual(retentionErrors(pending({ owner: 'Fable', expiresOn: '2026-01-15' }), replayed, '2026-01-15'), []);
      assert.deepEqual(retentionErrors(pending({ owner: 'Fable', expiresOn: '2026-01-15' }), replayed, '2026-01-16'),
        [`${someTable} (pending): undecided since 2026-01-15 (owner Fable); declare its class`]);
      assert.deepEqual(retentionErrors(pending({ owner: '', expiresOn: '2026-01-15' }), replayed, '2026-01-01'),
        [`${someTable} (pending): needs an owner`]);
      for (const expiresOn of [undefined, '2026-02-30', '15/12/2026']) {
        assert.deepEqual(retentionErrors(pending({ owner: 'Fable', expiresOn }), replayed, '2026-01-01'),
          [`${someTable} (pending): expiresOn must be a date (YYYY-MM-DD)`]);
      }
    });

    await t.test('rule names an existing retention_rule function with the sweep signature', () => withFixture(
      `create function whimwren_private.retention_rule_fixture_v1(p_at timestamptz) returns integer language sql as $$select 0$$;
       create function whimwren_private.retention_rule_fixture_text_v1(p_at text) returns integer language sql as $$select 0$$;`, (state) => {
        const rule = (name) => edited((r) => { r.tables[someTable] = { class: 'rule', rule: name }; });
        assert.deepEqual(retentionErrors(rule('retention_rule_fixture_v1'), state), []);
        assert.deepEqual(retentionErrors(rule('retention_rule_fixture_v1'), replayed),
          [`${someTable} (rule): whimwren_private.retention_rule_fixture_v1(timestamptz) returns integer does not exist`]);
        assert.deepEqual(retentionErrors(rule('retention_rule_fixture_text_v1'), state),
          [`${someTable} (rule): whimwren_private.retention_rule_fixture_text_v1(timestamptz) returns integer does not exist`]);
        assert.deepEqual(retentionErrors(rule('cleanup_everything'), state),
          [`${someTable} (rule): rule must name a whimwren_private.retention_rule_*_v<n> function`]);
      }));

    // The declarations named by the design: the B1 tables, the receipts and the other undecided tables, and the third archive batch.
    await t.test('the tables the shrink design names carry its classes', () => {
      const classOf = (name) => registry.tables[name]?.class;
      assert.deepEqual(registry.tables['public.whimwren_audit_receipts'], { class: 'rule', rule: 'retention_rule_audit_receipts_v1' });
      // The merge measurement history is append-only and read from sequence 1: both tables stay as a ledger (2430e49f).
      for (const name of ['whimwren_private.merge_measurement_events_v1', 'whimwren_private.merge_clock_samples_candidate_v1']) {
        assert.equal(classOf(name), 'ledger', name);
      }
      assert.deepEqual(registry.tables['whimwren_private.work_claim_execution_admissions_v1'],
        { class: 'rule', rule: 'retention_rule_execution_admissions_v1' });
      assert.equal(registry.tables['whimwren_private.ci_jobs_v1'].class, 'ledger', 'whimwren_private.ci_jobs_v1');
      for (const name of ['public.whimwren_context_checkpoints', 'public.whimwren_context_events',
        'public.whimwren_checkpoint_event_absorptions', 'whimwren_private.search_text_v1']) assert.equal(classOf(name), 'canonical', name);
      // B1a and B1b merge before this change (design §12, B1a 与 B2 的衔接): their rules, which the replayed migrations create.
      assert.deepEqual(registry.tables['public.whimwren_memory_audit'], { class: 'rule', rule: 'retention_rule_memory_audit_v1' });
      assert.deepEqual(registry.tables['public.whimwren_continuity_sessions'], { class: 'rule', rule: 'retention_rule_session_payload_v1' });
      assert.deepEqual(registry.tables['whimwren_private.imprint_record_history_v1'], { class: 'rule', rule: 'retention_rule_imprint_history_v1' });
      for (const schema of ['mtpe_m0_test', 'mtpe_m0_work']) assert.ok(nonEmpty(registry.excludedSchemas[schema]), schema);
    });

    await t.test('receipt operations are registered and the trace set equals the database list', () => {
      assert.deepEqual(receiptRegistrationErrors(registry, { traceOperations, writes }), []);
    });

    await t.test('a new operation literal written by a function is red until registered', () => {
      const withNew = { ...writes, literals: [...writes.literals, 'fixture_new_op'] };
      assert.ok(receiptRegistrationErrors(registry, { traceOperations, writes: withNew })
        .some((error) => error.includes('fixture_new_op')));
      const declared = edited((r) => { r.receiptOperations = { ...(r.receiptOperations ?? {}), fixture_new_op: 'evidence' }; });
      assert.deepEqual(receiptRegistrationErrors(declared, { traceOperations, writes: withNew }), []);
    });

    await t.test('changing an evidence operation to trace without the database list is red', () => {
      const mismatched = edited((r) => { r.receiptOperations = { ...(r.receiptOperations ?? {}), record_mutation: 'trace' }; });
      assert.ok(receiptRegistrationErrors(mismatched, { traceOperations, writes })
        .some((error) => error.includes('trace set')));
    });

    // A function added by a migration that writes a computed name is red until receiptWriters lists it, and a name a
    // pass-through writer is called with (kind||'_done' with 'ci_fixture') is red until registered.
    await t.test('a computed operation name is red until its function lists the names it writes', () => withFixture(`
      create function whimwren_private.retention_fixture_receipt_v1(u uuid, p uuid, step text) returns uuid
        language plpgsql as $$ declare op text := 'fixture_' || step; begin
          return whimwren_private.ci_receipt_v1(u, p, 'ci_fixture_'||op, 'fixture', '{}'::jsonb);
        end $$;
      create function whimwren_private.retention_fixture_kind_v1(u uuid, p uuid, kind text) returns uuid
        language sql as $$ select whimwren_private.ci_receipt_v1(u, p, kind||'_done', 'fixture', '{}'::jsonb) $$;
      create function whimwren_private.retention_fixture_kind_caller_v1(u uuid, p uuid) returns uuid
        language sql as $$ select whimwren_private.retention_fixture_kind_v1(u, p, 'ci_fixture') $$;`, async () => {
      const fixtureWrites = receiptWrites(await receiptFunctions(db));
      const before = receiptRegistrationErrors(registry, { traceOperations, writes });
      const added = (r) => receiptRegistrationErrors(r, { traceOperations, writes: fixtureWrites })
        .filter((error) => !before.includes(error));
      assert.deepEqual(added(registry), [
        "receiptOperations: operation literal 'ci_fixture_done' is not registered",
        "receiptWriters: whimwren_private.retention_fixture_receipt_v1 writes a computed operation name ('ci_fixture_'||op); list the names it writes",
      ]);
      const declared = edited((r) => {
        r.receiptOperations = { ...r.receiptOperations, ci_fixture_done: 'evidence', ci_fixture_step: 'evidence' };
        r.receiptWriters = { ...r.receiptWriters, 'whimwren_private.retention_fixture_receipt_v1': ['ci_fixture_step'] };
      });
      assert.deepEqual(added(declared), []);
      const misshapen = edited((r) => {
        r.receiptOperations = { ...r.receiptOperations, ci_fixture_done: 'evidence', fixture_step: 'evidence' };
        r.receiptWriters = { ...r.receiptWriters, 'whimwren_private.retention_fixture_receipt_v1': ['fixture_step'] };
      });
      assert.deepEqual(added(misshapen),
        ["receiptWriters.whimwren_private.retention_fixture_receipt_v1: no listed name has the shape of 'ci_fixture_'||op"]);
    }));

    t.diagnostic(`replayed ${names.length} migrations; ${replayed.tables.length} tables`);
  } finally {
    await db?.end().catch(() => {});
    await stopCluster(server);
    await removeTestDirectory(directory);
  }
});
