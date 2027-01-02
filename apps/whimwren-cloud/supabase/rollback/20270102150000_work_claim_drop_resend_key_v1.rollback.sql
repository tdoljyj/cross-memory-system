-- Rollback of 20270102150000_work_claim_drop_resend_key_v1: a replayed claim, takeover or handover collection
-- issues a new key again where key confirmation is off, and claim views carry key_unconfirmed. Writes no data.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;

CREATE OR REPLACE FUNCTION whimwren_private.work_claim_key_ack_grace_v1()
 RETURNS interval
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$ select interval '15 minutes' $function$;

CREATE OR REPLACE FUNCTION whimwren_private.work_claim_key_unconfirmed_v1(c whimwren_private.work_claims_v1)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
    and c.lease_key_hash is not null and c.key_ack_at is null
    and c.key_issued_at is not null
    and pg_catalog.clock_timestamp()>=c.key_issued_at+whimwren_private.work_claim_key_ack_grace_v1()
$function$;

revoke all on function
  whimwren_private.work_claim_key_ack_grace_v1(),
  whimwren_private.work_claim_key_unconfirmed_v1(whimwren_private.work_claims_v1)
  from public, anon, authenticated, service_role;

do $patch$
declare p record; v_oid oid; v_def text; v_count integer;
begin
  for p in select * from (values
    (1,'whimwren_private','work_claim_owner_row_v1',
$a$    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch,
$a$,
$r$    'key_unconfirmed',whimwren_private.work_claim_key_unconfirmed_v1(c),
    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch,
$r$),
    (2,'whimwren_private','work_claim_view',
$a$    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch,
$a$,
$r$    'key_unconfirmed',whimwren_private.work_claim_key_unconfirmed_v1(c),
    'key_ack_at',c.key_ack_at,'key_ack_epoch',c.key_ack_epoch,
$r$),
    (3,'whimwren_private','work_claim_receiver_collect_v1',
$a$  d whimwren_private.work_claim_handover_deliveries_v1;
$a$,
$r$  d whimwren_private.work_claim_handover_deliveries_v1; key text; receipt uuid;
$r$),
    (4,'whimwren_private','work_claim_receiver_collect_v1',
$a$  if d.delivered_at is not null then
    return jsonb_build_object('status','committed','replayed',true,'key_status','not_repeated',
      'claim',whimwren_private.work_claim_view(c),'execution_epoch',c.execution_epoch); end if;
$a$,
$r$  if d.delivered_at is not null and whimwren_private.work_claim_confirm_on_v1(b.id) then
    return jsonb_build_object('status','committed','replayed',true,'key_status','not_repeated',
      'claim',whimwren_private.work_claim_view(c),'execution_epoch',c.execution_epoch); end if;
  if d.delivered_at is not null then
    -- The receiving session can recover an uncertain response with its
    -- private capability. A replay rotates the key; a public ID cannot.
    key:=whimwren_private.work_claim_lease_key_issue_v1(c.claim_id);
    insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
    values(b.user_id,b.id,c.context_key,'work_claim_handover_recover','work_claim',c.claim_id::text,c.fence,
      jsonb_build_object('delivery_id',d.delivery_id,'execution_epoch',c.execution_epoch)) returning id into receipt;
    return jsonb_build_object('status','committed','receipt_id',receipt,'replayed',true,'claim',whimwren_private.work_claim_view(c),
      'lease_key',key,'execution_epoch',c.execution_epoch);
  end if;
$r$),
    (5,'public','whimwren_work_takeover_v1',
$a$  -- A claim that exists is answered with its state only: its key was given once and is not sent again.
  if v_existing.claim_id is not null then
    perform whimwren_private.work_claim_expire_due(v_binding.user_id);
    select * into v_existing from whimwren_private.work_claims_v1 w where w.claim_id=v_existing.claim_id;
    v_result:=whimwren_private.work_claim_replay_logged_v1(v_binding,v_existing,v_hash,'work_claim_takeover');
    return v_result||case when v_result->>'status'='committed'
      then jsonb_build_object('key_status','not_repeated') else '{}'::jsonb end; end if;
$a$,
$r$  if v_existing.claim_id is not null and whimwren_private.work_claim_confirm_on_v1(v_binding.id) then
    perform whimwren_private.work_claim_expire_due(v_binding.user_id);
    select * into v_existing from whimwren_private.work_claims_v1 w where w.claim_id=v_existing.claim_id;
    v_result:=whimwren_private.work_claim_replay_logged_v1(v_binding,v_existing,v_hash,'work_claim_takeover');
    return v_result||case when v_result->>'status'='committed'
      then jsonb_build_object('key_status','not_repeated') else '{}'::jsonb end; end if;
  if v_existing.claim_id is not null and v_existing.lease_key_required and v_existing.status in ('ACTIVE','DRAINING') then
    -- Handed over by the Owner: a replay must not mint a key that displaces the new session's.
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_existing.context_key,v_existing.task_id,
      v_existing.claim_id,'work_claim_takeover','work_claim_lease_key_required',
      jsonb_build_object('claim',whimwren_private.work_claim_view(v_existing))); end if;
  if v_existing.claim_id is not null then
    return whimwren_private.work_claim_with_lease_key_v1(
      whimwren_private.work_claim_replay_logged_v1(v_binding,v_existing,v_hash,'work_claim_takeover')); end if;
$r$),
    (6,'public','whimwren_work_claim_v1',
$a$  -- A claim that exists is answered with its state only: its key was given once and is not sent again.
  if v_existing.claim_id is not null then
    perform whimwren_private.work_claim_expire_due(v_binding.user_id);
    select * into v_existing from whimwren_private.work_claims_v1 w where w.claim_id=v_existing.claim_id;
    v_result:=whimwren_private.work_claim_replay_logged_v1(v_binding,v_existing,v_hash,'work_claim');
    return v_result||case when v_result->>'status'='committed'
      then jsonb_build_object('key_status','not_repeated') else '{}'::jsonb end; end if;
$a$,
$r$  if v_existing.claim_id is not null and whimwren_private.work_claim_confirm_on_v1(v_binding.id) then
    perform whimwren_private.work_claim_expire_due(v_binding.user_id);
    select * into v_existing from whimwren_private.work_claims_v1 w where w.claim_id=v_existing.claim_id;
    v_result:=whimwren_private.work_claim_replay_logged_v1(v_binding,v_existing,v_hash,'work_claim');
    return v_result||case when v_result->>'status'='committed'
      then jsonb_build_object('key_status','not_repeated') else '{}'::jsonb end; end if;
  if v_existing.claim_id is not null and v_existing.lease_key_required and v_existing.status in ('ACTIVE','DRAINING') then
    -- Handed over by the Owner: a replay must not mint a key that displaces the new session's.
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_existing.context_key,v_existing.task_id,
      v_existing.claim_id,'work_claim','work_claim_lease_key_required',
      jsonb_build_object('claim',whimwren_private.work_claim_view(v_existing))); end if;
  if v_existing.claim_id is not null then
    return whimwren_private.work_claim_with_lease_key_v1(
      whimwren_private.work_claim_replay_logged_v1(v_binding,v_existing,v_hash,'work_claim')); end if;
$r$)
  ) as patches(ord,schema_name,function_name,anchor,replacement) order by ord
  loop
    select pr.oid into strict v_oid from pg_catalog.pg_proc pr
      join pg_catalog.pg_namespace n on n.oid=pr.pronamespace
      where n.nspname=p.schema_name and pr.proname=p.function_name;
    v_def:=pg_catalog.pg_get_functiondef(v_oid);
    v_count:=(pg_catalog.length(v_def)-pg_catalog.length(pg_catalog.replace(v_def,p.anchor,'')))
      /pg_catalog.length(p.anchor);
    if v_count<>1 then
      raise exception 'work_claim_drop_resend_anchor_mismatch: % patch % found %',p.function_name,p.ord,v_count;
    end if;
    execute pg_catalog.replace(v_def,p.anchor,p.replacement);
  end loop;
end $patch$;
notify pgrst,'reload schema';
commit;
