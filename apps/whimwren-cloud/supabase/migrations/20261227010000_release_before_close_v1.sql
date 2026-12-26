-- c9b20c37, c214ea7b (Decision 0fa0ae92): release first, then close the Task.
-- 1. Closing a Task is refused while it has an unexpired claim or a pull request the CI saw open; the answer lists all
--    of them. Only the Owner's own cancellation closes it at once. A close that goes through lists what is still open.
-- 2. A claim of a closed Task gets no renewal and no new head authorization.
-- 3. The claims read of a resume names Tasks that were claimed, have no live claim and are still open.
-- No table, record or claim is changed. Bodies are patched at exact anchors, so a drifted body stops the migration.
set local lock_timeout='5s';

-- What is still open of the Task this close names: unexpired claims by the clock, whatever their stored status, and pull
-- requests not known to have ended. refuse is false when only pull requests remain that the CI never saw ('unknown'): a
-- mistyped number has no end to wait for. Null when nothing is open, or when the request is not for an active Task in
-- the scope it names: the mutation core answers those.
create function whimwren_private.task_close_open_work_v1(p_user_id uuid,p_input jsonb)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_task uuid; v_claims jsonb; v_prs jsonb; v_seen boolean;
begin
  if coalesce(p_input->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return null; end if;
  select m.id into v_task from public.whimwren_memories m
    where m.user_id=p_user_id and m.id=(p_input->>'id')::uuid and m.record_type='task'
      and m.record_schema_version is not null and m.lifecycle_status='active'
      and m.canonical_scope=p_input->>'scope';
  if not found then return null; end if;
  select coalesce(jsonb_agg(jsonb_build_object('claim_id',w.claim_id,'expires_at',w.expires_at,
      'holder_label',w.holder_label,'holder_session_title',w.holder_session_title) order by w.expires_at,w.claim_id),'[]'::jsonb)
    into v_claims from whimwren_private.work_claims_v1 w
    where w.user_id=p_user_id and w.task_id=v_task and w.status in ('ACTIVE','DRAINING')
      and w.expires_at>pg_catalog.clock_timestamp();
  select coalesce(jsonb_agg(t.repo_id||'#'||t.pr_number::text order by t.repo_id,t.pr_number),'[]'::jsonb),
      coalesce(bool_or(t.status='active'),false)
    into v_prs,v_seen from whimwren_private.work_claim_pr_task_bindings_v1 t
    where t.user_id=p_user_id and t.task_id=v_task and whimwren_private.work_claim_pr_binding_open_v1(t.status);
  if v_claims='[]'::jsonb and v_prs='[]'::jsonb then return null; end if;
  return jsonb_build_object('claims',v_claims,'open_prs',v_prs,'refuse',v_claims<>'[]'::jsonb or v_seen);
end $$;
revoke all on function whimwren_private.task_close_open_work_v1(uuid,jsonb) from public,anon,authenticated,service_role;

-- Tasks of one scope that were claimed, have no live claim, are still open and were not updated for 7 days.
create function whimwren_private.tasks_left_open_v1(p_user_id uuid,p_scope text)
returns jsonb language sql stable security definer set search_path='' as $$
  with left_open as (
    select m.id,m.title,m.version,m.updated_at,count(*) over() total
    from public.whimwren_memories m
    where m.user_id=p_user_id and m.canonical_scope=p_scope and m.record_type='task'
      and m.record_schema_version is not null and m.lifecycle_status='active'
      and m.updated_at<pg_catalog.clock_timestamp()-interval '7 days'
      and exists(select 1 from whimwren_private.work_claims_v1 w where w.user_id=m.user_id and w.task_id=m.id)
      and not exists(select 1 from whimwren_private.work_claims_v1 w where w.user_id=m.user_id and w.task_id=m.id
        and w.status in ('ACTIVE','DRAINING') and w.expires_at>pg_catalog.clock_timestamp())
    order by m.updated_at,m.id limit 5)
  select case when count(*)>0 then jsonb_build_object('total_count',max(o.total),
    'tasks',jsonb_agg(jsonb_build_object('id',o.id,'title',o.title,'version',o.version,'updated_at',o.updated_at,
      'open_prs',(select coalesce(jsonb_agg(t.repo_id||'#'||t.pr_number::text order by t.repo_id,t.pr_number),'[]'::jsonb)
        from whimwren_private.work_claim_pr_task_bindings_v1 t where t.user_id=p_user_id and t.task_id=o.id
          and whimwren_private.work_claim_pr_binding_open_v1(t.status))) order by o.updated_at,o.id),
    'next_step','Check whether each is done. Done: close it with the evidence. Not done: update it with what is left; it is then not listed for 7 days.')
    end from left_open o
$$;
revoke all on function whimwren_private.tasks_left_open_v1(uuid,text) from public,anon,authenticated,service_role;

do $migration$
declare
  -- function, anchor, replacement
  patches text[][]:=array[
    array['whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)',
$a$declare v_result jsonb;
begin$a$,
$r$declare v_result jsonb; v_open jsonb;
begin$r$],
    array['whimwren_private.record_mutation_with_terminal_guard(uuid,uuid,jsonb,text)',
$a$  v_result:=whimwren_private.record_mutation_core(
    p_user_id,p_binding_id,p_input,p_received_payload_hash);
$a$,
$r$  -- Every claim takes the lock above first, so no claim appears between this read and the close. Refused before the
  -- receipt, so the same idempotency key can be sent again.
  if p_input->>'operation'='close' then
    v_open:=whimwren_private.task_close_open_work_v1(p_user_id,p_input);
    if v_open->'refuse'='true'::jsonb and not (coalesce(p_input->>'lifecycle_status','')='cancelled'
        and coalesce(p_input->>'authority','')='user_explicit') then
      return jsonb_build_object('status','rejected','error_code','task_close_open_work')||(v_open-'refuse')
        ||jsonb_build_object('next_step','The Task was not closed. Claim: release it if it is yours; otherwise write to its holder or wait until expires_at. Pull request: wait until it ends; if it is dropped, its claim holder closes it, or you do when nobody holds it. Then send this close again.');
    end if;
  end if;
  v_result:=whimwren_private.record_mutation_core(
    p_user_id,p_binding_id,p_input,p_received_payload_hash);
  if v_open is not null and v_result->>'status'='committed' then
    v_result:=v_result||jsonb_build_object('still_open',(v_open-'refuse')||jsonb_build_object('next_step',
      'The Task is closed. Close the pull requests that are really still open; their claims are then released. A claim without a pull request ends when its holder releases it or at expires_at.'));
  end if;
$r$],
    array['whimwren_private.work_claim_renew_before_delivery_v1(text,jsonb)',
$a$begin
  if p_input->>'action'='authorize_head' then$a$,
$r$begin
  if not (p_input ? 'action') or p_input->>'action'='authorize_head' then
    b:=whimwren_private.resolve_binding(p_token_hash,'context:write',coalesce(p_input->>'scope','global'));
    perform whimwren_private.work_claim_lock(b.user_id);
    if coalesce(p_input->>'claim_id','') ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
      select w.* into c from whimwren_private.work_claims_v1 w
        join public.whimwren_memories m on m.user_id=w.user_id and m.id=w.task_id
        where w.user_id=b.user_id and w.claim_id=(p_input->>'claim_id')::uuid
          and w.context_key=coalesce(p_input->>'scope','global') and w.status='ACTIVE'
          and w.expires_at>pg_catalog.clock_timestamp() and m.lifecycle_status<>'active';
      -- Anyone else keeps the answer about the holder or the key.
      if found and whimwren_private.work_claim_lease_access_v1(c,b.id,p_input) in ('holder','key') then
        return whimwren_private.work_claim_reject_log_v1(b,c.context_key,c.task_id,c.claim_id,
          'work_claim_renew','work_claim_task_closed',jsonb_build_object('task_id',c.task_id,
            'open_prs',whimwren_private.work_claim_open_prs_v1(c),
            'next_step','The Task is closed. Stop this work, close its open pull requests, then release this claim.'));
      end if;
    end if;
  end if;
  if p_input->>'action'='authorize_head' then$r$],
    array['public.whimwren_work_claims_active_v1(text,jsonb)',
$a$    'active_work_claims',v_claims,$a$,
$r$    'active_work_claims',v_claims,'tasks_left_open',whimwren_private.tasks_left_open_v1(v_binding.user_id,v_scope),$r$]
  ];
  body text; i integer;
begin
  for i in 1..array_length(patches,1) loop
    -- Some production bodies carry CRLF line breaks; the anchors are LF.
    body:=replace(pg_get_functiondef(patches[i][1]::regprocedure),E'\r\n',E'\n');
    if length(body)-length(replace(body,patches[i][2],''))<>length(patches[i][2]) then
      raise exception 'release_before_close_anchor_mismatch: % %',i,patches[i][1];
    end if;
    execute replace(body,patches[i][2],patches[i][3]);
  end loop;
end $migration$;
