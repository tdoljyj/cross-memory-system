// Stage 10 entry of Source v2, "train maintenance" (resident quota redesign phase 2, step 3c-1; design v0.5 §5.5;
// DESIGN §21, §41; Owner decisions 2eea28a1, 263f9701). Run by the generic helper as whimwren-control, outside any batch:
//   node train-maintenance.mjs --run --stage <nonce> --config-sha256 <sha>
// It reads Whimwren's merge-slot holder (which doubles as the on-duty probe), main, main's rules, the front PR and its
// test merge, and the green ledger; computes what the train WOULD do (train-facts.mjs); writes one record per run
// (train-shadow-store.mjs) and returns the facts to the resident. The train-run job's mode decides what else it does:
//   shadow       reads only (sideEffects 0). It also computes the incremental and the segmented full sweep
//                (train-sweep.mjs) and records what they would revoke, with calls and time; it writes nothing to GitHub
//                or Whimwren, only its own cursor (state\v2\train-sweep, full-shadow records: never counted for on).
//   on           (ACTIVE only; DESIGN §41.2-41.6) Source check over ci_nodes_status; the take-over sweep (always a full
//                sweep since onSince: no watermark short cut, review R2 B1); the incremental sweep and a full-sweep
//                segment, with revocations confirmed twice; the sweep proof; keepalive once; adopt, return or touch
//                failed; the protected-layer check (H contains T); and for OPEN_FRONT_BATCH the hard-cap budget, touch
//                running and its read-back, then the front batch (the executor's one source of S), unless this node's
//                batch of the same S is still running. Last, inside the round's budget, the PR lifecycle reconcile
//                (reconcileLifecycle). The watermark (informational) after a confirmed full sweep. Generation 28
//                (resident ADR 0017): a bound front that waits for its front batch, or whose front batch runs or is parked, gets
//                one touch running when its merge slot has less than 20 minutes left (renewFrontSlot; one slot write a round).
//   revoke-only  (under PAUSE; §41.3) the three kinds of revocation, the incremental sweep and the proof; no batch, no
//                touch, adopt, return or keepalive.
// The job's sweep (train-run /3; Owner decision 9e2511fe; resident DESIGN §65) says what the full sweep is for in mode on:
//   gate         as before: the take-over full sweep gates every batch (TRAIN_TAKEOVER_SWEEP_PENDING until it completes since
//                onSince), and a completed one lets a proof cover a green whatever strict says (fullSweepSinceOn).
//   audit, off   strict-permanent mode: strict is on for good, so GitHub merges a head H only when it contains main's tip T and
//                merge(T, H) has H's tree: what was tested is what lands. No full sweep gates anything and no proof ever says
//                fullSweepSinceOn (stage 8 can then only green through the live-strict current-front route); the front batch opens
//                on the strict current-front observation alone; strict read off is TRAIN_STRICT_OFF with a PAUSE request. audit runs
//                one full round as a background audit at most once AUDIT_EVERY_MS (no expiry, segments only where §62.8 lets a round
//                count one); off starts none of its own. A rewritten main still holds new batches until a round of scope all
//                completes (§60.2): both start that round at once.
// Push mode (resident ADR 0018; the stage file train-landing.json, train-landing.mjs): with train.landing 'push' and the landing
// port, mode on also (a) adopts every member of each batch of this node whose S main now contains (riders first, the front last;
// a member whose PR moved to another head is not adopted), (b) turns the executor's frontOutcome of a batch of several members into
// bisection instead of touch failed (a frontOutcome names its batch by PR, head and S: train-maintenance.mjs#liveFrontBatch), and (c)
// opens the front batch on the batch it composes: the front, then riders (open PRs into
// main with this install's Native Task binding and App 5368905's whimwren-work-admission success on their head, by PR number, up to the
// effective batch size), S = GitHub's test merge for one member or the cumulative merge on whimwren-train/staging.tmp for several,
// whimwren-train/staging pointed at S (the CI trigger) and a landing-batch record. A strict head that does not contain main's tip is no
// longer FRONT_NEEDS_MAIN_MERGE there (the train lands merge(T, H) itself); a protected-layer one still is on a node. On the hosted
// train (戊′, PLAN-cicd-endstate-v3-20261130 §2.2, §6 卡点一) a member boards only past the boarding gate (train.boardMember: the
// hosted admission and the light checks green on its head, the PR open and not a draft) and a protected-layer one need not contain
// main either: once S is composed, each protected file it changed must be in S as in its head, or it goes back naming the files.
// Three ways (ADR 0018 §2 L2 item 7, Fable 2026-11-20): 'push' installed means "can push". Each run reads main's rules and each ruleset's
// bypass (train-landing.mjs#landingRoute); only route push takes (c)'s push behaviour (a head behind main, several members). Otherwise
// the front batch opens as the current path needs it (the head contains main, one PR a batch), and is still composed here: S on
// whimwren-train/staging, so the four Actions checks run on S (the rehearsal stage 8 records). (a) and (b) stay with push installed. The
// route and what push still misses are in the facts (landing.route, landing.missing).
// A read that fails before anything was written ends the run BLOCKED with zero side effects; after the first write every
// failure becomes a decision (TRAIN_REVOKE_UNCONFIRMED, TRAIN_SWEEP_INCOMPLETE, ...) or, if it still throws, UNCERTAIN with
// the true count (settleTrain).
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runEntry, controllerPrincipal, controllerPorts, observationLog } from '../resident-v2/entry-runtime.mjs';
import { STAGE_MARGIN_MS, STATE_V2, TRAIN_STAGE_V2 } from '../resident-v2/layout.mjs';
import { stateRetention } from '../resident-v2/state-retention.mjs';
import { sharedTrainSchedule, validateTrainRun } from '../resident-v2/train-run.mjs';
import { admissionExternalIdV2, claimGeneration, makeJobV2, MAX_ATTEMPT_V2 } from '../job-v2.mjs';
import { GreenLedger } from './green-ledger.mjs';
import { closeGreenLedgerGroups } from './green-ledger-closed.mjs';
import { APP_ID, evaluateFirstTrainQueue, factsValid } from './publisher.mjs';
import { RULESET_UNREADABLE, RULESET_READ_FAILED, REQUIRED_CHECKS_UNREADABLE, appScansPinned, readMainRules, requiredCheckFailure, TRAIN_ONLY_CHECKS } from './train-rules.mjs';
import { decideShadow, frontPullFacts, requiredFailureExcused, requiredYieldReason, trainFacts, validateTrainFacts, NO_ACTIONS } from './train-facts.mjs';
import { TrainShadowStore } from './train-shadow-store.mjs';
import { TrainSweepStore } from './train-sweep-store.mjs';
import { runStrictLane, strictIdentity, strictSettingsDigest, strictReadiness, strictFrontReadiness, strictFrontSourceHealthy, sealedHolderStop, sweepProgress, recordFollows } from './train-strict.mjs';
import { ScanProgress } from './train-scan-progress.mjs';
import { layerOf, loadPolicy } from '../../../../../scripts/ci/merge-admission-policy.mjs';
import { resolvePRTaskBinding } from '../../../../../scripts/ci/whimwren-pr-task-binding.mjs';
import { BATCH_MAX_LIMIT, STAGING_REF, STAGING_TMP_REF, effectiveBatchMax, pickMembers, bisectAfter, readBatchChain, readStageTrainLandingFact, readLandingRoute,
  invalidateTrainIntent, publishTrainStaging, reconcileTrainIntent, trainMainContains, validTrainMembers, fixTrainMarker, sharedTrainMembers,
  TRAIN_STAGING_WORKFLOWS, runsOfRequired, ABSENT_OID, exactTrainChecksDecision, TRAIN_LANDING_CHECK_FAILED, TRAIN_LANDING_RULES_MISSING,
  TRAIN_CHECKS_WAITING } from './train-landing.mjs';
import { createSharedTrainPorts } from './train-shared-ports.mjs';
import { createLandingPort } from './train-landing-port.mjs';
import { TRAIN_FAILURE, TRAIN_PROTOCOL_VERSION, trainBatchKey, trainEffectKey, trainHeadWorkKey, trainLandingSlotKey } from '../merge-train-v2-contract.mjs';
import { trainPortsV2 } from './train-mode.mjs';
import { digest } from '../proof.mjs';
import { FIXED_APP } from '../resident-v2/record.mjs';
import { MAX_REVOKES_PER_RUN, SLOT_CHECK, SWEEP_BUDGET_MS, countedGithub, createSweeper, fullSweepSegment, incrementalSweep, ledgerGreens,
  publicationHeads, revokeGreens } from './train-sweep.mjs';

export const TRAIN_FACTS_STATUS = 'TRAIN_FACTS';
// §41.4 hard cap: the running clock runs 90 minutes; a front batch needs its budget, one stage-8 attempt (90 s) and the
// helper margin before the slot would lapse. At most two front batches per head, counted from this node's own records
// (review R2 minor 1, residual): no shared channel lists another node's front batches (the stream lists open publications
// only, GitHub shows a batch only once it published), so after a take-over a head may get up to two more.
export const RUNNING_CLOCK_MS = 90 * 60_000;
export const STAGE8_ATTEMPT_MS = 90_000;
export const MAX_FRONT_BATCHES_PER_HEAD = 2;
// Generation 28 (resident ADR 0017): a bound front's merge slot with less than this left is renewed (renewFrontSlot).
export const SLOT_RENEW_BELOW_MS = 20 * 60_000;
// Generation 23 (DESIGN §62.8): an open or a batch's first refresh skips the take-over full-sweep segment only when at most this many
// rounds came after the newest round that counted one, so at most MAX_SKIPS_BEFORE_SKIP + 1 rounds in a row skip it.
export const MAX_SKIPS_BEFORE_SKIP = 2;
// Nodes whose heartbeat is older than this are not compared (§41.6).
export const SOURCE_HEARTBEAT_WINDOW_MS = 24 * 3_600_000;
export const KEEPALIVE_MAX_PRS = 50;
// Ledger cleanup only while this much of the 5-minute stage is still ahead.
const CLEANUP_BEFORE_MS = 240_000;
// No revocation is started after this, and no second read-back or cleanup step after the next (review R2 minor 5).
export const REVOKE_WRITE_BEFORE_MS = 200_000;
export const STAGE_WORK_BEFORE_MS = 250_000;
// GitHub 工作流运行／检查运行未结束的全部状态。
const RUN_IN_FLIGHT = Object.freeze(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
// 块 B′（PLAN-train-f-leftovers-20261203 B）：只用于一种情形——推了暂存而 S 上有必需名始终没有运行（运行没创建，裁决的 waiting
// 'runs_missing'）：这么久仍没有就按“未定”作废（TRAIN_CHECK_UNDETERMINED，成员留队）。取 GitHub merge queue 的默认
// check_response_timeout_minutes。运行都已结束而没有结论的不等它：当拍重跑一次或作废（processSharedBatch）。
export const TRAIN_CHECK_UNDETERMINED_AFTER_MS = 60 * 60_000;
// 674630b7：批的必需检查全绿超过这么久、这一拍处理完批仍没进 main，带 facts.greenStale；这一拍没落成时入口判红叫醒。
export const TRAIN_GREEN_NOT_LANDED_AFTER_MS = 30 * 60_000;
export const GITHUB_ACTIONS_BOT_ID = 41898282;
const SHA = /^[0-9a-f]{40}$/;
const EPOCH = '1970-01-01T00:00:00.000Z';
const fail = code => { throw Object.assign(new Error(code), { code }); };
const isoOf = ms => new Date(ms).toISOString();
const normal = v => (Number.isFinite(Date.parse(v ?? '')) ? isoOf(Date.parse(v)) : null);
const TESTED = /\bmain@([0-9a-f]{40}), tested ([0-9a-f]{40}) \(tree ([0-9a-f]{40})\)/;
// Strict-permanent audit: a new full round at most this long after the last one completed (or the abandoned one started).
export const AUDIT_EVERY_MS = 24 * 3_600_000;
// Abandoned rounds that restart at once in audit and off mode (and the scope reasons whose rounds count segments in off): until a round of scope all completes they hold new batches (§60.2) or keep a
// legacy unconfirmed count.
const AUDIT_RESTART_NOW = Object.freeze(['TRAIN_MAIN_REWRITTEN', 'TRAIN_LEGACY_REVOKE_PENDING']);
const freshFull = () => ({ state: 'none', via: null, startedAt: null, completedAt: null, onSince: null, mainSha: null, nextPage: 1, nextIndex: 0, prs: 0, commits: 0,
  heads: 0, revoked: 0, unconfirmed: 0, wouldRevoke: 0, calls: 0, ms: 0, reason: null, scope: 'all', scopeReason: null });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
// PLAN-85203b96（租约到期另一台接手）。演练：成员 head 提交带这一行 trailer，列车在该批以代次 2 取得后放弃、不归还（租约自然到期，下一拍接手）。
export const DRILL_TRAILER = 'Whimwren-Drill: batch-lease-expiry';
const DRILL_LINE = /^Whimwren-Drill:[ \t]*batch-lease-expiry[ \t]*$/m;
// B 项：拍内读到 ci_head_lease_held 带 ci_retry_after，距到期不超过一个批租约（90 秒）时原地等到点再接手，不留给下一次触发（cron 最长 10 分钟）。
// 到期点还须落在本拍 STAGE_WORK_BEFORE_MS 之内，等完留得下接手后的工作。多等 1 秒：服务端按 expires_at<=t 判到期，防两端钟差。
export const LEASE_WAIT_MAX_MS = 90_000;
const LEASE_WAIT_MARGIN_MS = 1_000;
// While the take-over sweep runs, discover the unique open PR whose Native Task projection
// names the queue's current claim. Only mode on may auto-bind a uniquely authorized head.
// At most this many of the most recently updated open PRs into main are read per run.
export const FRONT_BIND_MAX_READS = 10;

// Shadow wrapper kept for the 3c-1 callers: the facts only.
export async function readTrainFacts(ports) { return (await runTrain(ports)).facts; }

// Pure over its ports (tested with fakes). ledger, sweepStore, publications may be null (could not be opened): the
// sweep is then incomplete (on, revoke-only) or not computed (shadow). layerOfPaths: the PR's changed paths -> its
// merge-admission layer (main: merge-admission-policy.mjs over the held policy; default and any failure: 'protected').
// -> { facts, sideEffects }. A throw after a write carries the count (e.sideEffects; settleTrain, review R2 M5).
export async function runTrain(ports) {
  const fx = { n: 0 };
  const startedAt = (ports.clock ?? Date.now)();
  try {
    if (ports.trainV2 !== undefined) {
      if (typeof ports.trainV2?.readMaintenance === 'function' && !ports.trainV2.command)
        return await runSharedLandingMaintenance(ports, fx, startedAt);
      return await runSharedTrain({ ...ports, startedAt }, fx);
    }
    const result = await runTrainCounted({ ...ports, startedAt }, fx);
    const claimBindings = ports.observeBindings === true ? await observePRClaimBindings(ports, startedAt) : null;
    return claimBindings === null ? result : { ...result, facts: validateTrainFacts({ ...result.facts, claimBindings }) };
  }
  catch (e) { if (fx.n > 0) throw Object.assign(e instanceof Error ? e : new Error(String(e)), { sideEffects: fx.n }); throw e; }
}

// Mechanical mode 'on': after this many takings of one forming batch, an answer still not read turns the tick red.
const MECHANICAL_UNREADABLE_GENERATIONS = 10;
// The kinds of pending work one tick may walk (activate, compose, stage, reconcile, adopt): T2's step cap per tick.
const MAINTENANCE_STEPS_MAX = 5;
// 组批一拍最多按名次过门的成员数（任务 30cd4cbe；与 held 前 N 项同取 20，长队列不放大本拍读量）。
const BOARDING_SCAN_LIMIT = 20;
// 让拍规则（PLAN-fad5fe9b-train-batching-20261213 §3，修订 18 第 4 条）：已跑下限——在跑的非红上车门已跑不足此刻不计入让拍
// （刚开跑的门离结束还远，等它是白等）；等待上限——holding 里有已跑 ≥下限的门时，已就绪成员里最早的就绪时刻距今不足此刻，
// 本拍不组批（让最早就绪者等在跑的门跑完；满上限就不再等，防卡死）。
const BOARDING_RUNNING_MIN_MS = 3 * 60_000;
const BOARDING_HOLD_MS = 5 * 60_000;

async function runSharedLandingMaintenance({ job, github, landing, trainLanding, trainV2: native, clock = Date.now, assertLive = () => {} }, fx, startedAt) {
  const facts = (onDuty, decision, actions = NO_ACTIONS) => ({ facts: trainFacts({ mode: job.mode, at: isoOf(startedAt),
    onDuty, decision, actions, holders: [], mainSha: null, rules: null, front: null, revoke: [], ledger: null }), sideEffects: fx.n });
  if (native.protocolVersion !== TRAIN_PROTOCOL_VERSION) return facts(false, 'TRAIN_SOURCE_UNREADABLE');
  if (job.mode !== 'on' || job.sweep === 'gate' || trainLanding?.landing !== 'push' || trainLanding.unreadable || !landing)
    return facts(false, 'NOT_ON_DUTY');

  const counted = { ...landing };
  for (const method of ['createGenerationMarker', 'activateGeneration', 'invalidateGeneration', 'prepareBatchTmp', 'mergeIntoBatchTmp', 'stageIntent']) {
    counted[method] = async value => { assertLive(); fx.n++; return landing[method](value); };
  }
  // T2 (PLAN-pr-to-merge-latency-20261202 §2 T2): one tick walks the whole to-do: after each step it reads the pending work again
  // and stops only at idle (or at adopt, which ends the batch and returns). The step count is capped by the kinds of to-do (5:
  // activate, compose, stage, reconcile, adopt).
  // A step that left the same to-do on the same batch made no progress (e.g. staging runs still running): stop, the next tick retries.
  let previous = null;
  for (let steps = 0; steps < MAINTENANCE_STEPS_MAX; steps++) {
    const work = await native.readMaintenance({ runId: job.runId });
    if (work?.kind === 'idle') return facts(true, 'NO_FRONT');
    const { batch } = work ?? {};
    const signature = `${work?.kind}|${batch?.batchId}`;
    if (signature === previous) break;
    previous = signature;
    if (!validTrainMembers(batch?.members) || batch.scope?.repositoryId !== native.repositoryId || batch.scope?.targetBranch !== 'main'
      || batch.sourceSha256 !== job.sourceManifestSha256 || trainBatchKey({ ...batch.scope, baseSha: batch.baseSha, members: batch.members,
        sourceSha256: batch.sourceSha256, policyVersion: batch.policyVersion, round: batch.round }) !== batch.batchId)
      fail(TRAIN_FAILURE.LEASE_STALE.resident);
    const ports = { batch, github, landing: counted, native, clock };
    switch (work.kind) {
      case 'activate':
        if (await native.atomicLandingQualified({ repository: job.repo, appId: APP_ID }) !== true) fail(TRAIN_FAILURE.LEASE_STALE.resident);
        await activateTrainGeneration({ ...ports, prepared: work.activation });
        break;
      case 'compose':
        await composeTrainV2Batch(ports);
        break;
      case 'stage':
        await stageTrainV2Batch(ports);
        break;
      case 'reconcile':
        if (!matchesLandingBatch(work.intent, batch)) fail(TRAIN_FAILURE.LEASE_STALE.resident);
        await reconcileTrainV2Landing({ ...ports, work });
        break;
      case 'adopt': {
        const { receipt } = work;
        if (!receipt?.receiptId || !matchesLandingBatch(receipt.intent, batch)) fail(TRAIN_FAILURE.LEASE_STALE.resident);
        const result = await adoptTrainReceipt({ receipt, native: { adoptMember: async member => {
          assertLive();
          fx.n++;
          return native.adoptMember(member);
        } }, readRefs: () => landing.readTrainRefs(), contains: (test, main) => trainMainContains(github, test, main),
        readPull: pr => github.readPullRequest(pr) });
        return facts(true, result.complete ? 'FRONT_ADOPTED' : 'TRAIN_FRONT_NOT_PROVEN',
          { ...NO_ACTIONS, adopted: result.complete });
      }
      default: fail(TRAIN_FAILURE.LEASE_STALE.resident);
    }
  }
  return facts(true, 'TRAIN_FRONT_BATCH_RUNNING');
}

function matchesLandingBatch(intent, batch) {
  return intent?.batchId === batch.batchId && intent.baseSha === batch.baseSha && intent.testSha === batch.testSha
    && digest(intent.members) === digest(batch.members) && intent.slotId === trainLandingSlotKey(batch.scope)
    && intent.effectId === trainEffectKey({ ...batch.scope, action: 'landing_send',
      subject: [batch.batchId, intent.generation, intent.generationRefOid, batch.baseSha, batch.testSha] });
}

async function activateTrainGeneration({ batch, prepared, landing, native, clock }) {
  const { intent } = prepared ?? {};
  if (intent?.batchId !== batch.batchId || intent.generation !== batch.generation || intent.baseSha !== batch.baseSha
    || !['reserved', 'sent', 'unknown', 'settled'].includes(prepared.state)
    || !SHA.test(intent.generationRefOid ?? '')
    || intent.effectId !== trainEffectKey({ ...batch.scope, action: 'batch_reserve',
      subject: [batch.batchId, batch.generation, intent.generationRefOid, batch.baseSha] }))
    fail(TRAIN_FAILURE.LEASE_STALE.resident);
  const fixed = await fixTrainMarker({ prepared, port: landing, fix: native.fixActivationMarker, transition: 'activate',
    field: 'activatedRefOid', clock });
  const marker = fixed.intent.activatedRefOid;
  if (!SHA.test(marker ?? '') || marker === ABSENT_OID || marker === intent.generationRefOid) fail(TRAIN_FAILURE.LEASE_STALE.resident);
  const read = () => landing.readTrainRefs().catch(() => null);
  const matched = refs => refs?.mainSha === batch.baseSha && refs.generationRefOid === marker;
  let refs = await read();
  if (!matched(refs) && refs?.mainSha === batch.baseSha && refs.generationRefOid === intent.generationRefOid
    && fixed.state === 'reserved' && Date.parse(intent.expiresAt) > clock()
    && await native.authorizeGenerationActivation(fixed.intent) === true) {
    try { await landing.activateGeneration({ beforeOid: intent.generationRefOid, afterOid: marker, effectId: intent.effectId }); }
    catch { /* a lost reply still requires read-back */ }
    refs = await read();
  }
  return native.reconcileGenerationActivation({ intent: fixed.intent, result: { state: matched(refs) ? 'activated' : 'unknown', refs } });
}

const HASH = /^[0-9a-f]{64}$/;
const batchHandle = ({ batchId, generation }) => ({ batchId, generation });
const queueSubject = ({ pr, headSha, claimId, fence, epoch }) =>
  ({ pr, head_sha: headSha, claim_id: claimId, claim_fence: fence, execution_epoch: epoch });
const workHandle = ({ work_key, generation, lease_version }) => ({ work_key, generation, lease_version });

// executorAppId (己′＋乙′, PLAN-cicd-endstate-v3-20261130 §2.2): the App main's rules and the landing route are read as; the node entry
// leaves it (this App), the train tick (scripts/ci/whimwren-train-hosted.mjs) passes the hosted admission App.
async function runSharedTrain({ job, trainV2: train, github, native, landing, trainLanding, admission, live = () => {},
  clock = Date.now, startedAt, executorAppId = APP_ID, sleep = wait, notice = line => console.log(line) }, fx) {
  validateTrainRun(job);
  const scope = train?.scope;
  let onDuty = false, mainSha = null, rules = null, route = null, appScans = null, openFrontBatch = null;
  let holderPackage, fleetNodes = null, nodesDropped = 0, sourceStop = null, held = [];
  // 任务 889bc340：这一拍在等什么（facts.wait），与 held 一样在 validate 之前写入。lastActive、activeIds：本拍最后一次读到的待办里的批。
  let wait = null, lastActive = false, activeIds = [], lastView = null;
  const facts = (decision, recheck = true) => {
    const out = {
      facts: validateTrainFacts({ ...trainFacts({ mode: job.mode, at: isoOf(startedAt), onDuty, holders: [],
        mainSha, rules, appScans, landing: route, front: null, revoke: [], ledger: null, openFrontBatch,
        nodes: fleetNodes, holderPackage, nodesDropped,
        ...(job.mode !== 'shadow' ? { decision } : {}) }),
        ...(held.length ? { held } : {}),
        ...(wait ? { wait } : {}),
        sharedWork: sharedTrainSchedule(clock(), recheck) }),
      sideEffects: fx.n,
    };
    // 一拍没能前进又不属于等待：把原因带进 facts.reason，入口判红（train-maintenance.mjs#processSharedBatch 的 stall）。
    // 停放（托管兜底被拒，PLAN-train-hosted-fallback-20261205 2.4）：不判红，带进 facts.park，入口报进 beat_report。
    const parked = fx.park ? { ...out, facts: { ...out.facts, park: fx.park } } : out;
    const late = fx.greenStale ? { ...parked, facts: { ...parked.facts, greenStale: fx.greenStale } } : parked;
    return fx.stall ? { ...late, facts: { ...late.facts, reason: fx.stall } } : late;
  };
  if (job.mode !== 'on') return facts('NOT_ON_DUTY', null);
  if (train?.protocolVersion !== TRAIN_PROTOCOL_VERSION || typeof train.command !== 'function'
    || !(Number.isSafeInteger(scope?.repositoryId) && scope.repositoryId > 0) || scope.targetBranch !== 'main')
    return facts('TRAIN_SOURCE_UNREADABLE');
  if (job.sweep === 'gate' || trainLanding?.landing !== 'push' || trainLanding.unreadable === true)
    return facts('TRAIN_SOURCE_UNREADABLE', null);

  const command = async (action, payload = {}) => {
    live();
    if (sourceStop && ['batch_reserve', 'landing_prepare', 'landing_send'].includes(action)) fail(sourceStop);
    if (action !== 'work_pending' && action !== 'batch_read') fx.n++;
    const reply = await train.command({ protocol_version: TRAIN_PROTOCOL_VERSION, action, repository_id: scope.repositoryId,
      target_branch: scope.targetBranch, source_manifest_sha256: job.sourceManifestSha256, ...payload });
    return reply?.result ?? reply;
  };
  const idle = () => facts('NO_FRONT', false);
  // 等待的原因（TRAIN_WAIT_CODES）；有批在跑（最后读到的待办里 active_batch 为真，或原因就是 ACTIVE_BATCH）报 TRAIN_FRONT_BATCH_RUNNING，
  // 否则报 TRAIN_QUEUE_WAITING。批视图只是显示：读不到就不填，不改这一拍的结论。
  const batchWait = async view => {
    try {
      let v = view ?? (lastView && activeIds.includes(lastView.batchId) ? lastView : null);
      if (!v && activeIds[0]) v = await command('batch_read', { batchId: activeIds[0] });
      if (!(typeof v?.batchId === 'string' && v.batchId && Array.isArray(v.members))) return null;
      return { batchId: v.batchId, members: v.members.map(m => m?.pr).filter(n => Number.isSafeInteger(n) && n > 0).slice(0, 10) };
    } catch { return null; }
  };
  // 返修 2（889bc340）：退回原因只认固定码格式（与 train-facts.mjs#validWait 的 CODE），自由文本不进 wait。
  const WAIT_REASON_CODE = /^[A-Z][A-Z0-9_]{1,79}$/;
  // 任务 54bf0ccd：读不出的成员带的内部错误码（可能是小写）归一化成固定码格式；不合格式就不带。
  const waitCode = value => {
    const code = typeof value === 'string' ? value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') : '';
    return WAIT_REASON_CODE.test(code) ? code : null;
  };
  const waiting = async (code, { prs, red, view, notReady, reason } = {}) => {
    const running = lastActive || code === 'ACTIVE_BATCH';
    wait = { code, ...(prs ? { prs: prs.slice(0, 10), ...(red ? { red: red.filter(n => prs.slice(0, 10).includes(n)) } : {}) } : {}),
      // 返修 1（889bc340）：成员被上车门跳过、后面还有未就绪成员时，notReady 带那个未就绪 PR 的号（正整数）。
      ...(Number.isSafeInteger(notReady) && notReady > 0 ? { notReady } : {}),
      ...(typeof reason === 'string' && WAIT_REASON_CODE.test(reason) ? { reason } : {}),
      batch: code === 'ACTIVE_BATCH' ? await batchWait(view) : null };
    return facts(running ? 'TRAIN_FRONT_BATCH_RUNNING' : 'TRAIN_QUEUE_WAITING');
  };
  // B 项：本拍至多等一次。reply 是 batch_reserve / batch_acquire 的拒绝；等过了返回 true（调用方重读待办、接手）。
  let leaseWaited = false;
  const waitLease = async reply => {
    if (leaseWaited || reply?.status !== 'rejected' || reply.error_code !== 'ci_head_lease_held') return false;
    const until = Date.parse(reply.ci_retry_after ?? '');
    if (!Number.isFinite(until) || until - clock() > LEASE_WAIT_MAX_MS || until - startedAt > STAGE_WORK_BEFORE_MS) return false;
    leaseWaited = true;
    live();
    await sleep(Math.max(0, until - clock()) + LEASE_WAIT_MARGIN_MS);
    live();
    return true;
  };
  const pendingWork = async () => {
    const pending = await command('work_pending');
    if (pending?.status !== 'ok' || !Array.isArray(pending.work) || pending.work.length > 32
      || !Array.isArray(pending.queue) || pending.queue.length > RIDER_MAX_READS
      || typeof pending.active_batch !== 'boolean'
      || !Number.isSafeInteger(pending.batch_max) || pending.batch_max < 1 || pending.batch_max > BATCH_MAX_LIMIT
      || typeof pending.policy_version !== 'string' || !pending.policy_version)
      fail('TRAIN_SOURCE_UNREADABLE');
    lastActive = pending.active_batch;
    activeIds = Array.isArray(pending.active_batch_ids) ? pending.active_batch_ids.filter(id => typeof id === 'string') : [];
    held = Array.isArray(pending.held) ? pending.held.slice(0, 20).filter(h => Number.isSafeInteger(h?.pr))
      .map(h => ({ pr: h.pr, headSha: h.headSha ?? null, hardDeadlineAt: h.hardDeadlineAt ?? null })) : [];
    if (Object.hasOwn(pending, 'holder_package')) {
      holderPackage = pending.holder_package;
      if (!Array.isArray(pending.fleet_nodes)) fail('TRAIN_SOURCE_UNREADABLE');
      fleetNodes = pending.fleet_nodes.slice(0, 64).map(row => ({
        node: row.node?.name ?? row.agent_name ?? null, state: row.node?.state ?? null,
        sourceManifestSha256: row.node?.ci_source_manifest_sha256 ?? null, lastHeartbeatAt: row.node?.last_heartbeat_at ?? null,
        ...(row.node?.package ? { package: row.node.package } : {}),
      }));
      nodesDropped = pending.fleet_nodes.length - fleetNodes.length;
      sourceStop = sealedHolderStop(holderPackage, job.sourceManifestSha256);
    }
    return pending;
  };
  try {
    let pending = await pendingWork();
    onDuty = holderPackage?.refusal !== 'admission_binding_required';
    if (sourceStop && !pending.active_batch && !pending.work.some(w => w.reconcile === true)) return facts(sourceStop);
    const read = await readMainRules(github, executorAppId);
    const checks = read.rules.filter(rule => rule.type === 'required_status_checks');
    if (!checks.length || !checks.every(rule => typeof rule.parameters?.strict_required_status_checks_policy === 'boolean'))
      return facts('TRAIN_SOURCE_UNREADABLE');
    rules = { strict: checks.some(rule => rule.parameters.strict_required_status_checks_policy), mergeOnly: false };
    if (!rules.strict) return facts('TRAIN_STRICT_OFF');
    appScans = appScansPinned(read.rules, executorAppId);
    route = await (train.readRoute ?? readLandingRoute)({ github, appId: executorAppId, rules: read.rules });
    if (route?.route !== 'push') return facts('TRAIN_SOURCE_UNREADABLE');
    if (!pending.active_batch && pending.work.length === 0 && pending.queue.length === 0)
      return pending.more_work === true ? await waiting('MORE_WORK') : idle();
    mainSha = (await github.readBranchHead('main')).sha;
    if (!SHA.test(mainSha ?? '')) { mainSha = null; return facts('TRAIN_SOURCE_UNREADABLE'); }
    // S6：给队列前 10 项续租（在批成员在下面取到批之后续）。
    if (typeof train.keepMember === 'function') {
      for (const row of pending.queue.slice(0, 10)) {
        const [member] = sharedTrainMembers([row]) ?? [];
        if (member) await train.keepMember(member);
      }
    }

    const max = Math.min(effectiveBatchMax(trainLanding), pending.batch_max);
    const policyVersion = pending.policy_version;
    // A batch's key holds the source the server keyed it by: for a node its own (the server refuses any other); for the train tick
    // (train.sharedBatchSource) the server's configured source, the same whatever code the tick runs, so any code takes over any open
    // batch (the rescue tick takes the batch the broken code left).
    const sourceOf = batch => (train.sharedBatchSource === true && HASH.test(batch?.sourceSha256 ?? '') ? batch.sourceSha256 : job.sourceManifestSha256);
    // round 从回复的批视图读（任务 677be0ed）：视图没有该字段（旧服务端）按 1。
    const batchKey = (baseSha, members, batch, round = batch?.round) => trainBatchKey({ ...scope, baseSha, members,
      sourceSha256: sourceOf(batch), policyVersion, round });
    const reconcile = pending.work.find(item => item.reconcile === true && item.action !== 'batch_acquire');
    if (reconcile && typeof train.resumeHead === 'function') { fx.n++; await train.resumeHead(reconcile); return await waiting('HEAD_RESUME'); }
    const dueBatches = pending.work.filter(item => item.action === 'batch_acquire');
    const receiveMax = trainLanding.batchChain === true ? BATCH_MAX_LIMIT : 1;
    const seenBatches = new Set();
    // 674630b7：在 processSharedBatch 之后统一判，它的每条返回路径（落地回执未结、成员还不可合并、作废、放行落地）都经过这里。
    // 只是叫醒用的读取，读不出就不叫醒。
    const noteGreenNotLanded = async batch => {
      if (batch.state !== 'waiting_checks' || batch.stagingState !== 'settled' || typeof train.greenSince !== 'function') return;
      // 暂存不到时限的批不可能绿了这么久，省掉这几次读取。
      if (clock() - Date.parse(batch.checksStartedAt ?? '') <= TRAIN_GREEN_NOT_LANDED_AFTER_MS) return;
      try {
        const greenFor = clock() - await train.greenSince(batch);
        // 落地回执对账可能就在这一拍落成了：main 已是 S 就不叫醒。
        if (!(greenFor > TRAIN_GREEN_NOT_LANDED_AFTER_MS)) return;
      const main = (await github.readBranchHead('main')).sha;
      if (main === batch.testSha || await trainMainContains(github, batch.testSha, main) === true) return;
        fx.greenStale = `TRAIN_GREEN_NOT_LANDED:pr=${batch.members[0].pr}:minutes=${Math.floor(greenFor / 60_000)}`;
      } catch { /* 读不出：不叫醒 */ }
    };
    const takeDue = async () => {
    while (dueBatches.length) {
      const dueBatch = dueBatches.shift();
      if (!HASH.test(dueBatch.batchId ?? '') || !Number.isSafeInteger(dueBatch.member_count)
        || dueBatch.member_count < 1 || dueBatch.member_count > receiveMax || seenBatches.has(dueBatch.batchId)) continue;
      seenBatches.add(dueBatch.batchId);
      if (!dueBatch.state || dueBatch.state === 'forming') await train.mechanical?.prepare?.();
      let batch = await command('batch_acquire', { batchId: dueBatch.batchId });
      if (await waitLease(batch)) batch = await command('batch_acquire', { batchId: dueBatch.batchId });
      if (!(batch?.batchId === dueBatch.batchId && batch?.generation > 0)) continue;
      lastView = batch;
      if (typeof train.keepMember === 'function') for (const member of sharedTrainMembers(batch.members) ?? []) await train.keepMember(member);
      await processSharedBatch({ batch, batchKey, mainSha, train, github, job, landing, command,
        policyVersion: pending.policy_version, clock, live, fx, notice, ready: batch => {
          const [front] = batch.members;
          openFrontBatch = { pr: front.pr, headSha: front.headSha, claimId: front.claimId, baseSha: batch.baseSha,
            testSha: batch.testSha, testTree: batch.treeSha, since: isoOf(clock()), attempt: 1,
            ...(batch.members.length > 1 ? { members: batch.members.map(({ pr, headSha }) => ({ pr, headSha })) } : {}) };
        } });
      await noteGreenNotLanded(batch);
      if (openFrontBatch) return facts('OPEN_FRONT_BATCH');
      // 演练放弃（processSharedBatch）：批留着不归还，本拍按等待计，不再往下走（接手留给到期后的下一拍）。
      if (fx.drill) return await waiting('ACTIVE_BATCH');
      const refreshed = await pendingWork();
      if (refreshed.policy_version !== policyVersion) return await waiting('POLICY_CHANGED');
      // 项 A（PLAN-train-f-leftovers-20261203）：循环后按最后一次读到的待办走，不再凡有进展就收手。前批在这一步结清（落地收尾、
      // 作废、踢出）时 active_batch 已为假，同一次调用接着组下一批；批仍未结（发起重跑、重跑读不到、推暂存前 main 已动）时
      // active_batch 仍为真，照旧等待。
      pending = refreshed;
      dueBatches.push(...refreshed.work.filter(item => item.action === 'batch_acquire' && !seenBatches.has(item.batchId)));
    }
    return null;
    };
    // B 项（PLAN-85203b96 2.3）：有未结批、待办里没有可接的批，说明批还被别处持着（到期的批待办会列出）。work_pending 不带到期点，读批视图的
    // expiresAt（与 ci_retry_after 同值）；不超过一个批租约就原地等到点，重读待办，接手。读不到只是不等。
    if (!dueBatches.length && pending.active_batch) {
      for (const id of activeIds.slice(0, 2)) {
        let view = null;
        try { view = await command('batch_read', { batchId: id }); } catch { view = null; }
        if (!(await waitLease({ status: 'rejected', error_code: 'ci_head_lease_held', ci_retry_after: view?.expiresAt }))) continue;
        pending = await pendingWork();
        if (pending.policy_version !== policyVersion) return await waiting('POLICY_CHANGED');
        mainSha = (await github.readBranchHead('main')).sha;
        if (!SHA.test(mainSha ?? '')) { mainSha = null; return facts('TRAIN_SOURCE_UNREADABLE'); }
        dueBatches.push(...pending.work.filter(item => item.action === 'batch_acquire' && !seenBatches.has(item.batchId)));
        break;
      }
    }
    const dueTaken = await takeDue();
    if (dueTaken) return dueTaken;
    const firstQueue = pending.work.find(item => item.action === 'merge_queue_join');
    if (firstQueue) {
      await evaluateSharedQueue({ item: firstQueue, job, github, admission, train, command, live, clock });
      if (pending.active_batch) return await waiting('ACTIVE_BATCH');
      pending = await pendingWork();
      if (pending.policy_version !== policyVersion) return await waiting('POLICY_CHANGED');
    }
    if (holderPackage?.drainNewBatch === true) return await waiting('DRAIN');
    // 叠批块 1（PLAN-train-overlap-batch-20261203 §3，乙′）：有批在跑也核队里的成员，只是不组批。这是提前量，不是放行判定：
    // 出错只能不做，不让这一拍变红（批照常由上面的循环推进）。
    if (pending.active_batch && pending.queue.length)
      await checkQueueBehindBatch({ pending, command, job, github, train, mainSha, fx }).catch(() => {});
    if (pending.active_batch || !pending.queue.length)
      return pending.active_batch ? await waiting('ACTIVE_BATCH') : pending.work.length || pending.more_work === true ? await waiting('MORE_WORK') : idle();
    if (typeof train.stageBatch !== 'function' || typeof train.inspectBatch !== 'function') return facts('TRAIN_SOURCE_UNREADABLE');
    const ordered = [...pending.queue].sort((a, b) => a.position - b.position || a.sequence - b.sequence);
    if (ordered[0]?.position !== 1 || !ordered.every(row => Number.isSafeInteger(row.position) && row.position > 0
      && Number.isSafeInteger(row.sequence) && row.sequence >= 0)) return await waiting('POSITION_GAP');
    const ready = [];
    // 任务 889bc340：被上车门跳过的成员（red：其中门已终结红的）与停在“未就绪”的成员，ready 为空时据此报等待原因。
    const skipped = [], skippedRed = [];
    // 组批循环里已收成员的（最早就绪者）就绪时刻的最小值（epoch 毫秒）；读不出即 null（不让拍，防卡死）。
    let earliestReady = null;
    // 让拍规则（PLAN-fad5fe9b-train-batching-20261213 §3）：已跑 ≥3 分钟的（非红）在跑门持有者——见循环后的让拍判定。
    const holding = [];
    // 任务 54bf0ccd：读不出的成员（留在队里、本批跳过）。halted：全局冻结，整队停。
    const unready = [];
    let halted = null;
    // 叠批块 2（PLAN-train-overlap-batch-20261203 §3，丙）：本批已收成员改的受保护文件。
    const takenProtected = new Set();
    // 任务 30cd4cbe：不先截前 max 个再过门——没过门的成员（门红、门在等）不收，却会占掉窗口名额，窗口之外已过门的成员就看不到。
    // 改为按名次逐个过门，收满 max 个或扫满 BOARDING_SCAN_LIMIT 个即停；没过门的留在原位、跳过本批（修订 13）。
    let scanned = 0;
    for (const row of ordered) {
      if (ready.length >= max || scanned >= BOARDING_SCAN_LIMIT) break;
      scanned++;
      const [member] = sharedTrainMembers([row]) ?? [];
      if (!member || ready.some(m => m.pr === member.pr || m.headSha === member.headSha)) break;
      if (row.solo === true && ready.length) break;
      const observation = await observeSharedMember({ member, job, github, train, baseSha: mainSha, boarding: true });
      // E2 (PLAN-pr-to-merge-latency-20261202 §2): a member still waiting at the gate, or judged red on it, stays in the queue and
      // is skipped this tick: not in this batch, never returned, the batch keeps forming behind it.
      if (observation.boarding) {
        // PLAN-fad5fe9b-train-batching-20261213 §3：在跑的持有者（非红）按已跑下限筛——开跑不足 3 分钟的刚开跑，不计入让拍。
        if (observation.red !== true && Number.isFinite(Date.parse(observation.running?.startedAt))
          && clock() - Date.parse(observation.running.startedAt) >= BOARDING_RUNNING_MIN_MS)
          holding.push(member.pr);
        skipped.push(member.pr); if (observation.red === true) skippedRed.push(member.pr); continue; }
      if (observation.reason) {
        if (typeof train.returnMember === 'function') { fx.n++; await train.returnMember({ member, baseSha: mainSha, reason: observation.reason }); }
        // 返修 2（889bc340）：设计第 39 行要求带原因。observation.reason 的来源都是固定码
        // （PR_NOT_OPEN_OR_CHANGED / FRONT_NEEDS_MAIN_MERGE / OWNER_REVIEW_REQUIRED，见 observeSharedMember 与 verifyMember；
        // 托管上车门只回 lines 不回 reason），waiting() 只认固定码格式，其余不填。
        return await waiting('QUEUE_RETURNED', { prs: [member.pr], reason: observation.reason });
      }
      // 任务 54bf0ccd：只属于这一个 PR 的读不出只跳过它（照样计入 BOARDING_SCAN_LIMIT），不退回；只有全局冻结（halt）才停。
      if (!observation.ready) {
        const code = waitCode(observation.code);
        if (observation.halt) { halted = { pr: member.pr, code }; break; }
        unready.push({ pr: member.pr, code });
        notice(`::notice::TRAIN_MEMBER_UNREADY pr=${member.pr} code=${code ?? 'UNKNOWN'}`);
        continue;
      }
      // PLAN-fad5fe9b-train-batching-20261213 §3：过门成员的（最早就绪者）就绪时刻透传给让拍判定——读不出即照常，不让拍。
      if (typeof observation.readyAt === 'string' && !Number.isNaN(Date.parse(observation.readyAt)))
        earliestReady = earliestReady === null ? Date.parse(observation.readyAt) : Math.min(earliestReady, Date.parse(observation.readyAt));
      // 丙：受保护层成员不再一进批就截断。观察结果带受保护路径数组时（托管路线），与本批已收成员的受保护路径不相交就继续收；
      // 相交的留队、不退回（跳过它，后面的照收）。合成后的逐文件核对（processSharedBatch 的 protectedFilesChanged）照旧兜底。
      // 不带路径数组的（节点路线）照旧：受保护成员进批即截断。
      const protectedPaths = Array.isArray(observation.protectedPaths) ? observation.protectedPaths : null;
      if (protectedPaths?.some(file => takenProtected.has(file))) continue;
      ready.push(member);
      for (const file of protectedPaths ?? []) takenProtected.add(file);
      if (row.solo === true || observation.protectedLayer === true && protectedPaths === null) break;
    }
    if (!ready.length) {
      // 返修 1（889bc340）：报码仍按被跳过的成员；后面还有未就绪成员时 notReady 带那个 PR 的号，
      // 读的人不会以为队里只剩门红的成员。任务 54bf0ccd：reason 带它的码（冻结时带冻结的）。
      const stuck = halted ? [...unready, halted] : unready;
      const first = halted ?? unready[0];
      if (skipped.length) return await waiting(skippedRed.length === skipped.length ? 'QUEUE_GATE_RED' : 'QUEUE_BOARDING',
        { prs: skipped, red: skippedRed, notReady: first?.pr, reason: first?.code });
      return await waiting('QUEUE_NOT_READY', first ? { prs: stuck.map(m => m.pr), reason: first.code } : {});
    }
    // 让拍规则（PLAN-fad5fe9b-train-batching-20261213 §3，修订 18 第 4 条）：holding 里有已跑 ≥3 分钟的门，且已就绪成员里
    // 最早的就绪时刻距今不足 5 分钟，本拍不组批（让最早就绪者等在跑的门跑完；whimwren-boarding 的 workflow_run 事件会触发新拍）。
    // 就绪时刻读不出（earliestReady 为 null）不让拍，防卡死。复用等待码 QUEUE_BOARDING。
    if (holding.length && earliestReady !== null && clock() - earliestReady < BOARDING_HOLD_MS)
      return await waiting('QUEUE_BOARDING', { prs: holding });
    if ((await github.readBranchHead('main')).sha !== mainSha) return await waiting('MAIN_MOVED');
    await train.mechanical?.prepare?.();
    const batch = await command('batch_reserve', { baseSha: mainSha, members: ready });
    // B 项：有未结批在手、到期点就在 90 秒内：原地等到点，重读待办，接手到期的批（同一次调用）。
    if (batch?.error_code === 'ci_head_lease_held' && await waitLease(batch)) {
      pending = await pendingWork();
      if (pending.policy_version !== policyVersion) return await waiting('POLICY_CHANGED');
      mainSha = (await github.readBranchHead('main')).sha;
      if (!SHA.test(mainSha ?? '')) { mainSha = null; return facts('TRAIN_SOURCE_UNREADABLE'); }
      dueBatches.push(...pending.work.filter(item => item.action === 'batch_acquire' && !seenBatches.has(item.batchId)));
      const taken = await takeDue();
      if (taken) return taken;
      return await waiting('ACTIVE_BATCH');
    }
    let code = 'ACTIVE_BATCH', view = null;
    if (batch?.batchId === batchKey(mainSha, ready, batch) && batch?.state === 'forming') {
      view = batch;
      await processSharedBatch({ batch, batchKey, mainSha, train, github, job, landing, command, policyVersion: pending.policy_version,
        clock, live, fx, notice });
    } else if (batch?.status === 'rejected' && batch.error_code !== 'ci_head_lease_held') {
      // 任务 92483ad3（PLAN-train-head-rank-stall-20261203 §3.2）：组批被拒不是“在等”，这一拍带原因判红（入口 hostedTickFailure）。
      // 有别的未结批（ci_head_lease_held）才是等待。名次规则改对之后（M/20261204010000）只剩竞态偶发，下一拍重读待办即自愈。
      fx.stall = `TRAIN_BATCH_RESERVE_REJECTED:${batch.error_code ?? batch.reason ?? 'unknown'}`;
      code = 'RESERVE_REJECTED';
    }
    if (!view && batch?.status === 'rejected' && typeof batch.batchId === 'string') activeIds = [batch.batchId];
    return await waiting(code, { view });
  } catch (error) {
    // 每次写入都绑定稳定的 Native 对象。回复丢失后，下轮先签名读回。
    const out = facts('TRAIN_SOURCE_UNREADABLE');
    const reason = typeof error?.code === 'string' ? error.code
      : typeof error?.message === 'string' ? error.message : 'TRAIN_SOURCE_UNREADABLE';
    return { ...out, facts: { ...out.facts, reason } };
  }
}

// Before evaluating S, register only the uniquely observed original runs and
// reconcile recovery by reading the authorized actor's new attempt and its jobs.
async function observeRequiredRuns(batch, github, write, executorAppId = APP_ID) {
  const { testSha, checksPolicyVersion: policyVersion } = batch;
  if (!Array.isArray(batch.requiredRuns) || !Array.isArray(batch.requiredRunRecovery)) return batch;
  // 托管兜底（PLAN-train-hosted-fallback-20261205 2.3）：按这批记下的暂存引用查运行、登记（没有即节点那条）。
  const stagingRef = batch.stagingIntent?.stagingRef ?? 'refs/heads/whimwren-train/staging';
  const stagingBranch = stagingRef.slice('refs/heads/'.length);
  const handle = batchHandle(batch);
  const { rules } = await readMainRules(github, executorAppId);
  const required = new Set(rules.filter(rule => rule.type === 'required_status_checks')
    .flatMap(rule => rule.parameters.required_status_checks).filter(c => c.integration_id === ACTIONS_APP_ID).map(c => c.context));
  const { complete, checks } = await github.readChecks(testSha);
  if (!complete || !Array.isArray(checks)) return batch;
  function observedJob(job) {
    return required.has(job.name) && runsOfRequired(checks, { context: job.name, pin: ACTIONS_APP_ID }, testSha)
      .some(check => check.id === job.checkRunId);
  }
  const settle = async view => {
    for (const repair of view.requiredRunRecovery ?? []) {
      if (!['sent', 'unknown'].includes(repair.state)) continue;
      const old = (view.requiredRuns ?? []).filter(row => row.runId === repair.runId && row.attempt === repair.attempt - 1);
      if (!old.length || !Object.hasOwn(TRAIN_STAGING_WORKFLOWS, old[0].platform)) continue;
      const observed = await github.readTrainRun({ ...repair, testSha, workflow: old[0].workflow ?? TRAIN_STAGING_WORKFLOWS[old[0].platform] }).catch(() => null);
      if (observed?.triggeringActorId !== repair.actorId) continue;
      const jobs = observed.jobs.filter(job => observedJob(job) && old.some(row => row.checkName === job.name));
      if (jobs.length !== old.length) continue;
      const reply = await write('required_run_recovery_observe', { ...handle, runId: repair.runId, attempt: repair.attempt, actorId: repair.actorId, testSha,
        jobs: jobs.map(job => ({ checkName: job.name, checkRunId: job.checkRunId })) });
      // 回报被拒 stale 时重跑结果记不进去，往下裁决会读成无结论并记到全体成员头上：交给上层作废该批。
      if (reply?.status === 'rejected' && reply.error_code === 'ci_work_lease_stale') return true;
    }
    return false;
  };
  if (await settle(batch)) return { ...batch, membersStale: true };
  let adopted = false;
  for (const [platform, workflow] of Object.entries(TRAIN_STAGING_WORKFLOWS)) {
    const prior = batch.requiredRuns.filter(run => run.platform === platform);
    if (prior.some(run => run.attempt !== 1) || batch.requiredRunRecovery.some(repair => prior.some(run => run.runId === repair.runId))) continue;
    const runId = prior[0]?.runId ?? await github.readTrainStagingRun({ testSha, workflow, branch: stagingBranch }).catch(() => null);
    if (!Number.isSafeInteger(runId) || runId < 1) continue;
    let unconfirmed = false;
    const observed = await github.readTrainRun({ runId, attempt: 1, testSha, workflow })
      .catch(error => { unconfirmed = error?.code === 'train_run_unconfirmed'; return null; });
    // V0（PLAN-train-verdict-on-pr-20261203 §1.3，12-03 #1482）：登记的第 1 次尝试已不是当前尝试而服务端没有重跑记录——重跑发出了、
    // 当拍没读到新尝试、没登记上。当前尝试是 github-actions[bot] 触发的第 2 次即补登记，同拍接着观察它；否则裁决永远读成 pending。
    if (unconfirmed && prior.length) {
      const reply = await adoptLandedRerun({ write, github, handle, batch, run: prior[0] });
      if (reply?.status === 'rejected' && reply.error_code === 'ci_work_lease_stale') return { ...batch, membersStale: true };
      adopted = reply !== null && reply !== 'waiting' || adopted;
      continue;
    }
    if (!Number.isSafeInteger(observed?.actorId) || observed.actorId < 1) continue;
    for (const job of observed.jobs.filter(observedJob)) {
      if (prior.some(run => run.checkName === job.name)) continue;
      // B4 批三 PR-α（双认）：登记观测到的 workflow 路径（新名下的运行就写新名），不写平台常量。
      const registered = await write('required_run_register', { ...handle, run: { testSha, policyVersion, platform, workflow: observed.path ?? workflow, runId, attempt: 1,
        actorId: observed.actorId, event: 'push', ref: stagingRef,
        checkName: job.name, checkRunId: job.checkRunId, appId: ACTIONS_APP_ID } });
      // 674630b7 缺陷 2：服务端按批成员判，认领失效的批一条运行都登记不上。忽略这条回复，批就无声空等。
      if (registered?.status === 'rejected' && registered.error_code === 'ci_work_lease_stale') return { ...batch, membersStale: true };
    }
  }
  const current = view => view?.batchId === batch.batchId && view.generation === batch.generation && view.testSha === testSha;
  if (adopted) {
    const view = await write('batch_read', { batchId: batch.batchId });
    if (current(view) && await settle(view)) return { ...view, membersStale: true };
  }
  const result = await write('batch_read', { batchId: batch.batchId });
  return current(result) ? result : batch;
}

// The shared train's ports over one transport, the same for every executor: a node's resident (main below) and the hosted
// train entry (scripts/ci/whimwren-train-hosted.mjs) call it; only the transport, the App the ports act as and verifyMember differ.
export function sharedTrainRuntime({ transport, batchEffects, admission, github, job, live, executorAppId = APP_ID }) {
  if (transport == null) return transport;
  const command = payload => transport.command({ ...payload, scope: transport.scope.contextKey, repository: job.repo });
  const write = async (action, payload) => {
    live();
    const reply = await command({ action, protocol_version: TRAIN_PROTOCOL_VERSION,
      repository_id: transport.scope.repositoryId, target_branch: transport.scope.targetBranch,
      source_manifest_sha256: job.sourceManifestSha256, ...payload });
    return reply?.result ?? reply;
  };
  return {
    ...batchEffects, protocolVersion: transport.protocolVersion, scope: transport.scope, command,
    observeRequiredRuns: batch => observeRequiredRuns(batch, github, write, executorAppId),
    async verifyMember({ member, pull, baseSha }) {
      if (typeof batchEffects?.verifyMember === 'function') return batchEffects.verifyMember({ member, pull, baseSha });
      const candidate = makeJobV2({ repo: job.repo, pr: member.pr, headSha: member.headSha,
        baseSha: pull.base.sha, testSha: member.headSha, role: 'work-admission',
        sourceManifestSha256: job.sourceManifestSha256, createdAt: isoOf(Date.now()), attempt: 1 });
      // 任务 54bf0ccd：读不出只是这个成员未就绪（带码），不让整拍失败。
      let packet;
      try { packet = await github.readChangedPaths(candidate); }
      catch (error) { return { ready: false, code: error?.code ?? 'CHANGED_PATHS_UNREADABLE' }; }
      const claim = claimGeneration(member);
      const reply = await admission.evaluatePr(candidate, packet, { batchClaim: claim });
      let facts;
      try { facts = factsValid(candidate, packet, reply, 'production', Date.now(), claim); }
      catch (error) {
        return ['full_admission_rejected', 'full_admission_claim_changed', 'full_admission_subject_changed'].includes(error?.code)
          ? { reason: 'PR_NOT_OPEN_OR_CHANGED' } : { ready: false, code: error?.code };
      }
      // 冻结是仓库级状态，后面的成员必然同样结果：halt 让组批整队停。
      if (facts.mode.state === 'frozen') return { ready: false, halt: true, code: 'TRAIN_FROZEN' };
      if (facts.mode.layer === 'protected') {
        if (!facts.ownerReview?.grantId) return { reason: 'OWNER_REVIEW_REQUIRED' };
        if (baseSha !== member.headSha) {
          const comparison = await github.readCompare(baseSha, member.headSha);
          if (comparison?.status !== 'ahead' || comparison.behindBy !== 0) return { reason: 'FRONT_NEEDS_MAIN_MERGE' };
        }
      }
      return { ready: true, protectedLayer: facts.mode.layer === 'protected' };
    },
    // 续租是辅助：任何一步不成只返回，不挡这一拍。
    async keepMember(member) {
      try {
        const grant = await write('queue_action_acquire', { ...queueSubject(member), purpose: 'claim_lease_extend' });
        if (grant?.status !== 'leased' || !HASH.test(grant.work_key ?? '')) return;
        const lease = workHandle(grant);
        try { await write('claim_lease_extend', { ...lease, minutes: 120 }); }
        finally { await write('work_release', lease); }
      } catch { /* 出错只能不做 */ }
    },
    async returnMember({ member, baseSha, reason }) {
      const grant = await write('queue_action_acquire', { ...queueSubject(member), purpose: 'merge_slot_return' });
      if (grant?.status !== 'leased' || !HASH.test(grant.work_key ?? '')) return;
      const lease = workHandle(grant);
      try { await write('merge_slot_return', { ...lease, evidence_digest: digest({ member, baseSha, reason }) }); }
      finally { await write('work_release', lease); }
    },
  };
}

// boarding (戊′, PLAN-cicd-endstate-v3-20261130 §2.2): while the train picks the members of a new batch, a runtime with a boarding
// gate (train.boardMember: the hosted entry's) judges each open head first, a draft included, so that its one comment lists every
// unmet condition at once; a head that has not boarded is not composed. { boarding: true } marks the gate's own refusal.
async function observeSharedMember({ member, job, github, train, baseSha, boarding = false }) {
  let readyAt;
  const pull = await github.readPullRequest(member.pr);
  if (pull?.number !== member.pr) return { ready: false, code: 'PULL_UNCONFIRMED' };
  if (pull.state === 'closed' || pull.state === 'open' && SHA.test(pull.head?.sha ?? '') && pull.head.sha !== member.headSha)
    return { reason: 'PR_NOT_OPEN_OR_CHANGED' };
  if (boarding && typeof train.boardMember === 'function' && pull.state === 'open') {
    const gate = await train.boardMember({ member, pull });
    if (gate?.ready !== true) return { ready: false, boarding: true, ...(gate?.reason ? { reason: gate.reason } : {}),
      ...(Array.isArray(gate?.red) && gate.red.length ? { red: true } : {}),
      // 框架修订 34：还在跑的轻检查（带开跑时刻）透传给组批循环的让拍判定。
      ...(typeof gate?.running?.startedAt === 'string' ? { running: gate.running } : {}) };
    // PLAN-fad5fe9b-train-batching-20261213 §3：过了门的成员把就绪时刻（readyAt）带进最终的 ready，组批循环据此让拍；读不出就不带，不让拍。
    if (typeof gate?.readyAt === 'string' && !Number.isNaN(Date.parse(gate.readyAt))) readyAt = gate.readyAt;
  }
  // 块 B′ ③：已在批里的成员（非上车）转回草稿或改了目标分支：这批里它落不了地，带原因作废（PR_NOT_OPEN_OR_CHANGED，成员留队；
  // 草稿在上车门被跳过）。修前它只得 ready:false，批永远停在 waiting_checks。读不全的形状仍按未就绪等下一拍。
  if (!boarding && pull.state === 'open' && (pull.draft === true || typeof pull.base?.ref === 'string' && pull.base.ref !== 'main'))
    return { reason: 'PR_NOT_OPEN_OR_CHANGED' };
  if (!eligibleBindingPull(pull, job.repo) || pull.base?.repo?.full_name !== job.repo || pull.merged !== false) return { ready: false, code: 'PULL_NOT_ELIGIBLE' };
  // Mechanical mode 'on' only (train.mechanical, train-mechanical-on.mjs): a conflict the train can finish itself goes on to
  // composition; anything else is returned here as before.
  if (pull.mergeable === false) {
    const admitted = await train.mechanical?.admits({ member, mainSha: baseSha, boarding });
    // Not read this time (network, 429, 5xx): the member waits, it is not returned.
    if (admitted === 'unknown') return { ready: false, code: 'MECHANICAL_UNREADABLE' };
    if (!admitted) return { reason: 'FRONT_NEEDS_MAIN_MERGE' };
  }
  const decision = await train.verifyMember?.({ member, pull, baseSha });
  return decision?.ready === true ? { ready: true, protectedLayer: decision.protectedLayer, testMergeSha: pull.merge_commit_sha,
    ...(Array.isArray(decision.protectedPaths) ? { protectedPaths: decision.protectedPaths } : {}), ...(readyAt ? { readyAt } : {}) }
    : { ready: false, reason: decision?.reason, ...(decision?.code ? { code: decision.code } : {}), ...(decision?.halt ? { halt: true } : {}) };
}

// 戊′ (§6 卡点一): a protected member need not contain main's tip; the train composes it and then checks that every protected file it
// changed is in S exactly as in its head (the Grant approved that head's content). -> the files that differ.
async function protectedFilesChanged({ github, member, paths, testSha }) {
  const differ = [];
  for (const file of paths) {
    const [atHead, atTest] = await Promise.all([github.readFileBlob(file, member.headSha), github.readFileBlob(file, testSha)]);
    if (atHead !== atTest) differ.push(file);
  }
  return differ;
}

// 叠批块 1（乙′）：有批在跑时，对队里不在任何未结批里的成员做与组批时同一套核对（observeSharedMember，上车门在内），
// 但不调 batch_reserve：
//   - 上车门不过：缺哪项由入口写进 head 上的 whimwren-train-status，成员留队（同 E2）；
//   - PR 已关闭、换了 head、与 main 冲突：当拍退回（同组批时）；
//   - 受保护文件漂移预判：PR 的测试合并提交（merge_commit_sha）正是 merge(当前 main, head) 时——先核它的第一父等于当前 main、
//     第二父等于成员 head，不等就不预判——其中某个受保护文件与 head 不同，等到合成也必然退回，当拍就退回（作者从 whimwren-train-status 的 released 看到）。
// 未结批的成员从 batch_read 取；任何一个批读不出成员就整段不做（分不清谁在批里时不动任何人）。
async function checkQueueBehindBatch({ pending, command, job, github, train, mainSha, fx }) {
  if (typeof train.returnMember !== 'function') return;
  const batchIds = Array.isArray(pending.active_batch_ids) ? pending.active_batch_ids : [pending.active_batch_id];
  if (!batchIds.length || !batchIds.every(id => HASH.test(id ?? ''))) return;
  const riding = new Set();
  for (const batchId of batchIds) {
    const batch = await command('batch_read', { batchId });
    const members = batch?.batchId === batchId ? sharedTrainMembers(batch.members) : null;
    if (!members) return;
    for (const member of members) riding.add(member.pr);
  }
  const ordered = [...pending.queue].sort((a, b) => a.position - b.position || a.sequence - b.sequence);
  for (const row of ordered) {
    const [member] = sharedTrainMembers([row]) ?? [];
    if (!member || riding.has(member.pr)) continue;
    const observation = await observeSharedMember({ member, job, github, train, baseSha: mainSha, boarding: true });
    if (observation.boarding) continue;
    let reason = observation.reason ?? null, changedFiles = [];
    if (!reason && observation.ready && observation.protectedPaths?.length && SHA.test(observation.testMergeSha ?? '')) {
      const testMerge = await github.readGitCommit(observation.testMergeSha);
      if (testMerge?.parents?.length === 2 && testMerge.parents[0] === mainSha && testMerge.parents[1] === member.headSha) {
        const files = await protectedFilesChanged({ github, member, paths: observation.protectedPaths, testSha: observation.testMergeSha });
        if (files.length) { reason = 'FRONT_NEEDS_MAIN_MERGE'; changedFiles = files; }
      }
    }
    if (!reason) continue;
    // merge_slot_return 的请求只带摘要（服务端入参白名单不收文件名），文件清单走运行时自己的本地端口（托管入口的 noteReturn，
    // 拍末对账写进 whimwren-train-status 的 released）；没有这个端口或它出错都只是不带文件名，不挡退回。
    if (changedFiles.length && typeof train.noteReturn === 'function')
      try { train.noteReturn({ member, reason, changedFiles: changedFiles.slice(0, 50) }); } catch { /* 只是显示 */ }
    fx.n++;
    await train.returnMember({ member, baseSha: mainSha, reason });
  }
}

// 己″ (PLAN-cicd-endstate-v3-20261130 §2.2): a failed batch is split into its first and second halves, in member order. The server's
// batch_bisect already creates both child rows; this pure split gives the client the same two member lists to verify them.
export const parallelBisectMembers = members => {
  const size = Math.ceil(members.length / 2);
  return { prefix: members.slice(0, size), suffix: members.slice(size) };
};

// The failed required run that is still on its first attempt and has no recovery row yet: the one the train re-runs once (己″ ②).
// 已发出、还没 settled 的恢复（sent/unknown）对应的那一次 attempt 仍在排队或在跑 → true（不作废）。那一次 attempt 已结束，
// 或运行已不是它（被别的 attempt 取代、对不上）→ false（可作废）。读不到（网络等）按在跑，下一拍再看。
async function recoveryRunInFlight({ github, batch }) {
  if (typeof github?.readTrainRun !== 'function') return false;
  for (const repair of batch.requiredRunRecovery ?? []) {
    if (!['sent', 'unknown'].includes(repair.state)) continue;
    const old = (batch.requiredRuns ?? []).find(row => row.runId === repair.runId);
    if (!old || !Object.hasOwn(TRAIN_STAGING_WORKFLOWS, old.platform)) continue;
    try {
      const run = await github.readTrainRun({ runId: repair.runId, attempt: repair.attempt, testSha: batch.testSha,
        workflow: old.workflow ?? TRAIN_STAGING_WORKFLOWS[old.platform] });
      if (RUN_IN_FLIGHT.includes(run?.status)) return true;
    } catch (error) {
      if (!['train_run_unconfirmed', 'train_jobs_unconfirmed', 'train_job_unconfirmed', 'invalid_train_run'].includes(error?.code)) return true;
    }
  }
  return false;
}

export function requiredRunForRetry({ requiredRuns, requiredRunRecovery, terminal }) {
  const run = (requiredRuns ?? []).find(candidate => candidate.runId === terminal?.runId && candidate.attempt === terminal?.attempt
    && candidate.checkName === terminal?.checkName && candidate.platform === terminal?.platform);
  if (!run || run.attempt !== 1) return null;
  if ((requiredRunRecovery ?? []).some(repair => repair.runId === run.runId && repair.attempt === run.attempt + 1)) return null;
  return run;
}

// Verifies the server's parallel batch_bisect reply against the local member split (己″ ①): the prefix view is the first half and the
// sibling the second half, both children of the batch that just failed.
export function parallelBisectResult({ split, members, baseSha, batch, batchKey }) {
  const { prefix, suffix } = parallelBisectMembers(members);
  if (split?.state !== 'forming' || split.parentBatchId !== batch.batchId
    || split.batchId !== batchKey(baseSha, prefix, batch, split.round ?? 1) || digest(split.members) !== digest(prefix)
    || split.sibling?.state !== 'forming' || split.sibling.parentBatchId !== batch.batchId
    || split.sibling.batchId !== batchKey(baseSha, suffix, batch, split.sibling.round ?? 1) || digest(split.sibling.members) !== digest(suffix)) return null;
  return { prefix: split, suffix: split.sibling };
}

// A re-run of the failed jobs that landed while the server has no recovery row for it (the reply was unclear, or the new attempt
// could not be read yet when it was sent): the registered attempt is no longer current and the next one was triggered by
// github-actions[bot] (the workflow's own token, ours). Reserve+send its recovery row -> the send reply; any other shape -> null.
// 返修 R3：读第 2 次尝试出错（网络等）只是这一拍没读到 → 'waiting'，下一拍再读；只有读到了而它不是 bot 触发的那一次 → null（作废）。
async function adoptLandedRerun({ write, github, handle, batch, run }) {
  const attempt = run.attempt + 1;
  let retried;
  try {
    retried = await github.readTrainRun({ runId: run.runId, attempt, testSha: batch.testSha, workflow: run.workflow ?? TRAIN_STAGING_WORKFLOWS[run.platform] });
  } catch { return 'waiting'; }
  if (retried?.runAttempt !== attempt || retried.triggeringActorId !== GITHUB_ACTIONS_BOT_ID) return null;
  const row = { ...handle, runId: run.runId, attempt, actorId: GITHUB_ACTIONS_BOT_ID, testSha: batch.testSha };
  await write('required_run_recovery_reserve', row);
  return write('required_run_recovery_send', row);
}

// 己″ 批级重试 (PLAN-ji2-gaps-20261201 §1): read the failed run's current attempt, re-run its failed jobs once via the workflow's
// Actions token, then reserve+send the recovery row with the re-run's triggering actor (github-actions[bot]). A 4xx refusal that left
// the run on attempt 1 means "no retry this batch": the caller bisects or kicks it out. Anything unclear is thrown and read again next tick.
export async function recoverRequiredRun({ command, github, handle, batch, run }) {
  const attempt = run.attempt + 1;
  const workflow = run.workflow ?? TRAIN_STAGING_WORKFLOWS[run.platform];
  const read = target => github.readTrainRun({ runId: run.runId, attempt: target, testSha: batch.testSha, workflow });
  let observed;
  try {
    observed = await read(run.attempt);
  } catch (error) {
    if (error?.code !== 'train_run_unconfirmed') throw error;
    // The original attempt is no longer current: the previous tick's rerun landed despite the unclear reply. Complete it if it was ours.
    return await adoptLandedRerun({ write: command, github, handle, batch, run }) ?? 'undetermined';
  }
  if (observed?.runAttempt !== run.attempt || observed?.status !== 'completed') return 'waiting';
  try {
    await github.rerunTrainRun({ runId: run.runId });
  } catch (error) {
    if (!/^github_http_4\d\d$/.test(error?.code ?? '')) throw error;
    const still = await read(run.attempt).catch(() => null);
    if (still?.runAttempt === run.attempt) return 'refused';
    throw error;
  }
  let retried;
  try {
    retried = await read(attempt);
  } catch (error) {
    // V0（12-03 #1482）：重跑已发出，GitHub 还没切到新一次尝试（或它的作业还列不全）。这一拍按“等待”收住，不抛；
    // 下一拍 observeRequiredRuns 见登记的尝试已不是当前尝试，补登记（adoptLandedRerun）。
    if (['train_run_unconfirmed', 'train_jobs_unconfirmed'].includes(error?.code)) return 'waiting';
    throw error;
  }
  if (retried?.runAttempt !== attempt || !Number.isSafeInteger(retried.triggeringActorId) || retried.triggeringActorId < 1) return 'waiting';
  await command('required_run_recovery_reserve', { ...handle, runId: run.runId, attempt, actorId: retried.triggeringActorId,
    testSha: batch.testSha });
  return command('required_run_recovery_send', { ...handle, runId: run.runId, attempt, actorId: retried.triggeringActorId,
    testSha: batch.testSha });
}

// 块 B′：inspectBatch 的结果必须读得出是哪一种。pending 只有两种合法形状——带布尔 inFlight（在跑 / 都已结束而没有结论），或带
// 等待原因码（观察未齐，TRAIN_CHECKS_WAITING）；void 带作废原因。别的形状读不出该等还是该处理，不许当等待静默放过：抛错，这一拍判红。
const INSPECTION_VOID_REASONS = Object.freeze(['TRAIN_CHAIN_MISMATCH']);
function inspection(result) {
  if (result?.state === 'ready' || result?.state === 'failed') return result;
  if (result?.state === 'void' && INSPECTION_VOID_REASONS.includes(result.reason)) return result;
  if (result?.state === 'pending' && (typeof result.inFlight === 'boolean' || TRAIN_CHECKS_WAITING.includes(result.waiting))
    && (result.unsettled === undefined || Array.isArray(result.unsettled))) return result;
  fail('TRAIN_CHECK_PENDING_UNSHAPED');
}

// K10 / A2 (PLAN-pr-to-merge-latency-20261202 §2): a single member located red on S (the end of a bisection, or a batch of one) is
// handed to train.noteEscape, which decides from the checks it already reads whether affected-tests was green on that head (an
// affected_escape, scripts/ci/whimwren-train-flaky.mjs#affectedEscape). Bookkeeping only: it runs after the kick-out was sent and an
// error or a missing port just means nothing is recorded; it never blocks the tick.
export async function noteAffectedEscape(train, info) {
  if (typeof train?.noteEscape !== 'function') return false;
  try { await train.noteEscape(info); return true; } catch { return false; }
}

async function drillRequested(members, github) {
  for (const member of members) {
    try {
      const commit = await github.readGitCommit(member.headSha);
      if (typeof commit?.message === 'string' && DRILL_LINE.test(commit.message)) return true;
    } catch { /* 读不到按没有 trailer 算 */ }
  }
  return false;
}

async function processSharedBatch({ batch, batchKey, mainSha, train, github, job, landing, command, policyVersion, clock, live, fx, ready, notice = () => {} }) {
  const members = sharedTrainMembers(batch.members);
  const alive = () => { live(); return Date.parse(batch.expiresAt) > clock(); };
  if (!members || !SHA.test(batch.baseSha ?? '') || !Number.isSafeInteger(batch.generation) || batch.generation < 1
    || batch.batchId !== batchKey(batch.baseSha, members, batch) || !alive()) return false;
  // 演练（PLAN-85203b96 2.2）：经 batch_acquire 第一次重取（代次 2）、且某个成员 head 提交带 trailer：放弃这一批，一次写都不做、不归还，
  // 租约到期后由下一拍接手（代次 3）。每批最多放弃一次；读不到提交按没有 trailer 算（辅助，出错只是不做）。
  if (batch.generation === 2 && await drillRequested(members, github)) {
    fx.drill = { batchId: batch.batchId, generation: batch.generation, expiresAt: batch.expiresAt };
    notice(`::notice::WHIMWREN_DRILL batch-lease-expiry abandoned batch=${batch.batchId} generation=2 expires_at=${batch.expiresAt}`);
    return true;
  }
  const handle = batchHandle(batch);
  // 674630b7：服务端按批成员判认领，除豁免命令外一律答 ci_work_lease_stale。任何批命令得到它都按同一办法处理：按
  // PR_NOT_OPEN_OR_CHANGED 整批作废、成员留队，下一拍重组。批自己的租约过期也答同一个码：那不是成员的事，留给下一拍接手；
  // 批代次失效时作废同样被拒，这一拍判红。
  const membersStale = reply => reply?.status === 'rejected' && reply.error_code === 'ci_work_lease_stale';
  // kickout：被拒的是踢出命令。同一个码也可能来自证据条件不符，踢不出去会反复重组，这一拍留红。
  const dropStale = async ({ kickout = false } = {}) => {
    if (!alive()) return null;
    notice(`::warning::TRAIN_MEMBERS_STALE batch=${batch.batchId} pr=${members.map(m => m.pr).join(',')}`);
    const reply = await command('batch_cleanup', { ...handle, reason: 'PR_NOT_OPEN_OR_CHANGED', observedBaseSha: mainSha });
    if (reply?.status === 'rejected') fx.stall = `TRAIN_CLEANUP_REJECTED:${reply.error_code ?? reply.reason ?? 'unknown'}`;
    else if (kickout) fx.stall = 'TRAIN_KICKOUT_STALE';
    return reply;
  };
  const cleanup = async (reason, member, extra = {}) => {
    const reply = await command('batch_cleanup', { ...handle, reason, observedBaseSha: mainSha,
      ...(member ? { blockedMember: member } : {}), ...extra });
    return reason !== 'PR_NOT_OPEN_OR_CHANGED' && membersStale(reply) ? dropStale() : reply;
  };
  try {
    if (batch.state !== 'forming') {
      const chain = await readBatchChain({ readGitCommit: sha => github.readGitCommit(sha), baseSha: batch.baseSha,
        heads: members.map(m => m.headSha), testSha: batch.testSha, steps: batch.steps?.map(step => step.sha) ?? [] });
      if (!alive()) return false;
      if (!chain.ok || chain.tree !== batch.treeSha || batch.checksPolicyVersion !== policyVersion) {
        await cleanup('TRAIN_CHAIN_MISMATCH');
        return true;
      }
    }
    // 即使基线或成员 head 已变，仍先核对在途写和落地回执。
    if (batch.state === 'landed' || batch.landingState || ['sent', 'unknown'].includes(batch.stagingState)) {
      if (typeof train.reconcileBatch === 'function') { fx.n++; await train.reconcileBatch(batch); }
      return true;
    }
    // forming/sealed 的子批 base 已不是当前 main：直接改基（服务端建后继）；顶层批照旧 RESIDENT_BASE_MOVED 回队列。
    if (batch.state !== 'waiting_checks' && batch.baseSha !== mainSha) {
      await cleanup('RESIDENT_BASE_MOVED');
      return true;
    }
    let testMergeSha;
    const protectedOf = [];
    for (const member of members) {
      const observation = await observeSharedMember({ member, job, github, train, baseSha: mainSha });
      if (observation.reason) {
        await cleanup(observation.reason, member);
        return true;
      }
      if (!observation.ready) return false;
      testMergeSha = observation.testMergeSha;
      if (observation.protectedPaths?.length) protectedOf.push({ member, paths: observation.protectedPaths });
    }
    if (!alive()) return false;
    if (batch.state === 'waiting_checks') {
      if (batch.stagingState !== 'settled' || typeof train.inspectBatch !== 'function') return false;
      fx.n++;
      const observed = typeof train.observeRequiredRuns === 'function' ? await train.observeRequiredRuns(batch) : batch;
      // 成员认领失效（同 landing_prepare 那处 C11 的处理）：当拍作废、成员留队，下一拍重组。批租约本身失效时作废也会被拒，判红。
      if (observed.membersStale) {
        if (!alive()) return false;
        await dropStale();
        return true;
      }
      const result = inspection(await train.inspectBatch(observed));
      const checkStarted = Date.parse(observed.checksStartedAt ?? '');
      // 裁决读出这批的记录与批对不上（登记的运行坏了、S 读不成 S）：带原因作废，成员留队，下一拍按原次序重组。
      if (result.state === 'void') {
        await cleanup(result.reason);
        return true;
      }
      // 托管兜底被拒（PLAN-train-hosted-fallback-20261205 2.4）、节点掉线（PLAN-train-node-offline-park-20261205 2.3）：本批落点上的
      // 作业没有机器接。只在还没有结论（pending）时判，所以被拒的批不走 60 分钟作废与踢出，已出结论（真红、绿）的照常（终结红先于
      // 这条，坏 PR 照样踢得出去）。定时拍（retry）→ TRAIN_HOSTED_REFUSED 作废、成员留队，回执没被拒就撤掉旧 S 上排着的运行
      // （train.releaseStranded，辅助，出错只是不做），下一步重组时重新判落点；作废被拒（如迁移还没跑完）→ 不撤运行，这一拍带
      // TRAIN_CLEANUP_REJECTED:<码> 判红（同终结红那两处），不无声停住；不是定时拍 → 停放（facts.park），不判红。
      // 端口出错只当“没被拒”。
      if (result.state === 'pending' && typeof train.hostedRefused === 'function') {
        let refusal = null;
        try { refusal = await train.hostedRefused(observed); } catch { refusal = null; }
        if (refusal?.refused === true) {
          if (refusal.retry === true) {
            const cleaned = await cleanup('TRAIN_HOSTED_REFUSED');
            if (cleaned?.status === 'rejected') fx.stall = `TRAIN_CLEANUP_REJECTED:${cleaned.error_code ?? cleaned.reason ?? 'unknown'}`;
            else if (typeof train.releaseStranded === 'function') {
              try { await train.releaseStranded(refusal); } catch { /* 辅助：不做 */ }
            }
            return true;
          }
          fx.park = typeof refusal.park === 'string' && refusal.park ? refusal.park : 'hosted_refused';
          return false;
        }
      }
      // 块 B′（PLAN-train-f-leftovers-20261203 B）：运行都已结束（inFlight === false）、没有结论、没有在跑的重跑，一条规则当拍处理：
      // 还没重跑过 → 重跑一个终态非 success 的必需运行一次（inspectBatch 的 unsettled：cancelled/timed_out 等、无终结步骤的 failure、
      // 原生作业对不上，都在里面）；已重跑过（恢复记录在：那一次也结束了仍没有结论，12-02 #1469 的形状）或无可重跑（都已不在第 1 次
      // 尝试、只有别的 App 的检查、GitHub 拒绝重跑、登记的尝试已被不是我们发起的尝试取代）→ 立即按“未定”作废，成员留队。
      // base 已移而未重跑过的照下面 RESIDENT_BASE_MOVED 改基/回队，不为旧 S 重跑（白花 runner 分钟）。
      const runEvidence = typeof train.observeRequiredRuns === 'function'
        ? { requiredRunsSha256: observed.requiredRunsSha256, terminal: result?.terminal } : {};
      // 块 C（PLAN-train-missing-file-undetermined-20261203 §3 缺陷 2，服务端契约按块 B）：批视图 priorUndetermined 为真
      // （服务端按（PR, head）记一笔“无结论”）时不进重跑循环，直接按红收敛——多成员发带无结论标记的 batch_bisect
      // （载荷 undetermined: true），回复照终结红的 parallelBisectResult 核对；单成员发 batch_cleanup
      // TRAIN_CHECK_UNDETERMINED_REPEATED 踢出（服务端处理同 TRAIN_LANDING_CHECK_FAILED：merge_slot_touch 记 failed）。
      // 第二次不重跑，本批没有恢复记录（块 C 用例 1 证明），不受“未结恢复记录拒证据”影响。视图没有这个字段（旧服务端）照旧。
      const convergeUndetermined = async () => {
        if (members.length > 1) {
          // 服务端 batch_bisect 照旧要 evidence_digest（块 B 只换 terminal 那条守卫）：无结论没有终结证据，摘要取本批无结论的事实。
          const split = await command('batch_bisect', { ...handle, testSha: batch.testSha, undetermined: true,
            evidence_digest: digest({ undetermined: true, batchId: handle.batchId ?? null, testSha: batch.testSha, members }), ...runEvidence });
          if (membersStale(split)) await dropStale();
          else if (!parallelBisectResult({ split, members, baseSha: batch.baseSha, batch, batchKey })) {
            // 任务 677be0ed：决定性命令被拒不是“已处理”，这一拍带原因判红（照组批被拒 TRAIN_BATCH_RESERVE_REJECTED）。
            if (split?.status === 'rejected') fx.stall = `TRAIN_BISECT_REJECTED:${split.error_code ?? split.reason ?? 'unknown'}`;
            return true;
          }
        } else {
          const cleaned = await command('batch_cleanup', { ...handle, reason: 'TRAIN_CHECK_UNDETERMINED_REPEATED', observedBaseSha: batch.baseSha,
            testSha: batch.testSha, hard_cap_minutes: job.slotHardCapMinutes, ...runEvidence });
          if (membersStale(cleaned)) await dropStale({ kickout: true });
          else if (cleaned?.status === 'rejected') fx.stall = `TRAIN_CLEANUP_REJECTED:${cleaned.error_code ?? cleaned.reason ?? 'unknown'}`;
        }
        return true;
      };
      if (result.state === 'pending' && result.inFlight === false && !await recoveryRunInFlight({ github, batch: observed })) {
        const retried = observed.requiredRunRecovery?.length > 0;
        if (observed.priorUndetermined === true || retried || batch.baseSha === mainSha) {
          if (observed.priorUndetermined === true) return await convergeUndetermined();
          if (!retried) for (const terminal of result.unsettled ?? []) {
            const rerun = requiredRunForRetry({ requiredRuns: observed.requiredRuns,
              requiredRunRecovery: observed.requiredRunRecovery, terminal });
            if (!rerun) continue;
            const retry = await recoverRequiredRun({ command, github, handle, batch, run: rerun });
            if (retry === 'refused' || retry === 'undetermined') break;
            if (membersStale(retry)) await dropStale();
            return true;
          }
          await command('batch_cleanup', { ...handle, reason: 'TRAIN_CHECK_UNDETERMINED', observedBaseSha: mainSha });
          return true;
        }
      }
      // 60 分钟只留给“S 上有必需名一直没有运行”（运行始终没创建：waiting 'runs_missing'）。还在跑的不设列车侧时限（由工作流自己的
      // 作业超时结束它）；终结红的裁决不在此作废（下面 failed 分支当拍拆/踢）。
      // 未结的重跑记录在时一律等（含终结红）：服务端 ci_train_failure_evidence_v1 不收有未结恢复记录的批的拆/踢证据。
      if (result.state === 'pending' && result.waiting === 'runs_missing' && Number.isFinite(checkStarted)
        && clock() - checkStarted > TRAIN_CHECK_UNDETERMINED_AFTER_MS) {
        if (observed.priorUndetermined === true) return await convergeUndetermined();
        await command('batch_cleanup', { ...handle, reason: 'TRAIN_CHECK_UNDETERMINED', observedBaseSha: mainSha });
        return true;
      }
      if (observed.requiredRunRecovery?.length) return false;
      const baseMoved = batch.baseSha !== mainSha;
      if (result?.state === 'failed' && result.testSha === batch.testSha && result.policyVersion === policyVersion
        && HASH.test(result.evidenceDigest ?? '') && alive()) {
        // 红的裁决先于 base 移没移：失败证据在旧 base 上依然成立。R4（PLAN-train-fail-fast-20261203 第 3 节）：终结红是作业内已整条
        // 再跑确认过的测试真红，不再做批级重跑，当拍处理——单成员踢出、多成员二分，不管运行有没有结束。
        // F2：也不管另一个平台登记了没有（暂存批分片 fail-fast，失败组的汇总作业先出结论、另一平台还只有分片在跑）：
        // 服务端失败证据 ci_train_failure_evidence_v1 不要求两个平台都已登记，只有落地要求。
        if (members.length > 1) {
          const split = await command('batch_bisect', { ...handle, testSha: batch.testSha, evidence_digest: result.evidenceDigest, ...runEvidence });
          const parallel = parallelBisectResult({ split, members, baseSha: batch.baseSha, batch, batchKey });
          if (membersStale(split)) await dropStale();
          else if (!parallel) {
            if (split?.status === 'rejected') fx.stall = `TRAIN_BISECT_REJECTED:${split.error_code ?? split.reason ?? 'unknown'}`;
            return true;
          }
        } else {
          const cleaned = await command('batch_cleanup', { ...handle, reason: 'TRAIN_LANDING_CHECK_FAILED', observedBaseSha: batch.baseSha,
            testSha: batch.testSha, evidence_digest: result.evidenceDigest, hard_cap_minutes: job.slotHardCapMinutes, ...runEvidence });
          if (membersStale(cleaned)) await dropStale({ kickout: true });
          else if (cleaned?.status !== 'rejected') await noteAffectedEscape(train, { member: members[0], testSha: batch.testSha, evidenceDigest: result.evidenceDigest });
          else fx.stall = `TRAIN_CLEANUP_REJECTED:${cleaned.error_code ?? cleaned.reason ?? 'unknown'}`;
        }
        return true;
      }
      if (result?.state === 'ready' && alive() && !baseMoved && (await github.readBranchHead('main')).sha === batch.baseSha) {
        ready?.(batch);
        return true;
      }
      // 绿或未出结论，base 已不是当前 main：子批改基（服务端建后继），顶层批照旧 RESIDENT_BASE_MOVED 回队列。
      if (baseMoved) {
        await cleanup('RESIDENT_BASE_MOVED');
        return true;
      }
      // 没有“无声停住”（PLAN-cicd-endstate-v3-20261130 第 285 行）：这一拍最终没前进，S 上有必需名一直没有运行（只有 60 分钟那条能
      // 结它），又读不出未定时钟（checksStartedAt 缺失），作废那一拍永远来不了 → 记 reason，入口判红。在跑与观察未齐属于等待，不判红。
      if (result.state === 'pending' && result.waiting === 'runs_missing' && !Number.isFinite(checkStarted))
        fx.stall = 'TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING';
      return false;
    }
    let sealed = batch;
    if (batch.state === 'forming') {
      const built = await formSharedChain({ batch, members, testMergeSha, github, landing, alive, fx, mechanical: train.mechanical });
      // The candidate run is not over: the batch stays forming (released below) and the next tick composes it again.
      if (built?.pending) return false;
      if (built?.conflict) {
        await cleanup('FRONT_NEEDS_MAIN_MERGE', built.conflict);
        return true;
      }
      if (!alive()) return false;
      if ((await github.readBranchHead('main')).sha !== mainSha) return false;
      if (!built) {
        await cleanup('TRAIN_CHAIN_MISMATCH');
        return true;
      }
      // 戊′ (§6 卡点一): a protected file changed on main since the member's base is in S otherwise than in the head its Grant
      // approved: that member goes back with the files named; the others stay queued for the next batch.
      for (const { member, paths } of protectedOf) {
        const files = await protectedFilesChanged({ github, member, paths, testSha: built.testSha });
        if (!files.length) continue;
        await cleanup('FRONT_NEEDS_MAIN_MERGE', member, { changedFiles: files.slice(0, 50) });
        return true;
      }
      for (const member of members) {
        const observed = await github.readPullRequest(member.pr);
        if (!eligibleBindingPull(observed, job.repo) || observed.number !== member.pr || observed.head.sha !== member.headSha) {
          await cleanup('PR_NOT_OPEN_OR_CHANGED', member);
          return true;
        }
      }
      if (!alive()) return false;
      sealed = await command('batch_seal', { ...handle, ...built, checksPolicyVersion: policyVersion });
      if (membersStale(sealed)) { await dropStale(); return true; }
      if (sealed?.batchId !== batch.batchId || sealed.generation !== batch.generation || sealed.testSha !== built.testSha
        || sealed.treeSha !== built.treeSha || digest(sealed.steps) !== digest(built.steps)
        || digest(sealed.members) !== digest(members) || sealed.checksPolicyVersion !== policyVersion) {
        await cleanup('TRAIN_CHAIN_MISMATCH');
        return true;
      }
    }
    if (sealed.state === 'sealed' && typeof train.stageBatch === 'function'
      && (await github.readBranchHead('main')).sha === mainSha && alive()) {
      fx.n++;
      const staged = await train.stageBatch(sealed);
      if (staged?.membersStale) await dropStale();
    }
    return true;
  } finally {
    // 等检查时归还控制槽。二分结清后，Native 会拒绝父批的旧代次。
    if (alive()) await command('batch_release', handle);
  }
}

async function formSharedChain({ batch, members, testMergeSha, github, landing, alive, fx, mechanical = null }) {
  const shas = [];
  if (typeof landing?.prepareBatchTmp !== 'function' || typeof landing.mergeIntoBatchTmp !== 'function') return null;
  fx.n++;
  const temporary = await landing.prepareBatchTmp({ ...batchHandle(batch), baseSha: batch.baseSha });
  if (temporary?.acknowledged !== true) return null;
  for (const member of members) {
    if (!alive()) return null;
    fx.n++;
    const merged = await landing.mergeIntoBatchTmp({ ...batchHandle(batch), headSha: member.headSha,
      message: `Merge train batch: #${member.pr} (${member.headSha.slice(0, 12)})` });
    const conflict = merged?.status === 409;
    if (!conflict && (merged?.status !== 201 || !SHA.test(merged.sha ?? ''))) return null;
    const previous = shas.at(-1) ?? batch.baseSha;
    // Mechanical mode 'on': a conflict, or a plugin number the previous step already has, may be finished by a verified step
    // commit with the same two parents. A refusal leaves what the train does without it.
    const collides = conflict || (mechanical ? await mechanical.collides({ previous, head: member.headSha }) : false);
    // Waiting for an answer is not a refusal, but a batch that has been taken up this often and still gets none holds the queue:
    // the tick goes red and says whom it is waiting on (`unreadable`: no answer, not a run that is still going).
    const unanswered = () => {
      if (batch.generation > MECHANICAL_UNREADABLE_GENERATIONS) fx.stall = `TRAIN_MECHANICAL_UNREADABLE:pr=${member.pr}`;
      return { pending: true };
    };
    if (collides === 'unknown') return unanswered();
    const step = mechanical && collides
      ? await mechanical.step({ ...batchHandle(batch), main: batch.baseSha, member, previous,
        tip: conflict ? previous : merged.sha, trigger: conflict ? 'conflict' : 'version_collision' })
      : null;
    if (step?.state === 'pending') return step.unreadable ? unanswered() : { pending: true };
    if (step?.state === 'ready') { fx.n++; shas.push(step.sha); continue; }
    if (conflict) return { conflict: member };
    shas.push(merged.sha);
  }
  const testSha = shas.at(-1);
  const chain = await readBatchChain({ readGitCommit: sha => github.readGitCommit(sha), baseSha: batch.baseSha,
    heads: members.map(m => m.headSha), testSha, steps: shas });
  if (!chain.ok || !SHA.test(chain.tree ?? '')) return null;
  const steps = shas.map((sha, i) => ({ sha, firstParent: i === 0 ? batch.baseSha : shas[i - 1], secondParent: members[i].headSha }));
  return { testSha, treeSha: chain.tree, steps };
}

async function evaluateSharedQueue({ item, job, github, admission, train, command, live, clock }) {
  const [member] = sharedTrainMembers([{ pr: item.pr, headSha: item.head_sha, claimId: item.claim_id,
    fence: item.claim_fence, epoch: item.execution_epoch }]) ?? [];
  if (!member || typeof admission?.evaluatePr !== 'function') return;
  const expected = trainHeadWorkKey({ ...train.scope, pr: member.pr, headSha: member.headSha, action: 'merge_queue_join' });
  if (item.work_key !== expected) return;
  const grant = await command('queue_acquire', queueSubject(member));
  if (grant?.status !== 'leased' || grant.work_key !== expected || !HASH.test(grant.effect_key ?? '')
    || !Number.isSafeInteger(grant.generation) || grant.generation < 1 || !Number.isSafeInteger(grant.lease_version)
    || grant.lease_version < 1 || grant.check?.headSha !== member.headSha || !(Date.parse(grant.expires_at) > clock())) return;
  const lease = workHandle(grant);
  try {
    if (!SHA.test(grant.base_sha ?? '')) return;
    const claim = claimGeneration(member);
    const candidates = Array.from({ length: MAX_ATTEMPT_V2 }, (_, i) => makeJobV2({ repo: job.repo, pr: member.pr,
      headSha: member.headSha, baseSha: grant.base_sha, testSha: member.headSha, role: 'work-admission',
      sourceManifestSha256: job.sourceManifestSha256, createdAt: isoOf(clock()), attempt: i + 1 }));
    const queueJob = candidates.find(candidate => admissionExternalIdV2('independent-ci:native-work-admission', candidate, claim) === grant.check.externalId);
    if (!queueJob) return;
    await evaluateFirstTrainQueue({ work: { workKey: expected, leaseGeneration: grant.generation,
      effectKey: grant.effect_key, check: grant.check, claim, entered: grant.entered }, job: queueJob, github, admission,
      assertLive: live, now: clock, slotNative: { settleFirstQueue: ({ disposition, observationSha256, check, reason }) =>
        command('merge_queue_join', { ...lease, inventory_digest: observationSha256 ?? digest({ disposition, reason, member }),
          check_run_id: check.checkRunId, disposition, reason }) } });
  } finally {
    await command('work_release', lease);
  }
}

// This bounded observation is data for rechecking waiting rows, never admission.
// It also works off duty, since read_only forbids the CI lookup from auto-binding.
async function observePRClaimBindings({ github, native, job, claimScope, clock = Date.now }, startedAt) {
  if (typeof claimScope !== 'string' || typeof native?.resolvePRBinding !== 'function') return [];
  const out = [], until = Math.min(startedAt + STAGE_WORK_BEFORE_MS, clock() + 30_000);
  if (clock() >= until) return out;
  let rows;
  try { rows = (await github.readPullsPage({ state: 'open', sort: 'updated', direction: 'desc', page: 1, perPage: 50, until })).pulls; }
  catch { return out; }
  if (!Array.isArray(rows)) return out;
  for (const row of rows.slice(0, 50)) {
    if (clock() >= until) break;
    try {
      const pull = await github.readPullRequest(row.number, { until });
      if (clock() >= until) break;
      if (pull?.number !== row.number || !eligibleBindingPull(pull, job.repo)) continue;
      const binding = await native.resolvePRBinding({ scope: claimScope, repository: job.repo, prNumber: pull.number,
        headSha: pull.head.sha, baseSha: pull.base.sha, targetBranch: pull.base.ref, readOnly: true },
      { signal: AbortSignal.timeout(Math.max(1, Math.min(5000, until - clock()))) });
      if (binding.auto_bound || clock() >= until) continue;
      out.push({ repository: job.repo, scope: claimScope, pr: pull.number, headSha: pull.head.sha, baseSha: pull.base.sha,
        targetBranch: pull.base.ref, bindingStatus: binding.binding_status, taskId: binding.task_id,
        claimId: binding.claim?.claim_id ?? null, fence: binding.claim?.fence ?? null, epoch: binding.claim?.execution_epoch ?? null,
        headAuthorizationId: binding.head_authorization_id, observedAt: isoOf(clock()), sourceManifestSha256: job.sourceManifestSha256 });
    } catch { /* no confirmed exact observation: preserve the existing back-off */ }
  }
  return out;
}

async function runTrainCounted({ job, github: plainGithub, native, ledger, sweepStore = null, publications = null, appId = APP_ID, clock = Date.now, sleep = wait,
  layerOfPaths = () => 'protected', claimScope = null, landing = null, trainLanding = null, startedAt = clock() }, fx) {
  validateTrainRun(job);
  const started = startedAt, at = isoOf(started), acting = job.mode !== 'shadow';
  // Resident DESIGN §65: only 'gate' makes the full sweep a condition of anything.
  const gating = job.sweep === 'gate', permanent = !gating;
  // ADR 0018: push lands main itself (strict-permanent mode only; the landing port present; a stage file that could not be read is no push).
  const push = job.mode === 'on' && permanent && trainLanding?.landing === 'push' && trainLanding.unreadable !== true && typeof landing?.fastForwardMain === 'function';
  const { github, counter } = countedGithub(plainGithub);
  const actions = { ...NO_ACTIONS, revokeHead: job.revokeHeadRequestId ? { requestId: job.revokeHeadRequestId, done: false } : null };
  const until = { write: started + REVOKE_WRITE_BEFORE_MS, read: started + STAGE_WORK_BEFORE_MS };
  let budgetReadFailed = false;
  let duty = await native.holders();
  let frontSourceHealthy = false;
  let nodes = null, nodesDropped = 0, holderPackage;
  const facts = o => ({ facts: trainFacts({ mode: job.mode, at, nodes, nodesDropped, holderPackage, actions, ...o }), sideEffects: fx.n });

  if (!duty.onDuty) {
    if (!acting) return facts({ onDuty: false, holders: [], mainSha: null, rules: null, front: null, revoke: [], ledger: null });
    // §41.6: this node's own greens need no role (a revocation only makes things stricter); nobody else's are touched.
    const own = await revokeOwnOnly({ github, ledger, appId, clock, sleep, started, until, fx, sweepStore, job });
    return facts({ onDuty: false, holders: [], mainSha: own.mainSha, rules: null, front: null, revoke: own.targets, ledger: own.summary, decision: 'NOT_ON_DUTY',
      sweep: sweepFacts({ kind: 'incremental', complete: false, revoked: own.revoked, unconfirmed: own.unconfirmed, would: own.targets.length, counter, started, clock }) });
  }
  // The off-duty path keeps its existing zero-GitHub fast exit. Quota is an observation, never publication authority.
  try { await github.readRateBudget?.({ until: until.read }); } catch { budgetReadFailed = true; }
  // §41.6 Source check (on only), from ci_nodes_status (step 2b; never from holders: review R1 MAJOR-1). Every node heard
  // within 24 hours runs this Source, or on mode does not run. No record (a server before 2b, a node never heard, a
  // connection with no node) is not compared. An answer that cannot be read defers (TRAIN_SOURCE_UNREADABLE, nothing
  // written): with 2b deployed a failed read is not "no record", and the check is the only guard against a mixed fleet.
  if (job.mode === 'on') {
    let status = null;
    try { status = await native.nodesStatus(); } catch { status = null; }
    frontSourceHealthy = strictFrontSourceHealthy(status, job.sourceManifestSha256, clock());
    const stop = decision => facts({ onDuty: true, holders: duty.holders, mainSha: null, rules: null, front: null, revoke: [], ledger: null, decision });
    if (!status || ![true, false, null].includes(status.onDuty)) return stop('TRAIN_SOURCE_UNREADABLE');
    if (status.onDuty === false) return stop('NOT_ON_DUTY');
    if (status.deployed !== false) {
      if (!Array.isArray(status.nodes)) return stop('TRAIN_SOURCE_UNREADABLE');
      nodes = status.nodes.map(e => ({ node: e.node?.name ?? e.agentName ?? null, sourceManifestSha256: e.node?.sourceManifestSha256 ?? null, state: e.node?.state ?? null,
        lastHeartbeatAt: e.node?.lastHeartbeatAt ?? null, ...(e.node?.package ? { package: e.node.package } : {}) }));
      nodesDropped = Number.isSafeInteger(status.dropped) ? status.dropped : 0;
      if (Object.hasOwn(status, 'holderPackage')) {
        holderPackage = status.holderPackage;
        const reason = sealedHolderStop(holderPackage, job.sourceManifestSha256);
        if (reason) return stop(reason);
      } else if (nodes.some(n => n.sourceManifestSha256 !== null && n.sourceManifestSha256 !== job.sourceManifestSha256 && n.lastHeartbeatAt !== null
        && started - Date.parse(n.lastHeartbeatAt) <= SOURCE_HEARTBEAT_WINDOW_MS)) return stop('TRAIN_SOURCE_MISMATCH');
    }
  }

  const mainSha = (await github.readBranchHead('main')).sha;
  // appScans (task 04f9b91b, admission p90): the scans the rules pin to this App, read even when the rules are not the six (the scaffold
  // ruleset alone: []). Not read (a failed read, a reply not given whole, rules not understood): null, every scan runs.
  let rules = null, rulesReason = null, appScans = null;
  const landability = { rules: null, appId, onFallback: reason => { rulesReason ??= reason; } };
  try {
    const read = await readMainRules(github, appId);
    appScans = appScansPinned(read.rules, appId);
    rules = read.facts();
    landability.rules = read.rules;
  } catch (e) { rulesReason = e?.code === RULESET_READ_FAILED ? RULESET_READ_FAILED : RULESET_UNREADABLE; }
  // ADR 0018 §2 L2 item 7: push behaviour only while main's rules read back as push (the same function as stage 8). Fable 11-21 open
  // points §5: every round reads this App's bypass state of each ruleset too (one GET /rulesets/{id} each), and the facts carry it
  // (landing.bypass -> state\status.json), so the landing precheck's P3 reads it there without elevation.
  const route = !push ? null : rulesReason ? { route: 'park', missing: ['rules_unreadable'], bypass: { main: 'not_read', independent: 'not_read' } }
    : await readLandingRoute({ github, appId, rules: landability.rules });
  const pushRoute = route?.route === 'push';
  // bd70d009: on route push the final decision below reads strict as off (the train lands merge(T, H) itself); the batch-open
  // forecast (frontPlan) must read the same, or a behind head forecasts FRONT_NEEDS_MAIN_MERGE and the round that opens runs a
  // full-sweep segment (~2.6 minutes in the field) it does not need. frontFastEligible keeps the real rules: its observation needs strict.
  const frontRules = pushRoute && rules ? { ...rules, strict: false } : rules;
  let holder = duty.holders.length === 1 ? duty.holders[0] : null;
  if (holder?.boundPrs?.length > 1) {
    const selected = await selectProjectedHolder({ github, native, fx, job, holder, claimScope, until: until.read, clock, landability });
    holder = selected ?? { ...holder, pr: null, boundPr: null };
    duty = { ...duty, holders: [holder] };
  }
  let front = null, pull = null, mergeCommit = null, frontChecks = [], frontCompare = null;
  if (holder?.pr) {
    pull = await github.readPullRequest(holder.pr);
    const headSha = SHA.test(pull?.head?.sha ?? '') ? pull.head.sha : null;
    const compare = headSha ? await github.readCompare(mainSha, headSha) : null;
    frontCompare = compare;
    mergeCommit = SHA.test(pull?.merge_commit_sha ?? '') ? await github.readGitCommit(pull.merge_commit_sha) : null;
    // Review 2 medium 1: an unreadable check inventory (a failed read, or one GitHub did not give whole) no longer ends the round here:
    // the front is not green, opens nothing, and its wait is bounded by its front time (train-facts.mjs#requiredYieldReason).
    let listed = null;
    try { listed = headSha ? await github.readChecks(headSha) : { complete: true, checks: [] }; } catch { listed = null; }
    const checksReadable = listed?.complete === true && Array.isArray(listed.checks);
    frontChecks = checksReadable ? listed.checks : [];
    // Fable 11-20 (#1192): green is every check main's live rules require on the head (this run's rules read; null when unreadable).
    // Fable 11-21 应修 1: and only on the current path (no push in the package, or route github-merge; ADR 0018 §2 L2 item 7), which GitHub
    // merges. On route push or park a merge-slot green on H is a leftover of the current path: not green, so the front batch opens.
    front = frontPullFacts({ pull, mergeCommit, compare, checks: frontChecks, mainSha, appId, rules: landability.rules, route: route?.route ?? 'github-merge' });
    if (!checksReadable) front = { ...front, green: false, checksUnreadable: true, ...(front.required !== undefined ? { required: null } : {}) };
    // Review 4 medium 2: when this node first saw the head at the front, recorded once: the 60 minutes' start when no merge-slot time is known.
    if (job.mode === 'on' && headSha && typeof sweepStore?.readFrontSeen === 'function') {
      try {
        let seen = await sweepStore.readFrontSeen({ pr: holder.pr, headSha });
        if (!seen) {
          seen = { seenAt: isoOf(clock()) };
          await sweepStore.writeFrontSeen({ writtenAt: seen.seenAt, runId: job.runId, pr: holder.pr, headSha, seenAt: seen.seenAt });
        }
        front = { ...front, frontSeenAt: Date.parse(seen.seenAt) };
      } catch { /* an unwritable record: no start yet; the next round tries again */ }
    }
    // Review 3 medium 1: the merge slot's green, recorded when seen, stays the start of the 60-minute wait when the checks cannot be read.
    if (job.mode === 'on' && headSha && typeof sweepStore?.readSlotGreen === 'function') {
      try {
        const known = await sweepStore.readSlotGreen({ pr: holder.pr, headSha });
        if (checksReadable && front.green && Number.isFinite(front.slotGreenAt) && known?.slotGreenAt !== isoOf(front.slotGreenAt))
          await sweepStore.writeSlotGreen({ writtenAt: isoOf(clock()), runId: job.runId, pr: holder.pr, headSha, slotGreenAt: isoOf(front.slotGreenAt) });
        if (!checksReadable && known) front = { ...front, slotGreenAt: Date.parse(known.slotGreenAt) };
      } catch { /* an unreadable record proves no start: the 60 minutes wait for a round that reads the checks */ }
    }
    // §41.4 (MergeAdmission v0.2 §2.4), on only: a protected-layer front whose H does not contain T needs main merged in
    // first. The layer is read only when H does not contain T; paths that cannot be read count as protected.
    if (job.mode === 'on' && front.state === 'open' && headSha && front.headContainsMain !== true) {
      front = { ...front, protectedLayer: await protectedPull({ github, job, layerOfPaths, pr: holder.pr, headSha, baseSha: pull.base.sha }) };
    }
  }
  let entries = [], summary = null, ledgerReason = null;
  if (ledger) {
    try {
      const { entries: e, refused } = await ledger.list();
      entries = e; summary = { records: e.length, refused: refused.length };
      // step 3a's promise: a ledger file that is not exactly a record fails the sweep closed
      if (refused.length) ledgerReason = 'GREEN_LEDGER_REFUSED_RECORDS';
    } catch { ledgerReason = 'GREEN_LEDGER_UNAVAILABLE'; }
  } else ledgerReason = 'GREEN_LEDGER_UNAVAILABLE';
  const own = ledgerGreens(entries);
  // The front's current head (one holder, its PR open): kept green unless main moved or a revoke-head request says so.
  const frontHead = holder && front?.state === 'open' && front.headSha ? { headSha: front.headSha } : null;

  // ---- sweeps ----
  const mode = acting ? 'on' : 'shadow';
  let state = null, stateReason = null;
  if (sweepStore) { try { state = await sweepStore.readFullSweep(mode); } catch { stateReason = 'TRAIN_SWEEP_STATE_UNREADABLE'; } } else stateReason = 'TRAIN_SWEEP_STATE_UNREADABLE';
  // A record from before generation 15 reads as: no main tip recorded, nothing pending, a round of scope 'all' (it enumerated everything).
  const stored = state ?? { mode, incrementalCursor: null, full: freshFull(), inMain: [] };
  const before = { mainSha: null, allPending: null, ...stored, full: { scope: 'all', scopeReason: null, ...stored.full } };
  let fastStoreHealthy = false, oldFastProof = null, pendingRevocations = [], pendingReadable = false, pendingRecord = null,
    legacyStrictPending = [], legacyUnconfirmed = 0, legacySince = null, lastProof = null, lastFull = null;
  if (acting && typeof sweepStore?.readPendingRevocations === 'function') {
    try {
      const pending = await sweepStore.readPendingRevocations();
      pendingRecord = pending;
      if (pending && pending.repo !== job.repo) throw Error('pending_repo_mismatch');
      pendingRevocations = pending?.targets ?? []; pendingReadable = true;
      legacyUnconfirmed = pending?.legacyUnconfirmed ?? 0; legacySince = pending?.legacySince ?? null;
    } catch { stateReason ??= 'TRAIN_PENDING_REVOCATIONS_UNREADABLE'; }
  }
  if (acting && typeof sweepStore?.readFullSweepStrict === 'function') {
    try {
      const anchor = lastFull = await sweepStore.readFullSweepStrict(mode);
      const legacy = lastProof = await sweepStore.latestProofStrict(), round = await sweepStore.readStrictRound();
      legacyStrictPending = round?.pending ?? [];
      // IDs from another run do not identify which old effects contributed to
      // this count. An unrelated B cannot discharge an unknown legacy A.
      if (legacy && pendingRecord?.runId !== legacy.runId && legacy.unconfirmed > legacyUnconfirmed) {
        legacyUnconfirmed = legacy.unconfirmed; legacySince ??= isoOf(clock());
        if (!pendingReadable) throw Error('pending_unreadable');
        await sweepStore.writePendingRevocations({ repo: job.repo, writtenAt: isoOf(clock()), runId: job.runId,
          targets: pendingRevocations, legacyUnconfirmed, legacySince });
      }
      await sweepStore.latestStrictProof();
      oldFastProof = await sweepStore.latestStrictFrontProof();
      fastStoreHealthy = recordFollows(legacy, anchor) && pendingReadable && pendingRevocations.length === 0 && legacyUnconfirmed === 0
        && (legacy === null || legacy.unconfirmed === 0) && !(round?.pending?.length)
        && sweepStore.refused === 0;
    } catch {
      // Do not append a fresh empty/partial record over unreadable pending or
      // rewrite state: that would turn the next invocation into a false cold start.
      stateReason ??= 'TRAIN_SWEEP_STATE_UNREADABLE';
    }
  }
  const cursor = before.incrementalCursor;
  let full = { ...before.full };
  // Generation 15 (DESIGN 60, option c1): was main rewritten since this node last saw it (the main tip the last run of this mode
  // recorded)? Then heads of merged pulls may have left main: the cross-run "in main" cache is dropped now, the round in progress
  // and the completed one are void (on mode: a new round and no green until it completes), and every round until one of scope
  // 'all' completes enumerates everything (allPending TRAIN_MAIN_REWRITTEN). No tip
  // recorded (the first run of this mode, or a record from before generation 15): the history is unknown, so the cache is dropped
  // too and rounds enumerate everything until one of scope 'all' completes (allPending TRAIN_NO_MAIN_RECORD). Not readable: this
  // run's sweep is incomplete, no round starts and nothing is recorded, so the next run asks again.
  let history = 'same';
  if (!before.mainSha) history = 'none';
  else if (before.mainSha !== mainSha) {
    try {
      const c = await github.readCompare(before.mainSha, mainSha);
      history = c?.behindBy === 0 && ['ahead', 'identical'].includes(c.status) ? 'forward' : 'rewritten';
    } catch (e) { history = e?.code === 'github_http_404' ? 'rewritten' : 'unknown'; }
  }
  if (history === 'unknown') stateReason ??= 'TRAIN_MAIN_HISTORY_UNREADABLE';
  const allPending = history === 'rewritten' ? 'TRAIN_MAIN_REWRITTEN' : before.allPending ?? (legacyUnconfirmed > 0 ? 'TRAIN_LEGACY_REVOKE_PENDING'
    : history === 'none' ? 'TRAIN_NO_MAIN_RECORD' : null);
  const onSinceMs = job.onSince ? Date.parse(job.onSince) : null;
  // Only a full sweep of this node counts (via 'sweep'). §41.6's watermark take-over is not used (review R2 B1): the stream
  // (revocations_list) lists open publications only, so another node's published greens are invisible to an incremental
  // sweep from a watermark. Until a read-only channel lists them, every take-over is a full on-mode sweep; the watermark
  // is still reported (harmless) and the stream stays an extra source.
  const sinceOn = f => gating && f.state === 'complete' && f.via === 'sweep' && onSinceMs !== null && Date.parse(f.startedAt) >= onSinceMs;
  const start = () => ({ ...freshFull(), state: 'running', via: 'sweep', startedAt: at, onSince: job.onSince, mainSha,
    ...(allPending ? { scope: 'all', scopeReason: allPending } : { scope: 'current' }) });
  const abandon = reason => ({ ...full, state: 'abandoned', reason, completedAt: null });
  if (legacyUnconfirmed > 0 && (full.scope !== 'all' || !full.startedAt || Date.parse(full.startedAt) < Date.parse(legacySince)))
    full = abandon('TRAIN_LEGACY_REVOKE_PENDING');
  // A rewrite voids the round in progress and the one completed (DESIGN 60.2): on mode then starts a round of scope 'all' at once and
  // is TRAIN_TAKEOVER_SWEEP_PENDING (no green) until it completes; revoke-only leaves that to the next on run; shadow restarts too.
  if (history === 'rewritten' && ['running', 'complete'].includes(full.state)) full = abandon('TRAIN_MAIN_REWRITTEN');
  if (history === 'unknown') { /* no round starts or ends on a history that could not be read */ } else if (job.mode === 'on' && permanent) {
    // §65: a running round goes on however long it takes (it gates nothing); audit starts the next one per AUDIT_EVERY_MS. Both audit and
    // off start one at once when it is what holds the train: main rewritten (§60.2) or a legacy unconfirmed count (§62.2).
    const since = Date.parse((full.state === 'complete' ? full.completedAt : full.startedAt) ?? '');
    const needed = allPending === 'TRAIN_MAIN_REWRITTEN' || (full.state === 'abandoned' && AUDIT_RESTART_NOW.includes(full.reason));
    if (full.state !== 'running' && (needed || (job.sweep === 'audit' && (full.state === 'none' || !(started - since < AUDIT_EVERY_MS))))) full = start();
    // Stage 8's current-front route reads the full-sweep record of this duty (strictFrontHeadDecision: full.onSince); a round that
    // gates nothing is re-anchored to the duty it is read in.
    if (full.onSince !== job.onSince) full = { ...full, onSince: job.onSince };
  } else if (job.mode === 'on' && !sinceOn(full)) {
    if (full.state === 'running' && (Date.parse(full.startedAt) < onSinceMs || started - Date.parse(full.startedAt) > job.fullSweepMaxMs))
      full = abandon(Date.parse(full.startedAt) < onSinceMs ? 'TRAIN_FULL_SWEEP_BEFORE_ON' : 'TRAIN_FULL_SWEEP_EXPIRED');
    if (full.state !== 'running' && !(full.state === 'abandoned' && full.reason === 'TRAIN_PULL_OVER_250_COMMITS' && full.onSince === job.onSince
      && typeof github.readPullHistoryPage !== 'function')) full = start();
  } else if (job.mode === 'shadow') {
    if (full.state === 'running' && started - Date.parse(full.startedAt) > job.fullSweepMaxMs) full = abandon('TRAIN_FULL_SWEEP_EXPIRED');
    // one shadow round per fullSweepMaxMs is enough to measure it (§41.9 item 2)
    if (full.state === 'none' || (full.state === 'abandoned' && (full.reason !== 'TRAIN_PULL_OVER_250_COMMITS' || typeof github.readPullHistoryPage === 'function'))
      || (full.state === 'complete' && started - Date.parse(full.completedAt) > job.fullSweepMaxMs)) full = start();
  }
  const sweeper = createSweeper({ github, appId, mainSha, inMain: history === 'same' || history === 'forward' ? before.inMain : [], clock, until: started + SWEEP_BUDGET_MS });
  let scan = null, scanWritten = false;
  if (typeof sweepStore?.readScanProgress === 'function') try {
    scan = await ScanProgress.open({ store: sweepStore, lane: mode, clock, identity: { repo: job.repo, mode, mainSha,
      sourceManifestSha256: job.sourceManifestSha256, settingsDigest: strictSettingsDigest(job), onSince: job.onSince,
      startedAt: full.startedAt, scope: full.scope, front: frontHead, claimId: holder?.claimId ?? null, since: holder?.takenAt ?? null,
      revokeHead: !!job.revokeHeadRequestId } });
  } catch { stateReason ??= 'TRAIN_SCAN_STATE_UNREADABLE'; }
  const frontFastEligible = job.mode === 'on' && !sinceOn(full) && job.revokeHeadRequestId === null && rules?.strict === true && frontSourceHealthy && fastStoreHealthy
    // ADR 0018: push lands the tested merge(T, H) itself, so a head behind main is no reason against the observation there (strict merges
    // only a head that contains T: that is github-merge's reason). A protected-layer head behind main is still FRONT_NEEDS_MAIN_MERGE.
    && (pushRoute || front?.headContainsMain === true) && front?.state === 'open' && front.draft === false && front.mergeable === true
    && front.testMerge?.parentsOk === true && holder?.takenAt && !stateReason && !ledgerReason
    && history !== 'rewritten' && history !== 'unknown' && allPending !== 'TRAIN_MAIN_REWRITTEN';
  const frontIdentity = frontFastEligible ? strictIdentity({ job, holder, headSha: front.headSha, mainSha, scope: full.scope }) : null;
  const priorDutyFast = oldFastProof && oldFastProof.sourceManifestSha256 === job.sourceManifestSha256
    && oldFastProof.onSince === job.onSince && oldFastProof.settingsDigest === frontIdentity?.settingsDigest;
  // The immediate bootstrap is granted once per duty/settings, never renewed by
  // certificate expiry, front changes or a monotonically advancing main.
  // The durable round anchor also consumes that one scheduling exemption:
  // failure to append the independent certificate must not starve full work.
  const dutyAlreadyAnchored = before.mainSha !== null && before.full.onSince === job.onSince;
  const frontFastOnly = frontFastEligible && !priorDutyFast && !dutyAlreadyAnchored;
  // Task e30b5a36 (generation 22 cold start): a round that will open the front batch, or that will only name the binding of an unbound
  // head claim, skips the full-sweep segment, so neither waits for it (about 2.6 minutes each in the field) on the critical path. The
  // segment goes on in the next rounds (the front batch's running rounds and after). Every condition stays as it is: only work this
  // round's outcome does not need is left out.
  //   open: the same live strict-front conditions as above (frontFastEligible: strict, Source, store, history), no pending revocation,
  //     the front would be OPEN_FRONT_BATCH and openFront's checks before its writes pass (no running batch of this head, attempts
  //     left, the budget). Its history is deferred as for the bootstrap above (the strict-front observation needs none). Starvation
  //     bound: not when the last round already judged this very front (claim, head, main) and no batch of it was counted since; a
  //     running batch's rounds never skip, and a head gets at most MAX_FRONT_BATCHES_PER_HEAD batches.
  //   refresh: the same, but this head's front batch is counted and still running (TRAIN_FRONT_BATCH_RUNNING: the round only renews the
  //     strict-front observation, e.g. the resident's refresh before stage 8). Starvation bound: only when this round's full-sweep state
  //     stays as recorded (same main, same round), so it writes none, and either the last round counted a full-sweep segment (below) or
  //     (generation 23, PR #1032, DESIGN §62.8) the last round is the one that opened this very batch and at most two rounds came after
  //     the newest round that counted a segment (the binding and the open of this front). So only a batch's first refresh may follow
  //     skipped rounds; later refresh rounds skip at most every other round as before.
  //   Since generation 23 an open skips too only when at most two rounds came after the newest round that counted a segment: no more
  //     than three rounds in a row skip the segment (bind, open, first refresh), and the round after them counts one.
  //   binding: frontBindEligible's conditions known before the sweeps, and the one PR naming the claim found now. The incremental sweep
  //     still runs (the binding needs a complete, confirmed one: TRAIN_SWEEP_INCOMPLETE otherwise), with the share it has beside a
  //     segment. Starvation bound: only when the last round counted a full-sweep segment (or no round wrote a proof yet); such a round
  //     writes no full-sweep state, so the next round sweeps (at most every other round skips).
  // "The last round counted a segment": the newest proof and the newest full-sweep record are of one run, and that record's calls grew
  // over the record before it in the same round (only a counted segment adds calls; a round start resets them to 0).
  let previousBatches = null, bindRows = null, bindFound = null;
  if (frontFastEligible && !frontFastOnly && pendingRevocations.length === 0 && full.state === 'running') {
    try { previousBatches = await sweepStore.frontBatches({ pr: holder.pr, headSha: front.headSha }); } catch { previousBatches = null; }
  }
  const lastBatchMs = previousBatches?.[0] ? Date.parse(previousBatches[0].writtenAt) : -Infinity;
  const judgedBefore = lastProof?.mode === 'on' && lastProof.pr === holder?.pr && lastProof.headSha === front?.headSha && lastProof.claimId === holder?.claimId
    && lastProof.mainSha === mainSha && Date.parse(lastProof.writtenAt) > lastBatchMs;
  // The forecast reads no landing state yet, so it passes no handled (frontBatchPlan): a batch stage 10 bisected counts running here and
  // ended in openFront. That only picks which name this round skips the sweep segments under (refresh or open), never whether a batch opens.
  const frontPlan = Array.isArray(previousBatches) && !(job.frontFailed === true && job.frontPr !== null && job.frontPr === holder.pr && front.headSha === job.frontHeadSha)
    && decideShadow({ onDuty: true, holders: duty.holders, holder, front, rules: frontRules, mainSha }) === 'OPEN_FRONT_BATCH'
    ? frontBatchPlan({ job, holder, front, mainSha, previous: previousBatches, keptAlive: [], clock }).refusal : 'NONE';
  const skippedSince = async () => roundsSinceSegment({ sweepStore, mode, lastFull });
  const frontOpenSkip = frontPlan === null && !judgedBefore && await skippedSince() <= MAX_SKIPS_BEFORE_SKIP;
  const firstRefresh = previousBatches?.[0]?.runId === lastProof?.runId && lastProof?.mode === 'on';
  const frontRefreshSkip = frontPlan === 'TRAIN_FRONT_BATCH_RUNNING' && history === 'same' && allPending === before.allPending
    && JSON.stringify(full) === JSON.stringify(before.full)
    && (await lastRoundSwept({ sweepStore, mode, lastProof, lastFull }) || (firstRefresh && await skippedSince() <= MAX_SKIPS_BEFORE_SKIP));
  const bindCandidate = gating && job.mode === 'on' && !sinceOn(full) && full.state === 'running' && holder !== null && holder.boundPr === null && !!holder.takenAt
    && job.revokeHeadRequestId === null && rules?.strict === true && frontSourceHealthy && fastStoreHealthy && !stateReason && !ledgerReason
    && history !== 'rewritten' && history !== 'unknown' && allPending !== 'TRAIN_MAIN_REWRITTEN' && pendingRevocations.length === 0
    && (lastProof === null || await lastRoundSwept({ sweepStore, mode, lastProof, lastFull }));
  if (bindCandidate) {
    try { bindRows = (await github.readPullsPage({ state: 'open', sort: 'updated', direction: 'desc', page: 1, perPage: KEEPALIVE_MAX_PRS })).pulls; } catch { bindRows = null; }
    if (Array.isArray(bindRows)) bindFound = await findFrontBind({ github, native, fx, job, holder, rows: bindRows, claimScope, until: until.read, clock });
  }
  const frontBindSkip = bindFound !== null;
  const historyDeferred = frontFastOnly || frontOpenSkip || frontRefreshSkip;
  let stream = null;
  if (!historyDeferred) try { stream = publications ? await publications.heads() : null; } catch { stream = null; }
  const strictOwnsPending = pendingRevocations.every(t => legacyStrictPending.some(p => p.checkRunId === t.checkRunId && p.headSha === t.headSha));
  const strictEnabled = gating && legacyUnconfirmed === 0 && strictOwnsPending && !frontFastEligible && job.mode === 'on' && rules?.strict === true && frontHead && holder?.takenAt && !sinceOn(full)
    && history !== 'rewritten' && history !== 'unknown' && allPending !== 'TRAIN_MAIN_REWRITTEN' && !stateReason && !ledgerReason
    && typeof sweepStore?.readStrictRound === 'function' && typeof sweepStore?.writeStrictRound === 'function' && typeof sweepStore?.appendStrictProof === 'function';
  const strict = strictEnabled ? await runStrictLane({ identity: strictIdentity({ job, holder, headSha: frontHead.headSha, mainSha,
    scope: allPending ? 'all' : 'current' }), job, sweepStore, github, native, entries, stream, own, appId, clock, sleep, started, until, ledger,
    revokeHead: !!job.revokeHeadRequestId, fx }) : null;
  if (strict) try { pendingRevocations = (await sweepStore.readPendingRevocations())?.targets ?? []; }
  catch { stateReason ??= 'TRAIN_PENDING_REVOCATIONS_UNREADABLE'; }
  // A running full sweep gets its own share of the time: the incremental part never starves it (review R2 M2).
  // §65: in mode on with sweep off only a round that holds the train (main rewritten, a legacy count) counts segments.
  const wantSegment = !historyDeferred && !frontBindSkip && full.state === 'running' && job.mode !== 'revoke-only' && !stateReason
    && !(job.mode === 'on' && job.sweep === 'off' && !AUDIT_RESTART_NOW.includes(full.scopeReason));
  let incremental = historyDeferred ? { complete: false, reason: 'TRAIN_HISTORY_DEFERRED', targets: [], progress: null, newest: null }
    : await incrementalSweep({ sweeper, github, entries, stream, cursor, front: frontHead, own, revokeHead: !!job.revokeHeadRequestId, clock, scan,
      until: strict ? clock() + Math.max(0, started + SWEEP_BUDGET_MS - clock()) / 2
        : started + (wantSegment || frontBindSkip ? SWEEP_BUDGET_MS / 2 : SWEEP_BUDGET_MS) });
  if (incremental.complete && (stateReason || (acting && ledgerReason))) incremental = { ...incremental, complete: false, reason: stateReason ?? ledgerReason };
  const segment = wantSegment && !sweeper.late() ? await fullSweepSegment({ sweeper, github, nextPage: full.nextPage, nextIndex: full.nextIndex, front: frontHead, own, scope: full.scope, scan }) : null;
  const byId = new Map();
  for (const t of [...incremental.targets, ...(segment?.targets ?? [])]) byId.set(t.checkRunId, t);
  let targets = [...pendingRevocations, ...[...byId.values()].sort((a, b) => a.checkRunId - b.checkRunId)
    .filter(t => !pendingRevocations.some(p => p.checkRunId === t.checkRunId))];

  let revoked = [], unconfirmed = [], leftover = 0, othersRefused = false;
  if (acting && targets.length) {
    // §41.6: greens this node did not ledger (another node's) are revoked only after a fresh holders read with the role
    if (targets.some(t => !t.own)) {
      let again = null;
      try { again = await native.holders(); } catch { again = null; }
      if (!again?.onDuty) { othersRefused = true; targets = targets.filter(t => t.own); }
    }
    const batch = targets.slice(0, Math.max(0, MAX_REVOKES_PER_RUN - (strict?.attempted ?? 0)));
    leftover = targets.length - batch.length;
    const r = !pendingReadable ? { revoked: [], unconfirmed: batch.map(t => ({ checkRunId: t.checkRunId,
      code: 'TRAIN_PENDING_REVOCATIONS_UNREADABLE' })), sideEffects: 0, pendingStateFailed: true }
      : await revokeGreens({ github, targets: batch, appId, mainSha, ledger, own, clock, sleep, writeUntil: until.write, readUntil: until.read,
        pendingStore: sweepStore, pendingJob: job });
    revoked = r.revoked; unconfirmed = r.unconfirmed; fx.n += r.sideEffects;
    if (r.pendingStateFailed) stateReason ??= 'TRAIN_PENDING_REVOCATIONS_UNWRITTEN';
    try { pendingRevocations = (await sweepStore.readPendingRevocations())?.targets ?? []; }
    catch { stateReason ??= 'TRAIN_PENDING_REVOCATIONS_UNREADABLE'; }
  }
  const confirmed = unconfirmed.length === 0 && pendingRevocations.length === 0 && leftover === 0 && !othersRefused && (strict?.unconfirmed ?? 0) === 0;
  const incrementalOk = incremental.complete && (!acting || confirmed);
  const segmentOk = !segment || segment.ok;
  const sweepComplete = incremental.complete && segmentOk && leftover === 0;
  if (frontHead && [...revoked, ...(strict?.revoked ?? [])].some(r => r.headSha === frontHead.headSha)) front = { ...front, green: false };
  if (actions.revokeHead) actions.revokeHead = { ...actions.revokeHead, done: incrementalOk };

  // ---- the cursor and the full sweep after this run ----
  let completedNow = false;
  if (segment) {
    const counted = { ...full, prs: full.prs + sweeper.stats.prs, commits: full.commits + sweeper.stats.commits, heads: full.heads + sweeper.stats.heads,
      revoked: full.revoked + revoked.length, unconfirmed: full.unconfirmed + unconfirmed.length, wouldRevoke: full.wouldRevoke + (segment.targets?.length ?? 0),
      calls: full.calls + counter.calls, ms: full.ms + (clock() - started) };
    if (!segment.ok) full = { ...counted, state: 'abandoned', reason: segment.reason };
    else if (!acting || confirmed) {
      full = { ...counted, nextPage: segment.nextPage, nextIndex: segment.nextIndex };
      if (segment.reachedEnd && incrementalOk) { full = { ...full, state: 'complete', completedAt: isoOf(clock()) }; completedNow = true; }
    } else full = counted;
  }
  if (legacyUnconfirmed > 0 && completedNow && full.scope === 'all' && confirmed && !stateReason) {
    try {
      const last = await sweepStore.readPendingRevocations();
      if (last && Date.parse(last.writtenAt) > clock()) throw Error('future_pending');
      if (last && Date.parse(last.writtenAt) === clock()) await sleep(1);
      await sweepStore.writePendingRevocations({ repo: job.repo, writtenAt: isoOf(clock()), runId: job.runId,
        targets: pendingRevocations, legacyUnconfirmed: 0, legacySince: null });
      legacyUnconfirmed = 0; legacySince = null;
    } catch { stateReason ??= 'TRAIN_PENDING_REVOCATIONS_UNWRITTEN'; }
  }
  // The cursor: the newest pull seen when the pass completed; otherwise as far as every pull was judged (progress), so a
  // backlog advances run by run. Acting, only when this run's revocations are all confirmed.
  const advance = !acting || confirmed;
  if (scan && advance && !stateReason) try { scanWritten = await scan.save(job.runId, sleep); }
  catch { stateReason ??= 'TRAIN_SCAN_STATE_UNWRITTEN'; }
  // allPending ends with the first round of scope 'all' completed after it began (a round running when main was rewritten was
  // restarted; with no tip recorded, a round of scope 'all' from before generation 15 is the enumeration of before).
  const after = { mode, incrementalCursor: !advance ? before.incrementalCursor : incrementalOk ? (incremental.newest ?? cursor)
    : (incremental.progress ?? before.incrementalCursor), full, inMain: sweeper.inMain(), mainSha, allPending: completedNow && full.scope === 'all' ? null : allPending };
  let fullStateWritten = false;
  const fullStateNeedsWrite = JSON.stringify(after) !== JSON.stringify({ mode, incrementalCursor: before.incrementalCursor, full: before.full, inMain: before.inMain,
    mainSha: before.mainSha, allPending: before.allPending });
  // A binding or refresh round that skipped the segment writes none (their starvation bound above); the next round recomputes it.
  if (sweepStore && !stateReason && fullStateNeedsWrite && !frontBindSkip && !frontRefreshSkip) {
    try { await sweepStore.writeFullSweep({ writtenAt: isoOf(clock()), runId: job.runId, ...after }); fullStateWritten = true; } catch { /* the next run starts from the older cursor */ }
  }
  const fullSweepSinceOn = acting && sinceOn(full);
  // The independent lane proves only eligible non-front greens; background deferred work and its real full state stay intact.
  const strictClean = strict?.ready === true && unconfirmed.length === 0 && !othersRefused && (strict?.unconfirmed ?? 0) === 0;
  let strictReady = false, strictSummary = strictReadiness({ backgroundAllPending: after.allPending });
  let strictFrontReady = false, frontSummary = strictFrontReadiness({ backgroundAllPending: after.allPending });

  // ---- the proof (on, revoke-only): stage 8's single-green evidence for this front, clean or not ----
  let proofWritten = false;
  if (acting && sweepStore && !stateReason) {
    const since = holder ? normal(holder.since ?? holder.takenAt) : null;
    const bound = frontHead && holder.pr && (since || job.mode === 'revoke-only');
    try {
      await sweepStore.appendProof({ writtenAt: isoOf(clock()), runId: job.runId, mode: job.mode, pr: bound ? holder.pr : null, headSha: bound ? frontHead.headSha : null,
        claimId: bound ? holder.claimId : null, since: bound ? since : null, mainSha, clean: strictClean || (sweepComplete && confirmed && incrementalOk),
        unconfirmed: strictClean ? 0 : unconfirmed.length + leftover + (strict?.unconfirmed ?? 0),
        fullSweepSinceOn, slotHardCapMinutes: job.slotHardCapMinutes, sweepFreshMs: job.sweepFreshMs, prUpdatedCursor: after.incrementalCursor ?? EPOCH });
      proofWritten = true;
    } catch { proofWritten = false; }
  }
  if (strict) {
    strictSummary = strictReadiness({ identity: strict.identity, state: 'running', backgroundAllPending: after.allPending, reason: strict.reason });
    if (strictClean && proofWritten && strict.round?.incrementalCursor) {
      const writtenAt = isoOf(clock());
      try {
        const proofRef = await sweepStore.appendStrictProof({ ...strict.identity, writtenAt, runId: job.runId, clean: true, enumerationComplete: true,
          eligibleRevocationsConfirmed: true, unconfirmed: 0, prUpdatedCursor: strict.round.incrementalCursor, sweepFreshMs: job.sweepFreshMs,
          slotHardCapMinutes: job.slotHardCapMinutes, coverage: strict.round.coverage });
        strictSummary = strictReadiness({ identity: strict.identity, state: 'ready', proofRef, writtenAt, sweepFreshMs: job.sweepFreshMs, backgroundAllPending: after.allPending });
        strictReady = true;
      } catch { /* missing durable limited proof never opens a batch */ }
    }
  }
  if (frontFastEligible && pendingRevocations.length === 0 && !stateReason && (fullStateWritten || (!fullStateNeedsWrite && before.mainSha === mainSha))
    && unconfirmed.length === 0 && leftover === 0 && !othersRefused && proofWritten) {
    const writtenAt = isoOf(clock());
    try {
      const proofRef = await sweepStore.appendStrictFrontProof({ ...frontIdentity, writtenAt, runId: job.runId,
        historyCoverage: false, knownUnconfirmed: 0, sweepFreshMs: job.sweepFreshMs, slotHardCapMinutes: job.slotHardCapMinutes });
      frontSummary = strictFrontReadiness({ identity: frontIdentity, state: 'ready', proofRef, writtenAt,
        sweepFreshMs: job.sweepFreshMs, backgroundAllPending: after.allPending });
      strictFrontReady = true;
    } catch { /* The independently durable front proof is mandatory. */ }
  }
  // §65: in strict-permanent mode only a rewritten main (until a round of scope all completes) is still a take-over that holds the train.
  const takeoverPending = job.mode === 'on' && !strictReady && !strictFrontReady && (gating ? !fullSweepSinceOn : after.allPending === 'TRAIN_MAIN_REWRITTEN');

  // ---- on only: watermark, keepalive, adopt / return / touch failed, the front batch ----
  let lostDuty = false, requestPause = null, openFrontBatch = null, decision = null, keptAlive = [], openRows = null, frontBind = null, landingState = null;
  let landingFacts = route ? { route: route.route, missing: route.missing, bypass: { main: route.bypass.main, independent: route.bypass.independent } } : null;
  let missingYield = false, treeUnchecked = null;
  if (job.mode === 'on') {
    // ADR 0018 §9: the take-over watermark report (§41.6) is gone. It was informational only: since review R2 B1 no take-over uses a
    // watermark (every take-over sweeps from onSince), so nothing reads it. actions.watermarkReported stays in the facts, always false.
    try {
      openRows = bindRows ?? (await github.readPullsPage({ state: 'open', sort: 'updated', direction: 'desc', page: 1, perPage: KEEPALIVE_MAX_PRS })).pulls;
      const open = openRows.map(p => p.number);
      if (holder?.pr && front?.state === 'open' && !open.includes(holder.pr)) open.splice(KEEPALIVE_MAX_PRS - 1, 1, holder.pr);
      if (open.length) {
        fx.n++;
        const k = await native.keepalive({ prs: open.slice(0, KEEPALIVE_MAX_PRS) });
        if (!k.onDuty) { lostDuty = true; fx.n--; } else { keptAlive = k.keptAlive; actions.keptAlive = keptAlive.length; }
      }
    } catch { /* keepalive is best effort: the lease clocks still run */ }
    let frontLanded = false, landedNow = new Set();
    if (push && !takeoverPending && !lostDuty) {
      const l = await adoptLanded({ github, native, sweepStore, mainSha, job, clock, fx });
      landingFacts = { ...(landingFacts ?? {}), ...(l.facts ?? {}) };
      if (l.lostDuty) lostDuty = true;
      if (l.adopted.length) actions.adopted = true;
      landedNow = new Set(l.adopted);
      frontLanded = holder?.pr != null && l.adopted.includes(holder.pr);
      landingState = l.state;
    }
    if (!takeoverPending && !lostDuty && holder?.pr && front && !frontLanded) {
      try {
        // FABLE-train-property-decisions-20261124 §6 (burned passenger): a batch of several members is bisected on any reported end,
        // whatever its frontFailed. A rider that can never pass stage 8 (say one burned before stage 8 joined it to the merge queue) ends
        // every batch TRAIN_BATCH_CHANGED with frontFailed false; reopening the same members burned the node's daily batch budget. A
        // batch of one keeps touch failed on frontFailed true only (below); it counts toward the front's attempts, so it never loops.
        const batchOfOutcome = push && job.frontPr !== null && job.frontPr === holder.pr && front.headSha === job.frontHeadSha
          ? await sweepStore.landingBatchByTest(job.frontTestSha) : null;
        // §6 review must-fix 1: an ended report not reported failed stays with the executor until a new batch of this head opens, and is
        // carried into every round. Once bisected (handled) it holds nothing here: the round goes on to adopt, give back or yield the front
        // below; otherwise a front that cannot land (draft, closed, merged by GitHub) kept the slot while others waited. A failure still
        // reports failed every round it is carried (the executor drops it on that).
        const bisectOutcome = batchOfOutcome && batchOfOutcome.members.length > 1
          && (job.frontFailed === true || !landingState?.handled.includes(job.frontTestSha));
        if (bisectOutcome && !landingState) {
          // the landing state could not be read: neither bisect nor touch failed (the front is not alone to blame); the next run tries again
        } else if (bisectOutcome) {
          // ADR 0018 §3: a batch of several members ended (failed for a PR's own reason, or ended for any other: §6 above): bisect (the next
          // batch takes the first half), no touch failed.
          if (!landingState.handled.includes(job.frontTestSha)) {
            const next = bisectAfter({ suspect: landingState.suspect, members: batchOfOutcome.members, landed: false });
            landingState = { ...landingState, suspect: next.suspect, bad: [...landingState.bad, ...next.bad], handled: [...landingState.handled, job.frontTestSha] };
            await sweepStore.writeLandingState({ writtenAt: isoOf(clock()), runId: job.runId, ...landingState });
          }
          // Only a failure is reported failed; a batch that only ended opens its first half in this very round (openFront below).
          if (job.frontFailed === true) actions.failedReported = true;
          landingFacts = { ...(landingFacts ?? {}), bisect: { failed: batchOfOutcome.members.map(m => m.pr), suspect: landingState.suspect?.map(m => m.pr) ?? null } };
        } else if (front.merged) {
          // §41.4 adopt: merged as [T, H] with S's tree, T and S from this node's front batch or the green's own summary
          const record = (await sweepStore?.frontBatches({ pr: holder.pr, headSha: front.headSha }))?.[0] ?? null;
          const green = frontChecks.filter(c => c?.app?.id === appId && c.name === SLOT_CHECK && c.head_sha === front.headSha && c.conclusion === 'success').sort((a, b) => b.id - a.id)[0];
          const said = TESTED.exec(green?.output?.summary ?? '');
          const tested = record ? { baseSha: record.baseSha, testTree: record.testTree } : said ? { baseSha: said[1], testTree: said[3] } : null;
          // Review 3 high 3: with the checks unreadable and no record of this node, what was tested is unknown, never a wrong tree: nothing is
          // latched, the next round reads again.
          // Review 4 medium 1: nor is it reported merged in this round's lifecycle reconcile (that could end its claim before its tree is checked).
          if (!tested && front.checksUnreadable) treeUnchecked = holder.pr;
          else if (tested && mergeCommit && mergeCommit.parents.length === 2 && mergeCommit.parents[0] === tested.baseSha && mergeCommit.parents[1] === front.headSha
            && mergeCommit.tree === tested.testTree) {
            fx.n++;
            const a = await native.adopt({ pr: holder.pr, mergeSha: mergeCommit.sha });
            if (!a.onDuty) { lostDuty = true; fx.n--; } else actions.adopted = a.adopted === true;
          } else requestPause = 'TRAIN_LANDED_TREE_MISMATCH';
        } else if (front.state === 'closed') {
          // Two calls, each its own: GitHub's closure ends the binding, and the merge slot is given back (giving it back ends nothing).
          await reportLifecycle(native, fx, [{ pr: holder.pr, state: 'closed', mergeSha: null }]);
          fx.n++;
          const r = await native.returnSlot({ pr: holder.pr });
          if (!r.onDuty) { lostDuty = true; fx.n--; } else actions.returned = r.returned === true;
        } else if (job.frontFailed === true && job.frontPr !== null && job.frontPr === holder.pr && front.headSha === job.frontHeadSha) {
          // §41.4 touch failed: only from the executor's frontOutcome of a failure of the PR itself (frontFailed, R3 batch 2), while this
          // claim is the front and the head is still H. A frontOutcome with frontFailed false only says the batch ended (frontBatchPlan's `finished`).
          fx.n++; fx.slotTouched = true;
          const t = await native.touch({ pr: holder.pr, headSha: job.frontHeadSha, ciState: 'failed', reason: job.frontCode });
          if (!t.onDuty) { lostDuty = true; fx.n--; } else actions.failedReported = t.touched === true || t.returned === true;
        } else if (front.state === 'open' && typeof native.yieldSlot === 'function' && SHA.test(pull?.head?.sha ?? '')
          && (pull.draft === true || !(await landable(github, pull, { complete: front.checksUnreadable !== true, checks: frontChecks },
            { ...landability, excuse: context => requiredFailureExcused(front, context, clock(), holder.takenAt ?? null) }))
            || (missingYield = requiredYieldReason(front, clock(), holder.takenAt ?? null)))) {
          // A front that cannot land as it stands (draft, auto-merge off, a required check failed) never
          // holds the slot while another claim waits: its claim goes to the back of the queue (Native writes nothing when none waits).
          // Fable 11-20 (#1192) and its independent review: nor does a merge-slot-green front that is not green once a missing check's re-run
          // budget is used up, or at the longest wait (train-facts.mjs#requiredYieldReason): FRONT_CHECKS_MISSING_YIELDED, with the reason.
          // Reviews 2 and 3 (medium 3): Native matches the front by claim and PR (the head it is given is recorded, not compared), so every yield
          // here is made only while the PR's head is still the head whose checks were read; a head that moved keeps the slot (its own checks are
          // read next round). After the call the head is read again: a yield cannot be taken back, so a head that moved meanwhile is recorded
          // (yieldHeadMoved). What stays open is the moment between that read and Native's own write.
          let moved = false;
          try { moved = (await github.readPullRequest(holder.pr))?.head?.sha !== pull.head.sha; } catch { moved = true; }
          if (moved) { front = { ...front, requiredYieldHeld: 'FRONT_HEAD_MOVED' }; missingYield = null; }
          else {
            fx.n++;
            const y = await native.yieldSlot({ pr: holder.pr, headSha: pull.head.sha });
            if (y.onDuty === false) { lostDuty = true; fx.n--; } else if (y.onDuty === null || y.yielded !== true) fx.n--; else actions.returned = true;
            if (missingYield && actions.returned) front = { ...front, requiredYieldReason: missingYield };
            if (actions.returned) {
              let after = false;
              try { after = (await github.readPullRequest(holder.pr))?.head?.sha !== pull.head.sha; } catch { after = false; }
              if (after) front = { ...front, yieldHeadMoved: true };
            }
          }
        }
      } catch { /* unreadable reply: the write may have happened; counted, and the next run sees the outcome */ }
    }
    // DESIGN §62.4: the same live conditions as the strict current-front observation (strict confirmed now, every node on this
    // Source, a healthy store, no pending or unconfirmed revocation, main's history known and not rewritten), for exactly one
    // holder that has no front PR yet. Native may bind the unique authorized PR head; that lookup is counted if it wrote.
    // The resident still runs its complete stage 1 before opening the front batch.
    const frontBindEligible = takeoverPending && !lostDuty && holder !== null && holder.boundPr === null && !!holder.takenAt && job.revokeHeadRequestId === null
      && rules?.strict === true && frontSourceHealthy && fastStoreHealthy && !stateReason && !ledgerReason && history !== 'rewritten' && history !== 'unknown'
      && allPending !== 'TRAIN_MAIN_REWRITTEN' && pendingRevocations.length === 0 && unconfirmed.length === 0 && leftover === 0 && !othersRefused && proofWritten;
    if (frontBindEligible && Array.isArray(openRows)) frontBind = Array.isArray(bindRows) ? bindFound
      : await findFrontBind({ github, native, fx, job, holder, rows: openRows, claimScope, until: until.read, clock });
    // §65 (the guard of strict-permanent mode): strict read off is never a state to work in. No front batch opens, and the resident
    // latches PAUSE and tells the Owner; stage 8 writes no green either (no proof says fullSweepSinceOn, its strict route needs strict).
    if (permanent && rules !== null && rules.strict !== true && !requestPause) requestPause = 'TRAIN_STRICT_OFF';
  }
  const wouldDo = decideShadow({ onDuty: true, holders: duty.holders, holder: duty.holders[0] ?? null, front, rules: frontRules, mainSha });
  if (!acting) decision = wouldDo;
  else if (requestPause) decision = requestPause;
  else if (lostDuty) decision = 'NOT_ON_DUTY';
  else if (unconfirmed.length || (strict?.unconfirmed ?? 0)) decision = 'TRAIN_REVOKE_UNCONFIRMED';
  else if ((!sweepComplete && !strictReady && !strictFrontReady) || !proofWritten) decision = 'TRAIN_SWEEP_INCOMPLETE';
  else if (othersRefused) decision = 'NOT_ON_DUTY';
  else if (job.mode === 'revoke-only') decision = 'REVOKE_ONLY_DONE';
  else if (takeoverPending) decision = 'TRAIN_TAKEOVER_SWEEP_PENDING';
  else if (actions.adopted) decision = 'FRONT_ADOPTED';
  else if (actions.returned) decision = missingYield ? 'FRONT_CHECKS_MISSING_YIELDED' : 'FRONT_RETURNED';
  else if (actions.failedReported) decision = 'FRONT_FAILED_REPORTED';
  else if (wouldDo === 'OPEN_FRONT_BATCH' && holderPackage?.drainNewBatch === true) decision = 'TRAIN_FRONT_BATCH_RUNNING';
  else if (wouldDo === 'OPEN_FRONT_BATCH' && permanent && !strictFrontReady && !strictReady) decision = 'TRAIN_FRONT_NOT_PROVEN';
  else if (wouldDo === 'OPEN_FRONT_BATCH') {
    const o = await openFront({ job, github, native, claimScope, until: until.read, sweepStore, holder, front, mainSha, keptAlive, clock, actions, fx, compare: frontCompare,
      pushing: push ? { github, native, landing, max: pushRoute ? effectiveBatchMax(trainLanding) : 1, rehearsalOnly: !pushRoute, rows: openRows ?? [], claimScope, state: landingState,
        layerOfPaths, frontBaseSha: pull?.base?.sha ?? null, landability } : null });
    decision = o.decision; openFrontBatch = o.openFrontBatch;
    // turn_short (Fable 2026-11-19; field 2026-11-19, #1169 -> #1173): the hard cap leaves this turn less than the front batch needs,
    // and a new turn would fit it. Nothing else ends such a turn (renewFrontSlot stops renewing it, it lapses idle before the cap,
    // and the cannot_land yield writes nothing while nobody waits), so before this a person released the claim, claimed again,
    // authorized the head again and edited the PR body. Native ends the turn instead: the same claim joins again, behind any waiting
    // claim, or alone head again at once with a whole turn; the next round opens the batch. Only when no slot write happened this
    // round. A server without turn_short writes nothing: the round stays TRAIN_FRONT_BUDGET_SHORT, as before.
    if (o.turnShort === true && !fx.slotTouched && typeof native.yieldSlot === 'function') {
      fx.n++;
      let y = null;
      try { y = await native.yieldSlot({ pr: holder.pr, headSha: front.headSha, reason: 'turn_short' }); } catch { y = null; /* unreadable: counted */ }
      if (y?.onDuty === false) { lostDuty = true; fx.n--; decision = 'NOT_ON_DUTY'; }
      else if (y && (y.onDuty === null || y.yielded !== true)) fx.n--;
      else if (y) { actions.returned = true; decision = 'FRONT_RETURNED'; }
    }
  } else decision = wouldDo;
  // Generation 28 (resident ADR 0017): the merge slot of a bound front that waits for its front batch, or whose front batch is still
  // running or parked, is renewed with touch running when less than SLOT_RENEW_BELOW_MS of it is left; at most one slot write a round.
  // Not after an adoption or a return in this round (push mode adopts a landed front before GitHub marks its PR merged).
  if (job.mode === 'on' && !lostDuty && !requestPause && !fx.slotTouched && !actions.adopted && !actions.returned) {
    const r = await renewFrontSlot({ job, native, sweepStore, holder, front, wouldDo, clock, fx, handled: landingState?.handled ?? null });
    if (r === 'NOT_ON_DUTY') { lostDuty = true; decision = 'NOT_ON_DUTY'; } else if (r === 'TOUCHED') actions.touchedRunning = true;
  }

  if (job.mode === 'on' && ledger && !lostDuty && clock() - started < CLEANUP_BEFORE_MS) {
    try { summary = { ...(summary ?? { records: 0, refused: 0 }), closed: (await closeGreenLedgerGroups({ ledger, inMain: sweeper.inMainOf, now: clock(), deadline: until.read, clock })).closed }; }
    catch { /* cleanup is best effort; the ledger stays as it is */ }
  }
  // FABLE 11-19 L2: a PR binding ends on GitHub's facts only. The reconcile runs last in mode on, after the front's adopt, return or
  // touch, the front bind and the front batch, and only inside the round's budget (like the cleanup above; review B1): it never
  // delays anything on the train's path. It replaces ending the holder's bound PRs during the round.
  if (job.mode === 'on' && !lostDuty && clock() - started < CLEANUP_BEFORE_MS) {
    await reconcileLifecycle({ github, native, fx, openRows, deadline: until.read, clock, skip: treeUnchecked });
  }
  let progress = null;
  if (strict?.round && ['all', 'current'].includes(strict.round.scope) && strict.round.state === 'running') progress = sweepProgress({ identity: strict.identity, startedAt: strict.round.startedAt,
    nextPage: strict.round.nextPage, nextIndex: strict.round.nextIndex, revoked: strict.round.coverage.revoked, continuation: strict.continuation,
    advanced: strict.advanced, at: isoOf(clock()) });
  else if (['all', 'current'].includes(full.scope) && full.state === 'running' && !sinceOn(full)) progress = sweepProgress({ identity: { repo: job.repo, mainSha: full.mainSha,
    sourceManifestSha256: job.sourceManifestSha256, onSince: job.onSince }, scope: full.scope, startedAt: full.startedAt, nextPage: full.nextPage, nextIndex: full.nextIndex,
    revoked: full.revoked, continuation: scan?.token() ?? null, advanced: fullStateWritten && (scanWritten || full.nextPage !== before.full.nextPage || full.nextIndex !== before.full.nextIndex || full.revoked > before.full.revoked), at: isoOf(clock()) });
  // A long segment can outlive the GraphQL observation's 60-second freshness. Refresh only to authorize continuation
  // after real required all/current progress, with the same protected deadline (including credential acquisition/retries).
  if (progress?.advanced === true && typeof github.readRateBudget === 'function' && clock() < until.read - 1000) {
    try { await github.readRateBudget({ until: until.read }); budgetReadFailed = false; } catch { budgetReadFailed = true; }
  }
  const providerBudget = typeof github.rateBudget === 'function' ? github.rateBudget() : null;
  return facts({ onDuty: true, holders: duty.holders, mainSha, rules, rulesReason, appScans, front, revoke: targets.map(t => ({ headSha: t.headSha, checkRunId: t.checkRunId, reason: t.reason, own: t.own })),
    ledger: summary, decision, openFrontBatch, requestPause, frontBind: decision === 'TRAIN_TAKEOVER_SWEEP_PENDING' ? frontBind : null, landing: landingFacts,
    sweep: { ...sweepFacts({ kind: segment ? 'full-segment' : 'incremental', complete: strictReady || sweepComplete, revoked: revoked.length + (strict?.revoked.length ?? 0),
      unconfirmed: strictReady ? 0 : unconfirmed.length + leftover + (strict?.unconfirmed ?? 0),
      would: targets.length, full, sinceOn: fullSweepSinceOn, proofWritten, counter, started, clock, allPending: after.allPending }), strictCoverage: strictSummary,
      strictFrontReadiness: frontSummary,
      ...(providerBudget ? { providerBudget: budgetReadFailed ? { ...providerBudget, state: 'unknown', extraSlicesAllowed: false } : providerBudget } : {}),
      ...(progress ? { progress } : {}) } });
}

// allPending (generation 15): why rounds enumerate everything until one of scope 'all' completes (main rewritten, no main tip recorded), or null.
const sweepFacts = ({ kind, complete, revoked, unconfirmed, would, full = null, sinceOn = false, proofWritten = false, counter, started, clock, allPending = null }) => ({
  kind, complete, revoked, unconfirmed, wouldRevokeCount: would,
  fullSweep: { state: full?.state ?? 'none', startedAt: full?.startedAt ?? null, completedAt: full?.completedAt ?? null, sinceOn, reason: full?.reason ?? null,
    scope: full && full.state !== 'none' ? full.scope : null, scopeReason: full && full.state !== 'none' ? full.scopeReason : null, allPending },
  proofWritten, calls: counter.calls, ms: Math.max(0, clock() - started) });

// Choose the lowest-numbered eligible PR of the holder's uniquely projected
// Task/current generation. Several PRs of that Task are normal scheduling choices;
// contradictory Task/generation projections, unreadable data and deadline fail closed.
async function findFrontBind({ github, native, fx, job, holder, rows, claimScope, until, clock, readOnly = false,
  preferredHead = null, maxReads = FRONT_BIND_MAX_READS, preferLandable = false, landability }) {
  const matches = [], observed = [];
  for (const row of rows.filter(r => r?.state === 'open' && r.baseRef === 'main').slice(0, maxReads)) {
    if (clock() >= until) return null;
    let pull;
    try { pull = await github.readPullRequest(row.number, { until }); } catch { return null; }
    if (!eligibleBindingPull(pull, job.repo)) continue;
    let binding;
    try { binding = await projectPull({ native, fx, pull, job, claimScope, readOnly, until, clock }); } catch { return null; }
    if (clock() >= until) return null;
    if (binding.binding_status === 'conflict') return null;
    observed.push(binding);
    if (binding.binding_status === 'bound' && binding.claim.claim_id === holder.claimId) matches.push({ pull, binding });
  }
  const generations = new Set(matches.map(({ binding: b }) => JSON.stringify([b.task_id,b.claim.claim_id,b.claim.fence,b.claim.execution_epoch])));
  if (generations.size !== 1 || (holder.taskId && matches.some(({ binding: b }) => b.task_id !== holder.taskId))) return null;
  const first = matches[0].binding;
  if (observed.some(b => b.task_id === first.task_id && (!b.claim || b.binding_status === 'handover_pending'
    || b.claim.claim_id !== first.claim.claim_id || b.claim.fence !== first.claim.fence || b.claim.execution_epoch !== first.claim.execution_epoch))) return null;
  // The PR at the holder's CI head; none there (field 2026-11-13, #1087: its author pushed) -> the lowest PR, as with no CI head.
  const atHead = preferredHead === null ? [] : matches.filter(m => m.pull.head.sha === preferredHead);
  if (atHead.length > 1) return null;
  const ordered = [...atHead, ...matches.filter(m => !atHead.includes(m)).sort((a,b) => a.pull.number - b.pull.number)];
  let p = ordered[0]?.pull ?? null;
  // Field 2026-11-15 (#1121): of the holder's PRs, the first one GitHub can merge as it stands is the front (landable); only when none
  // can is the choice as before. The front never holds the slot for a PR that cannot land while another PR of the claim waits green.
  if (preferLandable) for (const m of ordered) {
    if (clock() >= until) break;
    if (await landable(github, m.pull, null, landability)) { p = m.pull; break; }
  }
  if (!p || !Number.isSafeInteger(p.number) || p.state !== 'open' || p.draft !== false || p.base?.ref !== 'main' || p.head?.repo?.full_name !== job.repo
    || !SHA.test(p.head?.sha ?? '')) return null;
  return { pr: p.number, headSha: p.head.sha, claimId: holder.claimId };
}

// Use the main rules already read this round and the shared required-check evaluator (names, App pins, latest rerun).
// Optional failures cannot rotate two waiting claims forever (#1142/#1143). If the required list cannot be qualified,
// keep the old all-Actions-failures predicate and record why in rulesReason; never relax that fallback.
// As before, an unreadable check inventory does not change the scheduling choice. This is never merge authorization.
const ACTIONS_APP_ID = 15368;
const FAILED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);
// excuse (A3, Fable 11-20): a failed required check the train does not call real yet (train-facts.mjs#requiredFailureExcused).
async function landable(github, pull, listed = null, { rules = null, appId = APP_ID, onFallback = () => {}, excuse = () => false } = {}) {
  if (pull.auto_merge == null) return false;
  if (listed === null) try { listed = await github.readChecks(pull.head.sha); } catch { return true; }
  if (listed?.complete !== true || !Array.isArray(listed.checks)) return true;
  if (rules !== null) {
    try { return requiredCheckFailure(rules, listed, pull.head.sha, appId).filter(context => !excuse(context)).length === 0; }
    catch (e) { onFallback(e?.code === RULESET_UNREADABLE ? RULESET_UNREADABLE : REQUIRED_CHECKS_UNREADABLE); }
  } else onFallback(RULESET_UNREADABLE);
  const latest = new Map();
  for (const c of listed.checks) if (c?.app?.id === ACTIONS_APP_ID && c.head_sha === pull.head.sha && Number.isSafeInteger(c.id)
    && !(latest.get(c.name)?.id > c.id)) latest.set(c.name, c);
  return ![...latest.values()].some(c => c.status === 'completed' && FAILED_CONCLUSIONS.has(c.conclusion));
}

// FABLE 11-19 L2: the PR's real lifecycle on GitHub is the only source of a binding's end. Native says which of this repository's PR
// bindings it still holds open (tracked); every PR GitHub lists open now is left out (the round's own open list when it is shorter
// than a page, so complete; otherwise every page), at most LIFECYCLE_MAX_READS of the rest are read (highest number first) and what
// GitHub says goes back in one report: merged with its merge commit, or closed (merged false and no merged_at; anything else is no
// fact this round). An open PR is never reported. Steady state: one RPC and no extra GitHub read. Bounded (review B1): every read
// carries the round's deadline and the clock is checked before each; at the deadline it stops and reports what it already has.
// Auxiliary: a port without the report, an RPC that is not deployed, a failed read or an unreadable reply only means less or no
// reconcile this round; it never pauses the train, touches admission or decides duty.
export const LIFECYCLE_MAX_READS = 25;
const OPEN_PAGE = 100, OPEN_MAX_PAGES = 30;
// skip: a PR this round must not report (review 4 medium 1: the front merged whose tree check waits for readable checks).
async function reconcileLifecycle({ github, native, fx, openRows = null, deadline, clock, skip = null }) {
  if (typeof native?.lifecycleReport !== 'function') return;
  const time = () => clock() < deadline - 1000;
  let tracked;
  try {
    const asked = await native.lifecycleReport({ prs: [] });
    if (asked?.onDuty !== true || !Array.isArray(asked.tracked) || !asked.tracked.every(n => Number.isSafeInteger(n) && n > 0)) return;
    tracked = asked.tracked;
  } catch { return; }
  if (!tracked.length) return;
  const open = new Set();
  if (Array.isArray(openRows) && openRows.length < KEEPALIVE_MAX_PRS) for (const p of openRows) open.add(p?.number);
  else {
    try {
      for (let page = 1; page <= OPEN_MAX_PAGES; page++) {
        if (!time()) return;
        const pulls = (await github.readPullsPage({ state: 'open', sort: 'created', direction: 'desc', page, perPage: OPEN_PAGE, until: deadline }))?.pulls;
        if (!Array.isArray(pulls)) return;
        for (const p of pulls) open.add(p?.number);
        if (pulls.length < OPEN_PAGE) break;
      }
    } catch { return; }
  }
  const facts = [];
  for (const n of [...new Set(tracked)].filter(n => !open.has(n) && n !== skip).sort((a, b) => b - a).slice(0, LIFECYCLE_MAX_READS)) {
    if (!time()) break;
    let pull;
    try { pull = await github.readPullRequest(n, { until: deadline }); } catch { continue; }
    if (pull?.number !== n || pull.state !== 'closed') continue;
    if (pull.merged === true) { if (SHA.test(pull.merge_commit_sha ?? '')) facts.push({ pr: n, state: 'merged', mergeSha: pull.merge_commit_sha }); }
    else if (pull.merged === false && pull.merged_at == null) facts.push({ pr: n, state: 'closed', mergeSha: null });
  }
  if (facts.length) await reportLifecycle(native, fx, facts);
}
// One lifecycle report write -> whether Native took it. A lost reply may follow a commit: counted, and the next round asks again.
async function reportLifecycle(native, fx, prs) {
  if (typeof native?.lifecycleReport !== 'function') return false;
  fx.n++;
  try {
    const r = await native.lifecycleReport({ prs });
    if (r?.onDuty !== true) { fx.n--; return false; }
    return true;
  } catch { return false; }
}

async function selectProjectedHolder({ holder, ...ports }) {
  if (!Array.isArray(holder.prs) || !holder.prs.length || typeof holder.taskId !== 'string') return null;
  const activeHead = ['running','green'].includes(holder.ciState) && SHA.test(holder.ciHeadSha ?? '') ? holder.ciHeadSha : null;
  const selected = await findFrontBind({ ...ports, holder, rows: holder.prs.map(number => ({ number, state: 'open', baseRef: 'main' })),
    readOnly: true, preferredHead: activeHead, maxReads: 50, preferLandable: true });
  return selected ? { ...holder, pr: selected.pr, boundPr: `${ports.job.repo}#${selected.pr}` } : null;
}

function eligibleBindingPull(pull, repository) {
  return Number.isSafeInteger(pull?.number) && pull.number > 0 && pull.state === 'open' && pull.draft === false
    && pull.base?.ref === 'main' && pull.head?.repo?.full_name === repository
    && SHA.test(pull.head?.sha ?? '') && SHA.test(pull.base?.sha ?? '');
}

async function projectPull({ native, fx, pull, job, claimScope, readOnly = false, until = null, clock = Date.now }) {
  if (typeof claimScope !== 'string' || typeof native?.resolvePRBinding !== 'function') fail('TRAIN_PR_BINDING_UNAVAILABLE');
  // Like the other Native writes: a lost reply may follow an atomic commit.
  // Only a validated response explicitly saying no write can clear the count.
  if (!readOnly) fx.n++;
  const binding = await native.resolvePRBinding({ scope: claimScope, repository: job.repo, prNumber: pull.number,
    headSha: pull.head.sha, baseSha: pull.base.sha, targetBranch: pull.base.ref, ...(readOnly ? { readOnly: true } : {}) },
  until === null ? undefined : { signal: AbortSignal.timeout(Math.max(1, Math.min(5000, until-clock()))) });
  if (!readOnly && binding.auto_bound === false) fx.n--;
  return binding;
}

// No role (review R2 M3): the front is unknown here (holders answered admission_binding_required), so a green that may be the
// front's legitimate one stays for the role holder's sweep (§41.6a "由 Y 的接班清扫撤掉"). Revoked: this node's own ledgered
// greens not in main that cannot be the front's green, either because their T (the ledger's baseSha) is not main's tip, or
// because the green's head is not the current head of its PR, open (read now; a PR that cannot be read keeps its green).
async function revokeOwnOnly({ github, ledger, appId, clock, sleep, started, until, fx, sweepStore, job }) {
  const out = { mainSha: null, targets: [], revoked: 0, unconfirmed: 0, summary: null };
  try {
    const { entries, refused } = await ledger.list();
    out.summary = { records: entries.length, refused: refused.length };
    const own = ledgerGreens(entries);
    const prior = await sweepStore.readPendingRevocations();
    if (prior && prior.repo !== job.repo) return out;
    out.targets = (prior?.targets ?? []).filter(t => t.own);
    if (!own.size && !out.targets.length) return out;
    out.mainSha = (await github.readBranchHead('main')).sha;
    const sweeper = createSweeper({ github, appId, mainSha: out.mainSha, clock, until: started + SWEEP_BUDGET_MS });
    const candidates = (await sweeper.judge([...new Set([...own.values()].map(e => e.headSha))], { front: null, own })).filter(t => t.own);
    const heads = new Map();
    for (const t of candidates) {
      const entry = own.get(t.checkRunId);
      if (out.targets.some(p => p.checkRunId === t.checkRunId)) continue;
      if (entry?.baseSha !== out.mainSha) { out.targets.push(t); continue; }
      if (!heads.has(entry.pr)) {
        let current = null;
        try { const p = await github.readPullRequest(entry.pr); current = p?.state === 'open' && SHA.test(p.head?.sha ?? '') ? p.head.sha : 'closed'; } catch { current = null; }
        heads.set(entry.pr, current);
      }
      const current = heads.get(entry.pr);
      if (current !== null && current !== t.headSha) out.targets.push(t);
    }
    const r = await revokeGreens({ github, targets: out.targets.slice(0, MAX_REVOKES_PER_RUN), appId, mainSha: out.mainSha, ledger, own, clock, sleep,
      writeUntil: until.write, readUntil: until.read, pendingStore: sweepStore, pendingJob: job });
    out.revoked = r.revoked.length; out.unconfirmed = r.unconfirmed.length + (r.pendingStateFailed ? 1 : 0) + Math.max(0, out.targets.length - MAX_REVOKES_PER_RUN); fx.n += r.sideEffects;
  } catch { /* nothing more without a readable ledger and main */ }
  return out;
}

// Task e30b5a36: did the last stage-10 round count a full-sweep segment? Its proof (the newest) and the newest full-sweep record are
// of one run, and that record's calls grew over the record before it of the same round. Anything unreadable: no.
async function lastRoundSwept({ sweepStore, mode, lastProof, lastFull }) {
  if (!lastProof || !lastFull || lastProof.runId !== lastFull.runId || typeof sweepStore?.read !== 'function') return false;
  try {
    const [newest, older = null] = await sweepStore.read(`full-${mode}`, 2);
    if (newest?.runId !== lastFull.runId || newest.writtenAt !== lastFull.writtenAt) return false;
    return newest.full.calls > (older && older.full.startedAt === newest.full.startedAt ? older.full.calls : 0);
  } catch { return false; }
}

// Generation 23 (PR #1032, DESIGN §62.8): how many stage-10 rounds (their proofs, newest first) came after the newest round that counted a
// full-sweep segment: 0 when the last round counted one. That round is the newest full-sweep record's run (this run's starting record),
// when its calls grew over the record before it in the same round. Not found among the newest proofs, nothing counted, a torn record or
// anything unreadable: Infinity (no skip).
async function roundsSinceSegment({ sweepStore, mode, lastFull }) {
  if (!lastFull || typeof sweepStore?.read !== 'function') return Infinity;
  try {
    const [newest, older = null] = await sweepStore.read(`full-${mode}`, 2);
    if (newest?.runId !== lastFull.runId || newest.writtenAt !== lastFull.writtenAt
      || !(newest.full.calls > (older && older.full.startedAt === newest.full.startedAt ? older.full.calls : 0))) return Infinity;
    const proofs = await sweepStore.read('proof', MAX_SKIPS_BEFORE_SKIP + 1);
    const i = proofs.findIndex(p => p.runId === newest.runId);
    return i < 0 || sweepStore.refused !== 0 ? Infinity : i;
  } catch { return Infinity; }
}

// bc982192 parked-front (FABLE-parked-front-vs-frontfailed-20261123 §1 item 1): the one definition of "this head's front batch is still
// running", stage 10's view of what the resident holds (frontBatchPlan and renewFrontSlot both read it): this node's newest front batch of
// this head (last), not reported ended by the executor (the job's frontOutcome names it, whatever its frontFailed) nor bisected by stage
// 10 (the landing state's handled names its S), of this claim, while Native's CI clock runs on this head and the merge slot has not run
// out. It never compares S with GitHub's test merge of the front alone: a batch of several members never equals it, so every round
// opened a new S. Whether the batch's content still holds is stage 8's to find (a member changed: TRAIN_BATCH_CHANGED; S gone:
// TRAIN_TEST_COMMIT_GONE); that ends the batch, and the executor reports the end.
// A report names the batch by PR, head and S only (FABLE-parked-front-attempt2-number-20261123 §2.2 A): never by its front number. The
// executor's own attempt 2 of this batch reports number 2 where stage 10 recorded 1, so comparing numbers counted it running until the
// running clock. An S opened twice (stage 10's number 2 of the same S) is told apart by the executor: it drops a report that a batch of
// this head only ended once it takes the head's next front batch (executor.mjs#enqueueFront), so a report of S never ends a later batch.
function liveFrontBatch({ job, holder, front, last, clock, handled = null }) {
  if (!last || !holder || !front) return false;
  const reported = job.frontPr === last.pr && job.frontHeadSha === last.headSha && job.frontTestSha === last.testSha;
  return !reported && !(handled ?? []).includes(last.testSha) && last.claimId === holder.claimId
    && holder.ciState === 'running' && holder.ciHeadSha === front.headSha && Date.parse(holder.mergeSlotUntil) > clock();
}

// openFront's checks before any write (pure; also stage 10's forecast before the sweeps, task e30b5a36): the refusal, or null.
// handled: the landing state's bisected batches (null before it is read: the forecast).
function frontBatchPlan({ job, holder, front, mainSha, previous, keptAlive, clock, used = previous.length, handled = null }) {
  const last = previous[0] ?? null;
  if (liveFrontBatch({ job, holder, front, last, clock, handled }) && last.baseSha === mainSha) return { refusal: 'TRAIN_FRONT_BATCH_RUNNING', running: last };
  if (used >= MAX_FRONT_BATCHES_PER_HEAD) return { refusal: 'TRAIN_FRONT_ATTEMPTS_USED' };
  // Without the claim's kept-alive lease (keepalive failed or did not name it; review R2 minor 3) the lease bound is the
  // read-back after touch running (openFront): a merge-slot clock never runs past the claim lease (§41.4 "现状").
  const since = normal(holder.since ?? holder.takenAt), expires = normal(keptAlive.find(k => k.claimId === holder.claimId)?.expiresAt);
  const need = job.frontBatchBudgetMs + STAGE8_ATTEMPT_MS + STAGE_MARGIN_MS;
  const left = now => Math.min(now + RUNNING_CLOCK_MS, Date.parse(since) + job.slotHardCapMinutes * 60_000, expires ? Date.parse(expires) : Infinity) - now;
  if (!since || !(left(clock()) >= need)) {
    // turnShort (Fable 2026-11-19): the hard cap is why (not the claim lease, not an unreadable since), and a new turn fits the batch
    // (the cap and Native's running clock each leave it its need). Stage 10 then ends the turn (merge_queue_yield turn_short).
    const capLeft = since ? Date.parse(since) + job.slotHardCapMinutes * 60_000 - clock() : NaN;
    const turnShort = capLeft < need && job.slotHardCapMinutes * 60_000 >= need && RUNNING_CLOCK_MS >= need;
    return { refusal: 'TRAIN_FRONT_BUDGET_SHORT', ...(turnShort ? { turnShort: true } : {}) };
  }
  return { refusal: null, since, need };
}

// §41.4 hard cap: open the front batch only with time for it, after touch running and a read-back of the moved clock.
// The batch this node already opened for (claim, T, S) that is still running (the holder's CI clock runs on H; its S
// not reported finished by the executor's frontOutcome) is not opened again (review R2 M1): this run refreshed the proof for
// its stage 8, no attempt is counted and no second openFrontBatch reaches the executor (liveFrontBatch, the one definition). Since
// R3 batch 2 the executor reports every final end of an attempt that has no automatic attempt 2 (frontFailed says whether the PR
// itself failed; bc982192 parked-front: also an S dropped from the run queue, a restart close, a refusal). Residual: an end it never
// got to report (a HALT) counts as running until the holder's running clock or slot ends.
async function openFront({ job, github, native, claimScope, until, sweepStore, holder, front, mainSha, keptAlive, clock, actions, fx, pushing = null, compare = null }) {
  const no = decision => ({ decision, openFrontBatch: null });
  let previous, used;
  try {
    previous = await sweepStore.frontBatches({ pr: holder.pr, headSha: front.headSha });
    // ADR 0018 §3: in push mode a batch of several members that failed does not use up one of the front's own attempts (bisection would
    // otherwise end the front before its own test alone).
    used = previous.length;
    if (pushing) { used = 0; for (const r of previous) { const b = await sweepStore.landingBatchByTest(r.testSha); if (!b || b.members.length === 1) used++; } }
  } catch { return no('TRAIN_SWEEP_INCOMPLETE'); }
  const { refusal, need, running, turnShort = false } = frontBatchPlan({ job, holder, front, mainSha, previous, keptAlive, clock, used, handled: pushing?.state?.handled ?? null });
  if (running && normal(running.since) !== normal(holder.takenAt)) {
    // #1144: Native may reset takenAt after the certificate was written. The current round has freshly
    // proved this holder; reanchor the original tested S, never substitute a regenerated S with the same tree.
    // Re-read after all keepalive/touch side effects. A racing tenure is retried next round, never guessed.
    try {
      const again = await native.holders();
      let h = again.onDuty && again.holders.length === 1 ? again.holders[0] : null;
      if (h?.boundPrs?.length > 1) h = await selectProjectedHolder({ github, native, fx, job, holder: h, claimScope, until, clock });
      const currentSince = normal(holder.takenAt);
      if (!currentSince || !h || h.claimId !== running.claimId || h.pr !== running.pr || normal(h.takenAt) !== currentSince
        || h.ciState !== 'running' || h.ciHeadSha !== running.headSha || !(Date.parse(h.mergeSlotUntil) > clock())
        || Date.parse(currentSince) > clock()) return no('TRAIN_FRONT_BUDGET_SHORT');
      await sweepStore.appendFrontBatch({ ...running, writtenAt: isoOf(clock()), runId: job.runId, since: currentSince });
    } catch { return no('TRAIN_FRONT_BUDGET_SHORT'); }
  }
  // Fable 11-21 open points §1 (one invariant): on route push the running front batch's S is on whimwren-train/staging with a landing-batch
  // record. A batch opened while the composition was only a rehearsal (the current path or park: a failed composition is swallowed, the
  // batch runs on GitHub's test merge) has neither, and once main's rules route push stage 8 would wait for Actions checks S never gets.
  // Stage 10 attaches it this round: whimwren-train/staging pointed at S, then a landing-batch record of the front alone (T, S and S's tree
  // of the running batch; the record present means attached). A failure leaves the round TRAIN_FRONT_BATCH_RUNNING and the next round
  // tries again: no new batch, no attempt counted, no suite run again. The current path and park attach nothing.
  if (refusal === 'TRAIN_FRONT_BATCH_RUNNING' && pushing && !pushing.rehearsalOnly && running) {
    try {
      if (!(await sweepStore.landingBatchByTest(running.testSha))) {
        // B7-2：协议 1 的暂存写入也落在新前缀 whimwren-train/ 下（读侧新旧都认）。
        fx.n++; await pushing.landing.pointRef(STAGING_REF, running.testSha);
        await sweepStore.appendLandingBatch({ writtenAt: isoOf(clock()), runId: job.runId, frontPr: running.pr, frontHeadSha: running.headSha,
          baseSha: running.baseSha, testSha: running.testSha, testTree: running.testTree, attempt: running.attempt,
          members: [{ pr: running.pr, headSha: running.headSha, claimId: running.claimId }] });
      }
    } catch { /* not attached this round: the next round tries again */ }
  }
  if (refusal) return { ...no(refusal), turnShort };
  let composed = null;
  if (pushing) {
    composed = await composeBatch({ ...pushing, job, holder, front, mainSha, fx });
    // Off push (the current path), S on whimwren-train/staging is the rehearsal only: a composition that fails never holds the front batch
    // back (an auxiliary step is never on the path to merging); the batch opens on GitHub's test merge as without push.
    if (composed.refusal && pushing.rehearsalOnly) composed = null;
    else if (composed.refusal) return no(composed.refusal);
  }
  let touched;
  try { fx.n++; fx.slotTouched = true; touched = await native.touch({ pr: holder.pr, headSha: front.headSha, ciState: 'running', hardCapMinutes: job.slotHardCapMinutes }); }
  catch { return no('TRAIN_FRONT_BUDGET_SHORT'); }
  if (!touched.onDuty) { fx.n--; return no('NOT_ON_DUTY'); }
  if (touched.touched !== true) return no('TRAIN_FRONT_BUDGET_SHORT');
  actions.touchedRunning = true;
  let again;
  try { again = await native.holders(); } catch { return no('TRAIN_FRONT_BUDGET_SHORT'); }
  let h = again.onDuty && again.holders.length === 1 ? again.holders[0] : null;
  if (h?.boundPrs?.length > 1) h = await selectProjectedHolder({ github, native, fx, job, holder: h, claimScope, until, clock });
  if (!h || h.claimId !== holder.claimId || h.pr !== holder.pr || !(Date.parse(h.mergeSlotUntil) > Date.parse(holder.mergeSlotUntil))
    || !(Date.parse(h.mergeSlotUntil) - clock() >= need)) return no('TRAIN_FRONT_BUDGET_SHORT');
  const currentSince = normal(h.takenAt);
  if (!currentSince || Date.parse(currentSince) > clock()
    || Date.parse(currentSince) + job.slotHardCapMinutes * 60_000 - clock() < need) return no('TRAIN_FRONT_BUDGET_SHORT');
  const batch = { pr: holder.pr, headSha: front.headSha, baseSha: mainSha, testSha: composed?.testSha ?? front.testMerge.sha, testTree: composed?.testTree ?? front.testMerge.tree,
    claimId: holder.claimId, since: currentSince, attempt: Math.min(used, MAX_FRONT_BATCHES_PER_HEAD - 1) + 1 };
  if (composed) {
    try {
      await sweepStore.appendLandingBatch({ writtenAt: isoOf(clock()), runId: job.runId, frontPr: batch.pr, frontHeadSha: batch.headSha, baseSha: batch.baseSha,
        testSha: batch.testSha, testTree: batch.testTree, attempt: batch.attempt, members: composed.members });
      if (composed.suspect !== composed.stateSuspect) await sweepStore.writeLandingState({ writtenAt: isoOf(clock()), runId: job.runId, ...composed.state, suspect: composed.suspect });
    } catch { return no('TRAIN_FRONT_BUDGET_SHORT'); }
  }
  // the attempt is counted before the executor sees the batch; a record that cannot be written opens nothing
  try { await sweepStore.appendFrontBatch({ writtenAt: isoOf(clock()), runId: job.runId, ...batch }); } catch { return no('TRAIN_FRONT_BUDGET_SHORT'); }
  // ADR 0019: a batch of several members names them, in merge order (the front first), so the resident can write the descriptor /4 the
  // bundle and the workspace preparation check the chain against. One member: the batch exactly as before (descriptor /3).
  const members = composed && composed.members.length > 1 ? composed.members.map(m => ({ pr: m.pr, headSha: m.headSha })) : null;
  // Rule 41ab823a (resident DESIGN §75): a front of one member also names H's own tree, read here from GitHub. When it equals S's tree the
  // scans would read exactly what an ordinary batch of (H, T) already scanned, and the resident reuses that batch's results instead of
  // scanning again. A read that fails or does not fit names nothing (the front batch scans as before); it is never a refusal.
  let headTree = null;
  if (!members) try { const c = await github.readGitCommit(front.headSha); if (c?.sha === front.headSha && SHA.test(c.tree ?? '')) headTree = c.tree; } catch { headTree = null; }
  // The review ruling (B2): that T is in H is this run's own compare of exactly (T, H) (read above for frontPullFacts), for a front of one
  // member; stage 1 then reads nothing for the reuse. A compare of other ends, or one that says H lacks part of T, names nothing.
  const baseInHead = !members && compare?.baseSha === batch.baseSha && compare?.headSha === batch.headSha && compare.behindBy === 0
    && ['ahead', 'identical'].includes(compare.status);
  return { decision: 'OPEN_FRONT_BATCH', openFrontBatch: { ...batch, ...(members ? { members } : {}), ...(headTree ? { headTree } : {}), ...(baseInHead ? { baseInHead: true } : {}) } };
}

// The PR's merge-admission layer is protected: its changed paths by the held policy (layerOfPaths), and a read that fails counts as protected.
async function protectedPull({ github, job, layerOfPaths, pr, headSha, baseSha }) {
  try { return layerOfPaths((await github.readChangedPaths({ repo: job.repo, pr, headSha, baseSha })).paths) === 'protected'; } catch { return true; }
}

// ADR 0018 §3 riders: open PRs into main (not the front), not drafts, from this repository, with GitHub auto-merge on (the author's will to
// merge; D6 2026-11-19 §1 item 7), whose Native binding names a current claim of this install and whose current head carries App 5368905's
// newest whimwren-work-admission success (stage 1 admitted it, Native bound the claim), and whose changes are not protected-layer (D6 §1
// item 8: a protected change lands only alone, under its own Grant for its exact head); in PR-number order, at most `want`. A read that
// fails ends the search (fewer riders, never a guess); a layer that cannot be read only leaves that PR out. bc982192: a head with a
// failed required check of main's rules is left out too (the front's own test, landable: one rider that cannot pass never sinks a batch).
export const RIDER_MAX_READS = 10;
async function findRiders({ github, native, fx, job, rows, claimScope, holder, want, layerOfPaths, landability = null }) {
  const out = [];
  if (want <= 0) return out;
  const open = rows.filter(r => r?.state === 'open' && r.baseRef === 'main' && r.number !== holder.pr).sort((a, b) => a.number - b.number).slice(0, RIDER_MAX_READS);
  for (const row of open) {
    if (out.length >= want) break;
    try {
      const pull = await github.readPullRequest(row.number);
      if (!eligibleBindingPull(pull, job.repo) || pull.auto_merge == null) continue;
      const binding = await projectPull({ native, fx, pull, job, claimScope });
      if (binding.binding_status === 'conflict') fail('TRAIN_PR_BINDING_CONFLICT');
      if (binding.binding_status !== 'bound' || binding.claim.claim_id === holder.claimId) continue;
      const listed = await github.readChecks(pull.head.sha);
      const admitted = (listed?.checks ?? []).filter(c => c?.app?.id === APP_ID && c.name === 'whimwren-work-admission' && c.head_sha === pull.head.sha)
        .sort((a, b) => b.id - a.id)[0];
      if (admitted?.status !== 'completed' || admitted.conclusion !== 'success') continue;
      if (!(await landable(github, pull, listed, landability ?? {}))) continue;
      if (await protectedPull({ github, job, layerOfPaths, pr: pull.number, headSha: pull.head.sha, baseSha: pull.base.sha })) continue;
      out.push({ pr: pull.number, headSha: pull.head.sha, claimId: binding.claim.claim_id });
    } catch (error) { if (error?.code === 'TRAIN_PR_BINDING_CONFLICT') throw error; break; }
  }
  return out;
}

// ADR 0018 §3: the members, S and S's tree of the batch push opens, with the landing port's writes (counted). One member: GitHub's test merge.
// Several: whimwren-train/staging.tmp forced to T, each member merged in (a conflict or a head already in T leaves that member out), the
// chain read back. Either way whimwren-train/staging is forced to S (the CI trigger for the required checks other Apps produce on S).
async function composeBatch({ github, native, landing, max, rows, claimScope, state, job, holder, front, mainSha, fx, layerOfPaths, frontBaseSha, landability = null }) {
  // D6 §8.4 (b): the landing state could not be read while this node has landing batches (adoptLanded): its own decision, not a sweep's.
  if (!state) return { refusal: 'TRAIN_LANDING_STATE_UNREADABLE' };
  const frontMember = { pr: holder.pr, headSha: front.headSha, claimId: holder.claimId };
  // D6 §1 item 8: a protected-layer front (or one whose layer cannot be read) takes no riders.
  const alone = max <= 1 || front.protectedLayer === true
    || await protectedPull({ github, job, layerOfPaths, pr: holder.pr, headSha: front.headSha, baseSha: frontBaseSha });
  const candidates = alone ? [] : await findRiders({ github, native, fx, job, rows, claimScope, holder, want: max - 1, layerOfPaths, landability });
  const picked = pickMembers({ front: frontMember, candidates, bad: state.bad, suspect: state.suspect, max });
  let members = picked.members, testSha = front.testMerge?.sha ?? null, testTree = front.testMerge?.tree ?? null;
  try {
    if (members.length > 1) {
      fx.n++; await landing.pointRef(STAGING_TMP_REF, mainSha);
      const kept = [], steps = [];
      for (const m of members) {
        fx.n++;
        const r = await landing.mergeIntoTmp(m.headSha, `Merge train batch: #${m.pr} (${m.headSha.slice(0, 12)})`);
        if (r.status === 201) { kept.push(m); steps.push(r.sha); testSha = r.sha; } else if (m === members[0]) return { refusal: 'FRONT_NEEDS_MAIN_MERGE' };
      }
      members = kept;
      if (members.length === 1) { testSha = front.testMerge?.sha ?? null; testTree = front.testMerge?.tree ?? null; }
      else {
        // ADR 0019 (review 3): every step of the chain must be the commit this run's own merge returned (S1 on T, S2 on S1, ...).
        const chain = await readBatchChain({ readGitCommit: s => github.readGitCommit(s), baseSha: mainSha, heads: members.map(m => m.headSha), testSha, steps });
        if (!chain.ok) return { refusal: 'FRONT_TEST_MERGE_NOT_READY' };
        testTree = chain.tree;
      }
    }
    if (!SHA.test(testSha ?? '') || !SHA.test(testTree ?? '')) return { refusal: 'FRONT_TEST_MERGE_NOT_READY' };
    fx.n++; await landing.pointRef(STAGING_REF, testSha);
  } catch { return { refusal: 'FRONT_TEST_MERGE_NOT_READY' }; }
  return { members, testSha, testTree, suspect: picked.suspect, stateSuspect: state.suspect, state };
}

// Stage 10 v2 receives an ordered, leased batch from Native. A failed merge leaves the batch
// unsealed so the batch scheduler can decide how to split or retry it.
export async function composeTrainV2Batch({ batch, github, landing, native, clock = Date.now }) {
  const { batchId, generation, baseSha, members, expiresAt } = batch;
  if (!validTrainMembers(members) || !SHA.test(baseSha ?? '') || !(Date.parse(expiresAt) > clock()))
    fail(TRAIN_FAILURE.LEASE_STALE.resident);
  if (await native.authorizeComposition(batch) !== true) fail(TRAIN_FAILURE.LEASE_STALE.resident);
  const steps = [];
  if (members.length === 1) {
    const [member] = members;
    const pull = await github.readPullRequest(member.pr);
    if (pull?.number !== member.pr || pull.state !== 'open' || pull.draft !== false
      || pull.head?.sha !== member.headSha || pull.base?.sha !== baseSha || pull.base.ref !== 'main'
      || !pull.base.repo?.full_name || pull.head.repo?.full_name !== pull.base.repo.full_name
      || !SHA.test(pull.merge_commit_sha ?? '')) fail('FRONT_TEST_MERGE_NOT_READY');
    steps.push(pull.merge_commit_sha);
  } else {
    const tmp = await landing.prepareBatchTmp({ batchId, generation, baseSha });
    // Reuse needs the sealed record or a new composition generation. A temp ref from an
    // uncertain earlier run may already contain part of the chain.
    if (!tmp.acknowledged) fail(TRAIN_FAILURE.EFFECT_UNKNOWN.resident);
    for (const member of members) {
      if (!(Date.parse(expiresAt) > clock())) fail(TRAIN_FAILURE.LEASE_STALE.resident);
      const result = await landing.mergeIntoBatchTmp({ batchId, generation, headSha: member.headSha,
        message: `Merge train batch: #${member.pr} (${member.headSha.slice(0, 12)})` });
      if (result.status !== 201) fail('FRONT_TEST_MERGE_NOT_READY');
      steps.push(result.sha);
    }
  }
  const testSha = steps.at(-1);
  const chain = await readBatchChain({ readGitCommit: sha => github.readGitCommit(sha), baseSha, testSha,
    heads: members.map(m => m.headSha), steps });
  if (!chain.ok || !SHA.test(chain.tree ?? '')) fail('FRONT_TEST_MERGE_NOT_READY');
  return native.sealBatch({ batchId, generation, baseSha, testSha, testTree: chain.tree, members, steps });
}

// The grant to send a staging effect is consumed in Native. A reply lost after that point
// leaves the effect in read-back, including on a different node.
export async function stageTrainV2Batch({ batch, landing, native, clock = Date.now }) {
  const matches = intent => intent?.batchId === batch.batchId && intent.generation === batch.generation && intent.baseSha === batch.baseSha
    && intent.testSha === batch.testSha && validTrainMembers(intent.members) && digest(intent.members) === digest(batch.members)
    && intent.slotId === trainLandingSlotKey(batch.scope)
    && intent.effectId === trainEffectKey({ ...batch.scope, action: 'staging_publish',
      subject: [batch.batchId, batch.generation, intent.generationRefOid, batch.baseSha, batch.testSha] });
  let prepared = await native.prepareStaging(batch);
  if (!matches(prepared?.intent) || !['reserved', 'sent', 'unknown', 'settled'].includes(prepared.state))
    fail(TRAIN_FAILURE.LEASE_STALE.resident);
  prepared = await fixTrainMarker({ prepared, port: landing, fix: native.fixStagingMarker, transition: 'stage',
    field: 'stagedRefOid', clock });
  const { intent } = prepared;
  if (!matches(intent)) fail(TRAIN_FAILURE.LEASE_STALE.resident);
  const readRefs = () => landing.readTrainRefs();
  // Observe before burning the send grant. Seeing the same S under a different
  // marker is not evidence for this effect and cannot cause another push.
  let result = await publishTrainStaging({ intent, port: landing, readRefs, clock });
  if (prepared.state === 'reserved' && result.state === 'unknown' && result.refs?.stagingSha !== intent.testSha
    && result.refs?.stagingSha === intent.stagingBeforeOid && result.refs?.generationRefOid === intent.generationRefOid
    && Date.parse(intent.expiresAt) > clock() && await native.authorizeStagingSend(intent) === true)
    result = await publishTrainStaging({ intent, port: landing, readRefs, send: true, clock });
  if (result.state === 'staged') {
    let observed;
    try { observed = await native.readStagingRuns({ batch, intent }); } catch { /* leave the effect available for read-back */ }
    const runs = observed?.runs;
    const validRuns = Array.isArray(runs) && runs.length === 2 && new Set(runs.map(r => r?.platform)).size === 2
      && new Set(runs.map(r => r?.runId)).size === 2 && runs.every(r => Number.isSafeInteger(r?.runId) && r.runId > 0
        && ['linux', 'windows'].includes(r.platform) && r.testSha === intent.testSha && r.policyVersion === batch.policyVersion);
    const sorted = rows => [...rows].sort((a, b) => a.runId - b.runId).map(r => [r.runId, r.testSha, r.platform, r.policyVersion]);
    const boundRuns = validRuns && (prepared.runs == null || (Array.isArray(prepared.runs)
      && prepared.runs.every(r => r && typeof r === 'object') && digest(sorted(prepared.runs)) === digest(sorted(runs))));
    const settledRefs = boundRuns && observed.complete === true
      ? await publishTrainStaging({ intent, port: landing, readRefs, clock }) : null;
    result = settledRefs?.state === 'staged' ? { ...settledRefs, runs: sorted(runs).map(([runId, testSha, platform, policyVersion]) =>
      ({ runId, testSha, platform, policyVersion })) } : { state: 'unknown', reason: TRAIN_FAILURE.EFFECT_UNKNOWN.resident, refs: result };
  }
  const persisted = await native.reconcileStaging({ intent, result });
  return result.state === 'staged' ? persisted : result;
}

export async function reconcileTrainV2Landing({ work, github, landing, native }) {
  const { intent } = work;
  const ports = { intent, port: landing, readRefs: () => landing.readTrainRefs(),
    contains: (test, main) => trainMainContains(github, test, main) };
  // Native must authorize the exact invalidation and preserve the previously reserved marker.
  const result = !work.receipt && work.invalidate === true && await native.authorizeLandingInvalidation(intent) === true
    ? await invalidateTrainIntent(ports) : await reconcileTrainIntent({ ...ports, receipt: work.receipt });
  return native.reconcileLanding({ intent, result });
}

export async function adoptTrainReceipt({ receipt, native, readRefs, contains, readPull }) {
  const { intent } = receipt;
  const adopted = [];
  if (receipt.generationRefOid !== intent.landedRefOid || !SHA.test(receipt.mainSha ?? '')) return { complete: false, adopted };
  try {
    const refs = await readRefs();
    if (!SHA.test(refs?.mainSha ?? '') || (refs.mainSha !== intent.testSha && await contains(intent.testSha, refs.mainSha) !== true))
      return { complete: false, adopted };
  } catch { return { complete: false, adopted }; }
  if (!validTrainMembers(intent.members)) return { complete: false, adopted };
  const done = receipt.settledMembers ?? [];
  for (const member of [...intent.members.slice(1), intent.members[0]]) {
    if (done.some(m => digest(m) === digest(member))) continue;
    try {
      const observedHeadSha = (await readPull(member.pr))?.head?.sha;
      if (!SHA.test(observedHeadSha ?? '')) return { complete: false, adopted };
      const result = await native.adoptMember({ receiptId: receipt.receiptId, effectId: intent.effectId,
        batchId: intent.batchId, generation: intent.generation, testSha: intent.testSha, member, observedHeadSha });
      if (!result?.member || digest(result.member) !== digest(member) || !['adopted', 'claim_changed'].includes(result.state))
        return { complete: false, adopted };
      if (result.state === 'adopted') adopted.push(member.pr);
    } catch { return { complete: false, adopted }; }
  }
  return { complete: true, adopted };
}

// ADR 0018 §6: every batch of this node whose S main now contains, oldest first, not yet recorded as adopted: each member whose PR is still at
// the batch's head (merged, or open while GitHub has not marked it yet) is adopted with S, riders first and the front last. A batch is
// recorded as adopted once each member was answered (adopted, or moved on to another head); the bisection learns from it once.
async function adoptLanded({ github, native, sweepStore, mainSha, job, clock, fx }) {
  const out = { facts: null, adopted: [], lostDuty: false, state: null };
  let state, batches;
  try { state = await sweepStore.readLandingState(); batches = await sweepStore.landingBatches(20); }
  catch (error) {
    // D6 §8.4: the landing state only schedules (riders kept out, the bisection suspect, batches adopted or handled); main's safety is S's
    // checks and each member's own admission. (a) A state that cannot be read while this node has no landing batch at all loses nothing:
    // it is read as empty and a valid one is written this round, read back before anything uses it (the validator stays strict).
    // (b) Otherwise the refusal stays: TRAIN_LANDING_STATE_UNREADABLE in the facts and, at the front batch, as the decision.
    state = error?.code === 'TRAIN_LANDING_STATE_UNREADABLE' ? await resetLandingState({ sweepStore, job, clock }) : null;
    if (!state) { out.facts = { error: 'TRAIN_LANDING_STATE_UNREADABLE' }; return out; }
    batches = [];
  }
  const notMarkedMerged = [], landed = [];
  let changed = false;
  for (const b of [...batches].reverse()) {
    if (state.adopted.includes(b.testSha)) continue;
    let cmp;
    try { cmp = await github.readCompare(b.testSha, mainSha); } catch { continue; }
    if (!(cmp?.status === 'identical' || (cmp?.status === 'ahead' && cmp.behindBy === 0))) continue;
    let answered = true;
    for (const m of [...b.members.slice(1), b.members[0]]) {
      let pull;
      try { pull = await github.readPullRequest(m.pr); } catch { answered = false; continue; }
      if (pull?.head?.sha !== m.headSha || (pull.state !== 'open' && pull.merged !== true)) continue;
      if (pull.merged !== true) notMarkedMerged.push(m.pr);
      try {
        fx.n++;
        const a = await native.adopt({ pr: m.pr, mergeSha: b.testSha });
        if (!a.onDuty) { fx.n--; out.lostDuty = true; answered = false; break; }
        if (a.adopted) out.adopted.push(m.pr);
      } catch { answered = false; }
    }
    if (out.lostDuty) break;
    if (answered) {
      const next = bisectAfter({ suspect: state.suspect, members: b.members, landed: true });
      state = { ...state, suspect: next.suspect, bad: [...state.bad, ...next.bad], adopted: [...state.adopted, b.testSha] };
      landed.push({ testSha: b.testSha, members: b.members.map(m => m.pr) });
      changed = true;
    }
  }
  if (changed) {
    try { await sweepStore.writeLandingState({ writtenAt: isoOf(clock()), runId: job.runId, ...state }); } catch { out.facts = { error: 'TRAIN_LANDING_STATE_UNWRITTEN' }; }
  }
  out.state = state;
  out.facts = { ...(out.facts ?? {}), mainSha, landed, adopted: out.adopted, notMarkedMerged };
  return out;
}

// D6 §8.4 (a): no landing batch of this node (readable or not) -> an empty landing state written and read back, or null (refuse).
async function resetLandingState({ sweepStore, job, clock }) {
  try {
    if (await sweepStore.anyLandingBatch()) return null;
    await sweepStore.writeLandingState({ writtenAt: isoOf(clock()), runId: job.runId, bad: [], suspect: null, adopted: [], handled: [] });
    const again = await sweepStore.readLandingState();
    return again.bad.length === 0 && again.suspect === null && again.adopted.length === 0 && again.handled.length === 0 ? again : null;
  } catch { return null; }
}

// Generation 28 (resident ADR 0017, the 45-minute gap of ADR 0016): from the moment a claim becomes the queue head until stage 10's
// OPEN_FRONT_BATCH touch, nothing moved the merge slot, so a front that stage 10 could not open for a while (other batches held the
// executor, or rounds ended TRAIN_TAKEOVER_SWEEP_PENDING, TRAIN_FRONT_NOT_PROVEN, TRAIN_SWEEP_INCOMPLETE, ...) lost its slot when the
// 45 minutes ran out. One touch running ("CI is reporting on its PR", Native's 90-minute clock, still bounded by the hard cap counted
// from the slot's taking and by the claim lease) when all of these hold:
//   - exactly one holder, bound to a PR of this repository (Native's touch matches bound_pr; an unbound head is §62.4's binding);
//   - the PR is open and not merged, its head known, and no green on it (stage 8's 30-minute green clock is for the merge and a touch
//     running would replace it): front.green false, and Native's CI state is not green on this head;
//   - this node's newest front batch of this head and claim is not reported finished while Native's CI clock runs on this head (a
//     front batch running or parked at stage 8), or the front waits for its front batch (wouldDo OPEN_FRONT_BATCH) and the hard cap
//     still leaves that batch its budget (frontBatchPlan's need);
//   - less than SLOT_RENEW_BELOW_MS of the slot is left (and it is still live: a report never revives a lapsed slot), and the hard
//     cap leaves room past the current end (otherwise the touch could not move it);
//   - no other merge-slot write this round (openFront's touch running, touch failed): at most one touch a round.
// A front that is idle (draft, closed, conflicting, not containing main, green) is never renewed: it gives way when its time is up.
// -> 'TOUCHED', 'NOT_TOUCHED', 'NOT_ON_DUTY' or null (not applicable). A reply that cannot be read counts as a write (the next
// round reads the outcome).
async function renewFrontSlot({ job, native, sweepStore, holder, front, wouldDo, clock, fx, handled = null }) {
  if (!holder?.pr || !front || front.state !== 'open' || front.merged || !front.headSha || front.green) return null;
  if (holder.ciState === 'green' && holder.ciHeadSha === front.headSha) return null;
  const now = clock(), until = Date.parse(holder.mergeSlotUntil ?? '');
  if (!(until > now) || !(until - now < SLOT_RENEW_BELOW_MS)) return null;
  const since = Date.parse(normal(holder.since ?? holder.takenAt) ?? '');
  const capUntil = Number.isFinite(since) ? since + job.slotHardCapMinutes * 60_000 : Infinity;
  if (!(capUntil > until)) return null;
  // A front batch of this head and claim that is still running or parked (liveFrontBatch, the one definition).
  let batchLive = false;
  if (holder.ciState === 'running' && holder.ciHeadSha === front.headSha) {
    let last = null;
    try { last = (await sweepStore?.frontBatches({ pr: holder.pr, headSha: front.headSha }))?.[0] ?? null; } catch { last = null; }
    batchLive = liveFrontBatch({ job, holder, front, last, clock, handled });
  }
  // Waiting for the front batch counts only while the hard cap still leaves the batch its budget (frontBatchPlan's need): a front that
  // can no longer be opened under the cap (TRAIN_FRONT_BUDGET_SHORT for good) gives way instead of holding the slot to the cap.
  const waiting = wouldDo === 'OPEN_FRONT_BATCH' && capUntil - now >= job.frontBatchBudgetMs + STAGE8_ATTEMPT_MS + STAGE_MARGIN_MS;
  if (!batchLive && !waiting) return null;
  let t;
  try { fx.n++; fx.slotTouched = true; t = await native.touch({ pr: holder.pr, headSha: front.headSha, ciState: 'running', hardCapMinutes: job.slotHardCapMinutes }); }
  catch { return 'NOT_TOUCHED'; }
  if (!t.onDuty) { fx.n--; return 'NOT_ON_DUTY'; }
  return t.touched === true ? 'TOUCHED' : 'NOT_TOUCHED';
}

// Stage 10's batch effects over the shared ports (flat: createSharedTrainPorts): stage S, reconcile, and read S's required checks
// (executorAppId: the App main's rules are read as, as runSharedTrain's).
export function sharedBatchEffects({ flat, landing, github, executorAppId = APP_ID }) {
  return {
    stageBatch: flat.stageBatch,
    reconcileBatch: flat.reconcileBatch,
    // S 全绿的时刻：必需检查（与 exactTrainChecksDecision 同一张清单、同样认钉住的 App）各自最新一次都成功时取最晚的完成时刻；
    // 否则 NaN。
    async greenSince(batch) {
      const { rules } = await readMainRules(github, executorAppId);
      const inventory = await github.readChecks(batch.testSha);
      const required = rules.filter(r => r.type === 'required_status_checks').flatMap(r => r.parameters.required_status_checks)
        .filter(c => !TRAIN_ONLY_CHECKS.includes(c.context));
      const latest = required.map(c => runsOfRequired(inventory.checks, { context: c.context, pin: c.integration_id }, batch.testSha)
        .reduce((a, check) => (!a || check.id > a.id ? check : a), null));
      if (inventory.complete !== true || !latest.length || !latest.every(check => check?.status === 'completed' && check.conclusion === 'success'))
        return NaN;
      return Math.max(...latest.map(check => Date.parse(check.completed_at ?? '')));
    },
    // 块 B′（PLAN-train-f-leftovers-20261203 B）：每种不是 ready/failed 的结果都带出“为什么”：
    //   落地资格读不到（没有落地端口、本执行者不在班/停摆/源码或资格不符）：不是这批的事，换批也落不了地 → 抛带码错误，这一拍判红
    //     （与 stageBatch 的 TRAIN_STAGING_NOT_QUALIFIED 同一判定）；main 规则读不出该认哪个 App 的检查同样抛 TRAIN_LANDING_RULES_MISSING。
    //   这批的记录读不成这批（S 或暂存观察缺、登记的运行与批对不上）→ void TRAIN_CHAIN_MISMATCH，作废后重组。
    //   其余 pending 带 inFlight 或等待原因码（exactTrainChecksDecision）。成员 head 已变、PR 已关或转回草稿在读裁决之前
    //   由 observeSharedMember 带原因作废（PR_NOT_OPEN_OR_CHANGED）。
    async inspectBatch(batch) {
      if (!landing) fail('TRAIN_LANDING_PORT_MISSING');
      if (!await flat.atomicLandingQualified()) fail('TRAIN_LANDING_NOT_QUALIFIED');
      // 己″ PR-B §3: the checks verdict is read even when main has moved under the batch; red evidence on the old base still holds.
      // Only the ready (landing) path requires main to still equal the batch base (processSharedBatch checks it).
      if (!SHA.test(batch.testSha ?? '') || !SHA.test(batch.stagingObservation?.generationRefOid ?? ''))
        return { state: 'void', reason: 'TRAIN_CHAIN_MISMATCH' };
      const { rules } = await readMainRules(github, executorAppId);
      const inventory = await github.readChecks(batch.testSha);
      const verdict = await exactTrainChecksDecision({ rules, inventory, batch, github });
      if (verdict.reason === null) return { state: 'ready' };
      if (verdict.reason === TRAIN_LANDING_CHECK_FAILED) return { state: 'failed', testSha: batch.testSha,
        policyVersion: batch.policyVersion, terminal: verdict.evidence, evidenceDigest: digest(verdict.evidence) };
      if (verdict.reason === TRAIN_LANDING_RULES_MISSING || verdict.rulesUnusable === true) fail(TRAIN_LANDING_RULES_MISSING);
      if (verdict.mismatch === true) return { state: 'void', reason: 'TRAIN_CHAIN_MISMATCH' };
      const { inFlight, waiting, unsettled, inconclusive } = verdict;
      return { state: 'pending', ...(typeof inFlight === 'boolean' ? { inFlight } : { waiting }),
        ...(unsettled ? { unsettled } : {}), ...(inconclusive ? { inconclusive } : {}) };
    },
  };
}

// After runTrain (review R2 M5): once a write happened, a later failure (the held record's lease, the shadow-store write) ends
// UNCERTAIN with the true count, which writeOutcome turns into mayHavePublished true; never a clean BLOCKED with zero. With
// no write a failure is thrown as before (runEntry: BLOCKED). Retention never fails the run.
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
export async function settleTrain({ run, live, append, retain = async () => {} }) {
  const reasonOf = (e, fallback) => (SAFE_CODE.test(e?.code ?? '') ? e.code : fallback);
  let out;
  try { out = await run(); } catch (e) {
    if (Number.isSafeInteger(e?.sideEffects) && e.sideEffects > 0) return { status: 'UNCERTAIN', reason: reasonOf(e, 'TRAIN_FAILED_AFTER_WRITE'), sideEffects: e.sideEffects };
    throw e;
  }
  try { live(); await append(out.facts); } catch (e) {
    if (out.sideEffects > 0) return { status: 'UNCERTAIN', reason: reasonOf(e, 'TRAIN_FAILED_AFTER_WRITE'), sideEffects: out.sideEffects, train: out.facts };
    throw e;
  }
  try { await retain(); } catch { /* its own record and the observation log say what happened */ }
  return { status: TRAIN_FACTS_STATUS, sideEffects: out.sideEffects, train: out.facts };
}

export async function main(argv = process.argv.slice(2), output = process.stdout, { protectedTrainTransport, trainBatchEffects } = {}) {
  return runEntry({ argv, entryRole: 'train-maintenance', moduleUrl: import.meta.url, output, successStatuses: [TRAIN_FACTS_STATUS], protectedTrainTransport,
    body: async ({ inputs, held, live, sourceRoot, protectedTrainTransport: transport }) => {
    const started = Date.now();
    const job = validateTrainRun(inputs.jobs[0]);
    const { appKey, nativeToken, bindingId } = await controllerPrincipal(inputs.record);
    const log = observationLog(STATE_V2.trainShadow, job.id);
    const ports = controllerPorts({ record: inputs.record, appKey, nativeToken, bindingId, policyText: held.policyText, sourceRoot,
      live, log, protectedTrainTransport: transport, trainControl: true });
    const train = await trainPortsV2({ trainMode: job.mode, record: inputs.record, fetchImpl: ports.fetchImpl, nativeToken,
      github: ports.github, nativeCommand: ports.native.train === undefined ? undefined : ports.native.command, repositoryId: FIXED_APP.repositoryId,
      sourceManifestSha256: job.sourceManifestSha256, queueReturn: true });
    const native = Object.freeze({ ...train.slotNative, resolvePRBinding: (expected, options) => resolvePRTaskBinding({ ...expected,
      scope: inputs.record.config.scope, repository: inputs.record.config.repository, command: input => ports.native.command(input, options) }) });
    let ledger = null, sweepStore = null;
    if (!train.trainV2) {
      try { ledger = await GreenLedger.open(STATE_V2.greenLedger); } catch { /* listed as nothing; the facts say so */ }
      try { sweepStore = train.sweepStore ?? await TrainSweepStore.open(STATE_V2.trainSweep); } catch { /* no sweep state */ }
    }
    const publications = publicationHeads({ command: input => ports.native.command(input), scope: inputs.record.config.scope, repository: inputs.record.config.repository });
    // §41.4: the front's layer by the held merge-admission policy; a policy that does not load judges every path protected.
    const loaded = loadPolicy(held.policyText);
    const layerOfPaths = loaded.policy ? paths => layerOf(paths, loaded.policy) : () => 'protected';
    // ADR 0018: the stage file (stages 8 and 10) and, in push mode only, the landing port (the same App key, a contents-write token).
    const trainLanding = await readStageTrainLandingFact(inputs.dir);
    const landing = trainLanding.landing === 'push' && !trainLanding.unreadable ? createLandingPort({ repository: inputs.record.config.repository,
      repositoryId: FIXED_APP.repositoryId, appId: FIXED_APP.appId, installationId: FIXED_APP.installationId, privateKeyProvider: async () => appKey, fetchImpl: ports.fetchImpl }) : null;
    const scopedTransport = ports.native.train;
    const flat = scopedTransport?.scope && train.trainV2?.protocolVersion === TRAIN_PROTOCOL_VERSION
      ? createSharedTrainPorts({ transport: scopedTransport, config: inputs.record.config, github: ports.github, landing }) : null;
    const sharedAdmission = flat ? {
      evaluatePr: (candidate, packet, options) => ports.admission.evaluatePr(candidate, packet, { ...options,
        admissionCommand: input => flat.readAdmission(candidate, input) }),
    } : ports.admission;
    const batchEffects = scopedTransport && (trainBatchEffects?.({ github: ports.github, landing, transport: scopedTransport, job, live })
      ?? (flat && sharedBatchEffects({ flat, landing, github: ports.github })));
    const trainV2 = scopedTransport?.scope && train.trainV2?.protocolVersion === TRAIN_PROTOCOL_VERSION ? sharedTrainRuntime({ transport: scopedTransport, batchEffects, admission: sharedAdmission,
      github: ports.github, job, live }) : train.trainV2;
    return settleTrain({
      run: () => runTrain({ job, github: ports.github, native, ledger, sweepStore, publications, layerOfPaths, claimScope: inputs.record.config.scope,
        observeBindings: true, landing, trainLanding, trainV2, admission: batchEffects?.firstQueueAdmission ?? sharedAdmission, live, assertLive: live }),
      live,
      append: async facts => (await TrainShadowStore.open(STATE_V2.trainShadow)).append(job.runId, facts),
      // DESIGN §41.7: the state areas' retention and the outcome month segments, at most once a day, after the facts are
      // written and inside the stage window; it never fails the run (its pass record and the observation log say what it did).
      retain: () => stateRetention({ runId: job.runId, log, notAfter: started + TRAIN_STAGE_V2.runMilliseconds - 30_000 }) });
  } });
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
