// Offline drill of the slimmed resident lifecycle (no host, no network, no secret; temp directories only).
// PR-A (task 53326f79, plan S8 癸′-2 2.1) deleted the old road: the run queue, the ledger, the executor, the Windows engine, the
// archive, the executed heads, the trigger port and the Owner requests that went with them. The drill that walked them went with
// them; what is left to walk is what the frozen upgrade channel and the fleet reinstall still read and write:
//   - state\PAUSED.json through src/pause-store.mjs (a reinstall window, a latch taking its place, the Owner's resume by
//     compare-and-swap on the exact bytes that were reviewed, archived in halts\ with a record of who lifted it) and the pause
//     kinds of src/pause-kind.mjs;
//   - the intake pause of src/intake-pause.mjs (bounded holds on new batches, never on a batch in flight);
//   - tools/rearm-tool.mjs: what inspect shows, and the one request the Owner still writes (a resume).
//   node drill/offline-drill.mjs            prints a step table and a JSON summary; exit 1 on any miss
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { check } from '../src/canonical.mjs';
import { brandOfRoot, nodeName } from '../src/node-names.mjs';
import { PauseStore, takePause } from '../src/pause-store.mjs';
import { RESUME_CONTRACT, pauseKind } from '../src/pause-kind.mjs';
import { IntakePause, intakePauseRequest, intakeResumeRequest, readIntakePause } from '../src/intake-pause.mjs';
import { inspect, inspectUpgrade, resumeRequest, writeOwnerRequest } from '../tools/rearm-tool.mjs';

const SID = 'S-1-5-21-1-2-3-1001';
// B7-4b: the upgrader service name of the node's own brand (the offline drill's root is under the old root).
const UPGRADER = nodeName('WhimwrenCIUpgrader', brandOfRoot('C:\\ProgramData\\WhimwrenIndependentCI\\resident'));
const now = Date.parse('2026-12-06T00:00:00Z');
const clock = () => now;
const hex = c => c.repeat(64);

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-resident-drill-'));
const state = path.join(root, 'state');
const owner = path.join(root, 'owner');
await fs.mkdir(state, { recursive: true });
await fs.mkdir(owner, { recursive: true });

const steps = [];
async function run(name, body) {
  try {
    const facts = await body();
    steps.push({ step: name, ok: true, ...(facts ?? {}) });
    console.log('✔ ' + name);
  } catch (error) {
    steps.push({ step: name, ok: false, code: error.code ?? String(error.message ?? error) });
    console.log('✘ ' + name + ': ' + (error.code ?? error.message ?? error));
    throw error;
  }
}

const receipts = [];
const recorder = { append: async (kind, facts) => { receipts.push({ kind, ...facts }); } };
const store = new PauseStore({ root: state, clock });
const deferred = new Map();
const pause = (name, source) => takePause({ store, receipts: recorder, deferred }, source, name);
const lastReceipt = () => receipts[receipts.length - 1]?.kind;

try {
  // A reinstall's hold after install: the window the fleet reinstall leaves while it switches, and the pause the frozen
  // upgrader refuses to cut a generation under.
  const window = { reason: 'fleet-node-reinstall-drill-node-hold-after-install', requestSha256: hex('a') };
  await run('a reinstall window writes state\\PAUSED.json', async () => {
    check(await pause('r1.json', window) === 'processed', 'DRILL_REINSTALL_WINDOW');
    const paused = await store.paused();
    check(paused !== null && /^[0-9a-f]{64}$/.test(paused.sha256 ?? ''), 'DRILL_PAUSE_DIGEST');
    check(paused.value.source.reason === window.reason, 'DRILL_PAUSE_SOURCE');
    check(pauseKind(paused.value.source) === 'reinstall', 'DRILL_PAUSE_KIND');
    return { kind: pauseKind(paused.value.source), sha256: paused.sha256.slice(0, 12) };
  });

  await run('the same reason again is already in force', async () => {
    check(await pause('r1b.json', window) === 'processed', 'DRILL_PAUSE_REPEAT');
    check(lastReceipt() === 'pause-already-in-force', `DRILL_PAUSE_RECEIPT:${lastReceipt()}`);
    return { receipt: lastReceipt() };
  });

  // A latch (the Owner's emergency stop) takes the place of a reinstall window: the old bytes are kept in halts\, and there is
  // never a moment without a pause.
  const latch = { reason: 'owner-emergency-stop', requestSha256: hex('b') };
  await run('a latch supersedes the reinstall window and keeps its bytes', async () => {
    const before = await store.paused();
    check(await pause('r2.json', latch) === 'processed', 'DRILL_LATCH');
    const after = await store.paused();
    check(after.value.source.reason === latch.reason, 'DRILL_LATCH_SOURCE');
    check(pauseKind(after.value.source) === 'latch', 'DRILL_LATCH_KIND');
    check(after.sha256 !== before.sha256, 'DRILL_LATCH_REWROTE');
    const halts = await fs.readdir(path.join(state, 'halts'));
    check(halts.some(name => name.startsWith('superseded-')), 'DRILL_SUPERSEDED_KEPT');
    return { receipt: lastReceipt(), archived: halts.filter(name => name.startsWith('superseded-')).length };
  });

  // A second latch waits in requests\ (nothing new starts, nothing running is touched) and one reason waits only once.
  const waiting = { reason: 'drill-second-holder', requestSha256: hex('c') };
  await run('a second latch waits instead of stacking, once per reason', async () => {
    check(await pause('r3.json', waiting) === 'keep', 'DRILL_LATCH_DEFERRED');
    check(lastReceipt() === 'pause-deferred', `DRILL_DEFERRED_RECEIPT:${lastReceipt()}`);
    check(await pause('r3b.json', waiting) === 'processed', 'DRILL_DEFERRED_REPEAT');
    check(lastReceipt() === 'pause-already-deferred', `DRILL_DEFERRED_RECEIPT:${lastReceipt()}`);
    check(deferred.size === 1, 'DRILL_DEFERRED_ONE');
    return { deferred: deferred.size };
  });

  // The Owner lifts a latch with a compare-and-swap on the exact bytes reviewed: the bytes move to halts\ next to a record of who
  // lifted them, and a digest that is not the one in force refuses.
  await run('the Owner resume lifts the pause and keeps who lifted it', async () => {
    const before = await store.paused();
    let refused = null;
    try { await store.resume(hex('e'), SID); } catch (error) { refused = error.code; }
    check(refused === 'PAUSE_CHANGED_SINCE_REVIEW', `DRILL_RESUME_OTHER_BYTES:${refused}`);
    const archived = await store.resume(before.sha256, UPGRADER);
    check(await store.paused() === null, 'DRILL_RESUME_CLEARED');
    const record = JSON.parse(await fs.readFile(archived + '.resume.json', 'utf8'));
    check(record.pauseSha256 === before.sha256 && record.by === UPGRADER, 'DRILL_RESUME_RECORD');
    return { by: record.by, archived: path.basename(archived) };
  });

  // The intake pause: a bounded hold on new batches, lifted by the holder itself, never touching what runs.
  await run('an intake hold is written, read back and lifted', async () => {
    const intake = await IntakePause.open(state, clock);
    const held = intake.apply(intakePauseRequest({ holder: 'owner', minutes: 15, reason: 'drill holds new batches' }, clock), hex('f'), now);
    check(held.result.kind === 'intake-paused' && held.result.renewed === false, 'DRILL_INTAKE_PAUSE');
    await intake.save(held.data);
    const view = intake.view(now);
    check(view !== null && view.holders.length === 1 && view.holders[0].holder === 'owner', 'DRILL_INTAKE_VIEW');
    const lifted = intake.apply(intakeResumeRequest({ holder: 'owner', reason: 'drill lifts the hold' }, () => now + 60_000), hex('1'), now + 60_000);
    check(lifted.result.kind === 'intake-resumed' && lifted.result.held === true, 'DRILL_INTAKE_RESUME');
    await intake.save(lifted.data);
    check(intake.view(now + 60_000) === null, 'DRILL_INTAKE_CLEARED');
    return { until: held.result.until, holder: view.holders[0].holder };
  });

  // The pause the frozen upgrade channel writes, and the tool's own read of it.
  const upgradeReason = 'resident-upgrade 0d84ddbb-ec1f-49c3-bbd0-953f72d53584 1';
  await run('the tool inspects the pause, the intake holds and the upgrade channel', async () => {
    check(await store.pause({ reason: upgradeReason, requestSha256: hex('d') }) === true, 'DRILL_UPGRADE_PAUSE');
    const inForce = await store.paused();
    const seen = await inspect({ pause: store, intake: await readIntakePause(state, clock), upgrade: await inspectUpgrade(root, null, clock) });
    check(seen.paused === true && seen.pausedSha256 === inForce.sha256, 'DRILL_INSPECT_PAUSE');
    check(seen.pause?.source?.reason === upgradeReason, 'DRILL_INSPECT_REASON');
    check(seen.intakePause !== null && Array.isArray(seen.intakePause.holds), 'DRILL_INSPECT_INTAKE');
    check(seen.upgrade?.upgradeOrdinal === null && seen.upgrade?.op === null, 'DRILL_INSPECT_UPGRADE');
    return { paused: seen.paused, intakeHolds: seen.intakePause.holds.length };
  });

  // The one request the Owner still writes from the tool: a resume, exactly the bytes the service compares against PAUSED.json.
  await run('the tool writes one Owner resume request', async () => {
    const inForce = await store.paused();
    const before = (await fs.readdir(owner)).length;
    const file = await writeOwnerRequest(owner, resumeRequest({ expectedPausedSha256: inForce.sha256, by: SID }, clock), clock);
    check((await fs.readdir(owner)).length === before + 1, 'DRILL_OWNER_ONE_FILE');
    const body = JSON.parse(await fs.readFile(file, 'utf8'));
    check(body.contract === RESUME_CONTRACT && body.pausedSha256 === inForce.sha256 && body.by === SID, 'DRILL_OWNER_REQUEST');
    let refused = null;
    try { resumeRequest({ expectedPausedSha256: 'not-a-digest', by: SID }, clock); } catch (error) { refused = error.code; }
    check(refused === 'REVIEWED_PAUSE_SHA_REQUIRED', `DRILL_OWNER_REFUSED:${refused}`);
    return { contract: body.contract };
  });
} finally {
  // The drill's verdict is its steps: a scratch directory Windows still holds is retried, then reported and left.
  try { await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  catch (error) { console.warn(`offline-drill: could not remove ${root}: ${error.message}`); }
}

const failed = steps.filter(entry => !entry.ok);
console.log('');
console.log(JSON.stringify({ drill: 'offline-drill/2', steps: steps.length, ok: steps.length - failed.length, failed: failed.length, results: steps }, null, 2));
if (failed.length > 0) process.exitCode = 1;
