-- Whimwren rename: the CI, release and measurement names that the database checks or writes.
--
-- Accepted under both names, because the sender is code that a running node or a pinned workflow still holds. The
-- senders move to the new names after this file is live, and a later file ends the old ones:
--   * node commands (ci-node-command/1), connection renewal (ci-connection-renew/1), node qualification and its report;
--   * the evidence that the previous fleet version still works (fleet-previous-interface.v1);
--   * the release door's migration path, apps/clued-cloud or apps/whimwren-cloud.
-- Changed outright, because nothing sends or reads the old form any more:
--   * train staging refs (whimwren-train/staging and staging-hosted), the required-tests workflow files, and the
--     auxiliary dispatch workflow files;
--   * targeted admission (its contract name and the refs/heads/whimwren-test/ ref);
--   * the names written by the node list hash, the measurement capabilities pair and the clock audit transport read;
--   * the live health URL that the currentness gate compares with, which the attestation already writes as whimwren.com.
--
-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body
-- that already holds the replacement is skipped, so the file can run again. The old definitions are saved first in
-- whimwren_private.b8_fn14_backup_v1 (kind ci_name_function); rollback/20261231150000_whimwren_ci_names_v1.rollback.sql
-- puts them back.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.ci_name_patch(sig text, anchor text, replacement text, hits integer default 1) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if strpos(body, anchor) = 0 and strpos(body, replacement) > 0 then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * hits then
    raise exception 'whimwren_ci_names_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

do $do$
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'ci_name_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
  from unnest(array[
    'public.whimwren_ci_node_command_v1(text,jsonb,jsonb,jsonb)',
    'public.whimwren_ci_connection_renew_v1(jsonb)',
    'whimwren_private.ci_node_qualify_v1(uuid,uuid,uuid,jsonb,text)',
    'whimwren_private.fleet_previous_interface_record_v1(jsonb)',
    'whimwren_private.fleet_require_previous_interface_v1(jsonb,whimwren_private.fleet_accepted_v1)',
    'whimwren_private.release_door_resource_ok_v1(text,text,text)',
    'whimwren_private.ci_targeted_admission_issue_v1(public.whimwren_agent_bindings,jsonb)',
    'whimwren_private.ci_train_auxiliary_v2(whimwren_private.ci_nodes_v1,bigint,text,jsonb,jsonb)',
    'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
    'whimwren_private.ci_train_required_run_command_v2(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,jsonb,jsonb)',
    'whimwren_private.clock_audit_transport_candidate_v1(text,jsonb)',
    'whimwren_private.ci_node_list_refresh_v1(uuid,uuid,uuid,text)',
    'whimwren_private.merge_measurement_capabilities_v1(uuid)',
    'public.whimwren_mcp_audit_receipts(text,jsonb)',
    'public.whimwren_mcp_currentness_g6_gate(text,jsonb)'
  ]) s(sig) join pg_catalog.pg_proc p on p.oid = s.sig::regprocedure
  on conflict do nothing;

  perform pg_temp.ci_name_patch('public.whimwren_ci_node_command_v1(text,jsonb,jsonb,jsonb)',
    $p$p_command->>'protocol' is distinct from 'clued.ci-node-command/1'$p$,
    $p$coalesce(p_command->>'protocol','') not in ('whimwren.ci-node-command/1','clued.ci-node-command/1')$p$);

  perform pg_temp.ci_name_patch('public.whimwren_ci_connection_renew_v1(jsonb)',
    $p$p_input->>'contract' is distinct from 'clued.ci-connection-renew/1'$p$,
    $p$coalesce(p_input->>'contract','') not in ('whimwren.ci-connection-renew/1','clued.ci-connection-renew/1')$p$);

  perform pg_temp.ci_name_patch('whimwren_private.ci_node_qualify_v1(uuid,uuid,uuid,jsonb,text)',
    $p$payload->>'schema' is distinct from 'clued.ci-node-qualification/1'$p$,
    $p$coalesce(payload->>'schema','') not in ('whimwren.ci-node-qualification/1','clued.ci-node-qualification/1')$p$);
  perform pg_temp.ci_name_patch('whimwren_private.ci_node_qualify_v1(uuid,uuid,uuid,jsonb,text)',
    $p$rep->>'schema' is distinct from 'clued.ci-node-qualification-report/1'$p$,
    $p$coalesce(rep->>'schema','') not in ('whimwren.ci-node-qualification-report/1','clued.ci-node-qualification-report/1')$p$);

  perform pg_temp.ci_name_patch('whimwren_private.fleet_previous_interface_record_v1(jsonb)',
    $p$p_evidence->>'contract' is distinct from 'clued.fleet-previous-interface.v1'$p$,
    $p$coalesce(p_evidence->>'contract','') not in ('whimwren.fleet-previous-interface.v1','clued.fleet-previous-interface.v1')$p$);

  perform pg_temp.ci_name_patch('whimwren_private.fleet_require_previous_interface_v1(jsonb,whimwren_private.fleet_accepted_v1)',
    $p$proof->>'contract' is distinct from 'clued.fleet-previous-interface.v1'$p$,
    $p$coalesce(proof->>'contract','') not in ('whimwren.fleet-previous-interface.v1','clued.fleet-previous-interface.v1')$p$);

  perform pg_temp.ci_name_patch('whimwren_private.release_door_resource_ok_v1(text,text,text)',
    $p$/apps/clued-cloud/supabase/migrations/$p$,
    $p$/apps/(clued|whimwren)-cloud/supabase/migrations/$p$);

  perform pg_temp.ci_name_patch('whimwren_private.ci_targeted_admission_issue_v1(public.whimwren_agent_bindings,jsonb)',
    $p$'clued.ci.targeted-admission/1'$p$,
    $p$'whimwren.ci.targeted-admission/1'$p$);
  perform pg_temp.ci_name_patch('whimwren_private.ci_targeted_admission_issue_v1(public.whimwren_agent_bindings,jsonb)',
    $p$'refs/heads/clued-test/'$p$,
    $p$'refs/heads/whimwren-test/'$p$);

  perform pg_temp.ci_name_patch('whimwren_private.ci_train_auxiliary_v2(whimwren_private.ci_nodes_v1,bigint,text,jsonb,jsonb)',
    $p$'clued-compute-panel.yml'$p$,
    $p$'whimwren-compute-panel.yml'$p$);
  perform pg_temp.ci_name_patch('whimwren_private.ci_train_auxiliary_v2(whimwren_private.ci_nodes_v1,bigint,text,jsonb,jsonb)',
    $p$'clued-merge-reconcile.yml'$p$,
    $p$'whimwren-merge-reconcile.yml'$p$);
  perform pg_temp.ci_name_patch('whimwren_private.ci_train_auxiliary_v2(whimwren_private.ci_nodes_v1,bigint,text,jsonb,jsonb)',
    $p$'clued-front-main-merge.yml'$p$,
    $p$'whimwren-front-main-merge.yml'$p$, 4);

  perform pg_temp.ci_name_patch('whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
    $p$      if payload ? 'stagingRef' and payload->>'stagingRef' in ('refs/heads/whimwren-train/staging','refs/heads/whimwren-train/staging-hosted') then
        payload:=jsonb_set(payload-array['__whimwren_b7_stagingRef'],'{stagingRef}',to_jsonb('refs/heads/clued-train/staging'::text))
          ||jsonb_build_object('__whimwren_b7_stagingRef',payload->'stagingRef');
      end if;
$p$,
    $p$$p$);
  perform pg_temp.ci_name_patch('whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
    $p$('refs/heads/clued-train/staging','refs/heads/clued-train/staging-hosted')$p$,
    $p$('refs/heads/whimwren-train/staging','refs/heads/whimwren-train/staging-hosted')$p$);
  perform pg_temp.ci_name_patch('whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
    $p$      if payload ? '__whimwren_b7_stagingRef' then
        payload:=jsonb_set(payload-array['__whimwren_b7_stagingRef'],'{stagingRef}',payload->'__whimwren_b7_stagingRef');
      end if;
$p$,
    $p$$p$);

  perform pg_temp.ci_name_patch('whimwren_private.ci_train_required_run_command_v2(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,jsonb,jsonb)',
    $p$'refs/heads/clued-train/staging'$p$,
    $p$'refs/heads/whimwren-train/staging'$p$);
  perform pg_temp.ci_name_patch('whimwren_private.ci_train_required_run_command_v2(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,jsonb,jsonb)',
    $p$run_workflow in ('.github/workflows/clued-required-tests.yml','.github/workflows/whimwren-required-tests.yml')$p$,
    $p$run_workflow='.github/workflows/whimwren-required-tests.yml'$p$);
  perform pg_temp.ci_name_patch('whimwren_private.ci_train_required_run_command_v2(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,jsonb,jsonb)',
    $p$run_workflow in ('.github/workflows/clued-required-tests-windows.yml','.github/workflows/whimwren-required-tests-windows.yml')$p$,
    $p$run_workflow='.github/workflows/whimwren-required-tests-windows.yml'$p$);

  perform pg_temp.ci_name_patch('whimwren_private.clock_audit_transport_candidate_v1(text,jsonb)',
    $p$'clued.clock-audit-transport-auth/1'$p$,
    $p$'whimwren.clock-audit-transport-auth/1'$p$);

  perform pg_temp.ci_name_patch('whimwren_private.ci_node_list_refresh_v1(uuid,uuid,uuid,text)',
    $p$'clued.ci-node-list/1'$p$,
    $p$'whimwren.ci-node-list/1'$p$);

  perform pg_temp.ci_name_patch('whimwren_private.merge_measurement_capabilities_v1(uuid)',
    $p$'clued.measurement-capabilities/1'$p$,
    $p$'whimwren.measurement-capabilities/1'$p$);

  perform pg_temp.ci_name_patch('public.whimwren_mcp_audit_receipts(text,jsonb)',
    $p$'clued.measurement-capabilities/1'$p$,
    $p$'whimwren.measurement-capabilities/1'$p$);
  perform pg_temp.ci_name_patch('public.whimwren_mcp_audit_receipts(text,jsonb)',
    $p$'clued.authenticated-measurement-capabilities/1'$p$,
    $p$'whimwren.authenticated-measurement-capabilities/1'$p$);

  perform pg_temp.ci_name_patch('public.whimwren_mcp_currentness_g6_gate(text,jsonb)',
    $p$'https://clued.pixelgrav.com/healthz'$p$,
    $p$'https://whimwren.com/healthz'$p$);
end $do$;
