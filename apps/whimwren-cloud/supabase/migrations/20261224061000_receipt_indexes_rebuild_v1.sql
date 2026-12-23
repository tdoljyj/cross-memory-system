-- Task 204962b1, batch 1: rebuild the two receipt indexes that grew loose, and vacuum receipts from 5% dead rows.
-- A query on the table locks all its indexes, so the rebuild shuts readers out anyway: the table lock is taken first,
-- in one place, and nothing waits while half the work is done. It is tried five times, 5 s each with 2 s between
-- (33 s in all, inside the statement limit): a failed attempt leaves the lock queue. After the fifth the error stands.
set local lock_timeout = '5s';
do $do$
declare
  attempt int := 0;
begin
  loop
    attempt := attempt + 1;
    begin
      lock table public.whimwren_audit_receipts in access exclusive mode;
      exit;
    exception when lock_not_available or deadlock_detected then
      if attempt >= 5 then raise; end if;
    end;
    perform pg_sleep(2);
  end loop;
end $do$;
reindex index public.clued_audit_receipts_object_lookup_idx;
reindex index public.clued_audit_receipts_stream_idx;
alter table public.whimwren_audit_receipts set (autovacuum_vacuum_scale_factor = 0.05);
