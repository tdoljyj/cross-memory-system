-- Work Claim Release Reminders v1: detect "claimed but not released" work
-- proactively and remind the holder. For every live claim of the user in one
-- scope, independent reasons are computed:
--   lease_expired_not_released  the lease already passed and the claim was
--                               not released;
--   lease_expiring_soon         the lease expires within 15 minutes;
--   done_not_released           a PR bound to the same Task is merged/closed.
--                               The automatic release of 20261118212900 only
--                               fires on adopt/merge with a merge SHA, so
--                               manual closes, non-CI closes and evidence gaps
--                               can leave a finished Task with a live claim.
-- Each flagged claim gets one reminder in the holder's claim-addressed inbox
-- (same delivery path as work_claim_pr_end_notify_v1), and the flagged list is
-- folded into session resume and checkpoint results as unreleased_work_claims,
-- so a compliant Agent sees it before spending anything.
-- Depends on 20261001060000 (work claims) and 20261118212900 (agent messages).
-- Adds objects; the two body patches follow the 20261227010000 anchor pattern.

set local lock_timeout='5s';

create function whimwren_private.work_claim_release_reminder_notify_v1(
  b public.whimwren_agent_bindings,c whimwren_private.work_claims_v1,p_reasons text[])
returns void language plpgsql volatile security definer set search_path='' as $$
declare message uuid:=extensions.gen_random_uuid(); receipt uuid; body text;
  idem text:='release-reminder:'||c.claim_id::text||':'||array_to_string(p_reasons,',');
  at timestamptz:=pg_catalog.clock_timestamp();
  refs text[]:=array['claim:'||c.claim_id::text,'task:'||c.task_id::text];
begin
  perform whimwren_private.agent_message_lock(c.user_id);
  if not whimwren_private.agent_messages_enabled_v1(c.user_id) then return; end if;
  if exists(select 1 from whimwren_private.agent_messages_v1 m where m.user_id=c.user_id
      and m.sender_binding_id=b.id and m.idempotency_key=idem) then return; end if;
  body:=format('认领 %s（Task %s）仍未释放：%s。请说明原因，或调用 whimwren_work_release 释放。',
    c.claim_id,c.task_id,array_to_string(p_reasons,'、'));
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(c.user_id,b.id,c.context_key,'agent_message_send','agent_message',message::text,1,
    jsonb_build_object('receipt_kind','AGENT_MESSAGE_SENT','message_id',message,'thread_id',message,'kind','info',
      'to_claim_id',c.claim_id,'to_binding_id',c.holder_binding_id,'to_session_ref',c.holder_session_ref,
      'refs',to_jsonb(refs),'source','work_claim_release_reminder','subject_chars',char_length('认领释放提醒'),'body_chars',char_length(body)))
  returning id into receipt;
  insert into whimwren_private.agent_messages_v1(message_id,user_id,context_key,thread_id,kind,sender_binding_id,
    to_claim_id,to_binding_id,to_session_ref,subject,body,refs,idempotency_key,request_hash,created_at,expires_at,receipt_id)
  values(message,c.user_id,c.context_key,message,'info',b.id,c.claim_id,c.holder_binding_id,c.holder_session_ref,
    '认领释放提醒',body,refs,idem,encode(extensions.digest(body,'sha256'),'hex'),at,
    at+make_interval(secs=>(whimwren_private.agent_message_profile_v1()->>'retention_seconds')::integer),receipt);
end $$;

create function whimwren_private.work_claim_release_reminders_v1(
  p_user uuid,p_scope text,p_sender public.whimwren_agent_bindings)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare c whimwren_private.work_claims_v1; v_flagged jsonb:='[]'::jsonb;
  v_now timestamptz:=pg_catalog.clock_timestamp(); v_reasons text[];
begin
  for c in select * from whimwren_private.work_claims_v1 w
      where w.user_id=p_user and w.context_key=p_scope and w.status in ('ACTIVE','DRAINING')
      order by w.expires_at,w.claim_id loop
    v_reasons:='{}'::text[];
    if c.status='ACTIVE' then
      if c.expires_at<=v_now then v_reasons:=array_append(v_reasons,'lease_expired_not_released');
      elsif c.expires_at<=v_now+make_interval(mins=>15) then v_reasons:=array_append(v_reasons,'lease_expiring_soon');
      end if;
    end if;
    if exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 b
        where b.user_id=p_user and b.task_id=c.task_id and b.status in ('merged','closed')) then
      v_reasons:=array_append(v_reasons,'done_not_released');
    end if;
    if array_length(v_reasons,1)>0 then
      v_flagged:=v_flagged||jsonb_build_object('claim_id',c.claim_id,'task_id',c.task_id,'status',c.status,
        'lease_expires_at',to_char(c.expires_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'reasons',to_jsonb(v_reasons));
      begin
        perform whimwren_private.work_claim_release_reminder_notify_v1(p_sender,c,v_reasons);
      exception when others then
        raise warning 'work_claim_release_reminder_notification_skipped: % %',sqlstate,sqlerrm;
      end;
    end if;
  end loop;
  return v_flagged;
end $$;

-- Fold the flagged list into the two session reads. Scope comes from the
-- resolved checkpoint result (context_key) or the resume input (scope).
create function whimwren_private.work_claim_session_unreleased_v1(p_token_hash text,p_resolved jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_scope text; v_binding public.whimwren_agent_bindings%rowtype;
begin
  v_scope:=coalesce(nullif(btrim(coalesce(p_resolved->>'context_key',p_resolved->>'scope')),''),'global');
  v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:read',v_scope);
  return whimwren_private.work_claim_release_reminders_v1(v_binding.user_id,v_scope,v_binding);
end $$;

do $migration$
declare
  patches text[][]:=array[
    array['public.whimwren_work_claims_active_v1(text,jsonb)',
$a$    'active_work_claims',v_claims,'tasks_left_open',whimwren_private.tasks_left_open_v1(v_binding.user_id,v_scope),$a$,
$r$    'active_work_claims',v_claims,'tasks_left_open',whimwren_private.tasks_left_open_v1(v_binding.user_id,v_scope),
    'unreleased_work_claims',whimwren_private.work_claim_session_unreleased_v1(p_token_hash,p_input),$r$],
    array['public.whimwren_work_claims_active_v1(text,jsonb)',
$a$    'active_work_claims',v_claims,
$a$,
$r$    'active_work_claims',v_claims,
    'unreleased_work_claims',whimwren_private.work_claim_session_unreleased_v1(p_token_hash,p_input),$r$],
    array['public.whimwren_mcp_commit_checkpoint(text,jsonb)',
$a$begin
  return whimwren_private.whimwren_mcp_commit_checkpoint_explicit_context(
    p_token_hash,
    whimwren_private.session_context_input(p_token_hash, 'context:write', p_input));
end;$a$,
$r$declare v_result jsonb;
begin
  v_result:=whimwren_private.whimwren_mcp_commit_checkpoint_explicit_context(
    p_token_hash,
    whimwren_private.session_context_input(p_token_hash, 'context:write', p_input));
  begin
    v_result:=v_result||jsonb_build_object('unreleased_work_claims',
      whimwren_private.work_claim_session_unreleased_v1(p_token_hash,v_result));
  exception when others then null;
  end;
  return v_result;
end;$r$]
  ];
  body text; i integer;
begin
  for i in 1..array_length(patches,1) loop
    -- Some production bodies carry CRLF line breaks; the anchors are LF.
    body:=replace(pg_get_functiondef(patches[i][1]::regprocedure),E'\r\n',E'\n');
    if length(body)-length(replace(body,patches[i][2],''))=0 then
      -- No match for this alternative; skip it.
      null;
    elsif length(body)-length(replace(body,patches[i][2],''))<>length(patches[i][2]) then
      raise exception 'work_claim_release_reminders_anchor_mismatch: % %',i,patches[i][1];
    else
      execute replace(body,patches[i][2],patches[i][3]);
    end if;
  end loop;
end $migration$;

revoke all on function whimwren_private.work_claim_release_reminder_notify_v1(
    public.whimwren_agent_bindings,whimwren_private.work_claims_v1,text[]),
  whimwren_private.work_claim_release_reminders_v1(uuid,text,public.whimwren_agent_bindings),
  whimwren_private.work_claim_session_unreleased_v1(text,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

notify pgrst,'reload schema';
