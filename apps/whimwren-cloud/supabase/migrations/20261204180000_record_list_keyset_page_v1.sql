-- clued_record_list / clued_user_record_list: read a whole list page by page (Clued Task e712defa;
-- PLAN-backlog-grading-20261204 §3).
--
-- Production 2026-12-04 (Beijing): the cross-memory-system Project held more Tasks than one call returns. The list
-- had a 200-row ceiling, no way to continue after it and no status filter, so every Task last updated before
-- 2026-11-21 could not be read through the tool at all, and a caller could not tell that rows were missing.
--
-- New input (both optional; without them every list answers as before):
--   cursor            page.next_cursor of the previous page, opaque to the caller.
--   lifecycle_status  array of active / completed / cancelled: keep only records in one of these.
-- A JSON null for either is the same as leaving it out, so a caller may pass page.next_cursor on as it is.
-- New output on every record list (not on record_type=log):
--   page.total_count  rows the caller may read under this filter, after authorization and currentness.
--   page.next_cursor  null on the last page.
--
-- Order is unchanged (priority desc, updated_at desc, id) and the cursor is a position in it (keyset). A cursor
-- holds that position and a digest of the filter it was issued for (user, level, effective Project, record_type,
-- include_history, lifecycle_status); with any other filter it is refused (cursor_filter_mismatch). It holds no
-- scope: authorization and the currentness fence select the readable rows first, from the caller's own Binding or
-- account exactly as before, and only then are the position and LIMIT applied (the property of 20260908135500).
-- A forged position therefore moves within the rows the caller could read anyway. There is no snapshot: when
-- records change between pages the pages may not add up to total_count, and the caller reads again.
--
-- A closed record is history. Without include_history the fence leaves only current state, task and decision
-- rows, so asking that view for a status other than active is refused (lifecycle_status_requires_history)
-- instead of answered with an empty list; history is never switched on for the caller.
--
-- record_type=log is not paged by this cursor (cursor_unsupported_for_type) and has no lifecycle status
-- (lifecycle_status_unsupported_for_type); its answer is unchanged.
--
-- Only this innermost function changes. The layers above it (projection envelope 20260922093621, carrier reasons
-- 20261003100000, task_workflow 20261014132753 on the core and on public.clued_record_list) add keys to its result
-- or rewrite `records` alone, so `page` reaches the caller unchanged; clued_user_record_list and clued_oauth_call
-- reach the same function. No table and no row changes.

create or replace function clued_private.record_list_core_before_projection_envelope(
  p_user_id uuid,p_input jsonb,p_authorized_scopes text[]
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  v_level text:=coalesce(p_input->>'level','global');
  v_type text:=coalesce(p_input->>'record_type','state');
  v_project_id uuid;
  v_effective_project_id uuid;
  v_project_scopes text[]:='{}'::text[];
  v_legacy_context_keys text[]:='{}'::text[];
  v_limit integer:=least(greatest(coalesce((p_input->>'limit')::integer,100),1),200);
  v_rows jsonb;
  v_include_history boolean:=coalesce((p_input->>'include_history')::boolean,false);
  v_fenced boolean;
  v_has_cursor boolean:=coalesce(jsonb_typeof(p_input->'cursor'),'null')<>'null';
  v_has_statuses boolean:=coalesce(jsonb_typeof(p_input->'lifecycle_status'),'null')<>'null';
  v_statuses text[];
  v_filter_digest text;
  v_cursor jsonb;
  v_after_priority integer;
  v_after_updated_at timestamptz;
  v_after_id uuid;
  v_total integer;
  v_next_cursor text;
  v_last jsonb;
begin
  if p_user_id is null then raise exception 'account_required' using errcode='28000'; end if;
  if v_level not in ('global','project') then raise exception 'invalid_record_level' using errcode='22023'; end if;
  if v_type not in ('note','state','task','decision','archive','log') then raise exception 'invalid_record_type' using errcode='22023'; end if;
  if v_type='log' and v_has_cursor then
    raise exception 'cursor_unsupported_for_type' using errcode='22023';
  end if;
  if v_type='log' and v_has_statuses then
    raise exception 'lifecycle_status_unsupported_for_type' using errcode='22023';
  end if;
  if v_has_statuses then
    if jsonb_typeof(p_input->'lifecycle_status')<>'array'
       or jsonb_array_length(p_input->'lifecycle_status')=0
       or exists(select 1 from jsonb_array_elements(p_input->'lifecycle_status') e
                  where jsonb_typeof(e.value)<>'string'
                     or (e.value#>>'{}') not in ('active','completed','cancelled')) then
      raise exception 'invalid_lifecycle_status' using errcode='22023';
    end if;
    select array_agg(distinct e.value order by e.value) into v_statuses
      from jsonb_array_elements_text(p_input->'lifecycle_status') e;
  end if;
  if v_has_cursor then
    -- base64url of {"f":filter digest,"p":priority,"u":updated_at,"i":id}; anything else is not a cursor.
    begin
      if jsonb_typeof(p_input->'cursor')<>'string' then raise exception 'invalid_cursor'; end if;
      v_cursor:=convert_from(decode(
        rpad(translate(p_input->>'cursor','-_','+/'),
             (length(p_input->>'cursor')+3)/4*4,'='),'base64'),'UTF8')::jsonb;
      if jsonb_typeof(v_cursor)<>'object' or jsonb_typeof(v_cursor->'f')<>'string'
         or jsonb_typeof(v_cursor->'p')<>'number' or jsonb_typeof(v_cursor->'u')<>'string'
         or jsonb_typeof(v_cursor->'i')<>'string' then
        raise exception 'invalid_cursor';
      end if;
      v_after_priority:=(v_cursor->>'p')::integer;
      v_after_updated_at:=(v_cursor->>'u')::timestamptz;
      v_after_id:=(v_cursor->>'i')::uuid;
      if v_after_priority is null or v_after_updated_at is null or v_after_id is null then
        raise exception 'invalid_cursor';
      end if;
    exception when others then
      raise exception 'invalid_cursor' using errcode='22023';
    end;
  end if;
  if v_level='project' then
    v_project_id:=(p_input->>'project_id')::uuid;
    select case when count(distinct r.effective_project_id)=1
                then (array_agg(distinct r.effective_project_id))[1]
                else null end
      into v_effective_project_id
      from public.clued_project_resolution_v2 r
     where r.user_id=p_user_id and r.source_project_id=v_project_id;
    if v_effective_project_id is null then raise exception 'project_not_found' using errcode='P0002'; end if;

    select coalesce(array_agg('project:'||unique_source.source_project_id::text
                              order by unique_source.source_project_id),'{}'::text[])
      into v_project_scopes
      from (
        select r.source_project_id,
               (array_agg(distinct r.effective_project_id))[1] as effective_project_id
          from public.clued_project_resolution_v2 r
         where r.user_id=p_user_id and r.effective_project_id is not null
         group by r.source_project_id
        having count(distinct r.effective_project_id)=1
      ) unique_source
     where unique_source.effective_project_id=v_effective_project_id;

    with candidate_keys as (
      select r.effective_project_id,lower('project:'||p.id::text) as context_key
        from public.clued_project_resolution_v2 r
        join public.clued_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||p.normalized_name)
        from public.clued_project_resolution_v2 r
        join public.clued_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||p.name)
        from public.clued_project_resolution_v2 r
        join public.clued_projects p on p.user_id=r.user_id and p.id=r.source_project_id
       where r.user_id=p_user_id
      union all
      select r.effective_project_id,lower('project:'||alias_name)
        from public.clued_project_resolution_v2 r
        join public.clued_projects p on p.user_id=r.user_id and p.id=r.source_project_id
        cross join lateral unnest(coalesce(p.aliases,'{}'::text[])) alias_name
       where r.user_id=p_user_id
    ), unique_keys as (
      select context_key,(array_agg(distinct effective_project_id))[1] as effective_project_id
        from candidate_keys
       group by context_key
      having count(distinct effective_project_id)=1
    )
    select coalesce(array_agg(context_key order by context_key),'{}'::text[])
      into v_legacy_context_keys
      from unique_keys
     where effective_project_id=v_effective_project_id;
  end if;
  if v_type='log' then
    select coalesce(jsonb_agg(row_data order by event_id desc),'[]'::jsonb) into v_rows from (
      select e.id as event_id,jsonb_build_object(
        'id',e.id::text,'record_type','log','project_id',e.project_id,'record_id',e.record_id,
        'record_version',e.record_version,'event_type',e.event_type,'payload',e.payload,
        'event_schema_version',e.event_schema_version,
        'committed_canonical_version',e.committed_canonical_version,
        'canonical_event_type',e.canonical_event_type,
        'target_refs',e.target_refs,'event_scope',e.event_scope,'origin_scope',e.origin_scope,
        'change_summary',e.change_summary,'result',e.result,'receipt_id',e.receipt_id,
        'audit_visibility',e.audit_visibility,'evidence_refs',e.evidence_refs,
        'artifact_refs',e.artifact_refs,'error_code',e.error_code,
        'created_at',e.occurred_at,'updated_at',e.occurred_at
      ) as row_data
      from public.clued_context_events e
      where e.user_id=p_user_id
        and (p_authorized_scopes is null or coalesce(e.event_scope,e.context_key)=any(p_authorized_scopes))
        and (
          e.audit_visibility='work_log'
          or (
            e.audit_visibility is null
            and e.event_scope is null
            and e.event_schema_version is null
            and e.binding_id is not null
            and e.session_id is not null
            and e.event_type in ('action','blocker','correction','decision','failure')
          )
        )
        and (
          (v_level='global' and coalesce(e.event_scope,e.context_key)='global')
          or (
            v_level='project'
            and (
              (e.audit_visibility='work_log' and e.event_scope=any(v_project_scopes))
              or (
                e.audit_visibility is null
                and e.event_scope is null
                and e.event_schema_version is null
                and e.binding_id is not null
                and e.session_id is not null
                and e.event_type in ('action','blocker','correction','decision','failure')
                and lower(e.context_key)=any(v_legacy_context_keys)
              )
            )
          )
        )
      order by e.id desc limit v_limit
    ) events;
    return jsonb_build_object('status','ok','level',v_level,'record_type',v_type,'project_id',v_effective_project_id,'records',v_rows);
  end if;

  -- The fence decides which state, task and decision rows are current; notes, the archive view and an explicit
  -- history read are not fenced (unchanged).
  v_fenced:=not v_include_history and v_type not in ('note','archive');
  if v_fenced and v_statuses<>array['active']::text[] then
    raise exception 'lifecycle_status_requires_history' using errcode='22023';
  end if;
  v_filter_digest:=encode(sha256(convert_to(jsonb_build_object(
    'user_id',p_user_id,'level',v_level,'project_id',v_effective_project_id,'record_type',v_type,
    'include_history',v_include_history,'lifecycle_status',v_statuses)::text,'UTF8')),'hex');
  if v_cursor is not null and v_cursor->>'f' is distinct from v_filter_digest then
    raise exception 'cursor_filter_mismatch' using errcode='22023';
  end if;

  -- `readable` is the position of every row this caller may read under the filter: authorization, level, type,
  -- status and the currentness fence, with no cursor and no LIMIT. total_count counts it; the page is cut from it
  -- afterwards, and only the page's rows are read in full.
  with readable as materialized (
    select candidate.* from (
      select r.id,r.priority,r.updated_at,case when v_fenced
               then clued_private.record_currentness_fence(p_user_id,r.id,p_authorized_scopes) end as fence_value
        from public.clued_records_v2 r
       where r.user_id=p_user_id
         and (p_authorized_scopes is null or exists (
           select 1 from public.clued_memories authorized_source
            where authorized_source.id=r.id and authorized_source.user_id=p_user_id
              and coalesce(authorized_source.canonical_scope,case when authorized_source.project_id is not null then 'project:'||authorized_source.project_id::text else authorized_source.scope end)=any(p_authorized_scopes)
         ))
         and (
           (v_level='global' and r.effective_project_id is null)
           or (v_level='project' and r.effective_project_id=v_effective_project_id)
         )
         and (case when v_type='archive' then r.status='archived' else r.record_type=v_type and (v_include_history or r.status<>'archived') end)
         -- A row written before lifecycle_status existed has only the old status column.
         and (v_statuses is null or exists (
           select 1 from public.clued_memories status_source
            where status_source.id=r.id and status_source.user_id=p_user_id
              and coalesce(status_source.lifecycle_status,case status_source.status
                    when 'done' then 'completed' when 'cancelled' then 'cancelled'
                    when 'archived' then 'archived' when 'superseded' then 'superseded'
                    when 'revoked' then 'revoked' else 'active' end)=any(v_statuses)
         ))
    ) candidate
    where not v_fenced or candidate.fence_value='CURRENT'
  ), page_positions as (
    select readable.* from readable
     where v_cursor is null
        or readable.priority<v_after_priority
        or (readable.priority=v_after_priority and (
             readable.updated_at<v_after_updated_at
             or (readable.updated_at=v_after_updated_at and readable.id>v_after_id)))
     order by readable.priority desc,readable.updated_at desc,readable.id limit v_limit+1
  )
  select (select count(*)::integer from readable),
         (select coalesce(jsonb_agg(to_jsonb(record_row)||jsonb_build_object(
             'record_currentness',currentness.value,'projection_currentness',currentness.value,
             'authoritative',not v_include_history and v_type in ('state','task','decision')
               and currentness.value='CURRENT')
             order by record_row.priority desc,record_row.updated_at desc,record_row.id),'[]'::jsonb)
            from page_positions page_position
            join public.clued_records_v2 record_row
              on record_row.user_id=p_user_id and record_row.id=page_position.id
            cross join lateral (select coalesce(page_position.fence_value,
              clued_private.record_currentness_fence(p_user_id,record_row.id,p_authorized_scopes)) as value) currentness)
    into v_total,v_rows;
  -- One row beyond the page says another page exists; the cursor is the position of the last row returned.
  if jsonb_array_length(v_rows)>v_limit then
    v_rows:=v_rows-v_limit;
    v_last:=v_rows->(v_limit-1);
    v_next_cursor:=rtrim(translate(encode(convert_to(jsonb_build_object(
      'f',v_filter_digest,'p',v_last->'priority','u',v_last->'updated_at','i',v_last->'id')::text,'UTF8'),'base64'),
      E'+/\n','-_'),'=');
  end if;
  return jsonb_build_object('status','ok','level',v_level,'record_type',v_type,'project_id',v_effective_project_id,
    'records',v_rows,'page',jsonb_build_object('next_cursor',v_next_cursor,'total_count',v_total));
end $$;
revoke all on function clued_private.record_list_core_before_projection_envelope(uuid,jsonb,text[])
  from public,anon,authenticated,service_role;
