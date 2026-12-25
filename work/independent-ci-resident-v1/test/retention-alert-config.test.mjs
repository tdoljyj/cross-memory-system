import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { RetentionWatch, RETENTION_RULE } from '../src/retention.mjs';
import { rawPolicy, tempRoot } from './helpers.mjs';
import { validatePolicy } from '../src/policy.mjs';
import { SETTINGS_CONTRACT, parseRetentionSettings, readRetentionSettings } from '../src/retention-settings.mjs';
import { pruneSpool } from '../src/retention.mjs';
import { pruneArchivedUpgradeOrdinals } from '../src/upgrade-ordinal-retention.mjs';
import { RetentionNotifier } from '../src/retention-notify.mjs';
import { ReceiptChain } from '../src/receipts.mjs';
import { main as upgradeOrdinalTool } from '../tools/retention-upgrade-ordinals.mjs';

const DAY = 86_400_000;
// e1d617af (PLAN-e1d617af-retention-false-alarm-20261211 二.A): the upgrader carries every operation on to 900-terminal.json, so
// an operation directory with a UUID name and no (or a not yet written) terminal means one thing only: an upgrade in progress.
const OP = '0f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b';
const RECORD = n => JSON.stringify({ upgradeOrdinal: n, packageManifestSha256: 'a'.repeat(64), filesSha256: 'b'.repeat(64),
  residentBinPath: 'r', brokerBinPath: 'b', companionTaskArguments: 'c' });
const TERMINAL = outcome => JSON.stringify({ contract: 'x', opId: OP, seq: 900, step: 'terminal', kind: 'terminal', outcome, code: null, upgradeOrdinal: 9, grantId: null, at: '2026-11-08T08:00:00.000Z' });
const START = Date.parse('2026-11-08T08:00:00Z');
const missing = () => ({ rule: RETENTION_RULE, refused: 'RETENTION_KEEP_LIST_UNREADABLE', classes: null, protected: null,
  deferred: 0, deleted: [], deletedBytes: 0, stopped: null });

test('unreadable keep lists below the size threshold write one alert receipt per spool/day', async t => {
  await tempRoot(t);
  let now = START;
  const rows = [];
  const watch = new RetentionWatch({ policy: validatePolicy(rawPolicy()), clock: () => now,
    receipts: { append: async (type, body) => { rows.push({ type, body }); } },
    companionReady: async () => true, idle: async () => ({ ok: true }),
    pruneWindows: async () => missing(), pruneLinux: async () => ({ ok: false, code: 'RETENTION_KEEP_LIST_UNREADABLE' }),
    measureWindows: async () => ({ bytes: 1, directories: 1, complete: true }),
    measureLinux: async () => ({ ok: true, bytes: 1, directories: 1 }),
  });
  const alerts = () => rows.filter(n => n.type === 'archive-retention-alert');
  assert.equal((await watch.maybeCheck()).reminded, false, 'archive size reminder is not the missing-list alert');
  assert.equal(alerts().length, 2, 'both spool refusals must be reported');
  now += 3_600_000;
  await watch.maybeCheck();
  assert.equal(alerts().length, 2, 'same problem is bounded to once/day');
  now += DAY;
  await watch.maybeCheck();
  assert.equal(alerts().length, 4);
  assert.ok(alerts().every(n => n.body.code === 'RETENTION_KEEP_LIST_UNREADABLE' && n.body.deletesAnything === false));
});

// PLAN-d324c74e-alerts-remind-20261210 方案丙: the companion reports what the receipts of the last 24 hours say on every heartbeat
// (active()); the cloud pushes a key once and reminds daily, so nothing is remembered as notified and a restart reports it again.
test('real receipt chain: the read-only companion reports the alert on every heartbeat, also after a restart, and writes no receipt', async t => {
  const root = await tempRoot(t);
  let now = START;
  const clock = () => now;
  const receipts = await ReceiptChain.open(path.join(root, 'receipts'), clock);
  await receipts.append('archive-retention-alert', { spool: 'windows', code: 'RETENTION_KEEP_LIST_UNREADABLE', deletesAnything: false });
  const ports = { receipts: new ReceiptChain(path.join(root, 'receipts'), clock), clock };
  const keys = n => n.active().map(a => a.key);
  const first = new RetentionNotifier(ports);
  await first.step();
  assert.deepEqual(keys(first), ['retention:windows:RETENTION_KEEP_LIST_UNREADABLE']);
  assert.equal(first.active()[0].at, START, 'reported since the receipt');
  const restarted = new RetentionNotifier(ports);
  await restarted.step();
  assert.deepEqual(restarted.active(), first.active(), 'a restart reports the same alert');
  now += DAY + 60_000;
  await restarted.step();
  assert.deepEqual(keys(restarted), [], 'no receipt within 24 hours: the alert is over');
  assert.equal((await receipts.latest(['archive-retention-alert'], 8)).length, 1, 'companion wrote no service receipt');
});

test('settings hold only the contract and the protected upgrade ordinals: numbers come from the standard; empty keep is no extra protection', async t => {
  const root = await tempRoot(t), file = path.join(root, 'settings.json');
  assert.deepEqual(await readRetentionSettings(file), { ok: true, settings: {} });
  const s = { contract: SETTINGS_CONTRACT, upgradeOrdinals: { protected: ['o2-1'] } };
  assert.deepEqual(parseRetentionSettings(JSON.stringify(s)), s);
  for (const gone of [{ disk: { drives: ['C:'], thresholdBytes: 1 } }, { linux: { success: { classBudgetBytes: 0, minKeepPerClass: 1 } } }, { windows: {} },
    { emptyKeep: 'refuse' }, { upgradeOrdinals: { enabled: true, keepNewest: 3, protected: [] } }, { upgradeOrdinals: { protected: ['../x'] } }]) {
    assert.throws(() => parseRetentionSettings(JSON.stringify({ contract: SETTINGS_CONTRACT, ...gone })), /RETENTION_SETTINGS_INVALID/, JSON.stringify(gone));
  }
  await fs.writeFile(file, '{');
  assert.equal((await readRetentionSettings(file)).ok, false);
  const spool = path.join(root, 'spool'); await fs.mkdir(spool);
  const old = new Date(START - 40 * DAY);
  for (const name of ['archive-a', 'archive-b', 'archive-c', 'failed-a', 'failed-b']) {
    await fs.mkdir(path.join(spool, name)); await fs.writeFile(path.join(spool, name, 'data'), 'x'); await fs.utimes(path.join(spool, name), old, old);
  }
  const p = await pruneSpool({ spool, keep: { ok: true, entries: 0, names: new Set() }, rule: { ...RETENTION_RULE, minKeepPerClass: 1 }, now: START });
  assert.deepEqual(p.deleted.map(d => d.name).sort(), ['archive-a', 'archive-b', 'failed-a'], 'past 14/30 days, the newest of each class stays');
});

test('changed authorization stops real deletion before the first archive', async t => {
  const root = await tempRoot(t);
  for (const name of ['archive-a', 'archive-b']) {
    await fs.mkdir(path.join(root, name)); await fs.writeFile(path.join(root, name, 'x'), 'x');
  }
  const result = await pruneSpool({ spool: root, keep: { ok: true, names: new Set() },
    rule: { classBudgetBytes: 0, minKeepPerClass: 1, maxDeletesPerPass: 16 }, authorizeDelete: async () => false });
  assert.equal(result.stopped.code, 'RETENTION_SETTINGS_CHANGED'); assert.deepEqual(result.deleted, []);
  assert.equal((await fs.readdir(root)).length, 2);
});

test('archived upgrade ordinals retain three distinct newest upgrade ordinals and never touch live, rolled back or protected copies', async t => {
  const root = await tempRoot(t);
  for (const d of ['archive', 'upgrade/ops', 'upgrade-ordinals/o1', 'live']) await fs.mkdir(path.join(root, d), { recursive: true });
  await fs.writeFile(path.join(root, 'upgrade/current.json'), JSON.stringify({ upgradeOrdinal: 9 }));
  for (const name of ['o1', 'o1-1', 'o2', 'o3', 'o4', 'o4-1', 'o5', 'o1-rolled-back-op']) {
    await fs.mkdir(path.join(root, 'archive', name)); await fs.writeFile(path.join(root, 'archive', name, 'x'), 'x');
    await fs.writeFile(path.join(root, 'archive', name, 'ordinal.json'), JSON.stringify({ upgradeOrdinal: Number(/^o([0-9]+)/.exec(name)[1]),
      packageManifestSha256: 'a'.repeat(64), filesSha256: 'b'.repeat(64), residentBinPath: 'resident', brokerBinPath: 'broker', companionTaskArguments: 'companion' }));
  }
  assert.equal((await pruneArchivedUpgradeOrdinals({ root })).code, 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED', 'Owner decision: enabled, three newest plus the current');
  const result = await pruneArchivedUpgradeOrdinals({ root, allowDelete: true, settings: { upgradeOrdinals: { protected: ['o1-1'] } } });
  assert.deepEqual(result.deleted, ['o1', 'o2']);
  assert.deepEqual((await fs.readdir(path.join(root, 'archive'))).sort(), ['o1-1', 'o1-rolled-back-op', 'o3', 'o4', 'o4-1', 'o5']);
  assert.equal((await fs.stat(path.join(root, 'upgrade-ordinals/o1'))).isDirectory(), true);
  // e1d617af: an upgrade operation without its terminal record is an upgrade in progress, not a broken layout: skip, report nothing.
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '000-request.json'), REQUEST);
  for (const allowDelete of [false, true]) {
    const busy = await pruneArchivedUpgradeOrdinals({ root, allowDelete });
    assert.equal(busy.code, null, `in-flight upgrade reports no code (allowDelete ${allowDelete})`);
    assert.equal(busy.skipped, 'UPGRADE_IN_PROGRESS');
    assert.deepEqual(busy.deleted, []);
  }
  assert.deepEqual((await fs.readdir(path.join(root, 'archive'))).sort(), ['o1-1', 'o1-rolled-back-op', 'o3', 'o4', 'o4-1', 'o5'], 'nothing deleted while in flight');
});

async function upgradeOrdinalsRoot(t, { ops = true } = {}) {
  const root = await tempRoot(t);
  await fs.mkdir(path.join(root, ops ? 'upgrade/ops' : 'upgrade'), { recursive: true });
  await fs.writeFile(path.join(root, 'upgrade/current.json'), JSON.stringify({ upgradeOrdinal: 9 }));
  for (let n = 1; n <= 5; n++) {
    await fs.mkdir(path.join(root, 'archive', `o${n}`), { recursive: true });
    await fs.writeFile(path.join(root, 'archive', `o${n}`, 'ordinal.json'), RECORD(n));
  }
  return root;
}

test('upgrade in flight: review reports nothing, switch gap included', async t => {
  const root = await upgradeOrdinalsRoot(t);
  let now = START;
  const clock = () => now, receipts = await ReceiptChain.open(path.join(root, 'receipts'), clock);
  const notifier = new RetentionNotifier({ receipts, clock, reviewUpgradeOrdinals: () => pruneArchivedUpgradeOrdinals({ root }) });
  const upgradeOrdinalKeys = () => notifier.active().map(a => a.key).filter(k => k.startsWith('retention:upgrade-ordinals:'));
  const step = async () => { now += 60_000; await notifier.step(); };
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '000-request.json'), REQUEST);
  await fs.rm(path.join(root, 'upgrade/current.json'));
  await step();
  assert.deepEqual(upgradeOrdinalKeys(), [], 'operation without terminal while current.json is being switched: no alert');
  assert.equal((await pruneArchivedUpgradeOrdinals({ root, allowDelete: true })).skipped, 'UPGRADE_IN_PROGRESS');
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '900-terminal.json'), '');
  await step();
  assert.deepEqual(upgradeOrdinalKeys(), [], 'terminal created but not yet written: still in flight');
  assert.equal((await pruneArchivedUpgradeOrdinals({ root })).skipped, 'UPGRADE_IN_PROGRESS');
  await fs.rm(path.join(root, 'upgrade/ops', OP, '900-terminal.json'));
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '900-terminal.json'), TERMINAL('SUCCEEDED'));
  await fs.writeFile(path.join(root, 'upgrade/current.json'), JSON.stringify({ upgradeOrdinal: 9 }));
  await step();
  assert.deepEqual(upgradeOrdinalKeys(), ['retention:upgrade-ordinals:RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED'], 'finished upgrade: review resumes');
  const since = notifier.active().find(a => a.key.startsWith('retention:upgrade-ordinals:')).at;
  await fs.mkdir(path.join(root, 'upgrade/ops', '1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d'));
  await step();
  assert.deepEqual(upgradeOrdinalKeys(), ['retention:upgrade-ordinals:RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED'], 'a skipped review keeps the last answer');
  assert.equal(notifier.active().find(a => a.key.startsWith('retention:upgrade-ordinals:')).at, since);
});

test('real layout problems are still reported, not mistaken for an upgrade in flight', async t => {
  const noOps = await upgradeOrdinalsRoot(t, { ops: false });
  assert.equal((await pruneArchivedUpgradeOrdinals({ root: noOps })).code, 'RETENTION_UPGRADE_ORDINALS_BOUNDARY_UNCONFIRMED', 'archive without upgrade/ops');
  const failed = await upgradeOrdinalsRoot(t);
  await fs.mkdir(path.join(failed, 'upgrade/ops', OP));
  await fs.writeFile(path.join(failed, 'upgrade/ops', OP, '000-request.json'), REQUEST);
  await fs.writeFile(path.join(failed, 'upgrade/ops', OP, '900-terminal.json'), TERMINAL('ROLLBACK_FAILED'));
  const held = await pruneArchivedUpgradeOrdinals({ root: failed });
  assert.equal(held.code, null, 'a current rollback failure pauses the review, it does not name the archive');
  assert.equal(held.skipped, 'UPGRADE_OP_HELD');
  const foreign = await upgradeOrdinalsRoot(t);
  await fs.mkdir(path.join(foreign, 'upgrade/ops/in-flight'));
  assert.equal((await pruneArchivedUpgradeOrdinals({ root: foreign })).code, 'RETENTION_UPGRADE_ORDINALS_BOUNDARY_UNCONFIRMED', 'non-UUID operation without terminal');
  await fs.writeFile(path.join(foreign, 'upgrade/ops/in-flight/900-terminal.json'), TERMINAL('SUCCEEDED'));
  assert.equal((await pruneArchivedUpgradeOrdinals({ root: foreign })).code, 'RETENTION_UPGRADE_ORDINALS_BOUNDARY_UNCONFIRMED', 'non-UUID operation with a terminal');
  const record = await upgradeOrdinalsRoot(t);
  await fs.rm(path.join(record, 'archive/o1/ordinal.json'));
  assert.equal((await pruneArchivedUpgradeOrdinals({ root: record })).code, 'RETENTION_UPGRADE_ORDINALS_RECORD_INVALID', 'archive/o1 without ordinal.json');
});

test('unconfirmed upgrade ordinal record or changed approval deletes no archived upgrade ordinal', async t => {
  const root = await tempRoot(t), settings = { upgradeOrdinals: { protected: [] } };
  await fs.mkdir(path.join(root, 'upgrade/ops'), { recursive: true });
  await fs.writeFile(path.join(root, 'upgrade/current.json'), JSON.stringify({ upgradeOrdinal: 9 }));
  for (let n = 1; n <= 4; n++) {
    await fs.mkdir(path.join(root, 'archive', `o${n}`), { recursive: true });
    if (n > 1) await fs.writeFile(path.join(root, 'archive', `o${n}`, 'ordinal.json'), JSON.stringify({ upgradeOrdinal: n,
      packageManifestSha256: 'a'.repeat(64), filesSha256: 'b'.repeat(64), residentBinPath: 'r', brokerBinPath: 'b', companionTaskArguments: 'c' }));
  }
  assert.deepEqual((await pruneArchivedUpgradeOrdinals({ root, settings })).deleted, []);
  const file = path.join(root, 'archive/o1/ordinal.json');
  const record = { upgradeOrdinal: 99, packageManifestSha256: 'a'.repeat(64), filesSha256: 'b'.repeat(64), residentBinPath: 'r', brokerBinPath: 'b', companionTaskArguments: 'c' };
  await fs.writeFile(file, JSON.stringify(record));
  assert.equal((await pruneArchivedUpgradeOrdinals({ root, settings })).code, 'RETENTION_UPGRADE_ORDINALS_RECORD_INVALID');
  record.upgradeOrdinal = 1; await fs.writeFile(file, JSON.stringify(record));
  assert.equal((await pruneArchivedUpgradeOrdinals({ root, settings })).code, 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED');
  assert.deepEqual((await pruneArchivedUpgradeOrdinals({ root, settings, allowDelete: true, authorizeDelete: async () => false })).deleted, []);
  assert.equal((await fs.readdir(path.join(root, 'archive'))).length, 4);
  await fs.mkdir(path.join(root, 'owner'));
  const settingsFile = path.join(root, 'owner/retention-settings.json');
  await fs.writeFile(settingsFile, JSON.stringify({ contract: SETTINGS_CONTRACT, ...settings }));
  assert.equal((await upgradeOrdinalTool(['--root', root])).code, 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED');
  assert.equal((await fs.readdir(path.join(root, 'archive'))).length, 4, 'default tool invocation never deletes');
  const applied = await upgradeOrdinalTool(['--root', root, '--apply']);
  assert.deepEqual(applied.deleted, ['o1']);
  assert.equal(applied.code, null);
});

test('notifier reports size reminders and the upgrade ordinals review, keeps the last answer when a step fails; disk receipts are no longer its business', async t => {
  const root = await tempRoot(t), clock = () => START, receipts = await ReceiptChain.open(path.join(root, 'receipts'), clock);
  await receipts.append('disk-space-reminder', { drive: 'D:', freeBytes: 2 * 1024 ** 3 });
  await receipts.append('archive-retention-reminder', { totalBytes: 60 * 1024 ** 3 });
  let review = async () => { throw new Error('review unavailable'); };
  const notifier = new RetentionNotifier({ receipts, clock, reviewUpgradeOrdinals: () => review() });
  await assert.rejects(notifier.step()); assert.deepEqual(notifier.active(), [], 'a failed step reports nothing new');
  review = async () => ({ code: 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED' });
  await notifier.step();
  assert.deepEqual(notifier.active().map(m => m.key), ['retention:size', 'retention:upgrade-ordinals:RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED']);
  assert.ok(notifier.active()[0].body.includes('60 GiB'));
});

test('bad settings stop both spool ports', async t => {
  let called = 0;
  const root = await tempRoot(t), receipts = await ReceiptChain.open(path.join(root, 'receipts'), () => START);
  const ports = { policy: validatePolicy(rawPolicy()), receipts, clock: () => START, companionReady: async () => true,
    idle: async () => ({ ok: true }), measureWindows: async () => ({ bytes: 0, directories: 0, complete: true }),
    measureLinux: async () => ({ ok: true, bytes: 0, directories: 0 }),
    pruneWindows: async () => { called++; return missing(); }, pruneLinux: async () => { called++; return { ok: false }; } };
  const invalid = new RetentionWatch({ ...ports, readSettings: async () => ({ ok: false, code: 'RETENTION_SETTINGS_INVALID' }) });
  assert.equal((await invalid.maybeCheck()).prune.skipped, 'RETENTION_SETTINGS_INVALID'); assert.equal(called, 0);
});

// PLAN-839cd26a §2.2/§2.3：读者统一分类操作目录（src/upgrade-ops.mjs）。a–e 修前必红；1–5 守现有统一出口，修前就该绿，
// 用变异（删掉再查判断、清空例外列表）证明它们修后也能拦住回退。
const REQUEST = JSON.stringify({ contract: 'whimwren.independent-ci.upgrade-request/1', opId: OP });
const OP2 = '2f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6c';
const TERMINAL_AT = (outcome, at) => JSON.stringify({ contract: 'x', opId: OP, seq: 900, step: 'terminal', kind: 'terminal', outcome, code: null, upgradeOrdinal: 9, grantId: null, at });

test('a：一个 ROLLBACK_FAILED 是当前故障：复查暂停（UPGRADE_OP_HELD）、出一条 upgrade-op 告警、没有归档保留码', async t => {
  const { UpgradeOpsNotice } = await import('../src/upgrade-ops-notice.mjs');
  const root = await upgradeOrdinalsRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '000-request.json'), REQUEST);
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '900-terminal.json'), TERMINAL('ROLLBACK_FAILED'));
  const result = await pruneArchivedUpgradeOrdinals({ root });
  assert.equal(result.code, null, 'the archive review pauses instead of naming the archive');
  assert.equal(result.skipped, 'UPGRADE_OP_HELD');
  const notice = new UpgradeOpsNotice({ root, clock: () => START });
  await notice.step();
  assert.deepEqual(notice.active().map(x => x.key), [`upgrade-op:${OP}`]);
  assert.ok(notice.active()[0].title.includes('升级回滚失败'), notice.active()[0].title);
  assert.ok(notice.active()[0].body.includes('ROLLBACK_FAILED') && notice.active()[0].body.includes(OP.slice(0, 8)), notice.active()[0].body);
  const notifier = new RetentionNotifier({ receipts: { latest: async () => [] }, clock: () => START,
    reviewUpgradeOrdinals: () => pruneArchivedUpgradeOrdinals({ root }) });
  await notifier.step();
  assert.deepEqual(notifier.active().filter(x => x.key.startsWith('retention:upgrade-ordinals:')), [], 'no misleading archive code');
});

test('b：被更晚成功升级取代的 ROLLBACK_FAILED 算历史：复查回到正常码，没有 upgrade-op 告警', async t => {
  const { UpgradeOpsNotice } = await import('../src/upgrade-ops-notice.mjs');
  const root = await upgradeOrdinalsRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '000-request.json'), REQUEST);
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '900-terminal.json'), TERMINAL_AT('ROLLBACK_FAILED', '2026-11-08T08:00:00.000Z'));
  await fs.mkdir(path.join(root, 'upgrade/ops', OP2));
  await fs.writeFile(path.join(root, 'upgrade/ops', OP2, '000-request.json'), REQUEST);
  await fs.writeFile(path.join(root, 'upgrade/ops', OP2, '900-terminal.json'), TERMINAL_AT('SUCCEEDED', '2026-11-09T08:00:00.000Z'));
  assert.equal((await pruneArchivedUpgradeOrdinals({ root })).code, 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED');
  const notice = new UpgradeOpsNotice({ root, clock: () => START });
  await notice.step();
  assert.deepEqual(notice.active(), [], 'a superseded rollback failure is history');
});

test('c：没有终态就被 Recover 的操作挂起：复查暂停，upgrade-op 告警带 RECOVERED_WITHOUT_TERMINAL', async t => {
  const { UpgradeOpsNotice } = await import('../src/upgrade-ops-notice.mjs');
  const root = await upgradeOrdinalsRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '000-request.json'), REQUEST);
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, 'recover-20261108T090000Z.json'), JSON.stringify({ opId: OP }));
  const result = await pruneArchivedUpgradeOrdinals({ root });
  assert.equal(result.code, null);
  assert.equal(result.skipped, 'UPGRADE_OP_HELD');
  const notice = new UpgradeOpsNotice({ root, clock: () => START });
  await notice.step();
  assert.deepEqual(notice.active().map(x => x.key), [`upgrade-op:${OP}`]);
  assert.ok(notice.active()[0].body.includes('RECOVERED_WITHOUT_TERMINAL'), notice.active()[0].body);
  assert.ok(notice.active()[0].title.includes('卡住'), notice.active()[0].title);
});

test('d：只有空的操作目录（没有 000-request.json）：复查暂停，upgrade-op 告警带 NO_REQUEST', async t => {
  const { UpgradeOpsNotice } = await import('../src/upgrade-ops-notice.mjs');
  const root = await upgradeOrdinalsRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  const result = await pruneArchivedUpgradeOrdinals({ root });
  assert.equal(result.code, null);
  assert.equal(result.skipped, 'UPGRADE_OP_HELD');
  const notice = new UpgradeOpsNotice({ root, clock: () => START });
  await notice.step();
  assert.deepEqual(notice.active().map(x => x.key), [`upgrade-op:${OP}`]);
  assert.ok(notice.active()[0].body.includes('NO_REQUEST'), notice.active()[0].body);
});

test('e：没有 archive 目录时 upgrade-op 告警照报', async t => {
  const { UpgradeOpsNotice } = await import('../src/upgrade-ops-notice.mjs');
  const root = await tempRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', OP), { recursive: true });
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '000-request.json'), REQUEST);
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '900-terminal.json'), TERMINAL('ROLLBACK_FAILED'));
  const notice = new UpgradeOpsNotice({ root, clock: () => START });
  await notice.step();
  assert.deepEqual(notice.active().map(x => x.key), [`upgrade-op:${OP}`], 'the review needs no archive; the alert does not either');
});

// PLAN-839cd26a §2.3：统一出口的 5 条，修前就该绿；变异（删掉 pruneArchivedUpgradeOrdinals 里的再查、或清空它的例外列表）
// 要让 1–4 变红（1–2 靠再查本身，3–4 靠例外列表）。
const OTHER = '1a2b3c4d-5e6f-4a8b-9c0d-1e2f3a4b5c6d';
const startOther = async root => {
  await fs.mkdir(path.join(root, 'upgrade/ops', OTHER), { recursive: true });
  await fs.writeFile(path.join(root, 'upgrade/ops', OTHER, '000-request.json'), REQUEST);
};
test('统一出口 1：UNCONFIRMED 撞在途：一半的终态加无终态有请求的操作，报 skipped UPGRADE_IN_PROGRESS', async t => {
  const root = await upgradeOrdinalsRoot(t);
  await fs.mkdir(path.join(root, 'upgrade/ops', OP));
  await fs.writeFile(path.join(root, 'upgrade/ops', OP, '900-terminal.json'), '{"kind":"term');
  await startOther(root);
  const result = await pruneArchivedUpgradeOrdinals({ root });
  assert.equal(result.code, null);
  assert.equal(result.skipped, 'UPGRADE_IN_PROGRESS');
});

test('统一出口 2：CHANGED 撞在途：授权时建了在途操作并拒绝，报 skipped、零删除', async t => {
  const root = await upgradeOrdinalsRoot(t);
  const result = await pruneArchivedUpgradeOrdinals({ root, allowDelete: true, authorizeDelete: async () => { await startOther(root); return false; } });
  assert.equal(result.code, null);
  assert.equal(result.skipped, 'UPGRADE_IN_PROGRESS');
  assert.deepEqual(result.deleted, []);
  assert.equal((await fs.readdir(path.join(root, 'archive'))).length, 5, 'nothing deleted');
});

test('统一出口 3：DELETE_UNCONFIRMED 照报，不被在途掩盖', async t => {
  const root = await upgradeOrdinalsRoot(t);
  const result = await pruneArchivedUpgradeOrdinals({ root, allowDelete: true, remove: async () => { await startOther(root); throw new Error('gone'); } });
  assert.equal(result.code, 'RETENTION_UPGRADE_ORDINALS_DELETE_UNCONFIRMED');
  assert.equal(result.partial, 'o1');
});

test('统一出口 4：MAINTENANCE_REQUIRED 照报，不被在途掩盖', async t => {
  const root = await upgradeOrdinalsRoot(t);
  const settings = { get upgradeOrdinals() { fsSync.mkdirSync(path.join(root, 'upgrade/ops', OTHER), { recursive: true }); fsSync.writeFileSync(path.join(root, 'upgrade/ops', OTHER, '000-request.json'), REQUEST); return undefined; } };
  const result = await pruneArchivedUpgradeOrdinals({ root, settings });
  assert.equal(result.code, 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED');
});

test('统一出口 5：BUSY 后恢复：补上完整终态后下一次复查回到正常码', async t => {
  const root = await upgradeOrdinalsRoot(t);
  await startOther(root);
  assert.equal((await pruneArchivedUpgradeOrdinals({ root })).skipped, 'UPGRADE_IN_PROGRESS');
  await fs.writeFile(path.join(root, 'upgrade/ops', OTHER, '900-terminal.json'), TERMINAL_AT('SUCCEEDED', '2026-11-09T08:00:00.000Z'));
  assert.equal((await pruneArchivedUpgradeOrdinals({ root })).code, 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED');
});
