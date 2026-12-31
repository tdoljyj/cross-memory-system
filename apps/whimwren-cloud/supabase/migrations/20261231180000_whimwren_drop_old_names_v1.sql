-- Whimwren rename, last step: the database stops accepting the earlier names and answers only with the new ones.
--
-- Every sender has used the new names since #2191, so the second name is removed from: node commands, connection renewal
-- and self check, node qualification, profile and facts, publication identity and job, the green record, the previous
-- fleet interface, the release door path, the hosted CI environment and RPC names, the public and script tool names, the
-- session and storage demand proof prefixes and the integration actor value. The /1 storage disclosure texts stay
-- as confirmed (a new text is a new disclosure version, which /2 already is).
--
-- Kept on purpose: functions that translate or re-read stored history; the stored previous-interface evidence
-- (fleet_require_previous_interface_v1); hosted identity resources already granted (ci_hosted_resource_ok_v1); the merge
-- train key and the scan-start grant names; the earlier gateway login, which is checked until that role itself is
-- removed; lease keys and the public contract values that wait for a new contract version.
--
-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body that
-- already holds the replacement is skipped. The old definitions are saved first in whimwren_private.b8_fn14_backup_v1
-- (kind drop_old_name_function, node profiles under drop_old_name_profile); rollback/20261231180000_whimwren_drop_old_names_v1.rollback.sql puts them back.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.old_name_patch(sig text, anchor text, replacement text, hits integer default 1) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if strpos(body, anchor) = 0 and (replacement = '' or strpos(body, replacement) > 0) then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * hits then
    raise exception 'whimwren_drop_old_names_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

create or replace function pg_temp.old_name_strip(sig text, pattern text) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  execute regexp_replace(body, pattern, '', 'g');
end $fn$;

do $do$
declare
  left_over text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'drop_old_name_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
  from unnest(array[
    'public.whimwren_ci_connection_renew_v1(jsonb)',
    'public.whimwren_ci_node_command_v1(text,jsonb,jsonb,jsonb)',
    'public.whimwren_ci_connection_self_v1(text,jsonb)',
    'whimwren_private.ci_green_record_valid_v1(jsonb)',
    'whimwren_private.ci_node_heartbeat_v1(public.whimwren_agent_bindings,jsonb)',
    'whimwren_private.ci_node_qualify_v1(uuid,uuid,uuid,jsonb,text)',
    'whimwren_private.ci_profile_v1(jsonb)',
    'whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    'whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
    'whimwren_private.fleet_previous_interface_record_v1(jsonb)',
    'whimwren_private.release_door_resource_ok_v1(text,text,text)',
    'public.whimwren_mcp_search_context(text,jsonb)',
    'whimwren_private.resolve_session(uuid,uuid,text,text)',
    'whimwren_private.session_context_input(text,text,jsonb)',
    'whimwren_private.ii_pub_whimwren_storage_refresh_worker_v1(text,jsonb)',
    'whimwren_private.storage_demand_proof_current_v1(text,text)',
    'public.whimwren_admin_integration_v1(jsonb)',
    'whimwren_private.integration_reauth_mark_core_v1(jsonb,uuid,jsonb,text,text)',
    'whimwren_private.integration_revoke_core_v1(jsonb,uuid,jsonb,text,text,uuid[],timestamp with time zone,timestamp with time zone)',
    'public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
    'public.whimwren_oauth_call(text,jsonb)',
    'public.whimwren_script_identity_rpc_v1(uuid,text,text,jsonb)',
    'public.clued_owner_grant_door_consume_v1(text,jsonb)'
  ]) s(sig) join pg_catalog.pg_proc p on p.oid = to_regprocedure(s.sig)
  on conflict do nothing;

  -- Stored node profiles move to the new schema name before the old one stops being valid.
  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'drop_old_name_profile', n.node_id::text, jsonb_build_object('schema', n.profile->>'schema')
  from whimwren_private.ci_nodes_v1 n where n.profile->>'schema' = 'clued.ci-node-profile/1'
  on conflict do nothing;
  update whimwren_private.ci_nodes_v1 set profile = jsonb_set(profile, '{schema}', '"whimwren.ci-node-profile/1"'::jsonb)
  where profile->>'schema' = 'clued.ci-node-profile/1';

  perform pg_temp.old_name_patch('public.whimwren_ci_connection_renew_v1(jsonb)',
    $p$not in ('whimwren.ci-connection-renew/1','clued.ci-connection-renew/1')$p$,
    $p$<>'whimwren.ci-connection-renew/1'$p$);
  perform pg_temp.old_name_patch('public.whimwren_ci_node_command_v1(text,jsonb,jsonb,jsonb)',
    $p$not in ('whimwren.ci-node-command/1','clued.ci-node-command/1')$p$,
    $p$<>'whimwren.ci-node-command/1'$p$);
  perform pg_temp.old_name_patch('public.whimwren_ci_connection_self_v1(text,jsonb)',
    $p$'clued.ci.connection-self/1'$p$,
    $p$'whimwren.ci.connection-self/1'$p$);
  perform pg_temp.old_name_patch('whimwren_private.ci_green_record_valid_v1(jsonb)',
    $p$not in ('"clued.independent-ci.green-ledger/1"'::jsonb,'"whimwren.independent-ci.green-ledger/1"'::jsonb)$p$,
    $p$<>'"whimwren.independent-ci.green-ledger/1"'::jsonb$p$);
  perform pg_temp.old_name_patch('whimwren_private.ci_node_heartbeat_v1(public.whimwren_agent_bindings,jsonb)',
    $p$(v_facts->>'contract'='clued.independent-ci.fleet-facts/1' or v_facts->>'contract'='whimwren.independent-ci.fleet-facts/1')$p$,
    $p$v_facts->>'contract'='whimwren.independent-ci.fleet-facts/1'$p$);
  perform pg_temp.old_name_patch('whimwren_private.ci_node_qualify_v1(uuid,uuid,uuid,jsonb,text)',
    $p$not in ('whimwren.ci-node-qualification/1','clued.ci-node-qualification/1')$p$,
    $p$<>'whimwren.ci-node-qualification/1'$p$);
  perform pg_temp.old_name_patch('whimwren_private.ci_node_qualify_v1(uuid,uuid,uuid,jsonb,text)',
    $p$not in ('whimwren.ci-node-qualification-report/1','clued.ci-node-qualification-report/1')$p$,
    $p$<>'whimwren.ci-node-qualification-report/1'$p$);
  perform pg_temp.old_name_patch('whimwren_private.ci_profile_v1(jsonb)',
    $p$not in ('whimwren.ci-node-profile/1','clued.ci-node-profile/1')$p$,
    $p$<>'whimwren.ci-node-profile/1'$p$);
  perform pg_temp.old_name_patch('whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    $p$payload#>>'{independent_identity,schema}' is distinct from 'clued.independent-ci.publication-identity/1' and $p$,
    $p$$p$);
  perform pg_temp.old_name_patch('whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    $p$payload#>>'{independent_identity,job,contract}' is distinct from 'clued.independent-ci.job/3' and $p$,
    $p$$p$);
  perform pg_temp.old_name_patch('whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
    $p$v->>'schema' is distinct from 'clued.independent-ci.publication-identity/1' and $p$,
    $p$$p$);
  perform pg_temp.old_name_patch('whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
    $p$j->>'contract' is distinct from 'clued.independent-ci.job/3' and $p$,
    $p$$p$);
  perform pg_temp.old_name_patch('whimwren_private.fleet_previous_interface_record_v1(jsonb)',
    $p$not in ('whimwren.fleet-previous-interface.v1','clued.fleet-previous-interface.v1')$p$,
    $p$<>'whimwren.fleet-previous-interface.v1'$p$);
  perform pg_temp.old_name_patch('whimwren_private.release_door_resource_ok_v1(text,text,text)',
    $p$apps/(clued|whimwren)-cloud/$p$,
    $p$apps/whimwren-cloud/$p$);
  perform pg_temp.old_name_patch('public.whimwren_mcp_search_context(text,jsonb)',
    $p$(?:clued|whimwren)_ses_$p$,
    $p$whimwren_ses_$p$);
  perform pg_temp.old_name_patch('whimwren_private.resolve_session(uuid,uuid,text,text)',
    $p$(?:clued|whimwren)_ses_$p$,
    $p$whimwren_ses_$p$);
  perform pg_temp.old_name_patch('whimwren_private.session_context_input(text,text,jsonb)',
    $p$(?:clued|whimwren)_ses_$p$,
    $p$whimwren_ses_$p$);
  perform pg_temp.old_name_patch('whimwren_private.ii_pub_whimwren_storage_refresh_worker_v1(text,jsonb)',
    $p$(?:clued|whimwren)_srp_$p$,
    $p$whimwren_srp_$p$);
  perform pg_temp.old_name_patch('whimwren_private.storage_demand_proof_current_v1(text,text)',
    $p$(?:clued|whimwren)_srp_$p$,
    $p$whimwren_srp_$p$);
  perform pg_temp.old_name_patch('public.whimwren_admin_integration_v1(jsonb)',
    $p$v_input->>'revoked_by' in ('CLUED','POLICY','SECURITY')$p$,
    $p$v_input->>'revoked_by' in ('WHIMWREN','POLICY','SECURITY')$p$);
  perform pg_temp.old_name_patch('public.whimwren_admin_integration_v1(jsonb)',
    $p$v_input->>'raised_by' in ('CLUED','POLICY','SECURITY')$p$,
    $p$v_input->>'raised_by' in ('WHIMWREN','POLICY','SECURITY')$p$);
  perform pg_temp.old_name_patch('whimwren_private.integration_reauth_mark_core_v1(jsonb,uuid,jsonb,text,text)',
    $p$('CLUED','POLICY','SECURITY','SERVER')$p$,
    $p$('WHIMWREN','POLICY','SECURITY','SERVER')$p$);
  perform pg_temp.old_name_patch('whimwren_private.integration_revoke_core_v1(jsonb,uuid,jsonb,text,text,uuid[],timestamp with time zone,timestamp with time zone)',
    $p$('USER','USER_VIA_HOST','CLUED','POLICY','SECURITY')$p$,
    $p$('USER','USER_VIA_HOST','WHIMWREN','POLICY','SECURITY')$p$);
  perform pg_temp.old_name_patch('public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
    $p$not in ('clued-admission','whimwren-admission')$p$,
    $p$<>'whimwren-admission'$p$);
  perform pg_temp.old_name_patch('public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
    $p$and r.resources in (array[v_resource],array[replace(v_resource,'/whimwren-admission/','/clued-admission/')])$p$,
    $p$and r.resources = array[v_resource]$p$);

  perform pg_temp.old_name_strip('public.whimwren_oauth_call(text,jsonb)',
    $p$,\s*'clued_[a-z0-9_]+'(?=\s+then)$p$);
  perform pg_temp.old_name_strip('public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
    $p$\s*when 'clued_[a-z0-9_]+' then public\.[a-z0-9_]+\(v_proof,p_input\)$p$);
  perform pg_temp.old_name_strip('public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
    $p$,\s*'clued_[a-z0-9_]+'$p$);
  perform pg_temp.old_name_strip('public.whimwren_script_identity_rpc_v1(uuid,text,text,jsonb)',
    $p$\s*when 'clued_[a-z0-9_]+' then public\.[a-z0-9_]+\(v_proof,p_input\)$p$);
  perform pg_temp.old_name_strip('public.whimwren_script_identity_rpc_v1(uuid,text,text,jsonb)',
    $p$,\s*'clued_[a-z0-9_]+'$p$);

  -- Nothing patched by name above may still name the earlier brand, apart from the two translators it keeps.
  select string_agg(p.oid::regprocedure::text, ', ') into left_over from pg_catalog.pg_proc p
  where p.oid in (to_regprocedure('public.whimwren_oauth_call(text,jsonb)'),
      to_regprocedure('public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)'),
      to_regprocedure('public.whimwren_script_identity_rpc_v1(uuid,text,text,jsonb)'))
    and p.prosrc ~* 'clued';
  if left_over is null then
    select string_agg(p.oid::regprocedure::text, ', ') into left_over from pg_catalog.pg_proc p
    where p.oid in (to_regprocedure('whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)'),
        to_regprocedure('whimwren_private.work_claim_independent_identity_valid_v1(jsonb)'))
      and p.prosrc ~ 'clued\.independent-ci\.(publication-identity|job)';
  end if;
  if left_over is not null then
    raise exception 'whimwren_drop_old_names_left_over: %', left_over;
  end if;

  -- No integration row carries the old actor value; the checks now name the new one.
  alter table whimwren_private.integration_revocations_v1 drop constraint integration_revocations_v1_revoked_by_check,
    add constraint integration_revocations_v1_revoked_by_check
      check (revoked_by = any (array['USER','USER_VIA_HOST','WHIMWREN','POLICY','SECURITY']));
  alter table whimwren_private.integration_reauth_marks_v1 drop constraint integration_reauth_marks_v1_raised_by_check,
    add constraint integration_reauth_marks_v1_raised_by_check
      check (raised_by = any (array['WHIMWREN','POLICY','SECURITY','SERVER']));
  alter table whimwren_private.ci_hosted_identity_v1 drop constraint ci_hosted_identity_v1_environment_check,
    add constraint ci_hosted_identity_v1_environment_check check (environment = 'whimwren-admission');

  -- The last function that still carried the earlier name: an alias nothing calls (Task 13a59d8d).
  drop function if exists public.clued_owner_grant_door_consume_v1(text, jsonb);
end $do$;
