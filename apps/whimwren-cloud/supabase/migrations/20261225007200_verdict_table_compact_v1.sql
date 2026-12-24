-- Task 204962b1, batch 2: give back the unused space of the verdict table.
-- CLUSTER on one table rewrites its heap and indexes and keeps every row; the clustering mark is taken off again.
-- The lock is tried five times, 5 s each with 2 s between (33 s in all, inside the statement limit): a failed attempt
-- leaves the lock queue, so readers that arrived behind it go on. After the fifth the error is raised as it is.
-- The mtpe_m0 schema is in the production ledger's history only: a database built from migrations/ has no such table,
-- and there is nothing to do there.
set local lock_timeout = '5s';
do $do$
declare
  pk name;
  attempt int := 0;
begin
  if to_regclass('mtpe_m0.verdict_table') is null then return; end if;
  select c.relname into strict pk from pg_index i join pg_class c on c.oid = i.indexrelid
   where i.indrelid = 'mtpe_m0.verdict_table'::regclass and i.indisprimary;
  loop
    attempt := attempt + 1;
    begin
      execute format('cluster mtpe_m0.verdict_table using %I', pk);
      exit;
    exception when lock_not_available or deadlock_detected then
      if attempt >= 5 then raise; end if;
    end;
    perform pg_sleep(2);
  end loop;
end $do$;
alter table if exists mtpe_m0.verdict_table set without cluster;
