-- New task board, step 3 PR C (Task 503ec706, PLAN-503ec706-step3 §3, §6, §12): in a switched project a claim needs the
-- task held first, a close by a connection needs a closure summary and the board_* fields have one shape. With the switch
-- off claims, closes and writes return exactly what they returned before.
--
-- Lock order as in 20261231090000: currentness lock, work claim lock, occupancy rows.
set local lock_timeout='5s';

-- Rewrites an existing function. Each anchor must occur exactly once; CREATE OR REPLACE keeps owner, grants and SET.
create function whimwren_private.step3c_patch_v1(p_function regprocedure,p_anchors text[],p_news text[])
returns void language plpgsql set search_path='' as $$
declare v_def text; v_count integer; i integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef(p_function),E'\r\n',E'\n');
  for i in 1..array_length(p_anchors,1) loop
    v_count:=(length(v_def)-length(replace(v_def,replace(p_anchors[i],E'\r\n',E'\n'),'')))/length(replace(p_anchors[i],E'\r\n',E'\n'));
    if v_count<>1 then raise exception 'step3c: % anchor % (%)',p_function,i,v_count; end if;
    v_def:=replace(v_def,replace(p_anchors[i],E'\r\n',E'\n'),replace(p_news[i],E'\r\n',E'\n'));
  end loop;
  execute v_def;
end $$;

-- Whether the project a task belongs to (after project merges) has switched to the new board.
create function whimwren_private.task_board_switched_v1(p_owner uuid,p_task_project uuid) returns boolean
language sql stable set search_path='' as $$
  select p_task_project is not null and whimwren_private.board_live_v1(p_owner,coalesce(
    (select v.effective_project_id from public.whimwren_project_resolution_v2 v
      where v.user_id=p_owner and v.source_project_id=p_task_project),p_task_project))
$$;

-- An old task row has no lifecycle_status: read it the way the board does.
create function whimwren_private.task_lifecycle_v1(p_lifecycle text,p_status text) returns text
language sql immutable set search_path='' as $$
  select coalesce(p_lifecycle,case p_status when 'done' then 'completed' when 'cancelled' then 'cancelled'
    when 'archived' then 'archived' when 'superseded' then 'superseded' when 'revoked' then 'revoked' else 'active' end)
$$;

-- Claim and takeover: a paused task is not claimed; any other one only by the session that holds it, except in an
-- Owner's open race. Before any rate token or grant use.
select whimwren_private.step3c_patch_v1(
  'whimwren_private.work_claim_issue(public.whimwren_agent_bindings,jsonb,public.whimwren_memories,whimwren_private.work_claims_v1,text)',
  array[$a$  -- Continuation (Decision 754dff5d): a new claim$a$],
  array[$r$  if whimwren_private.task_board_switched_v1(p_binding.user_id,p_task.project_id) then
    if jsonb_typeof(p_task.type_fields->'board_pause')='object' then
      return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,'work_claim_task_paused',
        jsonb_build_object('task_id',p_task.id,'next_step','The Owner paused this task: take another one.'));
    end if;
    if v_race.task_id is null and not exists(select 1
        from whimwren_private.task_occupancies_live_v1(p_binding.user_id) o
        where o.task_id=p_task.id and o.binding_id=p_binding.id and o.session_ref=v_session) then
      return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,'work_claim_occupancy_required',
        jsonb_strip_nulls(jsonb_build_object('task_id',p_task.id,'requester_session_ref',v_session,
          'holder',(select jsonb_strip_nulls(jsonb_build_object('label',o.holder_label,
              'session_title',o.holder_session_title,'expires_at',o.expires_at))
            from whimwren_private.task_occupancies_live_v1(p_binding.user_id) o where o.task_id=p_task.id limit 1),
          'next_step','Hold the task first: call whimwren_work_next with this task_id and your holder_session_ref as session_ref, then claim.')));
    end if;
  end if;

  -- Continuation (Decision 754dff5d): a new claim$r$]);

-- What a write to a task must satisfy in a switched project: the board_* fields have one shape, only the Owner pauses
-- and unpauses, and a connection that closes a task says why. Null when nothing is wrong.
create function whimwren_private.task_board_write_check_v1(p_user_id uuid,p_binding_id uuid,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_task public.whimwren_memories; v_scope_project uuid; v_fields jsonb; v_new jsonb; v_old_pause jsonb;
  v_new_pause jsonb; v_bad text[]:='{}';
begin
  if coalesce(p_input->>'scope','') ~* '^project:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    v_scope_project:=substr(p_input->>'scope',9)::uuid;
  end if;
  if p_input->>'operation'='create' then
    if p_input->>'record_type' is distinct from 'task'
      or not whimwren_private.task_board_switched_v1(p_user_id,v_scope_project) then return null; end if;
  else
    if coalesce(p_input->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return null; end if;
    select m.* into v_task from public.whimwren_memories m
      where m.id=(p_input->>'id')::uuid and m.user_id=p_user_id and m.record_type='task';
    if v_task.id is null or not (whimwren_private.task_board_switched_v1(p_user_id,v_task.project_id)
      or (p_input->>'operation'='reclassify_scope'
        and whimwren_private.task_board_switched_v1(p_user_id,v_scope_project))) then return null; end if;
  end if;

  -- The same request again gets its first answer, whatever the switch says since.
  if exists(select 1 from public.whimwren_audit_receipts r where r.user_id=p_user_id and r.operation_family='record_mutation'
      and r.idempotency_key=btrim(coalesce(p_input->>'idempotency_key','')) and r.owns_idempotency_key) then return null; end if;

  v_fields:=p_input->'mutation'->'type_fields';
  if jsonb_typeof(v_fields)='object' then
    if jsonb_typeof(v_fields->'board_level')<>'null'
      and (v_fields->>'board_level') not in ('P0','P1','P2','P3') then v_bad:=v_bad||'board_level'::text; end if;
    if jsonb_typeof(v_fields->'board_lane')<>'null'
      and (v_fields->>'board_lane') not in ('queue','later','tool') then v_bad:=v_bad||'board_lane'::text; end if;
    v_new:=v_fields->'board_pause';
    if jsonb_typeof(v_new)<>'null' then
      if jsonb_typeof(v_new)<>'object' then v_bad:=v_bad||'board_pause'::text;
      elsif jsonb_typeof(v_new->'note') is distinct from 'string' or v_new->>'note' ~ '^\s*$'
        or v_new-'note'<>'{}'::jsonb then v_bad:=v_bad||'board_pause'::text; end if;
    end if;
    v_new:=v_fields->'board_waiting';
    if jsonb_typeof(v_new)<>'null' then
      if jsonb_typeof(v_new)<>'object' then v_bad:=v_bad||'board_waiting'::text;
      elsif jsonb_typeof(v_new->'note') is distinct from 'string' or v_new->>'note' ~ '^\s*$'
        or coalesce(v_new->>'on','') not in ('owner','external')
        or v_new-'note'-'on'<>'{}'::jsonb then v_bad:=v_bad||'board_waiting'::text; end if;
    end if;
    v_new:=v_fields->'board_progress';
    if jsonb_typeof(v_new)<>'null' and (jsonb_typeof(v_new)<>'string' or v_fields->>'board_progress' ~ '^\s*$')
      then v_bad:=v_bad||'board_progress'::text; end if;
  end if;
  if cardinality(v_bad)>0 then
    return jsonb_build_object('status','rejected','error_code','board_field_invalid','fields',to_jsonb(v_bad),
      'next_step','board_level is P0, P1, P2 or P3; board_lane is queue, later or tool; board_pause is {"note": text}; board_waiting is {"on": "owner" or "external", "note": text}; board_progress is text. Send null to remove a field.');
  end if;

  -- The pause the write would leave behind, worked out the way the write core merges type_fields.
  v_old_pause:=nullif(v_task.type_fields->'board_pause','null'::jsonb);
  v_new_pause:=case
    when not coalesce(p_input->'mutation' ? 'type_fields',false) then v_old_pause
    when p_input->>'field_mode'='replace' or v_fields ? 'board_pause' then nullif(v_fields->'board_pause','null'::jsonb)
    else v_old_pause end;
  if v_new_pause is distinct from v_old_pause and coalesce(p_input->>'authority','')<>'user_explicit' then
    return jsonb_build_object('status','rejected','error_code','board_pause_owner_only',
      'next_step','Only the Owner pauses or unpauses a task: nothing was written.');
  end if;

  if p_input->>'operation'='close' and p_binding_id is not null
    and coalesce(p_input->'mutation'->>'closure_summary','') ~ '^\s*$'
    and not (coalesce(p_input->>'lifecycle_status','')='cancelled'
      and coalesce(p_input->>'authority','')='user_explicit') then
    return jsonb_build_object('status','rejected','error_code','task_close_summary_required',
      'next_step','The Task was not closed: send the close again with mutation.closure_summary saying what was done.');
  end if;
  return null;
end $$;

select whimwren_private.step3c_patch_v1(
  'whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)',
  array[$a$  v_notice:=whimwren_private.decision_notice_record_check_v1(p_user_id,p_binding_id,p_input);$a$],
  array[$r$  v_notice:=whimwren_private.task_board_write_check_v1(p_user_id,p_binding_id,p_input);
  if v_notice is not null then return v_notice; end if;
  v_notice:=whimwren_private.decision_notice_record_check_v1(p_user_id,p_binding_id,p_input);$r$]);

-- §12 (a), (j): a number CI never reported ('unknown') counts as a pull request only while the task is held or claimed;
-- the kind is worked out only for a switched project.
select whimwren_private.step3c_patch_v1('whimwren_private.board_states_v1(uuid,uuid,text)',
  array[
    $a$      and (w.live or p.status<>'unknown' or exists(select 1 from live l where l.task_id=p.task_id))$a$,
    $a$    case when exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 x where x.user_id=p_owner
          and x.task_id=t.id and whimwren_private.work_claim_pr_binding_open_v1(x.status)) then 'fix_pr'$a$],
  array[
    $r$      and (p.status<>'unknown' or exists(select 1 from live l where l.task_id=p.task_id))$r$,
    $r$    case when not w.live then null
      when p.task_id is not null then 'fix_pr'$r$]);

select whimwren_private.step3c_patch_v1(
  'whimwren_private.work_next_answer_v1(whimwren_private.task_occupancies_v1,text,text)',
  array[$a$      and (whimwren_private.work_claim_pr_binding_open_v1(x.status) or x.status='merged');$a$],
  array[$r$      and ((whimwren_private.work_claim_pr_binding_open_v1(x.status)
        and (x.status<>'unknown' or p_occupancy.kind='fix_pr')) or x.status='merged');$r$]);

select whimwren_private.step3c_patch_v1(
  'whimwren_private.work_next_v1(public.whimwren_agent_bindings,uuid,jsonb,text)',
  array[
    -- §12 (c)
    $a$coalesce(m.lifecycle_status,m.status)<>'active') then$a$,
    -- §12 (i): an occupancy of a task since moved to another project is ended, not handed back.
    $a$      if v_other.binding_id=p_binding.id and v_other.session_ref=v_session then
        return whimwren_private.work_next_answer_v1(v_other,'assigned',p_token_hash);
      end if;
      if not v_owner_named then$a$,
    -- §12 (b): each occupancy by the state of its own project; a fix_pr one is in progress while its PR is open.
    $a$    if (select count(*) from whimwren_private.task_occupancies_v1 o
        left join whimwren_private.board_states_v1(v_user,p_project,v_session) s on s.id=o.task_id
        where o.user_id=v_user and o.binding_id=p_binding.id and o.session_ref=v_session and o.ended_at is null
          and o.confirmed_at is not null and (o.project_id<>p_project or s.state='in_progress'))<3 then$a$],
  array[
    $r$whimwren_private.task_lifecycle_v1(m.lifecycle_status,m.status)<>'active') then$r$,
    $r$      if v_other.binding_id=p_binding.id and v_other.session_ref=v_session then
        if v_other.project_id=p_project then
          return whimwren_private.work_next_answer_v1(v_other,'assigned',p_token_hash);
        end if;
        update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),end_reason='transferred'
          where o.id=v_other.id;
        v_other:=null;
        select s.* into v_task from whimwren_private.board_states_v1(v_user,p_project,v_session) s where s.id=v_named;
      end if;
      if v_other.id is not null and not v_owner_named then$r$,
    $r$    if (with held as materialized (select o.task_id,o.project_id,o.kind
          from whimwren_private.task_occupancies_v1 o
          where o.user_id=v_user and o.binding_id=p_binding.id and o.session_ref=v_session and o.ended_at is null
            and o.confirmed_at is not null),
        stated as materialized (select p.project_id,s.id,s.state from (select distinct h.project_id from held h) p
          cross join lateral whimwren_private.board_states_v1(v_user,p.project_id,v_session) s)
      select count(*) from held h join stated s on s.project_id=h.project_id and s.id=h.task_id
        where s.state='in_progress' or (s.state='merging' and (h.kind='fix_pr'
          -- Merging only by a number CI has not reported (yet): until it does, nothing proves there is a pull request to
          -- wait for, so it counts as being worked on.
          or not exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 x where x.user_id=v_user
            and x.task_id=h.task_id and x.status<>'unknown'
            and whimwren_private.work_claim_pr_binding_open_v1(x.status)))))<3 then$r$]);

-- §12 (c)
select whimwren_private.step3c_patch_v1('whimwren_private.task_occupancy_task_trigger_v1()',
  array[$a$coalesce(new.lifecycle_status,new.status)<>'active'$a$],
  array[$r$whimwren_private.task_lifecycle_v1(new.lifecycle_status,new.status)<>'active'$r$]);

-- §12 (h): a close that names another project's task is left to the close itself to refuse, saying nothing about who
-- holds it.
select whimwren_private.step3c_patch_v1('whimwren_private.task_close_open_occupancy_v1(uuid,uuid,jsonb,jsonb)',
  array[$a$  if not exists(select 1 from whimwren_private.task_occupancies_v1 o$a$],
  array[$r$  if not exists(select 1 from public.whimwren_memories m where m.id=(p_input->>'id')::uuid and m.user_id=p_user_id
    and m.record_type='task' and m.canonical_scope=p_input->>'scope') then return p_open; end if;
  if not exists(select 1 from whimwren_private.task_occupancies_v1 o$r$]);

-- §12 (d): the constraint index resume gives, read by its own light query: work_next holds the user's lock here, too
-- long for a whole resume. Rules are a help: not being able to read them never stops a task from being taken.
create or replace function whimwren_private.work_next_rules_v1(p_token_hash text,p_project uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  v_key text:='project:'||p_project::text; v_binding public.whimwren_agent_bindings;
  v_global boolean; v_profile boolean; v_constraints jsonb;
begin
  v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:read',v_key);
  v_global:=('*'=any(v_binding.context_keys) or 'global'=any(v_binding.context_keys))
    and (not exists(select 1 from whimwren_private.authorizations_v12 a where a.binding_id=v_binding.id)
      or 'read'=any(whimwren_private.authorization_effective_actions_v13(v_binding.id,'scope','global','canonical')));
  v_profile:=whimwren_private.profile_read_allowed_v1(v_binding.id);
  select coalesce(jsonb_agg(jsonb_build_object(
      'id',m.id,'title',m.title,'scope',m.canonical_scope,'version',m.version,
      'constraint',m.type_fields->'constraint','rationale',m.type_fields->'rationale','content',m.content,
      'updated_at',m.updated_at)
      order by case when m.canonical_scope='global' then 0 else 1 end,m.updated_at desc,m.id),'[]'::jsonb)
    into v_constraints
    from public.whimwren_memories m
    where m.user_id=v_binding.user_id and m.record_schema_version is not null
      and (m.record_type='decision' or (m.canonical_scope='profile' and m.record_type='profile_fact'
        and coalesce(m.type_fields->>'constraint','false')='true')) and m.lifecycle_status='active'
      and whimwren_private.record_currentness_fence(v_binding.user_id,m.id,
        (select whimwren_private.binding_read_scopes_v2(v_binding.user_id,v_binding.id)))='CURRENT'
      and coalesce(m.type_fields->>'constraint','false')='true'
      and (m.canonical_scope=v_key or (m.canonical_scope='global' and v_global)
        or (m.canonical_scope='profile' and v_profile));
  return jsonb_build_object('status','ok','active_constraints',
    whimwren_private.resume_constraints_as_index(v_constraints,'[]'::jsonb));
exception when others then
  return jsonb_build_object('status','unread',
    'next_step','Read the project rules with whimwren_session_resume before starting.');
end $$;

-- §12 (e): renewing on a board read never waits for the user's locks; a busy lock only skips this renewal.
create or replace function whimwren_private.task_occupancy_board_read_v1(p_user_id uuid,p_binding_id uuid,
  p_project uuid,p_input jsonb) returns void language plpgsql volatile security definer set search_path='' as $$
begin
  if jsonb_typeof(p_input->'session_ref') is distinct from 'string'
    or not whimwren_private.board_live_v1(p_user_id,p_project)
    or not exists(select 1 from whimwren_private.task_occupancies_v1 o where o.user_id=p_user_id
      and o.binding_id=p_binding_id and o.session_ref=p_input->>'session_ref' and o.ended_at is null)
  then return; end if;
  begin
    -- The keys of work_claim_lock, in its order.
    if not pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended('whimwren-currentness-user:'||p_user_id::text,0))
      or not pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended('whimwren-work-claim:'||p_user_id::text,0))
    then return; end if;
    perform whimwren_private.task_occupancy_renew_v1(p_user_id,p_binding_id,p_input->>'session_ref',null);
  exception when others then
    raise warning 'task occupancy renewal failed: %',sqlerrm;
  end;
end $$;

-- ... and only after the read accepted its input.
select whimwren_private.step3c_patch_v1('public.whimwren_board_read_v1(text,jsonb)',
  array[$a$  perform whimwren_private.task_occupancy_board_read_v1(b.user_id,b.id,v_project,p_input);
  return whimwren_private.board_read_v1(b.user_id,v_project,p_input-'project_id');$a$],
  array[$r$  declare v_board jsonb;
  begin
    v_board:=whimwren_private.board_read_v1(b.user_id,v_project,p_input-'project_id');
    if v_board->>'status'='ok' then
      perform whimwren_private.task_occupancy_board_read_v1(b.user_id,b.id,v_project,p_input);
    end if;
    return v_board;
  end;$r$]);

drop function whimwren_private.step3c_patch_v1(regprocedure,text[],text[]);
revoke all on function whimwren_private.task_board_switched_v1(uuid,uuid),
  whimwren_private.task_lifecycle_v1(text,text),
  whimwren_private.task_board_write_check_v1(uuid,uuid,jsonb)
  from public,anon,authenticated,service_role;
notify pgrst,'reload schema';
