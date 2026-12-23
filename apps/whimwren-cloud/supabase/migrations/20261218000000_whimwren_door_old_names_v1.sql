-- whimwren door old names (task 3759e4ec; PLAN-3759e4ec-20261217.md §4.2 甲).
--
-- 20261217000000_whimwren_db_rename_expand_v1 rewrote every stored function body through pg_get_functiondef,
-- including its string literals. The two identity doors list the RPC names they admit as string literals, so
-- the old clued_work_* / clued_owner_grant_* names turned into whimwren_*_v1 and callers that still send the
-- old name (clued-lease.mjs, the hosted CI worker contract, older Workers) are refused with rpc_not_listed.
-- This migration widens both doors: every old name keeps being admitted and is dispatched to the renamed
-- whimwren_* RPC. The function signatures stay the same, so no revoke/grant changes; whimwren_oauth_call is
-- left alone (separate change). Each anchor must occur exactly once in the current definition or the
-- migration aborts instead of silently rewriting the wrong text.

-- 1. public.whimwren_script_identity_rpc_v1(uuid,text,text,jsonb): whitelist, scope branch, dispatch.
do $patch$
declare
  src text := pg_get_functiondef('public.whimwren_script_identity_rpc_v1(uuid,text,text,jsonb)'::regprocedure);
  out text := src;
  a1 text := $a$  if p_rpc is null or p_rpc not in ('whimwren_work_claim_v1','whimwren_work_renew_v1','whimwren_work_release_v1',
      'whimwren_work_takeover_v1','whimwren_work_verify_v1') then$a$;
  r1 text := $r$  if p_rpc is null or p_rpc not in ('whimwren_work_claim_v1','whimwren_work_renew_v1','whimwren_work_release_v1',
      'whimwren_work_takeover_v1','whimwren_work_verify_v1','clued_work_claim_v1','clued_work_renew_v1','clued_work_release_v1',
      'clued_work_takeover_v1','clued_work_verify_v1') then$r$;
  a2 text := $a$          case when p_rpc='whimwren_work_verify_v1' then 'context:read' else 'context:write' end,v_scope);$a$;
  r2 text := $r$          case when p_rpc in ('whimwren_work_verify_v1','clued_work_verify_v1') then 'context:read' else 'context:write' end,v_scope);$r$;
  a3 text := $a$  v_result:=case p_rpc
    when 'whimwren_work_claim_v1' then public.whimwren_work_claim_v1(v_proof,p_input)
    when 'whimwren_work_renew_v1' then public.whimwren_work_renew_v1(v_proof,p_input)
    when 'whimwren_work_release_v1' then public.whimwren_work_release_v1(v_proof,p_input)
    when 'whimwren_work_takeover_v1' then public.whimwren_work_takeover_v1(v_proof,p_input)
    else public.whimwren_work_verify_v1(v_proof,p_input) end;$a$;
  r3 text := $r$  v_result:=case p_rpc
    when 'whimwren_work_claim_v1' then public.whimwren_work_claim_v1(v_proof,p_input)
    when 'whimwren_work_renew_v1' then public.whimwren_work_renew_v1(v_proof,p_input)
    when 'whimwren_work_release_v1' then public.whimwren_work_release_v1(v_proof,p_input)
    when 'whimwren_work_takeover_v1' then public.whimwren_work_takeover_v1(v_proof,p_input)
    when 'clued_work_claim_v1' then public.whimwren_work_claim_v1(v_proof,p_input)
    when 'clued_work_renew_v1' then public.whimwren_work_renew_v1(v_proof,p_input)
    when 'clued_work_release_v1' then public.whimwren_work_release_v1(v_proof,p_input)
    when 'clued_work_takeover_v1' then public.whimwren_work_takeover_v1(v_proof,p_input)
    when 'clued_work_verify_v1' then public.whimwren_work_verify_v1(v_proof,p_input)
    else public.whimwren_work_verify_v1(v_proof,p_input) end;$r$;
begin
  if (length(src)-length(replace(src,a1,'')))<>length(a1) then
    raise exception 'whimwren_door_old_names_anchor_mismatch: whimwren_script_identity_rpc_v1 whitelist'; end if;
  out:=replace(out,a1,r1);
  if (length(src)-length(replace(src,a2,'')))<>length(a2) then
    raise exception 'whimwren_door_old_names_anchor_mismatch: whimwren_script_identity_rpc_v1 scope'; end if;
  out:=replace(out,a2,r2);
  if (length(src)-length(replace(src,a3,'')))<>length(a3) then
    raise exception 'whimwren_door_old_names_anchor_mismatch: whimwren_script_identity_rpc_v1 dispatch'; end if;
  out:=replace(out,a3,r3);
  if out=src then
    raise exception 'whimwren_door_old_names_noop: whimwren_script_identity_rpc_v1'; end if;
  execute out;
end $patch$;

-- 2. public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb): whitelist and dispatch.
do $patch$
declare
  src text := pg_get_functiondef('public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)'::regprocedure);
  out text := src;
  a1 text := $a$  if p_rpc is null or p_rpc not in ('whimwren_owner_grant_admission_door_v1','whimwren_owner_grant_door_consume_v1',
      'whimwren_work_claim_adopt_v1','whimwren_work_claims_active_v1','whimwren_work_merge_slot_holders_v1',
      'whimwren_work_merge_slot_return_v1','whimwren_work_merge_slot_touch_v1','whimwren_work_verify_v1') then$a$;
  r1 text := $r$  if p_rpc is null or p_rpc not in ('whimwren_owner_grant_admission_door_v1','whimwren_owner_grant_door_consume_v1',
      'whimwren_work_claim_adopt_v1','whimwren_work_claims_active_v1','whimwren_work_merge_slot_holders_v1',
      'whimwren_work_merge_slot_return_v1','whimwren_work_merge_slot_touch_v1','whimwren_work_verify_v1',
      'clued_owner_grant_admission_door_v1','clued_owner_grant_door_consume_v1','clued_work_claim_adopt_v1',
      'clued_work_claims_active_v1','clued_work_merge_slot_holders_v1','clued_work_merge_slot_return_v1',
      'clued_work_merge_slot_touch_v1','clued_work_verify_v1') then$r$;
  a2 text := $a$  v_result:=case p_rpc
    when 'whimwren_owner_grant_admission_door_v1' then public.whimwren_owner_grant_admission_door_v1(v_proof,p_input)
    when 'whimwren_owner_grant_door_consume_v1' then public.whimwren_owner_grant_door_consume_v1(v_proof,p_input)
    when 'whimwren_work_claim_adopt_v1' then public.whimwren_work_claim_adopt_v1(v_proof,p_input)
    when 'whimwren_work_claims_active_v1' then public.whimwren_work_claims_active_v1(v_proof,p_input)
    when 'whimwren_work_merge_slot_holders_v1' then public.whimwren_work_merge_slot_holders_v1(v_proof,p_input)
    when 'whimwren_work_merge_slot_return_v1' then public.whimwren_work_merge_slot_return_v1(v_proof,p_input)
    when 'whimwren_work_merge_slot_touch_v1' then public.whimwren_work_merge_slot_touch_v1(v_proof,p_input)
    else public.whimwren_work_verify_v1(v_proof,p_input) end;$a$;
  r2 text := $r$  v_result:=case p_rpc
    when 'whimwren_owner_grant_admission_door_v1' then public.whimwren_owner_grant_admission_door_v1(v_proof,p_input)
    when 'whimwren_owner_grant_door_consume_v1' then public.whimwren_owner_grant_door_consume_v1(v_proof,p_input)
    when 'whimwren_work_claim_adopt_v1' then public.whimwren_work_claim_adopt_v1(v_proof,p_input)
    when 'whimwren_work_claims_active_v1' then public.whimwren_work_claims_active_v1(v_proof,p_input)
    when 'whimwren_work_merge_slot_holders_v1' then public.whimwren_work_merge_slot_holders_v1(v_proof,p_input)
    when 'whimwren_work_merge_slot_return_v1' then public.whimwren_work_merge_slot_return_v1(v_proof,p_input)
    when 'whimwren_work_merge_slot_touch_v1' then public.whimwren_work_merge_slot_touch_v1(v_proof,p_input)
    when 'clued_owner_grant_admission_door_v1' then public.whimwren_owner_grant_admission_door_v1(v_proof,p_input)
    when 'clued_owner_grant_door_consume_v1' then public.whimwren_owner_grant_door_consume_v1(v_proof,p_input)
    when 'clued_work_claim_adopt_v1' then public.whimwren_work_claim_adopt_v1(v_proof,p_input)
    when 'clued_work_claims_active_v1' then public.whimwren_work_claims_active_v1(v_proof,p_input)
    when 'clued_work_merge_slot_holders_v1' then public.whimwren_work_merge_slot_holders_v1(v_proof,p_input)
    when 'clued_work_merge_slot_return_v1' then public.whimwren_work_merge_slot_return_v1(v_proof,p_input)
    when 'clued_work_merge_slot_touch_v1' then public.whimwren_work_merge_slot_touch_v1(v_proof,p_input)
    when 'clued_work_verify_v1' then public.whimwren_work_verify_v1(v_proof,p_input)
    else public.whimwren_work_verify_v1(v_proof,p_input) end;$r$;
begin
  if (length(src)-length(replace(src,a1,'')))<>length(a1) then
    raise exception 'whimwren_door_old_names_anchor_mismatch: whimwren_ci_hosted_rpc_v1 whitelist'; end if;
  out:=replace(out,a1,r1);
  if (length(src)-length(replace(src,a2,'')))<>length(a2) then
    raise exception 'whimwren_door_old_names_anchor_mismatch: whimwren_ci_hosted_rpc_v1 dispatch'; end if;
  out:=replace(out,a2,r2);
  if out=src then
    raise exception 'whimwren_door_old_names_noop: whimwren_ci_hosted_rpc_v1'; end if;
  execute out;
end $patch$;

notify pgrst,'reload schema';
