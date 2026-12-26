// Entry point of the WhimwrenCIResident service (started by ResidentServiceHost.exe as
// NT SERVICE\WhimwrenCIResident in Session 0). Every path and pin comes from the command line that the
// Owner's elevated install wrote into the service configuration; nothing is read from a user profile.
//
//   node service-main.mjs --root C:\ProgramData\WhimwrenIndependentCI\resident --policy-sha256 <sha>
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { HEX64, UUID, check, parseBoundedJson, sha256 } from './canonical.mjs';
import { validatePolicy } from './policy.mjs';
import { ReceiptChain } from './receipts.mjs';
import { Inbox, OwnerInbox } from './inbox.mjs';
import { Mailbox } from './mailbox.mjs';
import { Runner, serviceEnv } from './runner.mjs';
import { mailboxCompanion } from './service-ports.mjs';
import { acquireResidentLock } from './resident-lock.mjs';
import { stopRequestCheck } from './stop-request.mjs';
import { readBounded } from './store.mjs';
import { KEEP_FILE, RetentionWatch, measureWindows, pruneSpool, readKeepList } from './retention.mjs';
import { SETTINGS_FILE, readRetentionSettings } from './retention-settings.mjs';
import { STATUS_FILE, STATUS_MAX_BYTES, NODE_DEFERRALS, StatusBoard, StatusFile, readVersionState, readVersionInputs, startStatusTimer } from './status.mjs';
import { renewalWatch } from './connection-renewal.mjs';
import { CompanionPresence, PRESENCE_EVERY_MS } from './companion-presence.mjs';
import { residentSelfPull } from './fleet-self-pull.mjs';
import { ownInstallHold } from './install-hold.mjs';
// PR-A (task 53326f79, plan S8 癸′-2 2.1): the executor, the engine, the ledger, the run queue and the executed-heads store went with the
// old road. What the frozen upgrade channel still reads from this service is the pause door (pause-store.mjs), the status snapshot, the
// intake pause and the two resumes of owner\.
import { PauseStore, takePause } from './pause-store.mjs';
import { PAUSE_CONTRACTS, RESUME_CONTRACT, UPGRADE_RESUMED_BY } from './pause-kind.mjs';
import { INTAKE_PAUSE_CONTRACT, INTAKE_RESUME_CONTRACT, IntakePause } from './intake-pause.mjs';
import { UPGRADE_RESUME_CONTRACT, validateUpgradeResume } from './upgrade-mailbox.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// The service-start receipt (in-place upgrade channel, Task 018da927, DESIGN §34; frozen observation surface A11: the upgrader reads
// its body): { policySha256, pid, upgradeOrdinal }, upgradeOrdinal from upgrade\current.json (null when there is none or it cannot be read).
// When the previous service-start named a different upgrade ordinal (both known), one 'resident-upgraded' receipt follows:
// { fromUpgradeOrdinal, toUpgradeOrdinal, opId, packageManifestSha256, policySha256 } (opId and the package from the same current.json; a
// rollback is an upgradeOrdinal change too, toUpgradeOrdinal < fromUpgradeOrdinal). Returns { upgradeOrdinal, upgraded }.
export async function recordServiceStart({ receipts, root, policySha256, pid = process.pid }) {
  const { current } = await readVersionInputs(root);
  const upgradeOrdinal = Number.isSafeInteger(current?.upgradeOrdinal) && current.upgradeOrdinal >= 1 ? current.upgradeOrdinal : null;
  let previous = null;
  try { previous = (await receipts.latest(['service-start'], 1))[0]?.value?.body ?? null; } catch { previous = null; }
  await receipts.append('service-start', { policySha256, pid, upgradeOrdinal });
  const before = Number.isSafeInteger(previous?.upgradeOrdinal) ? previous.upgradeOrdinal : null;
  if (upgradeOrdinal === null || before === null || before === upgradeOrdinal) return { upgradeOrdinal, upgraded: false };
  await receipts.append('resident-upgraded', { fromUpgradeOrdinal: before, toUpgradeOrdinal: upgradeOrdinal,
    opId: typeof current.opId === 'string' && UUID.test(current.opId) ? current.opId : null,
    packageManifestSha256: HEX64.test(current.packageManifestSha256 ?? '') ? current.packageManifestSha256 : null, policySha256 });
  return { upgradeOrdinal, upgraded: true };
}

// `ports` is for the tests only (readProcess: what Windows says about a pid); the service passes none.
export async function main(argv = process.argv.slice(2), ports = {}) {
  const { values } = parseArgs({ args: argv, options: { root: { type: 'string' }, 'policy-sha256': { type: 'string' }, once: { type: 'boolean' } } });
  check(typeof values.root === 'string' && path.isAbsolute(values.root), 'SERVICE_ROOT_REQUIRED');
  check(HEX64.test(values['policy-sha256'] ?? ''), 'SERVICE_POLICY_PIN_REQUIRED');
  const root = values.root;
  const policyBytes = await readBounded(path.join(root, 'config', 'policy.json'), 65536, 'SERVICE_POLICY_REFUSED');
  check(sha256(policyBytes) === values['policy-sha256'], 'SERVICE_POLICY_CHANGED');
  const policy = validatePolicy(parseBoundedJson(policyBytes, 65536, 'SERVICE_POLICY_REFUSED'));
  const clock = Date.now;
  const state = path.join(root, 'state');
  // The holder counts only while its pid is still this root's service-main, started no later than its lock (resident-lock.mjs).
  const lock = await acquireResidentLock(state, root, { clock, readProcess: ports.readProcess });
  await fs.rm(path.join(state, START_REFUSED_FILE), { force: true }).catch(() => {}); // an earlier refusal no longer holds
  // DESIGN §41.7: the start closes the months before the current one (receipts.mjs); it then reads only the seals and this month.
  const receipts = await ReceiptChain.open(path.join(state, 'receipts'), clock, { seal: true });
  const inbox = await Inbox.open(path.join(root, 'inbox'), path.join(state, 'inbox-archive'));
  const requests = await Inbox.open(path.join(root, 'requests'), path.join(state, 'requests-archive'));
  const owner = await OwnerInbox.open(path.join(root, 'owner'), path.join(state, 'owner-seen'));
  const mailbox = await Mailbox.open(path.join(root, 'mailbox'), clock);
  // The children's temp directory is the service's own (state\ is resident-only modify): Add-Type in the
  // Windows archive tool compiles there, never in C:\Windows (first real batch, 2026-10-21).
  const tempDir = path.join(state, 'tmp');
  await fs.mkdir(tempDir, { recursive: true });
  const runner = new Runner({ env: serviceEnv(tempDir, policy.node, policy.nodeProfileSha256) });
  // DESIGN §34: the versions of both sides, read fresh every tick (the status shows them; the frozen upgrade channel reads the files).
  const versions = () => readVersionState({ root, policy, policySha256: values['policy-sha256'], clock });
  // Defect 8f8240ff: a stop gives up the retention requests the between-batches step still waits for (serviceLoop).
  const leaving = new AbortController();
  const companion = mailboxCompanion(mailbox, sleep, { abandon: leaving.signal });
  // The status snapshot (state\status.json, read by the companion): rewritten whole on a timer, so writtenAt moves.
  const status = new StatusBoard({ clock });
  // The duty fields are one named constant until PR-C retires them on the server: this node never takes a role again.
  status.setNode(policy.node, policy.ciSourceManifestSha256, 'STANDBY');
  // Stage timings survive a restart (status /8): the previous snapshot's finished and resting batches and stage-10 rounds are read back, each re-checked.
  try { status.restoreTiming(JSON.parse((await readBounded(path.join(state, STATUS_FILE), STATUS_MAX_BYTES, 'STATUS_REFUSED')).toString('utf8')).timing); } catch { /* none, or unreadable: start empty */ }
  const statusTimer = startStatusTimer({ board: status, file: new StatusFile(path.join(state, STATUS_FILE), { windowsHost: path.join(root, 'bin', 'ResidentServiceHost.exe') }),
    report: event => receipts.append('status-write', event) });
  await statusTimer.flush();
  // M5 (ADR 0022 §4.5): when the companion first beat after this start, and a companion-absent notice after 10 minutes without one.
  const companionPresence = new CompanionPresence({ startedAt: clock() });
  const presenceTimer = setInterval(async () => {
    try { companionPresence.observe(await companion.heartbeat()); status.setCompanion(companionPresence.view()); } catch { /* a view only */ }
  }, PRESENCE_EVERY_MS);
  presenceTimer.unref?.();
  // The pause doors the slimmed resident keeps (PR-A): requests\ pauses, owner\ resumes, and the intake pause's holds.
  const pauseStore = new PauseStore({ root: state, clock });
  const intakePause = await IntakePause.open(state, clock);
  const renew = renewalWatch({ root, profile: policy.node, source: policy.ciSourceManifestSha256, clock,
    // No bid for duty any more (the fleet state machine still reads the heartbeat's mode until PR-C); a handover hands nothing over
    // and there is never a batch to drain. Task d81efffe: keyCheck no longer reads the controller receipt (the old resident's
    // role probe was its only writer), so that freshness wiring is gone from both sides.
    mode: () => 'STANDBY', onHandover: () => {}, drained: async () => true });
  const selfPull = residentSelfPull({ root, repository: policy.repo, clock });
  const spool = path.join(path.dirname(root), 'formal-spool');
  const retention = new RetentionWatch({ policy, receipts, clock,
    readSettings: () => readRetentionSettings(path.join(root, 'owner', SETTINGS_FILE)),
    measureWindows: () => measureWindows({ spool, work: path.join(root, 'work'), bundles: path.join(root, 'bundles') }),
    measureLinux: () => companion.archiveUsage(),
    // Task 018da927 (c): nothing is asked of the companion without a fresh heartbeat (the same age the executor requires).
    companionReady: async () => { const beat = await companion.heartbeat(); return !!beat && typeof beat.at === 'number' && clock() - beat.at <= policy.companion.heartbeatMaxAgeMs; },
    // No batch can be open any more: the only thing a deletion may wait for is a running child.
    idle: async () => (runner.busy ? { ok: false, reason: 'CHILD_RUNNING' } : { ok: true }),
    pruneWindows: async settings => {
      const original = await readKeepList(path.join(root, 'owner', KEEP_FILE), 'windows');
      return pruneSpool({ spool, keep: original, now: clock(),
        authorizeDelete: async () => {
          const current = await readRetentionSettings(path.join(root, 'owner', SETTINGS_FILE));
          const keep = await readKeepList(path.join(root, 'owner', KEEP_FILE), 'windows');
          return current.ok && JSON.stringify(current.settings) === JSON.stringify(settings) && keep.ok
            && keep.entries === original.entries && [...keep.names].sort().join('\n') === [...original.names].sort().join('\n');
        } });
    },
    pruneLinux: () => companion.archivePrune() });
  let renewalRunning=false;
  const renewalTimer=setInterval(async()=>{
    if(renewalRunning) return;
    renewalRunning=true;
    try {await renew();} catch { /* never affect intake or SCM work */ }
    finally {renewalRunning=false;}
  },15_000);
  renewalTimer.unref();
  await recordServiceStart({ receipts, root, policySha256: values['policy-sha256'], pid: process.pid });
  const stopFile = path.join(state, 'STOP-REQUESTED');
  return serviceLoop({ exec: slimTick({ pauseStore, intakePause, receipts, requests, owner, status, versions, statusTimer }),
    lock, sleep, once: values.once === true, selfPull, installHold: () => ownInstallHold(root),
    // Nothing is queued any more, so an upgrade may pause this service whenever no child runs.
    upgradeIdle: async () => (runner.busy ? null : { queueEmpty: true }),
    // A request left from an earlier boot is renamed with a receipt and does not stop us (src/stop-request.mjs).
    stopRequested: stopRequestCheck({ stopFile, locksDir: path.join(state, 'locks'), receipts, clock }),
    acknowledgeStop: async () => {
      await receipts.append('service-stop', { pid: process.pid });
      await fs.rename(stopFile, path.join(state, 'locks', `stop-${Date.now()}-${process.pid}`));
      status.setState('STOPPED');
      clearInterval(renewalTimer);
      statusTimer.stop();
      await statusTimer.flush();
    },
    // A loop exception ends the service (the host restarts it); the slimmed resident writes no HALT (nothing of it is a batch scene).
    onLoopException: async () => {},
    betweenBatches: () => retention.maybeCheck(),
    // A stop: the companion waits end (service-ports.mjs) and the rest of a running pass measures nothing more on Windows (review MINOR 5).
    abandonBetweenBatches: () => { leaving.abort(); retention.measureWindows = async () => ({ bytes: 0, directories: 0, complete: false }); } });
}

// The slimmed tick (PR-A, plan S8 癸′-2 2.1): nothing is claimed, queued, executed or published. One tick reads the pause requests and
// the Owner's resumes, keeps the intake pause, writes the status snapshot, and asks the companion for nothing.
const SID = /^S-1-5-21-\d+-\d+-\d+-\d+$/;
const NONCE = /^[0-9a-f]{12,32}$/;
export function slimTick({ pauseStore, intakePause, receipts, requests, owner, status, versions, statusTimer }) {
  return {
    async tick() {
      // 1. requests\: a pause is the only resident request the slimmed resident still honours. Anything else is archived with a receipt
      // naming its code, so whoever sent a request of the old road hears that nothing will act on it.
      for (const entry of await requests.read(16, 2048)) {
        let disposition = 'rejected';
        if (entry.bytes) {
          const requestSha256 = sha256(entry.bytes);
          try {
            const v = parseBoundedJson(entry.bytes, 2048, 'PAUSE_REQUEST_REFUSED');
            if ([INTAKE_PAUSE_CONTRACT, INTAKE_RESUME_CONTRACT].includes(v?.contract)) {
              const { data, result } = intakePause.apply(v, requestSha256, Date.now());
              await intakePause.save(data);
              await receipts.append(result.kind, { requestSha256, ...result });
              disposition = 'processed';
            } else if (PAUSE_CONTRACTS.includes(v?.contract) && typeof v.reason === 'string' && v.reason.length <= 200) {
              disposition = await takePause({ store: pauseStore, receipts, deferred: pauseStore.deferred },
                { reason: v.reason, requestSha256 }, entry.name);
            } else {
              await receipts.append('pause-request-refused', { requestSha256, failureCode: 'PAUSE_REQUEST_REFUSED' });
            }
          } catch (error) {
            await receipts.append('pause-request-refused', { requestSha256, failureCode: typeof error?.code === 'string' ? error.code : 'PAUSE_REQUEST_REFUSED' });
          }
        }
        if (disposition !== 'keep') await requests.dispose(entry.name, disposition === 'processed' ? 'processed' : 'rejected');
      }
      // 2. owner\: the two resumes (the fleet reinstall's and the upgrader's), each a compare-and-swap on the bytes the Owner reviewed.
      for (const entry of await owner.read(8, 2048)) {
        if (!entry.bytes) { await owner.remember(entry.name, null); continue; }
        const requestSha256 = sha256(entry.bytes);
        if (await owner.seen(requestSha256)) {
          await receipts.append('owner-request-duplicate', { requestSha256, name: entry.name });
          await owner.remember(entry.name, requestSha256);
          continue;
        }
        try {
          const v = parseBoundedJson(entry.bytes, 2048, 'OWNER_REQUEST_REFUSED');
          if (v.contract === RESUME_CONTRACT) {
            check(HEX64.test(v.pausedSha256 ?? '') && SID.test(v.by ?? '') && NONCE.test(v.nonce ?? '') && !Number.isNaN(Date.parse(v.requestedAt)), 'OWNER_REQUEST_REFUSED');
            await pauseStore.resume(v.pausedSha256, v.by);
            await receipts.append('owner-request', { requestSha256, kind: 'resume' });
          } else if (v.contract === UPGRADE_RESUME_CONTRACT) {
            validateUpgradeResume(v);
            await pauseStore.resume(v.pausedSha256, UPGRADE_RESUMED_BY);
            await receipts.append('upgrade-resumed', { requestSha256, pausedSha256: v.pausedSha256, opId: v.opId, upgradeOrdinal: v.upgradeOrdinal });
          } else {
            check(false, 'OWNER_REQUEST_REFUSED');
          }
        } catch (error) {
          await receipts.append('owner-request-refused', { requestSha256, failureCode: typeof error?.code === 'string' ? error.code : 'OWNER_REQUEST_REFUSED' });
        }
        await owner.remember(entry.name, requestSha256);
      }
      // 3. The status: the pause in force decides IDLE or PAUSED; the intake holds and the versions are shown; nothing else moves.
      const paused = !!(await pauseStore.paused());
      status.update({ paused, intakePause: intakePause.view() });
      status.setState(paused ? 'PAUSED' : 'IDLE');
      try { status.setVersions((await versions())?.view ?? null); } catch { /* a view only */ }
      await statusTimer.flush();
      return { state: paused ? 'PAUSED' : 'IDLE', reason: null, immediate: false };
    },
  };
}

// The service loop. Every iteration refreshes the instance-lock liveness and honours an SCM stop before it
// runs one tick, and a tick never blocks on the hosted wait (it returns WAITING), so neither the liveness
// record nor a stop, a pause or an Owner request ever waits for hosted signals.
// Nor for the between-batches step (defect 8f8240ff, TURING 2026-11-08: archive-prune waited its whole 10 minutes for a wsl.exe that
// never returned, then archive-usage 3 more, and the upgrader's pause went unanswered past its 10 minutes): the step runs beside the
// loop, one at a time; while it runs every tick is told so and opens no new batch; a stop first gives up its companion waits
// (abandonBetweenBatches) and lets it finish, at most leaveMaxMs (a Windows walk or deletion already under way is not cut; past that the
// stop is acknowledged and the process ends when it does). `once` still waits for it.
export const RESTING_STATES = Object.freeze(['IDLE', 'DEFERRED', 'HALTED', 'PAUSED', 'WAITING', 'BACKFILL_PENDING']);
export const LEAVE_MAX_MS = 120_000;
export async function serviceLoop({ exec, lock, sleep, once = false, stopRequested, acknowledgeStop, onLoopException, betweenBatches, abandonBetweenBatches = () => {},
  leaveMaxMs = LEAVE_MAX_MS, selfPull, upgradeIdle = async () => ({ queueEmpty: true }), installHold = async () => ({ paused: false, own: false }) }) {
  let between = null;
  const leave = async () => {
    selfPull?.stop();
    if (!between) return;
    try { abandonBetweenBatches(); } catch { /* it finishes at its own deadlines then */ }
    let timer;
    await Promise.race([between, new Promise(r => { timer = setTimeout(r, leaveMaxMs); })]);
    clearTimeout(timer);
  };
  for (;;) {
    await lock.touch();
    // SCM stop is honoured only here, before every tick, the first included (ResidentServiceHost never kills us).
    if (await stopRequested()) {
      await leave();
      await acknowledgeStop();
      return 0;
    }
    if (await selfPull?.holdingIdle?.()) {
      await sleep(1_000);
      continue;
    }
    let result;
    try {
      result = await exec.tick({ betweenBatchesRunning: between !== null });
    } catch (error) {
      // The loop itself failed. Latch HALT if we still can and exit; the next start runs recovery
      // first, which terminalises any entry this tick left open, so re-arm is never wedged.
      try { await onLoopException(error); } catch { /* keep exiting */ }
      await leave();
      return 3;
    }
    if (selfPull && !once) {
      // PAUSED by the node's own stale hold-after-install (src/install-hold.mjs) is quiet too: the executor takes no work while paused.
      // Not while the between-batches step runs, as without a pause (the executor answers DEFERRED BETWEEN_BATCHES_RUNNING then).
      const quiet = result.state === 'IDLE' || (result.state === 'DEFERRED' && result.reason === NODE_DEFERRALS.STANDBY)
        || (result.state === 'PAUSED' && between === null && (await installHold().catch(() => null))?.own === true);
      const idle = quiet && result.immediate !== true ? await upgradeIdle().catch(() => null) : null;
      selfPull.tick(idle);
      await selfPull.confirmIdle?.(idle);
    }
    // Between batches only (a tick runs at most one batch step): archive retention, the 50 GB and the C: reminders, at most hourly
    // (DESIGN §7.3, §35). Without a companion heartbeat nothing is asked of the companion, so this never waits for its timeout.
    if (between === null && ['IDLE', 'DEFERRED', 'PAUSED', 'WAITING'].includes(result.state)) {
      const step = (async () => { try { await betweenBatches(); } catch { /* a reminder is advisory */ } })()
        .finally(() => { if (between === step) between = null; });
      between = step;
      if (once) await step;
    }
    if (once) return 0;
    // `immediate`: stage 10 just decided a batch is to open (executor.mjs tickBatchDue); the short sleep, not the resting one.
    await sleep(RESTING_STATES.includes(result.state) && result.immediate !== true ? 15_000 : 2_000);
  }
}

// A start that ends before the loop runs (exit 4; the host reports 1064 and the SCM restarts the service after a minute) used to
// leave nothing behind: the host does not keep the executor's output and no receipt exists yet (DESK 2026-11-14 01:38:38). The code
// and what it names are now written to state\start-refused.json (as the companion's companion-lock\refused.json); the next start
// that gets the lock removes it. Best effort: a start refused for its arguments has no root to write to.
export const START_REFUSED_FILE = 'start-refused.json';
export async function recordStartRefusal(argv, error, clock = Date.now) {
  try {
    const at = argv.indexOf('--root');
    const root = at >= 0 ? argv[at + 1] : null;
    if (typeof root !== 'string' || !path.isAbsolute(root)) return;
    const coded = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(error.code);
    const detail = ['string', 'number', 'boolean'].includes(typeof error?.detail) ? error.detail : null;
    await fs.mkdir(path.join(root, 'state'), { recursive: true });
    await fs.writeFile(path.join(root, 'state', START_REFUSED_FILE), JSON.stringify({ contract: 'whimwren.independent-ci.start-refused/1',
      code: coded ? error.code : 'RESIDENT_START_EXCEPTION', detail, message: coded ? null : String(error?.message ?? error).slice(0, 500),
      at: new Date(clock()).toISOString(), pid: process.pid }) + '\n');
  } catch { /* the refusal stands */ }
}

export async function run(argv = process.argv.slice(2), ports = {}) {
  try { return await main(argv, ports); } catch (error) { await recordStartRefusal(argv, error); return 4; }
}

// The entry point on any platform, also behind a junction or a symlink (scripts/ci/main-entry-realpath.test.mjs): links resolved
// on both sides. (The earlier test built a file:/// URL by hand, which no POSIX path ever equals: on Linux the program did nothing
// and exited 0.) Not import.meta.main, which the installed runtime\node.exe may be too old for.
const isEntryPoint = () => { try { return realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url); } catch { return false; } };
if (isEntryPoint()) {
  run().then(code => { process.exitCode = code; });
}
