// PR-A (task 53326f79, plan S8 癸′-2 四.3): the frozen upgrader still finds everything it verifies on the slimmed resident.
// The service entry runs one pass against a throw-away root; then the upgrader's own port (upgrader/src/resident-ports.mjs,
// frozen) reads that root and every resident-side condition of machine.mjs#verifyPoll must hold: a service-start receipt with
// the policy's sha256, a status written after the start whose executor.state is no longer STARTING, node.probe.at no earlier
// than the start, no open train-run-intent, and no unanswered broker request.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../src/canonical.mjs';
import { Mailbox } from '../src/mailbox.mjs';
import { startHeartbeat } from '../src/companion-main.mjs';
import { PauseStore, takePause } from '../src/pause-store.mjs';
import { main } from '../src/service-main.mjs';
import { ResidentPort, pauseRequestBytes } from '../upgrader/src/resident-ports.mjs';
import { rawPolicy, tempRoot } from './helpers.mjs';

const skip = process.platform === 'win32' ? false : 'the service entry runs on Windows only: serviceEnv refuses a temp dir that is not a drive path (see resident-start-lock.test.mjs)';

// One pass of the service entry itself, in this process (no Windows process query for the lock).
const runOnce = (root, pin) => main(['--root', root, '--policy-sha256', pin, '--once'], { readProcess: async () => null });

test('PR-A frozen surface: the six verify conditions of the frozen upgrader hold on the slimmed resident', { skip }, async t => {
  const root = await tempRoot(t, 'whimwren-freeze-plane-');
  const policy = Buffer.from(JSON.stringify(rawPolicy()));
  const pin = sha256(policy);
  await fs.mkdir(path.join(root, 'config'), { recursive: true });
  await fs.writeFile(path.join(root, 'config', 'policy.json'), policy);
  assert.equal(await runOnce(root, pin), 0, 'the service start was refused');
  const resident = new ResidentPort(root, { clock: () => Date.parse('2026-12-06T07:00:00Z') });

  const receipts = await resident.receiptsSince(0);
  const serviceStart = receipts.some(r => r.type === 'service-start' && r.body?.policySha256 === pin);
  const st = await resident.status();
  const conditions = {
    serviceStart,
    status: !!st && st.writtenAt !== null && st.executorState !== null && st.executorState !== 'STARTING',
    probe: !!st && st.probeAt !== null,
    train: !(await resident.trainOpen()),
    broker: (await resident.brokerPending()) === 0,
  };
  assert.deepEqual(conditions, { serviceStart: true, status: true, probe: true, train: true, broker: true }, JSON.stringify({ conditions, status: st }));
  // A second start writes node.probe.at again and moves status.writtenAt: the upgrader's probe.at >= its own start holds for
  // every in-place upgrade, not only the first one.
  assert.equal(await runOnce(root, pin), 0, 'the second start was refused');
  const again = await resident.status();
  assert.ok(again.probeAt > st.probeAt, `probe.at is written on every start: ${st.probeAt} -> ${again.probeAt}`);
  assert.ok(again.writtenAt > st.writtenAt, 'status.json moves with every start');
  // The claim the pause step makes before it pauses: nothing is open any more (no ledger is written at all).
  assert.equal(await resident.openBatches(), 0);
  assert.equal(await resident.halted(), false, 'the slimmed resident never HALTs');

  // machine.mjs:389 wants node.probe.at >= the upgrade's start, not merely a probe that exists. The start records its own moment:
  // instance-lock.mjs#acquireInstanceLock writes executor.lock/holder.json with `at` before the status board (and its probe.at) is
  // built. The second start overwrote the first holder, so its own `at` is the start this probe must not precede.
  const holder = JSON.parse(await fs.readFile(path.join(root, 'state', 'executor.lock', 'holder.json'), 'utf8'));
  const startAt = Date.parse(holder.at);
  assert.ok(Number.isFinite(startAt), `the start records its moment: ${holder.at}`);
  assert.ok(again.probeAt >= startAt, `probe.at ${again.probeAt} is not earlier than the start ${startAt}`);
  assert.ok(again.writtenAt >= startAt, `status.writtenAt ${again.writtenAt} is not earlier than the start ${startAt}`);

  // machine.mjs:393 wants a fresh companion heartbeat. Produce it with the real producer (companion-main.mjs#startHeartbeat ->
  // mailbox.mjs#Mailbox.beat) and read it through the frozen port.
  const BEAT_AT = Date.parse('2026-12-06T07:00:00Z');
  const mailbox = await Mailbox.open(path.join(root, 'mailbox'), () => BEAT_AT);
  startHeartbeat(mailbox, { schedule: () => 0 });
  await mailbox.beat(); // the beat startHeartbeat fired, awaited so the file is on disk before the read
  assert.equal(await resident.companionHeartbeat(), BEAT_AT, 'the frozen reader finds the companion heartbeat');
  const atRead = new ResidentPort(root, { clock: () => BEAT_AT + 5_000 });
  assert.equal(await atRead.companionHeartbeat(), BEAT_AT, 'the heartbeat is fresh at the moment the upgrader reads it');

  // resident-ports.mjs:81-88 / the pause step: PAUSED.json carries source.requestSha256. The real store writes it from the pause
  // request bytes the frozen upgrader sends (upgrader/src/resident-ports.mjs#pauseRequestBytes -> pause-store.mjs#takePause).
  const pauseBytes = pauseRequestBytes('freeze-plane', 1);
  const pauseStore = new PauseStore({ root: path.join(root, 'state'), clock: () => BEAT_AT });
  const disposition = await takePause({ store: pauseStore, receipts: { append: async () => {} }, deferred: pauseStore.deferred },
    { reason: 'freeze plane', requestSha256: sha256(pauseBytes) }, '0000000000000001-pause.json');
  assert.equal(disposition, 'processed');
  const pause = await resident.pauseState();
  assert.ok(pause, 'state/PAUSED.json exists');
  assert.equal(pause.sha256, sha256(await fs.readFile(path.join(root, 'state', 'PAUSED.json'))), 'the port reads the file it found');
  assert.equal(pause.requestSha256, sha256(pauseBytes), 'the pause names the request it came from');
});
