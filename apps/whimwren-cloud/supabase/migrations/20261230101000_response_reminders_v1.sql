-- One place for the short reminders the Worker puts next to an answer (Task
-- 9dd5531b; plan v0.5 §4.2). One read per call says which reminders are due for
-- this connection; new kinds are added here, not in every RPC. The Worker asks
-- only when WHIMWREN_RESPONSE_REMINDERS_V1 is set, and "active": false lets it
-- stop asking for a minute. Titles, keys and claim ids are never in the answer.
create function public.whimwren_response_reminders_v1(p_token_hash text,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.whimwren_agent_bindings%rowtype; v_scope text:=p_input->>'scope';
begin
  -- A call that names no scope is asked about one this connection reads: a
  -- connection for one project has no 'global'. resolve_binding still decides.
  if v_scope is null then
    select case when 'global'=any(r.scopes) or '*'=any(r.scopes) then 'global' else r.scopes[1] end into v_scope
      from public.whimwren_agent_bindings x
      cross join lateral (select whimwren_private.binding_read_scopes_v2(x.user_id,x.id) scopes) r
      where x.token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash));
  end if;
  b:=whimwren_private.resolve_binding(p_token_hash,'context:read',coalesce(v_scope,'global'));
  return jsonb_build_object('status','ok',
    'active',whimwren_private.work_claim_confirm_on_v1(b.id),
    -- Another session of the same connection reads it too, so it names no claim.
    'key_reminder',whimwren_private.work_claim_confirm_on_v1(b.id) and exists(
      select 1 from whimwren_private.work_claims_v1 c where c.user_id=b.user_id and c.holder_binding_id=b.id
        and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
        and not whimwren_private.work_claim_hold_v1(c)));
end $$;
revoke all on function public.whimwren_response_reminders_v1(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.whimwren_response_reminders_v1(text,jsonb) to clued_worker_gateway;
do $grant$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    grant execute on function public.whimwren_response_reminders_v1(text,jsonb) to whimwren_worker_gateway; end if;
end $grant$;

do $patch$
declare v_def text; v_anchor text:=$a$    else raise exception 'unknown_oauth_tool' using errcode='22023';$a$; v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count<>1 then raise exception 'response_reminders_patch_anchor (%)',v_count; end if;
  execute replace(v_def,v_anchor,$r$    when 'whimwren_response_reminders' then return public.whimwren_response_reminders_v1(v_binding.token_hash,v_input);
$r$||v_anchor);
end $patch$;
notify pgrst,'reload schema';
