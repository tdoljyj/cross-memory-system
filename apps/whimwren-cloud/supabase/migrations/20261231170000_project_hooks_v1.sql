-- Project hooks, record only (Task 503ec706, design v0.6 §6 and §9 step 4). The signed-in Owner registers a
-- repository under a project; the plugin's work-claim guard then writes down what it would have refused there and
-- refuses nothing. Nothing is deleted: turning a repository off is mode 'off', so a cached 'record' is replaced.
set local lock_timeout='5s';

create table whimwren_private.project_hook_repositories_v1 (
  user_id uuid not null references auth.users(id) on delete cascade,
  repository text not null check (repository=lower(repository) and length(repository)<=300
    and repository ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+/[a-z0-9_.-]+/[a-z0-9_.-]+$'),
  project_id uuid not null references public.whimwren_projects(id) on delete cascade,
  mode text not null check (mode in ('off','record')),
  version integer not null check (version>0),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (user_id,repository)
);
alter table whimwren_private.project_hook_repositories_v1 enable row level security;
revoke all on table whimwren_private.project_hook_repositories_v1 from public,anon,authenticated,service_role;

-- A repository address as lower case host/owner/name, or null. https, ssh and scp forms name the same one; a user
-- name or token in the address is dropped and never stored. The guard normalizes a git remote the same way.
create function whimwren_private.project_hook_repository_v1(p_address text)
returns text language plpgsql immutable set search_path='' as $$
declare v text:=lower(pg_catalog.btrim(coalesce(p_address,''),E' \t\r\n'));
begin
  if length(v)>500 then return null; end if;
  if v ~ '^[a-z][a-z0-9+.-]*://' then
    v:=pg_catalog.regexp_replace(v,'^[a-z][a-z0-9+.-]*://','');
    v:=pg_catalog.regexp_replace(v,'^[^/]*@','');
    v:=pg_catalog.regexp_replace(v,'^([^/:]+):[0-9]+/','\1/');
  else
    v:=pg_catalog.regexp_replace(v,'^[^/:]*@','');
    v:=pg_catalog.regexp_replace(v,'^([^/:]+):','\1/');
  end if;
  v:=pg_catalog.regexp_replace(pg_catalog.rtrim(v,'/'),'\.git$','');
  if v !~ '^[a-z0-9-]+(\.[a-z0-9-]+)+/[a-z0-9_.-]+/[a-z0-9_.-]+$' or length(v)>300
      or v ~ '/\.\.?(/|$)' then return null; end if;
  return v;
end $$;

-- The settings of every project a connection may read, 'off' ones included.
create function whimwren_private.project_hooks_readable_v1(p_user uuid,p_context_keys text[])
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('project_id',h.project_id,'repository',h.repository,'mode',h.mode,
    'version',h.version,'updated_at',h.updated_at) order by h.repository),'[]'::jsonb)
  from whimwren_private.project_hook_repositories_v1 h
  where h.user_id=p_user and ('*'=any(p_context_keys) or 'project:'||h.project_id::text=any(p_context_keys))
$$;

-- The signed-in Owner reads or sets the repositories of one project. A repository belongs to one project at a time:
-- another project takes it over only after it was turned off, or when its project is gone or merged.
create function public.whimwren_project_hooks_v1(p_input jsonb)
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

revoke all on function whimwren_private.project_hook_repository_v1(text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_hooks_readable_v1(uuid,text[]) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_hooks_v1(jsonb) from public,anon,authenticated,service_role;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='clued_worker_gateway') then
    revoke all on table whimwren_private.project_hook_repositories_v1 from clued_worker_gateway;
    revoke all on function whimwren_private.project_hook_repository_v1(text) from clued_worker_gateway;
    revoke all on function whimwren_private.project_hooks_readable_v1(uuid,text[]) from clued_worker_gateway;
    revoke all on function public.whimwren_project_hooks_v1(jsonb) from clued_worker_gateway;
  end if;
end $gateway_acl$;
grant execute on function public.whimwren_project_hooks_v1(jsonb) to authenticated;

-- A session read carries the settings, so the plugin can keep them for offline use. Same signature.
do $migration$
declare
  v_signature constant text:='public.whimwren_work_claims_active_v1(text,jsonb)';
  v_anchor constant text:=$a$    'active_work_claims',v_claims,$a$;
  v_replacement constant text:=$r$    'active_work_claims',v_claims,
    'project_hooks',whimwren_private.project_hooks_readable_v1(v_binding.user_id,v_binding.context_keys),$r$;
  v_body text:=replace(pg_get_functiondef(v_signature::regprocedure),E'\r\n',E'\n');
begin
  if length(v_body)-length(replace(v_body,v_anchor,''))<>length(v_anchor) then
    raise exception 'project_hooks_anchor_mismatch: %',v_signature; end if;
  execute replace(v_body,v_anchor,v_replacement);
end $migration$;

notify pgrst,'reload schema';
