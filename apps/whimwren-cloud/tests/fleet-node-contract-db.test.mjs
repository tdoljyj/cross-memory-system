// The fleet node contract (task 976a131c): what this generation's node clients expect of the server, written only as calls of the
// clients the package ships and assertions on what they return. The release preflight replays the previous generation's copy of
// this file against the candidate's migrations (previous-interface-check.mjs), so a server change that would break a node still
// running the previous package fails before it is released. Setup, the injection-point bridge and the coverage gate (every public
// RPC the package names must be called here) are the shared fixture's; assertContractShape keeps database handles, platform
// branches and skips out of this file. Generations 35 and 36 have no copy of their own: their replay takes the version of the
// commit that first added this file, run with their clients, so that version asserts only what their clients return too
// (Read-FleetLiveProbe of generation 35 returns no maintenance field).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { contractFixture } from './fleet-node-contract-fixture.mjs';
import { ACCEPT_NOTICE_RPC, VERSION_PREFIX_RPC, acceptResourceOf, httpStatus, readAnswer } from '../../../work/independent-ci-resident-v1/rollout/fleet/accept-door.mjs';
import { heartbeatPayload, supabaseHeartbeatTransport } from '../../../work/independent-ci-resident-v1/src/companion-heartbeat.mjs';
import { grantClient } from '../../../work/independent-ci-resident-v1/upgrader/src/grant-client.mjs';
import { OWNER_REVIEW_ACTION, cluedRpc, ownerReviewDoor } from '../../../scripts/ci/whimwren-work-admission.mjs';
import { createMergeTrainNativeWriter } from '../../../scripts/ci/whimwren-merge-train-native.mjs';
import { createMergeSlotNative } from '../../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/merge-slot-native.mjs';

const fleet = fileURLToPath(new URL('../../../work/independent-ci-resident-v1/rollout/fleet/', import.meta.url));
const quote = value => "'" + String(value).replaceAll("'", "''") + "'";
const hex = (c, n) => c.repeat(n);

test('fleet node contract: the package clients against the migrations', async t => {
  const f = await contractFixture(t);
  const config = { supabaseUrl: f.url, publishableKey: f.key, scope: f.scope, repository: f.repository };

  await t.test('maintenance live probe (package-lifecycle.ps1 Read-FleetLiveProbe, Windows PowerShell 5.1)', async () => {
    const [probe] = await f.powershell(`
      . ${quote(path.join(fleet, 'bootstrap.ps1'))}
      . ${quote(path.join(fleet, 'package-lifecycle.ps1'))}
      $connection = @{ supabaseUrl = ${quote(f.url)}; publishableKey = ${quote(f.key)}; scope = ${quote(f.scope)}
        authHash = ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes(${quote(f.node.token)}))) -replace '-','').ToLowerInvariant() }
      Write-ContractResult (Read-FleetLiveProbe $connection)
    `);
    assert.equal(probe.nodeId, f.node.nodeId);
    assert.equal(probe.bindingId, f.node.bindingId);
    assert.equal(probe.bindingGeneration, f.node.generation);
    assert.equal(probe.fleetTarget, null);
  });

  await t.test('companion heartbeat (supabaseHeartbeatTransport)', async () => {
    const send = supabaseHeartbeatTransport({ supabaseUrl: f.url, publishableKey: f.key, fetchImpl: f.seams.fetch });
    const now = 1_800_000_000_000;
    const payload = heartbeatPayload({ scope: f.scope, status: { writtenAt: now, node: { mode: 'STANDBY', probe: { result: 'not-held' } } },
      serviceRunning: true, now });
    const reply = await send({ payload }, { token: f.node.token });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.nodeBindingId, f.node.bindingId);
    assert.deepEqual(reply.autoHandovers, []);
    const refused = await send({ payload }, { token: `clued_bnd_${hex('0', 48)}` });
    assert.equal(refused.ok, false);
    assert.equal(refused.tokenRefused, true);
  });

  await t.test('fleet accept door read (accept-door.mjs httpStatus, readAnswer)', async () => {
    const requestSha256 = hex('e', 64);
    const resource = acceptResourceOf({ repository: f.repository, version: 'g99', archiveSha256: hex('a', 64), requestSha256 });
    const read = httpStatus({ supabaseUrl: f.url, publishableKey: f.key, fetchImpl: f.seams.fetch });
    assert.deepEqual(readAnswer(await read(resource), { resource, requestSha256 }), { kind: 'none' });
    await assert.rejects(read(`${resource}x`), e => e.code === 'ACCEPT_DOOR_REFUSED' || /ACCEPT_DOOR_REFUSED/.test(e.message));
  });

  // The request's own anonymous read (20261206100000_owner_request_notify_v1.sql:334): the package names it, so the coverage gate holds
  // this file to calling it; the same transport as the status read above with the notice RPC's own name from the package.
  await t.test('fleet accept notice read (accept-door.mjs noticeReader, ACCEPT_NOTICE_RPC)', async () => {
    const requestSha256 = hex('f', 64);
    const resource = acceptResourceOf({ repository: f.repository, version: 'g99', archiveSha256: hex('a', 64), requestSha256 });
    const readNotice = httpStatus({ supabaseUrl: f.url, publishableKey: f.key, fetchImpl: f.seams.fetch, rpc: ACCEPT_NOTICE_RPC });
    assert.deepEqual(await readNotice(resource), { status: 'none' });
    await assert.rejects(readNotice(`${resource}x`), e => e.code === 'ACCEPT_DOOR_REFUSED' || /ACCEPT_DOOR_REFUSED/.test(e.message));
  });

  // 在班前缀判定的匿名读取（迁移 20261213130000_fleet_version_prefix_public_v1.sql）：包里点名它，覆盖门要求本文件调用它；
  // 与 accept-door.mjs versionPrefixReader 的调用一致（body {}），只断言 prefix 在 VERSION_PREFIXES。
  await t.test('fleet version prefix read (accept-door.mjs VERSION_PREFIX_RPC)', async () => {
    const readPrefix = httpStatus({ supabaseUrl: f.url, publishableKey: f.key, fetchImpl: f.seams.fetch, rpc: VERSION_PREFIX_RPC });
    const answer = await readPrefix(null, { body: {} });
    assert.deepEqual(Object.keys(answer), ['prefix']);
    assert.ok(['g', 'v'].includes(answer.prefix), JSON.stringify(answer));
  });

  await t.test('resident upgrade Grant door (upgrader grant-client consume)', async () => {
    const client = grantClient({ supabaseUrl: f.url, publishableKey: f.key, confirmOrigin: 'https://confirm.example.invalid',
      fetchImpl: f.seams.fetch, readToken: async () => f.upgrader.token });
    const resource = `ci-resident:${f.upgrader.agent}/${hex('d', 64)}`;
    const answer = await client.consume({ opId: randomUUID(), resource });
    assert.ok(['consumed', 'pending'].includes(answer.kind), JSON.stringify(answer));
    const stranger = grantClient({ supabaseUrl: f.url, publishableKey: f.key, confirmOrigin: 'https://confirm.example.invalid',
      fetchImpl: f.seams.fetch, readToken: async () => f.node.token });
    assert.deepEqual(await stranger.consume({ opId: randomUUID(), resource }), { kind: 'refused', code: 'UPGRADE_GRANT_BINDING_NOT_AUTHORIZED' });
  });

  await t.test('owner review door (clued-work-admission ownerReviewDoor)', async () => {
    const env = { CLUED_SUPABASE_URL: f.url, CLUED_SUPABASE_PUBLISHABLE_KEY: f.key, CLUED_CONTEXT_READ_TOKEN: f.node.token };
    const door = await ownerReviewDoor(f.seams.fetch, env, f.repository, hex('b', 40), null, null, { delays: [] });
    assert.ok(['granted', 'pending'].includes(door.kind), JSON.stringify(door));
    assert.equal(door.resource, `repo:${f.repository}/${hex('b', 40)}`);
    // An older node still sends the published old name (the merge train inventory names it too); the old-name shim
    // (20261218000000) answers it with the same door, so the coverage gate sees the old name called.
    const shim = await cluedRpc(f.seams.fetch, env, null, 'clued_owner_grant_admission_door_v1',
      { action: OWNER_REVIEW_ACTION, resources: [door.resource] });
    assert.equal(shim.status, 200, JSON.stringify(shim.body));
    assert.equal(shim.body.status, 'ok', JSON.stringify(shim.body));
    assert.equal(shim.body.admitted === true ? 'granted' : 'pending', door.kind);
  });

  // The package still names the published old RPC name (the old-name shim answers it); the coverage gate counts that name.
  // The hosted identity door lists this read (20261206090000_ci_hosted_identity_v1.sql:177), so the package names it and the
  // coverage gate holds the contract to calling it: the same shared transport (cluedRpc) the admission script sends its calls
  // with, the node's own read-only Binding token, only the scope in the body.
  await t.test('active work claims read (clued-work-admission cluedRpc)', async () => {
    const env = { CLUED_SUPABASE_URL: f.url, CLUED_SUPABASE_PUBLISHABLE_KEY: f.key, CLUED_CONTEXT_READ_TOKEN: f.node.token };
    const reply = await cluedRpc(f.seams.fetch, env, null, 'clued_work_claims_active_v1', { scope: 'global' });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.status, 'ok');
    assert.equal(reply.body.scope, 'global');
    assert.ok(Array.isArray(reply.body.active_work_claims), JSON.stringify(reply.body.active_work_claims));
  });

  await t.test('merge train writer (clued-merge-train-native)', async () => {
    const writer = createMergeTrainNativeWriter({ ...config, fetchImpl: f.seams.fetch, nativeToken: f.node.token });
    assert.deepEqual(await writer.touch({ pr: 1, headSha: hex('c', 40), ciState: 'failed' }),
      { onDuty: true, touched: false, until: null, claims: [], returned: false });
    assert.deepEqual(await writer.adopt({ pr: 1, mergeSha: hex('c', 40) }), { onDuty: true, adopted: false, returned: [] });
    assert.deepEqual(await writer.returnSlot({ pr: 1 }), { onDuty: true, returned: false, claims: [] });
    assert.deepEqual(await writer.lifecycleReport({ prs: [] }), { onDuty: true, deployed: true, tracked: [] });
  });

  // The package still names these three old RPCs: scripts/ci/whimwren-control-workflow-sources.json is pinned byte-for-byte
  // by config/whimwren-rename-map.json (keep-ci-pinned-histories) and still spells them, so the coverage gate requires
  // this file to call them. The old-name shims stand (20261217000000, 20261218000000): the same writes the merge train
  // writer sends above, sent to the old names with the node's own token and the writer's own body shape
  // ({p_token_hash, p_input}), answer 200 and exactly what the new names answer.
  await t.test('merge train writer old-name shims (clued_work_* still answer)', async () => {
    const env = { CLUED_SUPABASE_URL: f.url, CLUED_SUPABASE_PUBLISHABLE_KEY: f.key, CLUED_CONTEXT_READ_TOKEN: f.node.token };
    const prRef = `${f.repository}#1`;
    const calls = [
      ['clued_work_merge_slot_touch_v1', 'whimwren_work_merge_slot_touch_v1', { scope: f.scope, pr_ref: prRef, head_sha: hex('c', 40), ci_state: 'failed' }],
      ['clued_work_claim_adopt_v1', 'whimwren_work_claim_adopt_v1', { scope: f.scope, pr_ref: prRef, merge_sha: hex('c', 40) }],
      ['clued_work_merge_slot_return_v1', 'whimwren_work_merge_slot_return_v1', { scope: f.scope, pr_ref: prRef }],
    ];
    for (const [oldName, newName, input] of calls) {
      const current = await cluedRpc(f.seams.fetch, env, null, newName, input);
      assert.equal(current.status, 200, `${newName}: ${JSON.stringify(current.body)}`);
      const shim = await cluedRpc(f.seams.fetch, env, null, oldName, input);
      assert.equal(shim.status, 200, `${oldName}: ${JSON.stringify(shim.body)}`);
      assert.deepEqual(shim.body, current.body);
    }
  });

  // B7 (task 3d4589fe): the node clients now call the new names (whimwren_work_verify_v1, whimwren_work_merge_slot_holders_v1,
  // whimwren_fleet_accept_notice_v1). The package still spells the three old names: the pinned history
  // scripts/ci/whimwren-control-workflow-sources.json, the merge train inventory (merge-train-v2-contract.mjs) and the release
  // probe text (release-migrations.mjs), so the coverage gate requires this file to call them. The old-name shims stand
  // (20261217000000): the same read sent to the old and the new name answers the same.
  await t.test('node read old-name shims (clued_work_verify_v1, holders, accept notice still answer)', async () => {
    const env = { CLUED_SUPABASE_URL: f.url, CLUED_SUPABASE_PUBLISHABLE_KEY: f.key, CLUED_CONTEXT_READ_TOKEN: f.node.token };
    const calls = [
      ['clued_work_verify_v1', 'whimwren_work_verify_v1',
        { action: 'execution_current', repository: f.repository, head_sha: hex('c', 40), target_branch: 'main' }],
      ['clued_work_merge_slot_holders_v1', 'whimwren_work_merge_slot_holders_v1', { scope: f.scope, repository: f.repository }],
    ];
    for (const [oldName, newName, input] of calls) {
      const current = await cluedRpc(f.seams.fetch, env, null, newName, input);
      const shim = await cluedRpc(f.seams.fetch, env, null, oldName, input);
      assert.equal(shim.status, current.status, `${oldName}: ${JSON.stringify(shim.body)}`);
      assert.deepEqual(shim.body, current.body);
    }
    const resource = acceptResourceOf({ repository: f.repository, version: 'g99', archiveSha256: hex('a', 64), requestSha256: hex('f', 64) });
    const readNotice = httpStatus({ supabaseUrl: f.url, publishableKey: f.key, fetchImpl: f.seams.fetch, rpc: ACCEPT_NOTICE_RPC });
    const readOldNotice = httpStatus({ supabaseUrl: f.url, publishableKey: f.key, fetchImpl: f.seams.fetch, rpc: 'clued_fleet_accept_notice_v1' });
    assert.deepEqual(await readOldNotice(resource), await readNotice(resource));
  });

  await t.test('merge slot holders (merge-slot-native holders)', async () => {
    const native = createMergeSlotNative({ config, fetchImpl: f.seams.fetch, nativeToken: f.node.token });
    assert.deepEqual(await native.holders(), { onDuty: true, holders: [] });
  });
});
