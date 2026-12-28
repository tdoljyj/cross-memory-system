// Task 53326f79 PR-C migration 2 (20261212040000): the node queue view is gone. fleet_idle_v1 keeps
// only the fleet_node_delivery_evidence_v1.runtime->>'idle' criterion, fleet_selfcheck_v1 loses the
// ci_node_queue_view_v1 left join and its (b) branch, fleet_selfcheck_inline_v1 is rebuilt from the
// rewritten body, the CI command gate loses its ci_queue_report branch, and the table, its validator,
// ci_queue_report_v1 and whimwren_merge_queue_resident_v1 are dropped. Everything the heartbeat, the
// renewal door, the fleet state machine and the hosted train carry stays.
import assert from 'node:assert/strict';
import test from 'node:test';
import { drill } from './merge-train-rollout-db.test.mjs';

// The keep list (task 53326f79 PR-C brief): none of these may be dropped.
const KEEP = [
  'ci_failover_watchdog_view_v1', 'ci_failover_nodes_status_v1', 'ci_failover_heartbeat_caller_v1',
  'binding_role_handover_core_v1', 'binding_role_handover_check_v1', 'binding_role_handover_view_v1',
  'binding_role_resident_held_v1', 'fleet_handover_check_v1', 'ci_renewal_handover_v1',
  'fleet_role_lock_v1', 'fleet_restore_resident_duty_v1', 'ci_node_on_duty_v1',
  'ci_duty_admits_v1', 'ci_duty_holder_v1', 'ci_duty_phase_v1', 'ci_duty_project_v1',
  'work_claim_ci_queue_join_v1', 'merge_queue_ordering_v1', 'merge_queue_rank_v1', 'merge_queue_recorded_v1',
  'merge_queue_setting_view_v1', 'merge_slot_admits_v1',
  'whimwren_work_merge_slot_holders_v1', 'whimwren_work_merge_slot_return_v1', 'whimwren_work_merge_slot_touch_v1',
  'work_claim_merge_queue_v2', 'work_claim_merge_queue_current_v1', 'work_claim_merge_queue_refs_v1',
  'work_claim_merge_queue_yield_v1', 'work_claim_merge_queue_keepalive_v1',
];

// The drill fixture applies every migration (so the three PR-C migrations too) to an isolated database.
test('PR-C migration 2: the queue view is gone, the fleet state machine and the keep list stay', async (t) => {
  const d = await drill(t);
  const rows = async (text, args = []) => (await d.admin.query(text, args)).rows;

  await t.test('the queue view objects are dropped', async () => {
    const [row] = await rows(`select
      to_regprocedure('whimwren_private.ci_queue_report_v1(public.whimwren_agent_bindings,jsonb)') is null as report_gone,
      to_regprocedure('whimwren_private.ci_node_queue_view_valid_v1(jsonb)') is null as valid_gone,
      to_regprocedure('public.whimwren_merge_queue_resident_v1(jsonb)') is null as resident_gone,
      to_regclass('whimwren_private.ci_node_queue_view_v1') is null as table_gone`);
    assert.equal(row.report_gone, true, 'whimwren_private.ci_queue_report_v1 must be dropped');
    assert.equal(row.valid_gone, true, 'whimwren_private.ci_node_queue_view_valid_v1 must be dropped');
    assert.equal(row.resident_gone, true, 'public.whimwren_merge_queue_resident_v1 must be dropped');
    assert.equal(row.table_gone, true, 'whimwren_private.ci_node_queue_view_v1 must be dropped');
  });

  await t.test('no function body mentions the queue view or the report any more; the CI command gate lost its branch', async () => {
    const [row] = await rows(`select
      pg_get_functiondef('whimwren_private.fleet_idle_v1(uuid,uuid)'::regprocedure) as idle_body,
      pg_get_functiondef('whimwren_private.fleet_selfcheck_v1(uuid,uuid,timestamptz)'::regprocedure) as selfcheck_body,
      pg_get_functiondef('whimwren_private.fleet_selfcheck_inline_v1(uuid,uuid,timestamptz)'::regprocedure) as inline_body,
      pg_get_functiondef('whimwren_private.work_claim_ci_command_v1(text,jsonb)'::regprocedure) as command_body`);
    assert.ok(!row.idle_body.includes('ci_node_queue_view_v1'), 'fleet_idle_v1 must not read the queue view');
    assert.ok(!row.selfcheck_body.includes('ci_node_queue_view_v1'), 'fleet_selfcheck_v1 must not read the queue view');
    assert.ok(!row.inline_body.includes('ci_node_queue_view_v1'), 'fleet_selfcheck_inline_v1 must not read the queue view');
    assert.ok(row.idle_body.includes("runtime->>'idle'"), 'fleet_idle_v1 keeps the runtime idle criterion');
    assert.ok(row.inline_body.includes('clock_timestamp()') && !row.inline_body.includes('statement_timestamp()'),
      'the inline copy keeps its clock_timestamp() substitution');
    assert.ok(!row.command_body.includes('ci_queue_report'), 'the CI command gate must not route ci_queue_report');
    assert.ok(row.command_body.includes('ci_queue_join'), 'the CI command gate keeps the queue join branch');
  });

  await t.test('a node that reports runtime idle is idle, one that does not is not', async () => {
    const node = await d.addNode('idle-only');
    const evidence = (runtime) => d.admin.query(`insert into whimwren_private.fleet_node_delivery_evidence_v1
      (node_id,user_id,registration_version,binding_generation,heartbeat_sequence,observed_at,evidence_sha256,evidence,runtime)
      select n.node_id,n.user_id,n.version,n.binding_generation,l.heartbeat_sequence,l.last_heartbeat_at,$2,'{}'::jsonb,$3::jsonb
      from whimwren_private.ci_nodes_v1 n join whimwren_private.ci_node_liveness_v1 l using(node_id,user_id) where n.node_id=$1
      on conflict (node_id) do update set runtime=excluded.runtime`, [node.id, d.digest(JSON.stringify(runtime)), JSON.stringify(runtime)]);
    const idle = async () => (await rows('select whimwren_private.fleet_idle_v1($1,$2) as idle', [d.user, node.id]))[0].idle;
    await evidence({ idle: true });
    assert.equal(await idle(), true, 'runtime idle=true alone must make the node idle (no queue view row exists)');
    await evidence({ idle: false });
    assert.equal(await idle(), false, 'runtime idle=false must not be rescued by any fallback');
  });

  await t.test('the keep list survives PR-C', async () => {
    const present = (await rows(`select p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname in ('whimwren_private','public') and p.proname = any($1)`, [KEEP])).map((row) => row.proname);
    const absent = KEEP.filter((name) => !present.includes(name));
    const [{ n: front }] = await rows(`select count(*)::int as n from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='whimwren_private' and p.proname like 'work_claim_merge_front_%'`);
    assert.ok(front >= 5, 'the work_claim_merge_front_* family stays (found ' + front + ')');
    assert.deepEqual(absent, [], 'these functions must not be dropped');
  });
});
