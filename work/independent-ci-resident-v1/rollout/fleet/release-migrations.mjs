import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { insist, insistEach } from './release-admission.mjs';
import { readCloudPath } from '../../src/cloud-app-dir.mjs';

const rootUrl = new URL('../../../../', import.meta.url);
const root = fileURLToPath(rootUrl);
const manifest = 'work/independent-ci-resident-v1/rollout/fleet/release-migrations.json';
// In its old form: read() takes the migration from whichever app directory the commit has (readCloudPath, B5).
const sqlDir = 'apps/whimwren-cloud/supabase/migrations';
const supabaseCa = fileURLToPath(new URL('scripts/ci/resources/supabase-official-prod-ca-2021.crt', rootUrl));
const containerCa = '/ca/supabase.crt';
const version = /^[0-9]{14}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const procedure = (name, result, conditions = 'true', returnsSet = false) => `exists (select 1 from pg_proc p
    where p.oid = to_regprocedure('whimwren_private.${name}') and p.prokind = 'f' and p.proretset = ${returnsSet}
      and p.prorettype = '${result}'::regtype and (${conditions})
      and not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner)))
        where grantee = 0 and privilege_type = 'EXECUTE')
      and not exists (select 1 from pg_roles r
        where r.rolname in ('anon', 'authenticated', 'service_role', 'whimwren_worker_gateway')
          and has_function_privilege(r.oid, p.oid, 'EXECUTE')))`;
const relation = (name, columns) => `exists (select 1 from pg_class c
    where c.oid = to_regclass('whimwren_private.${name}') and c.relkind = 'r'
      and not exists (select 1 from (values ${Object.entries(columns).map(([column, type]) => `('${column}', '${type}'::regtype)`).join(',')})
        expected(name, type) where not exists (select 1 from pg_attribute a
          where a.attrelid = c.oid and a.attname = expected.name and a.atttypid = expected.type and not a.attisdropped)))`;
// 20261212080000（b886f783 PR-A2）把接受门的门槛换成比较键；生产早已应用它，探针只认这一种文本。
const ACCEPT_GATE_BY_ORDER = 'if coalesce(whimwren_private.fleet_version_order_v1(v_parts[2]),0)>=25 then';
const acceptanceBody = gate => `${gate}
    if p_input->'delivery'->'candidate'->>'repository' is distinct from v_parts[1]
        or p_input->'delivery'->'candidate'->>'version' is distinct from v_parts[2]
        or p_input->'delivery'->'candidate'->>'archiveSha256' is distinct from v_parts[3]
        or p_input->'delivery'->'candidate'->>'requestSha256' is distinct from v_parts[4] then
      raise exception 'fleet_delivery_subject_invalid' using errcode='22023'; end if;
    perform whimwren_private.fleet_delivery_require_snapshot_v1(p_input->'delivery'->'candidate',p_input->'delivery'->>'snapshotToken');
  end if;
  v_req:=whimwren_private.owner_grant_door_request_v1(v_anchor,'fleet.accept',array[v_resource]);`;
const acceptanceGuard = acceptanceBody(ACCEPT_GATE_BY_ORDER);
// The release door's owner is the migration login by contract. Inspect its
// privileges through the attestation connection without loading its credential.
const callerCanExecute = `exists (select 1 from pg_proc door join pg_roles r on r.oid = door.proowner
    where door.oid = to_regprocedure('whimwren_private.release_door_v1(jsonb)') and r.rolcanlogin
      and has_schema_privilege(r.oid, p.pronamespace, 'USAGE') and has_function_privilege(r.oid, p.oid, 'EXECUTE'))`;
const bodyContains = code => `strpos(p.prosrc, $probe$${code}$probe$) > 0`;
const pendingStates = "n.state in ('pending','active','draining')";
// 20261212080000（b886f783 PR-A2）把 previous-interface 的排序换成比较键；生产早已应用它，探针只认这一种文本。
const PREVIOUS_BY_ORDER = 'order by coalesce(whimwren_private.fleet_version_order_v1(version),0) desc limit 1;';
const previousBy = bodyContains(PREVIOUS_BY_ORDER);
const probes = {
  train: `${relation('ci_train_batches_v2', { batch_id: 'text', state: 'text', test_sha: 'text', tree_sha: 'text', receipt_id: 'uuid' })}
    and ${procedure('ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)', 'jsonb')}`,
  landing: `${relation('ci_train_landing_receipts_v2', { receipt_id: 'uuid', repository: 'text', effect_id: 'text', intent: 'jsonb', result: 'jsonb' })}
    and ${relation('ci_train_member_receipts_v2', { receipt_id: 'uuid', landing_receipt_id: 'uuid', pr_number: 'bigint', result: 'jsonb' })}
    and ${procedure('ci_train_record_landing_v2(public.whimwren_agent_bindings,text,text,jsonb,jsonb)', 'uuid')}`,
  delivery: `${relation('fleet_accepted_v1', { sealed_at: 'timestamptz', acceptance_sha256: 'text', grant_id: 'uuid', receipt_id: 'uuid',
    accepted_at: 'timestamptz', version: 'text', repository: 'text', archive_sha256: 'text', request_sha256: 'text' })}
    and ${procedure('fleet_delivery_registry_v1(jsonb)', 'jsonb', `p.provolatile = 's' and ${callerCanExecute}`)}
    and ${procedure('fleet_delivery_seal_v1(jsonb)', 'jsonb', callerCanExecute)}
    and ${procedure('fleet_delivery_require_snapshot_v1(jsonb,text)', 'void', `p.provolatile = 's'
      and ${bodyContains('declare fresh jsonb:=whimwren_private.fleet_delivery_registry_v1(c);')}
      and ${bodyContains("if token is null or token is distinct from fresh->>'snapshotToken' then")}`)}
    and ${procedure('fleet_accept_door_v1(jsonb)', 'jsonb', `p.prosecdef
      and ${bodyContains("k not in ('action','resources','run_id','run_attempt'")}
      and ${bodyContains(acceptanceGuard)}`)}`,
  pendingDelivery: `${procedure('fleet_node_target_v1(uuid,uuid)', 'jsonb', `p.provolatile = 's'
      and (${bodyContains("n.revoked_at is null and " + pendingStates)}
        or ${bodyContains("from whimwren_private.fleet_delivery_recipient_rows_v1(p_owner) n")})
      and ${bodyContains("'acceptance_sha256',a.acceptance_sha256")}`)}
    and exists (select 1 from pg_proc p
      where p.oid = to_regprocedure('public.whimwren_ci_connection_renew_v1(jsonb)')
        and ${bodyContains("case when k='ci' and " + pendingStates)}
        and ${bodyContains("'fleet_target',whimwren_private.fleet_node_target_v1(u,n.node_id)")})`,
  deliveryRecipients: procedure('fleet_delivery_registry_v1(jsonb)', 'jsonb', `p.provolatile = 's' and ${callerCanExecute}
    and ${bodyContains('jsonb_build_array(identity.user_id,identity.anchor_binding_id,c,recipients)')}`),
  deliveryPeerRecipients: `${procedure('fleet_delivery_recipient_rows_v1(uuid)', 'record', `p.provolatile = 's' and not p.prosecdef
      and not exists (select 1 from pg_proc caller
        where caller.oid in (to_regprocedure('whimwren_private.fleet_delivery_registry_v1(jsonb)'),
          to_regprocedure('whimwren_private.fleet_node_target_v1(uuid,uuid)'))
          and not has_function_privilege(caller.proowner, p.oid, 'EXECUTE'))`, true)}
    and ${procedure('fleet_delivery_registry_v1(jsonb)', 'jsonb', `p.provolatile = 's' and ${callerCanExecute}
      and ${bodyContains('from whimwren_private.fleet_delivery_recipient_rows_v1(identity.user_id) n')}`)}
    and ${procedure('fleet_node_target_v1(uuid,uuid)', 'jsonb', `p.provolatile = 's'
      and ${bodyContains("from whimwren_private.fleet_delivery_recipient_rows_v1(p_owner) n")}
      and ${bodyContains("n.registration->'recipientExclusion'='null'::jsonb")}`)}`,
  previousInterfaceGate: `${relation('fleet_accepted_v1', { previous_interface_evidence: 'jsonb' })}
    and (case when to_regtype('whimwren_private.fleet_accepted_v1') is not null then
      ${procedure('fleet_require_previous_interface_v1(jsonb,whimwren_private.fleet_accepted_v1)', 'jsonb',
    `p.provolatile = 's' and ${callerCanExecute}
      and ${bodyContains("proof jsonb:=p_input->'previousInterfaceEvidence';")}
      and ${bodyContains("proof->'candidate' is distinct from p_input->'candidate'")}
      and ${bodyContains("proof->>'migrationsSha256' is distinct from p_input->>'migrationsSha256'")}
      and ${previousBy}
      and ${bodyContains("raise exception 'fleet_previous_interface_predecessor_changed'")}`)} else false end)
    and ${procedure('fleet_delivery_seal_v1(jsonb)', 'jsonb', `${callerCanExecute}
      and ${bodyContains('proof:=whimwren_private.fleet_require_previous_interface_v1(p_input,a);')}
      and ${bodyContains('previous_interface_evidence=proof')}`)}`,
  sealedSourceRule: `${relation('fleet_accepted_v1', { source_sha256: 'text', source_commit: 'text' })}
    and ${relation('fleet_maintenance_v1', { operation_id: 'uuid', binding_generation: 'bigint',
      reinstall_pause_until: 'timestamptz', reinstall_pause_receipt_id: 'uuid', reinstall_resume_receipt_id: 'uuid' })}
    and ${procedure('fleet_delivery_seal_v1(jsonb)', 'jsonb', `${callerCanExecute}
      and ${bodyContains("whimwren_private.fleet_backfill_previous_v1(a,p_input->>'previousRequest')")}
      and ${bodyContains("source_commit=candidate->>'commit'")}`)}
    and ${procedure('fleet_maintenance_request_v1(uuid,uuid,jsonb)', 'jsonb', "p.provolatile = 'v'")}
    and ${procedure('fleet_reinstall_window_tick_v1(uuid,uuid,timestamptz)', 'void', "p.provolatile = 'v'")}`,
  reinstallWindowPartialReady: procedure('fleet_reinstall_window_tick_v1(uuid,uuid,timestamptz)', 'void', `p.provolatile = 'v'
    and ${bodyContains('if cardinality(ready_nodes) <> jsonb_array_length(peers)')}
    and ${bodyContains('and (t >= w.reinstall_pause_until) is not true')}`),
  sealedRuleOnArrival: "to_regprocedure('whimwren_private.fleet_sealed_rule_active_v1(uuid,uuid)') is not null",
  reinstallEligibility: `${procedure('fleet_probe_targets_v1(uuid,uuid)', 'jsonb',
    bodyContains("'reinstall_busy',whimwren_private.fleet_node_busy_v1(node)"))}
    and ${procedure('fleet_maintenance_request_v1(uuid,uuid,jsonb)', 'jsonb',
    bodyContains("'reinstall_eligible',whimwren_private.fleet_reinstall_eligible_v1(m,target)"))}`,
  // Replay evidence is recorded by the preflight run and read back by key in the seal transaction.
  previousInterfaceRecord: `${relation('fleet_previous_interface_evidence_v1', { user_id: 'uuid', repository: 'text', candidate_commit: 'text',
    migrations_sha256: 'text', previous_acceptance_sha256: 'text', evidence: 'jsonb', run_id: 'text', workflow_commit: 'text',
    checked_at: 'timestamptz' })}
    and ${procedure('fleet_previous_interface_record_v1(jsonb)', 'jsonb', `p.provolatile = 'v' and ${callerCanExecute}`)}
    and (case when to_regtype('whimwren_private.fleet_accepted_v1') is not null then
      ${procedure('fleet_require_previous_interface_v1(jsonb,whimwren_private.fleet_accepted_v1)', 'jsonb', `p.provolatile = 's'
      and ${bodyContains("select e.evidence into proof from whimwren_private.fleet_previous_interface_evidence_v1 e")}
      and ${bodyContains("and e.previous_acceptance_sha256=prior.acceptance_sha256;")}`)} else false end)`,
  // The removed legacy early return leaves the maintenance lookup immediately after BEGIN.
  legacyReinstallRoute: `${procedure('fleet_probe_targets_v1(uuid,uuid)', 'jsonb',
    bodyContains('begin\n\n  select x.* into m from whimwren_private.fleet_maintenance_v1'))}
    and (case when to_regtype('whimwren_private.fleet_maintenance_v1') is not null then
      ${procedure('fleet_reinstall_eligible_v1(whimwren_private.fleet_maintenance_v1,uuid)', 'boolean',
    bodyContains("and ((m).method='reinstall' or"))} else false end)
    and exists (select 1 from pg_proc p
      where p.oid = to_regprocedure('public.whimwren_ci_connection_renew_v1(jsonb)')
        and ${bodyContains('case when exists(select 1 from whimwren_private.fleet_seals_v1(u))\n          then whimwren_private.fleet_probe_targets_v1(u,n.node_id)')})`,
  // The status reply carries the fleet target and the duty the renewal reports, both read on the spot.
  maintenanceStatusLiveTarget: `${procedure('ci_node_on_duty_v1(uuid,uuid,uuid,uuid)', 'boolean', "p.provolatile = 's'")}
    and ${procedure('fleet_maintenance_request_v1(uuid,uuid,jsonb)', 'jsonb',
    `${bodyContains("'fleet_target',whimwren_private.fleet_probe_targets_v1(u,n.node_id)->'fleet_update'")}
      and ${bodyContains("'on_duty',whimwren_private.ci_node_on_duty_v1(u,n.project_id,n.node_id,n.binding_id)")}`)}
    and exists (select 1 from pg_proc p
      where p.oid = to_regprocedure('public.whimwren_ci_connection_renew_v1(jsonb)')
        and ${bodyContains('whimwren_private.ci_node_on_duty_v1(u,p,n.node_id,old.id)')})`,
  // Batch-level retry with a parallel bisect: the split routine, the unique
  // index pinning at most two open child batches per parent, and the view
  // carrying checksStartedAt out to the train.
  trainParallelBisect: `${procedure('ci_train_batch_bisect_parallel_v1(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)', 'jsonb')}
    and exists (select 1 from pg_class c
      where c.oid = to_regclass('whimwren_private.ci_train_batches_v2_open_child_target') and c.relkind = 'i')
    and ${procedure('ci_train_batch_view_v2(whimwren_private.ci_train_batches_v2)', 'jsonb', bodyContains("'checksStartedAt',batch.checks_started_at"))}`,
  // Package-node lists leave the hosted executor out: the recipient rows skip it, and the accept answer and revoke preview read those rows.
  packageNodesExcludeExecutor: `${procedure('fleet_delivery_recipient_rows_v1(uuid)', 'record', bodyContains('where n.user_id=p_owner and not whimwren_private.ci_train_is_executor_v1(n.node_id)'), true)}
    and ${procedure('fleet_accept_answer_v1(uuid,uuid,text)', 'jsonb', `p.prosecdef
      and ${bodyContains("from whimwren_private.fleet_delivery_recipient_rows_v1(p_user) rcp")}`)}
    and ${procedure('fleet_revoke_preview_v1(uuid,uuid)', 'text', bodyContains("from whimwren_private.fleet_delivery_recipient_rows_v1(u) n"))}`,
  // Batch round: the round column, the routine finding the first batch key no invalidated batch holds, the key taking
  // round past 1, the view carrying it out, and the batch command and parallel bisect building batches through it.
  trainBatchRound: `${relation('ci_train_batches_v2', { round: 'integer' })}
    and ${procedure('ci_train_batch_round_v1(whimwren_private.ci_train_batches_v2)', 'jsonb', `p.provolatile = 's' and not p.prosecdef
      and ${bodyContains('candidate.round:=candidate.round+1;')}`)}
    and ${procedure('ci_train_batch_key_v2(whimwren_private.ci_train_batches_v2)', 'text',
    bodyContains("||case when coalesce(batch.round,1)>1 then jsonb_build_array(batch.round) else '[]'::jsonb end)"))}
    and ${procedure('ci_train_batch_view_v2(whimwren_private.ci_train_batches_v2)', 'jsonb', bodyContains("'round',batch.round,'checksStartedAt',batch.checks_started_at"))}
    and ${procedure('ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)', 'jsonb',
    `${bodyContains('batch_round:=whimwren_private.ci_train_batch_round_v1(candidate);')}
      and ${bodyContains('candidate.receipt_id,candidate.round);')}`)}
    and ${procedure('ci_train_batch_bisect_parallel_v1(whimwren_private.ci_nodes_v1,whimwren_private.ci_train_batches_v2,bigint,text,text,timestamptz,timestamptz,text,jsonb)', 'jsonb',
    `${bodyContains('first_round:=whimwren_private.ci_train_batch_round_v1(first);')}
      and ${bodyContains('second_round:=whimwren_private.ci_train_batch_round_v1(second);')}`)}`,
  // The merge queue's fleet list takes each node's version from the package decision, fleet_node_package_v1.
  trainFleetPackage: procedure('ci_train_fleet_v1(uuid,uuid)', 'jsonb', `p.provolatile = 's' and p.prosecdef
    and ${bodyContains("whimwren_private.fleet_node_package_v1(n.user_id,n.node_id)->>'version'")}`),
  // The registry snapshot's node rows say whether each node's resident has reported and which package it holds, outside the snapshot token.
  deliveryResidentRows: `${procedure('fleet_delivery_resident_rows_v1(uuid,jsonb)', 'jsonb', "p.provolatile = 's' and not p.prosecdef")}
    and ${procedure('fleet_delivery_registry_v1(jsonb)', 'jsonb', `p.provolatile = 's' and ${callerCanExecute}
      and ${bodyContains("'nodes',whimwren_private.fleet_delivery_resident_rows_v1(identity.user_id,recipients),")}`)}`,
  // The accept door takes the main commit into the request it opened or found, and the same request answers
  // anonymously through whimwren_fleet_accept_notice_v1 for the Owner's notice.
  ownerRequestNotify: `${procedure('fleet_accept_door_v1(jsonb)', 'jsonb', `p.prosecdef and ${callerCanExecute}
      and ${bodyContains("or (p_input ? 'commit' and (jsonb_typeof(p_input->'commit') is distinct from 'string'")}
      and ${bodyContains("set subject=jsonb_build_object('commit',p_input->>'commit')")}`)}
    and to_regprocedure('public.whimwren_fleet_accept_notice_v1(text)') is not null`,
  // The hosted train executor: its node row per project, and the test whether a node is that executor.
  trainExecutor: `${relation('ci_train_executor_v1', { user_id: 'uuid', project_id: 'uuid', node_id: 'uuid', receipt_id: 'uuid' })}
    and ${procedure('ci_train_is_executor_v1(uuid)', 'boolean', "p.provolatile = 's' and not p.prosecdef")}`,
  // Targeted-test admissions: the row table, the issuing rule read from the node registration, and the connection's entry.
  targetedAdmission: `${relation('ci_targeted_admissions_v1', { admission_id: 'uuid', user_id: 'uuid', project_id: 'uuid', node_id: 'uuid',
    binding_id: 'uuid', repository_id: 'bigint', repository_name: 'text', head_sha: 'text', issued_at: 'timestamptz' })}
    and ${procedure('ci_targeted_admission_issue_v1(public.whimwren_agent_bindings,jsonb)', 'jsonb', `p.provolatile = 'v'
      and ${bodyContains("elsif n.state not in ('active','draining') then reasons:=array_append(reasons,'node_not_approved');")}
      and ${bodyContains("if p_input->>'visibility' is distinct from 'private' then")}`)}
    and exists (select 1 from pg_proc p
      where p.oid = to_regprocedure('public.whimwren_ci_targeted_admission_v1(text,jsonb)') and p.prosecdef
        and has_function_privilege('anon', p.oid, 'EXECUTE')
        and ${bodyContains('return whimwren_private.ci_targeted_admission_issue_v1(b, p_input);')})`,
  // 版本串（任务 d8cca54f，20261205030000）：接受门不限长度、previous-interface 两处按比较键排序。旧版本数字函数已由
  // 20261213120000（b886f783 PR-G）删除，这里只读迁移前后都在的文本，应用前后读回都真。旧库在这里拒发布。
  packageTimestamp: `${procedure('fleet_accept_resource_ok_v1(text)', 'boolean', bodyContains('/[A-Za-z0-9][A-Za-z0-9._+-]*/[0-9a-f]{64}/[0-9a-f]{64}$'))}
    and ${procedure('fleet_previous_interface_record_v1(jsonb)', 'jsonb', previousBy)}
    and (case when to_regtype('whimwren_private.fleet_accepted_v1') is not null then
      ${procedure('fleet_require_previous_interface_v1(jsonb,whimwren_private.fleet_accepted_v1)', 'jsonb', previousBy)}
      and not exists (select 1 from pg_constraint c where c.conrelid = to_regclass('whimwren_private.fleet_accepted_v1')
        and pg_get_constraintdef(c.oid) like '%{0,88}%') else false end)`,
  // The in-place delist yields to the unreleased same-target reinstall: the maintenance reply waits it out, and the probe's install_ready is false for reinstall rows.
  inPlaceYieldsToReinstall: `${procedure('fleet_maintenance_request_v1(uuid,uuid,jsonb)', 'jsonb', `p.provolatile = 'v'
    and ${bodyContains("if method='in_place' and m.state='delisted' and m.method='reinstall' and m.grant_id=target then")}
    and ${bodyContains("raise exception 'fleet_maintenance_reinstall_in_progress' using errcode='55000'")}`)}
    and ${procedure('fleet_probe_targets_v1(uuid,uuid)', 'jsonb', `p.provolatile = 's'
    and ${bodyContains("'install_ready',coalesce(ready,false) and m.method is distinct from 'reinstall'")}`)}`,
  // 原地摘牌对象已不是当前目标即过时，重装资格放行。
  staleInPlaceReinstall: `(case when to_regtype('whimwren_private.fleet_maintenance_v1') is not null then
      ${procedure('fleet_reinstall_eligible_v1(whimwren_private.fleet_maintenance_v1,uuid)', 'boolean',
    bodyContains("((m).method='in_place' and (m).grant_id is distinct from target)"))} else false end)`,
  // 通知里的版本文案按版本串显示（任务 d8cca54f，20261208010000）：版本串转人读文字只在 fleet_package_label_v1 一处，通知把 fleet.accept 的 what 换成它。
  // 20261212080000（b886f783 PR-A2）与 20261213120000（PR-G）用补丁改这两个函数体：标签函数换掉开头的 case 判断，通知的标题前缀几经改写。
  // 探针只读各次补丁都不动的文本，迁移前后读回都真；A2 的补丁锚点来自本条，所以 A2 必须依赖本条（发布清单覆盖测试的“锚点”规则）。
  ownerNoticePackageLabel: `${procedure('fleet_package_label_v1(text)', 'text', `p.provolatile = 'i'
    and ${bodyContains("else substr(p_version,2,char_length(p_version)-11)||'-'||substr(t,1,2)||'-'||substr(t,3,2)||' '")}`)}
    and ${procedure('owner_request_notice_v1(whimwren_private.owner_requests_v1)', 'jsonb', `p.provolatile = 's' and p.prosecdef
    and ${bodyContains('coalesce(whimwren_private.fleet_package_label_v1(p.parts[2]),p.parts[2])')}`)}`,
  // 节点告警随心跳上云：告警行落表，心跳校验 alerts 后写行，每日清理按名找到保留规则。
  ownerNodeAlerts: `${relation('owner_node_alerts_v1', { id: 'uuid', user_id: 'uuid', node_id: 'uuid', kind: 'text',
    key: 'text', text: 'text', reported_at: 'timestamptz', created_at: 'timestamptz', last_seen_at: 'timestamptz' })}
    and ${procedure('owner_node_alert_notice_v1(whimwren_private.owner_node_alerts_v1)', 'jsonb')}
    and ${procedure('ci_node_heartbeat_v1(public.whimwren_agent_bindings,jsonb)', 'jsonb', `p.prosecdef
      and ${bodyContains("v_alerts jsonb:=p_input->'alerts';")}
      and ${bodyContains("raise exception 'ci_node_alerts_invalid' using errcode='22023';")}
      and ${bodyContains('insert into whimwren_private.owner_node_alerts_v1(user_id,node_id,kind,key,text,reported_at)')}`)}
    and ${procedure('retention_rule_owner_node_alerts_v1(timestamptz)', 'integer')}`,
  // 节点安装事实随心跳上云：每节点最新一行落表，心跳收 fleet_facts，登记快照的节点行带 facts。
  nodeFacts: `${relation('fleet_node_facts_v1', { node_id: 'uuid', user_id: 'uuid', heartbeat_sequence: 'bigint',
    received_at: 'timestamptz', observed_at: 'timestamptz', collector_version: 'integer',
    facts_sha256: 'text', facts: 'jsonb' })}
    and ${procedure('ci_node_heartbeat_v1(public.whimwren_agent_bindings,jsonb)', 'jsonb', `p.prosecdef
      and ${bodyContains("v_facts jsonb:=p_input->'fleet_facts';")}
      and ${bodyContains("p_input:=p_input-'fleet_delivery'-'fleet_runtime'-'alerts'-'fleet_facts';")}
      and ${bodyContains(".independent-ci.fleet-facts/1'")}
      and ${bodyContains('insert into whimwren_private.fleet_node_facts_v1 as existing')}`)}
    and ${procedure('fleet_delivery_resident_rows_v1(uuid,jsonb)', 'jsonb', `p.provolatile = 's' and not p.prosecdef
      and ${bodyContains("'facts',case when f.node_id is null then null else jsonb_build_object(")}
      and ${bodyContains('left join whimwren_private.fleet_node_facts_v1 f on f.user_id=p_owner')}`)}`,
  // 登记快照的节点行带最后心跳时刻（20261210200000 已上生产，故另登记，旧探针不动）；原有 facts 与 facts 联接原样保留。
  residentHeartbeat: procedure('fleet_delivery_resident_rows_v1(uuid,jsonb)', 'jsonb', `p.provolatile = 's' and not p.prosecdef
      and ${bodyContains("'lastHeartbeatAt',l.last_heartbeat_at")}
      and ${bodyContains("'facts',case when f.node_id is null then null else jsonb_build_object(")}
      and ${bodyContains('left join whimwren_private.fleet_node_facts_v1 f on f.user_id=p_owner')}`),
  // 服务端双收节点版本串 g 与 v（任务 b886f783 PR-A）：心跳证据 schemaVersion 2 带 packageVersion、版本比较键与前缀函数、列车节点行带 version 文本。
  // 旧库的 fleet_delivery_evidence_ok_v1 判 schemaVersion 2 为 false，心跳整条被拒；迁移没应用就发布（或先发新节点版本）会让整队节点掉班，故登记为必需。
  fleetVersionV2: `${procedure('fleet_version_order_v1(text)', 'numeric', "p.provolatile = 'i'")}
    and ${procedure('fleet_version_prefix_v1()', 'text', "p.provolatile = 's'")}
    and ${procedure('fleet_delivery_evidence_ok_v1(jsonb)', 'boolean', `${bodyContains("whimwren_private.fleet_version_order_v1(e->>'packageVersion')")}`)}
    and ${procedure('ci_train_fleet_v1(uuid,uuid)', 'jsonb', `p.prosecdef and ${bodyContains("'version',to_jsonb(f.version)")}`)}`,
  // 服务端门槛切到版本比较键（任务 b886f783 PR-A2）：接受门、登记快照、封存入口、previous-interface、封存排序与上一封存、节点目标、通知标题。
  // 没应用时 v 串被这些门槛读成 0（接受门放行、登记与封存拒绝、永远当不了 current），节点和发布端先发 v 就会出事，所以登记为必需。
  // 应用前这些函数体都还是旧文本，探针读回假；旧探针（delivery、previousInterfaceGate、packageTimestamp）认旧文本或新文本，应用前后都真。
  // 封存排序、上一封存、通知标题三个函数别的探针没核过权限，这里只读函数体。
  fleetVersionGates: `${procedure('fleet_delivery_registry_v1(jsonb)', 'jsonb', `p.provolatile = 's' and ${callerCanExecute}
      and ${bodyContains("coalesce(whimwren_private.fleet_version_order_v1(c->>'version'), 0)<25")}`)}
    and ${procedure('fleet_delivery_seal_v1(jsonb)', 'jsonb', `${callerCanExecute}
      and ${bodyContains("coalesce(whimwren_private.fleet_version_order_v1(candidate->>'version'),0)<25")}`)}
    and ${procedure('fleet_accept_door_v1(jsonb)', 'jsonb', `p.prosecdef and ${bodyContains(ACCEPT_GATE_BY_ORDER)}`)}
    and ${procedure('fleet_previous_interface_record_v1(jsonb)', 'jsonb', bodyContains(PREVIOUS_BY_ORDER))}
    and (case when to_regtype('whimwren_private.fleet_accepted_v1') is not null then
      ${procedure('fleet_require_previous_interface_v1(jsonb,whimwren_private.fleet_accepted_v1)', 'jsonb', `${bodyContains(PREVIOUS_BY_ORDER)}
        and ${bodyContains('coalesce(whimwren_private.fleet_version_order_v1(prior.version),0)>=coalesce(whimwren_private.fleet_version_order_v1(p_accepted.version),0)')}`)} else false end)
    and ${procedure('fleet_node_target_v1(uuid,uuid)', 'jsonb', bodyContains('case when coalesce(whimwren_private.fleet_version_order_v1(a.version),0)>=25 and a.sealed_at is null'))}
    and exists (select 1 from pg_proc p where p.oid = to_regprocedure('whimwren_private.fleet_seals_v1(uuid,uuid)')
      and ${bodyContains('order by coalesce(whimwren_private.fleet_version_order_v1(a.version),0) desc,')})
    and exists (select 1 from pg_proc p where p.oid = to_regprocedure('whimwren_private.fleet_previous_seal_v1(uuid,text,text)')
      and ${bodyContains('coalesce(whimwren_private.fleet_version_order_v1(a.version),0)<coalesce(whimwren_private.fleet_version_order_v1(v),0)')})
    and exists (select 1 from pg_proc p where p.oid = to_regprocedure('whimwren_private.owner_request_notice_v1(whimwren_private.owner_requests_v1)')
      and ${bodyContains("'版本 '||")})`,
  // 证据 schemaVersion 1 与旧版本数字函数的清理（任务 b886f783 PR-G，20261213120000）：证据校验只认 schemaVersion 2，节点持有版本只读 packageVersion，
  // 合并排队页的节点行不再有旧数字键，通知标题统一“版本 …”，两个旧函数已 drop。没应用时旧库的校验仍收 v1，探针读回假，所以登记为必需。
  fleetEvidenceCleanup: `${procedure('fleet_delivery_evidence_ok_v1(jsonb)', 'boolean', bodyContains("if e->'schemaVersion' is distinct from '2'::jsonb then return false; end if;"))}
    and ${procedure('fleet_node_package_at_v1(uuid,uuid,uuid)', 'jsonb', bodyContains("whimwren_private.fleet_version_order_v1(e.evidence->>'packageVersion')::text as held_order,"))}
    and ${procedure('ci_train_fleet_v1(uuid,uuid)', 'jsonb', `p.prosecdef and strpos(p.prosrc, $probe$'generation'$probe$) = 0`)}
    and exists (select 1 from pg_proc p where p.oid = to_regprocedure('whimwren_private.owner_request_notice_v1(whimwren_private.owner_requests_v1)')
      and ${bodyContains("'版本 '||coalesce(whimwren_private.fleet_package_label_v1(p.parts[2]),p.parts[2])")})
    and to_regprocedure('whimwren_private.fleet_package_generation_v1(text)') is null
    and to_regprocedure('whimwren_private.fleet_package_version_v1(numeric)') is null`,
  // 前缀的公开只读入口（任务 b886f783 PR-D）：发布端经匿名通道读 public.whimwren_fleet_version_prefix_v1()，在班节点都读得出 v 串时给 v，否则 g。
  // 没应用时发布端读不到前缀，只会退回 g，不会出错；登记探针是为了让发布门与迁移一致、列车对账不再报未登记。
  // 匿名入口的取法同 targetedAdmission：definer、匿名可执行；另核其他角色不可执行、函数体包的就是私有判定。
  // 网关角色先按名字找再问权限：改名前的库还没有这个角色，直接按名字问会报错。
  fleetVersionPrefixPublic: `${procedure('fleet_version_prefix_v1()', 'text', "p.provolatile = 's'")}
    and exists (select 1 from pg_proc p
      where p.oid = to_regprocedure('public.whimwren_fleet_version_prefix_v1()') and p.prokind = 'f' and p.prorettype = 'jsonb'::regtype
        and p.prosecdef and p.provolatile = 's' and has_function_privilege('anon', p.oid, 'EXECUTE')
        and not has_function_privilege('authenticated', p.oid, 'EXECUTE') and not has_function_privilege('service_role', p.oid, 'EXECUTE')
        and not exists (select 1 from pg_roles r where r.rolname = 'whimwren_worker_gateway' and has_function_privilege(r.oid, p.oid, 'EXECUTE'))
        and ${bodyContains('whimwren_private.fleet_version_prefix_v1()')})`,
  // 回岗与维护准入的证据窗口（任务 b684bc4d，20261213150000）：fleet_selfcheck_v1 的 broker、Linux、自检三处新鲜度窗口读 fleet_evidence_max_age_v1()（20 分钟）。
  // 没应用时旧库硬写 5 分钟，回岗证据相位错开就空等或误拒，所以登记为必需。探针读窗口函数的函数体就是 20 分钟（不直接调用，旧库没有该函数时调用会解析报错），
  // 并核主函数与 inline 版都已读它。
  fleetEvidenceWindow: `${procedure('fleet_evidence_max_age_v1()', 'interval', `p.provolatile = 'i' and ${bodyContains("select interval '20 minutes'")}`)}
    and exists (select 1 from pg_proc p where p.oid = to_regprocedure('whimwren_private.fleet_selfcheck_v1(uuid,uuid,timestamptz)')
      and ${bodyContains('statement_timestamp()-whimwren_private.fleet_evidence_max_age_v1()')})
    and exists (select 1 from pg_proc p where p.oid = to_regprocedure('whimwren_private.fleet_selfcheck_inline_v1(uuid,uuid,timestamptz)')
      and ${bodyContains('clock_timestamp()-whimwren_private.fleet_evidence_max_age_v1()')})`,
  // 节点档案名（Whimwren 改名 B8，20261224236000）：下一条迁移把旧函数体存进它建的备份表，所以先登记它。探针看档案检查认新名。
  nodeProfileId: `exists (select 1 from pg_proc p where p.oid = to_regprocedure('whimwren_private.ci_profile_v1(jsonb)')
    and ${bodyContains("whimwren.ci-node-profile/1")})`,
  // 独立 CI 的合约名（Whimwren 改名 B8，20261225020000）：节点和发布端现在只写 whimwren.independent-ci.*。没应用的库只认旧名，
  // 心跳事实不落表、发布身份和作业合约被拒，所以登记为必需。探针看心跳、发布身份、列车命令和上一版封存回填四处都认新名。
  ciContractIds: `${[
    ['ci_node_heartbeat_v1(public.whimwren_agent_bindings,jsonb)', "v_facts->>'contract'='whimwren.independent-ci.fleet-facts/1'"],
    ['work_claim_independent_identity_valid_v1(jsonb)', "v->>'schema' is distinct from 'whimwren.independent-ci.publication-identity/1'"],
    ['work_claim_independent_identity_valid_v1(jsonb)', "j->>'contract' is distinct from 'whimwren.independent-ci.job/3'"],
    ['ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
      "payload#>>'{independent_identity,job,contract}' is distinct from 'whimwren.independent-ci.job/3'"],
    ['fleet_backfill_previous_v1(whimwren_private.fleet_accepted_v1,text)',
      "request->>'contract' is distinct from 'whimwren.independent-ci.fleet-node-acceptance-request/1'"],
  ].map(([name, text]) => `exists (select 1 from pg_proc p where p.oid = to_regprocedure('whimwren_private.${name}')
      and ${bodyContains(text)})`).join('\n    and ')}`,
};

// Migrations applied before the Whimwren rename spell the same objects clued_*. The release-list coverage test
// (production-schema-drift.test.mjs) reads those texts through this, the expand migration's rewrite.
export const renamed = text => text.replace(/\bclued_(private|storage_source|watchdog)\b/g, 'whimwren_$1').replace(/\bpublic\.clued_/g, 'public.whimwren_');

export function releaseRequirements(commit, read = file => execFileSync('git', ['show', `${commit}:${file}`], {
  cwd: root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 << 20,
})) {
  insist(/^[0-9a-f]{40}$/.test(commit), 'FLEET_RELEASE_SUBJECT_REFUSED');
  const entries = JSON.parse(read(manifest).toString('utf8'));
  insist(Array.isArray(entries) && entries.length > 0 && entries.length <= 64, 'FLEET_MIGRATION_REQUIREMENTS_REFUSED');
  const files = new Set(), names = new Set(), versions = new Set(), seenProbes = new Set();
  const requirements = entries.map(({ file, requires, probe }) => {
    const match = /^([0-9]{14})_([a-z0-9_]+)\.sql$/.exec(file);
    insist(match && !files.has(file) && !names.has(match[2]) && !versions.has(match[1]) && Object.hasOwn(probes, probe) && !seenProbes.has(probe) &&
      Array.isArray(requires) && new Set(requires).size === requires.length && requires.every(dep => files.has(dep)),
    'FLEET_MIGRATION_REQUIREMENTS_REFUSED', file);
    const bytes = readCloudPath(read, `${sqlDir}/${file}`);
    const sql = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    insist(sql.endsWith('\n') && !/[\x00-\x02\r]|^\\\.$/m.test(sql), 'FLEET_MIGRATION_FILE_REFUSED', file);
    files.add(file);
    names.add(match[2]);
    versions.add(match[1]);
    seenProbes.add(probe);
    return { file, version: match[1], name: match[2], digest: sha256(bytes), requires, probe };
  });
  insist(Object.keys(probes).every(probe => seenProbes.has(probe)), 'FLEET_MIGRATION_REQUIREMENTS_REFUSED');
  // 顺序（任务 aca4ffd1）：清单按版本升序，每条 requires 的版本小于依赖方；违反的各项判完一次报全。
  const versionOf = new Map(requirements.map(row => [row.file, row.version]));
  insistEach('FLEET_MIGRATION_REQUIREMENTS_REFUSED', requirements.flatMap((row, i) => [
    [i === 0 || requirements[i - 1].version < row.version, 'MIGRATION_ORDER', row.file, row.version, `> ${requirements[i - 1]?.version ?? ''}`],
    ...row.requires.map(dep => [versionOf.get(dep) < row.version, 'MIGRATION_REQUIRES_NOT_EARLIER', row.file, versionOf.get(dep), `< ${row.version} (${dep})`]),
  ]));
  return requirements;
}

export function missingMigrations(requirements, snapshot) {
  insist(snapshot?.base === true && Array.isArray(snapshot.applied) && snapshot.interfaces &&
    snapshot.applied.length <= requirements.length, 'FLEET_MIGRATION_SNAPSHOT_REFUSED');
  const byName = new Map(requirements.map(row => [row.name, row]));
  const applied = new Map(), seenVersions = new Set();
  for (const row of snapshot.applied) {
    const expected = byName.get(row?.name);
    insist(expected && !applied.has(row.name) && typeof row.version === 'string' && version.test(row.version) && !seenVersions.has(row.version) &&
      row.digest === expected.digest, 'FLEET_MIGRATION_LEDGER_CONFLICT', row?.name);
    applied.set(row.name, row.version);
    seenVersions.add(row.version);
  }
  const installed = new Map();
  return requirements.flatMap(row => {
    const observed = applied.get(row.name);
    insist(snapshot.interfaces[row.probe] === Boolean(observed), 'FLEET_MIGRATION_INTERFACE_MISMATCH', row.file);
    if (observed) insist(row.requires.every(dep => installed.get(dep) && installed.get(dep) < observed), 'FLEET_MIGRATION_DEPENDENCY_MISMATCH', row.file);
    installed.set(row.file, observed);
    return observed ? [] : [row.file];
  });
}

export const requirementsDigest = requirements => sha256(JSON.stringify(requirements));
export const SNAPSHOT_LABEL = 'WHIMWREN_FLEET_MIGRATIONS_V1';
export const INTERFACES_LABEL = 'WHIMWREN_FLEET_PREVIOUS_INTERFACES_V1';

export function readbackSql(requirements) {
  const quote = values => values.map(value => `'${value}'`).join(',');
  const names = quote(requirements.map(row => row.name));
  const versions = quote(requirements.map(row => row.version));
  const interfaces = requirements.map(({ probe }) => `'${probe}', (${probes[probe]})`).join(',\n');
  return `begin isolation level repeatable read read only;
select jsonb_build_object('base', ${procedure('release_door_v1(jsonb)', 'jsonb', `p.prosecdef and ${callerCanExecute}`)}
    and ${procedure('fleet_accept_door_v1(jsonb)', 'jsonb', `p.prosecdef and ${callerCanExecute}`)},
  'applied', coalesce((select jsonb_agg(jsonb_build_object('version', version, 'name', name,
    'digest', encode(sha256(convert_to(array_to_string(statements, ''), 'UTF8')), 'hex')) order by version)
    from supabase_migrations.schema_migrations where name in (${names}) or version in (${versions})), '[]'::jsonb),
  'interfaces', jsonb_build_object(${interfaces}));
commit;\n`;
}

function redactStderr(stderr, url) {
  const lineBreak = /[\r\n]/;
  // A URI or keyword/value DSN can contain spaces. Keep only the diagnostic prefix.
  let line = (stderr?.toString('utf8').split(lineBreak, 1)[0] ?? '').replace(
    /\b(?:[a-z][a-z\d+.-]*:\/\/|(?:host(?:addr)?|dbname|user|password|passfile|pwd|service|sslmode|sslrootcert)\s*[:=])[\s\S]*$/i,
    '[redacted]',
  );
  for (const password of [url.password, ...url.searchParams.getAll('password')]) {
    let decoded = password;
    try { decoded = decodeURIComponent(password); } catch { /* Keep the raw value for redaction. */ }
    const forms = new Set([password, decoded, encodeURIComponent(decoded)].flatMap(value => value.split(lineBreak)));
    for (const form of forms) {
      if (form) line = line.replaceAll(form, '[redacted]');
    }
  }
  return line.trim().slice(0, 512);
}

export function readProduction(requirements, rawUrl, { run = execFileSync, uid = process.getuid(), gid = process.getgid() } = {}) {
  const ref = 'ccxsikzwxlolxqlosril';
  let url;
  try { url = new URL(rawUrl); } catch { insist(false, 'FLEET_MIGRATION_DATABASE_REFUSED'); }
  const direct = url.hostname === `db.${ref}.supabase.co` && (!url.port || url.port === '5432');
  const pool = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) && ['5432', '6543'].includes(url.port) &&
    decodeURIComponent(url.username).split('.').at(-1) === ref;
  insist(['postgres:', 'postgresql:'].includes(url.protocol) && url.pathname === '/postgres' && (direct || pool) &&
    ![...url.searchParams.keys()].some(k => ['host', 'hostaddr', 'port', 'dbname', 'database', 'user', 'service', 'servicefile'].includes(k.toLowerCase())),
  'FLEET_MIGRATION_DATABASE_REFUSED');
  for (const key of [...url.searchParams.keys()]) {
    if (['uselibpqcompat', 'sslmode', 'sslrootcert'].includes(key.toLowerCase())) url.searchParams.delete(key);
  }
  url.searchParams.set('sslmode', 'verify-full');
  url.searchParams.set('sslrootcert', containerCa);
  let reply;
  try {
    reply = run('docker', ['run', '--rm', '-i', '--user', `${uid}:${gid}`, '-e', 'DATABASE_URL', '-v', `${supabaseCa}:${containerCa}:ro`,
      'postgres@sha256:00bc86618629af00d2937fdc5a5d63db3ff8450acf52f0636ec813c7f4902929',
      'sh', '-c', `test -f ${containerCa} && test -r ${containerCa} || { echo 'Supabase root CA is unreadable' >&2; exit 1; }
exec psql "$DATABASE_URL" -X -q -tA -v ON_ERROR_STOP=1`], {
      env: { ...process.env, DATABASE_URL: url.href }, input: readbackSql(requirements), stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 90_000, maxBuffer: 64 << 10,
    });
  } catch (error) {
    const detail = { kind: 'docker_psql_spawn_failed' };
    if (error.code === 'ETIMEDOUT') detail.kind = 'docker_psql_timeout';
    else if (error.code === 'ENOBUFS') detail.kind = 'docker_psql_output_limit';
    else if (Number.isInteger(error.status)) {
      detail.kind = 'docker_psql_exit';
      detail.exitCode = error.status;
    }
    const stderr = redactStderr(error.stderr, url);
    if (stderr) detail.stderr = stderr;
    insist(false, 'FLEET_MIGRATION_SNAPSHOT_UNREADABLE', detail);
  }
  try { return JSON.parse(reply.toString('utf8')); }
  catch { insist(false, 'FLEET_MIGRATION_SNAPSHOT_UNREADABLE', { kind: 'invalid_json' }); }
}

if (import.meta.main) {
  try {
    const env = process.env;
    const phase = process.argv[2];
    const refused = 'FLEET_MIGRATION_RUN_REFUSED';   // 逐项报全（任务 9d29171f）
    insistEach(refused, [
      [['read', 'before-migrate', 'after-migrate'].includes(phase), refused, 'phase', phase, 'read|before-migrate|after-migrate'],
      [env.GITHUB_SHA === env.EXPECTED_RELEASE_SHA, refused, 'GITHUB_SHA', env.GITHUB_SHA, env.EXPECTED_RELEASE_SHA],
      [/^[1-9][0-9]*$/.test(env.GITHUB_RUN_ID), refused, 'GITHUB_RUN_ID', env.GITHUB_RUN_ID, 'positive integer'],
      [env.GITHUB_RUN_ATTEMPT === '1', refused, 'GITHUB_RUN_ATTEMPT', env.GITHUB_RUN_ATTEMPT, '1'],
    ]);
    const requirements = releaseRequirements(env.GITHUB_SHA);
    // Whimwren rename: the new name first, the old one while callers still set it.
    const snapshot = readProduction(requirements, env.WHIMWREN_ATTESTATION_DATABASE_URL);
    const missing = missingMigrations(requirements, snapshot);
    if (phase === 'before-migrate') insist(missing.length > 0 && missing.join(',') === env.MIGRATIONS, 'FLEET_MIGRATION_PLAN_CHANGED', { missing });
    if (phase !== 'before-migrate') console.log(SNAPSHOT_LABEL, JSON.stringify({ commit: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID,
      requirementsSha256: requirementsDigest(requirements), snapshot }));
    if (phase === 'after-migrate') insist(missing.length === 0, 'FLEET_MIGRATION_INCOMPLETE', { missing });
  } catch (error) {
    console.error(error.code ?? 'FLEET_MIGRATION_READBACK_REFUSED', JSON.stringify(error.detail ?? null));
    process.exitCode = 1;
  }
}
