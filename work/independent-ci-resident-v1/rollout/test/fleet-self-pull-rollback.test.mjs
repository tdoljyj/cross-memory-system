// 281ec901 T3、T4、T5：升级回滚失败（ROLLBACK_FAILED）后，resident 自拉取自己走完通用重装的前半段。
// 回滚失败的升级留下三样东西：status.json 的 recent（op 已为 null）、upgrade\ops\<opId>\900-terminal.json、升级器的暂停
// （reason `resident-upgrade <opId> <seq>`）。台账里该 grant 的请求停在 REQUESTED。夹具只摆这些文件，Broker 的回答由测试手写，
// 不起 Broker：被测的是自拉取的转换环（重新发起 fleet-pull → NEEDS_REINSTALL → fleet-reinstall），不是 Broker 本身。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { canonicalJson, sha256 } from '../../src/canonical.mjs';
import { PAUSE_CONTRACT } from '../../src/pause-kind.mjs';
import { tempDir } from '../fleet/test/fleet-fixtures.mjs';
import { repository, json, read, lanes, sealedTarget, holdTime } from './fleet-self-pull-fixtures.mjs';

const FAILED_OP = randomUUID(), LATER_OP = randomUUID();
const terminal = (opId, outcome, at) => json({ contract: 'x', opId, seq: 900, step: 'terminal', kind: 'terminal', outcome, code: null,
  upgradeOrdinal: 9, grantId: null, at });
const put = async (file, bytes) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, bytes); };
const pauseOf = reason => json({ source: { reason, requestSha256: sha256(Buffer.from(canonicalJson({ contract: PAUSE_CONTRACT, reason }) + '\n')) },
  at: '2026-12-13T00:00:00.000Z' });

// 一台回滚失败后的节点：台账 REQUESTED(failedRequest)，recent 有该请求的 ROLLBACK_FAILED，日志有终态，升级器暂停还在。
// ops: 日志里的终态 [[opId, outcome, at]]；pause: PAUSED.json 的字节（默认是失败升级自己的暂停）。
async function node(t, { ops = [[FAILED_OP, 'ROLLBACK_FAILED', '2026-12-13T00:00:10.000Z']], pause = pauseOf(`resident-upgrade ${FAILED_OP} 3`),
  ledger = {} } = {}) {
  const { residentSelfPull, byTarget, names, targetFingerprint } = await lanes();
  const root = await tempDir(t, 'rollback-reinstall');
  const { target, requestBytes } = sealedTarget('g000037');
  const fp = targetFingerprint(target);
  const bundle = byTarget(root, target);
  await put(path.join(bundle, names(target).request), requestBytes);
  await put(path.join(bundle, 'ready.json'), json({ grantId: target.grant_id }));
  await put(path.join(bundle, 'reinstall.json'), json({ targetFingerprint: fp, ready: true }));
  await put(path.join(root, 'broker', 'renew-ci.json'), json({ at: new Date(holdTime).toISOString(), onDuty: false, code: null, fleetTarget: target }));
  for (const [opId, outcome, at] of ops) {
    await put(path.join(root, 'upgrade', 'ops', opId, '000-request.json'), json({ opId }));
    await put(path.join(root, 'upgrade', 'ops', opId, '900-terminal.json'), terminal(opId, outcome, at));
  }
  await put(path.join(root, 'upgrade', 'status.json'), json({ op: null, recent: ops.map(([opId, outcome]) => ({ opId, outcome, code: null })) }));
  if (pause) await put(path.join(root, 'state', 'PAUSED.json'), pause);
  await put(path.join(root, 'state', 'fleet-pull.json'), json({ targetVersion: target.version, grantId: target.grant_id, phase: 'REQUESTED',
    code: null, requestId: FAILED_OP, targetFingerprint: fp, ...ledger }));
  const submissions = [];
  const resident = residentSelfPull({ root, repository, clock: () => holdTime, deliveryRoot: null,
    submit: async (id, payload) => { submissions.push({ id, payload }); } });
  const ledgerOf = () => read(path.join(root, 'state', 'fleet-pull.json'));
  const answer = (id, body) => put(path.join(root, 'broker', 'responses', `${id}.json`), json({ requestId: id, grantId: target.grant_id,
    targetFingerprint: fp, ...body }));
  const tick = async () => { await resident.tick({ queueEmpty: true }); await resident.tick({ queueEmpty: true }); };
  return { root, target, resident, submissions, ledgerOf, answer, tick, fp };
}

test('281ec901 T3：本 grant 的升级回滚失败后重新发起 fleet-pull（新请求 id），到 NEEDS_REINSTALL，refusalId 正确，台账不留 ROLLED_BACK', async t => {
  const n = await node(t);
  await n.tick();
  assert.equal(n.submissions.length, 1, JSON.stringify(n.submissions));
  const { id, payload } = n.submissions[0];
  assert.deepEqual(payload, { kind: 'fleet-pull', grantId: n.target.grant_id });
  assert.notEqual(id, FAILED_OP, '新请求 id');
  let ledger = await n.ledgerOf();
  assert.deepEqual([ledger.phase, ledger.requestId], ['REQUESTED', id], JSON.stringify(ledger));
  // 目标包的 upgrade.mjs 见到当前 ROLLBACK_FAILED 转重装；Broker 回 delivered:false。
  await n.answer(id, { delivered: false, status: 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL', code: 'NODE_UPGRADE_ROLLBACK_FAILED' });
  await n.tick();
  ledger = await n.ledgerOf();
  assert.equal(ledger.phase, 'NEEDS_REINSTALL', JSON.stringify(ledger));
  assert.equal(ledger.code, 'NODE_UPGRADE_ROLLBACK_FAILED');
  assert.equal(ledger.reinstall.refusalId, id);
  assert.notEqual(ledger.phase, 'ROLLED_BACK');
  // 之后只有重装链的 fleet-reinstall（拒绝凭据就是重拉的请求 id），没有第二次 fleet-pull。
  assert.deepEqual(n.submissions.slice(1).map(s => s.payload.kind), ['fleet-reinstall'], JSON.stringify(n.submissions));
  assert.equal(n.submissions[1].payload.refusalId, id);
});

test('281ec901 T3b：重新发起的请求自己又回滚失败，不再重拉（台账 ROLLED_BACK，别无提交）', async t => {
  const n = await node(t, { ledger: { code: 'FLEET_UPGRADE_ROLLBACK_REPULL' } });
  await n.tick();
  assert.deepEqual(n.submissions, []);
  assert.equal((await n.ledgerOf()).phase, 'ROLLED_BACK');
});

test('281ec901 T3c：回滚失败已被更晚的成功升级取代、或升级回滚成功（ROLLED_BACK_PAUSED），保持原状：ROLLED_BACK，不重拉', async t => {
  const superseded = await node(t, { ops: [[FAILED_OP, 'ROLLBACK_FAILED', '2026-12-13T00:00:10.000Z'], [LATER_OP, 'SUCCEEDED', '2026-12-13T00:00:20.000Z']],
    pause: null });
  await superseded.tick();
  assert.deepEqual([superseded.submissions, (await superseded.ledgerOf()).phase], [[], 'ROLLED_BACK']);
  const rolledBack = await node(t, { ops: [[FAILED_OP, 'ROLLED_BACK_PAUSED', '2026-12-13T00:00:10.000Z']], pause: null });
  await rolledBack.tick();
  assert.deepEqual([rolledBack.submissions, (await rolledBack.ledgerOf()).phase], [[], 'ROLLED_BACK']);
});

// 台账已是 NEEDS_REINSTALL、有拒绝凭据：提交 fleet-reinstall 前 canSubmit 看暂停与升级状态。
async function reinstallNode(t, options) {
  const n = await node(t, options);
  const refusalId = randomUUID();
  await put(path.join(n.root, 'state', 'fleet-pull.json'), json({ targetVersion: n.target.version, grantId: n.target.grant_id,
    phase: 'NEEDS_REINSTALL', code: 'NODE_UPGRADE_ROLLBACK_FAILED', requestId: null, targetFingerprint: n.fp,
    reinstall: { repository, archiveSha256: n.target.archive_sha256, requestSha256: n.target.request_sha256,
      acceptanceSha256: n.target.acceptance_sha256, refusalId, phase: 'DOWNLOADING' } }));
  return { ...n, refusalId };
}

test('281ec901 T4：当前 ROLLBACK_FAILED 的升级类暂停不挡 canSubmit（提交 fleet-reinstall）；被取代的、别的操作的、别人的暂停照旧挡', async t => {
  const own = await reinstallNode(t);
  await own.resident.tick({ queueEmpty: true });
  assert.deepEqual(own.submissions.map(s => s.payload), [{ kind: 'fleet-reinstall', grantId: own.target.grant_id, refusalId: own.refusalId }]);
  for (const [name, options] of [
    ['被更晚成功取代', { ops: [[FAILED_OP, 'ROLLBACK_FAILED', '2026-12-13T00:00:10.000Z'], [LATER_OP, 'SUCCEEDED', '2026-12-13T00:00:20.000Z']] }],
    ['暂停属于别的操作', { pause: pauseOf(`resident-upgrade ${LATER_OP} 3`) }],
    ['Owner 暂停', { pause: pauseOf('owner-maintenance') }],
    ['升级类暂停但摘要不是升级器的', { pause: json({ source: { reason: `resident-upgrade ${FAILED_OP} 3`, requestSha256: 'f'.repeat(64) } }) }],
  ]) {
    const blocked = await reinstallNode(t, options);
    await blocked.resident.tick({ queueEmpty: true });
    assert.deepEqual(blocked.submissions, [], name);
  }
});

test('281ec901 T5：回滚失败到重装：同目标重装失败后不再提交，账本留 FAILED', async t => {
  const n = await node(t);
  await n.tick();
  const [{ id: pullId }] = n.submissions;
  await n.answer(pullId, { delivered: false, status: 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL', code: 'NODE_UPGRADE_ROLLBACK_FAILED' });
  await n.tick();
  assert.equal((await n.ledgerOf()).phase, 'NEEDS_REINSTALL');
  assert.equal(n.submissions.length, 2, JSON.stringify(n.submissions));
  const { id: reinstallId, payload } = n.submissions[1];
  assert.deepEqual(payload, { kind: 'fleet-reinstall', grantId: n.target.grant_id, refusalId: pullId });
  // Broker 拒绝且不可重试。
  await n.answer(reinstallId, { delivered: false, status: 'FLEET_REINSTALL_REFUSED', code: 'FLEET_REINSTALL_PRECHECK_REFUSED' });
  await n.tick();
  let ledger = await n.ledgerOf();
  assert.deepEqual([ledger.phase, ledger.reinstall.phase], ['NEEDS_REINSTALL', 'FAILED'], JSON.stringify(ledger));
  for (let i = 0; i < 3; i += 1) await n.tick();
  assert.equal(n.submissions.length, 2, '同目标不再提交');
  ledger = await n.ledgerOf();
  assert.deepEqual([ledger.phase, ledger.reinstall.phase], ['NEEDS_REINSTALL', 'FAILED']);
});
