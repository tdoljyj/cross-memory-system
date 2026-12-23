// Windows 安装器对真实维护 RPC 的用例（2f404059）：只由 win32 套件 fleet-contract 执行，文件里不写平台门控。
// 交班、恢复、回执这些服务端语义由 fleet-delivery-release-db.test.mjs 在 production-schema 上照旧覆盖。
import assert from 'node:assert/strict';
import test from 'node:test';
import { sha } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/fleet-fixtures.mjs';
import { fixtureId as id } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/delivery-release-fixture.mjs';
import {
  dbValue, installedSource, owner, primary, reinstallThroughMaintenanceRpc, repo, seedPreviousSchema, seedSealedPackage, standby, testDelivery,
} from './fleet-delivery-db-fixture.mjs';

test('Windows 清洁重装用真实节点 RPC 等待排空和服务端恢复', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin } = db;
    const pkg = await seedSealedPackage(db, 26, installedSource);
    await admin.query('delete from whimwren_private.ci_node_liveness_v1 where node_id=$1', [standby]);
    await admin.query(`insert into whimwren_private.fleet_landing_v1(user_id,node_id,effect_key,grant_id,binding_generation,base_sha,test_sha,started_at)
      values($1,$2,$3,$4,1,$5,$6,clock_timestamp())`,
    [owner, primary, sha('installer drain'), pkg.grantId, 'a'.repeat(40), 'b'.repeat(40)]);
    const tokenHash = sha('fixture-primary');
    await reinstallThroughMaintenanceRpc(t, db, { node: primary, tokenHash, grant: pkg.grantId });
    const status = await dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v', [tokenHash, {
      action: 'fleet_maintenance', command: 'status', scope: 'global', node_id: primary, binding_generation: 1,
    }]);
    assert.equal(status.state, 'returned');
    assert.equal(status.install_ready, false);
  } finally { await db.close(); }
});

// 两台以各自 Binding 调用真实维护 RPC，安装器用实际门控代码和模拟 UAC 会话。
test('Windows 安装器门控经真实节点 RPC：UAC、唯一节点同意、排空', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin } = db;
    await seedSealedPackage(db, 26, sha('previous'));
    const pkg = await seedSealedPackage(db, 27, installedSource);
    const sql = (s, p) => dbValue(admin, s, p);
    const bindings = new Map([[primary, id(11)], [standby, id(12)]]);
    const beat = async (node, mode) => {
      const at = await sql(`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') v`);
      return sql(`select whimwren_private.ci_node_heartbeat_v1(b,$2) v from public.whimwren_agent_bindings b where b.id=$1`,
        [bindings.get(node), { action: 'ci_node_heartbeat', scope: 'global', state: 'NORMAL', mode,
          probe: mode === 'ACTIVE' ? 'held' : 'not-held', service_running: true, snapshot_age_seconds: 0,
          ci_source_manifest_sha256: installedSource,
          fleet_delivery: { ...testDelivery(node, installedSource, 27, at), installReceiptSha256: sha('initial'),
            upgraderSha256: sha('upgrader'), linuxToolSha256: sha('linux tool') },
          fleet_runtime: { idle: true, selfcheckAt: at, failures: [] } }]);
    };
    const holder = () => sql('select (select binding_id from whimwren_private.ci_duty_holder_v1($1)) v', [owner]);
    await admin.query(`insert into whimwren_private.ci_failover_members_v1 values
      ($1,$2,1,now()-interval '1 hour',$4),($1,$3,2,now()-interval '1 hour',$4)`, [owner, id(11), id(12), pkg.receiptId]);
    await admin.query(`insert into whimwren_private.ci_failover_settings_v1 values ($1,true,now()-interval '1 hour',1,now(),$2)`,
      [owner, pkg.receiptId]);
    await admin.query(`insert into whimwren_private.ci_duty_answers_v1(user_id,binding_id,at) values($1,$2,now()-interval '1 hour')`, [owner, id(11)]);
    await beat(primary, 'ACTIVE');
    await beat(standby, 'STANDBY');
    const standbyClient = await db.connect('anon');
    const nodeRpc = (node, payload) => dbValue(node === primary ? db.anon : standbyClient, 'select public.whimwren_work_verify_v1($1,$2) v',
      [sha(node === primary ? 'fixture-primary' : 'fixture-standby'), { scope: 'global', ...payload }]);
    const operationFor = node => node === primary ? id(741) : id(742);
    const maintain = (node, command, fields) => nodeRpc(node, { action: 'fleet_maintenance', command, node_id: node,
      binding_generation: 1, grant_id: pkg.grantId, operation_id: operationFor(node), ...fields });
    const installerGate = (node, peers, uac, consent, afterDelist) => reinstallThroughMaintenanceRpc(t, db, {
      node, tokenHash: sha(node === primary ? 'fixture-primary' : 'fixture-standby'), grant: pkg.grantId,
      phase: { operation: operationFor(node), peers, uac, consent, rpc: async request => {
        const reply = await nodeRpc(node, request);
        if (request.command === 'delist') await afterDelist?.(reply);
        return reply;
      } },
    });
    const landing = { action: 'fleet_landing', repository: repo, effect_key: sha('DESK finishes its issued landing'),
      grant_id: pkg.grantId, source: installedSource, base_sha: 'a'.repeat(40), test_sha: 'b'.repeat(40) };
    assert.equal((await nodeRpc(primary, { ...landing, command: 'begin', main_sha: landing.base_sha })).authorized, true);
    const previews = await Promise.all([primary, standby].map(node => maintain(node, 'status')));
    assert.deepEqual(previews.map(result => result.has_other_healthy), [true, true]);
    assert.equal((await installerGate(standby, 1, true, false)).drained, true);
    assert.equal((await maintain(primary, 'status')).has_other_healthy, false);
    const finishDrain = async second => {
      assert.equal(second.install_ready, false);
      assert.equal(await holder(), id(11), '已发出的工作尚未收口时保留旧当班身份');
      await assert.rejects(nodeRpc(primary, { ...landing, effect_key: sha('no new work'), command: 'begin', main_sha: landing.base_sha }),
        /fleet_landing_holder_changed/);
      assert.equal((await nodeRpc(primary, { ...landing, command: 'settle', main_sha: landing.test_sha })).settled, true);
      await assert.rejects(sql('select whimwren_private.ci_admission_target_require_v1($1,$2) v', [owner, id(12)]), /in_maintenance/);
    };
    assert.equal((await installerGate(primary, 0, false, true)).code, 'FLEET_MAINTENANCE_UAC_REQUIRED');
    assert.equal((await installerGate(primary, 0, true, false)).code, 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT');
    assert.equal((await installerGate(primary, 0, true, true, finishDrain)).drained, true);
    assert.equal((await maintain(primary, 'status')).install_ready, true);
  } finally { await db.close(); }
});
