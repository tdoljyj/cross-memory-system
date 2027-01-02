-- Review fixes for the record-only project hooks (20261231170000_project_hooks_v1.sql, Task 503ec706):
-- a session read names the effective project of a merged one and says which projects its list speaks for, so the
-- plugin can drop what was removed; one account registers at most 200 repositories. No stored row changes.
set local lock_timeout='5s';

create or replace function whimwren_private.project_hooks_readable_v1(p_user uuid,p_context_keys text[])
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('project_id',coalesce(r.effective_project_id,h.project_id),
    'repository',h.repository,'mode',h.mode,'version',h.version,'updated_at',h.updated_at) order by h.repository),
    '[]'::jsonb)
  from whimwren_private.project_hook_repositories_v1 h
  left join public.whimwren_project_resolution_v2 r on r.user_id=h.user_id and r.source_project_id=h.project_id
  where h.user_id=p_user and ('*'=any(p_context_keys) or 'project:'||h.project_id::text=any(p_context_keys)
    or 'project:'||coalesce(r.effective_project_id,h.project_id)::text=any(p_context_keys))
$$;

create or replace function public.whimwren_project_hooks_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid; v_refused jsonb; v_project uuid; v_action text; v_repository text; v_mode text;
  h whimwren_private.project_hook_repositories_v1%rowtype;
begin
  v_owner:=whimwren_private.authorization_owner_v12();
  if jsonb_typeof(p_input) is distinct from 'object' then raise exception 'invalid_input' using errcode='22023'; end if;
  v_action:=p_input->>'action';
  if v_action is null or v_action not in ('read','set')
      or p_input - array['project_id','action','repository','mode'] <> '{}'::jsonb then
    raise exception 'invalid_input' using errcode='22023'; end if;
  v_refused:=whimwren_private.project_board_owned_v1(v_owner,p_input->>'project_id');
  if v_refused is not null then return v_refused; end if;
  v_project:=(p_input->>'project_id')::uuid;

  if v_action='set' then
    v_mode:=p_input->>'mode';
    if v_mode is null or v_mode not in ('off','record') then raise exception 'invalid_input' using errcode='22023'; end if;
    v_repository:=whimwren_private.project_hook_repository_v1(p_input->>'repository');
    if v_repository is null then return jsonb_build_object('status','rejected','error_code','repository_invalid'); end if;
    -- A session read carries every row, so one account keeps at most 200 of them.
    if not exists(select 1 from whimwren_private.project_hook_repositories_v1 x
          where x.user_id=v_owner and x.repository=v_repository)
        and (select count(*) from whimwren_private.project_hook_repositories_v1 x where x.user_id=v_owner)>=200 then
      return jsonb_build_object('status','rejected','error_code','repository_limit'); end if;
    insert into whimwren_private.project_hook_repositories_v1(user_id,repository,project_id,mode,version)
      values(v_owner,v_repository,v_project,v_mode,1) on conflict (user_id,repository) do nothing;
    if not found then
      select x.* into h from whimwren_private.project_hook_repositories_v1 x
        where x.user_id=v_owner and x.repository=v_repository for update;
      if h.project_id<>v_project and h.mode<>'off'
          and whimwren_private.project_board_owned_v1(v_owner,h.project_id::text) is null then
        return jsonb_build_object('status','rejected','error_code','repository_registered_elsewhere',
          'project_id',h.project_id);
      end if;
      if h.project_id<>v_project or h.mode<>v_mode then
        update whimwren_private.project_hook_repositories_v1 x
          set project_id=v_project,mode=v_mode,version=x.version+1,updated_at=pg_catalog.clock_timestamp()
          where x.user_id=v_owner and x.repository=v_repository;
      end if;
    end if;
  elsif p_input ?| array['repository','mode'] then
    raise exception 'invalid_input' using errcode='22023';
  end if;

  return jsonb_build_object('status','ok','project_id',v_project,'repositories',(
    select coalesce(jsonb_agg(jsonb_build_object('repository',x.repository,'mode',x.mode,'version',x.version,
      'updated_at',x.updated_at) order by x.repository),'[]'::jsonb)
    from whimwren_private.project_hook_repositories_v1 x
    where x.user_id=v_owner and (x.project_id=v_project or x.project_id in (
      select r.source_project_id from public.whimwren_project_resolution_v2 r
      where r.user_id=v_owner and r.effective_project_id=v_project))));
end $$;

do $migration$
declare
  v_signature constant text:='public.whimwren_work_claims_active_v1(text,jsonb)';
  v_anchor constant text:=$a$    'project_hooks',whimwren_private.project_hooks_readable_v1(v_binding.user_id,v_binding.context_keys),$a$;
  v_replacement constant text:=$r$    'project_hooks',whimwren_private.project_hooks_readable_v1(v_binding.user_id,v_binding.context_keys),
    'project_hooks_scope',to_jsonb(v_binding.context_keys),$r$;
  v_body text:=replace(pg_get_functiondef(v_signature::regprocedure),E'\r\n',E'\n');
begin
  -- Running this file again must not add the line a second time.
  if position('''project_hooks_scope''' in v_body)>0 then return; end if;
  if length(v_body)-length(replace(v_body,v_anchor,''))<>length(v_anchor) then
    raise exception 'project_hooks_anchor_mismatch: %',v_signature; end if;
  execute replace(v_body,v_anchor,v_replacement);
end $migration$;

notify pgrst,'reload schema';
