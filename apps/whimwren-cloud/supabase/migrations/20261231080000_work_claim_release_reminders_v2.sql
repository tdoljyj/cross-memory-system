-- Work Claim Release Reminders v2 (task 2f860ac8): close the gaps the
-- independent review of proposal a9686107 v2 named in v1
-- (20261229200000):
--   task_closed_not_released  H1: the Task is completed/cancelled and the
--                             claim is still live (Owner cancellation etc).
--   done_not_released         H2 hard: a PR bound to the Task merged.
--   pr_closed_not_released    H2 soft: a PR bound to the Task closed
--                             unmerged; no longer reported as done.
-- The folded list now carries only the resuming Binding's own claims
-- (other holders get their inbox reminder and the claims page, not a
-- mention in someone else's resume). Inbox dedupe no longer keys on the
-- sender, so different Agents resuming do not each re-send; the
-- idempotency key carries a day bucket so an ignored hard signal
-- re-reminds at most once a day. Signatures are unchanged; the resume
-- and checkpoint folds from v1 keep working. The key-confirmation
-- exclusions from 20261230100000 are preserved: an unconfirmed hold is
-- never flagged, and a just-confirmed short lease does not count as
-- expiring soon.

set local lock_timeout='5s';

create or replace function whimwren_private.work_claim_release_reminder_notify_v1(
  b public.whimwren_agent_bindings,c whimwren_private.work_claims_v1,p_reasons text[])
returns void language plpgsql volatile security definer set search_path='' as $$
declare message uuid:=extensions.gen_random_uuid(); receipt uuid; body text;
  idem text:='release-reminder:'||c.claim_id::text||':'||array_to_string(p_reasons,',')
    ||':'||to_char(pg_catalog.clock_timestamp() at time zone 'UTC','YYYYMMDD');
  at timestamptz:=pg_catalog.clock_timestamp();
  refs text[]:=array['claim:'||c.claim_id::text,'task:'||c.task_id::text];
begin
  perform whimwren_private.agent_message_lock(c.user_id);
  if not whimwren_private.agent_messages_enabled_v1(c.user_id) then return; end if;
  -- Sender-independent dedupe: the unique index is per sender, so check
  -- across senders under the per-user message lock taken above.
  if exists(select 1 from whimwren_private.agent_messages_v1 m where m.user_id=c.user_id
      and m.idempotency_key=idem) then return; end if;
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

create or replace function whimwren_private.work_claim_release_reminders_v1(
  p_user uuid,p_scope text,p_sender public.whimwren_agent_bindings)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare c whimwren_private.work_claims_v1; v_flagged jsonb:='[]'::jsonb;
  v_now timestamptz:=pg_catalog.clock_timestamp(); v_reasons text[];
  v_title text; v_hard boolean;
begin
  for c in select * from whimwren_private.work_claims_v1 w
      where w.user_id=p_user and w.context_key=p_scope and w.status in ('ACTIVE','DRAINING')
        and not whimwren_private.work_claim_hold_v1(w)
      order by w.expires_at,w.claim_id loop
    v_reasons:='{}'::text[];
    if c.status='ACTIVE' then
      if c.expires_at<=v_now then v_reasons:=array_append(v_reasons,'lease_expired_not_released');
      elsif c.expires_at<=v_now+make_interval(mins=>15)
        and not (c.confirmed_at is not null and c.renewals=0 and c.confirm_lease_seconds<1800) then v_reasons:=array_append(v_reasons,'lease_expiring_soon');
      end if;
    end if;
    select m.title into v_title from public.whimwren_memories m
      where m.user_id=p_user and m.id=c.task_id;
    if exists(select 1 from public.whimwren_memories m
        where m.user_id=p_user and m.id=c.task_id and m.record_type='task'
          and m.lifecycle_status in ('completed','cancelled')) then
      v_reasons:=array_append(v_reasons,'task_closed_not_released');
    end if;
    if exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 b
        where b.user_id=p_user and b.task_id=c.task_id and b.status='merged') then
      v_reasons:=array_append(v_reasons,'done_not_released');
    elsif exists(select 1 from whimwren_private.work_claim_pr_task_bindings_v1 b
        where b.user_id=p_user and b.task_id=c.task_id and b.status='closed') then
      v_reasons:=array_append(v_reasons,'pr_closed_not_released');
    end if;
    if array_length(v_reasons,1)>0 then
      begin
        perform whimwren_private.work_claim_release_reminder_notify_v1(p_sender,c,v_reasons);
      exception when others then
        raise warning 'work_claim_release_reminder_notification_skipped: % %',sqlstate,sqlerrm;
      end;
      -- Only the caller's own Binding is listed back; other holders are
      -- reminded through their inbox, not named in this resume.
      if c.holder_binding_id=p_sender.id then
        v_hard:=v_reasons && array['task_closed_not_released','done_not_released','lease_expired_not_released'];
        v_flagged:=v_flagged||jsonb_build_object('claim_id',c.claim_id,'task_id',c.task_id,
          'task_title',v_title,'holder_label',c.holder_label,'status',c.status,
          'severity',case when v_hard then 'hard' else 'soft' end,
          'lease_expires_at',to_char(c.expires_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'reasons',to_jsonb(v_reasons));
      end if;
    end if;
  end loop;
  -- Hard signals first, then earliest expiry; cap the folded list at 5.
  select coalesce(jsonb_agg(x order by (x->>'severity'='hard') desc,x->>'lease_expires_at',x->>'claim_id'),'[]'::jsonb)
    into v_flagged
    from (select value x from jsonb_array_elements(v_flagged)
          order by (value->>'severity'='hard') desc,value->>'lease_expires_at',value->>'claim_id'
          limit 5) s;
  return v_flagged;
end $$;

revoke all on function whimwren_private.work_claim_release_reminder_notify_v1(
    public.whimwren_agent_bindings,whimwren_private.work_claims_v1,text[]),
  whimwren_private.work_claim_release_reminders_v1(uuid,text,public.whimwren_agent_bindings)
  from public,anon,authenticated,service_role,clued_worker_gateway;

notify pgrst,'reload schema';
