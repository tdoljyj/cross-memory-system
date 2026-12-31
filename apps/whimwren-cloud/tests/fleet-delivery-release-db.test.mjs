import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readTar, extractTar } from '../../../work/independent-ci-resident-v1/rollout/fleet/tar.mjs';
import { landMain } from '../../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing.mjs';
import { createMergeTrainNativeWriter } from '../../../scripts/ci/whimwren-merge-train-native.mjs';
import { qualifyDelivery } from '../../../scripts/ci/whimwren-fleet-accept.mjs';
import { acceptResourceOf, readAnswer } from '../../../work/independent-ci-resident-v1/rollout/fleet/accept-door.mjs';
import { fleetDeliveryPreflight } from '../../../work/independent-ci-resident-v1/rollout/fleet/delivery-preflight.mjs';
import { acceptanceBytes, acceptanceOf } from '../../../work/independent-ci-resident-v1/src/fleet-acceptance.mjs';
import { firstInstallCheck } from '../../../work/independent-ci-resident-v1/rollout/fleet/install.mjs';
import { seal } from '../../../work/independent-ci-resident-v1/rollout/fleet/publish.mjs';
import { missingMigrations, readbackSql, releaseRequirements } from '../../../work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs';
import { sha } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/fleet-fixtures.mjs';
import { deliveryHeartbeatFixture } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/delivery-heartbeat-fixture.mjs';
import { fixtureId as id, releaseAssets } from '../../../work/independent-ci-resident-v1/rollout/fleet/test/delivery-release-fixture.mjs';
import { acceptanceFromTarget, observationOf } from '../../../work/independent-ci-resident-v1/src/fleet-self-pull.mjs';
import { removeTestDirectory } from './cluster-cleanup.mjs';
import { schedulingFixture } from './ci-scheduling-stage1-fixture.mjs';
import { dbValue, installedSource, migrations, otherProject, owner, primary, project, repo, retired, revoked, scope, seedPreviousSchema, seedSealedPackage, standby, testDelivery } from './fleet-delivery-db-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';
import { installReleaseDoor, withRewrittenProbesReady } from './fleet-delivery-release-db-fixtures.mjs';

const receiptLookupMigration = '20261128170000_audit_receipt_object_lookup_idx.sql';

const REWRITTEN = ['delivery', 'previousInterfaceGate'];
const legacyReinstallMigration = '20261129172000_fleet_legacy_reinstall_route_v1.sql';

test('真实舰队资产和迁移贯通预检、接受、封存与节点入口', async t => {
  const db = await seedPreviousSchema(t);
  try {
    const { admin, anon, human, heartbeat } = db;
    let sqlNow = (await dbValue(admin, 'select statement_timestamp() v')).getTime();
    let pollNow = sqlNow;
    const observe = at => {
      sqlNow = Math.max(sqlNow, Date.parse(at));
      pollNow = Math.max(pollNow, sqlNow);
    };
    const sqlClock = () => sqlNow;
    const pollClock = () => pollNow;
    const w = await releaseAssets(t, sqlNow, 'g000026');
    const { tag, acceptanceName } = w;
    await heartbeat(primary);
    await heartbeat(standby);
    const operations = { project: 'fleet_delivery_registry_v1', open: 'fleet_accept_door_v1', confirm: 'fleet_delivery_seal_v1' };
    const migrationsSha256 = sha('fixture migration tree');
    let previous;
    const evidenceFor = ({ candidate, acceptanceSha256 }, overrides = {}) => ({
      migrationsSha256,
      previousInterfaceEvidence: { contract: 'whimwren.fleet-previous-interface.v1', status: 'PASS', candidate, previous,
        migrationsSha256, acceptanceSha256, checkedAt: sqlNow, workflowCommit: 'a'.repeat(40), runId: '1234', ...overrides },
    });
    const targetOf = node => dbValue(admin, 'select whimwren_private.fleet_node_target_v1($1,$2) v', [owner, node]);
    const assertCandidateNotTargeted = async () => {
      const target = await targetOf(primary);
      if (previous) assert.equal(target.acceptance_sha256, previous.acceptanceSha256);
      else assert.deepEqual(target, { status: 'pending_seal' });
    };
    const dbErrors = [];
    let afterProject, loseSealResponse = false, openError;
    const database = async (release, op, input) => {
      release.timeline.push(`sql:${op}`);
      let value;
      try { value = await dbValue(admin, `select whimwren_private.${operations[op]}($1) v`, [input]); }
      catch (error) { dbErrors.push(error); throw error; }
      if (op === 'project') {
        observe(value.observedAt);
        await afterProject?.(value);
      }
      return value;
    };
    const workflow = async (release, op, subject, details) => {
      const input = await release.input(op, details ?? undefined);
      assert.deepEqual(input.delivery.candidate, subject);
      if (op === 'confirm') {
        assert.equal(sha(w.asset(acceptanceName)), details.acceptanceSha256);
        await assertCandidateNotTargeted();
      }
      const result = await qualifyDelivery(input, (op, arg) => database(release, op, arg), sqlClock,
        { interfaceEvidence: op === 'confirm' ? evidenceFor(input.delivery) : undefined });
      if (op === 'confirm' && loseSealResponse) throw new Error('测试传输丢失封存响应');
      return result;
    };
    const readStatus = async (release, resource) => {
      if (release.takeOpen()) {
        try { await qualifyDelivery(await release.input('open'), (op, arg) => database(release, op, arg), sqlClock); }
        catch (error) { openError = error; throw error; }
      }
      const { v, observed_at } = (await anon.query(
        'select public.whimwren_fleet_accept_status_v1($1) v, statement_timestamp() observed_at', [resource])).rows[0];
      observe(observed_at.toISOString());
      return v;
    };
    const publish = async (openOnly = true, release = w) => {
      openError = undefined;
      // SQL 时间决定投影新鲜度，模拟等待只推进当次发布命令的轮询。
      observe((await dbValue(admin, 'select statement_timestamp() v')).toISOString());
      pollNow = sqlNow;
      try {
        return await seal({ request: release.prepared.request, ghCommand: release.ghCommand, index: release.index,
          now: sqlNow, openOnly, deadline: pollNow + 1_200_000,
          deps: { readStatus: resource => readStatus(release, resource), versionTags: release.versionTags,
            fleetWorkflow: (...args) => workflow(release, ...args), clock: pollClock,
            sleep: async ms => { if (openError) throw openError; pollNow += ms; } } });
      } catch (error) { throw openError ?? error; }
    };
    const trace = () => w.timeline.splice(0);
    const requests = () => dbValue(admin, "select count(*)::int v from whimwren_private.owner_requests_v1 where action='fleet.accept'");
    const refuseAtOpen = async (reason, { release = w, reads = ['sql:project', 'sql:project'] } = {}) => {
      const assetsBefore = release.assets();
      const indexBefore = await fs.readFile(release.index);
      const outputBefore = (await fs.readdir(release.out)).sort();
      await assert.rejects(publish(true, release), error => {
        // 53326f79：拒绝可以带 problems 明细行，第一行仍是 FLEET_DELIVERY_PREFLIGHT_REFUSED: <reason>。
        const [first] = String(error.message).split('\n');
        assert.equal(first, `FLEET_DELIVERY_PREFLIGHT_REFUSED: ${reason}`);
        if (reason === 'FLEET_REGISTRY_READ_FAILED') {
          assert.match(error.message, /42883|function_missing/, '缺迁移要带函数缺失的分类');
        }
        return true;
      });
      assert.deepEqual(release.timeline.splice(0), ['dispatch:open', ...reads], '开单运行在开门事务前按登记拒绝');
      assert.equal(await requests(), 0);
      assert.equal(await dbValue(admin, 'select count(*)::int v from whimwren_private.fleet_accepted_v1'), 0);
      assert.deepEqual(release.assets(), assetsBefore, '拒单不得写入或替换发布资产');
      assert.deepEqual(await fs.readFile(release.index), indexBefore);
      assert.deepEqual((await fs.readdir(release.out)).sort(), outputBefore);
    };
    await t.test('缺 20261127120000 时开单运行的只读投影即报缺迁移，尚未开门', async () => {
      await refuseAtOpen('FLEET_REGISTRY_READ_FAILED', { reads: ['sql:project'] });
      assert.equal(dbErrors.length, 1);
      assert.equal(dbErrors[0].code, '42883');
      assert.match(dbErrors[0].message, /function whimwren_private\.fleet_delivery_registry_v1\(.*\) does not exist/);
      dbErrors.length = 0;
    });
    await db.upgrade({ before: legacyReinstallMigration });
    await t.test('发布门通过 SQL 快照核对交付迁移和 legacy 重装接口', async () => {
      const root = new URL('../../../', import.meta.url);
      const plan = releaseRequirements(w.build.source.commit, file => readFileSync(new URL(file, root)));
      await admin.query(`create schema supabase_migrations;
        create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[])`);
      const record = async ({ file, name, version }) => {
        const sql = await fs.readFile(new URL(file, migrations), 'utf8');
        await admin.query('insert into supabase_migrations.schema_migrations values ($1, $2, array[$3])', [version, name, sql]);
      };
      const readSnapshot = async () => (await admin.query(readbackSql(plan)))[1].rows[0].jsonb_build_object;
      const legacyIndex = plan.findIndex(({ file }) => file === legacyReinstallMigration);
      assert.ok(legacyIndex >= 0, legacyReinstallMigration);
      for (const row of plan.slice(0, legacyIndex)) await record(row);
      const before = withRewrittenProbesReady(plan, legacyIndex, await readSnapshot(), REWRITTEN);
      assert.equal(before.interfaces.legacyReinstallRoute, false);
      assert.deepEqual(missingMigrations(plan, before), plan.slice(legacyIndex).map(row => row.file));

      await db.upgrade({ from: legacyReinstallMigration });
      for (const row of plan.slice(legacyIndex)) await record(row);
      const snapshot = await readSnapshot();
      assert.equal(snapshot.interfaces.pendingDelivery, true);
      assert.equal(snapshot.interfaces.deliveryRecipients, true);
      assert.equal(snapshot.interfaces.previousInterfaceGate, true);
      assert.equal(snapshot.interfaces.deliveryPeerRecipients, true);
      assert.equal(snapshot.interfaces.sealedSourceRule, true);
      assert.equal(snapshot.interfaces.legacyReinstallRoute, true);
      assert.equal(snapshot.interfaces.maintenanceStatusLiveTarget, true);
      assert.deepEqual(missingMigrations(plan, snapshot), []);
    });
    await t.test('发布端拒绝被替换的请求、tar、kit 和 Source', async () => {
      const requestName = `${tag}.acceptance-request.json`;
      const alteredSource = Buffer.from(JSON.stringify({ ...JSON.parse(w.asset(requestName)), ciSourceManifestSha256: sha('other Source') }));
      for (const [name, code] of [[requestName, 'FLEET_ACCEPT_REQUEST_SHA256_MISMATCH'],
        [`${tag}.tar`, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED'], [`${tag}.first-install-kit.json`, 'FLEET_DELIVERY_KIT_REFUSED']]) {
        await assert.rejects(w.input('open', { overrides: { [name]: Buffer.concat([w.asset(name), Buffer.from('\n')]) } }),
          new RegExp(code));
      }
      await assert.rejects(w.input('open', { requestSha256: sha(alteredSource), overrides: { [requestName]: alteredSource } }),
        /FLEET_DELIVERY_SOURCE_CHANGED/);
      assert.deepEqual(trace(), []);
      assert.equal(await requests(), 0);
    });
    const recordEvidence = (node, linuxSource, linuxConsistent, acl, version = 'g000024') => admin.query(`with report as (
        select n.node_id,n.user_id,n.version,n.binding_generation,l.heartbeat_sequence,l.last_heartbeat_at,
          jsonb_build_object('schemaVersion',2,'nodeId',n.node_id,'bindingGeneration',n.binding_generation,
            'packageVersion',$6::text,'upgradeOrdinal',1,'installReceiptSha256',$2::text,
            'windowsSourceSha256',l.reported_source_sha256,'linuxSourceSha256',$3::text,
            'brokerObservedAt',l.last_heartbeat_at,'linuxObservedAt',l.last_heartbeat_at,
            'upgraderSha256',null,'linuxToolSha256',null,'supervisorSourceSha256',null,'sourceRefsSha256',null,
            'brokerEvidenceSha256',$2::text,'linuxFactsSha256',$2::text,
            'linuxReady',true,'linuxConsistent',$4::boolean,'acl',$5::boolean,'connectionCarry',true,'operations',true,'processClearance',true) as evidence
        from whimwren_private.ci_nodes_v1 n join whimwren_private.ci_node_liveness_v1 l using (node_id,user_id) where n.node_id=$1
      ) insert into whimwren_private.fleet_node_delivery_evidence_v1
        (node_id,user_id,registration_version,binding_generation,heartbeat_sequence,observed_at,evidence_sha256,evidence)
        select node_id,user_id,version,binding_generation,heartbeat_sequence,last_heartbeat_at,
          encode(extensions.digest(evidence::text,'sha256'),'hex'), evidence from report
        where whimwren_private.fleet_delivery_evidence_ok_v1(evidence)`,
      [node, sha(`evidence for ${node}`), linuxSource, linuxConsistent, acl, version]);
    await t.test('登记 CAS 忽略过期心跳和混合 Source，拒绝并发登记变化', async () => {
      const input = await w.input('open');
      const candidate = input.delivery.candidate;
      const snapshot = () => dbValue(admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate]);
      const before = await snapshot();
      await heartbeat(standby, '16 minutes');
      assert.equal((await recordEvidence(standby, sha('other Linux Source'), false, true, null)).rowCount, 1);
      const after = await snapshot();
      assert.equal(before.snapshotToken, after.snapshotToken);
      assert.ok(after.nodes.every(node => !Object.hasOwn(node, 'heartbeatAt') && !Object.hasOwn(node, 'evidence')));
      await dbValue(admin, 'select whimwren_private.fleet_delivery_require_snapshot_v1($1,$2) v', [candidate, before.snapshotToken]);
      await heartbeat(standby);
      await admin.query('delete from whimwren_private.fleet_node_delivery_evidence_v1 where node_id=$1', [standby]);

      afterProject = async () => {
        afterProject = undefined;
        await admin.query('update whimwren_private.ci_nodes_v1 set version=version+1 where node_id=$1', [standby]);
      };
      await refuseAtOpen('FLEET_REGISTRY_CHANGED');
      await assert.rejects(dbValue(admin, 'select whimwren_private.fleet_delivery_require_snapshot_v1($1,$2) v', [candidate, before.snapshotToken]),
        /fleet_delivery_registry_changed/);
    });
    await t.test('SQL 投影的待重绑节点退出收件集，保留健康节点与原快照 CAS', async () => {
      await admin.query(`insert into whimwren_private.native_confirmation_tokens
        (user_id,action,subject_key,subject_version,native_choices,confirmation_view,view_digest,token_hash,auth_time,expires_at)
        select user_id,'ci_node_binding_rebind',node_id::text,version,'{}','{}',$2,$3,now(),now()+interval '10 minutes'
        from whimwren_private.ci_nodes_v1 where node_id=$1`, [standby, sha('rebind view'), sha('rebind confirmation fixture')]);
      try {
        const input = await w.input('open');
        const { candidate } = input.delivery;
        let projection;
        const result = await fleetDeliveryPreflight({ candidate, clock: sqlClock, readFleetRegistry: async () => {
          projection = await database(w, 'project', candidate);
          return projection;
        } });
        assert.equal(result.status, 'PASS');
        assert.deepEqual(result.nodes.map(row => row.id), [primary]);
        assert.deepEqual(result.excludedNodes.map(({ id, reason }) => [id, reason]), [[standby, 'FLEET_RECIPIENT_REBIND_PENDING']]);
        await dbValue(admin, 'select whimwren_private.fleet_delivery_require_snapshot_v1($1,$2) v', [candidate, projection.snapshotToken]);
        assert.deepEqual(trace(), ['sql:project', 'sql:project']);
        assert.equal(await requests(), 0);
      } finally {
        await admin.query("delete from whimwren_private.native_confirmation_tokens where user_id=$1 and action='ci_node_binding_rebind'", [owner]);
      }
    });
    afterProject = async projection => {
      afterProject = undefined;
      assert.equal(projection.scope, 'global');
      assert.deepEqual(projection.nodes.map(row => [row.id, row.state, row.bindingLive]), [
        [primary, 'pending', true], [standby, 'pending', true],
        [retired, 'retired', true], [revoked, 'revoked', false],
      ]);
    };
    assert.equal(await dbValue(admin, 'select project_id v from whimwren_private.ci_nodes_v1 where node_id=$1', [standby]), otherProject);
    const pending = await publish();
    assert.equal(pending.status, 'FLEET_ACCEPTANCE_WAITING_OWNER', '两台 pending 节点必须通过开单预检');
    assert.deepEqual(trace(), ['dispatch:open', 'sql:project', 'sql:project', 'sql:open'], 'seal 开单前不再自起 project');
    assert.equal(await requests(), 1);
    const approve = async requestId => {
      const issue = await dbValue(human, 'select public.whimwren_owner_grant_confirmation_issue_v1($1) v',
        [{ request_id: requestId, choice: 'once' }]);
      assert.equal(issue.status, 'issued', JSON.stringify(issue));
      const approval = await dbValue(human, 'select public.whimwren_owner_grant_v1($1) v',
        [{ confirmation_token: issue.confirmation_token, view_digest: issue.view_digest }]);
      assert.equal(approval.status, 'committed', JSON.stringify(approval));
    };
    await approve(new URL(pending.confirmUrl).pathname.split('/').at(-1));
    w.timeline.push('owner:approved');
    const observation = (node, fleetTarget) => ({ at: new Date(sqlNow).toISOString(), code: null, onDuty: node === primary, fleetTarget });
    const unsealed = await targetOf(primary);
    assert.deepEqual(unsealed, { status: 'pending_seal' });
    assert.equal(observationOf(observation(primary, unsealed), repo, sqlNow), null);

    const open = await w.input('open');
    const raw = await dbValue(anon, 'select public.whimwren_fleet_accept_status_v1($1) v', [open.resources[0]]);
    const { grantId, receiptId, acceptedAt } = readAnswer(raw, { resource: open.resources[0], requestSha256: w.prepared.requestSha256 });
    const bytes = acceptanceBytes(acceptanceOf(JSON.parse(await fs.readFile(w.prepared.request)), { decision: grantId, receipt: receiptId, acceptedAt }));
    const input = { ...open, delivery: { ...open.delivery, operation: 'confirm', acceptanceSha256: sha(bytes), grantId, receiptId, acceptedAt } };
    const directDatabase = async (op, arg) => {
      const result = await dbValue(admin, `select whimwren_private.${operations[op]}($1) v`, [arg]);
      if (op === 'project') observe(result.observedAt);
      return result;
    };
    await t.test('直接确认缺少上一包接口检查证据时不得封存', async () => {
      await admin.query('begin');
      try {
        await assert.rejects(qualifyDelivery(input, directDatabase, sqlClock), /fleet_previous_interface_evidence_required/);
      } finally { await admin.query('rollback'); }
      assert.deepEqual(await targetOf(primary), { status: 'pending_seal' });
    });

    // Seed the historical seal that existed before the new gate was deployed.
    const prior = { ...open.delivery.candidate, version: 'g000025', commit: 'b'.repeat(40),
      archiveSha256: sha('prior archive'), requestSha256: sha('prior request') };
    const priorRequest = await qualifyDelivery({ action: 'fleet.accept', resources: [acceptResourceOf(prior)],
      delivery: { operation: 'open', candidate: prior } }, directDatabase, sqlClock);
    await approve(priorRequest.request_id);
    previous = { ...prior, acceptanceSha256: sha('prior seal') };
    await admin.query(`update whimwren_private.fleet_accepted_v1
      set sealed_at=now(),acceptance_sha256=$1,source_commit=$2,source_sha256=$3 where version='g000025'`,
    [previous.acceptanceSha256, prior.commit, prior.sourceSha256]);
    await t.test('数据库拒绝候选、迁移或最新上一封存包不符的证据', async () => {
      const otherCandidate = evidenceFor({ ...input.delivery, candidate: { ...input.delivery.candidate, commit: 'c'.repeat(40) } });
      const correct = evidenceFor(input.delivery);
      const otherPredecessor = evidenceFor(input.delivery, { previous: { ...previous, requestSha256: sha('other request') } });
      for (const [evidence, error] of [[otherCandidate, /evidence_mismatch/],
        [{ ...correct, migrationsSha256: sha('other migrations') }, /evidence_mismatch/],
        [otherPredecessor, /predecessor_changed/]]) {
        await assert.rejects(qualifyDelivery(input, directDatabase, sqlClock, { interfaceEvidence: evidence }), error);
        await assertCandidateNotTargeted();
      }
    });

    await heartbeat(standby, '16 minutes');
    loseSealResponse = true;
    await assert.rejects(publish(false), { code: 'FLEET_DELIVERY_SEAL_NOT_CONFIRMED' });
    assert.deepEqual(trace(), ['owner:approved', 'upload:acceptance', 'read:acceptance',
      'sql:project', 'sql:project', 'sql:confirm'], 'seal 挂接受文件前不再自起 project');
    const sealed = await publish(false);
    assert.equal(sealed.status, 'FLEET_ACCEPTANCE_SEALED');
    assert.deepEqual(trace(), [], '回读同一封存后不重复开单、上传或封存');
    assert.equal(await requests(), 2);
    assert.deepEqual(await fs.readFile(sealed.acceptance), w.asset(acceptanceName));
    assert.deepEqual(dbErrors, []);
    const persisted = await dbValue(admin, 'select previous_interface_evidence v from whimwren_private.fleet_accepted_v1 where grant_id=$1', [grantId]);
    assert.equal(persisted.status, 'PASS');
    assert.equal(persisted.candidate.commit, input.delivery.candidate.commit);
    assert.equal(persisted.previous.commit, previous.commit);
    assert.equal(persisted.migrationsSha256, migrationsSha256);

    for (const node of [primary, standby]) {
      const target = await targetOf(node);
      assert.equal(target.acceptance_sha256, sha(w.asset(acceptanceName)));
      assert.deepEqual(target.other_sources, [installedSource], '同伴投影必须包含另一项目中已登记的 pending 节点');
      assert.ok(observationOf(observation(node, target), repo, sqlNow));
      const request = await fs.readFile(w.prepared.request);
      const acceptance = acceptanceFromTarget(target, request);
      assert.deepEqual(acceptance, JSON.parse(w.asset(acceptanceName)));
      assert.throws(() => acceptanceFromTarget({ ...target, acceptance_sha256: sha('other seal') }, request),
        { code: 'FLEET_ACCEPTANCE_SEAL_MISMATCH' });
      const checked = await firstInstallCheck({ artifactPath: w.build.tar, artifactSha256: target.archive_sha256, acceptance, from: w.out, now: sqlNow });
      assert.equal(checked.status, 'FIRST_INSTALL_INPUTS_ACCEPTED');
      assert.equal(checked.kitSha256, w.prepared.firstInstallKitSha256);
    }
    await t.test('静默的 pending 同伴只在正式收件范围内阻塞当班', async () => {
      const { delivery: { candidate } } = await w.input('open');
      const recipient = async () => {
        const snapshot = await dbValue(admin, 'select whimwren_private.fleet_delivery_registry_v1($1) v', [candidate]);
        return snapshot.nodes.find(row => row.id === standby);
      };
      await heartbeat(standby, '21 minutes');
      assert.deepEqual((await targetOf(primary)).other_sources, [null]);
      await admin.query(`insert into whimwren_private.native_confirmation_tokens
        (user_id,action,subject_key,subject_version,native_choices,confirmation_view,view_digest,token_hash,auth_time,expires_at)
        select user_id,'ci_node_binding_rebind',node_id::text,version,'{}','{}',$2,$3,now(),now()+interval '10 minutes'
        from whimwren_private.ci_nodes_v1 where node_id=$1`, [standby, sha('silent peer view'), sha('silent peer token')]);
      assert.deepEqual((await targetOf(primary)).other_sources, [], '排除待重绑同伴');
      assert.equal((await recipient()).recipientExclusion, 'FLEET_RECIPIENT_REBIND_PENDING');
      await admin.query("delete from whimwren_private.native_confirmation_tokens where user_id=$1 and action='ci_node_binding_rebind'", [owner]);
      assert.deepEqual((await targetOf(primary)).other_sources, [null], '复归同一收件集后保留现场健康检查');
      await admin.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1', [id(12)]);
      assert.deepEqual((await targetOf(primary)).other_sources, [], '排除 Binding 失效的同伴');
      assert.equal((await recipient()).recipientExclusion, 'FLEET_RECIPIENT_BINDING_NOT_LIVE');
    });
  } finally { await db.close(); }
});

test('真实续期 RPC 在封存规则生效前仍给 legacy 节点返回重装目标', async t => {
  const db = await schedulingFixture();
  t.after(db.close);
  const { admin, gateway, user, project } = db;
  const name = 'legacy-reinstall-probe';
  const issue = await db.native('whimwren_headless_binding_confirmation_issue_v1', {
    label: name, days: 30,
    selected: [{ resource_kind: 'scope', resource_id: `project:${project}`, environment: 'canonical', actions: ['read'] }],
  });
  assert.equal(issue.status, 'issued', issue.error_code);
  const binding = db.committed(await db.native('whimwren_headless_binding_issue_v1', {
    confirmation_token: issue.confirmation_token, view_digest: issue.view_digest,
  }));
  const { node_id: node } = db.committed(await db.native('whimwren_ci_node_registration_v1', {
    ...db.registration(), binding_id: binding.binding_id, name,
  }));
  await db.approve(node);
  await db.live(node);
  await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$2 where node_id=$1', [node, installedSource]);
  await installReleaseDoor(db);
  const previous = await seedSealedPackage(db, 32, sha('previous sealed Source'));
  const current = await seedSealedPackage(db, 33, sha('current sealed Source'));
  await admin.query(`insert into whimwren_private.fleet_maintenance_v1
    (node_id,user_id,binding_generation,operation_id,grant_id,state,method,owner_repair_required)
    select node_id,user_id,binding_generation,$2,$3,'delisted','reinstall',false
    from whimwren_private.ci_nodes_v1 where node_id=$1`, [node, id(91), previous.grantId]);
  assert.equal(await dbValue(admin, 'select whimwren_private.fleet_sealed_rule_active_v1($1) v', [user]), false);
  const fingerprint = await dbValue(admin, 'select identity_fingerprint v from whimwren_private.ci_nodes_v1 where node_id=$1', [node]);

  await setWorkerGatewayCaller(gateway);
  const response = await dbValue(gateway, `select public.whimwren_ci_connection_renew_v1(
    $1::jsonb || jsonb_build_object('issued_at', to_char(statement_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  ) v`, [{
    contract: 'whimwren.ci-connection-renew/1', kind: 'ci', project_id: project, node_id: node,
    identity_fingerprint: fingerprint, old_binding_id: binding.binding_id, old_token_hash: sha(binding.token),
    generation: 1, new_token_hash: null,
  }]);
  assert.equal(response.status, 'ok', response.error_code);
  assert.ok(response.fleet_update?.holder_package, '真实续期响应缺少 fleet_update.holder_package');
  assert.equal(response.fleet_update.grant_id, current.grantId);
  assert.equal(response.fleet_update.holder_package.classification, 'legacy');
  assert.equal(response.fleet_update.holder_package.maintenance, 'delisted');
  assert.equal(response.fleet_update.reinstall_eligible, true);
  assert.equal(response.fleet_target, null);
});

test('预检回放证据落表后按键封存：40 分钟前的证据能封，上一封存包变了照拒', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin } = db;
    const predecessorOf = grantId => dbValue(admin, `select jsonb_build_object('repository',repository,'version',version,
      'commit',source_commit,'archiveSha256',archive_sha256,'requestSha256',request_sha256,'acceptanceSha256',acceptance_sha256) v
      from whimwren_private.fleet_accepted_v1 where grant_id=$1`, [grantId]);
    const migrationsSha256 = sha('recorded migration tree');
    // The replay ran 40 minutes before the seal, by the database's own clock.
    const checkedAt = (await dbValue(admin, "select clock_timestamp()-interval '40 minutes' v")).getTime();
    const record = (candidate, previous, overrides = {}) => dbValue(admin, 'select whimwren_private.fleet_previous_interface_record_v1($1) v', [{
      contract: 'whimwren.fleet-previous-interface.v1', status: 'PASS', candidate: { repository: repo, commit: candidate.commit },
      previous, migrationsSha256, workflowCommit: candidate.commit, runId: '4321', checkedAt, ...overrides }]);
    const accepted = generation => seedSealedPackage(db, generation, sha(`Source ${generation}`), {},
      async (input, registry, sealInput) => ({ input, registry, sealInput }));
    const sealByKey = async ({ input, registry, sealInput }, fields = {}) =>
      sealInput({ ...input, snapshotToken: (await registry()).snapshotToken, migrationsSha256, ...fields });
    const first = await seedSealedPackage(db, 32, sha('Source 32'));
    const previous = await predecessorOf(first.grantId);
    const current = await accepted(33);
    await assert.rejects(sealByKey(current), /fleet_previous_interface_evidence_required/, '没有落表证据不得封存');
    await assert.rejects(record(current.input.candidate, { ...previous, acceptanceSha256: sha('other seal') }),
      /fleet_previous_interface_predecessor_changed/, '写入时上一封存包不符即拒');
    await assert.rejects(record(current.input.candidate, previous, { workflowCommit: 'f'.repeat(40) }),
      /fleet_previous_interface_evidence_mismatch/, '回放必须在候选提交本身运行');
    assert.equal((await record(current.input.candidate, previous)).status, 'recorded');
    await assert.rejects(sealByKey(current, { migrationsSha256: sha('other migration tree') }),
      /fleet_previous_interface_evidence_required/, '迁移摘要不符查不到证据');
    const sealed = await sealByKey(current);
    assert.equal(sealed.status, 'sealed', '40 分钟前落表的证据仍可封存');
    const persisted = await dbValue(admin, 'select previous_interface_evidence v from whimwren_private.fleet_accepted_v1 where grant_id=$1',
      [current.input.grantId]);
    assert.deepEqual([persisted.candidate.commit, persisted.previous.commit, persisted.migrationsSha256, persisted.runId],
      [current.input.candidate.commit, previous.commit, migrationsSha256, '4321']);

    const next = await accepted(34);
    assert.equal((await record(next.input.candidate, await predecessorOf(current.input.grantId))).status, 'recorded');
    await seedSealedPackage(db, 35, sha('Source 35'));
    await assert.rejects(sealByKey(next), /fleet_previous_interface_predecessor_changed/, '落表后上一封存包变了照拒');
    assert.equal(await dbValue(admin, 'select sealed_at v from whimwren_private.fleet_accepted_v1 where grant_id=$1', [next.input.grantId]), null);
  } finally { await db.close(); }
});

test('旧 Grant 摘牌的 legacy 节点可走当前封存包的 Broker 重装', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin } = db;
    const previous = await seedSealedPackage(db, 32, sha('previous sealed Source'));
    const current = await seedSealedPackage(db, 33, sha('current sealed Source'));
    const operation = id(90);
    await admin.query(`insert into whimwren_private.fleet_maintenance_v1
      (node_id,user_id,binding_generation,operation_id,grant_id,state,method,owner_repair_required)
      select node_id,user_id,binding_generation,$2,$3,'delisted','reinstall',false
      from whimwren_private.ci_nodes_v1 where node_id=$1`, [primary, operation, previous.grantId]);
    const holder = await dbValue(admin, 'select whimwren_private.fleet_node_package_v1($1,$2) v', [owner, primary]);
    assert.equal(holder.classification, 'legacy');
    assert.equal(holder.maintenance, 'delisted');
    assert.equal(await dbValue(admin, `select grant_id v from whimwren_private.fleet_seals_v1($1)
      where classification='current'`, [owner]), current.grantId);

    const probe = () => dbValue(admin, 'select whimwren_private.fleet_probe_targets_v1($1,$2) v', [owner, primary]);
    await t.test('封存目标出现在 fleet_update，附节点状态且不开放原地升级', async () => {
      const view = await probe();
      assert.ok(view.fleet_update, 'legacy 节点缺少 fleet_update');
      assert.equal(view.fleet_update.grant_id, current.grantId);
      assert.deepEqual(view.fleet_update.holder_package, holder);
      assert.equal(typeof view.fleet_update.has_other_healthy, 'boolean');
      assert.equal(view.fleet_update.operation_id, operation);
      assert.equal(view.fleet_update.install_ready, false);
      assert.equal(view.fleet_update.reinstall_busy, false);
      assert.equal(view.fleet_target, null);
    });
    await t.test('旧 Grant 摘牌可重装，Owner 修复仍阻断', async () => {
      const eligible = () => dbValue(admin, `select whimwren_private.fleet_reinstall_eligible_v1(m,$2) v
        from whimwren_private.fleet_maintenance_v1 m where node_id=$1`, [primary, current.grantId]);
      assert.equal(await eligible(), true);
      assert.equal((await probe()).fleet_update.reinstall_eligible, true);
      await admin.query('update whimwren_private.fleet_maintenance_v1 set owner_repair_required=true where node_id=$1', [primary]);
      assert.equal(await eligible(), false);
      assert.equal((await probe()).fleet_update.reinstall_eligible, false);
    });
    await t.test('原地摘牌对象已不是当前目标即过时，可重装；当前目标的原地摘牌仍不可', async () => {
      const eligible = () => dbValue(admin, `select whimwren_private.fleet_reinstall_eligible_v1(m,$2) v
        from whimwren_private.fleet_maintenance_v1 m where node_id=$1`, [primary, current.grantId]);
      await admin.query(`update whimwren_private.fleet_maintenance_v1
        set method='in_place', owner_repair_required=false, grant_id=$2 where node_id=$1`, [primary, previous.grantId]);
      assert.equal(await eligible(), true, '对象已不是当前目标的原地摘牌行是过时的，可重装');
      assert.equal((await probe()).fleet_update.reinstall_eligible, true, '探询同样把过时的原地摘牌行判为可重装');
      await admin.query('update whimwren_private.fleet_maintenance_v1 set grant_id=$2 where node_id=$1', [primary, current.grantId]);
      assert.equal(await eligible(), false, '当前目标的原地摘牌行仍不可重装');
      await admin.query('update whimwren_private.fleet_maintenance_v1 set grant_id=$2, owner_repair_required=true where node_id=$1',
        [primary, previous.grantId]);
      assert.equal(await eligible(), false, 'Owner 修复要求仍阻断');
      await admin.query(`update whimwren_private.fleet_maintenance_v1
        set method='reinstall', grant_id=$2, owner_repair_required=false where node_id=$1`, [primary, previous.grantId]);
    });
    // R6 (f39cdbc7): the reinstall check reads the fleet target and duty from the server on the spot, not from the Broker cache.
    await t.test('status 回包当场带 fleet_target（同 fleet_update）与 on_duty（同续期当班判定）', async () => {
      const node = await dbValue(admin, 'select to_jsonb(n) v from whimwren_private.ci_nodes_v1 n where node_id=$1', [primary]);
      const status = await dbValue(admin, 'select whimwren_private.fleet_maintenance_request_v1($1,null,$2) v', [owner,
        { action: 'status', scope: 'global', node_id: primary, binding_generation: node.binding_generation }]);
      assert.equal(status.status, 'ok');
      assert.ok(Object.hasOwn(status, 'fleet_target'), 'status 回包缺 fleet_target');
      assert.deepEqual(status.fleet_target, (await probe()).fleet_update);
      assert.equal(typeof status.on_duty, 'boolean', 'status 回包缺 on_duty');
      assert.equal(status.on_duty, await dbValue(admin, `select exists(select 1 from whimwren_private.ci_duty_holder_v1($1,$2) h
        where h.node_id=$3 and h.binding_id=$4) v`, [owner, node.project_id, primary, node.binding_id]));
    });
  } finally { await db.close(); }
});

test('封存前同源兜底，封存后正常交班只给当前包，旧包能故障接班', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin } = db;
    const currentSource = sha('new sealed fleet Source');
    await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1 where node_id=$2',
      [currentSource, standby]);
    const handover = binding => admin.query('select whimwren_private.ci_admission_target_require_v1($1,$2)', [owner, binding]);
    await assert.rejects(handover(id(12)), /ci_admission_target_source_not_accepted/);
    await seedSealedPackage(db, 25, installedSource);
    const current = await seedSealedPackage(db, 26, currentSource);
    await admin.query('begin');
    try {
      await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1 where node_id=$2',
        [sha('out of set on holder'), primary]);
      assert.equal((await dbValue(admin,'select whimwren_private.fleet_execution_view_v1($1,$2) v',[owner,id(11)])).nodes,null);
      await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=null where node_id=$1',[primary]);
      assert.equal((await dbValue(admin,'select whimwren_private.fleet_execution_view_v1($1,$2) v',[owner,id(11)])).holder_package.refusal,
        'ci_admission_target_source_unknown');
    } finally { await admin.query('rollback'); }
    await handover(id(12));
    await assert.rejects(handover(id(11)), /ci_admission_target_source_not_accepted/);
    assert.equal(await dbValue(admin,
      "select whimwren_private.fleet_source_reason_v1($1,$2,'failover') v", [owner, primary]), null);
    const classification = node => dbValue(admin, 'select whimwren_private.fleet_node_package_v1($1,$2) v', [owner, node]);
    const maintenance = (client, node, args, proof = null) => {
      const input = { node_id: node, binding_generation: 1, grant_id: current.grantId, scope: 'global', ...args };
      return proof ? dbValue(client, 'select public.whimwren_work_verify_v1($1,$2) v',
        [proof, { ...input, action: 'fleet_maintenance', command: args.action }]) :
        dbValue(client, 'select public.whimwren_fleet_maintenance_v1($1) v', [input]);
    };
    const request = (i, method = 'reinstall') => ({ action: 'delist', operation_id: id(i), method });
    const tick = () => dbValue(admin, 'select whimwren_private.ci_admission_failover_owner_v1($1) v', [owner]);
    const housekeep = () => admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [owner]);
    const status = () => dbValue(admin, 'select whimwren_private.fleet_execution_view_v1($1,$2) v', [owner, id(11)]);
    assert.equal((await status()).nodes.length, 1, '旧列车只比较通过验证的真实当班');
    assert.equal((await status()).fleet_nodes.length, 2);
    await assert.rejects(maintenance(db.anon, primary, request(54), sha('fixture-standby')), /fleet_maintenance_identity_refused/);
    await assert.rejects(handover(id(11)), /source_not_accepted/);
    await assert.rejects(dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v',
      [sha('fixture-primary'), { action: 'ci_node_heartbeat', state: 'NORMAL', mode: 'ACTIVE',
        service_running: true, delisted: true }]), /work_claim_ci_command_invalid/);
    assert.equal((await classification(primary)).maintenance, 'available');

    await admin.query(`insert into whimwren_private.ci_failover_members_v1 values
      ($1,$2,1,now()-interval '1 hour',$4),($1,$3,2,now()-interval '1 hour',$4)`,
    [owner, id(11), id(12), current.receiptId]);
    await admin.query(`insert into whimwren_private.ci_failover_settings_v1 values
      ($1,true,now()-interval '1 hour',1,now(),$2)`, [owner, current.receiptId]);
    await admin.query("update whimwren_private.ci_node_liveness_v1 set reported_probe='not-held' where node_id=$1", [standby]);
    // Task 53326f79 PR-C: the node queue view (ci_queue_report) is gone; a node is idle only when its delivery evidence says
    // runtime.idle (whimwren_private.fleet_idle_v1). The old-batch-in-flight case is the same node reporting idle=false.
    const runtimeIdle = (node, idle) => admin.query(`insert into whimwren_private.fleet_node_delivery_evidence_v1
        (node_id,user_id,registration_version,binding_generation,heartbeat_sequence,observed_at,evidence_sha256,evidence,runtime)
      select n.node_id,n.user_id,n.version,n.binding_generation,l.heartbeat_sequence,l.last_heartbeat_at,$2,'{}'::jsonb,$3::jsonb
      from whimwren_private.ci_nodes_v1 n join whimwren_private.ci_node_liveness_v1 l using(node_id,user_id) where n.node_id=$1
      on conflict (node_id) do update set runtime=excluded.runtime,heartbeat_sequence=excluded.heartbeat_sequence,
        observed_at=excluded.observed_at,registration_version=excluded.registration_version,
        binding_generation=excluded.binding_generation`, [node, sha(`runtime ${node}`), JSON.stringify({ idle })]);
    for (const node of [primary, standby]) await runtimeIdle(node, true);
    await runtimeIdle(primary, false);
    assert.equal((await tick()).outcome, 'holder_alive', '在途旧批先收口');
    await runtimeIdle(primary, true);
    await housekeep();
    const alerts = kind => dbValue(admin, `select count(*)::int v from public.whimwren_audit_receipts
      where user_id=$1 and metadata->>'receipt_kind'=$2`, [owner,kind]);
    assert.equal(await alerts('FLEET_MIXED_TIMEOUT'), 0);
    await admin.query("update whimwren_private.fleet_mixed_v1 set since_at=now()-interval '12 hours' where user_id=$1",[owner]);
    await housekeep();
    await housekeep();
    assert.equal(await alerts('FLEET_MIXED_TIMEOUT'), 1);
    const promoted = await tick();
    assert.equal(promoted.outcome, 'fleet_promoted', JSON.stringify(promoted));
    assert.equal((await classification(primary)).maintenance, 'reserve');
    await assert.rejects(handover(id(11)), /in_maintenance/);
    await assert.rejects(admin.query('select whimwren_private.ci_job_lease_next_v1($1,$2,$3)', [owner, project, primary]), /IN_MAINTENANCE/);
    await admin.query(`update whimwren_private.binding_roles_v1 set effective_at=granted_at
      where user_id=$1 and binding_id=$2 and revoked_at is null`, [owner, id(12)]);
    await admin.query(`update whimwren_private.ci_node_liveness_v1 set reported_mode=case when node_id=$1 then 'STANDBY' else 'ACTIVE' end,
      reported_probe=case when node_id=$1 then 'not-held' else 'held' end where user_id=$2`, [primary, owner]);
    assert.equal(await dbValue(admin,"select whimwren_private.fleet_node_fault_v1('TRAIN_LANDING_CHECK_FAILED') v"),false);
    assert.equal((await classification(standby)).maintenance, 'available', 'PR 自身测试红不算节点故障');
    await housekeep();
    assert.equal((await classification(primary)).maintenance, 'reserve', '只跑作业不能清理后备');

    assert.equal(await dbValue(admin,'select count(*)::int v from whimwren_private.fleet_mixed_v1 where user_id=$1',[owner]),0);
    await admin.query('begin');
    try {
      const at = (await dbValue(admin,'select clock_timestamp() v')).toISOString();
      await dbValue(admin,'select public.whimwren_work_verify_v1($1,$2) v',[sha('fixture-standby'), {
        action: 'ci_node_heartbeat',scope: 'global',state: 'NORMAL',mode: 'ACTIVE',probe: 'held',service_running:true,
        ci_source_manifest_sha256:currentSource,snapshot_age_seconds:0,fleet_delivery:testDelivery(standby,currentSource,26,at),
        fleet_runtime:{idle:true,selfcheckAt:at} }]);
      await admin.query("update whimwren_private.fleet_maintenance_v1 set started_at=now()-interval '11 hours 59 minutes' where node_id=$1",[primary]);
      await housekeep();
      assert.equal((await classification(primary)).maintenance,'reserve');
      await admin.query("update whimwren_private.fleet_maintenance_v1 set started_at=now()-interval '12 hours' where node_id=$1",[primary]);
      await housekeep();
      assert.equal((await classification(primary)).maintenance,'delisted','12 小时无活，用本代新当班的新鲜健康自检收口');
    } finally { await admin.query('rollback'); }
    await db.anon.query('begin');
    try {
      const writer = createMergeTrainNativeWriter({ repository: repo, scope: 'global', nativeToken: 'fixture-standby',
        supabaseUrl: 'https://fixture.invalid', publishableKey: 'pk-fixture', fetchImpl: async (_url, options) => {
          const { p_input, p_token_hash } = JSON.parse(options.body);
          const v = await dbValue(db.anon, 'select public.whimwren_work_verify_v1($1,$2) v', [p_token_hash, p_input]);
          return Response.json(v);
        } });
      const status = await writer.nodesStatus();
      assert.equal(status.holderPackage.grantId, current.grantId);
      const base = 'a'.repeat(40), next = 'b'.repeat(40);
      let main = base;
      const intent = { grant_id: current.grantId, source: currentSource, effect_key: sha('node landing'), base_sha: base, test_sha: next };
      assert.equal((await writer.fleetLanding({ ...intent, command: 'begin', main_sha: main })).authorized, true);
      const reserve = () => maintenance(db.anon, primary, { action: 'status' }, sha('fixture-primary'));
      assert.equal((await reserve()).state, 'reserve', '发送授权和检查通过都不能清理后备');
      assert.equal((await reserve()).reinstall_eligible, false);
      const result = await landMain({ baseSha: base, testSha: next, readMain: async () => main,
        port: { fastForwardMain: async tip => { assert.equal(main, base); main = tip; return { status: 200, sha: tip }; } } });
      assert.deepEqual(result, { state: 'landed', mainSha: next, sent: true });
      assert.equal((await writer.fleetLanding({ ...intent, command: 'settle', main_sha: result.mainSha })).settled, true);
      assert.equal((await reserve()).state, 'delisted');
      assert.equal((await reserve()).reinstall_eligible, true, '接班确认释放的摘牌可进入清洁重装');
      const reinstall = await maintenance(db.anon, primary, request(89), sha('fixture-primary'));
      assert.equal(reinstall.operation_id, id(89));
      assert.equal((await reserve()).reinstall_eligible, true, '重装资格提示仍由实际摘牌入口复核');
      // 重装不分代：已为同一目标摘牌的节点换一个操作再摘牌不算冲突（同代重装也是删干净再装）。
      assert.equal((await maintenance(db.anon, primary, request(90), sha('fixture-primary'))).operation_id, id(90));
    } finally { await db.anon.query('rollback'); }
    await admin.query(`update whimwren_private.ci_node_liveness_v1 set reported_state='HALTED',readable_state='HALTED',readable_at=last_heartbeat_at,
      halted_since=now()-interval '6 minutes' where node_id=$1`, [standby]);
    const fallback = await tick();
    assert.equal(fallback.outcome, 'handed_over', JSON.stringify(fallback));
    assert.equal(fallback.target, id(11));
    assert.equal((await classification(primary)).maintenance, 'available');
    assert.equal((await classification(standby)).maintenance, 'repair');
    assert.ok(await dbValue(admin, 'select promotion_paused_at v from whimwren_private.fleet_accepted_v1 where grant_id=$1', [current.grantId]));
    await db.heartbeat(standby);
    await housekeep();
    assert.equal((await classification(standby)).maintenance, 'repair');
    assert.equal((await maintenance(db.human, primary, { action: 'status' })).has_other_healthy, false);
    await assert.rejects(maintenance(db.human, primary, request(55)), /last_node/);
    await assert.rejects(maintenance(db.human, primary, request(56, 'in_place')), /in_place_capability_unverified/);
    const at = (await dbValue(admin,'select clock_timestamp() v')).toISOString();
    const delivery = { ...testDelivery(primary,installedSource,25,at), upgraderSha256: sha('upgrader'), linuxToolSha256: sha('linux tool') };
    await dbValue(db.anon,'select public.whimwren_work_verify_v1($1,$2) v',[sha('fixture-primary'), {
      action:'ci_node_heartbeat',scope:'global',state:'NORMAL',mode:'STANDBY',probe:'not-held',service_running:true,
      snapshot_age_seconds:0,ci_source_manifest_sha256:installedSource,fleet_delivery:delivery }]);
    const solo = await maintenance(db.anon, primary, request(56, 'in_place'), sha('fixture-primary'));
    assert.equal(solo.state,'delisted');
    assert.equal((await maintenance(db.human, primary, request(56, 'in_place'))).receipt_id,solo.receipt_id);
    const repairStart = await maintenance(db.human, primary, {action: 'verify_started', operation_id: id(56)});
    assert.equal(repairStart.state, 'delisted');
    await admin.query("update whimwren_private.fleet_maintenance_v1 set verify_started_at=now()-interval '45 minutes' where node_id=$1",[primary]);
    await housekeep();
    assert.equal(await alerts('FLEET_VERIFY_TIMEOUT'), 1);
    assert.equal(await alerts('FLEET_MAINTENANCE_TIMEOUT'), 0);
    await admin.query("update whimwren_private.fleet_maintenance_v1 set started_at=now()-interval '24 hours' where node_id=$1",[primary]);
    await housekeep();
    await housekeep();
    assert.equal(await alerts('FLEET_MAINTENANCE_TIMEOUT'), 1);

    const revoke = () => dbValue(db.human, 'select public.whimwren_owner_grant_revoke_v1($1) v',
      [{ grant_id: current.grantId, acceptance_sha256: current.acceptanceSha256 }]);
    const grants = await dbValue(db.human,'select public.whimwren_owner_grants_list_v1($1) v',[{}]);
    assert.match(grants.sealed_packages.find(pkg => pkg.classification==='current').after_revoke_version,/没有可确认的当班节点/);
    const rollback = await revoke();
    assert.equal(rollback.current_package.version,'g000025');
    assert.deepEqual((await revoke()).current_package,rollback.current_package);
    assert.equal((await revoke()).receipt_id, rollback.receipt_id);
    assert.equal((await classification(primary)).classification, 'current');
    // 在独立子场景中让维护已结束的节点申请普通交班，验证回滚后的准入。
    await admin.query('begin');
    try {
      await admin.query("update whimwren_private.fleet_maintenance_v1 set state='returned' where node_id=$1",[primary]);
      await handover(id(11));
    } finally { await admin.query('rollback'); }
    assert.equal((await classification(standby)).classification, 'revoked');
    const prior = await dbValue(admin,'select whimwren_private.fleet_node_target_v1($1,$2) v',[owner,primary]);
    assert.equal(prior.version,'g000025');
    await dbValue(db.human,'select public.whimwren_owner_grant_revoke_v1($1) v',
      [{grant_id: prior.grant_id, acceptance_sha256: prior.acceptance_sha256}]);
    assert.equal((await classification(primary)).classification,'legacy');
    assert.equal((await classification(primary)).revoked,true);
    assert.equal(await dbValue(admin,'select whimwren_private.fleet_node_target_v1($1,$2) v',[owner,primary]),null);

  } finally { await db.close(); }
});

test('摘牌回执查询在大租户历史中使用三键索引，并保留摘牌和撤销重放语义', async t => {
  const db = await seedPreviousSchema(t);
  const { admin, anon, human } = db;
  try {
    await db.upgrade({ before: receiptLookupMigration });
    const pkg = await seedSealedPackage(db, 25, installedSource);
    const historicalOp = id(611), newOp = id(612), returnedOp = id(613), otherOwner = id(614);
    const latestRevoke = id(615), earlierRevoke = id(616), returnedReceipt = id(617);
    await admin.query('insert into auth.users(id,email) values($1,$2)', [otherOwner, 'other-fleet@example.invalid']);
    await admin.query(`insert into public.whimwren_audit_receipts
      (user_id, context_key, operation, object_type, object_id, metadata, created_at)
      select $1, case n%3 when 0 then 'global' when 1 then $2 else $3 end,
        'fixture_background', 'fixture', md5(n::text)::uuid::text,
        jsonb_build_object('batch', n, 'detail', repeat(md5(n::text), 8)),
        timestamptz '2026-11-27 00:00:00+00' - n * interval '1 second'
      from generate_series(1, 78000) as g(n)`, [owner, scope, `project:${otherProject}`]);
    await admin.query(`insert into public.whimwren_audit_receipts
      (id, user_id, context_key, operation, object_type, object_id, metadata, created_at) values
      (gen_random_uuid(), $1, $2, 'fleet_delist', 'ci_node', $3, jsonb_build_object('operation_id', $4::text), '2026-11-27 01:00+00'),
      ($5, $1, $2, 'fleet_delist', 'ci_node', $3, jsonb_build_object('operation_id', $6::text), '2026-11-27 02:00+00'),
      (gen_random_uuid(), $1, $2, 'fleet_delist', 'ci_node', $7, jsonb_build_object('operation_id', $8::text), '2026-11-27 03:00+00'),
      (gen_random_uuid(), $1, $2, 'fleet_verify_started', 'ci_node', $3, jsonb_build_object('operation_id', $8::text), '2026-11-27 03:00+00'),
      (gen_random_uuid(), $9, $2, 'fleet_delist', 'ci_node', $3, jsonb_build_object('operation_id', $8::text), '2026-11-27 03:00+00'),
      ($10, $1, 'global', 'owner_grant_revoke', 'owner_grant', $12, '{}', '2026-11-27 05:00+00'),
      ($11, $1, 'global', 'owner_grant_revoke', 'owner_grant', $12, '{}', '2026-11-27 04:00+00'),
      (gen_random_uuid(), $9, 'global', 'owner_grant_revoke', 'owner_grant', $12, '{}', '2026-11-27 06:00+00')`,
    [owner, scope, standby, historicalOp, returnedReceipt, returnedOp, primary, newOp, otherOwner,
      latestRevoke, earlierRevoke, pkg.grantId]);
    await admin.query(`insert into whimwren_private.fleet_maintenance_v1
      (node_id, user_id, binding_generation, operation_id, grant_id, state, method, receipt_id, delist_receipt_id)
      values($1,$2,1,$3,$4,'returned','reinstall',$5,$5)`, [standby, owner, returnedOp, pkg.grantId, returnedReceipt]);
    await admin.query('analyze public.whimwren_audit_receipts');

    const delist = `select exists(select 1 from public.whimwren_audit_receipts a
      where a.user_id=$1::uuid and a.object_id=$2::text and a.operation='fleet_delist'
        and a.metadata->>'operation_id'=$3::text) v`;
    const revoke = `select r.id v from public.whimwren_audit_receipts r
      where r.user_id=$1::uuid and r.operation='owner_grant_revoke' and r.object_id=$2::text
      order by created_at desc limit 1`;
    const queries = [
      ['摘牌无历史命中', delist, [owner, standby, newOp], false],
      ['摘牌命中历史', delist, [owner, standby, historicalOp], true],
      ['封存授权撤销重放', revoke, [owner, pkg.grantId], latestRevoke],
    ];
    const explain = async phase => {
      const plans = [];
      for (const [label, sql, params] of queries) {
        const { rows } = await admin.query(`explain (analyze, buffers, format json) ${sql}`, params);
        const [explanation] = rows[0]['QUERY PLAN'];
        t.diagnostic(`${phase} ${label} ${JSON.stringify(explanation)}`);
        plans.push(explanation.Plan);
      }
      return plans;
    };
    await explain('迁移前');
    await db.migrate(receiptLookupMigration);
    const plans = await explain('迁移后');
    for (const [i, [label, sql, params, expected]] of queries.entries()) {
      const nodes = [plans[i]];
      for (const node of nodes) nodes.push(...(node.Plans ?? []));
      const lookup = nodes.find(node => ['Index Scan', 'Bitmap Index Scan'].includes(node['Node Type'])
        && node['Index Name'] === 'clued_audit_receipts_object_lookup_idx');
      assert.ok(lookup, `${label}应走回执对象索引`);
      for (const key of ['user_id', 'object_id', 'operation']) {
        assert.match(lookup['Index Cond'] ?? '', new RegExp(`\\b${key} = `), `${label}的索引条件应包含 ${key}`);
      }
      const receiptScans = nodes.filter(node => node['Relation Name'] === 'whimwren_audit_receipts'
        || node['Index Name']?.startsWith('clued_audit_receipts_'));
      const discarded = receiptScans.reduce((count, node) => count + node['Actual Loops']
        * ((node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)), 0);
      assert.ok(discarded <= 8, `${label}过滤或重检了 ${discarded} 条回执`);
      assert.equal(await dbValue(admin, sql, params), expected, label);
    }

    for (const client of [anon, human]) await client.query("set statement_timeout = '3s'");
    const request = { scope: 'global', node_id: standby, binding_generation: 1, grant_id: pkg.grantId, method: 'reinstall' };
    const nodeDelist = operation_id => dbValue(anon, 'select public.whimwren_work_verify_v1($1,$2) v', [sha('fixture-standby'),
      { ...request, action: 'fleet_maintenance', command: 'delist', operation_id }]);
    const ownerDelist = operation_id => dbValue(human, 'select public.whimwren_fleet_maintenance_v1($1) v',
      [{ ...request, action: 'delist', operation_id }]);
    const receipts = async () => (await admin.query(`select id from public.whimwren_audit_receipts
      where user_id=$1 and object_id=$2 and operation='fleet_delist' order by id`, [owner, standby])).rows.map(row => row.id);
    // 用数据库时钟记录诊断，预算由每个连接的 statement_timeout 执行。
    const measure = async (client, label, call) => {
      const started = await dbValue(client, 'select clock_timestamp()::text v');
      const result = await call();
      const elapsed = await dbValue(client, `select round(extract(epoch from
        (clock_timestamp() - $1::timestamptz)) * 1000, 2) v`, [started]);
      t.diagnostic(`${label}：${elapsed} ms`);
      return result;
    };
    const callers = [['anon', anon, nodeDelist], ['authenticated', human, ownerDelist]];
    const before = await receipts();
    for (const [role, client, call] of callers) {
      await measure(client, `${role} 历史摘牌冲突 40001`, () =>
        assert.rejects(call(historicalOp), { code: '40001', message: 'fleet_maintenance_operation_conflict' }));
    }
    assert.deepEqual(await receipts(), before);
    const reply = await measure(anon, 'anon 新摘牌', () => nodeDelist(newOp));
    assert.equal(reply.state, 'delisted');
    assert.equal(reply.operation_id, newOp);
    assert.ok(reply.receipt_id);
    const { rows: [maintenance] } = await admin.query(`select state, operation_id, receipt_id, delist_receipt_id
      from whimwren_private.fleet_maintenance_v1 where user_id=$1 and node_id=$2`, [owner, standby]);
    assert.deepEqual(maintenance, { state: 'delisted', operation_id: newOp, receipt_id: reply.receipt_id,
      delist_receipt_id: reply.receipt_id });
    for (const [role, client, call] of callers) {
      const replay = await measure(client, `${role} 摘牌重试`, () => call(newOp));
      assert.equal(replay.state, 'delisted');
      assert.equal(replay.receipt_id, reply.receipt_id);
    }
    assert.deepEqual(await receipts(), [...before, reply.receipt_id].sort());
  } finally { await db.close(); }
});

test('交付证据 T3：节点原样心跳入库，服务端补验证并回岗', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin, anon } = db;
    const pkg = await seedSealedPackage(db, 34, installedSource);
    const operation = id(934);
    const rpc = payload => dbValue(anon, 'select public.whimwren_work_verify_v1($1,$2) v', [sha('fixture-standby'), payload]);
    const maintenance = (command, fields = {}) => rpc({ action: 'fleet_maintenance', command, scope: 'global',
      node_id: standby, binding_generation: 1, grant_id: pkg.grantId, ...fields });
    assert.equal((await maintenance('delist', { method: 'in_place', operation_id: operation })).state, 'delisted');
    const row = () => dbValue(admin, `select to_jsonb(m) v from whimwren_private.fleet_maintenance_v1 m where node_id=$1`, [standby]);
    const evidence = () => admin.query(`select evidence, runtime from whimwren_private.fleet_node_delivery_evidence_v1
      where user_id=$1 and node_id=$2`, [owner, standby]);
    const tick = () => admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [owner]);
    const beat = async () => {
      const at = await dbValue(admin, 'select clock_timestamp() v');
      const fixture = await deliveryHeartbeatFixture(t, { now: at.getTime(), nodeId: standby, source: installedSource,
        target: { grant_id: pkg.grantId, receipt_id: pkg.receiptId, acceptance_sha256: pkg.acceptanceSha256 } });
      await fixture.relay();
      const payload = await fixture.heartbeat({ denyBroker: true });
      assert.ok(payload.fleet_delivery, '伴随没有可原样发送的 fleet_delivery');
      assert.equal((await rpc(payload)).status, 'ok');
      return payload;
    };
    assert.equal((await row()).verify_started_at, null);
    assert.equal((await evidence()).rowCount, 0);
    const first = await beat();
    assert.deepEqual((await evidence()).rows, [{ evidence: first.fleet_delivery, runtime: first.fleet_runtime }]);
    await tick();
    const verifying = await row();
    assert.equal(verifying.state, 'delisted');
    assert.ok(verifying.verify_started_at);
    assert.equal(await dbValue(admin, "select metadata->>'principal' v from public.whimwren_audit_receipts where id=$1",
      [verifying.verify_receipt_id]), 'server_watchdog');
    // The return requires observations newer than verify_started_at. Read a new
    // node snapshot and send it through the same path with the DB's clock.
    await beat();
    await tick();
    const status = await maintenance('status');
    assert.equal(status.state, 'returned');
    assert.equal(status.operation_id, operation);
    assert.equal(status.install_ready, false);
    assert.equal((await evidence()).rowCount, 1);
  } finally { await db.close(); }
});

test('旧摘牌换封存 Grant 后，等待新回执和验证开始后的同序列交付证据', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin, anon } = db;
    const old = await seedSealedPackage(db, 33, installedSource);
    const newSource = sha('sealed recovery successor');
    const oldOp = id(951), newOp = id(952);
    await admin.query('delete from whimwren_private.ci_node_liveness_v1 where node_id=$1', [primary]);
    const rpc = input => dbValue(anon, 'select public.whimwren_work_verify_v1($1,$2) v', [sha('fixture-standby'), input]);
    const maintenance = (command, fields = {}) => rpc({ action: 'fleet_maintenance', command, scope: 'global',
      node_id: standby, binding_generation: 1, ...fields });
    const delist = (grant, operation, consent = true) => maintenance('delist', { grant_id: grant.grantId,
      operation_id: operation, method: 'reinstall', ...(consent ? { sole_node_agreed: true } : {}) });
    const tick = () => admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)', [owner]);
    const beat = async (pkg, source, packageVersion, options) => {
      const at = await dbValue(admin, "select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') v");
      const observedAt = options.observationAt ?? Date.parse(at) - (options.observationAgeMs ?? 0);
      if (options.observationAt !== undefined) assert.ok(Date.parse(at) - observedAt < 5 * 60_000);
      const fixture = await deliveryHeartbeatFixture(t, { now: observedAt, nodeId: standby, source, packageVersion,
        target: { grant_id: pkg.grantId, receipt_id: pkg.receiptId, acceptance_sha256: pkg.acceptanceSha256 }, ...options });
      await fixture.relay();
      const { fleet_delivery: delivery, ...heartbeat } = await fixture.heartbeat({ denyBroker: true });
      assert.ok(delivery);
      if (Object.hasOwn(options, 'processClearance')) assert.equal(delivery.processClearance, options.processClearance);
      const payload = { ...heartbeat, fleet_runtime: { ...heartbeat.fleet_runtime, selfcheckAt: at },
        ...(options.selfcheckOnly ? {} : { fleet_delivery: options.repeatReceipt
          ? { ...delivery, installReceiptSha256: options.repeatReceipt } : delivery }) };
      assert.equal((await rpc(payload)).status, 'ok');
      return payload;
    };
    const oldBeat = await beat(old, installedSource, 'g000033', { upgradeOrdinal: 2 });
    const oldDrain = await delist(old, oldOp);
    assert.equal(oldDrain.install_ready, true);
    const next = await seedSealedPackage(db, 34, newSource);
    const oldStatus = await maintenance('status');
    assert.equal(oldStatus.grant_id, next.grantId);
    assert.equal(oldStatus.receipt_id, oldDrain.receipt_id);
    assert.equal(oldStatus.install_ready, false);
    assert.equal(oldStatus.reinstall_eligible, true);
    await assert.rejects(delist(next, oldOp), /fleet_maintenance_operation_conflict/);
    await assert.rejects(delist(next, newOp, false), /fleet_maintenance_last_node/);
    await assert.rejects(maintenance('status', { binding_generation: 2 }), /fleet_maintenance_generation_changed/);
    await admin.query(`insert into whimwren_private.fleet_landing_v1(user_id,node_id,effect_key,grant_id,binding_generation,base_sha,test_sha)
      values($1,$2,'stale-debug-drain',$3,1,$4,$5)`, [owner, standby, next.grantId, 'a'.repeat(40), 'b'.repeat(40)]);
    const waiting = await delist(next, newOp);
    assert.equal(waiting.install_ready, false);
    assert.notEqual(waiting.receipt_id, oldDrain.receipt_id);
    const status = () => maintenance('status');
    await admin.query("update whimwren_private.fleet_landing_v1 set settled_at=clock_timestamp() where effect_key='stale-debug-drain'");
    const ready = await status();
    assert.equal(ready.install_ready, true);
    assert.equal(ready.operation_id, newOp);
    assert.equal(ready.receipt_id, waiting.receipt_id);
    assert.equal((await delist(next, newOp)).receipt_id, ready.receipt_id);
    const initial = await dbValue(admin, 'select initial_receipt v from whimwren_private.fleet_maintenance_v1 where node_id=$1', [standby]);
    assert.equal(initial, oldBeat.fleet_delivery.installReceiptSha256);
    await maintenance('verify_started', { grant_id: next.grantId, operation_id: newOp });
    const verifyStartedAt = await dbValue(admin, 'select verify_started_at v from whimwren_private.fleet_maintenance_v1 where node_id=$1', [standby]);
    assert.ok(verifyStartedAt);
    for (const options of [{ observationAt: new Date(verifyStartedAt).getTime() - 1000 },
      { selfcheckOnly: true }, { processClearance: null }, { processClearance: false },
      { repeatReceipt: initial }, { observationAgeMs: 6 * 60_000 }]) {
      await beat(next, newSource, 'g000034', { upgradeOrdinal: 1, ...options });
      await tick();
      assert.equal((await status()).state, 'delisted');
    }
    const complete = await beat(next, newSource, 'g000034', { upgradeOrdinal: 1 });
    assert.notEqual(complete.fleet_delivery.installReceiptSha256, initial);
    assert.ok(complete.fleet_delivery.processClearance);
    await tick();
    const returned = await status();
    assert.equal(returned.state, 'returned');
    assert.equal(returned.operation_id, newOp);
    assert.equal(returned.install_ready, false);
    await tick();
    assert.equal((await status()).receipt_id, returned.receipt_id);
    const { rows: receipts } = await admin.query(`select id,metadata from public.whimwren_audit_receipts
      where user_id=$1 and object_id=$2 and operation='fleet_maintenance_returned'`, [owner, standby]);
    assert.deepEqual(receipts, [{ id: returned.receipt_id, metadata: { operation_id: newOp, grant_id: next.grantId } }]);
  } finally { await db.close(); }
});

test('并发摘牌、精确包验证和单机重装确认', async t => {
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin } = db;
    const pkg = await seedSealedPackage(db, 25, installedSource);
    const other = await db.connect('anon');
    const tokens = [sha('fixture-primary'), sha('fixture-standby')];
    const nodes = [primary, standby];
    const call = (client, index, command, fields = {}) =>
      dbValue(client, 'select public.whimwren_work_verify_v1($1,$2) v', [tokens[index], {
        action: 'fleet_maintenance', scope: 'global', command, node_id: nodes[index], binding_generation: 1,
        grant_id: pkg.grantId, ...fields }]);
    const operations = [id(601),id(602)];
    for (const i of [0,1]) assert.equal((await call(db.anon,i,'status')).has_other_healthy,true);
    const results = await Promise.allSettled([db.anon,other].map((c,i) =>
      call(c,i,'delist',{ method: 'in_place', operation_id: operations[i] })));
    const winner = results.findIndex(r => r.status === 'fulfilled');
    assert.ok(winner >= 0, results.map(r => r.reason).join(', '));
    const loser = 1 - winner;
    assert.equal(results[loser].status,'rejected');
    assert.equal(winner,1,'仅备班可以在健康同伴存在时摘牌');
    assert.match(results[loser].reason.message,/fleet_maintenance_(last_node|handover_first)/);
    assert.equal((await call(db.anon,winner,'status')).install_ready,true);
    assert.equal((await call(db.anon,loser,'status')).has_other_healthy,false);
    await admin.query('begin');
    try {
      await admin.query('update whimwren_private.ci_nodes_v1 set binding_generation=binding_generation+1 where node_id=$1',[nodes[winner]]);
      const rebound = await dbValue(admin,'select whimwren_private.fleet_node_package_v1($1,$2) v',[owner,nodes[winner]]);
      assert.equal(rebound.maintenance,'delisted','同一节点在维护中轮换凭据仍不可派活');
    } finally { await admin.query('rollback'); }
    await assert.rejects(call(db.anon,loser,'delist',{ method: 'reinstall', operation_id: id(605) }),/last_node/);

    const beat = async (source, ok, identity = {}) => {
      const at = (await dbValue(admin, 'select clock_timestamp() v')).toISOString();
      const evidence = { ...testDelivery(nodes[winner],source,25,at), ...identity };
      return dbValue(db.anon,'select public.whimwren_work_verify_v1($1,$2) v',[tokens[winner], {
        action: 'ci_node_heartbeat', scope: 'global', state: 'NORMAL', mode: 'STANDBY', probe: 'not-held',
        ci_source_manifest_sha256: source, snapshot_age_seconds: 0, service_running: true,
        fleet_delivery: evidence, fleet_runtime: { idle: true, selfcheckAt: ok ? at : null } }]);
    };
    const tick = () => admin.query('select whimwren_private.fleet_maintenance_tick_v1($1)',[owner]);
    const started = await call(db.anon,winner,'verify_started',{ operation_id: operations[winner] });
    assert.equal((await beat(sha('outside'),true)).status,'ok');
    await tick();
    assert.equal((await call(db.anon,winner,'status')).state,'delisted');
    await beat(installedSource,true,{packageVersion:null,linuxSourceSha256:sha('different Linux runtime')});
    const skew = await dbValue(admin,'select whimwren_private.fleet_node_package_v1($1,$2) v',[owner,nodes[winner]]);
    assert.equal(skew.classification,'outside','两个系统的 Source 已知不同时，不能靠唯一的 Windows Source 归包');
    await beat(installedSource,false);
    await tick();
    assert.equal((await call(db.anon,winner,'status')).state,'delisted');
    await beat(installedSource,true);
    await tick();
    assert.equal((await call(db.anon,winner,'status')).state,'returned');
    assert.equal((await call(db.anon,winner,'verify_started',{operation_id:operations[winner]})).receipt_id,started.receipt_id);
    await db.anon.query('begin');
    try {
      const retry = await call(db.anon,winner,'delist',{method:'in_place',operation_id:operations[winner]});
      assert.equal(retry.state,'delisted');
      assert.notEqual(retry.receipt_id,results[winner].value.receipt_id);
      assert.ok(retry.drain_confirmed_at);
    } finally { await db.anon.query('rollback'); }
    await admin.query('select whimwren_private.ci_admission_target_require_v1($1,$2)',[owner,id(11+winner)]);
    const maintain = command => call(db.anon,winner,command,{operation_id:id(607),method:'in_place'});
    await admin.query(`insert into whimwren_private.fleet_landing_v1(user_id,node_id,effect_key,grant_id,binding_generation,base_sha,test_sha,started_at)
      values($1,$2,$3,$4,1,$5,$6,clock_timestamp()-interval '30 seconds')`,
    [owner,nodes[winner],sha('drain cancel'),pkg.grantId,'a'.repeat(40),'b'.repeat(40)]);
    assert.equal((await maintain('delist')).install_ready,false);
    // 回拨测试时钟，保留“原发送 → 摘牌 → 毫秒精度的客户端观测”的次序。
    await admin.query("update whimwren_private.fleet_maintenance_v1 set started_at=clock_timestamp()-interval '1 second' where node_id=$1",[nodes[winner]]);
    assert.equal((await beat(installedSource,true)).status,'ok');
    assert.equal(await dbValue(admin,'select whimwren_private.fleet_selfcheck_v1(user_id,node_id,started_at) v from whimwren_private.fleet_maintenance_v1 where node_id=$1',[nodes[winner]]),true);
    const cancelled=await maintain('cancel');
    assert.equal(cancelled.state,'returned');
    assert.equal((await maintain('cancel')).receipt_id,cancelled.receipt_id);
    await seedSealedPackage(db,26,installedSource);
    const classify = node => dbValue(admin,'select whimwren_private.fleet_node_package_v1($1,$2) v',[owner,node]);
    assert.equal((await classify(nodes[winner])).classification,'previous','同源重打包按本次心跳的安装代次归属');
    assert.equal((await classify(nodes[loser])).classification,'outside','共用 Source 且没有安装代次时不能猜测当前包');
    const sameSource = await dbValue(admin,"select grant_id v from whimwren_private.fleet_seals_v1($1) where classification='current'",[owner]);
    await admin.query("delete from whimwren_private.ci_node_liveness_v1 where node_id=$1", [nodes[winner]]);
    const single = await call(other,loser,'delist',{method:'reinstall',operation_id:id(606),sole_node_agreed:true,grant_id:sameSource});
    assert.equal(single.state,'delisted');
  } finally { await db.close(); }
});

// CI 默认使用自建的正式格式资产。指定已下载的第 25 代原件时，运行其原版心跳、严格开批判定与落地代码。
const previousRelease = fileURLToPath(new URL('../../../.fleet-compat-g000025/', import.meta.url));
if (existsSync(path.join(previousRelease, 'fleet-node-g000025.tar'))) {
  test('第 25 代发布原包对新库心跳、读取当班资格并在混版舰队落地', previousReleaseCompatibility);
}

async function previousReleaseCompatibility(t) {
  const folder = previousRelease;
  const asset = name => fs.readFile(path.join(folder, 'fleet-node-g000025.' + name));
  const [tar, requestBytes, acceptance] = await Promise.all([asset('tar'),asset('acceptance-request.json'),asset('acceptance.json')]);
  assert.equal(sha(tar),'8f12a26255f64967ec508bd3fd70672d64238fa91b15be3eca4720cbc1319856');
  assert.equal(sha(requestBytes),'be15cae483a63917715c5841d637adeb3b5c316bfc68c565df7210e7c5d0c93e');
  assert.equal(sha(acceptance),'af01b77e8f3c96e4087886933b7149b0eb26ed837310df8a337d740e0d662dd8');
  const req = JSON.parse(requestBytes);
  assert.equal(req.archive_sha256,sha(tar));
  const extract = await fs.mkdtemp(path.join(os.tmpdir(),'fleet-g25-reader-'));
  t.after(() => removeTestDirectory(extract));
  const entries = readTar(tar);
  await extractTar(entries.filter(e => e.path.startsWith('tree/') && /\.(mjs|json)$/.test(e.path)),path.join(extract,'release'));
  const old = relative => import(pathToFileURL(path.join(extract,'release','tree',relative)).href);
  const prefix = 'work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/';
  const { heartbeatPayload } = await old('work/independent-ci-resident-v1/src/companion-heartbeat.mjs');
  const { createMergeTrainNativeWriter: oldWriter } = await old('scripts/ci/whimwren-merge-train-native.mjs');
  const { strictFrontSourceHealthy } = await old(prefix + 'train-strict.mjs');
  const { landMain: oldLand } = await old(prefix + 'train-landing.mjs');
  const db = await seedPreviousSchema(t);
  try {
    await db.upgrade();
    const { admin, anon } = db;
    const source = req.ciSourceManifestSha256;
    await seedSealedPackage(db,25,source,{ commit: req.commit, archiveSha256: sha(tar), requestSha256: sha(requestBytes), kitSha256: req.firstInstallKitSha256 });
    await seedSealedPackage(db,26,installedSource);
    const now = (await dbValue(admin,'select clock_timestamp() v')).getTime();
    const heartbeat = heartbeatPayload({ scope: 'global', now, serviceRunning: true,
      status: { writtenAt: now, versions: { windows: { ciSourceManifestSha256: source }, consistent: true },
        node: { mode: 'ACTIVE', probe: { result: 'held' } }, pending: [] } });
    assert.equal((await dbValue(anon,'select public.whimwren_work_verify_v1($1,$2) v',[sha('fixture-primary'),heartbeat])).status,'ok');
    const writer = oldWriter({ repository: repo, scope: 'global', nativeToken: 'fixture-primary',
      supabaseUrl: 'https://fixture.invalid', publishableKey: 'fixture', fetchImpl: async (_url, options) => {
        const {p_input,p_token_hash} = JSON.parse(options.body);
        return Response.json(await dbValue(anon,'select public.whimwren_work_verify_v1($1,$2) v',[p_token_hash,p_input]));
      } });
    const view = await writer.nodesStatus();
    assert.equal(view.nodes.length,1);
    assert.equal(strictFrontSourceHealthy(view,source,Date.parse(view.observedAt)),true,JSON.stringify(view));
    const probe = await dbValue(admin,'select whimwren_private.fleet_probe_targets_v1($1,$2) v',[owner,primary]);
    assert.equal(probe.fleet_target,null);
    assert.equal(probe.fleet_update.holder_package.classification,'previous');
    let main = 'a'.repeat(40);
    const testSha = 'b'.repeat(40);
    const outcome = await oldLand({ baseSha: main, testSha, readMain: async () => main,
      port: { fastForwardMain: async tip => { main = tip; return { status: 200, sha: tip }; } } });
    assert.deepEqual(outcome,{state:'landed',mainSha:testSha,sent:true});
    await admin.query('update whimwren_private.ci_node_liveness_v1 set reported_source_sha256=$1 where node_id=$2',[sha('unsealed'),primary]);
    await assert.rejects(writer.nodesStatus(),/MERGE_TRAIN_NATIVE_UNREADABLE/);
  } finally { await db.close(); }
}
