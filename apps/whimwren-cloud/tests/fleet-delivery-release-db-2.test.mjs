// 拆自 fleet-delivery-release-db.test.mjs（任务 09841669 PR-E）：用例原样搬来，共用夹具在 fleet-delivery-release-db-fixtures.mjs。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { qualifyDelivery } from '../../../scripts/ci/whimwren-fleet-accept.mjs';
import { fleetDeliveryPreflight } from '../../../work/independent-ci-resident-v1/rollout/fleet/delivery-preflight.mjs';
import { main as acceptMain, SEAL_SEALED } from '../../../work/independent-ci-resident-v1/rollout/fleet/accept.mjs';
import { REQUEST_CONTRACT } from '../../../work/independent-ci-resident-v1/src/fleet-acceptance.mjs';
import { missingMigrations, readbackSql, releaseRequirements, requirementsDigest, INTERFACES_LABEL, SNAPSHOT_LABEL } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs';
import { RELEASE_OWNER } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-admission.mjs';
import { fleetReleaseWorkflow, reconcileFleetRelease } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-migration-workflow.mjs';
import { sha } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/fleet-fixtures.mjs';
import { fixtureId as id } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/delivery-release-fixture.mjs';
import { FLEET_FACTS_CONTRACT, FLEET_FACTS_COLLECTOR_VERSION } from '../../../work/independent-ci-resident-v1/src/fleet-facts.mjs';
import { removeTestDirectory } from './cluster-cleanup.mjs';
import { drill as sharedTrainFixture, landReadyBatch } from './merge-train-rollout-db.test.mjs';
import { TRAIN_STAGING_WORKFLOWS } from '../../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing.mjs';
import { dbValue, fixtureInterfaceEvidence, installedSource, migrations, owner, primary, project, repo, seedPreviousSchema, seedSealedPackage, standby, testDelivery } from './fleet-delivery-db-fixture.mjs';
import { installReleaseDoor, withRewrittenProbesReady } from './fleet-delivery-release-db-fixtures.mjs';

// 已删 classify.mjs 的瞬时失败码表，原样内联（服务端 fleet_node_fault_v1 的输入就是这份名单；常驻现在只读，不再分类）。
const TRANSIENT_CODES = Object.freeze(['NATIVE_ADMISSION_UNAVAILABLE', 'GITHUB_TRANSIENT_UNAVAILABLE', 'BRIDGE_TRANSPORT_TIMEOUT',
  'REMOTE_REFS_CHANGED_SINCE_BUNDLE', 'ARCHIVE_PRECONDITION_NOT_MET', 'ADMISSION_VERIFICATION_UNAVAILABLE', 'HEAD_INTERRUPTED_ON_GITHUB', 'ADMISSION_AUTHORIZATION_CHANGED']);

const sourceRuleMigration = '20261127210000_fleet_sealed_source_rule_v1.sql';

async function arrivalFleet(t) {
  const d = await sharedTrainFixture(t);
  const { admin, user } = d.db;
  const holder = await d.addNode('g23-holder', { legacy: true });
  const standby = await d.addNode('g23-standby');
  const subject = d.head();
  await d.authorize(subject);
  await d.enableV2();
  await installReleaseDoor(d.db);
  async function report(node, source, generation, mode) {
    const at = (await dbValue(admin, 'select clock_timestamp() v')).toISOString();
    const reply = await d.legacy(node, { action: 'ci_node_heartbeat', state: 'NORMAL', mode,
      probe: mode === 'ACTIVE' ? 'held' : 'not-held', service_running: true, snapshot_age_seconds: 0,
      ci_source_manifest_sha256: source, fleet_delivery: testDelivery(node.id, source, generation, at),
      fleet_runtime: { idle: true, selfcheckAt: at } });
    assert.equal(reply.status, 'ok', JSON.stringify(reply));
  }
  await report(holder, d.source, 23, 'ACTIVE');
  await report(standby, d.source, 23, 'STANDBY');
  const source27 = sha('arrival-g27');
  async function sealPair(currentSource = source27) {
    const previous = await seedSealedPackage(d.db, 25, sha('uninstalled-g25'));
    const current = await seedSealedPackage(d.db, 27, currentSource, { commit: d.sha('source') });
    return { previous, current };
  }
  const revoke = pkg => d.db.native('whimwren_owner_grant_revoke_v1', {
    grant_id: pkg.grantId, acceptance_sha256: pkg.acceptanceSha256 });
  const preview = async () => (await d.db.native('whimwren_owner_grants_list_v1', {})).sealed_packages
    .find(pkg => pkg.classification === 'current').after_revoke_version;
  async function markFailover() {
    await admin.query(`insert into whimwren_private.ci_failover_members_v1 values
      ($1,$2,1,now()-interval '1 hour',$4),($1,$3,2,now()-interval '1 hour',$4)`,
    [user, holder.binding, standby.binding, d.db.claimResult.receipt_id]);
    await admin.query(`insert into whimwren_private.ci_failover_settings_v1 values
      ($1,true,now()-interval '1 hour',1,now(),$2)`, [user, d.db.claimResult.receipt_id]);
  }
  const tick = () => dbValue(admin, 'select whimwren_private.ci_admission_failover_owner_v1($1) v', [user]);
  const pkg = node => dbValue(admin, 'select whimwren_private.fleet_node_package_v1($1,$2) v', [user,node.id]);
  async function reserveStandby(current) {
    await admin.query(`insert into whimwren_private.fleet_maintenance_v1
      (node_id,user_id,binding_generation,operation_id,grant_id,state,method,successor)
      select node_id,user_id,binding_generation,$2,$3,'reserve','handover',$4 from whimwren_private.ci_nodes_v1 where node_id=$1`,
    [standby.id, d.uuid(), current.grantId, holder.id]);
  }
  return { d, holder, standby, subject, source27, report, sealPair, revoke, preview, markFailover, reserveStandby, tick, pkg };
}

test('到位规则 1：无人安装封存包，两台同源仍可签名开批、准备和发送落地', async t => {
  const { d, holder, standby, subject, sealPair, report } = await arrivalFleet(t);
  await sealPair();
  const staged = await d.joinAndStage(holder, subject);
  const lease = await d.command(holder, 'batch_acquire', { batchId: staged.batchId });
  await landReadyBatch(d, holder, lease, staged);
  await report(standby, sha('different unsealed Source'), 24, 'STANDBY');
  const refused = await d.command(holder, 'batch_reserve', { baseSha: staged.baseSha, members: staged.members });
  assert.equal(refused.error_code, 'ci_source_mismatch');
});

test('到位规则 2：无人安装封存包，备班可摘牌重装', async t => {
  const { d, standby, sealPair } = await arrivalFleet(t);
  const { current } = await sealPair();
  const reply = await d.legacy(standby, { scope: 'global', action: 'fleet_maintenance', command: 'delist',
    node_id: standby.id, binding_generation: 1, method: 'reinstall', operation_id: d.uuid(), grant_id: current.grantId });
  assert.equal(reply.state, 'delisted', JSON.stringify(reply));
});

test('到位规则 3：首台回归时旧批作废，同一队首在交班后重排', async t => {
  const { d, holder, standby, subject, source27, report, sealPair, markFailover, tick, pkg } = await arrivalFleet(t);
  const staged = await d.joinAndStage(holder, subject);
  const lease = await d.command(holder, 'batch_acquire', { batchId: staged.batchId });
  const handle = { batchId: staged.batchId, generation: lease.generation };
  const prepared = await d.command(holder, 'landing_prepare', { ...handle, generationRefOid: staged.generationRefOid,
    successorRefOid: d.sha('unused landing'), evidence_digest: d.digest(JSON.stringify(staged.runs)),
    requiredRunsSha256: lease.requiredRunsSha256 });
  assert.equal(prepared.state, 'reserved', JSON.stringify(prepared));
  await sealPair();
  await markFailover();
  await report(standby, source27, 27, 'STANDBY');
  assert.equal((await pkg(holder)).classification, 'outside');
  assert.equal((await d.command(holder, 'landing_send', { ...handle, effect_key: prepared.effect_key })).error_code, 'ci_source_mismatch');
  const { admin } = d.db;
  await admin.query('begin');
  try {
    await admin.query(`update whimwren_private.ci_node_liveness_v1 set last_heartbeat_at=last_heartbeat_at-interval '2 days',
      heartbeat_previous_at=heartbeat_previous_at-interval '2 days',steady_since=steady_since-interval '2 days',
      readable_at=readable_at-interval '2 days' where node_id=$1`, [standby.id]);
    assert.equal((await pkg(holder)).classification, 'outside', '备班心跳变旧不会切回同源模式');
  } finally { await admin.query('rollback'); }
  await admin.query('begin');
  try {
    await admin.query("update whimwren_private.ci_train_landing_v2 set state='unknown' where effect_key=$1", [prepared.effect_key]);
    assert.equal((await tick()).outcome, 'holder_alive', '可能已发送的落地要先读回');
    assert.equal(await dbValue(admin,'select state v from whimwren_private.ci_train_batches_v2 where batch_id=$1', [staged.batchId]), 'waiting_checks');
  } finally { await admin.query('rollback'); }
  const result = await tick();
  assert.equal(result.outcome, 'fleet_promoted', JSON.stringify(result));
  assert.equal((await pkg(holder)).maintenance, 'reserve');
  assert.deepEqual(await d.one(admin, `select b.state batch,l.state landing from whimwren_private.ci_train_batches_v2 b
    join whimwren_private.ci_train_landing_v2 l using(batch_id) where l.effect_key=$1`, [prepared.effect_key]),
  { batch: 'invalidated', landing: 'revoked' });
  await admin.query('update whimwren_private.binding_roles_v1 set effective_at=granted_at where binding_id=$1 and revoked_at is null', [standby.binding]);
  await report(standby, source27, 27, 'ACTIVE');
  const queue = await dbValue(admin, 'select whimwren_private.work_claim_merge_queue_current_v1($1,$2) v',
    [d.db.user, 'merge:' + repo + ':main']);
  assert.ok(queue.entries.some(entry => entry.claim_id === subject.claim_id && entry.state === 'head'));
  assert.equal(await dbValue(admin, `select count(*)::int v from public.whimwren_audit_receipts where user_id=$1
    and operation='work_claim_merge_queue_rejoin' and object_id=$2 and metadata->>'batch_id'=$3`,
  [d.db.user, subject.claim_id, staged.batchId]), 1);
  assert.equal(await dbValue(admin, 'select node_id v from whimwren_private.ci_duty_holder_v1($1,$2)',
    [d.db.user, d.db.project]), standby.id);
  const heartbeat = await d.legacy(standby, { action: 'ci_node_heartbeat', state: 'UNKNOWN', mode: null,
    probe: null, service_running: false, snapshot_age_seconds: null, ci_source_manifest_sha256: null });
  assert.equal(heartbeat.status, 'ok', JSON.stringify(heartbeat));
  assert.equal((await pkg(holder)).classification, 'outside', '到位节点的空 Source 心跳不能切回同源模式');
});

test('到位规则 4：全部封存包已撤销，全员仍在同一撤销包上可开批', async t => {
  const { d, holder, standby, subject, report, sealPair, revoke } = await arrivalFleet(t);
  const { current, previous } = await sealPair(d.source);
  await report(holder, d.source, 27, 'ACTIVE');
  await report(standby, d.source, 27, 'STANDBY');
  assert.equal((await revoke(current)).status, 'committed');
  assert.equal((await revoke(previous)).status, 'committed');
  assert.ok((await d.joinAndStage(holder, subject)).batchId);
});

test('到位规则 5：撤销在跑的当班包，后备取回当班并可开批', async t => {
  const { d, holder, standby, subject, source27, report, sealPair, revoke, markFailover, reserveStandby, tick, pkg } = await arrivalFleet(t);
  const { current } = await sealPair();
  await markFailover();
  await report(holder, source27, 27, 'ACTIVE');
  await reserveStandby(current);
  assert.equal((await revoke(current)).status, 'committed');
  const { admin, user } = d.db;
  const noticeProject = '0597aa60-9b98-4da6-a4ab-63d7705b632f'; // the one ci_notice_scope_v1 names
  await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,
    certainty_status,confirmed_at,lifecycle_status) values($1,$2,'CI notices','ci notices',$3,'confirmed',now(),'active')`,
    [noticeProject, user, `project:${noticeProject}`]);
  const handover = await tick();
  await admin.query('update whimwren_private.binding_roles_v1 set effective_at=granted_at where binding_id=$1 and revoked_at is null', [standby.binding]);
  assert.equal(await dbValue(admin, 'select binding_id v from whimwren_private.ci_duty_holder_v1($1,$2)', [user,d.db.project]), standby.binding);
  assert.equal((await pkg(standby)).maintenance, 'available');
  assert.equal((await pkg(holder)).maintenance, 'available', '撤销回班后原当班仍可申请升级');
  const notice = await dbValue(admin, 'select content v from public.whimwren_memories where id=$1', [handover.note.note_id]);
  assert.match(notice, /在跑的包已被撤销/);
  await report(standby, d.source, 23, 'ACTIVE');
  assert.ok((await d.joinAndStage(standby, subject)).batchId);
  const next = await seedSealedPackage(d.db, 28, sha('arrival-g28'));
  const delist = await d.legacy(holder, { action: 'fleet_maintenance', command: 'delist', node_id: holder.id,
    binding_generation: 1, method: 'reinstall', operation_id: d.uuid(), grant_id: next.grantId });
  assert.equal(delist.state, 'delisted', JSON.stringify(delist));
});

test('到位规则 6：撤销预演按节点已装的包，全员在本包时提示出修复包', async t => {
  const { d, holder, standby, source27, report, sealPair, preview, markFailover, reserveStandby } = await arrivalFleet(t);
  const { current } = await sealPair();
  await markFailover();
  await report(holder, source27, 27, 'ACTIVE');
  await reserveStandby(current);
  const result = await preview();
  assert.match(result, /g23-standby/);
  assert.match(result, /g000023/);
  assert.doesNotMatch(result, /g000025/);
  await report(standby, source27, 27, 'STANDBY');
  assert.match(await preview(), /全部.*此包.*列车继续.*新包修复/);
});

// 托管执行者在节点表里占的那一行（任务 51ef72f2）。到位夹具的 legacy 当班用的就是夹具主连接，真实入口
// （hosted_train_command 的 role_probe）会在同项目同连接上撞 ci_node_binding_live_v1，故照 20261130150000_train_executor_v1.sql
// 托管入口登记时的原样插这两行（节点行、执行者行），连接另起一条。
// raw-binding-grants: 本函数只在 sharedTrainFixture（merge-train-rollout-db.test.mjs 的 drill）建出的库上跑；
// 该库由 schedulingFixture（ci-scheduling-stage1-fixture.mjs）在应用迁移后调用 allowRawTestBindings(admin) 授权，故这里直接插 Binding 无需另授权。
async function seedHostedExecutor(d, projectId) {
  const { admin, user } = d.db;
  const binding = await dbValue(admin, `insert into public.whimwren_agent_bindings
    (user_id,vendor,agent_name,token_hash,scopes,context_keys) values($1,'synthetic','hosted train executor',$2,
      array['context:read'],array['*']) returning id v`, [user, sha('hosted train executor ' + projectId)]);
  return dbValue(admin, `with r as (select whimwren_private.ci_receipt_v1($1::uuid,$2::uuid,'ci_train_executor_registered',$2::uuid::text,
        jsonb_build_object('binding_id',$3::uuid)) id),
      m as (select encode(sha256(convert_to('hosted-train-executor:'||$2::uuid::text,'utf8')),'hex') mark),
      n as (insert into whimwren_private.ci_nodes_v1(user_id,project_id,binding_id,name,profile,profile_sha256,identity_public_jwk,
          encryption_public_jwk,identity_fingerprint,encryption_fingerprint,state,publisher_approved,hardening_observed,
          registration_digest,idempotency_key,receipt_id)
        select $1::uuid,$2::uuid,$3::uuid,'hosted-train-executor','{}'::jsonb,encode(sha256(convert_to('{}','utf8')),'hex'),
          '{"kty":"hosted"}'::jsonb,'{"kty":"hosted"}'::jsonb,m.mark,m.mark,'pending',true,true,m.mark,'hosted-train-executor',r.id
        from r,m returning node_id,receipt_id)
    insert into whimwren_private.ci_train_executor_v1(user_id,project_id,node_id,receipt_id)
      select $1::uuid,$2::uuid,node_id,receipt_id from n returning node_id v`, [user, projectId, binding]);
}

test('托管执行者 T1：节点包上节点名单不含托管执行者，两台真节点到位即 ROLLOUT_DONE', async t => {
  const { d, holder, standby, source27, report } = await arrivalFleet(t);
  const version = 'g000027';
  const requestBytes = Buffer.from(JSON.stringify({ contract: REQUEST_CONTRACT, version, archive_sha256: sha(version),
    commit: d.sha('source'), repository: repo, ciSourceManifestSha256: source27, firstInstallKitSha256: sha('kit'),
    fleetRefs: { sourceAcceptanceRef: d.uuid(), hostQualificationRef: d.uuid(), ownerAuthorizationRef: d.uuid(),
      publisherQualificationRef: d.uuid(), ownerPackageAcceptanceRef: d.uuid(), formalRoles: [] },
    deliveryAssetsSha256: sha('delivery assets ' + version) }));
  await seedSealedPackage(d.db, 25, sha('uninstalled-g25'));
  const current = await seedSealedPackage(d.db, 27, source27, { commit: d.sha('source'), requestSha256: sha(requestBytes) });
  assert.match(current.acceptanceSha256, /^[0-9a-f]{64}$/);
  await report(holder, source27, 27, 'ACTIVE');
  await report(standby, source27, 27, 'STANDBY');
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-accept-executor-'));
  t.after(() => removeTestDirectory(work));
  const root = path.join(work, 'root');
  await fs.mkdir(path.join(root, 'record'), { recursive: true });
  await fs.writeFile(path.join(root, 'record', 'acceptance.json'), JSON.stringify({ node: { nodeName: 'g23-holder' } }));
  const request = path.join(work, `fleet-node-${version}.acceptance-request.json`);
  await fs.writeFile(request, requestBytes);
  const rollout = async () => {
    const at = (await dbValue(d.db.admin, 'select clock_timestamp() v')).getTime();
    return acceptMain(['run', '--request', request, '--work', path.join(work, 'run')], { now: () => at, root,
      seal: async () => ({ status: SEAL_SEALED, acceptanceSha256: current.acceptanceSha256, acceptance: null }),
      readStatus: resource => dbValue(d.anon, 'select public.whimwren_fleet_accept_status_v1($1) v', [resource]) });
  };
  // 夹具自证：没有托管执行者时两台真节点已在封存目标上。
  const before = await rollout();
  assert.equal(before.status, 'ROLLOUT_DONE', JSON.stringify(before));
  assert.deepEqual(before.nodes, ['g23-holder', 'g23-standby']);
  await seedHostedExecutor(d, d.db.project);
  const result = await rollout();
  assert.equal(result.status, 'ROLLOUT_DONE', '托管执行者那一行被算进了节点包上节点名单：' + JSON.stringify(result));
  assert.deepEqual(result.nodes, ['g23-holder', 'g23-standby']);
});

test('托管执行者 T2：撤销预演不因托管执行者那一行而漏掉“全部在此包”提示', async t => {
  const { d, holder, standby, source27, report, sealPair, preview, markFailover, reserveStandby } = await arrivalFleet(t);
  const { current } = await sealPair();
  await markFailover();
  await report(holder, source27, 27, 'ACTIVE');
  await reserveStandby(current);
  await report(standby, source27, 27, 'STANDBY');
  assert.match(await preview(), /全部.*此包.*列车继续.*新包修复/, '夹具自证：没有托管执行者时提示出修复包');
  await seedHostedExecutor(d, d.db.project);
  assert.match(await preview(), /全部.*此包.*列车继续.*新包修复/);
});

test('托管执行者 T3：两个项目各有一行托管执行者，登记不含它们，交付预检照过', async t => {
  const { d } = await arrivalFleet(t);
  const executors = [await seedHostedExecutor(d, d.db.project), await seedHostedExecutor(d, d.db.project2)];
  const candidate = { version: 'g000028', repository: repo, scope: 'global', commit: sha('commit g000028').slice(0, 40),
    sourceSha256: d.source, archiveSha256: sha('g000028'), requestSha256: sha('requestg000028'), kitSha256: sha('kit') };
  const registry = () => dbValue(d.db.admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate]);
  const listed = (await registry()).nodes.filter(row => executors.includes(row.id));
  assert.deepEqual(listed, [], '托管执行者那一行进了登记快照');
  let observedAt;
  const result = await fleetDeliveryPreflight({ candidate, clock: () => observedAt, readFleetRegistry: async () => {
    const doc = await registry();
    observedAt = Date.parse(doc.observedAt);
    return doc;
  } });
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.ok(![...result.nodes, ...result.excludedNodes].some(row => row.node === 'hosted-train-executor'), JSON.stringify(result));
});

test('c8e981aa：登记快照的节点行带常驻是否上报过和持有包代号，快照令牌不随它们变', async t => {
  const { d, holder, standby, source27, report, sealPair, pkg } = await arrivalFleet(t);
  await sealPair();
  const fresh = await d.addNode('never-reported');
  await d.db.admin.query('delete from whimwren_private.ci_node_liveness_v1 where node_id=$1', [fresh.id]);
  const candidate = { version: 'g000028', repository: repo, scope: 'global', commit: sha('commit g000028').slice(0, 40),
    sourceSha256: d.source, archiveSha256: sha('g000028'), requestSha256: sha('requestg000028'), kitSha256: sha('kit') };
  const registry = () => dbValue(d.db.admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate]);
  const rowOf = (doc, node) => doc.nodes.find(row => row.id === node.id);
  const before = await registry();
  assert.equal(rowOf(before, holder).residentSeen, true, JSON.stringify(rowOf(before, holder)));
  assert.equal(rowOf(before, holder).packageVersion, (await pkg(holder)).version);
  assert.deepEqual([rowOf(before, fresh).residentSeen, rowOf(before, fresh).packageVersion], [false, null]);
  await report(standby, source27, 27, 'STANDBY');
  const after = await registry();
  assert.equal(rowOf(after, standby).packageVersion, 'g000027', JSON.stringify(await pkg(standby)));
  assert.equal(after.snapshotToken, before.snapshotToken, '持有包变了，快照令牌不该变');
});

test('共享列车签名开批和落地由真实当班授权，检查完成后后备仍可救场，主线读回才摘牌', async t => {
  const d = await sharedTrainFixture(t);
  const {admin,user} = d.db;
  const holder = await d.addNode('sealed holder',{legacy:true});
  const reserve = await d.addNode('sealed reserve');
  const subject = d.head();
  await d.authorize(subject);
  await d.enableV2();
  await installReleaseDoor(d.db);
  await seedSealedPackage(d.db,25,sha('reserve package'));
  const pack = await seedSealedPackage(d.db,26,d.source,{commit:d.sha('source')});
  await admin.query(`update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=case when node_id=$1 then $2 else $3 end
    where user_id=$4`,[holder.id,d.source,sha('reserve package'),user]);
  await admin.query(`insert into whimwren_private.fleet_maintenance_v1(node_id,user_id,binding_generation,operation_id,grant_id,state,method,successor)
    select node_id,user_id,binding_generation,$2,$3,'reserve','handover',$4 from whimwren_private.ci_nodes_v1 where node_id=$1`,
    [reserve.id,d.uuid(),pack.grantId,holder.id]);
  const state = () => dbValue(admin,'select state v from whimwren_private.fleet_maintenance_v1 where node_id=$1',[reserve.id]);
  const projection = await d.command(holder,'work_pending');
  assert.equal(projection.holder_package?.refusal,null,JSON.stringify(projection));
  assert.equal(projection.holder_package.classification,'current');
  const staged = await d.joinAndStage(holder,subject);
  assert.equal(await state(),'reserve');
  const acquired = await d.command(holder,'batch_acquire',{batchId:staged.batchId});
  await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1 where node_id=$2',[sha('outside'),holder.id]);
  const wrong = await d.command(holder,'landing_prepare',{ batchId:acquired.batchId,generation:acquired.generation });
  assert.equal(wrong.error_code,'ci_source_mismatch');
  await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1 where node_id=$2',[d.source,holder.id]);
  await landReadyBatch(d,holder,acquired,staged);
  assert.equal(await state(),'delisted');
});

test('历史封存迁移与第 26 代列车', async t => {
  const d = await sharedTrainFixture(t, { through: '20261127120100_fleet_pending_delivery_v1.sql' });
  const { admin, user } = d.db;
  const holder = await d.addNode('第26代当班', { legacy: true });
  await d.addNode('第26代备班');
  const subject = d.head();
  await d.authorize(subject);
  await d.enableV2();
  await installReleaseDoor(d.db);
  const version = 'g000026';
  const oldRequest = Buffer.from(JSON.stringify({ contract: 'clued.independent-ci.fleet-node-acceptance-request/1',
    repository: repo, version, archive_sha256: sha(version), ciSourceManifestSha256: d.source, commit: d.sha('source') }));
  const old = await seedSealedPackage(d.db, 26, d.source, { commit: d.sha('source'), requestSha256: sha(oldRequest) });
  for (const name of ['20261127120200_fleet_delivery_recipients_v1.sql', '20261127120210_fleet_delivery_peer_recipients_v1.sql',
    '20261127123000_fleet_previous_interface_gate_v1.sql', sourceRuleMigration]) {
    await admin.query(await fs.readFile(new URL(name, migrations), 'utf8'));
  }
  // The clients send only the new interface name: bring this historical gate to it, as the later rename migrations do.
  const gate = await dbValue(admin, "select pg_get_functiondef('whimwren_private.fleet_require_previous_interface_v1'::regproc) v");
  assert.ok(gate.includes("'clued.fleet-previous-interface.v1'"));
  await admin.query(gate.replace("'clued.fleet-previous-interface.v1'", "'whimwren.fleet-previous-interface.v1'"));
  assert.equal(await dbValue(admin,'select source_sha256 v from whimwren_private.fleet_accepted_v1 where grant_id=$1',[old.grantId]), null);
  await admin.query(`update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1,
    reported_mode=case when node_id=$2 then 'ACTIVE' else 'STANDBY' end where user_id=$3`, [d.source, holder.id, user]);

  let staged;
  await t.test('1a 无 Source 的旧行仍按同源开批', async () => {
    const status = await d.legacy(holder, { action: 'ci_nodes_status' });
    assert.equal(status.nodes?.length, 2);
    // 这一历史库截到 20261127120100，早于双认迁移（20261220100000_whimwren_b4_train_workflow_dual_v1），
    // 只认旧暂存工作流文件名；按当时的名字登记必需运行。
    staged = await d.joinAndStage(holder, subject, { stagingRef: 'refs/heads/clued-train/staging', workflowOf: platform => platform === 'linux'
      ? '.github/workflows/clued-required-tests.yml' : '.github/workflows/clued-required-tests-windows.yml' });
    assert.ok(staged.batchId);
  });
  await t.test('1b 同一次正式封存为上一包补证，第 26 代继续落地', async () => {
    let reads = 0, confirms = 0;
    const notes = [];
    await seedSealedPackage(d.db, 27, sha('g27'), {}, async (input, registry, sealInput) => {
      const previous = { repository: repo, version, commit: d.sha('source'), archiveSha256: sha(version),
        requestSha256: sha(oldRequest), acceptanceSha256: old.acceptanceSha256 };
      const interfaceEvidence = await fixtureInterfaceEvidence(admin, input, previous);
      return qualifyDelivery({ delivery: { ...input, operation: 'confirm' } },
        async (op, fields) => {
          if (op === 'project') return registry();
          assert.equal(op, 'confirm');
          confirms++;
          await assert.rejects(sealInput({ ...fields, previousRequest: Buffer.from('{}').toString('base64') }), /fleet_previous_seal/);
          assert.equal(await dbValue(admin,'select sealed_at v from whimwren_private.fleet_accepted_v1 where grant_id=$1',[input.grantId]), null);
          return sealInput(fields);
        }, Date.now, { interfaceEvidence, note: line => notes.push(line), fetchImpl: async url => {
          assert.equal(new URL(url).pathname, '/' + repo + '/releases/download/fleet-node-g000026/fleet-node-g000026.acceptance-request.json');
          reads++;
          return new Response(oldRequest);
        } });
    });
    assert.deepEqual([reads, confirms], [1, 1]);
    // 这一历史库的名册节点行没有心跳投影（20261212010000 之前）：逐环演算对两台都记未演算（只能真跑），不当“心跳时刻读不出”拒。
    assert.deepEqual(notes.filter(line => line.startsWith('FLEET_RINGWALK_')).sort(),
      ['第26代备班', '第26代当班'].map(node => `FLEET_RINGWALK_UNJUDGED ${node}: HEARTBEAT_NOT_PROJECTED（未演算，只能真跑）`).sort());
    const status = await d.legacy(holder, { action: 'ci_nodes_status' });
    assert.equal(status.holder_package?.classification, 'previous');
    assert.equal(status.nodes.length, 1);
    const acquired = await d.command(holder, 'batch_acquire', { batchId: staged.batchId });
    // batch_read 的 requiredRuns 不带工作流名，落地端按规范新名去读；真实 readTrainRun 同平台新旧名都认（github.mjs），
    // 测试替身按名字全等匹配，所以这里把替身侧的运行名换成落地端会用的规范新名。
    await landReadyBatch(d, holder, acquired, { ...staged,
      runs: staged.runs.map(run => ({ ...run, workflow: TRAIN_STAGING_WORKFLOWS[run.platform] })) });
  });
});

test('4 阶段四上一封存包取得真实列车租约', async t => {
  const d = await sharedTrainFixture(t);
  const f = d.db, { admin, user, project } = f;
  const holder = await d.addNode('阶段四当班', { legacy: true }), node = holder.id;
  const subject = d.head();
  await d.authorize(subject);
  await d.enableV2();
  await d.openCheck(holder, subject);
  const { admission_id, repository, pr_ref, target_branch } = await d.one(admin,
    'select * from whimwren_private.work_claim_execution_admissions_v1 where claim_id=$1 and head_sha=$2',
    [subject.claim_id, subject.head_sha]);
  const { authorization_id } = await d.one(admin,
    'select authorization_id from whimwren_private.work_claim_head_authorizations_v1 where claim_id=$1 and head_sha=$2 and repository=$3',
    [subject.claim_id, subject.head_sha, repository]);
  const job = await dbValue(admin, 'select whimwren_private.ci_job_enqueue_v1($1,$2,$3) v', [user,project,{
    kind:'maintenance', repository_id:d.keyScope.repositoryId, task_id:f.task, claim_id:subject.claim_id,
    claim_fence:subject.claim_fence, execution_epoch:subject.execution_epoch, pr_ref, target_branch, admission_id,
    head_authorization_id:authorization_id, head_sha:subject.head_sha, base_sha:d.sha('base'), test_sha:d.sha('test'),
    source_sha:d.sha('source'), combination_sha256:sha('maintenance'), role:'train-maintenance' }]);
  await f.modelMode(4);
  await admin.query('select whimwren_private.ci_train_request_v1($1,$2,$3,$4)', [user, project, node, job]);
  await installReleaseDoor(f);
  await seedSealedPackage(f, 26, installedSource);
  const current = await seedSealedPackage(f, 27, sha('g27'));
  await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1 where node_id=$2', [installedSource, node]);
  const lease = await dbValue(admin, 'select whimwren_private.ci_train_acquire_v1($1,$2,$3) v', [user, project, node]);
  assert.equal(lease.state, 'sweep_required');
  assert.equal(await dbValue(admin, 'select node_id v from whimwren_private.ci_duty_holder_v1($1,$2)', [user, project]), node);
  await t.test('6b 阶段四唯一节点装回后，等待静默期并重获租约', async () => {
    const operation = id(711);
    const request = action => dbValue(admin,'select whimwren_private.fleet_maintenance_request_v1($1,$2,$3) v',
      [user,holder.binding,{ action, node_id:node, binding_generation:1, grant_id:current.grantId,
        method:'reinstall', operation_id:operation, sole_node_agreed:true }]);
    await request('delist');
    await request('verify_started');
    await admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=clock_timestamp()-interval '1 second' where node_id=$1", [node]);
    const at = (await dbValue(admin,'select clock_timestamp() v')).toISOString();
    await d.legacy(holder,{ action:'ci_node_heartbeat', state:'NORMAL', mode:'STANDBY', probe:'not-held', service_running:true,
      snapshot_age_seconds:0, ci_source_manifest_sha256:sha('g27'), fleet_delivery:testDelivery(node,sha('g27'),27,at),
      fleet_runtime:{ idle:true, selfcheckAt:at } });
    const upkeep = () => admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [user]);
    await upkeep();
    assert.equal((await request('status')).state, 'returned');
    const duty = () => dbValue(admin,'select (select node_id from whimwren_private.ci_duty_holder_v1($1,$2)) v',[user,project]);
    await upkeep();
    assert.equal(await duty(), null);
    await admin.query("update whimwren_private.ci_train_lease_v1 set silence_until=clock_timestamp()-interval '1 second' where user_id=$1", [user]);
    await upkeep();
    assert.equal(await duty(), node);
    await upkeep();
    assert.equal(await dbValue(admin,'select generation::int v from whimwren_private.ci_train_lease_v1 where user_id=$1',[user]), 2);
  });
});

test('甲′：摘牌期探测答不合格、同目标可再摘牌、回岗不授常驻节点、已接受封版的节点自动取得资格', async t => {
  const d = await sharedTrainFixture(t);
  const f = d.db, { admin, user, project } = f;
  const node = await d.addNode('v2 重装节点');
  await d.enableV2();
  await installReleaseDoor(f);
  await seedSealedPackage(f, 26, installedSource);
  const current = await seedSealedPackage(f, 27, d.source, { commit: d.sha('source') });
  const beat = async (receipt = 'fresh receipt') => {
    const at = (await dbValue(admin, 'select clock_timestamp() v')).toISOString();
    const reply = await d.legacy(node, { action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held',
      service_running: true, snapshot_age_seconds: 0, ci_source_manifest_sha256: d.source,
      fleet_delivery: { ...testDelivery(node.id, d.source, 27, at), installReceiptSha256: sha(receipt) },
      fleet_runtime: { idle: true, selfcheckAt: at } });
    assert.equal(reply.status, 'ok', JSON.stringify(reply));
  };
  const request = (action, operation) => dbValue(admin, 'select whimwren_private.fleet_maintenance_request_v1($1,$2,$3) v',
    [user, node.binding, { action, node_id: node.id, binding_generation: 1, grant_id: current.grantId,
      method: 'reinstall', operation_id: operation, sole_node_agreed: true }]);
  const seen = async () => { const reply = await d.command(node, 'role_probe'); return [reply.on_duty, reply.stop_scope]; };
  const nodeRow = () => d.one(admin, `select state,qualification_status,qualification_source,publisher_approved,hardening_observed,
    eligible_until>clock_timestamp() eligible from whimwren_private.ci_nodes_v1 where node_id=$1`, [node.id]);
  const roles = () => dbValue(admin, `select count(*)::int v from whimwren_private.binding_roles_v1
    where user_id=$1 and binding_id=$2 and purpose='resident-node'`, [user, node.binding]);
  await beat('receipt before reinstall');
  assert.deepEqual(await seen(), [true, 'none']);
  assert.equal(await roles(), 0);

  await t.test('T5 摘牌期探测答不合格', async () => {
    await request('delist', id(721));
    assert.deepEqual(await seen(), [false, 'node'], '摘牌期节点仍自称合格，重装后回不了岗');
  });
  await t.test('G5 已为同一目标摘牌的节点，换一个操作再摘牌不算冲突', async () => {
    const again = await request('delist', id(722));
    assert.equal(again.operation_id, id(722), JSON.stringify(again));
  });
  await t.test('G5′ 重装未放回时，同一目标的原地升级摘牌让路等待', async () => {
    const inPlace = (operation) => dbValue(admin, 'select whimwren_private.fleet_maintenance_request_v1($1,$2,$3) v',
      [user, node.binding, { action: 'delist', node_id: node.id, binding_generation: 1, grant_id: current.grantId,
        method: 'in_place', operation_id: operation, sole_node_agreed: true }]);
    const freshBeat = async () => {
      const at = (await dbValue(admin, 'select clock_timestamp() v')).toISOString();
      const reply = await d.legacy(node, { action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held',
        service_running: true, snapshot_age_seconds: 0, ci_source_manifest_sha256: d.source,
        fleet_delivery: { ...testDelivery(node.id, d.source, 27, at), installReceiptSha256: sha('fresh receipt'),
          upgraderSha256: sha('upgrader'), linuxToolSha256: sha('linux tool') },
        fleet_runtime: { idle: true, selfcheckAt: at } });
      assert.equal(reply.status, 'ok', JSON.stringify(reply));
    };
    await freshBeat();
    await assert.rejects(inPlace(id(723)), (err) => {
      assert.equal(err.code, '55000', err.message);
      assert.match(err.message, /fleet_maintenance_reinstall_in_progress/);
      return true;
    });
    const row = await d.one(admin, 'select operation_id,method from whimwren_private.fleet_maintenance_v1 where node_id=$1', [node.id]);
    assert.equal(row.operation_id, id(722), JSON.stringify(row));
    assert.equal(row.method, 'reinstall', JSON.stringify(row));
    const ready = await dbValue(admin, "select whimwren_private.fleet_probe_targets_v1($1,$2)->'fleet_update'->>'install_ready'", [user, node.id]);
    assert.notEqual(ready, 'true', JSON.stringify(ready));
  });
  await t.test('过时的原地摘牌行探询可重装，新操作号摘牌即改写为当前目标的重装', async () => {
    const stale = await dbValue(admin, "select grant_id v from whimwren_private.fleet_seals_v1($1) where classification='previous'", [user]);
    assert.ok(stale, '夹具缺上一代封存包');
    await admin.query('begin');
    try {
      await admin.query(`update whimwren_private.fleet_maintenance_v1
        set state='delisted', method='in_place', grant_id=$2, owner_repair_required=false, operation_id=$3, verify_started_at=null
        where node_id=$1`, [node.id, stale, id(724)]);
      assert.equal((await request('status', id(724))).reinstall_eligible, true, '对象已不是当前目标的原地摘牌行，探询回包应判为可重装');
      const reply = await request('delist', id(725));
      assert.equal(reply.operation_id, id(725), JSON.stringify(reply));
      const row = await d.one(admin, 'select operation_id,method,grant_id from whimwren_private.fleet_maintenance_v1 where node_id=$1', [node.id]);
      assert.deepEqual([row.operation_id, row.method, row.grant_id], [id(725), 'reinstall', current.grantId], JSON.stringify(row));
    } finally { await admin.query('rollback'); }
  });
  // 生产现场：节点登记还是待批准、资格未验证、没有资格期限。
  await admin.query(`update whimwren_private.ci_nodes_v1 set state='pending',qualification_status='unverified',qualification_verified_at=null,
    qualification_expires_at=null,eligible_until=null,publisher_approved=false,hardening_observed=false,qualification_source=$2
    where node_id=$1`, [node.id, d.sha('source before the accepted seal')]);
  await t.test('T6 重装验证通过后回岗，不再授“常驻节点”', async () => {
    await request('verify_started', id(722));
    await admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=clock_timestamp()-interval '1 second' where node_id=$1", [node.id]);
    await beat();
    await admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [user]);
    assert.equal((await request('status', id(722))).state, 'returned');
    assert.equal(await roles(), 0, '装回来又被标成当班');
    assert.equal(await dbValue(admin, 'select whimwren_private.ci_node_on_duty_v1($1,$2,$3,$4) v', [user, project, node.id, node.binding]), false);
  });
  await t.test('资格不靠旧资格行：在已接受封版上回岗的节点自动转为已批准，照常上报即合格', async () => {
    await beat();
    const approved = await nodeRow();
    assert.deepEqual([approved.state, approved.qualification_source, approved.publisher_approved, approved.qualification_status],
      ['active', d.sha('source'), true, 'unverified'], JSON.stringify(approved));
    const facts = await d.one(admin, `select n.identity_fingerprint,n.encryption_fingerprint,n.profile_sha256,l.list_version::int,l.list_sha256
      from whimwren_private.ci_nodes_v1 n,whimwren_private.ci_node_list_current_v1(n.user_id,n.project_id) l where n.node_id=$1`, [node.id]);
    const payload = { schema: 'whimwren.ci-node-qualification/1', report: { schema: 'whimwren.ci-node-qualification-report/1',
      tool: { name: 'fixture', version: '1' }, generated_at: (await dbValue(admin, 'select clock_timestamp() v')).toISOString(),
      host: { os: 'windows', tpm_present: false }, keys: { identity_fingerprint: facts.identity_fingerprint,
        encryption_fingerprint: facts.encryption_fingerprint, identity_key_origin: 'software', encryption_key_origin: 'software' },
      source: { commit: d.sha('source'), manifest_sha256: null }, profile_sha256: facts.profile_sha256 },
    node_list_version: facts.list_version, node_list_sha256: facts.list_sha256, hardening_observed: true };
    const qualified = await dbValue(admin, 'select whimwren_private.ci_node_qualify_v1($1,$2,$3,$4,$5) v',
      [user, project, node.id, payload, sha(JSON.stringify(payload))]);
    assert.equal(qualified.status, 'qualified', JSON.stringify(qualified));
    const ready = await nodeRow();
    assert.deepEqual([ready.qualification_status, ready.hardening_observed, ready.eligible], ['verified', true, true]);
    assert.deepEqual(await seen(), [true, 'none'], '回岗并取得资格后下一次探测即转合格');
  });
});

test('甲′：首装节点没有维护往返，在已接受封版上自检通过的心跳即转为已批准', async t => {
  const d = await sharedTrainFixture(t);
  const f = d.db, { admin, user } = f;
  const node = await d.addNode('v2 首装节点');
  await d.enableV2();
  await installReleaseDoor(f);
  await seedSealedPackage(f, 26, installedSource);
  await seedSealedPackage(f, 27, d.source, { commit: d.sha('source') });
  // 首装现场：登记待批准、资格未验证、从没摘过牌。
  await admin.query(`update whimwren_private.ci_nodes_v1 set state='pending',qualification_status='unverified',qualification_verified_at=null,
    qualification_expires_at=null,eligible_until=null,publisher_approved=false,hardening_observed=false,qualification_source=$2
    where node_id=$1`, [node.id, d.sha('source before the accepted seal')]);
  assert.equal(await dbValue(admin, 'select count(*)::int v from whimwren_private.fleet_maintenance_v1 where user_id=$1', [user]), 0);
  const at = (await dbValue(admin, 'select clock_timestamp() v')).toISOString();
  const reply = await d.legacy(node, { action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held',
    service_running: true, snapshot_age_seconds: 0, ci_source_manifest_sha256: d.source,
    fleet_delivery: { ...testDelivery(node.id, d.source, 27, at), installReceiptSha256: sha('first install receipt') },
    fleet_runtime: { idle: true, selfcheckAt: at } });
  assert.equal(reply.status, 'ok', JSON.stringify(reply));
  const row = await d.one(admin, 'select state,qualification_source,publisher_approved from whimwren_private.ci_nodes_v1 where node_id=$1', [node.id]);
  assert.deepEqual([row.state, row.qualification_source, row.publisher_approved], ['active', d.sha('source'), true], JSON.stringify(row));
});

test('甲′ ③：托管执行者占的那一行不进舰队收件人，也不算真节点的同伴', async t => {
  const d = await sharedTrainFixture(t);
  const f = d.db, { admin, user } = f;
  const node = await d.addNode('v2 真节点');
  await d.enableV2();
  await installReleaseDoor(f);
  await seedSealedPackage(f, 26, installedSource);
  await seedSealedPackage(f, 27, d.source, { commit: d.sha('source') });
  const candidate = { version: 'g000028', repository: repo, scope: 'global', commit: sha('commit g000028').slice(0, 40),
    sourceSha256: d.source, archiveSha256: sha('g000028'), requestSha256: sha('requestg000028'), kitSha256: sha('kit') };
  const registry = async () => (await dbValue(admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate])).nodes;
  // 交付预检只把 recipientExclusion 为空的登记当收件人（delivery-preflight.mjs）；同伴名单按同一个视图取。
  const seen = async () => ({
    recipients: (await registry()).filter(item => item.recipientExclusion === null).map(item => item.id),
    others: (await dbValue(admin, 'select whimwren_private.fleet_node_target_v1($1,$2) v', [user, node.id]))?.other_sources,
  });
  const before = await seen();
  assert.deepEqual(before, { recipients: [node.id], others: [] }, JSON.stringify(before));
  const hx = await d.hostedExecutor();
  assert.equal(hx.probe.status, 'ok', JSON.stringify(hx.probe));
  assert.deepEqual(await seen(), before, '托管执行者那一行被当成了舰队收件人或真节点的同伴');
  // 20261204234000 起收件人行就不含托管执行者（任务 51ef72f2）：登记快照里没有它这一行。
  assert.equal((await registry()).find(item => item.id === hx.id), undefined, '托管执行者那一行进了登记快照');
});

test('舰队故障交班与安装恢复', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin } = db;
    await seedSealedPackage(db, 26, sha('previous'));
    const pkg = await seedSealedPackage(db, 27, installedSource);
    const sql = (s, p) => dbValue(admin, s, p);
    const now = async () => (await sql('select clock_timestamp() v')).toISOString();
    const third = id(9);
    const bindings = new Map([[primary, id(11)], [standby, id(12)], [third, id(17)]]);
    const operations = new Map([[primary, id(711)], [standby, id(710)], [third, id(712)]]);
    const beat = async (node, mode, failures = [], receipt = 'initial') => {
      const at = await sql(`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') v`);
      return sql(`select whimwren_private.ci_node_heartbeat_v1(b,$2) v from public.whimwren_agent_bindings b where b.id=$1`,
        [bindings.get(node), { action: 'ci_node_heartbeat', scope: 'global', state: 'NORMAL', mode,
          probe: mode === 'ACTIVE' ? 'held' : 'not-held', service_running: true, snapshot_age_seconds: 0,
          ci_source_manifest_sha256: installedSource,
          fleet_delivery: { ...testDelivery(node, installedSource, 27, at), installReceiptSha256: sha(receipt),
            upgraderSha256: sha('upgrader'), linuxToolSha256: sha('linux tool') },
          fleet_runtime: { idle: true, selfcheckAt: at, failures: failures.map(code => ({ code, at })) } }]);
    };
    const request = (node, action, method = 'reinstall') => sql('select whimwren_private.fleet_maintenance_request_v1($1,$2,$3) v',
      [owner, bindings.get(node), { action, scope: 'global', node_id: node, binding_generation: 1,
        method, grant_id: pkg.grantId, operation_id: operations.get(node), sole_node_agreed: true }]);
    const tick = () => sql('select whimwren_private.ci_admission_failover_owner_v1($1) v', [owner]);
    const upkeep = () => admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [owner]);
    const holder = () => sql('select (select binding_id from whimwren_private.ci_duty_holder_v1($1)) v', [owner]);
    const paused = () => sql('select promotion_paused_at v from whimwren_private.fleet_accepted_v1 where grant_id=$1', [pkg.grantId]);
    const scenario = (name, run) => t.test(name, async () => {
      await admin.query('begin');
      try { await run(); } finally { await admin.query('rollback'); }
    });
    await admin.query(`insert into whimwren_private.ci_failover_members_v1 values
      ($1,$2,1,now()-interval '1 hour',$4),($1,$3,2,now()-interval '1 hour',$4)`, [owner,id(11),id(12),pkg.receiptId]);
    await admin.query(`insert into whimwren_private.ci_failover_settings_v1 values ($1,true,now()-interval '1 hour',1,now(),$2)`,
      [owner,pkg.receiptId]);
    await admin.query(`insert into whimwren_private.ci_duty_answers_v1(user_id,binding_id,at) values($1,$2,now()-interval '1 hour')`, [owner,id(11)]);
    await beat(standby, 'STANDBY');
    await scenario('2a 当班自报节点故障，由看门狗交给上一包备班再标记待修', async () => {
      await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1 where node_id=$2', [sha('previous'), standby]);
      await beat(primary, 'ACTIVE', ['PROCESS_CRASH']);
      const result = await tick();
      assert.equal(result.outcome, 'handed_over', JSON.stringify(result));
      assert.equal(result.target, id(12));
      assert.equal(await holder(), id(12));
      assert.equal((await request(primary, 'status')).state, 'repair');
      assert.ok(await paused());
    });
    await scenario('2b PR 瞬时码不暂停推进', async () => {
      for (const code of TRANSIENT_CODES) assert.equal(await sql('select whimwren_private.fleet_node_fault_v1($1) v', [code]), false, code);
      await beat(primary, 'ACTIVE', ['NATIVE_ADMISSION_UNAVAILABLE']);
      assert.equal((await tick()).outcome, 'holder_alive');
      assert.equal(await paused(), null);
    });
    await scenario('2c 无候选时保留原当班准入', async () => {
      await admin.query("update whimwren_private.ci_node_liveness_v1 set reported_mode='UNCERTAIN' where node_id=$1", [standby]);
      await beat(primary, 'ACTIVE', ['PROCESS_CRASH']);
      assert.equal((await request(primary, 'status')).state, 'available');
      assert.equal((await tick()).outcome, 'no_target');
      assert.equal(await holder(), id(11));
      assert.equal(await sql("select whimwren_private.ci_duty_admits_v1($1,$2,'duty_role',$3) v", [owner,id(11),project]), true);
      assert.equal(await paused(), null);
    });
    await scenario('3 有健康同伴时当班必须先交班', async () => {
      await assert.rejects(request(primary, 'delist'), /fleet_maintenance_handover_first/);
    });
    // 两台以各自 Binding 调用真实维护 RPC。Windows 用安装器实际门控代码和模拟 UAC 会话。
    const reinstallTogether = async () => {
      await beat(primary, 'ACTIVE');
      await beat(standby, 'STANDBY');
      const standbyClient = await db.connect('anon');
      const nodeRpc = (node, payload) => dbValue(node === primary ? db.anon : standbyClient, 'select public.whimwren_work_verify_v1($1,$2) v',
        [sha(node === primary ? 'fixture-primary' : 'fixture-standby'), { scope: 'global', ...payload }]);
      const operationFor = node => node === primary ? id(741) : id(742);
      const maintain = (node, command, fields) => nodeRpc(node, { action: 'fleet_maintenance', command, node_id: node,
        binding_generation: 1, grant_id: pkg.grantId, operation_id: operationFor(node), ...fields });
      const landing = { action: 'fleet_landing', repository: repo, effect_key: sha('DESK finishes its issued landing'),
        grant_id: pkg.grantId, source: installedSource, base_sha: 'a'.repeat(40), test_sha: 'b'.repeat(40) };
      assert.equal((await nodeRpc(primary, { ...landing, command: 'begin', main_sha: landing.base_sha })).authorized, true);
      const previews = await Promise.all([primary, standby].map(node => maintain(node, 'status')));
      assert.deepEqual(previews.map(result => result.has_other_healthy), [true, true]);
      assert.equal((await maintain(standby, 'delist', { method: 'reinstall' })).install_ready, true);
      assert.equal((await maintain(primary, 'status')).has_other_healthy, false);
      await assert.rejects(maintain(primary, 'delist', { method: 'reinstall' }), /fleet_maintenance_last_node/);
      const finishDrain = async second => {
        assert.equal(second.install_ready, false);
        assert.equal(await holder(), id(11), '已发出的工作尚未收口时保留旧当班身份');
        await assert.rejects(nodeRpc(primary, { ...landing, effect_key: sha('no new work'), command: 'begin', main_sha: landing.base_sha }),
          /fleet_landing_holder_changed/);
        assert.equal((await nodeRpc(primary, { ...landing, command: 'settle', main_sha: landing.test_sha })).settled, true);
        await assert.rejects(sql('select whimwren_private.ci_admission_target_require_v1($1,$2) v', [owner, id(12)]), /in_maintenance/);
      };
      await finishDrain(await maintain(primary, 'delist', { method: 'reinstall', sole_node_agreed: true }));
      assert.equal((await maintain(primary, 'status')).install_ready, true);
      const receipts = kind => admin.query(`select id,object_id,metadata from public.whimwren_audit_receipts
        where user_id=$1 and operation=$2`, [owner, kind]).then(result => result.rows);
      const pause = await receipts('fleet_reinstall_train_paused');
      assert.equal(pause.length, 1);
      assert.equal(pause[0].object_id, primary);
      assert.equal(pause[0].metadata.reason, 'no_healthy_handover_target');
      const remaining = Date.parse(pause[0].metadata.deadline) - Date.parse(await now());
      assert.ok(remaining > 0 && remaining <= 2 * 60 * 60_000);
      assert.equal(await holder(), null);

      for (const [node, label] of [[standby, 'TURING'], [primary, 'DESK']]) {
        await maintain(node, 'verify_started');
        await admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=clock_timestamp()-interval '1 second' where node_id=$1", [node]);
        await beat(node, 'STANDBY', [], label + ' new install');
        await upkeep();
        assert.equal((await maintain(node, 'status')).state, 'returned');
        if (node === standby) {
          assert.equal(await holder(), null, '只一台装好仍在双节点维护窗口');
          assert.deepEqual(await receipts('fleet_reinstall_train_resumed'), []);
        }
      }
      await upkeep();
      const resumed = await receipts('fleet_reinstall_train_resumed');
      assert.equal(resumed.length, 1);
      assert.equal(resumed[0].metadata.pause_receipt_id, pause[0].id);
      const roles = await admin.query(`select binding_id from whimwren_private.binding_roles_v1
        where user_id=$1 and role='ci-admission' and revoked_at is null`, [owner]);
      assert.equal(roles.rows.length, 1, '恢复后只有一个待生效的当班角色');
      await admin.query("update whimwren_private.binding_roles_v1 set effective_at=clock_timestamp() where user_id=$1 and role='ci-admission' and revoked_at is null", [owner]);
      assert.equal(await holder(), roles.rows[0].binding_id);
    };
    await scenario('5 已开始验证的操作重试摘牌必须重新排空', async () => {
      const first = await request(standby, 'delist');
      assert.equal(first.install_ready, true);
      await request(standby, 'verify_started');
      await admin.query(`insert into whimwren_private.fleet_landing_v1(user_id,node_id,effect_key,grant_id,binding_generation,base_sha,test_sha)
        values($1,$2,'retry',$3,1,$4,$5)`, [owner,standby,pkg.grantId,'a'.repeat(40),'b'.repeat(40)]);
      const retryAt = Date.parse(await now());
      const waiting = await request(standby, 'delist');
      assert.notEqual(waiting.receipt_id, first.receipt_id);
      assert.equal(waiting.install_ready, false);
      assert.equal(waiting.drain_confirmed_at, null);
      await admin.query("update whimwren_private.fleet_landing_v1 set settled_at=clock_timestamp() where effect_key='retry'");
      const ready = await request(standby, 'delist');
      assert.equal(ready.install_ready, true);
      assert.equal(ready.receipt_id, waiting.receipt_id);
      assert.ok(Date.parse(ready.drain_confirmed_at) >= retryAt);
    });
    for (const method of ['in_place','reinstall']) await scenario('6 唯一节点装回当前包后自动恢复当班 ' + method, async () => {
      await admin.query("update whimwren_private.ci_nodes_v1 set state='retired' where node_id=$1", [standby]);
      await beat(primary, 'ACTIVE');
      await request(primary, 'delist', method);
      assert.equal(await holder(), null);
      await request(primary, 'verify_started');
      await admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=clock_timestamp()-interval '1 second' where node_id=$1", [primary]);
      await beat(primary, 'STANDBY', [], 'new installation');
      await upkeep();
      assert.equal((await request(primary, 'status')).state, 'returned');
      await upkeep();
      const roles = await admin.query(`select binding_id,effective_at=whimwren_private.binding_role_start_v1(role,purpose,granted_at) as normal_start
        from whimwren_private.binding_roles_v1 where user_id=$1 and role='ci-admission' and revoked_at is null`, [owner]);
      assert.deepEqual(roles.rows.map(row => row.binding_id), [id(11)]);
      assert.ok(roles.rows[0].normal_start);
      // 推进隔离夹具的授职等待期，随后读取实际当班。
      await admin.query("update whimwren_private.binding_roles_v1 set effective_at=clock_timestamp() where user_id=$1 and role='ci-admission' and revoked_at is null", [owner]);
      assert.equal(await holder(), id(11));
    });
    await scenario('双节点重装满两小时，仅回归的备班接班', async () => {
      const ready = standby;
      const waiting = primary;
      await beat(primary, 'ACTIVE');
      await request(standby, 'delist');
      await request(primary, 'delist');
      assert.equal(await holder(), null);
      await request(ready, 'verify_started');
      await admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=clock_timestamp()-interval '1 second' where node_id=$1", [ready]);
      await beat(ready, 'STANDBY', [], 'new installation');
      await upkeep();
      assert.equal((await request(ready, 'status')).state, 'returned');
      const resumeReceipts = () => admin.query(`select metadata->>'node_id' as node from public.whimwren_audit_receipts
        where user_id=$1 and operation='fleet_reinstall_train_resumed'`, [owner]);
      assert.deepEqual((await resumeReceipts()).rows, [], '窗口期内只有一台就绪时应继续等待');
      await admin.query("update whimwren_private.fleet_maintenance_v1 set reinstall_pause_until=reinstall_pause_until-interval '2 hours 1 second' where node_id=$1", [primary]);
      await upkeep();
      await upkeep();
      await admin.query("update whimwren_private.binding_roles_v1 set effective_at=clock_timestamp() where user_id=$1 and role='ci-admission' and revoked_at is null", [owner]);
      assert.equal(await holder(), id(12));
      assert.deepEqual((await resumeReceipts()).rows, [{ node: ready }]);
      assert.equal((await request(waiting, 'status')).state, 'delisted');
      assert.equal(await sql(`select count(*)::int v from public.whimwren_audit_receipts
        where user_id=$1 and metadata->>'receipt_kind'='FLEET_REINSTALL_WINDOW_EXPIRED'`, [owner]), 1);
    });
    const startThreeNodeWindow = async () => {
      await db.registerNode(third, bindings.get(third), 'fixture-third', 'pending', project);
      await beat(primary, 'ACTIVE');
      await beat(standby, 'STANDBY');
      await beat(third, 'STANDBY');
      for (const node of [third, standby, primary]) {
        const result = await request(node, 'delist');
        assert.equal(result.state, 'delisted');
        assert.equal(result.install_ready, true);
      }
      const rows = (await admin.query(`select id, metadata from public.whimwren_audit_receipts
        where user_id=$1 and operation='fleet_reinstall_train_paused'`, [owner])).rows;
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].metadata.peers.map(peer => peer.node_id).sort(), [standby, third].sort());
      assert.equal(await holder(), null);
      return rows[0].id;
    };
    const verifyReinstalled = async node => {
      await request(node, 'verify_started');
      await beat(node, 'STANDBY', [], 'new installation ' + node);
      await upkeep();
      assert.equal((await request(node, 'status')).state, 'returned');
    };
    const grantedDuty = async () => (await admin.query(`select binding_id from whimwren_private.binding_roles_v1
      where user_id=$1 and role='ci-admission' and revoked_at is null`, [owner])).rows.map(row => row.binding_id);
    const resumedWindow = async () => (await admin.query(`select metadata->>'node_id' as node, metadata->>'pause_receipt_id' as pause
      from public.whimwren_audit_receipts where user_id=$1 and operation='fleet_reinstall_train_resumed'`, [owner])).rows;

    await scenario('三台重装窗口到期，仅向通过验证的节点授职', async () => {
      const pause = await startThreeNodeWindow();
      await verifyReinstalled(standby);
      assert.deepEqual(await grantedDuty(), []);
      // 向窗口检查传入到期时刻，保留维护请求和验证产生的数据库状态。
      await admin.query(`select whimwren_private.fleet_reinstall_window_tick_v1($1,$2,reinstall_pause_until)
        from whimwren_private.fleet_maintenance_v1 where node_id=$3`, [owner, pkg.grantId, primary]);
      assert.deepEqual(await grantedDuty(), [bindings.get(standby)]);
      assert.deepEqual(await resumedWindow(), [{ node: standby, pause }]);
      for (const node of [primary, third]) assert.equal((await request(node, 'status')).state, 'delisted');
    });
    await scenario('三台重装窗口到期前已有两台通过验证，仍等待第三台', async () => {
      await startThreeNodeWindow();
      await verifyReinstalled(standby);
      await verifyReinstalled(third);
      assert.equal((await request(primary, 'status')).state, 'delisted');
      assert.deepEqual(await grantedDuty(), []);
      assert.deepEqual(await resumedWindow(), []);
    });
    await t.test('DESK 与 TURING 同时重装，排空后有界暂停，两台备班挂牌后自动恢复当班', reinstallTogether);
  } finally { await db.close(); }
});

// PLAN-seal-preflight-dryrun-20261204 T5, real database. The preflight run's refused replay no longer hides the ledger that run still
// read (T4: the read step no longer depends on the replay), so one reconcile tells the publisher both that the replay was refused and
// which fleet migrations production lacks, and it migrates nothing on a refused replay. Once the same database really has them, the
// same call passes in the same directory without a rebuild. The registry ring of that one round is pinned with fixtures in the
// resident suite (T1a/T1b): this file has no publisher build or staging request to judge it against.
test('真库缺两条迁移时一次对账即报全缺项且不派 migrate，补齐后同一目录同一命令照过', async t => {
  const db = await seedPreviousSchema(t);
  const publisherStateDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-publisher-'));
  t.after(() => fs.rm(publisherStateDirectory, { recursive: true, force: true }));
  try {
    const { admin } = db;
    const root = new URL('../../../', import.meta.url);
    const commit = 'a'.repeat(40);
    const plan = releaseRequirements(commit, file => readFileSync(new URL(file, root)));
    const [lacking, last] = plan.slice(-2);
    // Everything but those two fleet migrations is really applied, and the migration ledger records exactly what the plan needs.
    await db.upgrade({ before: lacking.file });
    await admin.query(`create schema supabase_migrations;
      create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[])`);
    const record = async ({ file, name, version }) => {
      const sql = await fs.readFile(new URL(file, migrations), 'utf8');
      await admin.query('insert into supabase_migrations.schema_migrations values ($1, $2, array[$3])', [version, name, sql]);
    };
    const readSnapshot = async () => (await admin.query(readbackSql(plan)))[1].rows[0].jsonb_build_object;
    for (const row of plan.slice(0, -2)) await record(row);
    // 清单末两条现为 PR-G 的 120000 与 PR-D 的 130000，它们改写的函数没有更早的登记行再探：停在中途的库里不该有读回为假的探针。
    const before = withRewrittenProbesReady(plan, -2, await readSnapshot(), []);
    assert.deepEqual(missingMigrations(plan, before), [lacking.file, last.file]);
    // The real release-migration-workflow; only GitHub is this test's. A refused replay fails the run and records no replay line, but the
    // log still carries the snapshot line the read-migrations step wrote.
    const dispatches = [];
    const key = '11111111-1111-4111-8111-111111111111';
    const releaseOf = ({ conclusion, replay, snapshot }) => ({ ...fleetReleaseWorkflow({ repository: repo, commit, keyOf: () => key,
      requirements: async () => plan, pause: async () => {}, publisherStateDirectory,
      runGh: args => {
        const reply = value => ({ status: 0, stdout: JSON.stringify(value) });
        if (args[0] === 'api' && args[1] === 'user') return reply({ login: RELEASE_OWNER });
        if (args[0] === 'api' && args[2] === 'POST') {
          const inputs = Object.fromEntries(args.flatMap(value => {
            const match = /^inputs\[(\w+)\]=(.*)$/.exec(value);
            return match ? [[match[1], match[2]]] : [];
          }));
          dispatches.push(inputs.mode);
          return reply({ workflow_run_id: 1 });
        }
        if (args[0] === 'api' && /\/runs\/1$/.test(args[1])) return reply({ id: 1, display_title: `fleet-release-preflight-${key}`,
          path: '.github/workflows/whimwren-cloud-production-release.yml', head_branch: 'main', head_sha: commit,
          event: 'workflow_dispatch', run_attempt: 1, status: 'completed', conclusion, repository: { full_name: repo },
          head_repository: { full_name: repo }, actor: { login: RELEASE_OWNER }, triggering_actor: { login: RELEASE_OWNER } });
        if (args[0] === 'run' && args[1] === 'view') return { status: 0, stdout: [
          ...(replay ? [`job\tstep\ttime ${INTERFACES_LABEL} ${JSON.stringify(replay)}`] : []),
          `job\tstep\ttime ${SNAPSHOT_LABEL} ${JSON.stringify({ commit, runId: '1', requirementsSha256: requirementsDigest(plan), snapshot })}`,
        ].join('\n') + '\n' };
        throw new Error(`unexpected fixture call: ${args.join(' ')}`);
      } }), admit: async () => {} });
    const refused = await reconcileFleetRelease(releaseOf({ conclusion: 'failure', snapshot: before }));
    assert.deepEqual(refused.rings.admission, { status: 'PASS' });
    assert.equal(refused.rings['previous-interfaces'].status, 'REFUSED', JSON.stringify(refused.rings['previous-interfaces']));
    assert.deepEqual(refused.rings.migrations, { status: 'REFUSED', code: 'FLEET_MIGRATION_INCOMPLETE',
      detail: { missing: [lacking.file, last.file], dispatched: [] } });
    assert.deepEqual(dispatches, ['preflight'], '回放失败不派 migrate');
    // The same database brought up to date: the same call, the same directory, no rebuild, and nothing more to migrate.
    for (const row of [lacking, last]) { await db.migrate(row.file); await record(row); }
    const after = await readSnapshot();
    assert.deepEqual(missingMigrations(plan, after), []);
    const passed = await reconcileFleetRelease(releaseOf({ conclusion: 'success', snapshot: after,
      replay: { commit, runId: '1', migrationsSha256: 'a'.repeat(64), recorded: true } }));
    assert.deepEqual(passed.rings, { admission: { status: 'PASS' }, 'previous-interfaces': { status: 'PASS' }, migrations: { status: 'PASS' } });
    assert.deepEqual(passed.evidence.dispatched, []);
    assert.equal(passed.evidence.migrationRunId, null);
    assert.deepEqual(dispatches, ['preflight', 'preflight']);
  } finally { await db.close(); }
});

// 节点安装事实上云（任务 25282558 第 2 块；设计 D:/w/tmp/PLAN-ringwalk-20261210.md §2「现场状态从哪来：新增上报」、§8「服务端」行）。
// 心跳可选键 fleet_facts 经真实 Worker 入口进库：合契约的存进 whimwren_private.fleet_node_facts_v1（每节点最新一行），
// 不合契约的整拍照收、只是不存；登记快照 fleet_delivery_registry_v1 的节点行带出 facts，快照令牌不随它变。

// DESK 12-10 现场形状的事实（节选；服务端只认 contract / collectorVersion / observedAt，其余原样存）。
function siteFacts(observedAt, extra = {}) {
  return {
    contract: FLEET_FACTS_CONTRACT, collectorVersion: FLEET_FACTS_COLLECTOR_VERSION, observedAt, nodeId: null,
    inventory: { ok: true, code: null, complete: false, residue: [], unknown: [], companionHiveUnloadable: true },
    hive: { ok: true, code: null, sid: 'S-1-5-21-1-2-3-1008', profileDirectory: 'C:\\Users\\whimwren-companion', rc: 1009 },
    profileVhdx: { ok: true, code: null, complete: true, paths: ['C:\\Users\\whimwren-companion\\AppData\\Local\\wsl\\data\\ext4.vhdx'] },
    install: { listable: true, code: null, files: [
      { name: 'backfill-manifest.json', size: 75, sha256: sha('backfill') },
      { name: 'companion-account.json', size: 300, sha256: sha('account') },
      { name: 'install-receipt.json', size: 900, sha256: sha('receipt') }] },
    keptRoots: { parentListable: false, code: 'EPERM', named: [], roots: [] },
    ...extra,
  };
}

async function factsFleet(t) {
  const d = await sharedTrainFixture(t);
  const { admin } = d.db;
  const holder = await d.addNode('facts-holder', { legacy: true });
  const standby = await d.addNode('facts-standby');
  await d.authorize(d.head());
  await d.enableV2();
  await installReleaseDoor(d.db);
  const now = async () => (await dbValue(admin, 'select clock_timestamp() v')).toISOString();
  async function report(node, mode, extra = {}) {
    const at = await now();
    return d.legacy(node, { action: 'ci_node_heartbeat', state: 'NORMAL', mode,
      probe: mode === 'ACTIVE' ? 'held' : 'not-held', service_running: true, snapshot_age_seconds: 0,
      ci_source_manifest_sha256: d.source, fleet_delivery: testDelivery(node.id, d.source, 23, at),
      fleet_runtime: { idle: true, selfcheckAt: at }, ...extra });
  }
  const stored = async node => (await admin.query(`select f.heartbeat_sequence,f.collector_version,f.facts_sha256,f.facts,
      l.heartbeat_sequence as liveness_sequence
    from whimwren_private.fleet_node_facts_v1 f join whimwren_private.ci_node_liveness_v1 l using (node_id,user_id)
    where f.node_id=$1`, [node.id])).rows;
  return { d, holder, standby, now, report, stored };
}

test('心跳可选键 fleet_facts：合契约的存成该节点最新一行，不合契约的整拍照收只是不存，旧拍不覆盖新拍', async t => {
  const { d, holder, standby, now, report, stored } = await factsFleet(t);
  const facts = siteFacts(await now());
  const accepted = await report(holder, 'ACTIVE', { fleet_facts: facts });
  assert.equal(accepted.status, 'ok', JSON.stringify(accepted));
  let rows = await stored(holder);
  assert.equal(rows.length, 1, '合契约的 fleet_facts 没存进 fleet_node_facts_v1');
  assert.deepEqual(rows[0].facts, facts);
  assert.equal(rows[0].collector_version, FLEET_FACTS_COLLECTOR_VERSION);
  assert.match(rows[0].facts_sha256, /^[0-9a-f]{64}$/);
  assert.equal(String(rows[0].heartbeat_sequence), String(rows[0].liveness_sequence), '存的不是这一拍的序号');
  const first = rows[0];

  for (const bad of [{ ...facts, contract: 'whimwren.independent-ci.fleet-facts/0' }, { ...facts, collectorVersion: '1' },
    { ...facts, observedAt: 'not a time' }, 'facts', [facts]]) {
    const reply = await report(holder, 'ACTIVE', { fleet_facts: bad });
    assert.equal(reply.status, 'ok', `不合契约的 fleet_facts 挡了心跳：${JSON.stringify(reply)}`);
  }
  rows = await stored(holder);
  assert.deepEqual(rows[0].facts, first.facts, '不合契约的 fleet_facts 覆盖了上一份');
  assert.equal(String(rows[0].heartbeat_sequence), String(first.heartbeat_sequence));
  assert.notEqual(String(rows[0].liveness_sequence), String(first.heartbeat_sequence), '夹具自证：之后的心跳推进了序号');

  const without = await report(standby, 'STANDBY');
  assert.equal(without.status, 'ok', JSON.stringify(without));
  assert.deepEqual(await stored(standby), [], '没带 fleet_facts 的节点不该有行');

  const newer = siteFacts(await now(), { progress: { present: false } });
  await report(holder, 'ACTIVE', { fleet_facts: newer });
  rows = await stored(holder);
  assert.deepEqual(rows[0].facts, newer);
  assert.equal(String(rows[0].heartbeat_sequence), String(rows[0].liveness_sequence));

  await assert.rejects(report(holder, 'ACTIVE', { fleet_facts_extra: true }), /work_claim_ci_command_invalid/, '未知键照旧拒');
});

test('登记快照的节点行带 facts（值、观测时刻、是否最新一拍），从没报过的是 null，快照令牌不随事实变', async t => {
  const { d, holder, standby, now, report } = await factsFleet(t);
  await report(holder, 'ACTIVE');
  await report(standby, 'STANDBY');
  await seedSealedPackage(d.db, 25, sha('uninstalled-g25'));
  await seedSealedPackage(d.db, 27, sha('facts-g27'), { commit: d.sha('source') });
  const candidate = { version: 'g000028', repository: repo, scope: 'global', commit: sha('commit g000028').slice(0, 40),
    sourceSha256: d.source, archiveSha256: sha('g000028'), requestSha256: sha('requestg000028'), kitSha256: sha('kit') };
  const registry = () => dbValue(d.db.admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate]);
  const rowOf = (doc, node) => doc.nodes.find(row => row.id === node.id);

  const before = await registry();
  assert.ok(rowOf(before, holder), JSON.stringify(before.nodes));
  assert.equal(rowOf(before, holder).facts, null, '从没报过事实的节点 facts 应为 null');

  const facts = siteFacts(await now());
  await report(holder, 'ACTIVE', { fleet_facts: facts });
  const carried = await registry();
  const row = rowOf(carried, holder).facts;
  assert.ok(row, '登记快照的节点行没带 facts');
  assert.deepEqual(row.value, facts);
  assert.equal(Date.parse(row.observedAt), Date.parse(facts.observedAt));
  assert.ok(Number.isFinite(Date.parse(row.receivedAt)), JSON.stringify(row));
  assert.match(row.factsSha256, /^[0-9a-f]{64}$/);
  assert.equal(row.currentHeartbeat, true);
  assert.equal(rowOf(carried, standby).facts, null);
  assert.equal(carried.snapshotToken, before.snapshotToken, '事实变了，快照令牌不该变');

  await report(holder, 'ACTIVE');
  const stale = rowOf(await registry(), holder).facts;
  assert.deepEqual(stale.value, facts, '没带事实的一拍不该抹掉上一份');
  assert.equal(stale.currentHeartbeat, false, '之后的心跳没带事实，currentHeartbeat 应为 false');
});

// R3（任务 25282558 返修）：名册节点行带 lastHeartbeatAt（ci_node_liveness_v1.last_heartbeat_at，库时钟）：门用它判心跳新不新鲜，
// 不用 facts.receivedAt（节点照发心跳却不带 facts 时，receivedAt 停在旧拍）。没有 liveness 行的节点是 null。
test('登记快照的节点行带 lastHeartbeatAt：等于 liveness 表的最后心跳时刻，没有 liveness 行为 null，心跳不带 facts 也照常前进', async t => {
  const { d, holder, standby, report } = await factsFleet(t);
  await report(holder, 'ACTIVE');
  await seedSealedPackage(d.db, 25, sha('uninstalled-g25'));
  await seedSealedPackage(d.db, 27, sha('heartbeat-g27'), { commit: d.sha('source') });
  const candidate = { version: 'g000028', repository: repo, scope: 'global', commit: sha('commit g000028').slice(0, 40),
    sourceSha256: d.source, archiveSha256: sha('g000028'), requestSha256: sha('requestg000028'), kitSha256: sha('kit') };
  const registry = () => dbValue(d.db.admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate]);
  const rowOf = (doc, node) => doc.nodes.find(row => row.id === node.id);
  const liveness = async node => (await d.db.admin.query(
    'select last_heartbeat_at from whimwren_private.ci_node_liveness_v1 where node_id=$1', [node.id])).rows[0]?.last_heartbeat_at ?? null;

  const first = rowOf(await registry(), holder);
  assert.ok(Object.hasOwn(first, 'lastHeartbeatAt'), `名册节点行没有 lastHeartbeatAt：${JSON.stringify(first)}`);
  assert.equal(Date.parse(first.lastHeartbeatAt), (await liveness(holder)).getTime());
  // 夹具的 addNode 经 db.live 给每台节点写一行 liveness（备班也有）：先核备班带的是它自己那一行，再删掉它造“从没上报”
  // （同 c8e981aa 用例 never-reported 的做法），核没有 liveness 行时为 null。
  assert.equal(Date.parse(rowOf(await registry(), standby).lastHeartbeatAt), (await liveness(standby)).getTime());
  await d.db.admin.query('delete from whimwren_private.ci_node_liveness_v1 where node_id=$1', [standby.id]);
  assert.equal(await liveness(standby), null, '夹具自证：备班的 liveness 行已删');
  const unseen = rowOf(await registry(), standby);
  assert.ok(Object.hasOwn(unseen, 'lastHeartbeatAt'), `没有 liveness 行的节点也要带这个键：${JSON.stringify(unseen)}`);
  assert.equal(unseen.lastHeartbeatAt, null, '没有 liveness 行的节点 lastHeartbeatAt 应为 null');
  assert.equal(unseen.residentSeen, false);

  await report(holder, 'ACTIVE');
  const second = rowOf(await registry(), holder);
  assert.equal(Date.parse(second.lastHeartbeatAt), (await liveness(holder)).getTime());
  assert.ok(Date.parse(second.lastHeartbeatAt) >= Date.parse(first.lastHeartbeatAt));
});

// 任务 d218dd64（PLAN-d218dd64-delist-put-back-20261213 §3）：摘牌后无人推进（被拒）时，服务端 tick 放回或告警。
// 修前 D1、D2、D5 必红；D3、D4 修前修后都绿。回拨时钟沿用 fleet-evidence-window-db.test.mjs 的写法。
const putBackAgo = (nowMs, minutes) => new Date(nowMs - Math.round(minutes * 60_000)).toISOString();
async function putBackBeat(db, node, token, { selfcheck = 1, receipt = sha('fresh receipt') } = {}) {
  const nowMs = (await dbValue(db.admin, 'select clock_timestamp() v')).getTime();
  return dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v', [token, {
    action: 'ci_node_heartbeat', scope: 'global', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held',
    ci_source_manifest_sha256: installedSource, snapshot_age_seconds: 0, service_running: true,
    fleet_delivery: { ...testDelivery(node, installedSource, 25, new Date(nowMs).toISOString()),
      installReceiptSha256: receipt, brokerObservedAt: putBackAgo(nowMs, 1), linuxObservedAt: putBackAgo(nowMs, 1) },
    fleet_runtime: { idle: true, selfcheckAt: putBackAgo(nowMs, selfcheck) },
  }]);
}
// 摘牌（同回执新鲜心跳在先，initial_receipt 取那拍）→ 回拨 started_at → 再发一拍 → tick。
async function putBackCase(t, { method, minutes, selfcheck = 1, receipt }) {
  const db = await seedPreviousSchema(t);
  await db.upgrade();
  const { admin } = db;
  const pkg = await seedSealedPackage(db, 25, installedSource);
  const token = sha('fixture-standby');
  const call = (command, fields) => dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v', [token, {
    action: 'fleet_maintenance', scope: 'global', command, node_id: standby, binding_generation: 1, grant_id: pkg.grantId, ...fields }]);
  assert.equal((await putBackBeat(db, standby, token)).status, 'ok');
  assert.equal((await call('delist', { method, operation_id: id(751) })).state, 'delisted');
  await admin.query(`update whimwren_private.fleet_maintenance_v1 set started_at=clock_timestamp()-make_interval(mins=>$2) where node_id=$1`, [standby, minutes]);
  assert.equal((await putBackBeat(db, standby, token, { selfcheck, receipt })).status, 'ok');
  await admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [owner]);
  const count = (operation, kind) => dbValue(admin, `select count(*)::int v from public.whimwren_audit_receipts
    where user_id=$1 and operation=$2 and ($3::text is null or metadata->>'receipt_kind'=$3)`, [owner, operation, kind ?? null]);
  return { db, state: (await call('status')).state,
    cancels: await count('fleet_delist_cancel'), returned: await count('ci_admission_failover_alert', 'FLEET_DELIST_RETURNED_UNUSED'),
    stuck: await count('ci_admission_failover_alert', 'FLEET_DELIST_STUCK') };
}

test('d218dd64 D1 被拒后放回并告警：in_place 摘牌 125 分钟、回执未变、自检通过，tick 放回在岗', async t => {
  const r = await putBackCase(t, { method: 'in_place', minutes: 125 });
  try {
    assert.equal(r.state, 'returned');
    assert.equal(r.cancels, 1);
    assert.equal(r.returned, 1);
    assert.equal(r.stuck, 0);
  } finally { await r.db.close(); }
});

test('d218dd64 D2 放不回也告警：自检不过，仍 delisted 且发 FLEET_DELIST_STUCK', async t => {
  const r = await putBackCase(t, { method: 'in_place', minutes: 125, selfcheck: 60 });
  try {
    assert.equal(r.state, 'delisted');
    assert.equal(r.cancels, 0);
    assert.equal(r.returned, 0);
    assert.equal(r.stuck, 1);
  } finally { await r.db.close(); }
});

test('d218dd64 D3 不到 2 小时不动：回拨 110 分钟，仍 delisted 无放回无告警', async t => {
  const r = await putBackCase(t, { method: 'in_place', minutes: 110 });
  try {
    assert.equal(r.state, 'delisted');
    assert.equal(r.cancels, 0);
    assert.equal(r.returned, 0);
    assert.equal(r.stuck, 0);
  } finally { await r.db.close(); }
});

test('d218dd64 D4 回执已变不放回：现装包回执不同于摘牌时，不走被拒放回', async t => {
  const r = await putBackCase(t, { method: 'in_place', minutes: 125, receipt: sha('changed receipt') });
  try {
    assert.equal(r.state, 'delisted');
    assert.equal(r.cancels, 0);
    assert.equal(r.returned, 0);
  } finally { await r.db.close(); }
});

test('d218dd64 D5 重装被拒同样放回：method=reinstall 同 D1', async t => {
  const r = await putBackCase(t, { method: 'reinstall', minutes: 125 });
  try {
    assert.equal(r.state, 'returned');
    assert.equal(r.cancels, 1);
    assert.equal(r.returned, 1);
  } finally { await r.db.close(); }
});
