import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PAUSE_CONTRACT } from '../src/executor.mjs';
import { canonicalJson, sha256 } from '../src/canonical.mjs';
import { executorFixture, triggerBytes } from './helpers.mjs';

const pause = () => Buffer.from(JSON.stringify({ contract: PAUSE_CONTRACT, reason: 'Owner requested stop' }));
const ioFailure = () => Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
const pending = f => fs.readdir(path.join(f.root, 'requests'));

test('failed pause persistence aborts the tick before scheduling and preserves the request for recovery', async t => {
  const f = await executorFixture(t);
  await f.drop(pause(), 'requests');
  await f.drop(triggerBytes());
  const names = await pending(f);
  const original = f.ledger.pause.bind(f.ledger);
  f.ledger.pause = async () => { throw ioFailure(); };

  await assert.rejects(f.exec.tick(), { code: 'PAUSE_PERSISTENCE_UNCONFIRMED' });
  assert.equal(await f.ledger.paused(), null);
  assert.deepEqual(f.engine.calls, [], 'no stage may start after the requested stop failed');
  assert.deepEqual(await pending(f), names, 'do not consume a stop that never took effect');

  f.ledger.pause = original;
  assert.equal((await f.exec.tick()).state, 'PAUSED');
  assert.ok(await f.ledger.paused());
  assert.deepEqual(f.engine.calls, []);
  assert.deepEqual(await pending(f), []);
});

test('an audit failure after writing the pause remains stopped and leaves the pending request intact', async t => {
  const f = await executorFixture(t);
  await f.drop(pause(), 'requests');
  await f.drop(triggerBytes());
  const names = await pending(f);
  const append = f.receipts.append.bind(f.receipts);
  f.receipts.append = async (kind, ...args) => {
    if (kind === 'paused') throw ioFailure();
    return append(kind, ...args);
  };

  await assert.rejects(f.exec.tick(), { code: 'PAUSE_PERSISTENCE_UNCONFIRMED' });
  assert.ok(await f.ledger.paused(), 'the successful stop must not be rolled back');
  assert.deepEqual(f.engine.calls, []);
  assert.deepEqual(await pending(f), names);

  f.receipts.append = append;
  assert.equal((await f.exec.tick()).state, 'PAUSED');
  assert.deepEqual(f.engine.calls, []);
});

test('a malformed pause is still rejected without becoming a persistent stop', async t => {
  const f = await executorFixture(t);
  await f.drop(Buffer.from(JSON.stringify({ contract: PAUSE_CONTRACT, reason: 'x', extra: true })), 'requests');
  await f.drop(triggerBytes());
  assert.equal((await f.exec.tick()).state, 'COMPLETED');
  assert.equal(await f.ledger.paused(), null);
  assert.deepEqual(await pending(f), []);
});

// ---------------- cce9f983: a pause while another is in force (PLAN-pause-stacking-20261205 §3) ----------------
// Before: Ledger.pause found PAUSED.json and returned false; the request was archived as processed with no receipt and no effect,
// and the window's owner later lifted its own pause, taking the swallowed one with it. Now a pause is a window (the upgrader's, a
// reinstall's: their owner lifts them) or a latch (everything else: only the Owner lifts it), and a new pause is routed by kind.
const OWNER_STOP = 'Owner requested stop';
const HOLD = 'fleet-node-reinstall-g000036-hold-after-install';
const W1 = 'fleet-node-reinstall-g000036-w1-before-linux-switch';
const OP = '0a1b2c3d-0000-4000-8000-0000000000aa';
const SID_OWNER = 'S-1-5-21-1-2-3-1001';
const pauseOf = reason => Buffer.from(JSON.stringify({ contract: PAUSE_CONTRACT, reason }));
const canonicalPause = reason => Buffer.from(canonicalJson({ contract: PAUSE_CONTRACT, reason }) + '\n');
const pausedFile = f => path.join(f.root, 'state', 'PAUSED.json');
const receiptsOf = async (f, type) => (await f.receipts.latest([type], 50)).map(e => e.value.body);
const ownerResume = async (f, pausedSha256) => {
  const { resumeRequest, writeOwnerRequest } = await import('../tools/rearm-tool.mjs');
  await writeOwnerRequest(path.join(f.root, 'owner'), resumeRequest({ expectedPausedSha256: pausedSha256, by: SID_OWNER }, f.clock), f.clock);
};

for (const [id, windowReason] of [['S1', HOLD], ['S2', W1]]) {
  test(`${id}: an Owner pause supersedes a reinstall window (${windowReason}); the window's bytes are kept in halts\\`, async t => {
    const f = await executorFixture(t);
    await f.ledger.pause({ reason: windowReason, requestSha256: sha256(canonicalPause(windowReason)) });
    const before = await fs.readFile(pausedFile(f));
    await f.drop(pauseOf(OWNER_STOP), 'requests');
    await f.drop(triggerBytes());

    assert.equal((await f.exec.tick()).state, 'PAUSED');
    assert.equal((await f.ledger.paused()).value.source.reason, OWNER_STOP, 'the Owner pause is the one in force');
    const kept = (await fs.readdir(path.join(f.root, 'state', 'halts'))).filter(n => n.startsWith('superseded-'));
    assert.equal(kept.length, 1);
    assert.deepEqual(await fs.readFile(path.join(f.root, 'state', 'halts', kept[0])), before, 'the window is archived byte for byte');
    const [r] = await receiptsOf(f, 'pause-superseded');
    assert.equal(r?.reason, OWNER_STOP);
    assert.equal(r?.supersededReason, windowReason);
    assert.equal(r?.supersededSha256, sha256(before));
    assert.deepEqual(await pending(f), [], 'the request is archived');
    assert.deepEqual(f.engine.calls, []);
  });
}

test('S4: an Owner pause under the upgrader\'s pause is deferred, then takes effect in the tick that lifts it', async t => {
  const { pauseRequestBytes } = await import('../upgrader/src/resident-ports.mjs');
  const { upgradeResumeRequest } = await import('../src/upgrade-mailbox.mjs');
  const f = await executorFixture(t);
  const upgrade = `resident-upgrade ${OP} 1`;
  await f.ledger.pause({ reason: upgrade, requestSha256: sha256(pauseRequestBytes(OP, 1)) });
  const before = await fs.readFile(pausedFile(f));
  await f.drop(pauseOf(OWNER_STOP), 'requests');
  await f.drop(triggerBytes());
  const names = await pending(f);

  for (let i = 0; i < 2; i += 1) {
    assert.equal((await f.exec.tick()).state, 'PAUSED');
    assert.deepEqual(await fs.readFile(pausedFile(f)), before, 'the upgrader keeps its own pause');
    assert.deepEqual(await pending(f), names, 'the Owner pause waits in requests\\');
    f.advance(1_000);
  }
  assert.equal((await receiptsOf(f, 'pause-deferred')).length, 1, 'one deferred receipt per request');

  const paused = await f.ledger.paused();
  await f.drop(Buffer.from(JSON.stringify(upgradeResumeRequest({ pausedSha256: paused.sha256, opId: OP, generation: 3 }, f.clock))), 'owner');
  const r = await f.exec.tick();
  assert.equal(r.state, 'PAUSED', 'the deferred pause takes effect before any scheduling');
  assert.equal((await f.ledger.paused()).value.source.reason, OWNER_STOP);
  assert.deepEqual(f.engine.calls, []);
  assert.deepEqual(await pending(f), []);
});

test('S5: two latches stack: resuming the first leaves the second in force; only the second resume lets work run', async t => {
  const f = await executorFixture(t);
  await f.ledger.pause({ reason: 'Owner stop A', requestSha256: '1'.repeat(64) });
  await f.drop(pauseOf('ruleset-backstop: TRAIN_STRICT_OFF'), 'requests');
  await f.drop(triggerBytes());
  assert.equal((await f.exec.tick()).state, 'PAUSED');

  await ownerResume(f, (await f.ledger.paused()).sha256);
  f.advance(1_000);
  assert.equal((await f.exec.tick()).state, 'PAUSED', 'the backstop pause is still in force');
  const second = await f.ledger.paused();
  assert.equal(second.value.source.reason, 'ruleset-backstop: TRAIN_STRICT_OFF');
  assert.deepEqual(f.engine.calls, []);

  await ownerResume(f, second.sha256);
  f.advance(1_000);
  assert.equal((await f.exec.tick()).state, 'COMPLETED');
  assert.ok(f.engine.calls.length > 0);
});

test('S6: a window pause under an Owner pause is not applied, with a receipt naming the pause in force', async t => {
  const { pauseRequestBytes } = await import('../upgrader/src/resident-ports.mjs');
  const f = await executorFixture(t);
  await f.ledger.pause({ reason: OWNER_STOP, requestSha256: '1'.repeat(64) });
  const before = await fs.readFile(pausedFile(f));
  await f.drop(pauseRequestBytes(OP, 1), 'requests');
  await f.drop(canonicalPause(HOLD), 'requests');
  await f.drop(triggerBytes());

  assert.equal((await f.exec.tick()).state, 'PAUSED');
  assert.deepEqual(await fs.readFile(pausedFile(f)), before);
  const r = await receiptsOf(f, 'pause-not-applied');
  assert.deepEqual(r.map(b => [b.reason, b.pausedSha256]), [[`resident-upgrade ${OP} 1`, sha256(before)], [HOLD, sha256(before)]]);
  assert.deepEqual(await pending(f), []);
});

test('S7: the same reason again is already in force: processed, not kept, with a receipt', async t => {
  const f = await executorFixture(t);
  await f.ledger.pause({ reason: 'ruleset-backstop: X', requestSha256: '1'.repeat(64) });
  const before = await fs.readFile(pausedFile(f));
  await f.drop(pauseOf('ruleset-backstop: X'), 'requests');
  assert.equal((await f.exec.tick()).state, 'PAUSED');
  assert.deepEqual(await fs.readFile(pausedFile(f)), before);
  assert.deepEqual(await pending(f), []);
  assert.equal((await receiptsOf(f, 'pause-already-in-force')).length, 1);
});

test('S8: the replacing rename fails (any code) with the window still in force: the request waits, the next tick supersedes', async t => {
  const f = await executorFixture(t);
  await f.ledger.pause({ reason: HOLD, requestSha256: sha256(canonicalPause(HOLD)) });
  const before = await fs.readFile(pausedFile(f));
  await f.drop(pauseOf(OWNER_STOP), 'requests');
  await f.drop(triggerBytes());
  const names = await pending(f);
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (path.basename(String(to)) === 'PAUSED.json') throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' });
    return rename.call(fs, from, to);
  };
  try {
    assert.equal((await f.exec.tick()).state, 'PAUSED');
    assert.equal((await f.exec.tick()).state, 'PAUSED', 'still failing: still waiting, no HALT');
  } finally {
    fs.rename = rename;
  }
  assert.deepEqual(await fs.readFile(pausedFile(f)), before, 'the window is still in force, untouched');
  assert.deepEqual(await pending(f), names, 'the request stays');
  assert.deepEqual((await fs.readdir(path.join(f.root, 'state'))).filter(n => n.startsWith('.tmp-')), [], 'no temporary file is left');
  assert.equal(await f.ledger.halted(), null);
  assert.deepEqual(f.engine.calls, []);

  assert.equal((await f.exec.tick()).state, 'PAUSED');
  assert.equal((await f.ledger.paused()).value.source.reason, OWNER_STOP);
  assert.deepEqual(await pending(f), []);
});

test('S9: every reinstall reason install.mjs makes is a reinstall window; the upgrader\'s exact request is an upgrade window', async () => {
  const { pauseKind } = await import('../src/pause-kind.mjs');
  const { reasonsOf } = await import('../rollout/fleet/install.mjs');
  const { pauseRequestBytes } = await import('../upgrader/src/resident-ports.mjs');
  for (const v of ['g000036', 'g000037', '1.2.3', 'V2026.12.05+build', 'a'.repeat(80), 'x'.repeat(81), 'G'.repeat(200)]) {
    const { pause: hold, w1Pause } = reasonsOf(v);
    for (const reason of [hold, w1Pause]) assert.equal(pauseKind({ reason, requestSha256: sha256(canonicalPause(reason)) }), 'reinstall', `${v}: ${reason}`);
  }
  const upgrade = { reason: `resident-upgrade ${OP} 7`, requestSha256: sha256(pauseRequestBytes(OP, 7)) };
  assert.equal(pauseKind(upgrade), 'upgrade');
  assert.equal(pauseKind({ ...upgrade, requestSha256: '1'.repeat(64) }), 'latch', 'other bytes under the upgrader\'s reason are a latch');
  for (const source of [{ reason: OWNER_STOP, requestSha256: '1'.repeat(64) }, { reason: 'ruleset-backstop: X' }, 'PAUSE_RECORD_UNREADABLE', null, { reason: 7 },
    { reason: 'fleet-node-reinstall-g000036-rearm-after-verify' }]) assert.equal(pauseKind(source), 'latch', JSON.stringify(source));
});

test('S10: deferred latches are deduplicated by reason: a daily backstop rewrite never piles up, later requests are still read', async t => {
  const { intakePauseRequest } = await import('../src/intake-pause.mjs');
  const f = await executorFixture(t);
  await f.ledger.pause({ reason: 'Owner stop A', requestSha256: '1'.repeat(64) });
  const BACKSTOP = 'ruleset-backstop: STRICT_OFF_WITHOUT_TRAIN';
  // Two at once (one tick), then one a day for more days than one read takes files (inboxMaxFiles 16).
  await f.drop(pauseOf(BACKSTOP), 'requests');
  await f.drop(pauseOf(BACKSTOP), 'requests');
  for (let d = 0; d < 17; d += 1) {
    if (d > 0) await f.drop(pauseOf(BACKSTOP), 'requests');
    assert.equal((await f.exec.tick()).state, 'PAUSED');
    f.advance(24 * 3_600_000);
  }
  assert.equal((await pending(f)).length, 1, 'one deferred request per reason');
  assert.equal((await receiptsOf(f, 'pause-deferred')).length, 1);
  assert.equal((await receiptsOf(f, 'pause-already-deferred')).length, 17);

  const intake = await f.drop(Buffer.from(JSON.stringify(intakePauseRequest({ holder: 'owner', minutes: 30, reason: 'S10' }, f.clock))), 'requests');
  await f.exec.tick();
  assert.ok(!(await pending(f)).includes(intake), 'a later request is read in the same tick');

  // The deferred one still takes effect once A is lifted.
  await ownerResume(f, (await f.ledger.paused()).sha256);
  f.advance(1_000);
  assert.equal((await f.exec.tick()).state, 'PAUSED');
  assert.equal((await f.ledger.paused()).value.source.reason, BACKSTOP);
  assert.deepEqual(await pending(f), []);
});

// Superseding while a reader holds PAUSED.json (Windows refuses the replacing rename for a moment): the window is still the pause in
// force, so the request waits for the next tick instead of stopping the service (PAUSE_PERSISTENCE_UNCONFIRMED is a HALT there).
const renameFailing = (f, once) => {
  const rename = fs.rename;
  let failed = 0;
  fs.rename = async (from, to) => {
    if (path.basename(String(to)) === 'PAUSED.json' && failed === 0) { failed += 1; await once(); throw Object.assign(new Error('fixture: held open by a reader'), { code: 'EPERM' }); }
    return rename.call(fs, from, to);
  };
  return { restore: () => { fs.rename = rename; }, failed: () => failed };
};

test('S8b: the replacing rename fails once (EPERM) with the window still in force: no error, the request waits, the next tick supersedes', async t => {
  const f = await executorFixture(t);
  await f.ledger.pause({ reason: HOLD, requestSha256: sha256(canonicalPause(HOLD)) });
  const before = await fs.readFile(pausedFile(f));
  await f.drop(pauseOf(OWNER_STOP), 'requests');
  await f.drop(triggerBytes());
  const names = await pending(f);
  const r = renameFailing(f, async () => {});
  let result;
  try { result = await f.exec.tick(); } finally { r.restore(); }
  assert.equal(r.failed(), 1);
  assert.equal(result.state, 'PAUSED');
  assert.deepEqual(await fs.readFile(pausedFile(f)), before, 'the window is still in force');
  assert.deepEqual(await pending(f), names, 'the request waits');
  assert.deepEqual((await fs.readdir(path.join(f.root, 'state'))).filter(n => n.startsWith('.tmp-')), []);
  assert.deepEqual(f.engine.calls, []);

  f.advance(1_000);
  assert.equal((await f.exec.tick()).state, 'PAUSED');
  assert.equal((await f.ledger.paused()).value.source.reason, OWNER_STOP);
  assert.deepEqual(await pending(f), []);
  assert.equal((await receiptsOf(f, 'pause-superseded')).length, 1);
  assert.equal((await receiptsOf(f, 'pause-deferred')).length, 0);
});

test('S8c: the replacing rename fails and PAUSED.json is neither the window nor the new record: PAUSE_PERSISTENCE_UNCONFIRMED', async t => {
  const f = await executorFixture(t);
  await f.ledger.pause({ reason: HOLD, requestSha256: sha256(canonicalPause(HOLD)) });
  await f.drop(pauseOf(OWNER_STOP), 'requests');
  const names = await pending(f);
  const r = renameFailing(f, () => fs.writeFile(pausedFile(f), '{"source":{"reason":"third"},"at":"x"}\n'));
  try {
    await assert.rejects(f.exec.tick(), { code: 'PAUSE_PERSISTENCE_UNCONFIRMED' });
  } finally { r.restore(); }
  assert.deepEqual(await pending(f), names);
});

// S3 (efe16194, src/install-hold.mjs): an Owner pause that came during a reinstall's hold is never the "own, stale" hold the
// self-pull, the broker and the interactive entry delete with a clean reinstall: it supersedes the hold, so the gates read someone
// else's pause and refuse as before.
test('S3: after an Owner pause the node\'s own install hold is no longer its own (ownInstallHold: true before, false after)', async t => {
  const { ownInstallHold } = await import('../src/install-hold.mjs');
  const f = await executorFixture(t);
  const receipt = Buffer.from(JSON.stringify({ installedPackage: { version: 'g000036' } }) + '\n');
  await fs.mkdir(path.join(f.root, 'upgrade'), { recursive: true });
  await fs.writeFile(path.join(f.root, 'install', 'install-receipt.json'), receipt);
  await fs.writeFile(path.join(f.root, 'upgrade', 'current.json'), JSON.stringify({ generation: 36, installReceiptSha256: sha256(receipt) }) + '\n');
  await f.ledger.pause({ reason: HOLD, requestSha256: sha256(canonicalPause(HOLD)) });
  assert.deepEqual(await ownInstallHold(f.root), { paused: true, own: true }, 'the fixture is g000036\'s own hold');

  await f.drop(pauseOf(OWNER_STOP), 'requests');
  assert.equal((await f.exec.tick()).state, 'PAUSED');
  assert.deepEqual(await ownInstallHold(f.root), { paused: true, own: false }, 'the Owner pause is not the install\'s to delete');
});
