-- 573d5dce / proposal 08e0e633 layer 2 items 1+2 (DESK): private key receipt confirmation
-- and holder-initiated lease shortening.
--
-- 1. key ack: work_claims_v1 records when a key was issued (key_issued_at), when the
--    current key was confirmed through the authenticated RPC (key_ack_at) and the
--    execution_epoch that confirmation belongs to (key_ack_epoch). Every key issuance
--    (claim, takeover, renew transfer, service handover, Owner page handover) clears the
--    confirmation, so a rotated key starts unconfirmed again. A live claim whose current
--    key has not been confirmed after a 15 minute grace period is exposed as
--    key_unconfirmed in the claim view (whimwren_session_resume active_work_claims and
--    agent answers) and in the Owner page claim list. That is an early-loss signal only:
--    an ack proves receipt at that moment, not continued custody, and never blocks an
--    older client that never acks.
--    The ack action lives on the existing whimwren_work_renew RPC (action ack_key); it
--    spends no renewal, changes no lease, fence, version or epoch and writes a Receipt
--    without any key or hash.
--
-- 2. shorten_lease: authorize_head keeps pinning expires_at to hard_deadline_at on
--    purpose (a claim must not lapse while its pull request waits for acceptance, a queue
--    or a merge slot). A holder with the current private key may shorten its own lease
--    through the same RPC (action shorten_lease with shorten_seconds, 60..7200): expires_at
--    becomes now + shorten_seconds only when that is strictly earlier, lease_version bumps
--    once, no renewal is spent and no execution_epoch changes. The guarded lease access
--    check is the same one renew uses (no key never bypasses it; key_required and invalid
--    stay as before), a pending handover is refused, and a claim that served an open pull
--    request of its Task refuses shortening with work_claim_shorten_lease_pr_open so the
--    queue place is never dropped by accident. Releasing stays the path for no open PR.
--
-- Only functions and three nullable columns change. No stored row of a claim is rewritten
-- except the one-time key_issued_at backfill for already live claims, whose grace period
-- starts at this migration.

set local lock_timeout='5s';
set local check_function_bodies='off';

alter table whimwren_private.work_claims_v1
  add column if not exists key_issued_at timestamp with time zone,
  add column if not exists key_ack_at timestamp with time zone,
  add column if not exists key_ack_epoch bigint;

-- Existing live keys were issued before this migration: start their grace period now so
-- the first deployment does not flag every live claim at once.
update whimwren_private.work_claims_v1
  set key_issued_at=pg_catalog.clock_timestamp()
  where status in ('ACTIVE','DRAINING') and lease_key_hash is not null and key_issued_at is null;

create or replace function whimwren_private.work_claim_key_ack_grace_v1()
returns interval
language sql
immutable
set search_path to ''
as $$ select interval '15 minutes' $$;

-- Early-loss signal only: a live claim whose current key has not been confirmed after the
-- grace period. It never proves the key was kept, and an old client that cannot ack is
-- only flagged after the grace period, never blocked.
create or replace function whimwren_private.work_claim_key_unconfirmed_v1(c whimwren_private.work_claims_v1)
returns boolean
language sql
stable
security definer
set search_path to ''
as $$
  select c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
    and c.lease_key_hash is not null and c.key_ack_at is null
    and c.key_issued_at is not null
    and pg_catalog.clock_timestamp()>=c.key_issued_at+whimwren_private.work_claim_key_ack_grace_v1()
$$;

-- Every issuance rotates the key: the previous confirmation (if any) is cleared so the new
-- key starts unconfirmed and key_issued_at restarts the grace period.
do $patch$
declare
  src text;
  out text;
  anchor text := $a$  update whimwren_private.work_claims_v1 set lease_key_hash=whimwren_private.work_claim_lease_key_hash_v1(v_key)
    where claim_id=p_claim_id;$a$;
  replacement text := $r$  update whimwren_private.work_claims_v1 set lease_key_hash=whimwren_private.work_claim_lease_key_hash_v1(v_key),
    key_issued_at=pg_catalog.clock_timestamp(),key_ack_at=null,key_ack_epoch=null
    where claim_id=p_claim_id;$r$;
begin
  src:=replace(pg_get_functiondef('whimwren_private.work_claim_lease_key_issue_v1(uuid)'::regprocedure),E'\r\n',E'\n');
  if (length(src)-length(replace(src,anchor,'')))<>length(anchor) then
    raise exception 'work_claim_lease_key_issue_v1: key issue anchor not found exactly once'; end if;
  out:=replace(src,anchor,replacement);
  execute out;
end $patch$;

-- work_claim_view: expose key_unconfirmed / key_ack_at / key_ack_epoch (resume active_work_claims
-- and every agent answer built from this view carry them).
do $patch$
declare
  src text;
  anchor text := $a$    'execution_epoch',c.execution_epoch,'execution_handover_pending',c.execution_handover_pending,$a$;
  replacement text := $r$    'execution_epoch',c.execution_epoch,'execution_handover_pending',c.execution_handover_pending,
    'key_unconfirmed',whimwren_private.work_claim_key_unconfirmed_v1(c),
    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch,$r$;
begin
  src:=replace(pg_get_functiondef('whimwren_private.work_claim_view(whimwren_private.work_claims_v1)'::regprocedure),E'\r\n',E'\n');
  if (length(src)-length(replace(src,anchor,'')))<>length(anchor) then
    raise exception 'work_claim_view: key ack anchor not found exactly once'; end if;
  execute replace(src,anchor,replacement);
end $patch$;

-- work_claim_owner_row_v1: the Owner page list carries the same fields.
do $patch$
declare
  src text;
  anchor text := $a$    'execution_epoch',c.execution_epoch,'execution_handover_pending',c.execution_handover_pending,$a$;
  replacement text := $r$    'execution_epoch',c.execution_epoch,'execution_handover_pending',c.execution_handover_pending,
    'key_unconfirmed',whimwren_private.work_claim_key_unconfirmed_v1(c),
    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch,$r$;
begin
  src:=replace(pg_get_functiondef('whimwren_private.work_claim_owner_row_v1(whimwren_private.work_claims_v1)'::regprocedure),E'\r\n',E'\n');
  if (length(src)-length(replace(src,anchor,'')))<>length(anchor) then
    raise exception 'work_claim_owner_row_v1: key ack anchor not found exactly once'; end if;
  execute replace(src,anchor,replacement);
end $patch$;

-- The two new commands are dispatched from the existing authenticated renew RPC before the
-- regular renewal path. They keep their own key / pending / Task-closed checks below.
do $patch$
declare
  src text;
  anchor text := $a$  if p_input->>'action' in ('prepare_handover','offer_handover','accept_handover','cancel_handover') then$a$;
  replacement text := $r$  if p_input->>'action'='ack_key' then
    return whimwren_private.work_claim_key_ack_v1(p_token_hash,p_input); end if;
  if p_input->>'action'='shorten_lease' then
    return whimwren_private.work_claim_shorten_lease_v1(p_token_hash,p_input); end if;
  if p_input->>'action' in ('prepare_handover','offer_handover','accept_handover','cancel_handover') then$r$;
begin
  src:=replace(pg_get_functiondef('public.whimwren_work_renew_v1(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  if (length(src)-length(replace(src,anchor,'')))<>length(anchor) then
    raise exception 'whimwren_work_renew_v1: action dispatch anchor not found exactly once'; end if;
  execute replace(src,anchor,replacement);
end $patch$;

create or replace function whimwren_private.work_claim_key_ack_v1(p_token_hash text, p_input jsonb)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare v_binding public.whimwren_agent_bindings%rowtype;
  c whimwren_private.work_claims_v1%rowtype;
  v_scope text:=coalesce(p_input->>'scope','global');
  v_claim_id uuid; v_access text; v_receipt uuid;
  v_now timestamptz:=pg_catalog.clock_timestamp();
begin
  if jsonb_typeof(p_input) is distinct from 'object' then
    raise exception 'work_claim_key_ack_input_invalid' using errcode='22023'; end if;
  if coalesce(p_input->>'claim_id','') !~* '^[0-9a-f-]{36}$' then
    raise exception 'work_claim_id_invalid' using errcode='22023'; end if;
  v_claim_id:=(p_input->>'claim_id')::uuid;
  v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:write',v_scope);
  perform whimwren_private.work_claim_lock(v_binding.user_id);
  perform whimwren_private.work_claim_expire_due(v_binding.user_id);
  select * into c from whimwren_private.work_claims_v1 w where w.user_id=v_binding.user_id
    and w.claim_id=v_claim_id and w.context_key=v_scope for update;
  if not found then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,null,v_claim_id,
      'work_claim_renew','work_claim_not_found',null); end if;
  v_access:=whimwren_private.work_claim_lease_access_v1(c,v_binding.id,p_input);
  if v_access not in ('holder','key') then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew',v_access,
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  if c.status='EXPIRED' then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_expired',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  if c.status<>'ACTIVE' then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_not_active',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  if c.lease_key_hash is null then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_key_ack_unavailable',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  -- Confirmation is only meaningful with the current key in hand; a holder that
  -- presents no key for a keyed claim is refused like any other guarded operation.
  if nullif(p_input->>'lease_key','') is null then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_lease_key_required',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  if whimwren_private.work_claim_lease_key_hash_v1(p_input->>'lease_key')<>c.lease_key_hash then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_lease_key_invalid',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  update whimwren_private.work_claims_v1 set key_ack_at=coalesce(key_ack_at,v_now),
    key_ack_epoch=coalesce(key_ack_epoch,execution_epoch)
    where claim_id=c.claim_id returning * into c;
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(v_binding.user_id,v_binding.id,c.context_key,'work_claim_renew','work_claim',c.claim_id::text,c.fence,
    jsonb_build_object('receipt_kind','WORK_CLAIM_KEY_ACKED','claim_id',c.claim_id,'task_id',c.task_id,
      'fence',c.fence,'lease_version',c.lease_version,'execution_epoch',c.execution_epoch,
      'via_lease_key',v_access='key'))
  returning id into v_receipt;
  return jsonb_build_object('status','committed','receipt_id',v_receipt,
    'claim',whimwren_private.work_claim_view(c),
    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch);
end $$;

create or replace function whimwren_private.work_claim_shorten_lease_v1(p_token_hash text, p_input jsonb)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $$
declare v_binding public.whimwren_agent_bindings%rowtype;
  c whimwren_private.work_claims_v1%rowtype;
  v_scope text:=coalesce(p_input->>'scope','global');
  v_claim_id uuid; v_access text; v_receipt uuid;
  v_now timestamptz:=pg_catalog.clock_timestamp();
  v_seconds integer; v_target timestamptz; v_previous timestamptz; v_open jsonb;
begin
  if jsonb_typeof(p_input) is distinct from 'object' then
    raise exception 'work_claim_shorten_input_invalid' using errcode='22023'; end if;
  if coalesce(p_input->>'claim_id','') !~* '^[0-9a-f-]{36}$' then
    raise exception 'work_claim_id_invalid' using errcode='22023'; end if;
  if coalesce(p_input->>'shorten_seconds','') !~ '^[0-9]{1,5}$' then
    raise exception 'work_claim_shorten_input_invalid' using errcode='22023'; end if;
  v_seconds:=(p_input->>'shorten_seconds')::integer;
  if v_seconds<60 or v_seconds>7200 then
    raise exception 'work_claim_shorten_input_invalid' using errcode='22023'; end if;
  v_claim_id:=(p_input->>'claim_id')::uuid;
  v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:write',v_scope);
  perform whimwren_private.work_claim_lock(v_binding.user_id);
  perform whimwren_private.work_claim_expire_due(v_binding.user_id);
  select * into c from whimwren_private.work_claims_v1 w where w.user_id=v_binding.user_id
    and w.claim_id=v_claim_id and w.context_key=v_scope for update;
  if not found then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,null,v_claim_id,
      'work_claim_renew','work_claim_not_found',null); end if;
  v_access:=whimwren_private.work_claim_lease_access_v1(c,v_binding.id,p_input);
  if v_access not in ('holder','key') then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew',v_access,
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  if c.status='EXPIRED' then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_expired',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  if c.status<>'ACTIVE' then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_not_active',
      jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  if exists(select 1 from public.whimwren_memories m where m.user_id=c.user_id
      and m.id=c.task_id and m.lifecycle_status<>'active') then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_task_closed',jsonb_build_object('task_id',c.task_id,
        'open_prs',whimwren_private.work_claim_open_prs_v1(c),
        'next_step','The Task is closed. Stop this work, close its open pull requests, then release this claim.')); end if;
  -- A keyed claim is shortened only by a caller presenting its current key; no key
  -- path bypasses the guarded check above or below.
  if c.lease_key_hash is not null then
    if nullif(p_input->>'lease_key','') is null then
      return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
        'work_claim_renew','work_claim_lease_key_required',
        jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
    if whimwren_private.work_claim_lease_key_hash_v1(p_input->>'lease_key')<>c.lease_key_hash then
      return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
        'work_claim_renew','work_claim_lease_key_invalid',
        jsonb_build_object('claim',whimwren_private.work_claim_view(c))); end if;
  end if;
  -- Never drop a queue place of an open served pull request: that is what the lease pin
  -- protects. Release (or wait for the PR to end) is the path.
  v_open:=whimwren_private.work_claim_open_prs_v1(c);
  if exists(select 1 from jsonb_array_elements(v_open) o where coalesce((o->>'served')::boolean,false)) then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_shorten_lease_pr_open',jsonb_build_object('claim',whimwren_private.work_claim_view(c),
        'open_prs',v_open,
        'next_step','This claim served an open pull request. Keep the lease until the pull request ends, or release the claim after it closes.')); end if;
  v_target:=v_now+make_interval(secs=>v_seconds);
  if v_target>=c.expires_at or v_target>c.hard_deadline_at then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,c.task_id,c.claim_id,
      'work_claim_renew','work_claim_shorten_lease_not_shorter',jsonb_build_object('claim',whimwren_private.work_claim_view(c),
        'expires_at',c.expires_at,'hard_deadline_at',c.hard_deadline_at)); end if;
  v_previous:=c.expires_at;
  update whimwren_private.work_claims_v1 set expires_at=v_target,lease_version=lease_version+1,updated_at=v_now
    where claim_id=c.claim_id returning * into c;
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(v_binding.user_id,v_binding.id,c.context_key,'work_claim_renew','work_claim',c.claim_id::text,c.fence,
    jsonb_build_object('receipt_kind','WORK_CLAIM_LEASE_SHORTENED','claim_id',c.claim_id,'task_id',c.task_id,
      'fence',c.fence,'lease_version',c.lease_version,'previous_expires_at',v_previous,'expires_at',c.expires_at,
      'hard_deadline_at',c.hard_deadline_at,'via_lease_key',v_access='key'))
  returning id into v_receipt;
  return jsonb_build_object('status','committed','receipt_id',v_receipt,'previous_expires_at',v_previous,
    'claim',whimwren_private.work_claim_view(c));
end $$;

revoke all on function
  whimwren_private.work_claim_key_ack_grace_v1(),
  whimwren_private.work_claim_key_unconfirmed_v1(whimwren_private.work_claims_v1),
  whimwren_private.work_claim_key_ack_v1(text,jsonb),
  whimwren_private.work_claim_shorten_lease_v1(text,jsonb)
  from public, anon, authenticated, service_role, clued_worker_gateway;

notify pgrst,'reload schema';
