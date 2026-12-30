-- 503ec706: one connection may hold 60 live work claims instead of 20. Several sessions share one connection, and a
-- session claims when it starts work, so the cap that limits work is the 3 claims in hand per session. The connection
-- cap only stops a runaway client: 60 is 20 sessions with 3 claims each. The session cap, the lease, renewal and rate
-- numbers are unchanged. No claim, table or other function changes.
set local lock_timeout='5s';

do $migration$
declare v_source text; v_old constant text:='''max_active_per_binding'',20,'; v_new constant text:='''max_active_per_binding'',60,';
begin
  v_source:=pg_catalog.pg_get_functiondef('whimwren_private.work_claim_profile_v1()'::regprocedure);
  if (length(v_source)-length(replace(v_source,v_old,'')))<>length(v_old) then
    raise exception 'work_claim_profile_v1: binding cap anchor not found exactly once';
  end if;
  execute replace(v_source,v_old,v_new);
  if (whimwren_private.work_claim_profile_v1()->>'max_active_per_binding')::int<>60 then
    raise exception 'work_claim_profile_v1: binding cap was not set';
  end if;
end $migration$;
