-- ec97b244 (Owner approval 2026-12-26): one connection may hold 20 live work claims instead of 10. The cap of 3 claims
-- in hand per session, the lease, renewal and rate numbers are unchanged. No claim, table or other function changes.
set local lock_timeout='5s';

do $migration$
declare v_source text; v_old constant text:='''max_active_per_binding'',10,'; v_new constant text:='''max_active_per_binding'',20,';
begin
  v_source:=pg_catalog.pg_get_functiondef('whimwren_private.work_claim_profile_v1()'::regprocedure);
  if (length(v_source)-length(replace(v_source,v_old,'')))<>length(v_old) then
    raise exception 'work_claim_profile_v1: binding cap anchor not found exactly once';
  end if;
  execute replace(v_source,v_old,v_new);
  if (whimwren_private.work_claim_profile_v1()->>'max_active_per_binding')::int<>20 then
    raise exception 'work_claim_profile_v1: binding cap was not set';
  end if;
end $migration$;
