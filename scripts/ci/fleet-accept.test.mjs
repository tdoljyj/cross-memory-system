// The release workflow's side of a fleet.accept request (PLAN-owner-confirm-notify-20261205 2.4): the door's input carries the commit the
// request was built from, and the pending answer prints the five things the notice function gives plus whether the Owner's devices have
// been told yet. Red before this task: the input had no commit, and neither explain nor renderSummary said anything about the notice.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildInput, callDeliveryDatabase, explain, main as acceptMain, qualifyDelivery, renderSummary } from './whimwren-fleet-accept.mjs';
import { noticeOf } from '../../work/independent-ci-resident-v1/rollout/fleet/accept-door.mjs';
import { DESK_INSTALL_CODES, DESK_NODE_CODES, DESK_NODE_ID, DESK_PROBE, DESK_VHDX, deskFacts, deskRow }
  from '../../work/independent-ci-resident-v1/rollout/fleet/test/fixtures/ringwalk-desk-20261210.mjs';

const REPO = 'tdoljyj/cross-memory-system';
const COMMIT = 'b46f892833f13cc9d0a7d4ca1ad1a37d1e2b0f7a';
const ARCHIVE = 'a'.repeat(64);
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const answer = (stream, { status = 200 } = {}) => ({ ok: status >= 200 && status < 300, status,
  body: (async function* () { yield stream; })(), arrayBuffer: async () => stream });

function release(version = 'g000022') {
  const tag = `fleet-node-${version}`;
  const request = { contract: 'whimwren.independent-ci.fleet-node-acceptance-request/1', version, repository: REPO,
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

// Whimwren 改名（B4，数据库合约名）：已发布的请求按 sha256 钉在 Release 上，永远是旧名；新包的请求以后写新名。两个名字都收，别的名字拒。
test('改名过渡：接受请求的合约名新旧都收，第三个名字拒', async () => {
  const { REQUEST_CONTRACTS } = await import('./whimwren-fleet-accept.mjs');
  assert.deepEqual(REQUEST_CONTRACTS, ['whimwren.independent-ci.fleet-node-acceptance-request/1', 'whimwren.independent-ci.fleet-node-acceptance-request/1']);
  for (const [contract, ok] of [[REQUEST_CONTRACTS[1], true], ['other.independent-ci.fleet-node-acceptance-request/1', false]]) {
    const r = release('g000022');
    const bytes = Buffer.from(JSON.stringify({ ...r.request, contract }));
    const sums = Buffer.from(`${ARCHIVE}  fleet-node-g000022.tar\n`);
    const built = buildInput({ ...r.run, FLEET_REQUEST_SHA256: sha(bytes) }, { fetchImpl: async url =>
      answer(String(url).endsWith('SHA256SUMS') ? sums : bytes), isAncestor: commit => commit === COMMIT });
    if (ok) assert.deepEqual((await built).resources, [`fleet-node:${REPO}/g000022/${ARCHIVE}/${sha(bytes)}`]);
    else await assert.rejects(built, /FLEET_ACCEPT_REQUEST_CONTRACT/);
  }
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
  const env = { WHIMWREN_FLEET_DATABASE_URL: 'postgresql://fixture.invalid/db' };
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

// Whimwren 改名 B4：库地址先认 WHIMWREN_FLEET_DATABASE_URL，旧名 WHIMWREN_FLEET_DATABASE_URL 单独设也照认，新名非空时新名说了算。
test('T7b 库地址先认新名，旧名兜底', () => {
  const urlsOf = (env) => {
    const calls = [];
    const exec = (cmd, args) => { calls.push(args); return args[0] === 'pull' ? '' : JSON.stringify({ status: 'ok' }); };
    callDeliveryDatabase(env, 'project', { x: 1 }, { exec, log: () => {}, dbImage: { pulled: true } });
    return [...new Set(calls.map(args => args[args.indexOf('psql') + 1]))];
  };
  assert.deepEqual(urlsOf({ WHIMWREN_FLEET_DATABASE_URL: 'postgresql://new.invalid/db' }), ['postgresql://new.invalid/db']);
  assert.deepEqual(urlsOf({ WHIMWREN_FLEET_DATABASE_URL: 'postgresql://old.invalid/db' }), ['postgresql://old.invalid/db']);
  assert.deepEqual(urlsOf({ WHIMWREN_FLEET_DATABASE_URL: 'postgresql://new.invalid/db', WHIMWREN_FLEET_DATABASE_URL: 'postgresql://old.invalid/db' }),
    ['postgresql://new.invalid/db']);
  assert.throws(() => callDeliveryDatabase({}, 'project', { x: 1 }, { exec: () => '', log: () => {}, dbImage: { pulled: true } }),
    /FLEET_DELIVERY_DATABASE_NOT_CONFIGURED/);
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
    callDeliveryDatabase({ WHIMWREN_FLEET_DATABASE_URL: 'postgresql://fixture.invalid/db' }, operation, fields, { exec, dbImage: { pulled: false } });
  const code = await acceptMain(['delivery'], {}, { stdin: JSON.stringify(input), write: () => {}, error: text => errors.push(text) }, { database });
  assert.equal(code, 1);
  const joined = errors.join('');
  assert.match(joined, /image_pull_failed|DB_IMAGE_UNAVAILABLE/);
  assert.doesNotMatch(joined, /fixture\.invalid/);
});

test('R3 同一 dbImage 的第二次库调用不再 pull', () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push(args); return args[0] === 'pull' ? '' : JSON.stringify({ status: 'ok' }); };
  const env = { WHIMWREN_FLEET_DATABASE_URL: 'postgresql://fixture.invalid/db' };
  const dbImage = { pulled: false };
  callDeliveryDatabase(env, 'project', { x: 1 }, { exec, log: () => {}, dbImage });
  callDeliveryDatabase(env, 'project', { x: 1 }, { exec, log: () => {}, dbImage });
  assert.equal(calls.filter(args => args[0] === 'pull').length, 1);
  assert.equal(dbImage.pulled, true);
});

// 25282558 出包前逐环演算（D:/w/tmp/PLAN-ringwalk-20261210.md §5、§6 A 与 D、§8 “门”）。名册行带着 DESK 12-10 现场形态的 facts：
// A：delivery 开 Owner 请求前逐环演算，一次报全且门拒（不开请求）；修前门不读 facts，照开请求。
// D：同一 fixture 经 采集 → 心跳载荷 → 名册行 facts → 门 全链往返，门的判定与节点本地判定相同（门 dot-source 同一份 package-lifecycle.ps1）。
// 判定用工作树里的候选代码（生产按 candidate.commit 从 git 取）；要 pwsh，机器上没有就跳过并说明。
const RESIDENT = new URL('../../work/independent-ci-resident-v1/', import.meta.url);
const readCandidateFile = rel => fs.readFile(new URL(rel, RESIDENT));
const RW_NOW = Date.parse('2026-12-11T05:00:00Z');
const rwIso = ms => new Date(ms).toISOString();
const SEAL = { version: 'g20261211200000', requestSha256: 'c'.repeat(64) };
const NEWER_PACKAGE = 'g20261211200000', COLLECTORLESS_PACKAGE = 'g20261211130659';
const noPwsh = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { windowsHide: true }).status === 0
  ? false : '本机没有 pwsh（门的判定靠它 dot-source package-lifecycle.ps1）';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
async function rwScratch(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ringwalk-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function ringwalkCaseA(t) {
  const value = await deskFacts(await rwScratch(t), RW_NOW);
  // 上一包已带采集器（新于 g20261211130659）：照拒，不是首次引入那一代的只记录。
  const doc = registryDoc(CANDIDATE, { observedAt: rwIso(RW_NOW), previousSeal: SEAL,
    nodes: [deskRow(value, { receivedAt: rwIso(RW_NOW - 60_000) })] });
  const calls = [], errors = [];
  const database = async operation => { calls.push(operation); return operation === 'project' ? doc : { status: 'pending' }; };
  const input = { action: 'fleet.accept', delivery: { operation: 'open', candidate: CANDIDATE } };
  const code = await acceptMain(['delivery'], {}, { stdin: JSON.stringify(input), write: () => {}, error: text => errors.push(text) },
    { database, clock: () => RW_NOW, readCandidateFile });
  return { code, calls, text: errors.join('') };
}

test('25282558 A：DESK 12-10 现场的 facts 在名册上时门拒、不开请求，VHDX_IN_PROFILE 带路径报出', { skip: noPwsh }, async t => {
  const { code, calls, text } = await ringwalkCaseA(t);
  assert.equal(calls.includes('open'), false, `修前照开 Owner 请求：${calls.join(',')}`);
  assert.equal(code, 1);
  assert.match(text, /::error title=节点交付预检::FLEET_DELIVERY_PREFLIGHT_REFUSED: FLEET_RINGWALK_REFUSED\n/);
  assert.ok(text.includes(`COMPANION_PROFILE_REBUILD_REFUSED DESK: VHDX_IN_PROFILE:${DESK_VHDX}`), text);
  // 清单不完整一项同一次报出
  assert.ok(text.includes('FLEET_LOCAL_INVENTORY_INCOMPLETE DESK: '), text);
});

// 采集器 v2（PLAN-25282558-gate-fix-20261211 三 (a)(b)）：操作者库的 1009 细节（operatorWslFailure，码在冒号处截断）与伴随 WSL 记录一项
// （companion-wsl-record.mjs，门与 install.mjs judgeNode 同一份判定）同一次报出。
test('25282558 A（全量）：一次报出 hive 1009、VHDX_IN_PROFILE、伴随 WSL 记录三项', { skip: noPwsh }, async t => {
  const { code, text } = await ringwalkCaseA(t);
  assert.equal(code, 1);
  for (const item of ['FLEET_LOCAL_INVENTORY_INCOMPLETE DESK: FLEET_WSL_OWNER_HIVE_UNAVAILABLE', `VHDX_IN_PROFILE:${DESK_VHDX}`, 'NODE_COMPANION_WSL_RECORD_REFUSED']) {
    assert.ok(text.includes(item), `${item} 没报出：${text}`);
  }
});

const runNode = () => new Promise((resolve, reject) => execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-File', fileURLToPath(new URL('work/independent-ci-resident-v1/rollout/fleet/test/ringwalk-node.ps1', new URL('../../', import.meta.url)))],
{ windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, out) => (error ? reject(error) : resolve(JSON.parse(String(out).replace(/^\uFEFF/, ''))))));
// 节点一侧：有 Windows PowerShell 5.1 就现跑（并核 fixture 的探针与钉住的拒绝码没变），没有就用钉住的那份。
async function nodeSide() {
  if (process.platform !== 'win32') return { probe: DESK_PROBE, codes: DESK_NODE_CODES };
  const local = await runNode();
  // ciRoot、journalRoot 随跑测试的环境变（套件给每次跑一套临时根），inventory.operatorSid 是跑测试的账户（ringwalk-node.ps1 不传
  // -OperatorSid，读 GetCurrent），都不是现场事实；其余逐项相同。
  const probe = { ...local.probe, ciRoot: DESK_PROBE.ciRoot, journalRoot: DESK_PROBE.journalRoot,
    inventory: { ...local.probe.inventory, operatorSid: DESK_PROBE.inventory.operatorSid } };
  assert.deepEqual(probe, JSON.parse(JSON.stringify(DESK_PROBE)), '节点采集与 fixture 不是同一份现场');
  assert.deepEqual(local.verdict.codes, [...DESK_NODE_CODES], '节点本地判定与钉住的不同');
  return { probe, codes: local.verdict.codes };
}
const deskRecipient = { id: DESK_NODE_ID, node: 'DESK' };
const rwRegistry = (rows, previousSeal = SEAL) => ({ observedAt: rwIso(RW_NOW), previousSeal, nodes: rows });
// 动态取：修前没有这两个导出时只红用到它们的用例，本文件其余用例照跑。
const preflight = () => import('../../work/independent-ci-resident-v1/rollout/fleet/delivery-preflight.mjs');
const rwGate = async (doc, judge, recipients = [deskRecipient]) =>
  (await preflight()).fleetRingwalk({ registry: doc, recipients, judge, now: RW_NOW });
const pwshRingwalkJudge = async options => (await preflight()).pwshRingwalkJudge(options);

async function deskRoundTrip(t) {
  const local = await nodeSide();
  const value = await deskFacts(await rwScratch(t), RW_NOW, local.probe);
  const result = await rwGate(rwRegistry([deskRow(value, { receivedAt: rwIso(RW_NOW - 60_000) })]), await pwshRingwalkJudge({ readCandidateFile }));
  return { local, result, codes: result.verdicts.find(v => v.id === DESK_NODE_ID)?.refusals.map(r => r.code) ?? [] };
}
const head = code => code.split(':')[0];

test('25282558 D：采集 → 心跳载荷 → 名册行 facts → 门 往返，门与节点本地判定拒同样几类，重建一类逐项相同', { skip: noPwsh }, async t => {
  const { local, result, codes } = await deskRoundTrip(t);
  assert.equal(result.status, 'REFUSED', JSON.stringify(result));
  assert.deepEqual(codes.map(head), [...local.codes, ...DESK_INSTALL_CODES].map(head));
  const rebuild = code => code.startsWith('COMPANION_PROFILE_REBUILD_REFUSED:');
  assert.deepEqual(codes.filter(rebuild), local.codes.filter(rebuild));
  assert.ok(result.problems.some(p => p.reason === 'COMPANION_PROFILE_REBUILD_REFUSED' && p.detail === `VHDX_IN_PROFILE:${DESK_VHDX}`),
    JSON.stringify(result.problems));
});

// 节点本地两处判定：清理前置（Invoke-FleetCleanupPreflight，ringwalk-node.ps1 现跑）与 install.mjs readNode（伴随 WSL 记录，钉在
// DESK_INSTALL_CODES，test/fleet-facts.test.mjs 核它与 judgeNode 一致）；门按同一顺序报。
test('25282558 D（全量）：门的拒绝码与节点本地拒绝码逐项相同', { skip: noPwsh }, async t => {
  const { local, codes } = await deskRoundTrip(t);
  assert.deepEqual(codes, [...local.codes, ...DESK_INSTALL_CODES]);
});

const OTHER = { id: '0a1b2c3d-0000-4000-8000-0000000012b0', node: 'TURING' };
const judgeNothing = async nodes => nodes.map(({ id }) => ({ id, refusals: [], notEvaluated: [] }));

test('25282558 §5 心跳不新鲜的节点标未演算、只能真跑，其余节点照常演算放行', async t => {
  const value = await deskFacts(await rwScratch(t), RW_NOW);
  const judged = [];
  const judge = async nodes => { judged.push(...nodes.map(n => n.id)); return judgeNothing(nodes); };
  const stale = deskRow(value, { receivedAt: rwIso(RW_NOW - 16 * 60_000) });
  const fresh = { ...deskRow(value, { receivedAt: rwIso(RW_NOW - 60_000) }), id: OTHER.id, name: OTHER.node };
  const result = await rwGate(rwRegistry([stale, fresh]), judge, [deskRecipient, OTHER]);
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.deepEqual(judged, [OTHER.id]);
  assert.deepEqual(result.unjudged, [{ id: DESK_NODE_ID, node: 'DESK', detail: 'HEARTBEAT_STALE' }]);
  // 从没见过心跳的节点同样只能真跑
  const unseen = { ...deskRow(null), residentSeen: false };
  assert.equal((await rwGate(rwRegistry([unseen]), judge)).status, 'PASS');
});

test('25282558 §5 在岗节点没有新鲜 facts 一律拒 FLEET_RINGWALK_FACTS_MISSING，多台一次报全（回归守卫：代次晚于界线、心跳新鲜、facts=null 仍拒）', async t => {
  const value = await deskFacts(await rwScratch(t), RW_NOW);
  const fresh = rwIso(RW_NOW - 60_000);
  const older = { ...deskRow(value, { receivedAt: fresh, currentHeartbeat: false }), id: OTHER.id, name: OTHER.node };
  const result = await rwGate(rwRegistry([deskRow(null, { lastHeartbeatAt: fresh, packageVersion: NEWER_PACKAGE }), older]), judgeNothing, [deskRecipient, OTHER]);
  assert.equal(result.status, 'REFUSED');
  assert.deepEqual(result.problems.map(p => [p.node, p.reason, p.detail]),
    [['DESK', 'FLEET_RINGWALK_FACTS_MISSING', 'NO_FACTS'], ['TURING', 'FLEET_RINGWALK_FACTS_MISSING', 'NOT_IN_LATEST_HEARTBEAT']]);
});

// R1：心跳是新的（1 分钟前），facts 是 16 分钟前那拍带的（之后的心跳没带 facts）：这是 Broker facts 读不出时的常态，要拒，不是“心跳过期”。
test('25282558 R1 心跳新鲜、facts 是 16 分钟前旧拍（currentHeartbeat=false）：拒 NOT_IN_LATEST_HEARTBEAT，不判成 HEARTBEAT_STALE', async t => {
  const value = await deskFacts(await rwScratch(t), RW_NOW);
  const row = deskRow(value, { receivedAt: rwIso(RW_NOW - 16 * 60_000), currentHeartbeat: false, lastHeartbeatAt: rwIso(RW_NOW - 60_000) });
  const result = await rwGate(rwRegistry([row]), judgeNothing);
  assert.equal(result.status, 'REFUSED', JSON.stringify(result));
  assert.deepEqual(result.problems.map(p => [p.reason, p.detail]), [['FLEET_RINGWALK_FACTS_MISSING', 'NOT_IN_LATEST_HEARTBEAT']]);
  assert.deepEqual(result.unjudged, []);
});

// R2：早已离线（最后心跳 2 小时前）、从没报过 facts 的节点：未演算放行，不锁死修它所需的包。
test('25282558 R2 心跳 2 小时前、facts=null、residentSeen=true：记 HEARTBEAT_STALE 未演算并放行', async () => {
  const row = deskRow(null, { lastHeartbeatAt: rwIso(RW_NOW - 2 * 3_600_000), packageVersion: NEWER_PACKAGE });
  const result = await rwGate(rwRegistry([row]), judgeNothing);
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.deepEqual(result.unjudged, [{ id: DESK_NODE_ID, node: 'DESK', detail: 'HEARTBEAT_STALE' }]);
});

test('25282558 心跳新鲜但最后心跳时刻读不出：按 FACTS_MISSING 拒（HEARTBEAT_AT_UNKNOWN）', async () => {
  const result = await rwGate(rwRegistry([deskRow(null, { lastHeartbeatAt: null })]), judgeNothing);
  assert.deepEqual([result.status, ...result.problems.map(p => p.detail)], ['REFUSED', 'HEARTBEAT_AT_UNKNOWN']);
});

// R4：按节点判代次：节点自己还在 ≤g20261211130659（没有采集器）时交不出 facts，是未演算而不是拒（否则锁死给它升级的包）。
test('25282558 R4 上一封印晚于界线，但节点自己在没有采集器的代、心跳新鲜、facts=null：PASS 并记 NO_COLLECTOR', async () => {
  const fresh = rwIso(RW_NOW - 60_000);
  for (const packageVersion of [COLLECTORLESS_PACKAGE, 'g20261210000000', null]) {
    const result = await rwGate(rwRegistry([deskRow(null, { lastHeartbeatAt: fresh, packageVersion })], SEAL), judgeNothing);
    assert.equal(result.status, 'PASS', `${packageVersion}: ${JSON.stringify(result)}`);
    assert.deepEqual(result.unjudged, [{ id: DESK_NODE_ID, node: 'DESK', detail: 'NO_COLLECTOR' }]);
  }
});

// R5：v1 采集器读的是 SYSTEM 的 hive，OPERATOR_WSL 是假象；collectorVersion<2 的 facts 不演算。
test('25282558 R5 facts 的 collectorVersion=1（DESK fixture 原样）：记 COLLECTOR_OUTDATED 未演算并放行', async t => {
  const value = await deskFacts(await rwScratch(t), RW_NOW, DESK_PROBE, 1);
  assert.equal(value.collectorVersion, 1);
  const judged = [];
  const judge = async nodes => { judged.push(...nodes); return judgeNothing(nodes); };
  const result = await rwGate(rwRegistry([deskRow(value, { receivedAt: rwIso(RW_NOW - 60_000) })]), judge);
  assert.equal(result.status, 'PASS', JSON.stringify(result));
  assert.deepEqual(result.unjudged, [{ id: DESK_NODE_ID, node: 'DESK', detail: 'COLLECTOR_OUTDATED' }]);
  assert.deepEqual(judged, []);
});

test('25282558 没有“只记录”这一档：判出来的项一律拒（不论上一封印是哪一代）', async t => {
  const value = await deskFacts(await rwScratch(t), RW_NOW);
  const judge = async nodes => nodes.map(({ id }) => ({ id, notEvaluated: [],
    refusals: [{ code: 'COMPANION_PROFILE_REBUILD_REFUSED:VHDX_IN_PROFILE', items: [`VHDX_IN_PROFILE:${DESK_VHDX}`] }] }));
  const rows = [deskRow(value, { receivedAt: rwIso(RW_NOW - 60_000) })];
  for (const seal of [{ version: COLLECTORLESS_PACKAGE }, null, SEAL]) {
    assert.equal((await rwGate(rwRegistry(rows, seal), judge)).status, 'REFUSED');
  }
});

test('25282558 判定跑不起来（pwsh 缺、候选文件读不出）按节点报 FLEET_RINGWALK_JUDGE_FAILED，不放行', async t => {
  const value = await deskFacts(await rwScratch(t), RW_NOW);
  const judge = await pwshRingwalkJudge({ readCandidateFile, pwsh: path.join(os.tmpdir(), 'no-such-pwsh') });
  const result = await rwGate(rwRegistry([deskRow(value, { receivedAt: rwIso(RW_NOW - 60_000) })]), judge);
  assert.equal(result.status, 'REFUSED');
  assert.deepEqual(result.problems.map(p => p.reason), ['FLEET_RINGWALK_JUDGE_FAILED']);
});
