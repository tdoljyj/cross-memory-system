// Source v2 fixed layout for the resident executor (DESIGN §3, §7, §8.3). Pure constants and pure
// helpers; no I/O. Everything here is a fixed install fact, never derived from a trigger or a PR.
// B7 delta 1s (FABLE revision 41): the install root is not a literal. It is whichever of the two legal
// roots this copy of the Source sits in; a copy under neither (a development tree, a test runner) keeps
// the legacy root, so every path a node installed in the legacy root derives is byte-identical.
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const REPO = 'tdoljyj/cross-memory-system';

// ---- the two legal install roots (revision 41: one active root per node; recognition of the other is for upgrade) ----
export const ROOT_BRANDS = Object.freeze(['clued', 'whimwren']);
const NEW_ROOT_MARKERS = Object.freeze(['whimwrenindependentci', 'whimwren-independent-ci']);
export const INSTALL_ROOTS = Object.freeze({
  clued: Object.freeze({ winRoot: 'C:\\ProgramData\\CluedIndependentCI', linuxRoot: '/opt/clued-independent-ci', linuxState: '/var/lib/clued-independent-ci', linuxEtc: '/etc/clued-independent-ci' }),
  whimwren: Object.freeze({ winRoot: 'C:\\ProgramData\\WhimwrenIndependentCI', linuxRoot: '/opt/whimwren-independent-ci', linuxState: '/var/lib/whimwren-independent-ci', linuxEtc: '/etc/whimwren-independent-ci' }),
});
// The one root rule: the brand of a Source path. A path under the Whimwren root (Windows or Linux) is
// whimwren; anything else (the legacy root, a development tree, a test, an empty value) is clued.
export function brandOfPath(sourcePath) {
  const p = typeof sourcePath === 'string' ? sourcePath.replace(/\\/g, '/').toLowerCase() : '';
  return NEW_ROOT_MARKERS.some(m => p.includes(m)) ? 'whimwren' : 'clued';
}
// The root record a Source path implies: { brand, winRoot, linuxRoot, linuxState, linuxEtc }.
export function installRootOf(sourcePath) {
  const brand = brandOfPath(sourcePath);
  return Object.freeze({ brand, ...INSTALL_ROOTS[brand] });
}
// Every fixed path of the Source, derived from one root record. Nothing below is a second literal table.
export function residentLayout(sourcePath) {
  const root = installRootOf(sourcePath);
  const winRoot = root.winRoot, linuxState = root.linuxState;
  return Object.freeze({
    brand: root.brand,
    winRoot,
    winResident: `${winRoot}\\resident`,
    winRecord: `${winRoot}\\resident\\record`,
    winStage: `${winRoot}\\resident\\stage`,
    winHelpers: `${winRoot}\\resident\\helpers`,
    winSpool: `${winRoot}\\formal-spool`,
    winStateV2: `${winRoot}\\state\\v2`,
    nodeExe: `${winRoot}\\resident\\runtime\\node.exe`,
    linuxRoot: root.linuxRoot,
    linuxEtc: root.linuxEtc,
    linuxState,
    linuxSpool: `${linuxState}/formal-spool`,
    linuxSourceV2: `${root.linuxRoot}/source-v2`,
    linuxNode: `${linuxState}/toolchain-build-legacy-v1/node`,
    linuxPolicyDir: `${root.linuxEtc}/roles-v3`,
    linuxLauncherConfig: `${root.linuxEtc}/launcher.json`,
    linuxDescriptors: `/mnt/c/ProgramData/${winRoot.slice(winRoot.lastIndexOf('\\') + 1)}/resident/outbox`,
  });
}
const OWN_LAYOUT = residentLayout(fileURLToPath(import.meta.url));
// The root this copy of the Source sits in. Recomputed nowhere: every constant below is this record's field.
export const ROOT_BRAND = OWN_LAYOUT.brand;

// ---- Windows ----
export const WIN_ROOT = OWN_LAYOUT.winRoot;
export const WIN_RESIDENT = OWN_LAYOUT.winResident;
// Claim-free install record written ONCE by the elevated Source v2 install (admin-only; read by the
// resident and by whimwren-control). It replaces the per-batch installation/acceptance rebinds (S5, S6).
export const WIN_RECORD = OWN_LAYOUT.winRecord;
export const RECORD_FILES = Object.freeze(['installation.json', 'acceptance.json', 'source-manifest.json', 'signers.json']);
// Per-invocation stage inputs, one fresh directory per broker nonce (resident: modify; controller: read).
export const WIN_STAGE = OWN_LAYOUT.winStage;
export const WIN_HELPERS = OWN_LAYOUT.winHelpers;
export const GENERIC_HELPER = 'controller-formal-generic-v2.exe';
export const WIN_SPOOL = OWN_LAYOUT.winSpool;
// Controller (whimwren-control) state for Source v2. Effect journals live here, never in the spool, so
// no archive can ever move them (S13).
export const WIN_STATE_V2 = OWN_LAYOUT.winStateV2;
export const STATE_V2 = Object.freeze({
  effectsScan: `${WIN_STATE_V2}\\effects-scan`,
  effectsWorkAdmission: `${WIN_STATE_V2}\\effects-work-admission`,
  effectsControl: `${WIN_STATE_V2}\\effects-control`,
  batchClaims: `${WIN_STATE_V2}\\batch-claims`,
  receipts: `${WIN_STATE_V2}\\receipts`,
  temp: `${WIN_STATE_V2}\\temp`,
  // Quota phase 2, step 3a: every whimwren-merge-slot green stage 8 writes (green-ledger.mjs; whimwren-control only).
  greenLedger: `${WIN_STATE_V2}\\green-ledger`,
  // Quota phase 2, step 3c-1: one shadow record per stage-10 run (train-shadow-store.mjs; whimwren-control only).
  trainShadow: `${WIN_STATE_V2}\\train-shadow`,
  // Step 3c-2b (DESIGN §41.3): stage 10's sweep proofs, full-sweep cursor and front-batch records (train-sweep-store.mjs;
  // whimwren-control only, create-only files). Stage 8 reads the newest proof.
  trainSweep: `${WIN_STATE_V2}\\train-sweep`,
});
// The package's pinned node (install-resident.ps1 runtime\node.exe = record controllerNodeSha256), not the shared system node.
export const NODE_EXE = OWN_LAYOUT.nodeExe;
export const ORIGINAL_BINARY = '"C:\\ProgramData\\WhimwrenControl\\runner\\bin\\RunnerService.exe"';

// Virtual service account SID: S-1-5-80 + SHA-1 of the upper-case service name (UTF-16LE).
export function serviceSid(name) {
  const h = createHash('sha1').update(Buffer.from(name.toUpperCase(), 'utf16le')).digest();
  return `S-1-5-80-${[0, 1, 2, 3, 4].map(i => h.readUInt32LE(i * 4)).join('-')}`;
}
export const RESIDENT_SERVICE = 'WhimwrenCIResident';
export const BROKER_SERVICE = 'WhimwrenCISwapBroker';
export const RESIDENT_SID = serviceSid(RESIDENT_SERVICE);
export const SYSTEM_SID = 'S-1-5-18';
export const ADMINS_SID = 'S-1-5-32-544';
export const TRUSTED_INSTALLER_SID = serviceSid('TrustedInstaller');

// ---- Linux (WSL Ubuntu-24.04, root) ----
export const LINUX_STATE = OWN_LAYOUT.linuxState;
export const LINUX_SPOOL = OWN_LAYOUT.linuxSpool;
// Source v2 trusted checkout and the qualified toolchain node (S10: the worker unit, the relay
// record tool and the qualification all name this one node; v1's run-batch.ps1:87 named another).
export const LINUX_SOURCE_V2 = OWN_LAYOUT.linuxSourceV2;
export const LINUX_NODE = OWN_LAYOUT.linuxNode;
export const LINUX_POLICY_DIR = OWN_LAYOUT.linuxPolicyDir;
export const LINUX_LAUNCHER_CONFIG = OWN_LAYOUT.linuxLauncherConfig;
export const LINUX_DESCRIPTORS = OWN_LAYOUT.linuxDescriptors;
export const LINUX_WSPREP = id => `${LINUX_STATE}/ws-prep-${id}`;

// ---- the fixed eight stages and the maintenance stages 10-12 (stages.json semantics; S11 gives each a stable failure catalogue) ----
const P = 'work/actions-hosted-migration/independent-ci-v1/';
export const ENTRY_V2 = Object.freeze({
  'work-admission': `${P}src/formal-work-admission-check-v2/startup.mjs`,
  'scanner-issuer': `${P}worker/protected-job-bridge-v4/windows-issuer.mjs`,
  'check-publisher': `${P}runtime/one-shot-v2.mjs`,
  'control-checks': `${P}src/independent-control-checks-v2/startup.mjs`,
  // Stage 10 (quota phase 2, step 3c-1): train maintenance, read-only in shadow mode.
  'train-maintenance': `${P}src/independent-control-checks-v2/train-maintenance.mjs`,
  'role-probe': `${P}src/resident-v2/role-probe-entry.mjs`,
  'revocation-maintenance': `${P}src/resident-v2/revocation-entry.mjs`,
});
// Kind 'formal': the fixed eight stages, all derived with the batch. Number 9 is reserved (the hosted relay,
// removed; resident DESIGN §76): it has no row, so stageByNumber(9) is null and no stage package can name it.
const ROWS = [
  { number: 1, kind: 'formal', name: 'native-work-admission', entryRole: 'work-admission', jobRoles: ['work-admission'], runMilliseconds: 900_000, linuxWorker: false },
  { number: 2, kind: 'formal', name: 'gitleaks-execution', entryRole: 'scanner-issuer', jobRoles: ['gitleaks'], runMilliseconds: 2_700_000, linuxWorker: true },
  { number: 3, kind: 'formal', name: 'gitleaks-publication', entryRole: 'check-publisher', jobRoles: ['gitleaks'], runMilliseconds: 900_000, linuxWorker: false },
  { number: 4, kind: 'formal', name: 'trivy-execution', entryRole: 'scanner-issuer', jobRoles: ['trivy'], runMilliseconds: 1_800_000, linuxWorker: true },
  { number: 5, kind: 'formal', name: 'trivy-publication', entryRole: 'check-publisher', jobRoles: ['trivy'], runMilliseconds: 900_000, linuxWorker: false },
  { number: 6, kind: 'formal', name: 'placement-execution', entryRole: 'scanner-issuer', jobRoles: ['contract-placement'], runMilliseconds: 600_000, linuxWorker: true },
  { number: 7, kind: 'formal', name: 'placement-publication', entryRole: 'check-publisher', jobRoles: ['contract-placement'], runMilliseconds: 900_000, linuxWorker: false },
  // Stage 8 waits inside the control helper for the Native merge-queue head (S8), so it gets the
  // longest window: min(merge slot 45 min, claim, acceptance) bounded by this cap.
  { number: 8, kind: 'formal', name: 'native-control-pair', entryRole: 'control-checks', jobRoles: ['control-admission', 'control-merge-slot'], runMilliseconds: 2_700_000, linuxWorker: false },
  // Stage 10 (quota phase 2, step 3c-1; DESIGN §21.1): train maintenance, outside any batch. Its one job is a train run
  // (train-run.mjs), not a job of contract /3; derive-batch.mjs --train-run derives it.
  { number: 10, kind: 'train', name: 'train-maintenance', entryRole: 'train-maintenance', jobRoles: ['train-run'], runMilliseconds: 300_000, linuxWorker: false },
  // C2 is outside PR batches and quotas. Existing stages 1–10 retain their exact caps.
  { number: 11, kind: 'role-probe', name: 'role-probe', entryRole: 'role-probe', jobRoles: ['role-probe-run'], runMilliseconds: 60_000, linuxWorker: false },
  // Independent negative-effect maintenance, outside PR batches and scanner quotas.
  { number: 12, kind: 'revocation-maintenance', name: 'revocation-maintenance', entryRole: 'revocation-maintenance', jobRoles: ['revocation-maintenance-run'], runMilliseconds: 300_000, linuxWorker: false },
];
export const STAGES_V2 = Object.freeze(ROWS.map(s => Object.freeze({ ...s, jobRoles: Object.freeze([...s.jobRoles]) })));
export const FORMAL_STAGES_V2 = Object.freeze(STAGES_V2.filter(s => s.kind === 'formal'));
export const TRAIN_STAGE_NUMBER = 10;
export const TRAIN_STAGE_V2 = STAGES_V2.find(s => s.number === TRAIN_STAGE_NUMBER);
export const ROLE_PROBE_STAGE_NUMBER = 11;
export const REVOCATION_STAGE_NUMBER = 12;
// The job roles of one stage package: exactly the row's roles.
export function stageJobRolesValid(row, roles) {
  return !!row && Array.isArray(roles) && roles.length === row.jobRoles.length && roles.every((r, i) => r === row.jobRoles[i]);
}
export const STAGE_MARGIN_MS = 180_000;
export const stageByNumber = n => STAGES_V2.find(s => s.number === n) ?? null;
// Outcome records written by the v2 node entries (one per broker nonce, create-only), read by the
// resident's stage invoker to turn a stage ending into a stable failure code (S11). Step 3c-2b (DESIGN §41.7): the path stays
// flat (the open month segment; the generic helper hashes exactly this path); stage 10 later moves the outcomes of past months
// into receipts\<yyyy-mm>\ under the same name (state-retention.mjs#closeOutcomeMonths).
export const OUTCOME_CONTRACT = 'clued.independent-ci.entry-outcome/2';
export const outcomeFile = nonce => `${STATE_V2.receipts}\\outcome-${nonce}.json`;
export const nativeReceiptFile = nonce => `${STATE_V2.receipts}\\windows-formal-entry-${nonce}.json`;

export const HEX64 = /^[0-9a-f]{64}$/;
export const NONCE32 = /^[0-9a-f]{32}$/;
export const BATCH_ID = /^[0-9a-f]{16}-[0-9a-f]{12}$/;
