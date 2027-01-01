-- whimwren-release: breaking 改名一次切换：库只认 whimwren 名，新代码随同一次发布上线
-- Whimwren rename, one switch: the last names the database still accepted or answered in the earlier spelling.
--
-- The Worker and the CI of the same release send and read only the new names, so there is no step that accepts both:
-- the gateway login, hosted CI resource, CI check names, scan-start grant, lease key form, goal delivery, owner anchor,
-- dataset split continuation and M2 authorization profile names; and the Grant door alias, which nothing calls now that
-- the upgrader's grant-client uses the new name.
--
-- Kept on purpose: functions that re-read stored history, values that went into a stored digest, and the merge train
-- key, which changes on its own when no pull request is in the train.
--
-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body that
-- already holds the replacement is skipped. The old definitions are saved first in whimwren_private.b8_fn14_backup_v1
-- (kind one_switch_function); rollback/20270101170000_whimwren_one_switch_v1.rollback.sql puts them back.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.one_switch_patch(sig text, anchor text, replacement text, hits integer default 1) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if strpos(body, anchor) = 0 and (replacement = '' or strpos(body, replacement) > 0) then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * hits then
    raise exception 'whimwren_one_switch_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

do $do$
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'one_switch_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
  from unnest(array[
    'whimwren_private.authorization_writer_gateway_hint_v2(text)',
    'public.whimwren_mcp_currentness_g6_gate(text,jsonb)',
    'public.whimwren_owner_notify_due_v1(text,jsonb)',
    'public.whimwren_owner_notify_report_v1(text,jsonb)',
    'public.whimwren_worker_due_v1(text)',
    'whimwren_private.ci_hosted_resource_ok_v1(text)',
    'whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
    'whimwren_private.ci_scan_start_begin_v1(public.whimwren_agent_bindings,whimwren_private.ci_scan_start_policies_v1,jsonb,text,text,text)',
    'whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    'whimwren_private.ci_train_wire_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    'whimwren_private.dataset_split_grant_correction_context_v1(uuid,uuid)',
    'whimwren_private.task_goal_delivery_validate_v1(jsonb)',
    'public.whimwren_model_dataset_split_owner_anchor_refs_candidate(text,jsonb)',
    'public.whimwren_model_m2_qualification_issue_candidate(text,jsonb)',
    'whimwren_private.work_claim_execution_key_error_v1(whimwren_private.work_claims_v1,uuid,text)',
    'whimwren_private.work_claim_free_handover_v1(text,jsonb)',
    'whimwren_private.work_claim_receiver_collect_v1(text,jsonb)',
    'whimwren_private.work_claim_ref_valid_v1(jsonb)',
    'whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
    'public.clued_owner_grant_door_consume_v1(text,jsonb)'
  ]) s(sig)
  join pg_catalog.pg_proc p on p.oid = to_regprocedure(s.sig)
  on conflict do nothing;
  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'one_switch_resource_kind', kind, jsonb_build_object('note', note, 'doors', to_jsonb(doors))
  from whimwren_private.work_claim_resource_kinds where kind in ('storage', 'ci-hosted')
  on conflict do nothing;

  perform pg_temp.one_switch_patch('whimwren_private.authorization_writer_gateway_hint_v2(text)',
    $p$coalesce(current_setting('role',true), '') not in ('clued_worker_gateway', 'whimwren_worker_gateway')$p$,
    $p$coalesce(current_setting('role',true), '') <> 'whimwren_worker_gateway'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.authorization_writer_gateway_hint_v2(text)',
    $p$coalesce(claims->>'role', '') not in ('clued_worker_gateway', 'whimwren_worker_gateway')$p$,
    $p$coalesce(claims->>'role', '') <> 'whimwren_worker_gateway'$p$);
  perform pg_temp.one_switch_patch('public.whimwren_mcp_currentness_g6_gate(text,jsonb)',
    $p$coalesce(pg_catalog.current_setting('role',true), '') not in ('clued_worker_gateway', 'whimwren_worker_gateway')$p$,
    $p$coalesce(pg_catalog.current_setting('role',true), '') <> 'whimwren_worker_gateway'$p$);
  perform pg_temp.one_switch_patch('public.whimwren_mcp_currentness_g6_gate(text,jsonb)',
    $p$coalesce(g6_transport_claims->>'role', '') not in ('clued_worker_gateway', 'whimwren_worker_gateway')$p$,
    $p$coalesce(g6_transport_claims->>'role', '') <> 'whimwren_worker_gateway'$p$);
  perform pg_temp.one_switch_patch('public.whimwren_owner_notify_due_v1(text,jsonb)',
    $p$coalesce(current_setting('role',true), '') not in ('clued_worker_gateway', 'whimwren_worker_gateway')$p$,
    $p$coalesce(current_setting('role',true), '') <> 'whimwren_worker_gateway'$p$);
  perform pg_temp.one_switch_patch('public.whimwren_owner_notify_report_v1(text,jsonb)',
    $p$coalesce(current_setting('role',true), '') not in ('clued_worker_gateway', 'whimwren_worker_gateway')$p$,
    $p$coalesce(current_setting('role',true), '') <> 'whimwren_worker_gateway'$p$);
  perform pg_temp.one_switch_patch('public.whimwren_worker_due_v1(text)',
    $p$coalesce(current_setting('role',true), '') not in ('clued_worker_gateway', 'whimwren_worker_gateway')$p$,
    $p$coalesce(current_setting('role',true), '') <> 'whimwren_worker_gateway'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.ci_hosted_resource_ok_v1(text)',
    $p$/(clued|whimwren)-admission/$p$,
    $p$/whimwren-admission/$p$);
  perform pg_temp.one_switch_patch('whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
    $p$'kooyumi-admission-verified','kooyumi-merge-slot','kooyumi-work-admission',$p$,
    $p$$p$, 2);
  perform pg_temp.one_switch_patch('whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
    $p$in ('kooyumi-merge-slot','whimwren-merge-slot')$p$,
    $p$= 'whimwren-merge-slot'$p$, 2);
  perform pg_temp.one_switch_patch('whimwren_private.ci_scan_start_begin_v1(public.whimwren_agent_bindings,whimwren_private.ci_scan_start_policies_v1,jsonb,text,text,text)',
    $p$'clued.ci-scan-start-grant/2' else 'clued.ci-scan-start-grant/1'$p$,
    $p$'whimwren.ci-scan-start-grant/2' else 'whimwren.ci-scan-start-grant/1'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    $p$case when payload#>>'{independent_identity,check_name}'='whimwren-work-admission'
      then 'whimwren-work-admission' else 'kooyumi-work-admission' end);$p$,
    $p$'whimwren-work-admission');$p$);
  perform pg_temp.one_switch_patch('whimwren_private.ci_train_wire_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    $p$case when check_effect->>'checkName' in ('whimwren-work-admission','kooyumi-work-admission')
      then check_effect->>'checkName' else 'kooyumi-work-admission' end);$p$,
    $p$'whimwren-work-admission');$p$);
  perform pg_temp.one_switch_patch('whimwren_private.dataset_split_grant_correction_context_v1(uuid,uuid)',
    $p$'clued.dataset-split-native-binding-continuation.v1'$p$,
    $p$'whimwren.dataset-split-native-binding-continuation.v1'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.task_goal_delivery_validate_v1(jsonb)',
    $p$'clued.task-goal-delivery/1'$p$,
    $p$'whimwren.task-goal-delivery/1'$p$);
  perform pg_temp.one_switch_patch('public.whimwren_model_dataset_split_owner_anchor_refs_candidate(text,jsonb)',
    $p$"clued.model-owner-anchor-refs/1"$p$,
    $p$"whimwren.model-owner-anchor-refs/1"$p$);
  perform pg_temp.one_switch_patch('public.whimwren_model_m2_qualification_issue_candidate(text,jsonb)',
    $p$'clued.model-experiment-authorization-profile/2'$p$,
    $p$'whimwren.model-experiment-authorization-profile/2'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.work_claim_execution_key_error_v1(whimwren_private.work_claims_v1,uuid,text)',
    $p$'^(?:clued|whimwren)_lk_[0-9a-f]{64}$'$p$,
    $p$'^whimwren_lk_[0-9a-f]{64}$'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.work_claim_free_handover_v1(text,jsonb)',
    $p$'^(?:clued|whimwren)_lk_[0-9a-f]{64}$'$p$,
    $p$'^whimwren_lk_[0-9a-f]{64}$'$p$, 2);
  perform pg_temp.one_switch_patch('whimwren_private.work_claim_receiver_collect_v1(text,jsonb)',
    $p$'^(?:clued|whimwren)_lk_[0-9a-f]{64}$'$p$,
    $p$'^whimwren_lk_[0-9a-f]{64}$'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.work_claim_ref_valid_v1(jsonb)',
    $p$'^(?:clued|whimwren)_lk_[0-9a-f]{64}$'$p$,
    $p$'^whimwren_lk_[0-9a-f]{64}$'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
    $p$when 'work-admission' then 'kooyumi-work-admission'$p$,
    $p$when 'work-admission' then 'whimwren-work-admission'$p$);
  perform pg_temp.one_switch_patch('whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
    $p$when 'control-admission' then 'kooyumi-admission-verified' when 'control-merge-slot' then 'kooyumi-merge-slot' end;$p$,
    $p$when 'control-admission' then 'whimwren-admission-verified' when 'control-merge-slot' then 'whimwren-merge-slot' end;$p$);
  perform pg_temp.one_switch_patch('whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
    $p$if check_name is null or not (v->>'check_name'=check_name
    or check_name='kooyumi-work-admission' and v->>'check_name'='whimwren-work-admission'
    or check_name='kooyumi-admission-verified' and v->>'check_name'='whimwren-admission-verified'
    or check_name='kooyumi-merge-slot' and v->>'check_name'='whimwren-merge-slot') then return false; end if;
  check_name:=v->>'check_name';$p$,
    $p$if check_name is null or v->>'check_name' is distinct from check_name then return false; end if;$p$);

  alter table whimwren_private.ci_publish_keys_v1 drop constraint ci_publish_keys_v1_check_name_check,
    add constraint ci_publish_keys_v1_check_name_check check (check_name = any (array['gitleaks', 'trivy',
      'contract-placement', 'whimwren-admission-verified', 'whimwren-merge-slot', 'whimwren-work-admission']));

  update whimwren_private.work_claim_resource_kinds set
    doors = array_replace(doors, 'clued-storage', 'whimwren-storage'),
    note = replace(replace(note, 'clued_storage_', 'whimwren_storage_'), ' (clued-admission still accepted)', '')
  where kind in ('storage', 'ci-hosted');

  comment on table public.whimwren_memories is
    'User-owned Whimwren memories exposed through authenticated RLS only.';
  comment on function public.whimwren_oauth_call(text,jsonb) is
    'Dispatches an authenticated Supabase OAuth client to its private, revocable Whimwren Binding.';
  comment on table whimwren_private.context_archive_batches_v1 is
    'Index of context archive batches. Kept permanently; member_ids is emptied once the batch is archived.';
  declare c text;
  begin
    for c in select a.attname from pg_attribute a
      where a.attrelid = 'whimwren_private.ci_nodes_v1'::regclass
        and col_description(a.attrelid, a.attnum) = 'Deprecated (DESIGN G5): never written; liveness is clued_private.ci_node_liveness_v1.' loop
      execute format('comment on column whimwren_private.ci_nodes_v1.%I is %L', c,
        'Deprecated (DESIGN G5): never written; liveness is whimwren_private.ci_node_liveness_v1.');
    end loop;
  end;

  drop function if exists public.clued_owner_grant_door_consume_v1(text, jsonb);
end $do$;

notify pgrst, 'reload schema';
