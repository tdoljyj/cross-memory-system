// The release workflow's side of a fleet.accept request (PLAN-owner-confirm-notify-20261205 2.4): the door's input carries the commit the
// request was built from, and the pending answer prints the five things the notice function gives plus whether the Owner's devices have
// been told yet. Red before this task: the input had no commit, and neither explain nor renderSummary said anything about the notice.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { buildInput, callDeliveryDatabase, explain, main as acceptMain, qualifyDelivery, renderSummary } from './clued-fleet-accept.mjs';
import { noticeOf } from '../../work/independent-ci-resident-v1/rollout/fleet/accept-door.mjs';

const REPO = 'tdoljyj/cross-memory-system';
const COMMIT = 'b46f892833f13cc9d0a7d4ca1ad1a37d1e2b0f7a';
const ARCHIVE = 'a'.repeat(64);
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const answer = (stream, { status = 200 } = {}) => ({ ok: status >= 200 && status < 300, status,
  body: (async function* () { yield stream; })(), arrayBuffer: async () => stream });

function release(version = 'g000022') {
  const tag = `fleet-node-${version}`;
  const request = { contract: 'clued.independent-ci.fleet-node-acceptance-request/1', version, repository: REPO,
    archive_sha256: ARCHIVE, commit: COMMIT };
  const bytes = Buffer.from(JSON.stringify(request));
  const sums = Buffer.from(`${ARCHIVE}  ${tag}.tar\n`);
  const fetchImpl = async url => answer(String(url).endsWith('SHA256SUMS') ? sums : bytes);
  return { tag, request, fetchImpl, run: { FLEET_VERSION: version, FLEET_REQUEST_SHA256: sha(bytes), GITHUB_REPOSITORY: REPO,
    GITHUB_RUN_ID: '47515503945', GITHUB_RUN_ATTEMPT: '1' } };
}

test('门的输入带上 checkRequest 核过的 commit（g000037 代入），其余键不变', async () => {
  const r = release('g000022');
  const input = await buildInput(r.run, { fetchImpl: r.fetchImpl, isAncestor: commit => commit === COMMIT });
  assert.equal(input.action, 'fleet.accept');
  assert.deepEqual(input.resources, [`fleet-node:${REPO}/g000022/${ARCHIVE}/${r.run.FLEET_REQUEST_SHA256}`]);
  assert.equal(input.commit, COMMIT);
  assert.equal(input.run_id, '47515503945');
  assert.equal(input.run_attempt, '1');
  assert.equal(Object.hasOwn(input, 'delivery'), false);
});

test('门的输入里的 commit 不是这次的 commit 时整条不填：门只收 40 位小写十六进制', async () => {
  const r = release('g000022');
  const upper = { ...r.request, commit: COMMIT.toUpperCase() };
  const bytes = Buffer.from(JSON.stringify(upper));
  const sums = Buffer.from(`${ARCHIVE}  fleet-node-g000022.tar\n`);
  await assert.rejects(buildInput({ ...r.run, FLEET_REQUEST_SHA256: sha(bytes) }, { fetchImpl: async url =>
    answer(String(url).endsWith('SHA256SUMS') ? sums : bytes), isAncestor: () => true }), /FLEET_ACCEPT_REQUEST_COMMIT/);
});

const REQUEST_ID = '0b0b0b0b-1111-4111-8111-000000000037';
const REQUEST_SHA = 'c'.repeat(64);
const RESOURCE = `fleet-node:${REPO}/g000037/${ARCHIVE}/${REQUEST_SHA}`;
const CONFIRM_PATH = `/confirm/${REQUEST_ID}`;
const EXPIRES_AT = '2026-12-06T19:39:28Z';
const DOOR_ANSWER = JSON.stringify({ action: 'fleet.accept', status: 'pending', request_id: REQUEST_ID, request_sha256: REQUEST_SHA,
  resources: [RESOURCE], confirm_path: CONFIRM_PATH, expires_at: EXPIRES_AT });

// 迁移 20261206100000_owner_request_notify_v1.sql 的 clued_fleet_accept_notice_v1 在 pending 时的回答
const notice = notifiedAt => ({ status: 'pending', request_id: REQUEST_ID,
  owner_notice: { what: '通用节点包 2026-12-07 22:48:14（北京时间），从 main b46f8928 打的',
    why: '这是全部登记节点的原地升级，只有 Owner 本人的一次点击能授权',
    if_approved: '全部登记节点原地升级，当班节点升级时 CI 暂停几分钟',
    if_ignored: '发布命令一直等，节点停在上一代', confirm_path: CONFIRM_PATH, expires_at: EXPIRES_AT,
    expires_text: '2026-12-07 03:39（北京时间）' },
  ...(notifiedAt ? { owner_notified_at: notifiedAt } : {}) });

test('pending 时摘要列出门给的五件事，尚未通知就说尚未通知', () => {
  const result = explain({ answerText: DOOR_ANSWER, errorText: '', env: {}, notice: notice(null) });
  assert.equal(result.status, 'pending');
  assert.equal(result.ok, true);
  const summary = renderSummary(result);
  for (const line of ['通用节点包 2026-12-07 22:48:14（北京时间），从 main b46f8928 打的', '只有 Owner 本人的一次点击能授权',
    '全部登记节点原地升级，当班节点升级时 CI 暂停几分钟', '发布命令一直等，节点停在上一代', '2026-12-07 03:39（北京时间）']) {
    assert.ok(summary.includes(line), `${line}\n${summary}`);
  }
  assert.match(summary, /尚未通知/);
  assert.doesNotMatch(summary, /已通知/);
});

test('通知已送到设备时摘要写已通知和送达时间', () => {
  const at = '2026-11-27T01:02:03Z';
  const result = explain({ answerText: DOOR_ANSWER, errorText: '', env: {}, notice: notice(at) });
  assert.equal(result.owner_notified_at, at);
  const summary = renderSummary(result);
  assert.match(summary, /已通知/);
  assert.ok(summary.includes(at), summary);
  assert.doesNotMatch(summary, /尚未通知/);
});

test('读不到通知（函数不在、网络错）时按尚未通知，pending 判定与退出码不变', () => {
  const unreadable = [{ status: 'none' }, { status: 'pending' }, {}, null];
  for (const read of unreadable) {
    const result = explain({ answerText: DOOR_ANSWER, errorText: '', env: {}, notice: read });
    assert.equal(result.status, 'pending');
    assert.equal(result.ok, true);
    assert.equal(result.owner_notice, null);
    assert.match(renderSummary(result), /尚未通知/);
  }
  // 通知回答本身形状不对时，noticeOf 判无通知，不抛
  assert.equal(noticeOf({ status: 'pending', owner_notice: { what: 'x' } }), null);
  assert.equal(noticeOf(undefined), null);
});

test('门的回答里已经带了通知键时以它为准，另读的通知不覆盖', () => {
  const at = '2026-11-27T05:06:07Z';
  const withKeys = JSON.stringify({ ...JSON.parse(DOOR_ANSWER), owner_notice: notice(at).owner_notice, owner_notified_at: at });
  const result = explain({ answerText: withKeys, errorText: '', env: {}, notice: notice(null) });
  assert.equal(result.owner_notified_at, at);
  assert.match(renderSummary(result), /已通知/);
});

// 53326f79（PLAN-53326f79 T5–T7）：candidate 逐字段比对进 problems；delivery 分支注解只取第一行、其余行进日志；
// psql 不再带写死的 timeout，第一次库调用前单独 docker pull 一次。
const CANDIDATE = { repository: REPO, scope: 'global', version: 'g000037', commit: COMMIT, archiveSha256: ARCHIVE,
  sourceSha256: 'd'.repeat(64), requestSha256: REQUEST_SHA, kitSha256: 'e'.repeat(64) };
const registryDoc = (candidate, overrides = {}) => ({ ...candidate, candidate, repository: candidate.repository, scope: candidate.scope,
  complete: true, observedAt: '2026-11-25T01:00:00Z', snapshotToken: 'a'.repeat(64), nodes: [], ...overrides });

test('T5 candidate 的 kitSha256 不符时拒绝带逐字段 problems，第一行仍是 FLEET_REGISTRY_INCOMPLETE', async () => {
  const database = async () => registryDoc({ ...CANDIDATE, kitSha256: 'f'.repeat(64) });
  const input = { action: 'fleet.accept', delivery: { operation: 'confirm', candidate: CANDIDATE, acceptanceSha256: 'b'.repeat(64),
    grantId: '11111111-2222-4333-8444-555555555555', receiptId: '22222222-3333-4444-8555-666666666666', acceptedAt: '2026-12-06T19:39:28Z' } };
  const error = await qualifyDelivery(input, database, () => Date.parse('2026-11-25T01:00:00Z')).then(() => null, e => e);
  assert.ok(error, '修前 candidate 不符被 readFleetRegistry 吞成无明细的 INCOMPLETE');
  const [first, ...rest] = String(error.message).split('\n');
  assert.equal(first, 'FLEET_DELIVERY_PREFLIGHT_REFUSED: FLEET_REGISTRY_INCOMPLETE');
  assert.ok(rest.some(line => /FLEET_REGISTRY_CANDIDATE_MISMATCH kitSha256/.test(line)), error.message);
});

test('T6 delivery 分支的注解只取第一行拒绝码，其余 problem 行进日志', async () => {
  const input = { action: 'fleet.accept', delivery: { operation: 'open', candidate: CANDIDATE } };
  const errors = [];
  const code = await acceptMain(['delivery'], {}, { stdin: JSON.stringify(input), write: () => {}, error: text => errors.push(text) },
    { database: async () => { throw Object.assign(new Error('docker: Cannot connect to the Docker daemon'), { code: 'ETIMEDOUT' }); } });
  assert.equal(code, 1);
  const joined = errors.join('');
  assert.match(joined, /::error title=节点交付预检::FLEET_DELIVERY_PREFLIGHT_REFUSED: FLEET_REGISTRY_READ_FAILED/);
  assert.match(joined, /ETIMEDOUT/);
});

test('T7 psql 调用不带 timeout 选项，第一次库调用前恰好一次 docker pull，并打登记读开始行', () => {
  const calls = [], logs = [];
  const exec = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return args[0] === 'pull' ? '' : JSON.stringify({ status: 'ok' });
  };
  const env = { CLUED_FLEET_DATABASE_URL: 'postgresql://fixture.invalid/db' };
  callDeliveryDatabase(env, 'project', { x: 1 }, { exec, log: text => logs.push(text), dbImage: { pulled: false } });
  assert.deepEqual(calls[0], { cmd: 'docker', args: ['pull', 'postgres:17-alpine'], opts: { stdio: 'ignore' } });
  const psqlCalls = calls.slice(1);
  assert.ok(psqlCalls.length >= 1, JSON.stringify(calls));
  for (const call of psqlCalls) {
    assert.equal(call.cmd, 'docker');
    assert.equal(call.args[0], 'run');
    // 53326f79：写死的 timeout: 30_000 已去掉，由工作流步骤的 timeout-minutes 兜底。
    assert.equal(call.opts.timeout, undefined);
  }
  assert.equal(calls.filter(c => c.args[0] === 'pull').length, 1);
  assert.ok(logs.some(line => /登记读 1\/2 开始/.test(line)), logs.join('|'));
});

// 53326f79 审查第 1、2 条：delivery 分支不把 psql 原文写进日志；镜像拉取的拒绝码端到端报出；同一镜像第二次调用不再 pull。
test('R1 库调用抛带 psql stderr 的错时，delivery 分支不输出主机名，只输出固定分类', async () => {
  const input = { action: 'fleet.accept', delivery: { operation: 'open', candidate: CANDIDATE } };
  const errors = [];
  const database = async operation => {
    if (operation === 'project') return registryDoc(CANDIDATE);
    throw Object.assign(new Error(`Command failed: docker run --rm postgres:17-alpine psql postgresql://user@db.example/db\nconnection to server at "db.example" (10.0.0.1), port 5432 failed`),
      { stderr: 'connection to server at "db.example" (10.0.0.1), port 5432 failed' });
  };
  const code = await acceptMain(['delivery'], {}, { stdin: JSON.stringify(input), write: () => {}, error: text => errors.push(text) },
    { database, clock: () => Date.parse('2026-11-25T01:00:00Z') });
  assert.equal(code, 1);
  const joined = errors.join('');
  assert.doesNotMatch(joined, /db\.example|10\.0\.0\.1/);
});

test('R2 镜像拉取失败时 delivery 端到端报出拒绝码与固定分类', async () => {
  const input = { action: 'fleet.accept', delivery: { operation: 'open', candidate: CANDIDATE } };
  const errors = [];
  const exec = (cmd, args) => {
    if (args[0] === 'pull') throw Object.assign(new Error('Command failed: docker pull postgres:17-alpine'), { status: 1 });
    return JSON.stringify({ status: 'ok' });
  };
  const database = (operation, fields) =>
    callDeliveryDatabase({ CLUED_FLEET_DATABASE_URL: 'postgresql://fixture.invalid/db' }, operation, fields, { exec, dbImage: { pulled: false } });
  const code = await acceptMain(['delivery'], {}, { stdin: JSON.stringify(input), write: () => {}, error: text => errors.push(text) }, { database });
  assert.equal(code, 1);
  const joined = errors.join('');
  assert.match(joined, /image_pull_failed|DB_IMAGE_UNAVAILABLE/);
  assert.doesNotMatch(joined, /fixture\.invalid/);
});

test('R3 同一 dbImage 的第二次库调用不再 pull', () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push(args); return args[0] === 'pull' ? '' : JSON.stringify({ status: 'ok' }); };
  const env = { CLUED_FLEET_DATABASE_URL: 'postgresql://fixture.invalid/db' };
  const dbImage = { pulled: false };
  callDeliveryDatabase(env, 'project', { x: 1 }, { exec, log: () => {}, dbImage });
  callDeliveryDatabase(env, 'project', { x: 1 }, { exec, log: () => {}, dbImage });
  assert.equal(calls.filter(args => args[0] === 'pull').length, 1);
  assert.equal(dbImage.pulled, true);
});
