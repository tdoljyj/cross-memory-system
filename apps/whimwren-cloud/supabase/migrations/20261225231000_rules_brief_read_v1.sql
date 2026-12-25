-- The rules brief (Task 00bc04ad) reads the standing rules a Binding may see
-- without creating a session. Resume keeps that query inside its own body, so
-- this wraps resume instead of copying it: the same function and the same
-- permissions run inside a subtransaction that is then rolled back, which
-- discards the session, the audit receipt and every other row resume writes.
-- PL/pgSQL variables survive that rollback. Profile rules come back in full and
-- every other rule as the index entry resume itself would return.
create function public.whimwren_rules_brief_v1(p_token_hash text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_resumed jsonb;
begin
  begin
    v_resumed:=public.whimwren_mcp_restore(p_token_hash,jsonb_build_object(
      'context_key','global','constraint_view','full','event_limit',1,'event_budget_bytes',4096));
    raise exception using errcode='RB001',message='rules_brief_rollback';
  exception when sqlstate 'RB001' then null;
  end;
  return jsonb_build_object('status','ok',
    'active_constraints',whimwren_private.resume_constraints_as_index(v_resumed->'active_constraints',
      (select coalesce(jsonb_agg(c->'id'),'[]'::jsonb)
        from jsonb_array_elements(v_resumed->'active_constraints') c where c->>'scope'='profile')),
    'unread_scopes',coalesce(v_resumed->'unread_scopes','[]'::jsonb));
end $$;

revoke all on function public.whimwren_rules_brief_v1(text) from public,anon,authenticated,service_role;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='clued_worker_gateway') then
    grant execute on function public.whimwren_rules_brief_v1(text) to clued_worker_gateway;
  end if;
end $gateway_acl$;
