-- Task 204962b1, batch 1: give back the holes the profile-scope backfill left in the memory table.
-- CLUSTER on one table rewrites its heap and indexes and keeps every row; the clustering mark is taken off again.
-- The lock is tried five times, 5 s each with 2 s between (33 s in all, inside the statement limit): a failed attempt
-- leaves the lock queue, so readers that arrived behind it go on. After the fifth the error is raised as it is.
set local lock_timeout = '5s';
do $do$
declare
  pk name;
  attempt int := 0;
begin
  select c.relname into strict pk from pg_index i join pg_class c on c.oid = i.indexrelid
   where i.indrelid = 'public.whimwren_memories'::regclass and i.indisprimary;
  loop
    attempt := attempt + 1;
    begin
      execute format('cluster public.whimwren_memories using %I', pk);
      exit;
    exception when lock_not_available or deadlock_detected then
      if attempt >= 5 then raise; end if;
    end;
    perform pg_sleep(2);
  end loop;
end $do$;
alter table public.whimwren_memories set without cluster;
