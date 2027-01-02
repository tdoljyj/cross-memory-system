// Synthetic database transport only. Native and CI callers must opt into their own roles.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const GATEWAY_ROLE = 'whimwren_worker_gateway';
export const CLOSEOUT_MIGRATION = '20261010161848_worker_gateway_closeout_v1.sql';
export const AUTHORIZATION_SUCCESSOR_MIGRATIONS = [
  '20261014044323_all_contexts_authorization_v2.sql',
  '20261014045157_all_contexts_serialization_v2.sql',
  '20261015172722_consent_future_owned_policies.sql',
];
// Scope redesign step 1 reads authorization_effective_no_lock_v2 and patches bodies the successors above install,
// so a fixture that holds the successors back installs this one after them and the rename expand, as production does.
export const SCOPE_READ_MIGRATION = '20261223190000_scope_read_profile_v1.sql';
// Step 2 patches the authorization views the same successors install. Later scope steps with that need join this list.
// Step 3 (20261224222000) patches no function that a search migration patches, so it stays with the scope steps.
export const SCOPE_MIGRATIONS = [SCOPE_READ_MIGRATION, '20261223210000_scope_names_v1.sql',
  '20261224222000_scope_write_profile_v1.sql'];
// Task 804b6c51 rewrites the search body step 1 installs, so it is held back with it and applied right after.
// The merge read scope, the recall, the near bound and the text partition migrations edit the function it leaves,
// so all five wait together, in this order.
export const SEARCH_MIGRATIONS = ['20261223200000_search_context_text_first_v1.sql',
  '20261224221000_project_merge_read_scope_v1.sql', '20261224224000_search_context_recall_v1.sql',
  '20261225003000_search_near_bound_v1.sql', '20261225013000_search_text_partition_parallel_v1.sql'];
export const CI_SIGNATURES = [
  'whimwren_owner_grant_admission_door_v1(text,jsonb)', 'whimwren_owner_grant_door_consume_v1(text,jsonb)',
  'whimwren_work_verify_v1(text,jsonb)', 'whimwren_work_claim_adopt_v1(text,jsonb)',
  'whimwren_work_merge_slot_return_v1(text,jsonb)', 'whimwren_work_claims_active_v1(text,jsonb)',
  'whimwren_work_merge_slot_touch_v1(text,jsonb)', 'whimwren_work_merge_slot_holders_v1(text,jsonb)',
].sort();
// 20261224231000 switches the headless Binding prefix that 20261219020000 still asserts as old, and the fixtures hold
// that one back until after the rename expand. So this one waits too, with the
// revocation that follows it: SCOPE_MIGRATIONS is the list they apply right after it.
SCOPE_MIGRATIONS.push('20261224231000_whimwren_credential_prefix_issue_headless_bnd_v1.sql',
  '20261224232000_whimwren_revoke_unused_legacy_bindings_v1.sql');
// Task 00bc04ad: the rules brief wraps the renamed resume, so it too is created only after the expand.
SCOPE_MIGRATIONS.push('20261225235000_rules_brief_read_v1.sql');
// 96b52978 patches the Owner request door and calls the writer-lock helpers, both installed by the successors.
SCOPE_MIGRATIONS.push('20261226010000_project_owner_ops_v1.sql');
// Task edef9c71 narrows the read scopes the authorization views above return, so it follows every one of them.
SCOPE_MIGRATIONS.push('20261226020000_legacy_connection_read_scope_v1.sql');
// Task 16fe183c patches the mutation core under its renamed schema, which exists only after the expand.
SCOPE_MIGRATIONS.push('20261226030000_task_dependency_restore_guard_v1.sql');
// Task af85e3f7 patches the reconcile and mutation functions as the expand renamed them.
SCOPE_MIGRATIONS.push('20261226040000_execution_intent_source_resolution_v1.sql');
// Task c9b20c37 patches the mutation guard, the renewal and the claims read as the expand renamed them.
SCOPE_MIGRATIONS.push('20261227010000_release_before_close_v1.sql');
// The answer reminders are created under their final name, and the decision notices patch the mutation functions as
// those steps leave them.
SCOPE_MIGRATIONS.push('20261230101000_response_reminders_v1.sql', '20261230110000_decision_notices_v1.sql');
// The board reader adds its branch to the OAuth dispatcher after the reminders' one.
SCOPE_MIGRATIONS.push('20261231020000_board_read_tool_v1.sql');
// Taking the next task adds its branch to the same dispatcher.
SCOPE_MIGRATIONS.push('20261231090000_work_next_v1.sql');
// Claiming only a task already held calls the board function that step creates.
SCOPE_MIGRATIONS.push('20261231100000_work_claim_requires_occupancy_v1.sql');
// The board switch replaces functions the two steps above create.
SCOPE_MIGRATIONS.push('20261231110000_task_board_switch_v1.sql');
// The longer timeout alters the board switch function, so it follows the step that creates it.
SCOPE_MIGRATIONS.push('20261231160000_task_board_switch_timeout_v1.sql');
// Project hooks patch the active claims read and use the project board owner check, so they follow both.
SCOPE_MIGRATIONS.push('20261231170000_project_hooks_v1.sql');
// Unpausing on the Owner's word patches the write check and the board read, so it follows them.
SCOPE_MIGRATIONS.push('20261231200000_task_board_unpause_v1.sql');
// The independent review gate patches the Owner request and confirmation lists the project
// operations step leaves, and adds its branch to the OAuth dispatcher after work_next's one.
SCOPE_MIGRATIONS.push('20261231230000_independent_review_gate_v1.sql');
// Occupancy following the claim's end needs the occupancy table and patches the board function the switch leaves.
SCOPE_MIGRATIONS.push('20270102140000_task_occupancy_follows_claim_end_v1.sql');
// The hooks review replaces the function and patches the read the project hooks step leaves.
SCOPE_MIGRATIONS.push('20270102170000_project_hooks_review_v1.sql');
// The one priority order patches the Task reads and writes those steps leave, so it follows them all.
SCOPE_MIGRATIONS.push('20270102180000_priority_merge_v1.sql');
// The adapter registry patches the claim issue and record write those steps leave, so it follows them all.
SCOPE_MIGRATIONS.push('20270102190000_adapter_claim_check_v1.sql');
// The board write adds its branch to the OAuth dispatcher and reads the order that step creates.
SCOPE_MIGRATIONS.push('20270102200000_priority_board_v1.sql');
// The red-pr rank patches the one priority order above, so it follows it.
SCOPE_MIGRATIONS.push('20270102210000_red_pr_rank_v1.sql');
// The switch calls the fill and board functions those steps create; in an empty database it leaves the order off.
SCOPE_MIGRATIONS.push('20270102220000_priority_switch_v1.sql');
// The number reference migration calls the pattern function the recall migration creates, so it waits with the search list.
SEARCH_MIGRATIONS.push('20261225014000_search_number_reference_v1.sql');
export const CONNECTION_SELF_SIGNATURE = 'whimwren_ci_connection_self_v1(text,jsonb)';
const cloud = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const transition = await fs.readFile(path.join(cloud,'supabase/migrations/20261009070002_worker_gateway_transition_v1.sql'),'utf8');
export const WORKER_SIGNATURES = [...transition.matchAll(/'(public\.clued_[a-z0-9_]+\([^']*\))'/g)].map(m=>m[1].replace(/^public\.clued_/,'whimwren_')).sort();
assert.equal(WORKER_SIGNATURES.length,80);
assert.equal(new Set(WORKER_SIGNATURES).size,80);
// The historical gateway closeout stays exactly 80. Only the explicit later
// physical-start migration adds these two authenticated serving-Worker doors;
// it adds no anon/Binding/public definer access.
export const SCAN_START_GATEWAY_SIGNATURES = ['whimwren_ci_scan_start_hosted_v1(jsonb)', 'whimwren_ci_scan_start_policy_v1(jsonb)'].sort();
// Unified scheduling 2B (20261106090000) adds the CI node signature gateway's
// two serving-Worker doors, again for the Worker gateway only.
export const CI_NODE_GATEWAY_SIGNATURES = ['whimwren_ci_node_command_v1(text,jsonb,jsonb,jsonb)', 'whimwren_ci_node_trust_v1(text,uuid)'].sort();
export const WORKER_DUE_SIGNATURE = 'whimwren_worker_due_v1(text)';
export const PR_MERGED_EVENT_SIGNATURE = 'whimwren_work_pr_merged_event_v1(jsonb)';
// The resident's PR lifecycle report (20261119140000): one more anon CI door, ci-admission only inside.
export const PR_LIFECYCLE_REPORT_SIGNATURE = 'whimwren_work_pr_lifecycle_report_v1(text,jsonb)';
// Whether a universal node package is accepted (20261125100000): one anon reader, no token, read only.
export const FLEET_ACCEPT_STATUS_SIGNATURE = 'whimwren_fleet_accept_status_v1(text)';
// 定向测试准入（PLAN-targeted-balanced-allocation-20261130 §12.1）：节点连接的匿名入口（20261130153000）。
export const TARGETED_ADMISSION_SIGNATURE = 'whimwren_ci_targeted_admission_v1(text,jsonb)';
// The CI flaky quarantine list (20261130160000): one anon reader, no token, read only.
export const FLAKY_QUARANTINE_SIGNATURE = 'whimwren_ci_flaky_quarantine_v1()';
// The Owner's confirmation notices (20261206100000): two gateway RPCs for the Worker's push sender and one anon reader
// of the fleet acceptance request's notice, no token, read only.
export const OWNER_NOTIFY_GATEWAY_SIGNATURES = ['whimwren_owner_notify_due_v1(text,jsonb)', 'whimwren_owner_notify_report_v1(text,jsonb)'];
export const FLEET_ACCEPT_NOTICE_SIGNATURE = 'whimwren_fleet_accept_notice_v1(text)';
// The fleet version prefix (20261213130000): one anon reader, no token, read only.
export const FLEET_VERSION_PREFIX_SIGNATURE = 'whimwren_fleet_version_prefix_v1()';
// 新加匿名 RPC 时同一提交里要一起改的地方；匿名授权断言红时整句给出（任务 6f6ed4c3）。
export const ANON_GRANT_HINT = '匿名角色的函数授权必须与该迁移阶段逐项一致。新加匿名 RPC 时同一提交里一起改：本文件的签名常量、CLOSEOUT_SUCCESSOR_GRANTS 与 anonymous 期望；ci-scan-start-native-db.test.mjs 的 anon 期望；迁移登记进 work/independent-ci-resident-v1/rollout/fleet/release-migrations.json 或在 release-migrations-not-required.json 声明理由；发布包代码点名它的，apps/whimwren-cloud/tests/fleet-node-contract-db.test.mjs 须经桥调用一次（否则 FLEET_PREVIOUS_CONTRACT_UNEXERCISED）';
// The connection renewal pair (20261119033000): two gateway RPCs.
export const RENEW_SIGNATURES = ['whimwren_ci_connection_renew_trust_v1(uuid,uuid,text,text)', 'whimwren_ci_connection_renew_v1(jsonb)'];
// The hosted CI identity door (20261206090000): one more serving-Worker door, for the Worker gateway only.
export const HOSTED_RPC_SIGNATURE = 'whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)';
// Script identity (20261212000000): the registration tool's RPC and the /script-identity/v1 door's two, gateway only.
export const SCRIPT_IDENTITY_SIGNATURES = ['whimwren_script_identity_register_v1(text,jsonb)',
  'whimwren_script_identity_rpc_v1(uuid,text,text,jsonb)', 'whimwren_script_identity_trust_v1(uuid,text)'];
// Project board (_project_board_sections_v1): the /project-board/v1 door's two, gateway only.
export const PROJECT_BOARD_SIGNATURES = ['whimwren_project_board_key_rpc_v1(jsonb)', 'whimwren_project_board_key_trust_v1(jsonb)'];

// M2 qualification issuance (20270101040000): the issuer and the read-only validator, gateway only.
export const M2_QUALIFICATION_GATEWAY_SIGNATURES = ['whimwren_model_m2_qualification_issue_candidate(text,jsonb)',
  'whimwren_model_m2_qualification_refs_candidate(text,jsonb)'].sort();

// The rules brief's read (20261225235000): one more serving-Worker door, for the Worker gateway only.
export const RULES_BRIEF_SIGNATURE = 'whimwren_rules_brief_v1(text)';
// The short reminders next to an answer (20261230101000): one more serving-Worker door, for the Worker gateway only.
export const RESPONSE_REMINDERS_SIGNATURE = 'whimwren_response_reminders_v1(text,jsonb)';
// The task board an agent reads (20261231020000): for the Worker gateway only.
export const BOARD_READ_SIGNATURE = 'whimwren_board_read_v1(text,jsonb)';
// Taking the next task (20261231090000): for the Worker gateway only.
export const WORK_NEXT_SIGNATURE = 'whimwren_work_next_v1(text,jsonb)';
// Writing a board column over a connection (20270102200000): for the Worker gateway only.
export const BOARD_WRITE_SIGNATURE = 'whimwren_board_write_v1(text,jsonb)';
// Independent review receipts (20261231230000): submit and read, for the Worker gateway only.
export const WORK_REVIEW_SIGNATURES = ['whimwren_work_review_read_v1(text,jsonb)',
  'whimwren_work_review_submit_v1(text,jsonb)'];
// Client advisories (20270101193000): resume sync and the high-severity push
// due/report pair, for the Worker gateway only.
export const CLIENT_ADVISORIES_SIGNATURES = ['whimwren_client_advisories_sync_v1(text,jsonb)',
  'whimwren_client_advisory_notify_due_v1(text,jsonb)',
  'whimwren_client_advisory_notify_report_v1(text,jsonb)'];
// Red PR report and reminders (20270102163000): the holder's session reminders
// beside tool answers and the 30-minute fix-red Owner push due/report pair, for
// the Worker gateway only.
export const RED_PR_GATEWAY_SIGNATURES = ['whimwren_red_pr_reminders_v1(text,jsonb)',
  'whimwren_red_pr_notify_due_v1(text,jsonb)',
  'whimwren_red_pr_notify_report_v1(text,jsonb)'];
// The CI train's red-PR report door (20270102163000): one anon-granted RPC the
// scanner calls with the public key and its own binding token in the body.
export const RED_PR_REPORT_SIGNATURE = 'whimwren_red_pr_report_v1(text,jsonb)';

export async function findGatewayCloseoutMigration(cloudRoot=cloud) {
  const names=(await fs.readdir(path.join(cloudRoot,'supabase/migrations'))).filter(n=>n.endsWith('_worker_gateway_closeout_v1.sql'));
  assert.deepEqual(names,[CLOSEOUT_MIGRATION],'the exact formal stage-2 migration must be present once');
  return CLOSEOUT_MIGRATION;
}
export async function setWorkerGatewayCaller(client) {
  // A chain stopped part way, or one that applies older migrations after the role successor, grants only the role
  // from before the rename. Once 20270101170000 has run, or that role is gone, the new one is the only caller.
  await client.query('reset role');
  // Read from the catalog: the session may be a login role with no usage on whimwren_private.
  const {rows:[{role}]} = await client.query(`select (case when exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
      where n.nspname='whimwren_private' and p.proname='authorization_writer_gateway_hint_v2' and strpos(p.prosrc,'clued_worker_gateway')=0)
    then to_regrole('whimwren_worker_gateway') else coalesce(to_regrole('clued_worker_gateway'),to_regrole('whimwren_worker_gateway')) end)::text as role`);
  await client.query('set role '+role);
  await client.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({role})]);
}
export async function workerGatewayRpc(client,name,proof,input) {
  assert.match(name,/^(clued|whimwren)_[a-z0-9_]+$/,'only fixed public RPC names');
  const signature=name+(input===undefined?'(text)':'(text,jsonb)');
  // B5b: a database built before the rename is called by its old clued_ names; the manifest keeps the
  // new whimwren_ names, so accept the same signature under either name.
  const legacySignature=signature.replace(/^(?:clued|whimwren)_/, m => m.startsWith('clued_') ? 'whimwren_' : 'clued_');
  assert.ok(WORKER_SIGNATURES.includes(signature)||WORKER_SIGNATURES.includes(legacySignature),
    'RPC must be a C1 Worker overload: '+signature);
  await setWorkerGatewayCaller(client);
  const result=input===undefined
    ?await client.query(`select public.${name}($1::text) as value`,[proof])
    :await client.query(`select public.${name}($1::text,$2::jsonb) as value`,[proof,JSON.stringify(input)]);
  return result.rows[0].value;
}
export async function snapshotCallerCatalog(db) {
  return (await db.query(`select n.nspname,p.oid::regprocedure::text signature,
    pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,p.proacl::text acl,
    encode(sha256(convert_to(p.prosrc,'UTF8')),'hex') source_hash
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where (n.nspname='public' and (p.proname like 'whimwren\\_%' or (p.proname like 'clued\\_%' and to_regnamespace('whimwren'||'_private') is null))) or n.nspname='whimwren_private'
      or (n.nspname='auth' and p.proname in ('uid','jwt')) order by 1,2`)).rows;
}
// The sealed closeout (20261010161848) refuses any caller privilege outside its
// own manifest, so replaying it after the full chain fails on the privileges
// that explicit later successors add on purpose. These are exactly those
// privileges. A later successor that adds one appends it here and, where it
// adds a new signature constant, names its migration in a comment at that
// constant.
export const CLOSEOUT_SUCCESSOR_GRANTS = [
  ...RENEW_SIGNATURES.map(s => ['public.' + s, GATEWAY_ROLE]),
  ['public.whimwren_ci_scan_start_hosted_v1(jsonb)', GATEWAY_ROLE],
  ['public.whimwren_ci_scan_start_policy_v1(jsonb)', GATEWAY_ROLE],
  ['public.whimwren_ci_node_command_v1(text,jsonb,jsonb,jsonb)', GATEWAY_ROLE],
  ['public.whimwren_ci_node_trust_v1(text,uuid)', GATEWAY_ROLE],
  ['public.'+WORKER_DUE_SIGNATURE, GATEWAY_ROLE],
  ['public.' + PR_MERGED_EVENT_SIGNATURE, GATEWAY_ROLE],
  ['public.' + HOSTED_RPC_SIGNATURE, GATEWAY_ROLE],
  ['public.' + RULES_BRIEF_SIGNATURE, GATEWAY_ROLE],
  ['public.' + RESPONSE_REMINDERS_SIGNATURE, GATEWAY_ROLE],
  ['public.' + BOARD_READ_SIGNATURE, GATEWAY_ROLE],
  ['public.' + BOARD_WRITE_SIGNATURE, GATEWAY_ROLE],
  ...WORK_REVIEW_SIGNATURES.map(s => ['public.' + s, GATEWAY_ROLE]),
  ...CLIENT_ADVISORIES_SIGNATURES.map(s => ['public.' + s, GATEWAY_ROLE]),
  ...SCRIPT_IDENTITY_SIGNATURES.map(s => ['public.' + s, GATEWAY_ROLE]),
  ...PROJECT_BOARD_SIGNATURES.map(s => ['public.' + s, GATEWAY_ROLE]),
  ...M2_QUALIFICATION_GATEWAY_SIGNATURES.map(s => ['public.' + s, GATEWAY_ROLE]),
  ...RED_PR_GATEWAY_SIGNATURES.map(s => ['public.' + s, GATEWAY_ROLE]),
  ['public.' + CONNECTION_SELF_SIGNATURE, 'anon'],
  ['public.' + PR_LIFECYCLE_REPORT_SIGNATURE, 'anon'],
  ['public.' + FLEET_ACCEPT_STATUS_SIGNATURE, 'anon'],
  ['public.' + TARGETED_ADMISSION_SIGNATURE, 'anon'],
  ['public.' + FLAKY_QUARANTINE_SIGNATURE, 'anon'],
  ...OWNER_NOTIFY_GATEWAY_SIGNATURES.map(s => ['public.' + s, GATEWAY_ROLE]),
  ['public.' + FLEET_ACCEPT_NOTICE_SIGNATURE, 'anon'],
  ['public.' + FLEET_VERSION_PREFIX_SIGNATURE, 'anon'],
  ['public.' + RED_PR_REPORT_SIGNATURE, 'anon'],
];
// Replays the sealed closeout SQL unchanged. Where a successor is installed,
// its own privilege is set aside for the replay and put back afterwards (same
// grantor, so the ACL text is unchanged); the closeout still checks every
// other function, role and ACL exactly. Before the successors this is a plain
// replay.
// 20261204230000_projection_watchdog_retire_v1 drops the refresh heartbeat RPC,
// one of the sealed closeout's 80 Worker signatures (Task 0acec439). The
// closeout requires every manifest function, so where it is retired a stand-in
// of the manifest's shape (owned by postgres, SECURITY DEFINER, executable by
// the gateway only) exists for the closeout's run and is dropped after it.
export const RETIRED_WORKER_SIGNATURES = ['clued_mcp_projection_refresh_heartbeat(text,jsonb)'];
const HEARTBEAT_STAND_IN = `create function public.clued_mcp_projection_refresh_heartbeat(p_token_hash text,p_input jsonb)
    returns jsonb language sql security definer set search_path='' as 'select null::jsonb';
  alter function public.clued_mcp_projection_refresh_heartbeat(text,jsonb) owner to postgres;
  revoke all on function public.clued_mcp_projection_refresh_heartbeat(text,jsonb) from public;
  grant execute on function public.clued_mcp_projection_refresh_heartbeat(text,jsonb) to ${GATEWAY_ROLE}`;
export async function withRetiredWorkerStandIns(db, body) {
  const retired = (await db.query('select to_regprocedure($1) is null retired', ['public.' + RETIRED_WORKER_SIGNATURES[0]])).rows[0].retired;
  if (retired) await db.query(HEARTBEAT_STAND_IN);
  try {
    return await body();
  } finally {
    if (retired) await db.query('drop function public.' + RETIRED_WORKER_SIGNATURES[0]);
  }
}
// whether this database still has the old names (the wrapper in legacy-name-fixture.mjs probes on each query)
async function isLegacy(db) { await db.query('select 1'); return db.legacyNames?.() ?? false; }
// The closeout's manifest arrays, read from its own text so that there is one list. Names are given as the closeout writes them (clued_).
function closeoutManifest(closeoutSql, array) {
  const body = closeoutSql.match(new RegExp(array + ' text\\[\\]:=array\\[([^\\]]*)\\]'));
  assert.ok(body, 'the closeout names ' + array);
  return [...body[1].matchAll(/'(public\.clued_[^']+)'/g)].map(m => m[1]);
}
async function revokeCloseoutManifest(db, closeoutSql) {
  const ci = closeoutManifest(closeoutSql, 'ci_signatures');
  const revoke = [
    ...closeoutManifest(closeoutSql, 'expected_signatures').filter(signature => !ci.includes(signature)).map(signature => [signature, 'public,anon,authenticated,service_role']),
    ...closeoutManifest(closeoutSql, 'legacy_signatures').map(signature => [signature, 'public,anon']),
  ];
  assert.ok(revoke.length >= 78, 'the closeout manifest lists the Worker overloads');
  for (const [signature, roles] of revoke) {
    // the new name, and the old-name shim where the rename left one; a function the chain has retired is not there to revoke
    for (const name of [signature.replace(/^public\.clued_/, 'public.whimwren_'), signature]) {
      const {rows:[row]} = await db.query('select to_regprocedure($1) is not null present', [name]);
      if (row.present) await db.query(`revoke execute on function ${name} from ${roles}`);
    }
  }
}
export async function replayGatewayCloseout(db, closeoutSql) {
  // B5b: the sealed closeout fingerprints function bodies and names, which the rename rewrites, so it can only replay as
  // written on the old names (the full chain replays it in its own place, before the rename). A test that holds it back and
  // replays it at the end, after the rename, still needs its effect: the revocations, which are all it changes. They are
  // applied here from the closeout's own manifest, on the new names and on their old-name shims. What is not repeated is
  // the closeout's source-bound preflight and its catalog comparison.
  if (!(await isLegacy(db))) return revokeCloseoutManifest(db, closeoutSql);
  const present = [];
  for (const [signature, role] of CLOSEOUT_SUCCESSOR_GRANTS) {
    const {rows:[row]} = await db.query(`select to_regprocedure($1) is not null
      and has_function_privilege($2,to_regprocedure($1),'EXECUTE') granted`, [signature, role]);
    if (row.granted) present.push([signature, role]);
  }
  for (const [signature, role] of present) await db.query(`revoke execute on function ${signature} from ${role}`);
  try {
    return await withRetiredWorkerStandIns(db, async () => db.query(closeoutSql));
  } finally {
    for (const [signature, role] of present) await db.query(`grant execute on function ${signature} to ${role}`);
  }
}
export async function assertGatewayCloseoutBoundary(db) {
  const signatures=async(role,definersOnly)=> (await db.query(`select p.oid::regprocedure::text signature
    from pg_proc p where p.pronamespace='public'::regnamespace
    and ($3 or p.proname not like 'clued\\_%') -- B5b: old-name shims coexist; the boundary is the new names
    and ($2::boolean=false or p.prosecdef) and has_function_privilege($1,p.oid,'EXECUTE') order by 1`,[role,definersOnly,await isLegacy(db)])).rows.map(r=>r.signature.replace(/^public\./,'')
    // A chain replayed on the old names creates the project board pair, the M2 qualification pair, the client advisories trio and the red PR trio under clued_; neither
    // name is in legacy-name-tokens.json (both are newer than the rename), so read them back here.
    .replace(/^clued_(?=project_board_key_)/,'whimwren_').replace(/^clued_(?=model_m2_qualification_)/,'whimwren_').replace(/^clued_(?=client_advisor)/,'whimwren_').replace(/^clued_(?=red_pr_)/,'whimwren_')).sort();
  const successor = (await db.query("select to_regclass('whimwren_private.ci_scan_start_keys_v1') is not null present")).rows[0].present;
  const nodeGateway = (await db.query("select to_regclass('whimwren_private.ci_node_commands_v1') is not null present")).rows[0].present;
  const dueInstalled = (await db.query('select to_regprocedure($1) is not null present', ['public.'+WORKER_DUE_SIGNATURE])).rows[0].present;
  const mergeEventInstalled = (await db.query('select to_regprocedure($1) is not null present', ['public.' + PR_MERGED_EVENT_SIGNATURE])).rows[0].present;
  const renewInstalled = (await db.query("select to_regclass('whimwren_private.ci_connection_renewals_v1') is not null present")).rows[0].present;
  const ownerNotify = (await db.query('select to_regprocedure($1) is not null present', ['public.' + OWNER_NOTIFY_GATEWAY_SIGNATURES[0]])).rows[0].present;
  const hostedInstalled = (await db.query('select to_regprocedure($1) is not null present', ['public.' + HOSTED_RPC_SIGNATURE])).rows[0].present;
  const scriptIdentity = (await db.query('select to_regprocedure($1) is not null present', ['public.' + SCRIPT_IDENTITY_SIGNATURES[1]])).rows[0].present;
  const rulesBrief = (await db.query('select to_regprocedure($1) is not null present', ['public.' + RULES_BRIEF_SIGNATURE])).rows[0].present;
  const responseReminders = (await db.query('select to_regprocedure($1) is not null present', ['public.' + RESPONSE_REMINDERS_SIGNATURE])).rows[0].present;
  const boardRead = (await db.query('select to_regprocedure($1) is not null present', ['public.' + BOARD_READ_SIGNATURE])).rows[0].present;
  const workNext = (await db.query('select to_regprocedure($1) is not null present', ['public.' + WORK_NEXT_SIGNATURE])).rows[0].present;
  const boardWrite = (await db.query('select to_regprocedure($1) is not null present', ['public.' + BOARD_WRITE_SIGNATURE])).rows[0].present;
  const workReview = (await db.query('select to_regprocedure($1) is not null present', ['public.' + WORK_REVIEW_SIGNATURES[0]])).rows[0].present;
  const clientAdvisories = (await db.query('select to_regprocedure($1) is not null present', ['public.' + CLIENT_ADVISORIES_SIGNATURES[0]])).rows[0].present;
  const redPr = (await db.query('select to_regprocedure($1) is not null present', ['public.' + RED_PR_GATEWAY_SIGNATURES[0]])).rows[0].present;
  const redPrReport = (await db.query('select to_regprocedure($1) is not null present', ['public.' + RED_PR_REPORT_SIGNATURE])).rows[0].present;
  const projectBoard = (await db.query('select to_regprocedure($1) is not null present', ['public.' + PROJECT_BOARD_SIGNATURES[0]])).rows[0].present;
  const m2Issued = (await db.query('select to_regprocedure($1) is not null present',
    ['public.whimwren_model_m2_qualification_issue_candidate(text,jsonb)'])).rows[0].present;
  const retired = (await db.query(`select array(select 'whimwren_'||substr(s,7) from unnest($1::text[]) s where to_regprocedure('public.'||s) is null and to_regprocedure('public.whimwren_'||substr(s,7)) is null) retired`,
    [RETIRED_WORKER_SIGNATURES])).rows[0].retired;
  const expected = [...WORKER_SIGNATURES.filter(s => !retired.includes(s)), ...(renewInstalled ? RENEW_SIGNATURES : []), ...(successor ? SCAN_START_GATEWAY_SIGNATURES : []),
    ...(nodeGateway ? CI_NODE_GATEWAY_SIGNATURES : []), ...(dueInstalled ? [WORKER_DUE_SIGNATURE] : []),
    ...(mergeEventInstalled ? [PR_MERGED_EVENT_SIGNATURE] : []), ...(hostedInstalled ? [HOSTED_RPC_SIGNATURE] : []), ...(rulesBrief ? [RULES_BRIEF_SIGNATURE] : []), ...(responseReminders ? [RESPONSE_REMINDERS_SIGNATURE] : []), ...(boardRead ? [BOARD_READ_SIGNATURE] : []), ...(workNext ? [WORK_NEXT_SIGNATURE] : []), ...(boardWrite ? [BOARD_WRITE_SIGNATURE] : []), ...(workReview ? WORK_REVIEW_SIGNATURES : []), ...(clientAdvisories ? CLIENT_ADVISORIES_SIGNATURES : []), ...(ownerNotify ? OWNER_NOTIFY_GATEWAY_SIGNATURES : []),
    ...(scriptIdentity ? SCRIPT_IDENTITY_SIGNATURES : []), ...(projectBoard ? PROJECT_BOARD_SIGNATURES : []),
    ...(m2Issued ? M2_QUALIFICATION_GATEWAY_SIGNATURES : []), ...(redPr ? RED_PR_GATEWAY_SIGNATURES : [])].sort();
  assert.deepEqual(await signatures(GATEWAY_ROLE,false),expected,
    'Gateway grants match the historical closeout and the installed successor RPCs');
  const self = (await db.query('select to_regprocedure($1) is not null present', ['public.' + CONNECTION_SELF_SIGNATURE])).rows[0].present;
  const lifecycle = (await db.query('select to_regprocedure($1) is not null present', ['public.' + PR_LIFECYCLE_REPORT_SIGNATURE])).rows[0].present;
  const fleetAccept = (await db.query('select to_regprocedure($1) is not null present', ['public.' + FLEET_ACCEPT_STATUS_SIGNATURE])).rows[0].present;
  const targeted = (await db.query('select to_regprocedure($1) is not null present', ['public.' + TARGETED_ADMISSION_SIGNATURE])).rows[0].present;
  const flakyQuarantine = (await db.query('select to_regprocedure($1) is not null present', ['public.' + FLAKY_QUARANTINE_SIGNATURE])).rows[0].present;
  const fleetNotice = (await db.query('select to_regprocedure($1) is not null present', ['public.' + FLEET_ACCEPT_NOTICE_SIGNATURE])).rows[0].present;
  const fleetPrefix = (await db.query('select to_regprocedure($1) is not null present', ['public.' + FLEET_VERSION_PREFIX_SIGNATURE])).rows[0].present;
  const anonymous = [...CI_SIGNATURES, ...(self ? [CONNECTION_SELF_SIGNATURE] : []), ...(lifecycle ? [PR_LIFECYCLE_REPORT_SIGNATURE] : []),
    ...(fleetAccept ? [FLEET_ACCEPT_STATUS_SIGNATURE] : []), ...(targeted ? [TARGETED_ADMISSION_SIGNATURE] : []),
    ...(flakyQuarantine ? [FLAKY_QUARANTINE_SIGNATURE] : []), ...(fleetNotice ? [FLEET_ACCEPT_NOTICE_SIGNATURE] : []),
    ...(fleetPrefix ? [FLEET_VERSION_PREFIX_SIGNATURE] : []), ...(redPrReport ? [RED_PR_REPORT_SIGNATURE] : [])].sort();
  assert.deepEqual(await signatures('anon',true), anonymous, ANON_GRANT_HINT);
}

// The historical closeout is source-bound and must be proved before successors.
// For the current authorization pair, observe actual catalog identity and ACLs
// rather than replaying the old source fingerprint against deliberately changed bodies.
export async function snapshotAuthorizationCallerBoundary(db) {
  return (await db.query(`select p.oid::text oid,p.oid::regprocedure::text signature,
    pg_get_userbyid(p.proowner) owner,p.prosecdef,p.proconfig,p.proacl::text acl
    from pg_proc p where p.pronamespace='public'::regnamespace and (p.proname like 'whimwren\\_%' or (p.proname like 'clued\\_%' and to_regnamespace('whimwren'||'_private') is null))
    order by signature`)).rows;
}
export async function assertAuthorizationSuccessorBoundary(db, before) {
  assert.deepEqual(await snapshotAuthorizationCallerBoundary(db),before,
    'the authorization successors preserve every public RPC OID, owner, definer configuration and ACL');
  await assertGatewayCloseoutBoundary(db);
  assert.equal((await db.query('select whimwren_private.authorization_serialization_ready_v2() ready')).rows[0].ready,true);
  const entrances = [
    ['public.whimwren_development_owner_v14(jsonb)','authorization_writer_native_context_v2'],
    ['public.whimwren_authorization_manage_v12(jsonb)','authorization_writer_guard_v2'],
    ['public.whimwren_user_project_mutate_v2(jsonb,text)','authorization_writer_guard_v2'],
    ['public.whimwren_project_mutate_v2(text,jsonb)','authorization_writer_project_hint_v2(p_token_hash,true)'],
    ['whimwren_private.ii_pub_whimwren_authorization_approve_v12(text,uuid,bigint,jsonb,text,timestamptz)','authorization_writer_guard_v2'],
  ];
  for (const [signature,anchor] of entrances) {
    const row=(await db.query(`select pg_get_userbyid(proowner) owner,prosecdef,proconfig,prosrc
      from pg_proc where oid=$1::regprocedure`,[signature])).rows[0];
    assert.equal(row.owner,'postgres',signature);
    assert.equal(row.prosecdef,true,signature);
    assert.deepEqual(row.proconfig,['search_path=""'],signature);
    assert.ok(row.prosrc.includes(anchor),'actual qualified early entrance: '+signature);
  }
  for (const signature of ['public.whimwren_authorization_manage_v12(jsonb)',
    'public.whimwren_development_owner_v14(jsonb)','public.whimwren_user_project_mutate_v2(jsonb,text)']) {
    for (const role of ['anon','authenticated','service_role',GATEWAY_ROLE])
      assert.equal((await db.query("select has_function_privilege($1,$2,'EXECUTE') allowed",[role,signature])).rows[0].allowed,
        role==='authenticated',signature+' '+role);
  }
  for (const signature of ['whimwren_private.authorization_writer_guard_v2(uuid)',
    'whimwren_private.authorization_writer_lock_fanout_v2(uuid,uuid[])',
    'whimwren_private.authorization_reduce_sources_v2(uuid,uuid,jsonb,uuid)']) {
    for (const role of ['anon','authenticated','service_role',GATEWAY_ROLE])
      assert.equal((await db.query("select has_function_privilege($1,$2,'EXECUTE') allowed",[role,signature])).rows[0].allowed,false,
        'private helper remains unreachable: '+signature+' '+role);
  }
}
