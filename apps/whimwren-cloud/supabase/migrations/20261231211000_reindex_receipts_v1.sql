-- Task d4fe747a: rebuild loose indexes so the database is back under the release size threshold. No row is touched.
-- Receipts: one transaction, so the old index files are freed only at commit and all four new ones exist beside them
-- until then. The first file of this task has already committed and given its room back.
-- The table locks are taken first, in one statement, so nothing waits while half the work is done: five attempts of
-- 5 s with 2 s between, the same as 20261224061000. After the fifth the error stands.
-- A database whose indexes still have the old names (a test replay that stops short of the rename) is left alone.
set local lock_timeout = '5s';
do $do$
declare
  attempt int := 0;
begin
  if to_regclass('public.whim' || 'wren_receipts_m1_idempotency_owner_uidx') is null then
    return;
  end if;
  loop
    attempt := attempt + 1;
    begin
      lock table public.whimwren_audit_receipts
        in access exclusive mode;
      exit;
    exception when lock_not_available or deadlock_detected then
      if attempt >= 5 then raise; end if;
    end;
    perform pg_sleep(2);
  end loop;
  reindex index public.whimwren_receipts_m1_idempotency_owner_uidx;
  reindex index public.whimwren_receipts_v2_idempotency_uidx;
  reindex index public.whimwren_audit_receipts_stream_idx;
  reindex index public.whimwren_audit_receipts_object_lookup_idx;
end $do$;
