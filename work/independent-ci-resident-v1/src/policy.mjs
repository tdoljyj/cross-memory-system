// Installed resident policy. Written once by the Owner's elevated install (UAC) into an
// admin-only file whose SHA-256 is pinned in the service configuration; the executor refuses to
// run on any other bytes. Everything a batch may do is bounded here; nothing per batch widens it.
//
// Contract /2 (Source v2, Owner decision 1b5d3687):
//   - ciSourceManifestSha256: the CI Source manifest of the install record (record source-manifest.json),
//     which names the installed Source directory resident\source\<it> that the generic helper loads code
//     from and is the sourceManifestSha256 of every job; sourceManifestSha256 stays the installed-files
//     manifest (integrity, batch key);
//   - automaticAttempt2: the one automatic attempt 2 for an allow-listed clean transient failure before any
//     role was published (attempts.mjs); `enabled` and the delay before it are the only knobs;
//   - retention: the archive size at which a reminder receipt is written (50 GB; archives are rename-only
//     and never deleted by the resident), and how often it is measured;
//   - validUntil null = valid until the Source changes or the resident is uninstalled.
// Contract /3 (PR-A, free-minutes design S21) added `relay` (the switch for stage R, the hosted relay) and stage R's run cap as the
// ninth entry of stageRunMilliseconds. The hosted relay is removed (Owner 2026-11-14, DESIGN §76; it was never switched on): a
// `relay` key an installed policy still carries is accepted and dropped unread (LEGACY_POLICY_KEYS), and build-package leaves it out
// of every new package, so the generic upgrade converges each node's policy without a step of its own. Stage 9 stays a reserved
// number with its run cap (the installed policies and the broker's fixed stage table keep ten entries); no batch runs it.
// Contract /4 (resident quota redesign phase 2, step 1: design v0.5 §4.7, Task 6451a55d): the executor's own run queue
// (queue.mjs) and circuit breaker (breaker.mjs) take their bounds from here:
//   - limits.maxBatchesPer24h up to 72 (executions; at the limit the queue waits and the Owner is told, nothing is
//     dropped), limits.maxEvaluationsPer24h up to 96 (reservations that did not execute, without waits, environment
//     releases and supersessions: ledger.mjs#usage);
//   - limits.perPrBatchesPer24h (6), limits.waitingRetriesPer24h (48, the waits' own budget), limits.reevaluationsPerPrHeadPer24h
//     (6 new-trigger re-evaluations per PR commit), limits.releasesPerHeadPer24h (2), limits.queueDepth (100 live rows);
//   - breaker: consecutive (3), windowCount (4) within windowMs (1 hour), and the trial delays backoffMs (30, 60, 120 min).
//   - limits.unexecutedMaxPer24h is gone: the release cap and the waiting budget replace it (classify.mjs
//     #UNEXECUTED_REASON_RULES). The 10-minute cool-down stays.
// The design names the later settings of phase 2 (stage 8 parking, the merge train) in the same /4 table; each later
// step adds its own settings with its own contract number, so an installed policy only ever names what its code does.
// Contract /5 (phase 2, step 2: parking, design v0.5 §4.7, §4.9; Owner decision e1e19e2e item 4):
//   - stage8.mode: 'park' (the Owner's choice; the design's alternative grace15 is not implemented);
//   - park: maxParked (4: batches at A, or at B in the queue's first two places), maxParkedOutsideTop2 (8), maxMs (24 h
//     at B), stage8MaxTries (12), stage8RetriesPer24h (100 per PR, across its parked batches).
// Contract /6 and /8 (phase 2: the merge train in shadow mode, then on) gave the policy a `train` block and stage 10 its tenth entry in
// stageRunMilliseconds. The node's train is removed (task a423a4fe; the train runs hosted): a `train` key an installed policy still
// carries is accepted and dropped unread (LEGACY_POLICY_KEYS), and build-package leaves it out of every new package, so the generic
// upgrade converges each node's policy without a step of its own. Stage 10 stays a reserved number with its fixed 5-minute cap
// (the C# boundary and the installed policies keep ten entries); no batch runs it.
// Contract /9 (generation 10, network tolerance, DESIGN 53.3, 53.4; Task 125a5162 items 3 and 4): /8 plus
// breaker.network = { trialDelayMs, earlyTrialProbes, releasesPerHeadPer24h }:
//   - trialDelayMs: the wait for the trial of a breaker that only network faults opened (classify.mjs#networkFailure), every time (one
//     outage never stacks it); 1 minute up to breaker.backoffMs's first (it may only shorten the wait);
//   - earlyTrialProbes (1-10): that many read-only probes in a row that reached the outside make such a breaker's trial due now;
//   - releasesPerHeadPer24h (1-144): a network release of a head counts towards this cap instead of limits.releasesPerHeadPer24h, and
//     is tried again every 10 minutes; at the cap the row stops (lifted when the breaker closes, the probes see the outside again or
//     the Owner releases the breaker).
// /7 and /8 stay accepted exactly as they were: without breaker.network the breaker and the release cap behave as before (the Owner's
// release request works under any contract). Changing these numbers is a new policy (new hash, the Owner's UAC), never a per-batch input.
import { HEX64, REPO, UUID, check, exactKeys } from './canonical.mjs';
import { parseInstalledPackage } from './selfcheck.mjs';
import { pinnedNodeProfile } from './node-profile.mjs';

export const POLICY_CONTRACT_V7 = 'whimwren.independent-ci.resident-policy/7';
export const POLICY_CONTRACT_V8 = 'whimwren.independent-ci.resident-policy/8';
export const POLICY_CONTRACT_V9 = 'whimwren.independent-ci.resident-policy/9';
// /10 (generation 13, DESIGN §57.1, Owner Decision 2907d858): /9 and roleProbe.interruptedMax, the role probes (a queue watch is one)
// interrupted in a row (a restart or a power cut in the middle of one) after which the executor HALTs; fewer are recovered by itself.
export const POLICY_CONTRACT_V10 = 'whimwren.independent-ci.resident-policy/10';
// B7 rename: a /10 policy written before the rename (published packages, installed nodes) carries the clued name; both are read.
export const POLICY_CONTRACT_V10_LEGACY = 'clued.independent-ci.resident-policy/10';
const V10_CONTRACTS = Object.freeze([POLICY_CONTRACT_V10, POLICY_CONTRACT_V10_LEGACY]);
export const POLICY_CONTRACT = POLICY_CONTRACT_V7;
export const POLICY_CONTRACTS = Object.freeze([POLICY_CONTRACT_V7, POLICY_CONTRACT_V8, POLICY_CONTRACT_V9, ...V10_CONTRACTS]);
// The contracts that carry breaker.network (/9 and later).
const NETWORK_CONTRACTS = Object.freeze([POLICY_CONTRACT_V9, ...V10_CONTRACTS]);
export const REMINDER_BYTES_DEFAULT = 50 * 1024 ** 3;

// The fixed eight stages of the six-check batch (stages.json of the installed Source).
export const FIXED_STAGES = Object.freeze([
  { number: 1, name: 'native-work-admission', jobRole: 'work-admission', linuxWorker: false },
  { number: 2, name: 'gitleaks-execution', jobRole: 'gitleaks', linuxWorker: true },
  { number: 3, name: 'gitleaks-publication', jobRole: 'gitleaks', linuxWorker: false },
  { number: 4, name: 'trivy-execution', jobRole: 'trivy', linuxWorker: true },
  { number: 5, name: 'trivy-publication', jobRole: 'trivy', linuxWorker: false },
  { number: 6, name: 'placement-execution', jobRole: 'contract-placement', linuxWorker: true },
  { number: 7, name: 'placement-publication', jobRole: 'contract-placement', linuxWorker: false },
  { number: 8, name: 'native-control-pair', jobRole: 'control-admission', linuxWorker: false },
  // Stage 9 (stage R, the hosted relay): removed (DESIGN §76); a reserved number that no batch runs.
  { number: 9, name: 'hosted-relay', jobRole: null, linuxWorker: false },
  // Stage 10 (train maintenance): removed; a reserved number that no batch runs.
  { number: 10, name: 'train-maintenance', jobRole: null, linuxWorker: false },
]);
export const RELAY_STAGE = 9;
export const TRAIN_STAGE = 10;
// Local execution and publication stages of each heavy role (the dynamic part of a batch).
export const ROLE_STAGES = Object.freeze({ gitleaks: Object.freeze([2, 3]), trivy: Object.freeze([4, 5]), 'contract-placement': Object.freeze([6, 7]) });
// The heavy roles of every batch, in their fixed order.
export const HEAVY_ROLES = Object.freeze(Object.keys(ROLE_STAGES));
// Keys an installed policy may still carry from a removed feature: accepted, never read, dropped from the validated policy.
export const LEGACY_POLICY_KEYS = Object.freeze(['relay', 'train']);

const SID = /^S-1-5-21-\d+-\d+-\d+-\d+$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

export function validatePolicy(p) {
  exactKeys(p, ['contract', 'repo', 'baseBranch', 'sourceManifestSha256', 'ciSourceManifestSha256', 'residentManifestSha256', 'ownerAcceptance', 'validUntil', 'limits', 'breaker', 'stage8', 'park', 'companion', 'stageRunMilliseconds', 'linux', 'automaticAttempt2', 'retention', 'node', 'nodeProfileSha256',
    ...(V10_CONTRACTS.includes(p?.contract) ? ['roleProbe'] : []), ...LEGACY_POLICY_KEYS.filter(k => Object.hasOwn(p ?? {}, k))], 'POLICY_KEYS_INVALID');
  check(POLICY_CONTRACTS.includes(p.contract), 'POLICY_CONTRACT_INVALID');
  const node = pinnedNodeProfile(p.node, p.nodeProfileSha256);
  check(REPO.test(p.repo), 'POLICY_REPO_INVALID');
  check(p.baseBranch === 'main', 'POLICY_BASE_BRANCH_FIXED_MAIN');
  check(HEX64.test(p.sourceManifestSha256) && HEX64.test(p.ciSourceManifestSha256) && HEX64.test(p.residentManifestSha256), 'POLICY_SOURCE_PIN_INVALID');
  const carriesIdentity = Object.hasOwn(p.ownerAcceptance ?? {}, 'installedPackage');
  exactKeys(p.ownerAcceptance, ['decisionRef', 'installReceiptRef', ...(carriesIdentity ? ['installedPackage'] : [])], 'POLICY_ACCEPTANCE_KEYS_INVALID');
  if (carriesIdentity) {
    const identity = parseInstalledPackage(p.ownerAcceptance.installedPackage);
    check(identity && identity.ciSourceManifestSha256 === p.ciSourceManifestSha256, 'POLICY_PACKAGE_IDENTITY_INVALID');
  }
  check(UUID.test(p.ownerAcceptance.decisionRef), 'POLICY_ACCEPTANCE_DECISION_INVALID');
  check(p.ownerAcceptance.installReceiptRef === null || UUID.test(p.ownerAcceptance.installReceiptRef), 'POLICY_INSTALL_RECEIPT_INVALID');
  check(p.validUntil === null || (typeof p.validUntil === 'string' && ISO.test(p.validUntil)), 'POLICY_VALID_UNTIL_INVALID');
  exactKeys(p.limits, ['maxBatchesPer24h', 'maxEvaluationsPer24h', 'perPrBatchesPer24h', 'waitingRetriesPer24h', 'reevaluationsPerPrHeadPer24h', 'releasesPerHeadPer24h',
    'queueDepth', 'maxConcurrent', 'inboxMaxFiles', 'unexecutedCooldownMs', 'stageMarginMs'], 'POLICY_LIMIT_KEYS_INVALID');
  check(int(p.limits.maxBatchesPer24h, 1, 72), 'POLICY_RATE_INVALID'); // executions (10-started)
  check(int(p.limits.maxEvaluationsPer24h, 1, 96), 'POLICY_EVALUATION_RATE_INVALID'); // ledger.mjs#usage evaluations
  check(int(p.limits.perPrBatchesPer24h, 1, 72), 'POLICY_PR_RATE_INVALID'); // per PR
  check(int(p.limits.waitingRetriesPer24h, 0, 96), 'POLICY_WAITING_BUDGET_INVALID');
  check(int(p.limits.reevaluationsPerPrHeadPer24h, 0, 12), 'POLICY_REEVALUATION_CAP_INVALID'); // per PR commit
  check(int(p.limits.releasesPerHeadPer24h, 0, 6), 'POLICY_RELEASE_CAP_INVALID'); // per head
  check(int(p.limits.queueDepth, 1, 100), 'POLICY_QUEUE_DEPTH_INVALID');
  check(p.limits.maxConcurrent === 1, 'POLICY_SERIAL_EXECUTION_REQUIRED');
  check(int(p.limits.inboxMaxFiles, 1, 256), 'POLICY_INBOX_BOUND_INVALID');
  check(int(p.limits.unexecutedCooldownMs, 60_000, 86_400_000), 'POLICY_COOLDOWN_INVALID');
  check(int(p.limits.stageMarginMs, 60_000, 900_000), 'POLICY_MARGIN_INVALID');
  exactKeys(p.breaker, ['consecutive', 'windowCount', 'windowMs', 'backoffMs', ...(NETWORK_CONTRACTS.includes(p.contract) ? ['network'] : [])], 'POLICY_BREAKER_KEYS_INVALID');
  check(int(p.breaker.consecutive, 1, 10) && int(p.breaker.windowCount, 1, 20) && int(p.breaker.windowMs, 60_000, 86_400_000)
    && delayList(p.breaker.backoffMs), 'POLICY_BREAKER_INVALID');
  if (NETWORK_CONTRACTS.includes(p.contract)) validateBreakerNetwork(p.breaker);
  if (V10_CONTRACTS.includes(p.contract)) validateRoleProbe(p.roleProbe);
  exactKeys(p.stage8, ['mode'], 'POLICY_STAGE8_KEYS_INVALID');
  check(p.stage8.mode === 'park', 'POLICY_STAGE8_MODE_INVALID');
  exactKeys(p.park, ['maxParked', 'maxParkedOutsideTop2', 'maxMs', 'stage8MaxTries', 'stage8RetriesPer24h'], 'POLICY_PARK_KEYS_INVALID');
  check(int(p.park.maxParked, 1, 8) && int(p.park.maxParkedOutsideTop2, 0, 16) && int(p.park.maxMs, 3_600_000, 86_400_000) && int(p.park.stage8MaxTries, 1, 24)
    && int(p.park.stage8RetriesPer24h, 0, 200), 'POLICY_PARK_INVALID'); // per PR
  exactKeys(p.companion, ['userSid', 'heartbeatMaxAgeMs'], 'POLICY_COMPANION_KEYS_INVALID');
  check(SID.test(p.companion.userSid) && p.companion.userSid === node.ownerSid, 'POLICY_COMPANION_SID_INVALID');
  check(int(p.companion.heartbeatMaxAgeMs, 5_000, 600_000), 'POLICY_HEARTBEAT_INVALID');
  check(Array.isArray(p.stageRunMilliseconds) && p.stageRunMilliseconds.length === FIXED_STAGES.length
    && p.stageRunMilliseconds.every(ms => int(ms, 60_000, 5_400_000)), 'POLICY_STAGE_TIMES_INVALID');
  // Stage 10's cap is fixed: the C# boundary and SwapBroker allow exactly 5 minutes (independent review of 3c-1, m2).
  check(p.stageRunMilliseconds[TRAIN_STAGE - 1] === 300_000, 'POLICY_STAGE_TIMES_INVALID');
  exactKeys(p.linux, ['distribution', 'workerUnit', 'wsprepUnit', 'archiveUnit'], 'POLICY_LINUX_KEYS_INVALID');
  check(p.linux.distribution === node.wslDistribution, 'POLICY_DISTRIBUTION_FIXED');
  // B7-4b: the installed unit names follow the node's brand; the policy takes either spelling of the prefix, with each
  // field still pinned to its own kind.
  const unitNameIs = (v, kind) => new RegExp(`^(?:whimwren|clued)-ci-${kind}@\\.service$`).test(v ?? '');
  check(unitNameIs(p.linux.workerUnit, 'worker') && unitNameIs(p.linux.wsprepUnit, 'wsprep')
    && unitNameIs(p.linux.archiveUnit, 'archive'), 'POLICY_UNIT_NAMES_FIXED');
  // No general automatic retry: only the one bounded attempt 2 of attempts.mjs exists.
  exactKeys(p.automaticAttempt2, ['enabled', 'delayMs'], 'POLICY_ATTEMPT2_KEYS_INVALID');
  check(typeof p.automaticAttempt2.enabled === 'boolean' && int(p.automaticAttempt2.delayMs, 60_000, 3_600_000), 'POLICY_ATTEMPT2_INVALID');
  exactKeys(p.retention, ['reminderBytes', 'checkEveryMs'], 'POLICY_RETENTION_KEYS_INVALID');
  check(int(p.retention.reminderBytes, 1024 ** 3, 1024 ** 4) && int(p.retention.checkEveryMs, 60_000, 86_400_000), 'POLICY_RETENTION_INVALID');
  const current = Object.fromEntries(Object.entries(p).filter(([k]) => !LEGACY_POLICY_KEYS.includes(k)));
  return Object.freeze({ ...current, node, stages: FIXED_STAGES.map((s, i) => ({ ...s, runMilliseconds: p.stageRunMilliseconds[i] })) });
}

// roleProbe (contract /10): interruptedMax 1 HALTs at the first interrupted probe (the behaviour of /9 and earlier); up to 10.
export function validateRoleProbe(r) {
  exactKeys(r, ['interruptedMax'], 'POLICY_ROLE_PROBE_KEYS_INVALID');
  check(int(r.interruptedMax, 1, 10), 'POLICY_ROLE_PROBE_INVALID');
  return r;
}
const delayList = a => Array.isArray(a) && a.length >= 1 && a.length <= 6 && a.every((ms, i) => int(ms, 60_000, 86_400_000) && (i === 0 || a[i - 1] <= ms));
// breaker.network (contract /9, generation 10): the network breaker's trial delay (never longer than the policy's own first wait), the
// read-only probes that bring its trial forward and the network release cap per head.
export function validateBreakerNetwork(breaker) {
  const n = breaker.network;
  exactKeys(n, ['trialDelayMs', 'earlyTrialProbes', 'releasesPerHeadPer24h'], 'POLICY_BREAKER_NETWORK_KEYS_INVALID');
  check(int(n.trialDelayMs, 60_000, breaker.backoffMs[0]) && int(n.earlyTrialProbes, 1, 10) && int(n.releasesPerHeadPer24h, 1, 144), 'POLICY_BREAKER_NETWORK_INVALID');
  return n;
}

// Worst-case wall time of one batch: every formal stage at its cap plus the per-stage margin. Stages 9 and 10 are never part of a batch.
export const batchBudgetMs = policy => policy.stages.filter(s => s.number !== RELAY_STAGE && s.number !== TRAIN_STAGE).reduce((sum, s) => sum + s.runMilliseconds + policy.limits.stageMarginMs, 0);
