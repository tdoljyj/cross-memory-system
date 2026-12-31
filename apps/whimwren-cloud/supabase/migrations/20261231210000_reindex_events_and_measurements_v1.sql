-- Task d4fe747a: rebuild loose indexes so the database is back under the release size threshold. No row is touched.
-- Context events and two private logs first: this file is the smaller one, so the room it frees is there for the next.
-- The table locks are taken first, in one statement, so nothing waits while half the work is done: five attempts of
-- 5 s with 2 s between, the same as 20261224061000. After the fifth the error stands.
-- A database whose indexes still have the old names (a test replay that stops short of the rename) is left alone.
set local lock_timeout = '5s';
do $do$
declare
  attempt int := 0;
begin
  if to_regclass('public.whim' || 'wren_context_events_work_log_idx') is null then
    return;
  end if;
  loop
    attempt := attempt + 1;
    begin
      lock table public.whimwren_context_events, whimwren_private.ci_duty_answers_v1,
        whimwren_private.merge_measurement_events_v1
        in access exclusive mode;
      exit;
    exception when lock_not_available or deadlock_detected then
      if attempt >= 5 then raise; end if;
    end;
    perform pg_sleep(2);
  end loop;
  reindex index whimwren_private.ci_duty_answers_v1_binding_at;
  reindex index whimwren_private.merge_measurement_events_v1_object_idx;
  reindex index public.whimwren_context_events_work_log_idx;
  reindex index public.whimwren_events_idempotency_uidx;
  reindex index public.whimwren_events_m1_owner_scope_idx;
  reindex index public.whimwren_context_events_stream_idx;
end $do$;
