-- The door through which any agent reads the new task board (Task 503ec706, design v0.5 step 2). The connection's own
-- permissions decide: read access to that project, and the owner is the connection's owner, never an argument. States,
-- order, filters and the check of every other argument stay in whimwren_private.board_read_v1.
create function public.whimwren_board_read_v1(p_token_hash text,p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare b public.whimwren_agent_bindings%rowtype; v_project uuid;
begin
  if jsonb_typeof(p_input) is distinct from 'object' or jsonb_typeof(p_input->'project_id') is distinct from 'string'
    or p_input->>'project_id' !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_project:=(p_input->>'project_id')::uuid;
  b:=whimwren_private.resolve_binding(p_token_hash,'context:read','project:'||v_project::text);
  return whimwren_private.board_read_v1(b.user_id,v_project,p_input-'project_id');
end $$;
revoke all on function public.whimwren_board_read_v1(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.whimwren_board_read_v1(text,jsonb) to clued_worker_gateway;
do $grant$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    grant execute on function public.whimwren_board_read_v1(text,jsonb) to whimwren_worker_gateway; end if;
end $grant$;

do $patch$
declare v_def text; v_anchor text:=$a$    else raise exception 'unknown_oauth_tool' using errcode='22023';$a$; v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count<>1 then raise exception 'board_read_patch_anchor (%)',v_count; end if;
  execute replace(v_def,v_anchor,$r$    when 'whimwren_board_read' then return public.whimwren_board_read_v1(v_binding.token_hash,v_input);
$r$||v_anchor);
end $patch$;
notify pgrst,'reload schema';
