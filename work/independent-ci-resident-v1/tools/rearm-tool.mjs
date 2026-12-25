// Owner tool for the slimmed resident (called by windows/rearm-resident.ps1 from the INSTALLED copy).
//   node rearm-tool.mjs inspect --root <resident root>
//   node rearm-tool.mjs request-resume --root <root> --expected-paused-sha256 <sha> --by <sid>
//   node rearm-tool.mjs request-intake-pause  --root <root> --reason <text> [--minutes 1-120] [--holder owner]
//   node rearm-tool.mjs request-intake-resume --root <root> --reason <text> [--holder owner]
//     (primary/standby C6, DESIGN §20: start no new batch for at most two hours; nothing running or parked is touched.
//     Any Owner session may write these, unelevated: they go to the user-writable requests\ directory, like a pause.)
// PR-A (task 53326f79, plan S8 癸′-2 2.1) deleted the run queue, the ledger, the breaker and the merge train, and with them every
// mode of this tool that spoke to them: request-rearm (the HALT latch), request-abort and request-drain (batches), request-release-breaker,
// request-probe and request-revoke-head (the scan and the train front) and mark-train-shadow-reviewed (the train's shadow data). The
// slimmed resident opens no batch, so there is nothing to abort, drain or re-arm; what is left is the pause door the frozen upgrade
// channel and the fleet reinstall still use, and the intake pause.
// inspect writes nothing and needs no elevation (state is Owner-readable); it also shows the in-place upgrade channel (DESIGN §34:
// upgrade\current.json, upgrade\status.json, the Linux version facts), which upgrade\ lets the Owner read. The request modes write
// exactly one small create-only JSON file into the admin-only owner\ directory, or into requests\ for the intake pause, and nothing
// else: no archive, no ledger write, no rename. The service then carries the request out with its own limited rights, so no file
// operation on an Owner-writable tree ever runs elevated (independent review X1).
// Under a test marker (NODE_TEST_CONTEXT, WHIMWREN_UNDER_TEST or the old CLUED_UNDER_TEST) a request is written only inside the temporary directory, judged by
// file system identity on the folder it goes into, in the writers below; anything else is REFUSED_UNDER_TEST and nothing is
// written (src/production-root-guard.mjs; Whimwren Task fe8a2cbf). Without a marker nothing changes.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { HEX64, check, parseBoundedJson } from '../src/canonical.mjs';
import { Inbox } from '../src/inbox.mjs';
import { RESUME_CONTRACT } from '../src/pause-kind.mjs';
import { PauseStore } from '../src/pause-store.mjs';
import { nonce, readBounded, writeNew } from '../src/store.mjs';
import { readVersionInputs, versionsView } from '../src/status.mjs';
import { validatePolicy } from '../src/policy.mjs';
import { intakePauseRequest, intakeResumeRequest, readIntakePause } from '../src/intake-pause.mjs';
import { refuseUnderTest } from '../src/production-root-guard.mjs';

const SID = /^S-1-5-21-\d+-\d+-\d+-\d+$/;

// Task 42fe5ae4: where the last Windows step of the upgrade failed and what upgrade-apply.ps1 said (status.json op.lastFailure). Only the fixed
// shapes the upgrader itself writes are shown (step/where: lower-case words; codes: UPPER_CASE; applyAt: the short id alphabet), else null.
const FAILURE_WORD = /^[a-z][a-z0-9-]{0,40}$/;
const FAILURE_CODE = /^[A-Z][A-Z0-9_]{2,79}$/;
const FAILURE_AT = /^[A-Za-z0-9_.:-]{1,80}$/;
export function failureView(f) {
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return null;
  const word = v => (typeof v === 'string' && FAILURE_WORD.test(v) ? v : null);
  const code = v => (typeof v === 'string' && FAILURE_CODE.test(v) ? v : null);
  const at = v => (typeof v === 'string' && FAILURE_AT.test(v) ? v : null);
  const view = { step: word(f.step), code: code(f.code), where: word(f.where), applyCode: code(f.applyCode), applyAt: at(f.applyAt) };
  return Object.values(view).every(v => v === null) ? null : view;
}

// The in-place upgrade channel as inspect shows it (DESIGN §34), read-only and leniently (a file that cannot be read is null):
// the upgrade ordinal upgrade\current.json names, the upgrader's op (state, phase, code, the Owner's confirm page while it waits for
// the grant), its recent endings and the upgrade ordinals it keeps, the Linux side's version facts, and whether both sides agree.
export async function inspectUpgrade(root, policy = null, clock = Date.now) {
  const { current, facts, status } = await readVersionInputs(root);
  const view = policy ? versionsView({ current, facts, status }, { policy, now: clock() }) : null;
  const op = status?.op && typeof status.op === 'object' ? status.op : null;
  return {
    upgradeOrdinal: Number.isSafeInteger(current?.upgradeOrdinal) ? current.upgradeOrdinal : null,
    packageManifestSha256: typeof current?.packageManifestSha256 === 'string' ? current.packageManifestSha256 : null,
    linux: facts ? { upgradeOrdinal: facts.upgradeOrdinal ?? null, manifestSha256: facts.manifestSha256 ?? null, ciSourceManifestSha256: facts.ciSourceManifestSha256 ?? null,
      pinsOk: facts.pinsOk === true, observedAt: facts.observedAt ?? null } : null,
    consistent: view ? view.consistent : null,
    op: op ? { opId: op.opId ?? null, state: op.state ?? null, phase: op.phase ?? null, phaseSince: op.phaseSince ?? null, code: op.code ?? null,
      fromUpgradeOrdinal: op.fromUpgradeOrdinal ?? null, toUpgradeOrdinal: op.toUpgradeOrdinal ?? null, confirmUrl: view?.upgrade?.confirmUrl ?? null, pausedBy: op.pausedBy ?? null,
      lastFailure: failureView(op.lastFailure) } : null,
    recent: Array.isArray(status?.recent) ? status.recent.slice(0, 10) : [],
    upgradeOrdinals: Array.isArray(status?.upgradeOrdinals) ? status.upgradeOrdinals.slice(0, 20) : [],
    statusWrittenAt: status?.writtenAt ?? null,
  };
}

// The pause in force (state\PAUSED.json, read by src/pause-store.mjs without the ledger the old road had), the intake pause's holds as
// the service last wrote them, and the in-place upgrade channel. Reads only: inspect never decides anything.
export async function inspect({ pause, intake = null, upgrade = null }) {
  const paused = await pause.paused();
  return {
    paused: !!paused, pausedSha256: paused?.sha256 ?? null, pause: paused?.value ?? null,
    // null: none recorded; `unreadable` when the file does not validate, which the service turns into a two-hour hold.
    intakePause: intake,
    upgrade,
  };
}

export async function writeOwnerRequest(ownerDir, value, clock = Date.now) {
  refuseUnderTest(ownerDir);
  const file = path.join(ownerDir, Inbox.fileName(clock()));
  await writeNew(file, value);
  return file;
}

export function resumeRequest({ expectedPausedSha256, by }, clock = Date.now) {
  check(HEX64.test(expectedPausedSha256 ?? ''), 'REVIEWED_PAUSE_SHA_REQUIRED');
  check(SID.test(by ?? ''), 'OWNER_SID_REQUIRED');
  return { contract: RESUME_CONTRACT, pausedSha256: expectedPausedSha256, by, requestedAt: new Date(clock()).toISOString(), nonce: nonce(8) };
}

async function installedPolicy(root) {
  try {
    const bytes = await readBounded(path.join(root, 'config', 'policy.json'), 65_536, 'POLICY_UNREADABLE');
    return validatePolicy(parseBoundedJson(bytes, 65_536, 'POLICY_UNREADABLE'));
  } catch { return null; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  // The options of the modes PR-A removed stay declared: an installed windows/rearm-resident.ps1 (or a test fixture) that still passes
  // them gets this tool's own REFUSED line instead of a parse crash, and an unknown mode is refused by name below.
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, 'expected-halt-sha256': { type: 'string' }, 'expected-paused-sha256': { type: 'string' }, reason: { type: 'string' },
    by: { type: 'string' }, 'batch-key': { type: 'string' }, 'expected-ledger-entry-sha256': { type: 'string' }, holder: { type: 'string' },
    minutes: { type: 'string' }, ref: { type: 'string' } } });
  try {
    check(typeof values.root === 'string' && path.isAbsolute(values.root), 'ROOT_REQUIRED');
    // Whimwren Task fe8a2cbf (layer B): every mode but inspect writes a request a running resident acts on. Under a test marker the
    // root is judged first, so a test aimed outside the temporary directory is refused before anything else is checked; the
    // writers judge the folder they actually write into again (production-root-guard.mjs).
    if (positionals[0] !== 'inspect') refuseUnderTest(values.root);
    const state = path.join(values.root, 'state');
    if (positionals[0] === 'inspect') {
      // The installed policy names what the Windows side runs; without it the upgrade view still shows the files, but no agreement.
      const policy = await installedPolicy(values.root);
      console.log(JSON.stringify(await inspect({ pause: new PauseStore({ root: state, clock: Date.now }), intake: await readIntakePause(state),
        upgrade: await inspectUpgrade(values.root, policy) }), null, 2));
    } else if (positionals[0] === 'request-resume') {
      const file = await writeOwnerRequest(path.join(values.root, 'owner'), resumeRequest({ expectedPausedSha256: values['expected-paused-sha256'], by: values.by }));
      console.log(JSON.stringify({ status: 'RESUME_REQUESTED', file }));
    } else if (positionals[0] === 'request-intake-pause') {
      check(values.minutes === undefined || /^[0-9]{1,3}$/.test(values.minutes), 'INTAKE_REQUEST_REFUSED');
      const file = await writeOwnerRequest(path.join(values.root, 'requests'), intakePauseRequest({ holder: values.holder ?? 'owner',
        minutes: values.minutes === undefined ? undefined : Number(values.minutes), reason: values.reason }));
      console.log(JSON.stringify({ status: 'INTAKE_PAUSE_REQUESTED_SERVICE_WILL_HOLD_NEW_BATCHES', file }));
    } else if (positionals[0] === 'request-intake-resume') {
      const file = await writeOwnerRequest(path.join(values.root, 'requests'), intakeResumeRequest({ holder: values.holder ?? 'owner', reason: values.reason }));
      console.log(JSON.stringify({ status: 'INTAKE_RESUME_REQUESTED', file }));
    } else {
      check(false, 'MODE_REQUIRED');
    }
  } catch (error) {
    console.log(JSON.stringify({ status: 'REFUSED', code: error.code ?? 'UNCONFIRMED' }));
    process.exitCode = 1;
  }
}
