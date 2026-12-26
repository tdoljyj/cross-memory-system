// Task 4a: the node proves for itself that its Linux side is used once and thrown away (DESIGN §70.7): the companion's lane runs the root
// tool's `selfcheck` between batches, keeps the answer whole in upgrade\mailbox\responses\selfcheck.json, and the resident shows it in
// status /8 `versions.selfcheck` (a failure is also a notice). End to end over the real mailbox directory, the real lane and the real
// status reader; the only fake is `wsl --user root --exec <linux tool> selfcheck`, which answers what the real tool prints.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../src/canonical.mjs';
import { COMPANION_CONFIG_CONTRACT, UpgradeLane, argv, validateCompanionConfig } from '../src/companion.mjs';
import { STATUS_CONTRACT, StatusBoard, parseStatus, readVersionState } from '../src/status.mjs';
import { LINUX_SELFCHECK_CONTRACT, SELFCHECK_BUSY_RETRY_MS, SELFCHECK_DUE_FILE, SELFCHECK_FILE, SELFCHECK_FRESH_MS, SELFCHECK_REFRESH_MS, readSelfcheck } from '../src/selfcheck.mjs';
import { UpgradeMailbox } from '../src/upgrade-mailbox.mjs';
import { validatePolicy } from '../src/policy.mjs';
import { TEST_NODE, TEST_NODE_SHA, rawPolicy, tempRoot } from './helpers.mjs';

const T0 = Date.parse('2026-11-15T08:00:00Z');
const policy = validatePolicy(rawPolicy());
const cfg = validateCompanionConfig({ contract: COMPANION_CONFIG_CONTRACT, node: TEST_NODE, nodeProfileSha256: TEST_NODE_SHA, wslExe: 'C:\\Windows\\System32\\wsl.exe',
  powershellExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', relayScript: 'C:\\ProgramData\\WhimwrenIndependentCI\\resident\\source\\x\\relay-public.ps1',
  bundleScript: 'C:\\ProgramData\\WhimwrenIndependentCI\\resident\\source\\x\\build-bundle.ps1', windowsSpool: 'C:\\ProgramData\\WhimwrenIndependentCI\\formal-spool',
  distribution: 'Ubuntu-24.04', bridgeManifestSha256: '9'.repeat(64), linuxTool: '/opt/whimwren-independent-ci/resident-v1/bin/whimwren-ci-resident-linux' });

// What the real tool prints for the two states it can answer with (linux/bin/whimwren-ci-resident-linux#selfcheck).
const done = (view = {}, containers = {}) => ({ contract: LINUX_SELFCHECK_CONTRACT, at: new Date(T0).toISOString(), state: 'DONE',
  view: { ok: true, code: null, failures: [], ...view }, containers: { count: 0, code: null, ...containers } });
const busy = { contract: LINUX_SELFCHECK_CONTRACT, at: new Date(T0).toISOString(), state: 'BUSY' };

async function node(t) {
  const root = await tempRoot(t);
  let now = T0;
  const box = await UpgradeMailbox.open(path.join(root, 'upgrade', 'mailbox'), () => now);
  const linux = { answer: done(), exit: 0, calls: [] };
  const run = async (a, o) => {
    const linuxArgv = a.slice(11);
    linux.calls.push({ argv: linuxArgv, timeoutMs: o?.timeoutMs });
    if (linuxArgv[0] !== cfg.linuxTool || linuxArgv[1] !== 'selfcheck') return { code: 1, stdout: '' };
    return { code: linux.exit, stdout: typeof linux.answer === 'string' ? linux.answer : JSON.stringify(linux.answer) + '\n' };
  };
  const lane = new UpgradeLane({ cfg, mailbox: box, run, clock: () => now });
  return { root, box, lane, linux, advance: ms => { now += ms; }, now: () => now,
    state: () => readVersionState({ root, policy, clock: () => now }) };
}

test('selfcheck: the fixed root argv is the tool\'s selfcheck and nothing else', () => {
  assert.deepEqual(argv(cfg).selfcheck(), [cfg.wslExe, '--distribution', cfg.distribution, '--user', 'root', '--exec', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LANG=C',
    'LC_ALL=C', cfg.linuxTool, 'selfcheck']);
});

test('selfcheck: before the first run there is no file and no view; the first pass writes a PASS the status shows', async t => {
  const h = await node(t);
  assert.equal((await h.state()).view.selfcheck, null);
  assert.equal(await h.lane.selfcheckStep(), true);
  assert.deepEqual(h.linux.calls.map(c => c.argv.slice(1)), [['selfcheck']]);
  assert.ok(h.linux.calls[0].timeoutMs <= 150_000);
  const s = await h.state();
  assert.deepEqual(s.view.selfcheck, { observedAt: new Date(T0).toISOString(), result: 'PASS', viewOk: true, viewCode: null, failures: [], containers: 0, containerCode: null });
  assert.deepEqual(s.notices, []);
  // due again only after SELFCHECK_REFRESH_MS
  h.advance(SELFCHECK_REFRESH_MS - 1);
  assert.equal(await h.lane.selfcheckStep(), false);
  assert.equal(h.linux.calls.length, 1);
  h.advance(1);
  assert.equal(await h.lane.selfcheckStep(), true);
  assert.equal(h.linux.calls.length, 2);
});

test('selfcheck: a failing view probe is reported with the check\'s own codes, as FAIL and as a notice', async t => {
  const h = await node(t);
  h.linux.answer = done({ ok: false, code: 'WORKER_VIEW_CHECK_FAILED', failures: ['EARLIER_ARCHIVES_VISIBLE', 'WINDOWS_PATHS_VISIBLE'] });
  assert.equal(await h.lane.selfcheckStep(), true);
  const s = await h.state();
  assert.equal(s.view.selfcheck.result, 'FAIL');
  assert.equal(s.view.selfcheck.viewOk, false);
  assert.equal(s.view.selfcheck.viewCode, 'WORKER_VIEW_CHECK_FAILED');
  assert.deepEqual(s.view.selfcheck.failures, ['EARLIER_ARCHIVES_VISIBLE', 'WINDOWS_PATHS_VISIBLE']);
  assert.deepEqual(s.notices.map(n => [n.kind, n.code]), [['selfcheck-failed', 'WORKER_VIEW_CHECK_FAILED']]);
  // 已删：原来还要看 PR 页文本（pr-status.mjs#events）里带出同一个码；pr-status.mjs 随常驻执行器在 PR-A 删除，
  // 自检结果现在只经 status.json 的 view.selfcheck 与通知（上面两行）被读。
});

test('selfcheck: a leftover labelled container between batches is reported as it is (the count), and an unreadable list is a failure, never zero', async t => {
  const h = await node(t);
  h.linux.answer = done({}, { count: 2 });
  await h.lane.selfcheckStep();
  let s = await h.state();
  assert.deepEqual([s.view.selfcheck.result, s.view.selfcheck.containers, s.view.selfcheck.viewOk], ['FAIL', 2, true]);
  assert.deepEqual(s.notices.map(n => [n.kind, n.code]), [['selfcheck-failed', 'EARLIER_CONTAINER_PRESENT']]);
  h.advance(SELFCHECK_REFRESH_MS);
  h.linux.answer = done({}, { count: null, code: 'DOCKER_READ_UNCONFIRMED' });
  await h.lane.selfcheckStep();
  s = await h.state();
  assert.deepEqual([s.view.selfcheck.result, s.view.selfcheck.containers, s.view.selfcheck.containerCode], ['FAIL', null, 'DOCKER_READ_UNCONFIRMED']);
  // the next clean answer clears both
  h.advance(SELFCHECK_REFRESH_MS);
  h.linux.answer = done();
  await h.lane.selfcheckStep();
  s = await h.state();
  assert.deepEqual([s.view.selfcheck.result, s.notices], ['PASS', []]);
});

test('selfcheck: BUSY, a refusal, a timeout and torn output write nothing (the old result stays, its age tells) and are tried again after a minute', async t => {
  const h = await node(t);
  await h.lane.selfcheckStep();
  const first = await fs.readFile(path.join(h.box.responses, SELFCHECK_FILE), 'utf8');
  for (const bad of [{ answer: busy }, { answer: { status: 'REFUSED', code: 'SYSTEMCTL_LIST_UNCONFIRMED' }, exit: 1 }, { answer: '{"contract":' }, { answer: done({ ok: 'yes' }) },
    { answer: { ...done(), contract: 'other/1' } }]) {
    h.advance(SELFCHECK_REFRESH_MS);
    Object.assign(h.linux, { exit: 0, ...bad });
    const calls = h.linux.calls.length;
    assert.equal(await h.lane.selfcheckStep(), false);
    assert.equal(h.linux.calls.length, calls + 1);
    assert.equal(await fs.readFile(path.join(h.box.responses, SELFCHECK_FILE), 'utf8'), first);
    assert.equal(await h.lane.selfcheckStep(), false, 'not again within the retry time');
    assert.equal(h.linux.calls.length, calls + 1);
    h.advance(SELFCHECK_BUSY_RETRY_MS - 1);
    assert.equal(await h.lane.selfcheckStep(), false);
    assert.equal(h.linux.calls.length, calls + 1);
    h.advance(1);
  }
  // after the last bad answer the next due run (a minute on) succeeds
  Object.assign(h.linux, { exit: 0, answer: done() });
  assert.equal(await h.lane.selfcheckStep(), true);
});

// Task d9f98014: the installer drops a one-shot "selfcheck due" marker next to selfcheck.json after verify_started's receipt was read
// back, so a returning node runs the check at once instead of waiting for the next SELFCHECK_REFRESH_MS tick. The marker bypasses the
// ten-minute gate (the BUSY retry gate still holds) and is cleared only when a run actually wrote a result.
const marker = dir => path.join(dir, SELFCHECK_DUE_FILE);
const hasMarker = async dir => fs.stat(marker(dir)).then(() => true, () => false);

test('selfcheck: the due marker makes the check run at once, renews the file and is deleted only by a written result', async t => {
  const h = await node(t);
  assert.equal(await h.lane.selfcheckStep(), true);
  const first = await fs.readFile(path.join(h.box.responses, SELFCHECK_FILE), 'utf8');
  // less than SELFCHECK_REFRESH_MS since the last result: without the marker the check would not be due
  h.advance(60_000);
  await fs.writeFile(marker(h.box.responses), '');
  assert.equal(await h.lane.selfcheckStep(), true);
  assert.equal(h.linux.calls.length, 2);
  const renewed = await fs.readFile(path.join(h.box.responses, SELFCHECK_FILE), 'utf8');
  assert.notEqual(renewed, first);
  assert.equal(JSON.parse(renewed).observedAt, new Date(T0 + 60_000).toISOString());
  assert.equal(await hasMarker(h.box.responses), false, 'the written result clears the marker');
});

test('selfcheck: a BUSY answer keeps the due marker and the lane retries after SELFCHECK_BUSY_RETRY_MS', async t => {
  const h = await node(t);
  assert.equal(await h.lane.selfcheckStep(), true);
  h.advance(SELFCHECK_BUSY_RETRY_MS + 1);
  await fs.writeFile(marker(h.box.responses), '');
  h.linux.answer = busy;
  assert.equal(await h.lane.selfcheckStep(), false);
  assert.equal(await hasMarker(h.box.responses), true, 'a BUSY run keeps the marker');
  const calls = h.linux.calls.length;
  assert.equal(await h.lane.selfcheckStep(), false, 'the retry gate still holds');
  assert.equal(h.linux.calls.length, calls);
  h.advance(SELFCHECK_BUSY_RETRY_MS);
  h.linux.answer = done();
  assert.equal(await h.lane.selfcheckStep(), true);
  assert.equal(await hasMarker(h.box.responses), false, 'the retried result clears the marker');
});

test('selfcheck: without the marker the regular cadence holds (not due before SELFCHECK_REFRESH_MS)', async t => {
  const h = await node(t);
  assert.equal(await h.lane.selfcheckStep(), true);
  h.advance(SELFCHECK_REFRESH_MS - 1);
  assert.equal(await h.lane.selfcheckStep(), false);
  assert.equal(h.linux.calls.length, 1);
});

test('selfcheck: a result nobody renewed is STALE (never the old verdict) and raises no notice', async t => {
  const h = await node(t);
  h.linux.answer = done({ ok: false, code: 'WORKER_VIEW_CHECK_FAILED', failures: [] });
  await h.lane.selfcheckStep();
  assert.equal((await h.state()).view.selfcheck.result, 'FAIL');
  h.advance(SELFCHECK_FRESH_MS + 1);
  const s = await h.state();
  assert.equal(s.view.selfcheck.result, 'STALE');
  assert.deepEqual(s.notices, []);
});

test('selfcheck: a node without the upgrade mailbox, a failing helper or a bad file never throws and never stops anything', async t => {
  const root = await tempRoot(t);
  const lane = new UpgradeLane({ cfg, run: async () => { throw new Error('wsl gone'); }, clock: () => T0, openMailbox: async () => { throw new Error('absent'); } });
  assert.equal(await lane.selfcheckStep(), false);
  const h = await node(t);
  h.lane.run = async () => { throw new Error('wsl gone'); };
  assert.equal(await h.lane.selfcheckStep(), false);
  await fs.writeFile(path.join(h.box.responses, SELFCHECK_FILE), '{"torn":');
  assert.equal(await readSelfcheck(h.box.responses), null);
  const s = await readVersionState({ root: h.root, policy, clock: () => T0 });
  assert.equal(s.view.selfcheck, null);
  assert.deepEqual(s.notices, []);
  assert.ok(root);
});

test('selfcheck: status /8 carries it through the board and the reader; a status without it (an older executor) reads as null', async () => {
  const board = new StatusBoard({ clock: () => T0 });
  const view = { upgradeOrdinal: 2, windows: { packageManifestSha256: 'c'.repeat(64), residentManifestSha256: 'a'.repeat(64), ciSourceManifestSha256: 'b'.repeat(64), policySha256: null },
    linux: null, consistent: null, upgrade: null,
    selfcheck: { observedAt: new Date(T0).toISOString(), result: 'FAIL', viewOk: false, viewCode: 'WORKER_VIEW_CHECK_FAILED', failures: ['EARLIER_ARCHIVES_VISIBLE', 'not a code'], containers: 0, containerCode: null } };
  board.setVersions(view);
  const parsed = parseStatus(Buffer.from(JSON.stringify(board.snapshot())));
  assert.equal(parsed.versions.selfcheck.result, 'FAIL');
  assert.deepEqual(parsed.versions.selfcheck.failures, ['EARLIER_ARCHIVES_VISIBLE']);
  board.setVersions({ ...view, selfcheck: { result: 'PASS' } });
  assert.equal(parseStatus(Buffer.from(JSON.stringify(board.snapshot()))).versions.selfcheck, null);
  assert.equal(STATUS_CONTRACT, 'whimwren.independent-ci.resident-status/8');
});

async function statusBytes(state) {
  const board = new StatusBoard({ clock: () => T0 });
  board.setVersions(state.view);
  board.update({ notices: state.notices });
  return Buffer.from(JSON.stringify(board.snapshot()));
}

test('selfcheck: the file is the canonical document the lane wrote, nothing else in it', async t => {
  const h = await node(t);
  await h.lane.selfcheckStep();
  const doc = JSON.parse(await fs.readFile(path.join(h.box.responses, SELFCHECK_FILE), 'utf8'));
  assert.equal(await fs.readFile(path.join(h.box.responses, SELFCHECK_FILE), 'utf8'), canonicalJson(doc) + '\n');
  assert.deepEqual(Object.keys(doc).sort(), ['at', 'containers', 'contract', 'observedAt', 'view']);
});

// Task d8cca54f (PR-1): the generic package's name. Old: g + six digits (g000001..g000037). New: g + year + MMDDHHMMSS in Beijing time.
// The number after the g is the generation; names are compared as BigInt.
const FUTURE_YEAR = '1' + '0'.repeat(90);   // 10^90: 91 digits; with the fixed ten the number has 101 digits
const HUGE = `g${FUTURE_YEAR}0101000000`;

test('版本进位：秒、分、时、日、月、年、闰年与世纪年', async () => {
  const { nextPackageVersion } = await import('../src/selfcheck.mjs');
  const ms = 0;   // 1970: always behind these names, so the +1 second carry decides
  for (const [last, next] of [['g20261231235959', 'g20270101000000'], ['g20280228235959', 'g20280229000000'],
    ['g21000228235959', 'g21000301000000'], ['g20000228235959', 'g20000229000000'], ['g20261205000959', 'g20261205001000'],
    ['g20261205005959', 'g20261205010000'], ['g20260430235959', 'g20260501000000']]) assert.equal(nextPackageVersion(last, ms), next, last);
  // the clock decides when it is ahead of the last name; a name that is not a timestamp (or none) never holds it back
  assert.equal(nextPackageVersion('g000037', Date.parse('2026-12-04T16:09:00.400Z')), 'g20261205000900');
  assert.equal(nextPackageVersion(null, Date.parse('2026-12-04T16:09:00.400Z')), 'g20261205000900');
  assert.equal(nextPackageVersion('g20261205000900', Date.parse('2026-12-04T16:09:00.400Z')), 'g20261205000901');
  assert.equal(nextPackageVersion('g20261205001000', Date.parse('2026-12-04T16:05:00Z')), 'g20261205001001');
});

test('版本一万年：g99991231235959 加一秒得 g100000101000000，比较键在前者之后', async () => {
  const s = await import('../src/selfcheck.mjs');
  assert.equal(s.nextPackageVersion('g99991231235959', 0), 'g100000101000000');
  assert.equal(s.compareVersion('g100000101000000', 'g99991231235959'), 1);
  assert.equal(s.compareVersion('g99991231235959', 'g100000101000000'), -1);
  assert.equal(s.compareVersion('g000037', 'g20261205000900'), -1);
  assert.equal(s.versionOrderOf('g100000101000000'), 100000101000000n);
});

// b886f783 PR-D（用例 7）：v 前缀分配；产出必须过 VERSION，溢出与前缀集合外的串一律 VERSION_ORDER_REFUSED。
test('v 前缀：正常产出通过 VERSION；g99991231235959 加一秒在 v 下溢出被拒；前缀不在集合内抛错', async () => {
  const s = await import('../src/selfcheck.mjs');
  assert.deepEqual([...s.VERSION_PREFIXES], ['g', 'v']);
  const ms = Date.parse('2026-12-04T16:09:00.400Z');
  const produced = s.nextPackageVersion(null, ms, 'v');
  assert.equal(produced, 'v20261205000900');
  assert.ok(s.VERSION.test(produced), produced);
  assert.equal(s.nextPackageVersion('g20261205000900', ms, 'v'), 'v20261205000901');
  assert.throws(() => s.nextPackageVersion('g99991231235959', 0, 'v'), { message: /VERSION_ORDER_REFUSED/ });
  assert.throws(() => s.packageVersionAt(ms, 'x'), { message: /VERSION_ORDER_REFUSED/ });
  assert.throws(() => s.nextPackageVersion(null, ms, 'v2'), { message: /VERSION_ORDER_REFUSED/ });
});

test('版本超过 2^53：Number 分不开的两个名字按 BigInt 分得开', async () => {
  const s = await import('../src/selfcheck.mjs');
  const [a, b] = ['g9007200101000000', 'g9007200101000001'];
  assert.equal(Number(a.slice(1)), Number(b.slice(1)));
  assert.equal(s.compareVersion(a, b), -1);
  assert.equal(s.compareVersion(b, a), 1);
  assert.equal(s.compareVersion(a, a), 0);
  assert.notEqual(s.versionOrderOf(a), s.versionOrderOf(b));
});

test('版本超过 10^15：不再有序号副本，身份只带版本串、证据 v2 只带 packageVersion', async () => {
  const s = await import('../src/selfcheck.mjs');
  const { fleetEvidencePayload } = await import('../src/fleet-delivery-evidence.mjs');
  const version = 'g1000000101000000';
  assert.equal(typeof s.versionOrderOf(version), 'bigint');
  const identity = { version, releaseTag: `fleet-node-${version}`, commit: 'a'.repeat(40),
    archiveSha256: 'b'.repeat(64), ciSourceManifestSha256: 'c'.repeat(64) };
  const parsed = s.parseInstalledPackage(identity);
  assert.deepEqual(parsed, identity);
  assert.doesNotThrow(() => JSON.stringify(s.installedPackageView('verified', parsed, null)));
  const evidence = { schemaVersion: 2, nodeId: '00000000-0000-4000-8000-000000000001', bindingGeneration: 1, installGeneration: 2,
    packageVersion: version, brokerObservedAt: '2026-12-05T00:00:00Z', linuxObservedAt: '2026-12-05T00:00:00Z' };
  for (const key of ['installReceiptSha256', 'windowsSourceSha256', 'linuxSourceSha256', 'brokerEvidenceSha256', 'linuxFactsSha256']) evidence[key] = 'd'.repeat(64);
  const payload = fleetEvidencePayload(evidence);
  assert.ok(payload, '一个 16 位的版本串照带');
  assert.doesNotThrow(() => JSON.stringify(payload));
  assert.equal(fleetEvidencePayload({ ...evidence, packageVersion: 'g1234567' }), null);
  // 安装计数器仍是普通数字（数据库封存只收数字）：16 位串不算
  assert.equal(fleetEvidencePayload({ ...evidence, bindingGeneration: '1000000000000000' }), null);
  assert.equal(fleetEvidencePayload({ ...evidence, installGeneration: '1000000000000000' }), null);
});

test('版本 100 位以上：解析、比较、显示（年份原样）、reasonsOf 摘要、文件名与 resource 正则', async () => {
  const s = await import('../src/selfcheck.mjs');
  const { reasonsOf, W1_REASON } = await import('../rollout/fleet/install.mjs');
  assert.equal(HUGE.length - 1, 101);   // 101 digits after the g
  assert.equal(s.versionOrderOf(HUGE), BigInt(HUGE.slice(1)));
  assert.equal(s.compareVersion(HUGE, 'g99991231235959'), 1);
  assert.equal(s.versionLabelOf(HUGE), `${FUTURE_YEAR}-01-01 00:00:00`);
  const reasons = reasonsOf(HUGE);
  assert.match(reasons.w1Pause, W1_REASON);
  assert.ok(reasons.pause.length < 120);
  assert.notEqual(reasonsOf(`${HUGE.slice(0, -1)}1`).w1Pause, reasons.w1Pause);
  assert.equal(JSON.stringify(reasonsOf('g20261205000900')).includes('h'.repeat(5)), false);
  assert.ok(new RegExp(`^fleet-node-(?:${s.VERSION_BODY}|${s.LEGACY_VERSION_BODY})\\.acceptance\\.json$`).test(`fleet-node-${HUGE}.acceptance.json`));
  assert.ok(s.VERSION.test(HUGE));
});

test('版本语法拒收：七位、g000000、月 13、年份前导零、日和时越界、非字符串', async () => {
  const s = await import('../src/selfcheck.mjs');
  for (const bad of ['g1234567', 'g000000', 'g20261305000000', 'g020261205000900', 'g20261232000000', 'g20261200000000', 'g20261205240000',
    'g20261205006000', 'g20261205000060', 'g00000101000000', 'g20261205000900\n', 'G20261205000900', 'g', '', null, undefined, 37, {}]) {
    assert.equal(s.versionOrderOf(bad), null, String(bad));
  }
  for (const good of ['g000001', 'g000037', 'g999999', 'g20261205000900', 'g99991231235959', 'g100000101000000']) assert.ok(s.versionOrderOf(good) > 0n, good);
  assert.throws(() => s.compareVersion('g1234567', 'g000037'), /VERSION_ORDER_REFUSED/);
});

test('版本显示：时间戳版本显示北京时间，旧编号显示原名，非法为 null', async () => {
  const { versionLabelOf, installedPackageView, parseInstalledPackage } = await import('../src/selfcheck.mjs');
  assert.equal(versionLabelOf('g20261205000900'), '2026-12-05 00:09:00');
  assert.equal(versionLabelOf('g000037'), 'g000037');
  assert.equal(versionLabelOf('g1234567'), null);
  assert.equal(versionLabelOf('g100000101000000'), '10000-01-01 00:00:00');
  const identity = { version: 'g20261205000900', releaseTag: 'fleet-node-g20261205000900', commit: 'a'.repeat(40),
    archiveSha256: 'b'.repeat(64), ciSourceManifestSha256: 'c'.repeat(64) };
  assert.equal(installedPackageView('verified', parseInstalledPackage(identity), null).display, '2026-12-05 00:09:00');
});

// task b886f783 PR-B（方案 §3、§4.2）：版本串 v<YYYYMMDDHHmmss>，旧 g 串只读兼容；比较键一律现算。
test('selfcheck：versionOrderOf(v…) > versionOrderOf(g20261212131941)', async () => {
  const s = await import('../src/selfcheck.mjs');
  assert.equal(typeof s.versionOrderOf, 'function', 'selfcheck 导出 versionOrderOf');
  assert.ok(s.versionOrderOf('v20261213093000') > s.versionOrderOf('g20261212131941'));
  assert.ok(s.versionOrderOf('g20261212131941') > s.versionOrderOf('g000040'));
  assert.equal(s.versionOrderOf('v20261213093000'), s.versionOrderOf('g20261213093000'));
  assert.equal(s.versionOrderOf('2026.11.13-5444c2ac'), null);
  assert.equal(s.versionOrderOf('g1234567'), null);
  assert.equal(s.isLegacyVersion('g20261212131941'), true);
  assert.equal(s.isLegacyVersion('v20261213093000'), false);
  assert.equal(s.compareVersion('v20261213093000', 'g20261212131941'), 1);
  assert.throws(() => s.compareVersion('v1234567', 'g000037'), /VERSION_ORDER_REFUSED/);
  assert.equal(typeof s.VERSION_BODY, 'string');
  assert.equal(typeof s.LEGACY_VERSION_BODY, 'string');
});

// task b886f783 PR-B 返修 S1：新 v 串只认服务端 20261212060000_fleet_version_v2.sql 的文法（v + 恰好四位年 + 月日时分秒，共 14 位）；
// 修前 v123456（旧 g 编号文法套到 v 上）与 5 位以上年份的 v 串被客户端接受而服务端拒绝。g 旧串文法不动。
test('selfcheck：v 串文法与服务端同一个（v123456 修前接受、修后拒绝），g 旧串不变', async () => {
  const s = await import('../src/selfcheck.mjs');
  for (const bad of ['v123456', 'v000001', 'v100000101000000', 'v02026121309300', 'v2026121309300', 'v20261305000000', 'v20261213240000']) {
    assert.equal(s.versionOrderOf(bad), null, bad);
    assert.equal(s.VERSION.test(bad), false, bad);
  }
  assert.equal(s.VERSION_BODY, 'v[1-9][0-9]{3}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]');
  assert.ok(s.versionOrderOf('v20261213093000') !== null);
  for (const legacy of ['g000037', 'g20261212131941', 'g100000101000000']) assert.ok(s.versionOrderOf(legacy) !== null, legacy);
});
