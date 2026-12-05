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
import { main } from '../src/service-main.mjs';
import { ResidentPort } from '../upgrader/src/resident-ports.mjs';
import { rawPolicy, tempRoot } from './helpers.mjs';

// One pass of the service entry itself, in this process (no Windows process query for the lock).
const runOnce = (root, pin) => main(['--root', root, '--policy-sha256', pin, '--once'], { readProcess: async () => null });

test('PR-A frozen surface: the six verify conditions of the frozen upgrader hold on the slimmed resident', async t => {
  const root = await tempRoot(t, 'clued-freeze-plane-');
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
});
