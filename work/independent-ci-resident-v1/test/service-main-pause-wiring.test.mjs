// Task d81efffe: the service entry hands the pause door its own state\ directory, not the resident root. Installed, the service
// account may only read and execute the root (install-resident.ps1 Get-AclPlan: '' RX, 'state' modify), so a PauseStore on the root
// answered every pause request with EPERM (pause-request-refused) and every resume with owner-request-refused (34a8716a4, PR-A).
// The test process may write the root, so this runs main() itself and asserts where each file lands.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../src/canonical.mjs';
import { main } from '../src/service-main.mjs';
import { Inbox } from '../src/inbox.mjs';
import { PAUSE_CONTRACT, RESUME_CONTRACT } from '../src/pause-kind.mjs';
import { rawPolicy, tempRoot } from './helpers.mjs';

const skip = process.platform === 'win32' ? false : 'the service entry runs on Windows only: serviceEnv refuses a temp dir that is not a drive path (see resident-start-lock.test.mjs)';

// One pass of the service entry itself, in this process: no lock from an earlier boot, no Windows process query.
const runOnce = (root, pin) => main(['--root', root, '--policy-sha256', pin, '--once'], { readProcess: async () => null });

const exists = file => fs.access(file).then(() => true, () => false);
const receiptTypes = async root => (await fs.readdir(path.join(root, 'state', 'receipts')).catch(() => []))
  .filter(name => /^\d+-.+\.json$/.test(name)).map(name => name.replace(/^\d+-/, '').replace(/\.json$/, ''));
const receiptBodies = async (root, type) => {
  const dir = path.join(root, 'state', 'receipts');
  const out = [];
  for (const name of await fs.readdir(dir)) {
    if (name.endsWith(`-${type}.json`) && /^\d+-/.test(name)) out.push(JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')).body);
  }
  return out;
};
const statusState = async root => JSON.parse(await fs.readFile(path.join(root, 'state', 'status.json'), 'utf8')).executor.state;

test('service-main: a pause request lands in state\\PAUSED.json and the Owner resume lifts it into state\\halts\\', { skip }, async t => {
  const root = await tempRoot(t, 'whimwren-pause-wiring-');
  const policy = Buffer.from(JSON.stringify(rawPolicy()));
  const pin = sha256(policy);
  await fs.mkdir(path.join(root, 'config'), { recursive: true });
  await fs.writeFile(path.join(root, 'config', 'policy.json'), policy);

  // 1. The pause: one valid request in requests\.
  const request = Buffer.from(JSON.stringify({ contract: PAUSE_CONTRACT, reason: 'pause-wiring-test' }) + '\n');
  await fs.mkdir(path.join(root, 'requests'), { recursive: true });
  await fs.writeFile(path.join(root, 'requests', Inbox.fileName(1_000)), request);
  assert.equal(await runOnce(root, pin), 0, 'the service start was refused');

  const statePaused = path.join(root, 'state', 'PAUSED.json');
  const pauseRefusals = await receiptBodies(root, 'pause-request-refused');
  assert.ok(await exists(statePaused), `state\\PAUSED.json was not written (pause-request-refused: ${JSON.stringify(pauseRefusals)})`);
  assert.equal(await exists(path.join(root, 'PAUSED.json')), false, 'PAUSED.json was written in the resident root, which the service account may not write');
  const pausedBytes = await fs.readFile(statePaused);
  assert.equal(JSON.parse(pausedBytes.toString('utf8')).source.requestSha256, sha256(request), 'state\\PAUSED.json names another request');
  assert.deepEqual(pauseRefusals, [], 'the pause request was refused');
  assert.equal((await receiptBodies(root, 'paused')).filter(b => b.requestSha256 === sha256(request)).length, 1, 'no paused receipt for the request');
  assert.equal(await statusState(root), 'PAUSED', 'the status does not show the pause');

  // 2. The Owner's resume, a compare-and-swap on the exact bytes of state\PAUSED.json.
  const resume = Buffer.from(JSON.stringify({ contract: RESUME_CONTRACT, pausedSha256: sha256(pausedBytes), by: 'S-1-5-21-1-2-3-1001',
    nonce: 'a1b2c3d4e5f6', requestedAt: '2026-12-10T00:00:00.000Z' }) + '\n');
  await fs.mkdir(path.join(root, 'owner'), { recursive: true });
  await fs.writeFile(path.join(root, 'owner', Inbox.fileName(2_000)), resume);
  assert.equal(await runOnce(root, pin), 0, 'the second service start was refused');

  const ownerRefusals = await receiptBodies(root, 'owner-request-refused');
  assert.equal(await exists(statePaused), false, `state\\PAUSED.json is still there (owner-request-refused: ${JSON.stringify(ownerRefusals)})`);
  const halts = (await fs.readdir(path.join(root, 'state', 'halts')).catch(() => []));
  assert.ok(halts.some(name => /^resumed-.*\.json$/.test(name) && !name.endsWith('.resume.json')), `no resumed record in state\\halts\\ (${halts.join(', ')})`);
  assert.ok(halts.some(name => name.endsWith('.resume.json')), `no resume record in state\\halts\\ (${halts.join(', ')})`);
  assert.equal(await exists(path.join(root, 'halts')), false, 'halts\\ was created in the resident root');
  assert.deepEqual(ownerRefusals, [], 'the Owner resume was refused');
  assert.ok((await receiptBodies(root, 'owner-request')).some(b => b.kind === 'resume' && b.requestSha256 === sha256(resume)), 'no owner-request resume receipt');
  assert.equal(await statusState(root), 'IDLE', 'the status did not return to IDLE');
  assert.ok((await receiptTypes(root)).includes('service-start'));
});
