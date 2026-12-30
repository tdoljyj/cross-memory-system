-- A claim counts only once its session has confirmed that it received the key
-- (Decisions 8895fba2 and aca0ac76; plan v0.5 §2.2, 2.3, 4.1, 7).
--
-- New claim or takeover: the Task is held for a few minutes (hold_seconds). The
-- hold is an ACTIVE claim with a short expires_at, so conflicts, caps and the
-- one-live-claim index work as they are. It can only be confirmed (ack_key with
-- the key) or released. Not confirmed in time, it lapses. A replay of the claim
-- parameters never returns a key again.
--
-- Reconnect, session handover, page handover: the new key is written to
-- work_claim_pending_moves_v1 and works for nothing but ack_key. The holder and
-- its key stay valid until that ack_key moves the claim in one update.
--
-- Everything is behind work_claim_confirm_policy_v1, off by default: with it off
-- each patched function takes the path it takes today. It can be opened for
-- named Bindings first.
--
-- Depends on 20261228120000 (ack_key, shorten_lease), 20261228200000 and
-- 20261229200000 (release guidance and reminders).
set local lock_timeout='5s';
set local check_function_bodies='off';

create table whimwren_private.work_claim_confirm_policy_v1(
  singleton boolean primary key default true check(singleton),
  enabled boolean not null default false,
  binding_ids uuid[] not null default '{}',
  hold_seconds integer not null default 300 check(hold_seconds between 60 and 3600),
  web_seconds integer not null default 1800 check(web_seconds between 60 and 7200),
  max_unconfirmed integer not null default 3 check(max_unconfirmed between 1 and 20),
  cooldown_seconds integer not null default 1800 check(cooldown_seconds between 60 and 86400),
  updated_at timestamptz not null default clock_timestamp());
insert into whimwren_private.work_claim_confirm_policy_v1 default values;
alter table whimwren_private.work_claim_confirm_policy_v1 enable row level security;
revoke all on whimwren_private.work_claim_confirm_policy_v1
  from public, anon, authenticated, service_role, clued_worker_gateway;

-- confirm_by set and confirmed_at null: a hold. All three null: a claim made
-- while the switch was off.
alter table whimwren_private.work_claims_v1 add column confirm_by timestamptz,
  add column confirm_lease_seconds integer, add column confirmed_at timestamptz;
-- The 15 minutes of a handover request start again once, at its first accept.
alter table whimwren_private.work_claim_handover_requests_v1 add column accept_started_at timestamptz;

create table whimwren_private.work_claim_pending_moves_v1(
  claim_id uuid primary key references whimwren_private.work_claims_v1(claim_id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  mode text not null check(mode in ('reconnect','handover','web')),
  key_hash text not null check(key_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  started_epoch bigint not null,
  target_binding_id uuid references public.whimwren_agent_bindings(id) on delete cascade,
  session_ref text, label text, client text, title text,
  progress_ref text, request_id uuid, receipt_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  check((mode='web')=(target_binding_id is null)),
  check((mode='handover')=(request_id is not null)),
  check((mode='reconnect')=(progress_ref is not null)));
alter table whimwren_private.work_claim_pending_moves_v1 enable row level security;
revoke all on whimwren_private.work_claim_pending_moves_v1
  from public, anon, authenticated, service_role, clued_worker_gateway;

create function whimwren_private.work_claim_confirm_on_v1(p_binding uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce((select p.enabled or coalesce(p_binding=any(p.binding_ids),false)
    from whimwren_private.work_claim_confirm_policy_v1 p),false)
$$;

create function whimwren_private.work_claim_hold_v1(c whimwren_private.work_claims_v1) returns boolean
language sql immutable set search_path='' as $$
  select c.confirm_by is not null and c.confirmed_at is null
$$;

-- Is this the key of a move that still waits for its confirmation?
create function whimwren_private.work_claim_pending_key_v1(p_claim uuid,p_key text) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(p_key,'')<>'' and exists(select 1 from whimwren_private.work_claim_pending_moves_v1 m
    where m.claim_id=p_claim and m.expires_at>pg_catalog.clock_timestamp()
      and m.key_hash=whimwren_private.work_claim_lease_key_hash_v1(p_key))
$$;

-- What a claim view adds. Nothing at all while the switch is off for its holder.
create function whimwren_private.work_claim_confirm_view_v1(c whimwren_private.work_claims_v1) returns jsonb
language sql stable security definer set search_path='' as $$
  select case when not whimwren_private.work_claim_confirm_on_v1(c.holder_binding_id) then '{}'::jsonb else
    jsonb_build_object('confirmed',not whimwren_private.work_claim_hold_v1(c))
    ||case when whimwren_private.work_claim_hold_v1(c)
      then jsonb_build_object('confirm_by',c.confirm_by) else '{}'::jsonb end
    ||coalesce((select jsonb_build_object('pending_move',jsonb_build_object('mode',m.mode,'confirm_by',m.expires_at))
      from whimwren_private.work_claim_pending_moves_v1 m
      where m.claim_id=c.claim_id and m.expires_at>pg_catalog.clock_timestamp()),'{}'::jsonb) end
$$;

-- A pending key dies with the state it was issued for.
create function whimwren_private.work_claim_pending_move_clear_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  delete from whimwren_private.work_claim_pending_moves_v1 where claim_id=new.claim_id;
  return null;
end $$;
create trigger work_claim_pending_move_clear after update on whimwren_private.work_claims_v1
  for each row when (new.status<>'ACTIVE' and old.status is distinct from new.status
    or new.execution_epoch is distinct from old.execution_epoch
    or new.fence is distinct from old.fence
    or new.holder_binding_id is distinct from old.holder_binding_id)
  execute function whimwren_private.work_claim_pending_move_clear_v1();

-- Issues the pending key of a move and leaves the claim as it is. A second call
-- replaces the first pending key.
create function whimwren_private.work_claim_move_start_v1(p_user uuid,p_actor uuid,
  c whimwren_private.work_claims_v1,p_mode text,p_target uuid,p_session text,p_label text,p_client text,
  p_title text,p_progress text,p_request uuid,p_limit timestamptz,p_extra jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_policy whimwren_private.work_claim_confirm_policy_v1%rowtype; v_key text; v_deadline timestamptz; v_receipt uuid;
begin
  select * into strict v_policy from whimwren_private.work_claim_confirm_policy_v1;
  v_key:='whimwren_lk_'||encode(extensions.gen_random_bytes(32),'hex');
  v_deadline:=least(pg_catalog.clock_timestamp()+make_interval(secs=>
    case p_mode when 'web' then v_policy.web_seconds else v_policy.hold_seconds end),
    c.expires_at,coalesce(p_limit,'infinity'::timestamptz));
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(p_user,p_actor,c.context_key,case p_mode when 'reconnect' then 'work_claim_renew'
      when 'handover' then 'work_claim_agent_handover' else 'work_claim_handover' end,
    'work_claim',c.claim_id::text,c.fence,coalesce(p_extra,'{}'::jsonb)||jsonb_build_object(
      'receipt_kind','WORK_CLAIM_MOVE_PENDING','mode',p_mode,'claim_id',c.claim_id,'task_id',c.task_id,
      'fence',c.fence,'execution_epoch',c.execution_epoch,'confirm_by',v_deadline))
  returning id into v_receipt;
  insert into whimwren_private.work_claim_pending_moves_v1(claim_id,user_id,mode,key_hash,expires_at,started_epoch,
    target_binding_id,session_ref,label,client,title,progress_ref,request_id,receipt_id)
  values(c.claim_id,p_user,p_mode,whimwren_private.work_claim_lease_key_hash_v1(v_key),v_deadline,c.execution_epoch,
    p_target,p_session,p_label,p_client,p_title,p_progress,p_request,v_receipt)
  on conflict(claim_id) do update set mode=excluded.mode,key_hash=excluded.key_hash,expires_at=excluded.expires_at,
    started_epoch=excluded.started_epoch,target_binding_id=excluded.target_binding_id,session_ref=excluded.session_ref,
    label=excluded.label,client=excluded.client,title=excluded.title,progress_ref=excluded.progress_ref,
    request_id=excluded.request_id,receipt_id=excluded.receipt_id,created_at=pg_catalog.clock_timestamp();
  return jsonb_build_object('status','committed','receipt_id',v_receipt,'lease_key',v_key,
    'key_status','confirm_to_move','confirm_by',v_deadline,'claim',whimwren_private.work_claim_view(c));
end $$;

-- The Task was closed while the key was still unconfirmed: there is nothing to confirm.
create function whimwren_private.work_claim_task_ended_v1(c whimwren_private.work_claims_v1) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.whimwren_memories t where t.user_id=c.user_id and t.id=c.task_id
    and t.lifecycle_status<>'active')
$$;

-- ack_key with a live pending key: checks again, then moves the claim in one
-- update (holder, key, version, epoch, lease). Nothing is moved on a refusal.
create function whimwren_private.work_claim_move_confirm_v1(b public.whimwren_agent_bindings,
  c whimwren_private.work_claims_v1,m whimwren_private.work_claim_pending_moves_v1,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_now timestamptz:=pg_catalog.clock_timestamp(); v_profile jsonb:=whimwren_private.work_claim_profile_v1();
  v_from uuid:=c.holder_binding_id; v_code text; v_detail jsonb:='{}'::jsonb; v_receipt uuid;
  r whimwren_private.work_claim_handover_requests_v1%rowtype; d whimwren_private.work_claim_handover_deliveries_v1%rowtype;
  v_setting jsonb; v_active integer; v_active_session integer; v_fence bigint:=c.fence;
  v_session text:=coalesce(nullif(btrim(coalesce(p_input->>'holder_session_ref','')),''),m.session_ref);
  v_label text:=coalesce(whimwren_private.work_claim_self_report_v1(p_input,'holder_label',200),m.label);
  v_client text:=coalesce(whimwren_private.work_claim_self_report_v1(p_input,'holder_client',80),m.client);
  v_title text:=coalesce(whimwren_private.work_claim_self_report_v1(p_input,'holder_session_title',200),m.title);
begin
  if m.mode='web' and v_label is null then
    raise exception 'work_claim_holder_label_required' using errcode='22023'; end if;
  if m.mode='web' and v_session is null then
    raise exception 'work_claim_holder_session_ref_required' using errcode='22023'; end if;
  if m.mode='handover' then
    select * into r from whimwren_private.work_claim_handover_requests_v1
      where user_id=b.user_id and request_id=m.request_id for update;
    v_setting:=whimwren_private.work_claim_free_handover_setting_view_v1(b.user_id);
  end if;
  v_code:=case
    when c.status<>'ACTIVE' or c.expires_at<=v_now then 'work_claim_not_active'
    when whimwren_private.work_claim_task_ended_v1(c) then 'work_claim_task_closed'
    when m.target_binding_id is not null and m.target_binding_id<>b.id then 'work_claim_handover_receiver_invalid'
    when m.started_epoch<>c.execution_epoch or c.execution_handover_pending
      or whimwren_private.work_claim_hold_v1(c) then 'work_claim_handover_stale'
    when c.hard_deadline_at<=v_now then 'work_claim_hard_deadline'
    when m.mode='reconnect' and c.renewals>=(v_profile->>'max_renewals')::integer
      then 'work_claim_renewal_budget_exhausted'
    -- The old holder may have spent this progress reference meanwhile.
    when m.mode='reconnect' and (m.progress_ref is not distinct from c.progress_ref
      or m.progress_ref=any(c.progress_refs)) then 'work_claim_no_progress'
    when m.mode='handover' and ((v_setting->>'enabled')::boolean is not true
      or r.setting_version is distinct from (v_setting->>'version')::bigint) then 'work_claim_free_handover_disabled'
    when m.mode='handover' and (r.request_id is null or r.state<>'offered' or r.expected_fence<>c.fence
      or r.expected_epoch<>c.execution_epoch or r.source_binding_id<>c.holder_binding_id
      or r.expected_resources_digest<>whimwren_private.m1_sha256(
        jsonb_build_object('write_set',c.write_set,'trigger_refs',c.trigger_refs))) then 'work_claim_handover_stale'
    when exists(select 1 from whimwren_private.work_claims_v1 w where w.user_id=b.user_id and w.claim_id<>c.claim_id
      and w.holder_binding_id=b.id and w.idempotency_key=c.idempotency_key) then 'work_claim_idempotency_conflict' end;
  if v_code is null then
    select count(*)::integer,count(*) filter(where coalesce(w.holder_session_ref,'')=coalesce(v_session,'')
        and whimwren_private.work_claim_in_hand_v1(w.user_id,w.task_id))::integer
      into v_active,v_active_session from whimwren_private.work_claims_v1 w
      where w.user_id=b.user_id and w.holder_binding_id=b.id and w.claim_id<>c.claim_id
        and w.status in ('ACTIVE','DRAINING') and w.expires_at>v_now;
    if v_active_session>=(v_profile->>'max_active_per_session')::integer then
      v_code:='work_claim_budget_exhausted';
      v_detail:=jsonb_build_object('limit','max_active_per_session','active',v_active_session,
        'max_active_per_session',(v_profile->>'max_active_per_session')::integer,
        'active_binding',v_active,'holder_session_ref',v_session);
    elsif v_active>=(v_profile->>'max_active_per_binding')::integer then
      v_code:='work_claim_budget_exhausted';
      v_detail:=jsonb_build_object('limit','max_active_per_binding','active',v_active,
        'max_active_per_binding',(v_profile->>'max_active_per_binding')::integer);
    end if;
  end if;
  if v_code is not null then
    return whimwren_private.work_claim_reject_log_v1(b,c.context_key,c.task_id,c.claim_id,'work_claim_renew',v_code,
      v_detail||jsonb_build_object('claim',whimwren_private.work_claim_view(c),'move_mode',m.mode)); end if;
  perform whimwren_private.work_claim_task(b.user_id,c.context_key,c.task_id::text);
  if m.mode<>'reconnect' then
    select max(w.fence)+1 into v_fence from whimwren_private.work_claims_v1 w
      where w.user_id=c.user_id and w.task_id=c.task_id;
  end if;
  -- The epoch trigger adds one for this update, so the confirmation is for the next epoch.
  update whimwren_private.work_claims_v1 set holder_binding_id=b.id,holder_session_ref=v_session,holder_label=v_label,
    holder_client=v_client,holder_session_title=v_title,fence=v_fence,lease_version=lease_version+1,
    lease_key_required=true,lease_key_hash=m.key_hash,key_issued_at=m.created_at,key_ack_at=v_now,
    key_ack_epoch=execution_epoch+1,
    renewals=renewals+case when m.mode='reconnect' then 1 else 0 end,
    progress_ref=coalesce(m.progress_ref,progress_ref),
    progress_refs=case when m.mode<>'reconnect' then progress_refs else progress_refs
      ||case when progress_ref is null or progress_ref=any(progress_refs) then array[m.progress_ref]
        else array[progress_ref,m.progress_ref] end end,
    expires_at=least(v_now+make_interval(secs=>(v_profile->>'lease_seconds')::integer),hard_deadline_at),
    updated_at=v_now where claim_id=c.claim_id;
  -- The epoch change marks the claim pending; the key is already with its new
  -- holder, so clear that at once, as work_claim_handover_deliver_v1 does.
  update whimwren_private.work_claims_v1 set execution_handover_pending=false
    where claim_id=c.claim_id returning * into c;
  if c.key_ack_epoch is distinct from c.execution_epoch then
    raise exception 'work_claim_move_epoch_mismatch' using errcode='XX000'; end if;
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(b.user_id,b.id,c.context_key,'work_claim_renew','work_claim',c.claim_id::text,c.fence,
    jsonb_build_object('receipt_kind','WORK_CLAIM_MOVE_CONFIRMED','mode',m.mode,'claim_id',c.claim_id,'task_id',c.task_id,
      'fence',c.fence,'lease_version',c.lease_version,'execution_epoch',c.execution_epoch,'expires_at',c.expires_at,
      'renewals',c.renewals,'progress_ref',c.progress_ref,'pending_receipt_id',m.receipt_id,
      'via_lease_key',true,'transferred_from_binding',v_from))
  returning id into v_receipt;
  if m.mode='handover' then
    insert into whimwren_private.work_claim_handover_deliveries_v1
      (user_id,claim_id,execution_epoch,receipt_id,receiver_binding_id,receiver_key_hash,delivered_at)
    values(b.user_id,c.claim_id,c.execution_epoch,v_receipt,b.id,r.receiver_key_hash,v_now) returning * into d;
    update whimwren_private.work_claim_handover_requests_v1 set state='accepted',accepted_at=v_now,
      delivery_id=d.delivery_id,expires_at=c.hard_deadline_at where request_id=r.request_id;
  end if;
  return jsonb_build_object('status','committed','receipt_id',v_receipt,'claim',whimwren_private.work_claim_view(c),
    'first_confirm',true,'transferred',true,'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch);
end $$;

-- Opens or closes the switch. Closing it leaves nobody with a claim the old
-- rules cannot finish: an unconfirmed hold becomes a claim with the lease it
-- asked for, and an unconfirmed move is dropped, so the holder keeps the claim.
create function whimwren_private.work_claim_confirm_policy_set_v1(p_enabled boolean,p_bindings uuid[]) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_user uuid; v_holds integer:=0; v_moves integer:=0; v_n integer;
begin
  for v_user in select distinct x.user_id from (
      select w.user_id from whimwren_private.work_claims_v1 w
        where w.status='ACTIVE' and w.confirm_by is not null and w.confirmed_at is null
      union select m.user_id from whimwren_private.work_claim_pending_moves_v1 m) x order by 1 loop
    perform whimwren_private.work_claim_lock(v_user);
  end loop;
  update whimwren_private.work_claim_confirm_policy_v1 set enabled=coalesce(p_enabled,false),
    binding_ids=coalesce(p_bindings,'{}'::uuid[]),updated_at=pg_catalog.clock_timestamp();
  update whimwren_private.work_claims_v1 w set confirm_by=null,confirm_lease_seconds=null,
      expires_at=least(w.issued_at+make_interval(secs=>w.confirm_lease_seconds),w.hard_deadline_at)
    where w.status='ACTIVE' and w.confirm_by is not null and w.confirmed_at is null
      and w.expires_at>pg_catalog.clock_timestamp()
      and not whimwren_private.work_claim_confirm_on_v1(w.holder_binding_id);
  get diagnostics v_holds=row_count;
  delete from whimwren_private.work_claim_pending_moves_v1 m using whimwren_private.work_claims_v1 w
    where w.claim_id=m.claim_id and not whimwren_private.work_claim_confirm_on_v1(
      case when m.mode='web' then w.holder_binding_id else m.target_binding_id end);
  get diagnostics v_moves=row_count;
  return jsonb_build_object('enabled',coalesce(p_enabled,false),'binding_ids',to_jsonb(coalesce(p_bindings,'{}'::uuid[])),
    'holds_released_to_old_rules',v_holds,'moves_dropped',v_moves);
end $$;

-- The existing functions, patched in place: each anchor must occur exactly once
-- in the function as it stands, or the migration stops.
do $patch$
declare p record; v_oid oid; v_def text; v_count integer;
begin
  for p in select * from (values
    -- 1. ack_key: a pending key moves the claim; a hold's first confirm starts the lease.
    (10,'whimwren_private','work_claim_key_ack_v1',
$a$  v_now timestamptz:=pg_catalog.clock_timestamp();
begin$a$,
$r$  v_now timestamptz:=pg_catalog.clock_timestamp();
  v_first boolean:=false; m whimwren_private.work_claim_pending_moves_v1%rowtype;
begin$r$),
    (11,'whimwren_private','work_claim_key_ack_v1',
$a$  v_access:=whimwren_private.work_claim_lease_access_v1(c,v_binding.id,p_input);$a$,
$r$  if coalesce(p_input->>'lease_key','')<>'' then
    select * into m from whimwren_private.work_claim_pending_moves_v1 x where x.claim_id=c.claim_id
      and x.key_hash=whimwren_private.work_claim_lease_key_hash_v1(p_input->>'lease_key') and x.expires_at>v_now for update;
    if found then return whimwren_private.work_claim_move_confirm_v1(v_binding,c,m,p_input); end if;
  end if;
  v_access:=whimwren_private.work_claim_lease_access_v1(c,v_binding.id,p_input);
  -- Only the connection that made a hold confirms it.
  if whimwren_private.work_claim_hold_v1(c) and c.status='ACTIVE' and v_access='key' then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_not_holder',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c),'confirm_by',c.confirm_by)); end if;$r$),
    (12,'whimwren_private','work_claim_key_ack_v1',
$a$  update whimwren_private.work_claims_v1 set key_ack_at=coalesce(key_ack_at,v_now),
    key_ack_epoch=coalesce(key_ack_epoch,execution_epoch)
    where claim_id=c.claim_id returning * into c;$a$,
$r$  v_first:=whimwren_private.work_claim_hold_v1(c);
  if v_first and whimwren_private.work_claim_task_ended_v1(c) then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_task_closed',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c),'task_id',c.task_id)); end if;
  update whimwren_private.work_claims_v1 set key_ack_at=coalesce(key_ack_at,v_now),
    key_ack_epoch=coalesce(key_ack_epoch,execution_epoch),
    confirmed_at=case when v_first then v_now else confirmed_at end,
    expires_at=case when v_first then least(v_now+make_interval(secs=>confirm_lease_seconds),hard_deadline_at)
      else expires_at end
    where claim_id=c.claim_id returning * into c;$r$),
    (13,'whimwren_private','work_claim_key_ack_v1',
$a$jsonb_build_object('receipt_kind','WORK_CLAIM_KEY_ACKED',$a$,
$r$jsonb_build_object('receipt_kind',case when v_first then 'WORK_CLAIM_CONFIRMED' else 'WORK_CLAIM_KEY_ACKED' end,$r$),
    (14,'whimwren_private','work_claim_key_ack_v1',
$a$    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch);$a$,
$r$    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch)
    ||case when whimwren_private.work_claim_confirm_on_v1(c.holder_binding_id)
      then jsonb_build_object('first_confirm',v_first,'on_previous_connection',v_access='key') else '{}'::jsonb end;$r$),
    -- 2. A new claim starts as a hold; after several unconfirmed ones this connection waits.
    (20,'whimwren_private','work_claim_issue',
$a$  -- Continuation (Decision 754dff5d): a new claim$a$,
$r$  -- Holds this connection never confirmed on this Task, in a row: wait before the
  -- next one, before any token or grant use is spent.
  if whimwren_private.work_claim_confirm_on_v1(p_binding.id) then
    select max(x.ended)+make_interval(secs=>max(x.cooldown_seconds)) into v_retry_after from (
      select coalesce(w.released_at,w.confirm_by) ended,whimwren_private.work_claim_hold_v1(w) hold,
        y.max_unconfirmed,y.cooldown_seconds
      from whimwren_private.work_claim_confirm_policy_v1 y cross join lateral (
        select * from whimwren_private.work_claims_v1 z where z.user_id=p_binding.user_id and z.task_id=p_task.id
          and z.holder_binding_id=p_binding.id order by z.issued_at desc,z.fence desc limit y.max_unconfirmed) w) x
      having count(*)=max(x.max_unconfirmed) and bool_and(x.hold);
    if v_retry_after>v_now then
      return whimwren_private.work_claim_reject_logged_v1(p_binding,p_task,p_operation,'work_claim_unconfirmed_cooldown',
        jsonb_build_object('task_id',p_task.id,'retry_after',v_retry_after)); end if;
    v_retry_after:=null;
  end if;

  -- Continuation (Decision 754dff5d): a new claim$r$),
    (21,'whimwren_private','work_claim_issue',
$a$  returning * into v_claim;
  if p_supersedes.claim_id is not null then$a$,
$r$  returning * into v_claim;
  if whimwren_private.work_claim_confirm_on_v1(p_binding.id) then
    update whimwren_private.work_claims_v1 w set confirm_lease_seconds=v_lease_seconds,
      confirm_by=least(v_now+make_interval(secs=>y.hold_seconds),w.hard_deadline_at),
      expires_at=least(v_now+make_interval(secs=>y.hold_seconds),w.hard_deadline_at)
      from whimwren_private.work_claim_confirm_policy_v1 y where w.claim_id=v_claim.claim_id;
    select * into v_claim from whimwren_private.work_claims_v1 w where w.claim_id=v_claim.claim_id;
  end if;
  if p_supersedes.claim_id is not null then$r$),
    -- 3. An unconfirmed hold does not break a continuation: it never happened.
    (30,'whimwren_private','work_claim_continuation_v1',
$a$    where w.user_id=p_binding.user_id and w.task_id=p_task.id
    order by w.fence desc,w.issued_at desc limit 1;
  if not found then return null; end if;$a$,
$r$    where w.user_id=p_binding.user_id and w.task_id=p_task.id and not whimwren_private.work_claim_hold_v1(w)
    order by w.fence desc,w.issued_at desc limit 1;
  if not found then return null; end if;
  -- The window is measured to this connection's first attempt, not to its retry.
  p_now:=least(p_now,coalesce((select min(w.issued_at) from whimwren_private.work_claims_v1 w
    where w.user_id=p.user_id and w.task_id=p.task_id and w.fence>p.fence and w.holder_binding_id=p_binding.id),p_now));$r$),
    (31,'whimwren_private','work_claim_continuation_v1',
$a$    when p_now+interval '1 minute'>p.hard_deadline_at then$a$,
$r$    when pg_catalog.clock_timestamp()+interval '1 minute'>p.hard_deadline_at then$r$),
    (32,'whimwren_private','work_claim_continuation_v1',
$a$    when p.contested_at is not null then 'prior_contested'$a$,
$r$    when p.contested_at is not null or exists(select 1 from whimwren_private.work_claims_v1 w
      where w.user_id=p.user_id and w.task_id=p.task_id and w.fence>p.fence
        and (w.contested_at is not null or w.holder_binding_id<>p_binding.id)) then 'prior_contested'$r$),
    -- 4. A renewal: refused on a hold; from another connection it starts a move.
    (40,'whimwren_private','work_claim_renew_before_execution_v1',
$a$  if (p_input->>'fence')::bigint is distinct from c.fence then$a$,
$r$  if whimwren_private.work_claim_hold_v1(c) then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_unconfirmed',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c),'confirm_by',c.confirm_by)); end if;
  if (p_input->>'fence')::bigint is distinct from c.fence then$r$),
    (41,'whimwren_private','work_claim_renew_before_execution_v1',
$a$    v_from:=c.holder_binding_id;
  end if;$a$,
$r$    v_from:=c.holder_binding_id;
    if whimwren_private.work_claim_confirm_on_v1(v_binding.id) then
      if v_write_set<>c.write_set or v_triggers<>c.trigger_refs then
        return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
          'work_claim_renew','work_claim_move_scope_changed',
          jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
      return whimwren_private.work_claim_move_start_v1(v_binding.user_id,v_binding.id,c,'reconnect',v_binding.id,
        v_session,coalesce(v_label,c.holder_label),coalesce(v_client,c.holder_client),
        coalesce(v_title,c.holder_session_title),v_progress,null,null,null);
    end if;
  end if;$r$),
    -- 5 and 6. shorten_lease and both handovers are refused on a hold.
    (50,'whimwren_private','work_claim_shorten_lease_v1',
$a$  if exists(select 1 from public.whimwren_memories m where m.user_id=c.user_id$a$,
$r$  if whimwren_private.work_claim_hold_v1(c) then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_unconfirmed',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c),'confirm_by',c.confirm_by)); end if;
  if exists(select 1 from public.whimwren_memories m where m.user_id=c.user_id$r$),
    (60,'whimwren_private','work_claim_handover_renewable_v1',
$a$begin
  if c.renewals>=$a$,
$r$begin
  if whimwren_private.work_claim_hold_v1(c) then
    raise exception 'work_claim_unconfirmed' using errcode='55000'; end if;
  if c.renewals>=$r$),
    -- 7. Session handover: accept issues a pending key, the request stays offered.
    (70,'whimwren_private','work_claim_free_handover_v1',
$a$  select max(fence)+1 into next_fence from whimwren_private.work_claims_v1 where user_id=b.user_id and task_id=c.task_id;$a$,
$r$  if whimwren_private.work_claim_confirm_on_v1(b.id) then
    if exists(select 1 from whimwren_private.work_claims_v1 w where w.user_id=b.user_id and w.claim_id<>c.claim_id
        and w.holder_binding_id=b.id and w.idempotency_key=c.idempotency_key) then
      return jsonb_build_object('status','rejected','error_code','work_claim_idempotency_conflict'); end if;
    if r.accept_started_at is null then
      update whimwren_private.work_claim_handover_requests_v1 set accept_started_at=clock_timestamp(),
        expires_at=least(clock_timestamp()+interval '15 minutes',c.hard_deadline_at)
        where request_id=r.request_id returning * into r; end if;
    return whimwren_private.work_claim_move_start_v1(b.user_id,b.id,c,'handover',b.id,r.receiver_session_ref,
      r.receiver_label,r.receiver_client,r.receiver_session_title,null,r.request_id,r.expires_at,
      jsonb_build_object('request_id',r.request_id));
  end if;
  select max(fence)+1 into next_fence from whimwren_private.work_claims_v1 where user_id=b.user_id and task_id=c.task_id;$r$),
    (71,'whimwren_private','work_claim_free_handover_v1',
$a$    update whimwren_private.work_claim_handover_requests_v1 set state='cancelled' where request_id=r.request_id;$a$,
$r$    update whimwren_private.work_claim_handover_requests_v1 set state='cancelled' where request_id=r.request_id;
    delete from whimwren_private.work_claim_pending_moves_v1 where claim_id=r.claim_id and request_id=r.request_id;$r$),
    (72,'public','whimwren_work_free_handover_setting_set_v1',
$a$    where user_id=owner_id and state in ('prepared','offered'); end if;$a$,
$r$    where user_id=owner_id and state in ('prepared','offered');
    delete from whimwren_private.work_claim_pending_moves_v1 where user_id=owner_id and mode='handover'; end if;$r$),
    -- 8. A finished handover answers its status; the key is not issued a second time.
    (80,'whimwren_private','work_claim_receiver_collect_v1',
$a$  if d.delivered_at is not null then$a$,
$r$  if d.delivered_at is not null and whimwren_private.work_claim_confirm_on_v1(b.id) then
    return jsonb_build_object('status','committed','replayed',true,'key_status','not_repeated',
      'claim',whimwren_private.work_claim_view(c),'execution_epoch',c.execution_epoch); end if;
  if d.delivered_at is not null then$r$),
    -- 9. Page handover: the old session stops when the new one confirms.
    (90,'whimwren_private','work_claim_native_handover_before_execution_v1',
$a$    v_old_fence:=c.fence;$a$,
$r$    if whimwren_private.work_claim_confirm_on_v1(c.holder_binding_id) and not c.execution_handover_pending then
      select whimwren_private.work_claim_move_start_v1(v_owner,null,c,'web',null,null,null,null,null,null,null,null,
        jsonb_build_object('token_id',v_token.id,'view_digest',v_token.view_digest,'session_id',v_token.session_id,
          'principal','native_account_session')) as v into r;
      update whimwren_private.native_confirmation_tokens set consumed_at=v_now,
        consumed_receipt_id=(r.v->>'receipt_id')::uuid,consume_outcome='committed' where id=v_token.id;
      return r.v||jsonb_build_object('replayed',false,'claim',whimwren_private.work_claim_owner_row_v1(c));
    end if;
    v_old_fence:=c.fence;$r$),
    (91,'public','whimwren_work_claim_handover_v1',
$a$  if not whimwren_private.work_claim_execution_enabled_v1() or r->>'status'<>'committed' then return r; end if;$a$,
$r$  if r#>>'{handover,receipt_kind}'='WORK_CLAIM_MOVE_PENDING' then
    return jsonb_build_object('status','rejected','error_code','work_claim_handover_text_already_delivered',
      'receipt_id',r->'receipt_id'); end if;
  if not whimwren_private.work_claim_execution_enabled_v1() or r->>'status'<>'committed' or r ? 'key_status' then return r; end if;$r$),
    -- 10. Authorization, edits, storage and CI admission refuse a hold.
    (100,'whimwren_private','work_claim_execution_key_error_v1',
$a$    when c.status <> 'ACTIVE' or c.expires_at <= clock_timestamp() then 'work_claim_not_active'$a$,
$r$    when c.status <> 'ACTIVE' or c.expires_at <= clock_timestamp() then 'work_claim_not_active'
    when whimwren_private.work_claim_hold_v1(c) then 'work_claim_unconfirmed'$r$),
    -- A pending key used for anything but its confirmation says so.
    (105,'whimwren_private','work_claim_execution_key_error_v1',
$a$    when c.holder_binding_id is distinct from p_binding then 'work_claim_not_holder'$a$,
$r$    when whimwren_private.work_claim_pending_key_v1(c.claim_id,p_key) then 'work_claim_unconfirmed'
    when c.holder_binding_id is distinct from p_binding then 'work_claim_not_holder'$r$),
    (106,'whimwren_private','work_claim_lease_access_v1',
$a$    else whimwren_private.work_claim_lease_access_before_execution_v1(c,p_binding_id,p_input) end$a$,
$r$    when whimwren_private.work_claim_pending_key_v1(c.claim_id,p_input->>'lease_key') then 'work_claim_unconfirmed'
    else whimwren_private.work_claim_lease_access_before_execution_v1(c,p_binding_id,p_input) end$r$),
    (101,'whimwren_private','work_claim_gate_v1',
$a$    elsif c.status<>'ACTIVE' or c.expires_at<=clock_timestamp() then code:='work_claim_not_active'; end if;$a$,
$r$    elsif c.status<>'ACTIVE' or c.expires_at<=clock_timestamp() then code:='work_claim_not_active';
    elsif whimwren_private.work_claim_hold_v1(c) then code:='work_claim_unconfirmed'; end if;$r$),
    (102,'whimwren_private','work_claim_storage_capture_v1',
$a$    or c.execution_handover_pending then$a$,
$r$    or c.execution_handover_pending or whimwren_private.work_claim_hold_v1(c) then$r$),
    (103,'whimwren_private','work_claim_verify_before_execution_v1',
$a$    v_reasons:=v_reasons||to_jsonb('claim_not_current'::text); end if;$a$,
$r$    v_reasons:=v_reasons||to_jsonb('claim_not_current'::text); end if;
  if whimwren_private.work_claim_hold_v1(c) then
    v_reasons:=v_reasons||to_jsonb('claim_unconfirmed'::text); end if;$r$),
    -- 11. A replay of the claim parameters answers the state, never a key.
    (110,'public','whimwren_work_claim_v1',
$a$  if found and v_existing.lease_key_required and v_existing.status in ('ACTIVE','DRAINING') then$a$,
$r$  if v_existing.claim_id is not null and whimwren_private.work_claim_confirm_on_v1(v_binding.id) then
    perform whimwren_private.work_claim_expire_due(v_binding.user_id);
    select * into v_existing from whimwren_private.work_claims_v1 w where w.claim_id=v_existing.claim_id;
    v_result:=whimwren_private.work_claim_replay_logged_v1(v_binding,v_existing,v_hash,'work_claim');
    return v_result||case when v_result->>'status'='committed'
      then jsonb_build_object('key_status','not_repeated') else '{}'::jsonb end; end if;
  if v_existing.claim_id is not null and v_existing.lease_key_required and v_existing.status in ('ACTIVE','DRAINING') then$r$),
    (111,'public','whimwren_work_claim_v1',
$a$  if found then
    return whimwren_private.work_claim_with_lease_key_v1($a$,
$r$  if v_existing.claim_id is not null then
    return whimwren_private.work_claim_with_lease_key_v1($r$),
    (112,'public','whimwren_work_takeover_v1',
$a$  if found and v_existing.lease_key_required and v_existing.status in ('ACTIVE','DRAINING') then$a$,
$r$  if v_existing.claim_id is not null and whimwren_private.work_claim_confirm_on_v1(v_binding.id) then
    perform whimwren_private.work_claim_expire_due(v_binding.user_id);
    select * into v_existing from whimwren_private.work_claims_v1 w where w.claim_id=v_existing.claim_id;
    v_result:=whimwren_private.work_claim_replay_logged_v1(v_binding,v_existing,v_hash,'work_claim_takeover');
    return v_result||case when v_result->>'status'='committed'
      then jsonb_build_object('key_status','not_repeated') else '{}'::jsonb end; end if;
  if v_existing.claim_id is not null and v_existing.lease_key_required and v_existing.status in ('ACTIVE','DRAINING') then$r$),
    (113,'public','whimwren_work_takeover_v1',
$a$  if found then
    return whimwren_private.work_claim_with_lease_key_v1($a$,
$r$  if v_existing.claim_id is not null then
    return whimwren_private.work_claim_with_lease_key_v1($r$),
    -- 12. Views.
    (120,'whimwren_private','work_claim_view',
$a$'open_prs',whimwren_private.work_claim_open_prs_v1(c))$a$,
$r$'open_prs',whimwren_private.work_claim_open_prs_v1(c))||whimwren_private.work_claim_confirm_view_v1(c)$r$),
    (121,'whimwren_private','work_claim_owner_row_v1',
$a$      order by d.created_at desc limit 1))$a$,
$r$      order by d.created_at desc limit 1))||whimwren_private.work_claim_confirm_view_v1(c)$r$),
    (122,'whimwren_private','work_claim_owner_row_v1',
$a$'handover_available',x.state='ACTIVE' and ($a$,
$r$'handover_available',x.state='ACTIVE' and not whimwren_private.work_claim_hold_v1(c) and ($r$),
    (123,'whimwren_private','work_claim_conflicts',
$a$      v_out:=v_out||jsonb_build_array(whimwren_private.work_claim_release_view_v1(c)||$a$,
$r$      v_out:=v_out||jsonb_build_array(whimwren_private.work_claim_release_view_v1(c)
        ||case when whimwren_private.work_claim_hold_v1(c)
          then jsonb_build_object('confirmed',false,'confirm_by',c.confirm_by) else '{}'::jsonb end||$r$),
    -- 13. The expiry receipt says when the reason is that nobody confirmed.
    (130,'whimwren_private','work_claim_expire_due',
$a$    returning c.claim_id,c.task_id,c.context_key,c.holder_binding_id,c.fence,c.expires_at loop$a$,
$r$    returning c.claim_id,c.task_id,c.context_key,c.holder_binding_id,c.fence,c.expires_at,
      whimwren_private.work_claim_hold_v1(c) hold loop$r$),
    (131,'whimwren_private','work_claim_expire_due',
$a$'fence',r.fence,'expired_at',r.expires_at));$a$,
$r$'fence',r.fence,'expired_at',r.expires_at)
        ||case when r.hold then jsonb_build_object('reason','not_confirmed') else '{}'::jsonb end);$r$),
    -- 14. No release reminder for a hold, nor for a lease that was asked short.
    (140,'whimwren_private','work_claim_release_reminders_v1',
$a$w.status in ('ACTIVE','DRAINING')
      order by$a$,
$r$w.status in ('ACTIVE','DRAINING')
        and not whimwren_private.work_claim_hold_v1(w)
      order by$r$),
    (141,'whimwren_private','work_claim_release_reminders_v1',
$a$      elsif c.expires_at<=v_now+make_interval(mins=>15) then$a$,
$r$      elsif c.expires_at<=v_now+make_interval(mins=>15)
        and not (c.confirmed_at is not null and c.renewals=0 and c.confirm_lease_seconds<1800) then$r$)
  ) x(ord,nsp,fn,anchor,replacement) order by ord loop
    select count(*),min(f.oid) into v_count,v_oid from pg_catalog.pg_proc f
      join pg_catalog.pg_namespace n on n.oid=f.pronamespace where n.nspname=p.nsp and f.proname=p.fn;
    if v_count<>1 then raise exception 'work_claim_confirm_patch_function % % (%)',p.ord,p.fn,v_count; end if;
    v_def:=replace(pg_catalog.pg_get_functiondef(v_oid),E'\r\n',E'\n');
    v_count:=(length(v_def)-length(replace(v_def,p.anchor,'')))/length(p.anchor);
    if v_count<>1 then raise exception 'work_claim_confirm_patch_anchor % % (%)',p.ord,p.fn,v_count; end if;
    execute replace(v_def,p.anchor,p.replacement);
  end loop;
end $patch$;

revoke all on function whimwren_private.work_claim_confirm_on_v1(uuid)
  from public, anon, authenticated, service_role, clued_worker_gateway;
revoke all on function whimwren_private.work_claim_hold_v1(whimwren_private.work_claims_v1)
  from public, anon, authenticated, service_role, clued_worker_gateway;
revoke all on function whimwren_private.work_claim_task_ended_v1(whimwren_private.work_claims_v1)
  from public, anon, authenticated, service_role, clued_worker_gateway;
revoke all on function whimwren_private.work_claim_pending_key_v1(uuid,text)
  from public, anon, authenticated, service_role, clued_worker_gateway;
revoke all on function whimwren_private.work_claim_confirm_view_v1(whimwren_private.work_claims_v1)
  from public, anon, authenticated, service_role, clued_worker_gateway;
revoke all on function whimwren_private.work_claim_pending_move_clear_v1()
  from public, anon, authenticated, service_role, clued_worker_gateway;
revoke all on function whimwren_private.work_claim_move_start_v1(uuid,uuid,whimwren_private.work_claims_v1,text,uuid,
  text,text,text,text,text,uuid,timestamptz,jsonb)
  from public, anon, authenticated, service_role, clued_worker_gateway;
revoke all on function whimwren_private.work_claim_move_confirm_v1(public.whimwren_agent_bindings,
  whimwren_private.work_claims_v1,whimwren_private.work_claim_pending_moves_v1,jsonb)
  from public, anon, authenticated, service_role, clued_worker_gateway;
revoke all on function whimwren_private.work_claim_confirm_policy_set_v1(boolean,uuid[])
  from public, anon, authenticated, service_role, clued_worker_gateway;
notify pgrst,'reload schema';
