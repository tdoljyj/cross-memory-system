-- ad79a32e: Project delete (soft, reversible with restore) and merge (not reversible) in the v2 mutation core.
-- The current bodies are patched at exact anchors so that the lock checks, owner, grants and signature added by
-- later migrations are kept; a drifted body stops the migration instead of being overwritten.
create function pg_temp.project_delmerge_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if position(replacement in body)>0 then return; end if;
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'project_delete_merge_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.project_delmerge_patch('whimwren_private.m1_append_event_row(uuid,uuid,uuid,bigint,text,jsonb,text,text,jsonb,text,text,text,text,uuid[],jsonb,text)',
  $a$'project_restored','scope_changed',$a$,
  $r$'project_restored','project_deleted','project_merged','scope_changed',$r$);

-- Created before the core is patched to call it.
create function whimwren_private.project_merge_apply_v1(
  p_user_id uuid,p_binding_id uuid,p_input jsonb,
  p_receipt public.whimwren_audit_receipts,p_source public.whimwren_projects
) returns jsonb language plpgsql security definer set search_path='' as $$
declare v_target public.whimwren_projects%rowtype; v_source public.whimwren_projects%rowtype;
  v_target_id uuid:=(p_input->>'target_project_id')::uuid; v_target_base bigint:=(p_input->>'target_base_version')::bigint;
  v_open text[]:=array['not_started','active','paused'];
  v_key text; v_aliases text[]; v_refs jsonb; v_event text; v_result jsonb;
begin
  select * into v_target from public.whimwren_projects where id=v_target_id and user_id=p_user_id for update;
  if not found then raise exception 'project_not_found' using errcode='P0002'; end if;
  if not whimwren_private.project_is_recognized_v2(p_user_id,v_target_id) then
    raise exception 'project_not_active' using errcode='42501'; end if;
  if v_target.version<>v_target_base then raise exception 'project_version_conflict' using errcode='40001'; end if;
  if coalesce(v_target.lifecycle_status,'active')='merged' or v_target.merged_into_project_id is not null then
    raise exception 'merged_project_read_only' using errcode='55000'; end if;
  if v_target.dismissed_at is not null then
    raise exception 'dismissed_project_read_only' using errcode='55000'; end if;
  if (p_source.progress_status=any(v_open) or v_target.progress_status=any(v_open)) then
    if not v_target.progress_status=any(v_open) then
      raise exception 'merge_target_terminal' using errcode='55000'; end if;
  elsif p_source.progress_status<>v_target.progress_status then
    raise exception 'merge_terminal_status_mismatch' using errcode='55000'; end if;

  v_key:=coalesce(nullif(whimwren_private.normalize_project_name(v_target.name),''),lower(btrim(v_target.name)));
  with cand(alias,ord) as (
    select btrim(a),o from unnest(coalesce(v_target.aliases,'{}'::text[])) with ordinality t(a,o)
    union all select btrim(p_source.name),1000
    union all select btrim(a),1000+o from unnest(coalesce(p_source.aliases,'{}'::text[])) with ordinality s(a,o)
  ), keyed as (
    select alias,ord,coalesce(nullif(whimwren_private.normalize_project_name(alias),''),lower(alias)) k
      from cand where alias<>''
  ), dedup as (select distinct on (k) alias,ord from keyed where k<>v_key order by k,ord)
  select coalesce(array_agg(alias order by ord),'{}'::text[]) into v_aliases from dedup;
  if cardinality(v_aliases)>20 then raise exception 'merge_alias_limit_exceeded' using errcode='22023'; end if;

  update public.whimwren_projects set lifecycle_status='merged',merged_into_project_id=v_target.id,
    dismissed_at=now(),progress_status='archived',closed_at=now(),
    closed_reason=coalesce(nullif(btrim(p_input->>'merge_reason'),''),closed_reason),
    updated_at=now(),version=version+1,receipt_id=p_receipt.id,project_schema_version=2
   where id=p_source.id returning * into v_source;
  update public.whimwren_projects set aliases=v_aliases,merge_generation=coalesce(merge_generation,0)+1,
    updated_at=now(),version=version+1,receipt_id=p_receipt.id,project_schema_version=2
   where id=v_target.id returning * into v_target;

  v_refs:=jsonb_build_array(jsonb_build_object('role','source','kind','project','id',v_source.id),
                            jsonb_build_object('role','target','kind','project','id',v_target.id));
  v_event:=whimwren_private.m1_append_event_row(p_user_id,p_binding_id,p_receipt.id,p_receipt.canonical_version,
    'project_merged',v_refs,'project:'||v_target.id,'project:'||v_source.id,'[]',p_input->>'idempotency_key',
    p_receipt.request_sha256,'success','work_log','{}'::uuid[],'[]',null);
  v_result:=whimwren_private.m1_finish_receipt(p_receipt.id,'committed',v_refs,
    jsonb_build_object(v_source.id::text,p_source.version,v_target.id::text,v_target_base),
    jsonb_build_object(v_source.id::text,v_source.version,v_target.id::text,v_target.version),
    array[v_event],'{}'::uuid[],null);
  return v_result||jsonb_build_object('replayed',false,'supplemental',jsonb_build_object(
    'project',whimwren_private.project_public_v2(v_target),
    'source_project',whimwren_private.project_public_v2(v_source)));
end $$;
revoke all on function whimwren_private.project_merge_apply_v1(uuid,uuid,jsonb,public.whimwren_audit_receipts,public.whimwren_projects)
  from public,anon,authenticated,service_role;

select pg_temp.project_delmerge_patch('whimwren_private.project_mutation_core_v2(uuid,uuid,jsonb,text)',
  $a$if v_operation not in ('create','update','complete','archive','restore') then raise exception 'invalid_project_operation' using errcode='22023'; end if;$a$,
  $r$if v_operation not in ('create','update','complete','archive','restore','delete','merge') then raise exception 'invalid_project_operation' using errcode='22023'; end if;
if v_operation<>'merge' and p_input ?| array['target_project_id','target_base_version','merge_reason'] then
  raise exception 'merge_parameters_merge_only' using errcode='22023'; end if;
if v_operation in ('delete','merge') and v_mutation<>'{}'::jsonb then
  raise exception 'project_mutation_not_allowed' using errcode='22023'; end if;
if v_operation='merge' then
  if coalesce(p_input->>'target_project_id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    raise exception 'target_project_id_required' using errcode='22023'; end if;
  if coalesce(p_input->>'target_base_version','') !~ '^[1-9][0-9]{0,17}$' then
    raise exception 'positive_target_base_version_required' using errcode='22023'; end if;
  if p_input ? 'merge_reason'
    and char_length(btrim(coalesce(p_input->>'merge_reason',''))) not between 1 and 500 then
    raise exception 'invalid_merge_reason' using errcode='22023'; end if;
end if;$r$);

select pg_temp.project_delmerge_patch('whimwren_private.project_mutation_core_v2(uuid,uuid,jsonb,text)',
  $a$v_base:=(p_input->>'base_version')::bigint;$a$,
  $r$v_base:=(p_input->>'base_version')::bigint;
if v_operation='merge' then
  -- Compared as uuid, after v_id is parsed: any accepted spelling of the source id is the same Project.
  if (p_input->>'target_project_id')::uuid=v_id then
    raise exception 'merge_same_project' using errcode='22023'; end if;
  perform 1 from public.whimwren_projects where user_id=p_user_id
    and id in (v_id,(p_input->>'target_project_id')::uuid) order by id for update;
end if;$r$);

select pg_temp.project_delmerge_patch('whimwren_private.project_mutation_core_v2(uuid,uuid,jsonb,text)',
  $a$raise exception 'merged_project_read_only' using errcode='55000'; end if;$a$,
  $r$raise exception 'merged_project_read_only' using errcode='55000'; end if;
if v_project.dismissed_at is not null and v_operation<>'restore' then
  raise exception 'dismissed_project_read_only' using errcode='55000'; end if;
if v_operation in ('delete','merge') and exists(
  select 1 from whimwren_private.ci_nodes_v1 n where n.user_id=p_user_id
    and n.project_id=v_project.id and n.state not in ('retired','revoked')) then
  raise exception 'project_has_active_ci' using errcode='55000'; end if;
-- A repository registration is permanent, one per repository, and only an unmerged Project can use it:
-- merging the registering Project away would leave that repository unable to be bound again.
if v_operation='merge' and exists(
  select 1 from whimwren_private.ci_quota_counters_v1 q where q.user_id=p_user_id
    and q.project_id=v_project.id and q.row_kind='repo_registration') then
  raise exception 'project_has_ci_repository' using errcode='55000'; end if;
if v_operation='merge' then
  return whimwren_private.project_merge_apply_v1(p_user_id,p_binding_id,p_input,v_receipt,v_project);
end if;$r$);

select pg_temp.project_delmerge_patch('whimwren_private.project_mutation_core_v2(uuid,uuid,jsonb,text)',
  $a$if v_operation='restore' and v_project.progress_status not in ('completed','archived') then$a$,
  $r$if v_operation='restore' and v_project.progress_status not in ('completed','archived') and v_project.dismissed_at is null then$r$);

select pg_temp.project_delmerge_patch('whimwren_private.project_mutation_core_v2(uuid,uuid,jsonb,text)',
  $a$when 'restore' then 'active'$a$,
  $r$when 'restore' then case when v_project.dismissed_at is not null then v_project.progress_status else 'active' end$r$);

select pg_temp.project_delmerge_patch('whimwren_private.project_mutation_core_v2(uuid,uuid,jsonb,text)',
  $a$when v_operation='restore' then null else closed_at end,$a$,
  $r$when v_operation='restore' and dismissed_at is null then null else closed_at end,
dismissed_at=case when v_operation='delete' then now() when v_operation='restore' then null else dismissed_at end,$r$);

select pg_temp.project_delmerge_patch('whimwren_private.project_mutation_core_v2(uuid,uuid,jsonb,text)',
  $a$when 'restore' then 'project_restored'$a$,
  $r$when 'restore' then 'project_restored' when 'delete' then 'project_deleted'$r$);

drop function pg_temp.project_delmerge_patch(text,text,text);
notify pgrst,'reload schema';
