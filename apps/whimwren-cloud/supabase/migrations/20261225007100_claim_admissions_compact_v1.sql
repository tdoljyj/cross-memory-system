-- Task 204962b1, batch 2: give back the unused space of the claim execution admissions and their indexes.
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
   where i.indrelid = 'whimwren_private.work_claim_execution_admissions_v1'::regclass and i.indisprimary;
  loop
    attempt := attempt + 1;
    begin
      execute format('cluster whimwren_private.work_claim_execution_admissions_v1 using %I', pk);
      exit;
    exception when lock_not_available or deadlock_detected then
      if attempt >= 5 then raise; end if;
    end;
    perform pg_sleep(2);
  end loop;
end $do$;
alter table whimwren_private.work_claim_execution_admissions_v1 set without cluster;
