import assert from 'node:assert/strict';
import test from 'node:test';
import {backupProblem,changesSince,destructiveStatement,HISTORY_CONTRACT,MAX_AGE_MS,query,statements} from '../scripts/production-backup-reuse.mjs';

test('statements that only add or replace logic keep the backup usable',()=>{
  for(const sql of [
    'create table public.t(id uuid primary key);',
    'create unique index if not exists i on public.t(id);',
    'alter table public.t add column if not exists c text, add constraint k check (c in (\'a\',\'b\'));',
    'alter table public.t drop constraint k, enable row level security;',
    'create or replace function f() returns void language plpgsql as $f$ begin delete from t; end $f$;',
    'drop trigger if exists x on public.t; drop function if exists f(integer);',
    'revoke all on function f() from public; grant execute on function f() to authenticated;',
    "comment on table public.t is 'drop table t; delete from t';",
    '-- update public.t set c=1;\n/* truncate t; /* nested */ */ notify pgrst;',
  ])assert.equal(destructiveStatement(sql),null,sql);
});

test('anything that can change existing data takes a fresh backup',()=>{
  for(const sql of [
    'update public.t set c=1;',
    'delete from public.t;',
    'truncate public.t;',
    'insert into public.t values (1) on conflict (id) do update set c=2;',
    'drop table public.t;',
    'alter table public.t drop column c;',
    'alter table public.t add column d text, drop c;',
    'alter table public.t alter column c type integer using 0;',
    'alter table public.t rename column c to d;',
    'drop function f() cascade;',
    'create table public.u as select * from public.t;',
    'select private.patch();',
    'do $p$ begin execute pg_get_functiondef(1); end $p$;',
    'create table public.t(id int); \'unterminated',
  ])assert.notEqual(destructiveStatement(sql),null,sql);
});

test('a declared migration may patch functions but never obviously destroy data',()=>{
  const declared=sql=>destructiveStatement(`-- backup-reuse: keeps-existing-data\n${sql}`);
  assert.equal(declared(`do $p$ declare v text; begin v:=pg_get_functiondef('f()'::regprocedure);
    execute replace(v,'delete from t','x'); end $p$;`),null);
  assert.equal(declared('select private.patch();'),null);
  for(const sql of [
    'update public.t set c=1;','delete from public.t;','truncate public.t;','drop table public.t;',
    'alter table public.t drop column c;','alter table public.t drop c;','alter table public.t alter column c type text;',
    'do $p$ begin delete from public.t; end $p$;','do $p$ begin update public.t set c=1; end $p$;',
    'do $p$ begin if true then truncate public.t; end if; end $p$;',
  ])assert.notEqual(declared(sql),null,sql);
  assert.notEqual(destructiveStatement("select '-- backup-reuse: keeps-existing-data';"),null);
});

test('a declaration never covers a hidden change of existing data',()=>{
  for(const sql of [
    'insert into t values (1) on conflict (id) do update set c=2;',
    'with x as (update t set c=1 returning *) select * from x;',
    'merge into t using s on t.id=s.id when matched then update set c=1;',
    'do $p$ begin if true then update t set c=1; end if; end $p$;',
    'do $p$ begin for r in select 1 loop update public.t x set c=1; end loop; end $p$;',
    'do $p$ begin begin update only t as x set c=1; end; end $p$;',
    "do 'begin update t set c=1; delete from t; end';",
    'do $p$ begin execute $q$ delete from t $q$; end $p$;',
    'drop owned by r;','drop sequence s;',"select setval('s',1);",'alter sequence s restart with 1;',
    'alter type ty drop attribute a;',
  ])assert.notEqual(destructiveStatement(`-- backup-reuse: keeps-existing-data\n${sql}`),null,sql);
  for(const sql of [
    'create trigger g before update or delete or truncate on t execute function f(); select private.patch();',
    'revoke insert, update, delete, truncate on t from r; select private.patch();',
    'select 1 from t for update; select private.patch();',
    'alter table t add constraint k foreign key (a) references u(id) on update set null on delete set null, owner to r; select private.patch();',
  ])assert.equal(destructiveStatement(`-- backup-reuse: keeps-existing-data\r\n${sql}`),null,sql);
});

test('text this scan cannot read the way Postgres does takes a fresh backup',()=>{
  for(const sql of [
    'comment on table public.t is $\u00e9$ -- $\u00e9$; drop table public.t;',
    'comment on table public.t is $\u00e9$ /* $\u00e9$; delete from public.t; -- */',
    'create table \u00e9$a$(i int); delete from public.t; create table b$a$(i int);',
    "comment on table public.t is E''\n'\\'';delete from public.t; --'",
    'create table x$$a$(i int); delete from public.t; create table y$$a$(i int);',
  ]) {
    assert.notEqual(destructiveStatement(sql),null,sql);
    assert.notEqual(destructiveStatement(`-- backup-reuse: keeps-existing-data\n${sql}`),null,sql);
  }
  for(const sql of ['update public . t set c=1;','update U&"t" set c=1;','alter table t detach partition p;','drop extension x;'])
    assert.notEqual(destructiveStatement(`-- backup-reuse: keeps-existing-data\n${sql}`),null,sql);
  assert.equal(destructiveStatement("-- \u8bf4\u660e\ncomment on table public.t is E'\u4e2d\u6587';"),null);
});

test('only a whole top-level comment line declares',()=>{
  const line='-- backup-reuse: keeps-existing-data';
  for(const sql of [
    `/*\n${line}\n*/ select private.patch();`,
    `create function f() returns void language sql as $$\n${line}\n$$; select private.patch();`,
    `select private.patch('\n${line}\n');`,
    `${line}? NO\nselect private.patch();`,
    `select 1; ${line}\nselect private.patch();`,
  ])assert.notEqual(destructiveStatement(sql),null,sql);
  assert.notEqual(destructiveStatement('-- note\rdelete from t;'),null);
});

test('a column or constraint that calls a function takes a fresh backup',()=>{
  assert.notEqual(destructiveStatement('alter table t add column c int default private.wipe();'),null);
  assert.notEqual(destructiveStatement('alter table t add constraint k check (private.check_row(a));'),null);
  assert.equal(destructiveStatement("alter table t add column c timestamptz not null default now(), "+
    "add column d uuid references public.u(id), add constraint k check (char_length(a) between 1 and 9 and b in ('x'));"),null);
});

test('a failed database query never repeats the password',()=>{
  const before=process.env.WHIMWREN_MIGRATION_DATABASE_URL;
  process.env.WHIMWREN_MIGRATION_DATABASE_URL='postgresql://u:s3cret-pw@db.invalid:5432/postgres?sslmode=no-verify';
  try {
    let seen;
    assert.throws(()=>query('select 1',(file,args,options)=>{
      seen={args,env:options.env.WHIMWREN_PSQL_URL};
      throw Object.assign(Error(`Command failed: ${file} ${args.join(' ')} ${options.env.WHIMWREN_PSQL_URL}`),{status:2});
    }),error=>error.message==='the production database query failed (exit 2)'&&!error.cause);
    assert.ok(!seen.args.join(' ').includes('s3cret-pw'));
    assert.ok(seen.env.includes('s3cret-pw')&&seen.env.includes('sslmode=require'));
    process.env.WHIMWREN_MIGRATION_DATABASE_URL='s3cret-pw is not a url';
    assert.throws(()=>query('select 1'),error=>!JSON.stringify([error.message,{...error}]).includes('s3cret-pw'));
  } finally {
    if(before===undefined)delete process.env.WHIMWREN_MIGRATION_DATABASE_URL;else process.env.WHIMWREN_MIGRATION_DATABASE_URL=before;
  }
});

test('dollar bodies and strings do not split statements',()=>{
  assert.equal(statements("create function f() returns text language sql as $$ select ';' $$; grant select on t to a;").length,2);
  assert.equal(statements('/* open'),null);
});

const now=Date.parse('2026-12-31T12:00:00Z');
const manifest={contract:'whimwren.production-pre-migration-backup.v1',database_project:'whimwren-prod',database_identity:'supabase:x:postgres',
  scope_verification:{verified:true},created_at:'2026-12-31T00:00:00Z',dump_bytes:5,dump_sha256:'a'.repeat(64),
  encrypted_sha256:'b'.repeat(64),source_commit:'c'.repeat(40)};
const history={contract:HISTORY_CONTRACT,source_commit:manifest.source_commit,versions:['20261230000000']};
const check=(m={},h={},at=now)=>backupProblem({manifest:{...manifest,...m},history:{...history,...h},identity:'supabase:x:postgres',now:at});

test('only a recent, verified backup of this database with its history counts',()=>{
  assert.equal(check(),null);
  assert.ok(check({},{},Date.parse(manifest.created_at)+MAX_AGE_MS+1));
  assert.ok(check({database_identity:undefined}));
  assert.ok(check({scope_verification:{verified:false}}));
  assert.ok(check({encrypted_sha256:'x'}));
  assert.ok(check({},{versions:[]}));
  assert.ok(check({},{source_commit:'d'.repeat(40)}));
});

test('everything applied since the backup and everything pending is checked',()=>{
  const rows=(...extra)=>[{version:'20261230000000'},...extra];
  const pending=[{name:'n.sql',sql:'create table a(i int);'}];
  assert.deepEqual(changesSince({history,current:rows({version:'20261231000000',statements:['create table b(i int);']}),pending}),
    {applied_since_backup:['20261231000000'],pending:['n.sql']});
  assert.throws(()=>changesSince({history,current:rows({version:'20261231000000',statements:['delete from b;']}),pending}),/may change data/);
  assert.throws(()=>changesSince({history,current:rows({version:'20261231000000',
    statements:['create table b(i int) -- note','delete from b']}),pending}),/may change data/);
  assert.throws(()=>changesSince({history,current:rows({version:'20261231000000'}),pending}),/no recorded SQL/);
  assert.throws(()=>changesSince({history,current:[],pending}),/gone from production/);
  assert.throws(()=>changesSince({history,current:rows(),pending:[{name:'n.sql',sql:'truncate a;'}]}),/n\.sql may change/);
});
