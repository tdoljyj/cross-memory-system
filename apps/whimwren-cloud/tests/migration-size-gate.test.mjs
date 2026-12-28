// Capacity gate before a production migration (FABLE-prod-db-shrink-v2-20261124 §8, B3). Every case runs the real command
// line on real files: at or above the threshold a file that adds a table, an index or a column is refused; a file of
// functions and data changes, or a size below the threshold, passes; a file that declares itself a shrink migration may
// only add indexes. Every new migration that updates a whole permanent table has to CLUSTER it afterwards.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(app, 'scripts/migration-size-gate.mjs');
const LIMIT = 500 * 1024 * 1024;
const AT = Math.floor(LIMIT * 0.85);
const BELOW = AT - 1;

function withFiles(texts, body) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whimwren-size-gate-'));
  try {
    const files = texts.map((text, index) => {
      const file = path.join(dir, `2026112${index}000000_fixture_${index}.sql`);
      writeFileSync(file, text);
      return file;
    });
    return body(files);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const gate = (size, files, extra = []) => spawnSync(process.execPath, [script, '--size-bytes', String(size), '--files', files.join(','), ...extra],
  { cwd: app, encoding: 'utf8' });
const verdict = (size, ...texts) => withFiles(texts, (files) => gate(size, files));

test('the threshold is 85% of 500 MB and the command takes no threshold of its own', async () => {
  const { THRESHOLD_BYTES } = await import('../scripts/migration-size-gate.mjs');
  assert.equal(THRESHOLD_BYTES, AT);
  withFiles(['create table public.t(a int);\n'], (files) => {
    assert.notEqual(gate(BELOW, files, ['--threshold-bytes', String(LIMIT)]).status, 0);
    assert.notEqual(gate(BELOW, files, ['--threshold', '1']).status, 0);
  });
});

test('at the threshold a new table is refused with its file, line and statement; below it, or with functions only, it passes', () => {
  const table = '-- a comment\n\ncreate table public.size_gate_fixture (\n  id bigint primary key\n);\n';
  const refused = verdict(AT, table);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /_fixture_0\.sql:3: create table public\.size_gate_fixture \(/);
  assert.equal(verdict(AT + 10_000_000, table).status, 1);
  const below = verdict(BELOW, table);
  assert.equal(below.status, 0, below.stdout + below.stderr);
  const functions = `create or replace function whimwren_private.size_gate_fixture_v1(p_at timestamptz) returns integer
language plpgsql set search_path = '' as $$
declare n integer;
begin
  create temp table if not exists size_gate_scratch(a int);
  create index on size_gate_scratch(a);
  execute 'create table whimwren_private.never_at_migration_time(a int)';
  delete from public.whimwren_memory_audit where occurred_at < p_at - interval '30 days';
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function whimwren_private.size_gate_fixture_v1(timestamptz) from public, anon, authenticated, service_role;
grant execute on function whimwren_private.size_gate_fixture_v1(timestamptz) to postgres;
comment on table public.whimwren_memory_audit is 'create table and create index in a comment string';
update public.whimwren_continuity_sessions set restored_currentness_vector = null where ended_at < now() - interval '35 days';
delete from public.whimwren_memory_audit where occurred_at < now() - interval '30 days';
`;
  const passed = verdict(AT, functions);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
});

test('every statement that adds storage is refused at the threshold', () => {
  for (const sql of [
    'alter table public.t add constraint t_a_key unique (a);',
    'alter table public.t add constraint t_pkey primary key (a);',
    'alter table public.t add primary key (a);',
    'alter table public.t add constraint t_ex exclude using gist (r with &&);',
    'alter table public.t add column b text;',
    'alter table if exists only public.t add if not exists b text;',
    'alter table public.t alter column a set not null, add column c int;',
    'create materialized view public.v as select 1 as a;',
    'create unique index t_a on public.t(a);',
    'create index concurrently t_b on public.t(b);',
    'create unlogged table public.u(a int);',
    'create table public.c as select * from public.t;',
    'select * into public.copy_of_t from public.t;',
    "do $$ begin execute 'create index t_c on public.t(c)'; end $$;",
    "do $$ begin if true then create table public.inside_do(a int); end if; end $$;",
    "do $$ begin execute format('create index %I on public.t(a)', 't_d'); end $$;",
    "do $d$ declare s text := 'create index t_e on public.t(a)'; begin execute s; end $d$;",
    "do language plpgsql $$ begin execute 'alter table public.t add column z int'; end $$;",
  ]) {
    const result = verdict(AT, `${sql}\n`);
    assert.equal(result.status, 1, `${sql}\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /_fixture_0\.sql:1: \S/, sql);
  }
});

test('temporary tables, comments, strings, constraints without storage and plpgsql SELECT INTO pass at the threshold', () => {
  for (const sql of [
    'create temp table scratch(a int);',
    'create temporary table scratch(a int) on commit drop;',
    'create local temporary table scratch as select 1;',
    'select 1 into temp scratch;',
    '-- create table public.commented(a int);',
    '/* create index x on public.t(a); /* nested */ */ select 1;',
    "select 'create table public.quoted(a int)';",
    "select E'create index \\' x on public.t(a)';",
    'select "create table" from public.t;',
    'alter table public.t add constraint t_check check (a > 0);',
    'alter table public.t add constraint t_fk foreign key (a) references public.u(a);',
    'alter table public.t alter column a drop not null;',
    'grant create on schema public to service_role;',
    'create trigger t_touch before update on public.t for each row execute function public.touch();',
    "do $$ declare v int; begin select count(*) into v from public.t; perform v; end $$;",
    "do $$ begin perform cron.schedule('x', '1 2 * * *', 'select 1'); end $$;",
    'create view public.v as select 1 as a;',
    'drop index if exists public.t_a;',
    'truncate table public.t;',
  ]) {
    const result = verdict(AT, `${sql}\n`);
    assert.equal(result.status, 0, `${sql}\n${result.stdout}${result.stderr}`);
  }
});

test('a declared shrink migration may add indexes only, and only a declaration before the first statement counts', () => {
  const shrink = '-- Retention indexes for the sweep.\n-- whimwren-release: shrink receipts are deleted by created_at\n';
  const index = 'create index if not exists whimwren_audit_receipts_created_idx on public.whimwren_audit_receipts(created_at);\n';
  assert.equal(verdict(AT, `${shrink}${index}`).status, 0);
  assert.equal(verdict(AT, `${shrink}do $$ begin execute 'create index i on public.t(a)'; end $$;\n`).status, 0);
  // An index a DO body builds from a literal is still an index (§12: the literal is judged as the statement it holds).
  assert.equal(verdict(AT, `${shrink}do $$ begin execute format('create index %I on public.t(a)', 'i'); end $$;\n`).status, 0);
  for (const added of ['create table public.t(a int);\n', 'alter table public.t add column a int;\n',
    'alter table public.t add constraint t_u unique (a);\n', "do $$ begin execute format('create table %I (a int)', 'x'); end $$;\n"]) {
    const result = verdict(AT, `${shrink}${index}${added}`);
    assert.equal(result.status, 1, added);
    assert.match(result.stderr, /shrink/);
  }
  // After a statement, in a string or in a block comment, the words declare nothing.
  assert.equal(verdict(AT, `select 1;\n-- whimwren-release: shrink late\n${index}`).status, 1);
  assert.equal(verdict(AT, `select '-- whimwren-release: shrink in a string';\n${index}`).status, 1);
  assert.equal(verdict(AT, `/*\n-- whimwren-release: shrink in a block comment\n*/\n${index}`).status, 1);
  // The release compatibility marker may sit next to it.
  assert.equal(verdict(AT, `-- whimwren-release: breaking drops an old column\n${shrink}${index}`).status, 0);
});

test('every named file is judged and the refusal names the file that adds', () => {
  const result = verdict(AT, 'delete from public.t;\n', 'create index i on public.t(a);\n');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /_fixture_1\.sql:1: create index/);
  assert.doesNotMatch(result.stderr, /_fixture_0\.sql/);
});

test('a file the tokenizer cannot read is refused at the threshold and passes with a warning below it', () => {
  const broken = 'create function f() returns int language sql as $$ select 1;\n';
  const at = verdict(AT, broken);
  assert.equal(at.status, 1);
  assert.match(at.stderr, /unclosed dollar quote/);
  const below = verdict(BELOW, broken);
  assert.equal(below.status, 0, below.stdout + below.stderr);
  assert.match(below.stdout, /::warning[^\n]*unclosed dollar quote/);
});

test('a missing or malformed size and a missing file fail the step', () => {
  withFiles(['select 1;\n'], (files) => {
    for (const size of ['', 'abc', '-1', '1.5', '4e8']) assert.equal(gate(size, files).status, 2, size);
    assert.equal(spawnSync(process.execPath, [script, '--files', files[0]], { encoding: 'utf8' }).status, 2);
    assert.equal(spawnSync(process.execPath, [script, '--size-bytes', String(BELOW)], { encoding: 'utf8' }).status, 2);
    assert.notEqual(gate(BELOW, [path.join(path.dirname(files[0]), 'missing.sql')]).status, 0);
  });
});

// FABLE-prod-db-shrink-v2-20261124 §12: a DO body's EXECUTE of anything but one literal is judged by every string literal
// of that body (constants, format and replace arguments): one that holds an adding statement at its start, or after a
// semicolon, refuses the file with that literal's line; none passes. The repository's function patch idiom
// (execute replace(definition, ...)) and the run-history cleanup (execute cleanup) add nothing.
test('a DO body that executes a built statement is judged by the literals of that body', () => {
  for (const sql of [
    `do $$\ndeclare r record;\nbegin\n  for r in select pg_get_functiondef(p.oid) as definition from pg_proc p where p.proname = 'f' loop\n    execute replace(r.definition, 'a', 'b');\n  end loop;\nend $$;`,
    `do $$\ndeclare cleanup constant text := $sql$ delete from cron.job_run_details where end_time < now() - interval '1 day' $sql$;\nbegin\n  execute cleanup;\nend $$;`,
    `do $$\ndeclare ddl text := 'create temp table scratch(a int)';\nbegin\n  execute ddl;\nend $$;`,
    `do $$\ndeclare r record;\nbegin\n  for r in select pg_get_functiondef(p.oid) as d from pg_proc p where p.proname = 'g' loop\n    execute replace(r.d, 'raise notice ''skip create table here''', 'perform 1');\n  end loop;\nend $$;`,
    `do $$\nbegin\n  execute 'select 1' || ' -- create index later';\n  execute replace('perform 1', 'perform', 'comment: create index x on t(a)');\nend $$;`,
  ]) {
    const result = verdict(AT, `${sql}\n`);
    assert.equal(result.status, 0, `${sql}\n${result.stdout}${result.stderr}`);
  }
  const format = verdict(AT, `do $$\ndeclare name text := 't_f';\nbegin\n  execute format('create index %I on public.t(a)', name);\nend $$;\n`);
  assert.equal(format.status, 1, format.stdout + format.stderr);
  assert.match(format.stderr, /_fixture_0\.sql:4: create index/);
  const constant = verdict(AT, `do $$\ndeclare ddl text;\nbegin\n  ddl := 'create table public.made_at_run(a int)';\n  execute ddl;\nend $$;\n`);
  assert.equal(constant.status, 1, constant.stdout + constant.stderr);
  assert.match(constant.stderr, /_fixture_0\.sql:4: create table public\.made_at_run/);
  const later = verdict(AT, `do $$\nbegin\n  execute 'select 1; create unique index u on public.t(a)' || '';\nend $$;\n`);
  assert.equal(later.status, 1, later.stdout + later.stderr);
  assert.match(later.stderr, /_fixture_0\.sql:3: create unique index/);
});

// FABLE-prod-db-shrink-v2-20261124 §14. In a DO body that executes a built statement: a literal whose first word is `add`
// continues an `alter table` literal of the same body (14.1), a literal that starts with a code word continues a `create`
// literal (14.2, 2), a placeholder where a created object's type belongs is an addition `create ?` (14.2, 1), and a
// fragment with an unclosed `$tag$` or `/*` is read on past it instead of being unreadable (14.3).
const refusedAt = (sql, text = /\S/) => {
  const result = verdict(AT, `${sql}\n`);
  assert.equal(result.status, 1, `${sql}\n${result.stdout}${result.stderr}`);
  assert.match(result.stderr, new RegExp(`_fixture_0\\.sql:1: ${text.source}`), sql);
};
const passedAt = (sql) => {
  const result = verdict(AT, `${sql}\n`);
  assert.equal(result.status, 0, `${sql}\n${result.stdout}${result.stderr}`);
};
const patch = (from, to) => `do $$ declare r record; begin for r in select pg_get_functiondef(p.oid) as d from pg_proc p where p.proname = 'f' loop execute replace(r.d, ${from}, ${to}); end loop; end $$;`;

test('a built alter table that adds a column or a key is refused (§14.1)', () => {
  refusedAt(`do $$ declare t text := 't'; begin execute 'alter table public.' || quote_ident(t) || ' add column b text'; end $$;`, /… add column b text/);
  refusedAt(`do $$ declare s text := 'alter table public.t '; begin execute s || 'add column b int'; end $$;`, /… add column b int/);
  refusedAt(`do $$ begin execute format('alter table %I %s', 't', 'add column b int'); end $$;`, /… add column b int/);
  refusedAt(`do $$ declare t text := 't'; begin execute 'alter table public.' || t || ' add primary key (id)'; end $$;`, /… add primary key/);
  passedAt(`do $$ declare t text := 't'; begin execute 'alter table public.' || quote_ident(t) || ' enable row level security'; end $$;`);
  passedAt(`do $$ declare t text := 't'; begin execute 'alter table public.' || t || ' add constraint c check (a > 0)'; end $$;`);
  passedAt(`do $$ declare s text := 'add'; begin execute s || ' column b int'; end $$;`);
  passedAt(`do $$ declare t text := 't'; begin execute 'alter table public.' || t || ' enable row level security'; raise notice 'cannot add column'; end $$;`);
});

test('a placeholder object type and a built create table or index are refused (§14.2)', () => {
  refusedAt(`do $$ begin execute format('create %s index i on public.t(a)', 'unique'); end $$;`, /create % s index/);
  refusedAt(`do $$ begin execute 'create %s index i on public.t(a)'; end $$;`, /create % s index/);
  refusedAt(`do $$ begin execute format('create %s', 'unique index i on public.t(a)'); end $$;`);
  refusedAt(`do $$ declare u text := 'unique'; begin execute 'create ' || u || ' index i on public.t(a)'; end $$;`, /… index i on/);
  refusedAt(`do $$ begin execute 'create ' || 'table public.x(a int)'; end $$;`, /… table public\.x/);
  const shrink = verdict(AT, `-- whimwren-release: shrink receipts by created_at\ndo $$ begin execute format('create %s index i on public.t(a)', 'unique'); end $$;\n`);
  assert.equal(shrink.status, 1, shrink.stdout + shrink.stderr);
  passedAt(`do $$ declare p text := 'p'; t text := 't'; begin execute format('create policy %I on public.%I using (true)', p, t); end $$;`);
  passedAt(patch(`'create function'`, `'create or replace function'`));
  passedAt(`do $$ begin execute 'create ' || 'temp table x(a int)'; end $$;`);
  passedAt(`do $$ declare m text := current_setting('x'); begin if m = 'create' then raise exception 'create failed'; end if; execute m; end $$;`);
});

test('a fragment with an unclosed dollar quote or block comment is judged past it (§14.3)', () => {
  passedAt(patch(`'as $function$'`, `'as $function$ /* v2 */'`));
  passedAt(patch(`'/* old'`, `'/* new'`));
  refusedAt(patch(`'as $f$ begin'`, `'as $f$ begin create table public.c(a int);'`), /create table public\.c/);
  refusedAt(patch(`'/* old'`, `'/* new; create index i on public.t(a)'`), /create index i on/);
});

// An escape string (E'...') with a backslash is a literal like any other: it is judged after its escapes are undone, so
// a multi-line statement written with \n is read from its first word (independent review of claude/prod-db-b2b3, 必改 1).
test('escape string literals are judged as the statement they hold', () => {
  for (const [sql, kind] of [
    [String.raw`do $$ begin execute E'create table public.x (\n a int)'; end $$;`, /create table public\.x/],
    [String.raw`do $$ declare q text := E'create table public.x (\n a int)'; begin execute q; end $$;`, /create table public\.x/],
    [String.raw`do $$ begin execute format(E'create index %I\n on public.t(a)', 'i'); end $$;`, /create index % i on/],
    [String.raw`do $$ begin execute E'alter table public.t\n  add column b text'; end $$;`, /alter table public\.t add column b/],
    [String.raw`do E'begin create table public.y(a int);\n end';`, /create table public\.y/],
    [String.raw`do $$ begin execute E'\ncreate index i on public.t(a)'; end $$;`, /create index i on/],
    [String.raw`do $$ begin execute E'select 1;\tcreate unique index u on public.t(a) where b = \'x\''; end $$;`, /create unique index u/],
  ]) {
    const result = verdict(AT, `${sql}\n`);
    assert.equal(result.status, 1, `${sql}\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, new RegExp(`_fixture_0\\.sql:1: ${kind.source}`), sql);
  }
  // Escapes that hold no adding statement pass, as the same text without escapes does.
  for (const sql of [
    String.raw`do $$ begin execute E'delete from public.t\n where a = 1'; end $$;`,
    String.raw`do $$ begin execute E'create temp table s (\n a int)'; end $$;`,
    String.raw`do $$ begin execute replace(current_setting('x'), E'\tperform 1;', E'\tperform 2; -- create index later'); end $$;`,
  ]) {
    const result = verdict(AT, `${sql}\n`);
    assert.equal(result.status, 0, `${sql}\n${result.stdout}${result.stderr}`);
  }
});

// FABLE-prod-db-shrink-v2-20261124 §13: SELECT ... INTO adds a table only in the file's top-level SQL. Text tokenized from
// a string literal is either run by EXECUTE, where PostgreSQL refuses SELECT ... INTO (0A000,
// migration-size-gate-db.test.mjs), or part of a function body, where it assigns variables; CREATE TABLE ... AS in a
// literal is still refused.
test('select into counts only in top-level SQL; create table as in a literal is still refused', () => {
  for (const sql of [
    `do $$\ndeclare r record;\nbegin\n  for r in select pg_get_functiondef(p.oid) as definition from pg_proc p where p.proname = 'f' loop\n    execute replace(r.definition, $a$select * into v from public.t where id=1;$a$, $r$select * into v from public.t where id=2;$r$);\n  end loop;\nend $$;`,
    `do $$\ndeclare\n  anchor text := '  select count(*) into n from public.t';\n  r record;\nbegin\n  for r in select pg_get_functiondef(p.oid) as definition from pg_proc p where p.proname = 'f' loop\n    execute replace(r.definition, anchor, anchor || ' where true');\n  end loop;\nend $$;`,
  ]) {
    const result = verdict(AT, `${sql}\n`);
    assert.equal(result.status, 0, `${sql}\n${result.stdout}${result.stderr}`);
  }
  for (const [sql, line, text] of [
    ['select * into public.c from public.t;', 1, /select \* into public\.c/],
    [`do $$\ndeclare q text := 'create table public.c as select * from public.t';\nbegin\n  execute q;\nend $$;`, 2, /create table public\.c as/],
    [`do $$\ndeclare r record;\nbegin\n  for r in select pg_get_functiondef(p.oid) as d from pg_proc p where p.proname = 'f' loop\n    execute replace(r.d, 'x', 'begin create table public.c as select 1; end');\n  end loop;\nend $$;`, 5, /create table public\.c as/],
  ]) {
    const result = verdict(AT, `${sql}\n`);
    assert.equal(result.status, 1, `${sql}\n${result.stdout}${result.stderr}`);
    assert.match(result.stderr, new RegExp(`_fixture_0\\.sql:${line}: ${text.source}`), sql);
  }
});

test('every committed migration is read by the tokenizer, and the run-history cleanup passes at the threshold', async () => {
  const { judgeMigration } = await import('../scripts/migration-size-gate.mjs');
  const dir = path.join(app, 'supabase/migrations');
  const names = readdirSync(dir).filter((name) => name.endsWith('.sql')).sort();
  assert.ok(names.length > 300);
  for (const name of names) {
    const verdictOf = judgeMigration(readFileSync(path.join(dir, name), 'utf8'), name);
    assert.equal(verdictOf.error, undefined, `${name}: ${verdictOf.error}`);
  }
  // Its DO block runs `execute cleanup`, a constant that deletes (§12): a cleanup is never refused.
  const cleanup = path.join(dir, '20261118080000_cron_run_history_retention.sql');
  assert.deepEqual(judgeMigration(readFileSync(cleanup, 'utf8')).additions, []);
  const result = gate(AT, [cleanup]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('from 80% of 500 MB one warning line is printed and the exit code stays as it was', () => {
  const warn = Math.floor(LIMIT * 0.8);
  assert.equal(warn, 419_430_400);
  for (const [size, sql, status] of [[warn, 'select 1;\n', 0], [BELOW, 'select 1;\n', 0], [AT, 'create table public.t(a int);\n', 1]]) {
    const result = verdict(size, sql);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.equal(result.stdout.match(/^::warning title=容量门::/gm)?.length, 1, result.stdout);
  }
  assert.doesNotMatch(verdict(warn - 1, 'select 1;\n').stdout, /::warning/);
});

// Task 204962b1: an UPDATE of a whole table writes every row again and leaves the old ones as holes in the file.
// Migrations up to this one were released before the check.
const LAST_UNCHECKED = '20261224221000_project_merge_read_scope_v1.sql';
const migrations = path.join(app, 'supabase/migrations');
const rewrites = async (sql) => (await import('../scripts/migration-size-gate.mjs')).judgeRewrites(sql);

test('the profile-scope backfill that bloated the memory table is reported, and passes with a cluster of that table', async () => {
  const released = readFileSync(path.join(migrations, '20261223190000_scope_read_profile_v1.sql'), 'utf8');
  assert.deepEqual(await rewrites(released), [{ table: 'public.whimwren_memories', line: 17,
    statement: 'update public.whimwren_memories set content_changed_at = updated_at' }]);
  const compact = readFileSync(path.join(migrations, '20261224060000_memories_compact_v1.sql'), 'utf8');
  assert.deepEqual(await rewrites(`${released}\n${compact}`), []);
  assert.deepEqual(await rewrites(`${released}\ncluster public.whimwren_memories using whimwren_memories_pkey;\n`), []);
  // A cluster before the update, or of another table, gives nothing back.
  assert.equal((await rewrites(`${compact}\n${released}`)).length, 1);
  assert.equal((await rewrites(`${released}\ncluster public.whimwren_audit_receipts using i;\n`)).length, 1);
  assert.equal((await rewrites(`${released}\ncluster other.whimwren_memories using i;\n`)).length, 1);
});

test('unfiltered updates of permanent tables are found at the top level, in DO bodies and in literal EXECUTE', async () => {
  for (const sql of [
    'update public.t set a = 1;',
    'UPDATE ONLY t AS x SET a = x.b;',
    'update public.t x set a = (select max(b) from public.u where u.id = x.id);',
    'update "public"."t" set a = 1 returning *;',
    'with x as (update public.t set a = 1 returning *) select count(*) from x where true;',
    'with x as (select 1) update public.t set a = 1 from x;',
    'do $$ begin if true then update public.t set a = 1; end if; end $$;',
    "do $$ begin execute 'update public.t set a = 1'; end $$;",
    "do $$ begin execute format('update public.t set a = %L', 'x'); end $$;",
    "do $$ begin execute format('update %I set a = 1', 't'); end $$;",
    "do $$ begin execute format('update %I.%I set a = 1', 'public', 't'); end $$;",
    "do $$ begin execute format('update public.%I x set a = 1', 't'); end $$;",
    "do $$ begin execute format('update only %1$I.%2$I as x set a = 1', 'public', 't'); end $$;",
    'create temp table t(a int);\nupdate public.t set a = 1;',
  ]) assert.equal((await rewrites(sql)).length, 1, sql);
  for (const sql of [
    'update public.t set a = 1 where a is null;',
    'update public.t set a = 1 from public.u where u.id = t.id;',
    'create temp table scratch(a int);\nupdate scratch set a = 1;',
    'create temporary table if not exists scratch(a int);\nupdate pg_temp.scratch set a = 1;',
    'do $$ begin create temp table scratch(a int) on commit drop; update scratch set a = 1; end $$;',
    'create function public.f() returns void language plpgsql as $$ begin update public.t set a = 1; end $$;',
    'create or replace function public.f() returns void language sql as $$ update public.t set a = 1 $$;',
    'insert into public.t(a) values (1) on conflict (a) do update set a = 2;',
    'do $$ begin perform 1 from public.t for update; end $$;',
    'create trigger x before update on public.t for each row execute function public.f();',
    'grant update on public.t to service_role;',
    'merge into public.t using public.u on u.id = t.id when matched then update set a = 1;',
    "do $$ begin execute format('update %I.%I set a = 1 where a is null', 'public', 't'); end $$;",
    "do $$ begin execute format('update %I.%I set a = 1', s, t); execute format('cluster %I.%I using %I', s, t, pk); end $$;",
    '-- update public.t set a = 1;\nselect \'update public.t set a = 1\';',
    'update public.t set a = 1;\ncluster public.t using t_pkey;',
    'update t set a = 1;\ncluster verbose public.t;',
    "update public.t set a = 1;\ndo $$ declare pk name := 't_pkey'; begin execute format('cluster public.t using %I', pk); end $$;",
  ]) assert.deepEqual(await rewrites(sql), [], sql);
});

test('every new migration clusters each permanent table it updates without WHERE', async () => {
  const names = readdirSync(migrations).filter((name) => name.endsWith('.sql') && name > LAST_UNCHECKED);
  assert.ok(names.length >= 5);
  for (const name of names) assert.deepEqual(await rewrites(readFileSync(path.join(migrations, name), 'utf8')), [], name);
});
