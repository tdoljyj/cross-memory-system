-- The rules brief (Task 00bc04ad) reads the standing rules a Binding may see
-- without creating a session. Resume keeps that query inside its own body, so
-- this wraps resume instead of copying it: the same function and the same
-- permissions run inside a subtransaction that is then rolled back, which
-- discards the session, the audit receipt and every other row resume writes.
-- PL/pgSQL variables survive that rollback. Profile rules come back in full and
-- every other rule as the index entry resume itself would return.
--
-- A connection that may not read Global gets no session from resume (it answers
-- with a discovery result, or refuses). That is never an empty rule list: the
-- status is global_unread, and the only further call is resume's own for the
-- profile context, which its permissions allow or refuse.
--
-- A Global session names the Events that withhold Global records only. A
-- connection that reads profile therefore resumes profile too, for the Events
-- that withhold personal rules; if that check fails the whole read fails.
create function public.whimwren_rules_brief_v1(p_token_hash text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_input constant jsonb:=jsonb_build_object('constraint_view','full','event_limit',1,'event_budget_bytes',4096);
  v_global jsonb; v_profile jsonb; v_view jsonb;
begin
  begin
    begin
      v_global:=public.whimwren_mcp_restore(p_token_hash,v_input||jsonb_build_object('context_key','global'));
    exception when insufficient_privilege then
      if sqlerrm<>'no_authorized_development_context' then raise; end if;
    end;
    if v_global->>'session_token' is null or jsonb_typeof(v_global->'active_constraints') is distinct from 'array' then
      v_global:=null;
      begin
        v_profile:=public.whimwren_mcp_restore(p_token_hash,v_input||jsonb_build_object('context_key','profile'));
      exception when insufficient_privilege then
        if sqlerrm not in ('requested_context_not_authorized','no_authorized_development_context') then raise; end if;
      end;
    elsif not coalesce(v_global->'unread_scopes' ? 'profile',false) then
      -- Not a permission answer: the Worker must not report it as one.
      begin
        v_profile:=public.whimwren_mcp_restore(p_token_hash,v_input||jsonb_build_object('context_key','profile'));
      exception when insufficient_privilege then
        raise exception 'rules_brief_profile_check_failed';
      end;
      if v_profile->>'session_token' is null then raise exception 'rules_brief_profile_check_failed'; end if;
    end if;
    raise exception using errcode='RB001',message='rules_brief_rollback';
  exception when sqlstate 'RB001' then null;
  end;
  if v_global is not null then
    v_view:=v_global;
  elsif v_profile->>'session_token' is not null and jsonb_typeof(v_profile->'active_constraints')='array' then
    v_view:=v_profile;
  end if;
  return jsonb_build_object(
    'status',case when v_global is null then 'global_unread' else 'ok' end,
    'active_constraints',whimwren_private.resume_constraints_as_index(v_view->'active_constraints',
      (select coalesce(jsonb_agg(c->'id'),'[]'::jsonb)
        from jsonb_array_elements(coalesce(v_view->'active_constraints','[]'::jsonb)) c where c->>'scope'='profile')),
    'unread_scopes',case
      when v_global is not null then v_global->'unread_scopes'
      when v_view is not null then '["global"]'::jsonb||(v_view->'unread_scopes')
      else '["global","profile"]'::jsonb end,
    -- The scopes whose rules are incomplete: resume names the unhandled Events
    -- that withhold records, and one that holds back decisions (or a truncated
    -- list that may) counts. Each scope is read from its own resume.
    'blocked',(select coalesce(jsonb_agg(s.scope order by s.scope),'[]'::jsonb)
      from (values ('global',v_global),('profile',v_profile)) s(scope,resumed)
      where exists(select 1 from jsonb_array_elements(coalesce(s.resumed->'blocking_event_carriers','[]'::jsonb)) b
        where b->'scopes' ? s.scope and (b->'carriers_truncated'='true'::jsonb or exists(
          select 1 from jsonb_array_elements(b->'carriers') c where c->'withholds' ? 'decision')))));
end $$;

-- The old-name forwarder every public function a gateway role can run has
-- (tests/retention-classes-db.test.mjs), only where the old name is free.
do $old_names$ begin
  if pg_catalog.to_regprocedure('public.clued_rules_brief_v1(text)') is null then
    create function public.clued_rules_brief_v1(p_token_hash text)
    returns jsonb language sql volatile as $$select public.whimwren_rules_brief_v1($1)$$;
  end if;
end $old_names$;

revoke all on function public.whimwren_rules_brief_v1(text) from public,anon,authenticated,service_role;
revoke all on function public.clued_rules_brief_v1(text) from public,anon,authenticated,service_role;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='clued_worker_gateway') then
    grant execute on function public.whimwren_rules_brief_v1(text) to clued_worker_gateway;
    grant execute on function public.clued_rules_brief_v1(text) to clued_worker_gateway;
  end if;
end $gateway_acl$;
