// Check-publisher entry of Source v2 (stages 3, 5, 7), run by the generic helper as whimwren-control:
//   node one-shot-v2.mjs --run --stage <nonce> --config-sha256 <sha>
// One signed scanner result (copied by the resident from the spool into this stage's own input
// directory) -> one independently verified check publication (staged-check-publisher-v2.mjs).
// The protected observation reads the BATCH claim generation recorded by stage 1 (A-strict) through the
// read-only Native verify RPC; it never binds a PR or charges a meter (the full evaluator does that).
import path from 'node:path';
import { effectiveCiPrincipal } from '../src/resident-v2/ci-principal.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { canonical, digest } from '../src/proof.mjs';
import { subjectOfV2, validateJobV2, scanEffectKeyV2, sameClaimGeneration, claimGeneration, SCANNER_ROLES_V2 } from '../src/job-v2.mjs';
import { verifyResultV2 } from '../src/proof-v2.mjs';
import { readPublishedChecks } from '../src/published-on-github-v2.mjs';
import { EffectJournal, rolePublicationKey } from '../src/effect-journal.mjs';
import { readBatchClaim } from '../src/batch-claim-v2.mjs';
import { createStagedCheckPublisherV2 } from '../src/staged-check-publisher-v2.mjs';
import { runEntry, controllerPrincipal, controllerPorts, publicationControllerGithub, observationLog } from '../src/resident-v2/entry-runtime.mjs';
import { effectiveGuard, supportedNativeExecution } from '../src/admission-facts-v2.mjs';
import { serverAnswerCurrent, retainServerAnswerForFacts } from '../src/clock-skew.mjs';
import { STATE_V2 } from '../src/resident-v2/layout.mjs';

const REFS = ['sourceAcceptanceRef', 'hostQualificationRef', 'ownerAuthorizationRef', 'publisherQualificationRef', 'ciPrincipalQualificationRef'];
const stop = code => { throw Object.assign(new Error(code), { code }); };

// Pure verification of the whimwren_work_verify_v1 reply for the batch claim generation.
export function protectedFactsFromVerify({ job, batchClaim, body, status, config, accepted, bindingId, sentMono, nowMono }) {
  const claim = body?.claim;
  const failed = [];
  for (const [name, ok] of [['reply', status === 200 && body?.status === 'ok'], ['verdict', body?.verdict === 'ADMITTED'],
    ['execution_policy', supportedNativeExecution(body?.execution_policy, effectiveGuard(body?.execution_policy, claim?.lease_key_required))],
    ['handover_pending', claim?.execution_handover_pending === false], ['claim_status', claim?.status === 'ACTIVE'],
    ['claim_identity', claim?.claim_id === batchClaim.claimId && claim?.fence === batchClaim.fence && claim?.execution_epoch === batchClaim.epoch],
    ['context_key', claim?.context_key === config.scope],
    ['current_fence', body?.current_fence === batchClaim.fence && body?.execution_epoch === batchClaim.epoch],
    ['changed_paths', Array.isArray(body?.paths_outside_write_set) && body.paths_outside_write_set.length === 0]]) if (!ok) failed.push(name);
  // Decision 1100a0ed: the same server-time/monotonic check used by the full
  // admission and native.current ports. Never compare two machines' clocks.
  failed.push(...serverAnswerCurrent({ verifiedAt: body?.verified_at, expiresAt: claim?.expires_at, sentMono, nowMono }));
  if (failed.length) throw Object.assign(new Error('native_claim_observation_refused'), { code: 'native_claim_observation_refused', checks: failed });
  // 已装入口显式传入进程持有的编号；仅持安装配置的既有纯函数调用方使用基线解析。
  return { ...subjectOfV2(job), ...Object.fromEntries(REFS.map(r => [r, accepted[r]])), ciPrincipalBindingId: bindingId ?? effectiveCiPrincipal({ config, accepted }, null).bindingId,
    sourceAccepted: true, hostQualified: true, publisherQualified: true, ciPrincipalQualified: true, observedAt: body.verified_at, claimExpiresAt: claim.expires_at,
    claim: { claimId: claim.claim_id, fence: claim.fence, epoch: claim.execution_epoch }, executionPolicy: body.execution_policy, guarded: effectiveGuard(body.execution_policy, claim.lease_key_required) };
}

// Bounded retry of the verify request (Whimwren Task a3ad42a9; the issuer's RETRY_WAITS_MS, resident DESIGN §7.8). A
// request that timed out or failed on the network, or that Native answered 5xx or 429 (the anon role's 3 s statement
// timeout is a 500/57014), is sent again after 1, 2 and 4 s, and only while the wait still leaves a short attempt
// before OBSERVE_BUDGET_MS from the first request (monotonic time; the changed-paths read before it has its own
// bound); every attempt's own wait is the same 10 s as v1 one-shot.mjs (PR-A review MINOR), cut to that budget. Each
// attempt is a new read verified exactly as before, with its own verified_at checked against its own arrival. The
// monotonic deadline is checked again after a scheduled wait and before accepting a reply (an abort timer can run
// late); the held record must still be live at that arrival. Thus a
// retried answer is as fresh and complete as a first one; a verified refusal (native_claim_observation_refused) and
// any other failure, such as a body that is not JSON, a redirect or a bad URL (native_claim_observation_unconfirmed),
// never retry. Exhausted: native_claim_observation_unavailable, mapped to NATIVE_ADMISSION_UNAVAILABLE only on a
// clean BLOCKED with zero side effects; this does not enable a new batch attempt after a role may have published.
// The verify RPC is read-only, so a retry never writes or re-posts a check, on the publisher's first
// boundary (before its journal says sent) or on the one after its write. Like the answer's, a retry's observation
// log line must be written: if it cannot be, the observation fails closed.
export const OBSERVE_RETRY_WAITS_MS = Object.freeze([1000, 2000, 4000]);
export const OBSERVE_BUDGET_MS = 30000;
const OBSERVE_ATTEMPT_MS = 10000, OBSERVE_MIN_ATTEMPT_MS = 2000;
const transientStatus = status => status === 429 || (status >= 500 && status <= 599);
// fetch (undici) on Node 24: the attempt's own timeout is a TimeoutError; a network failure is a TypeError ("fetch
// failed" while connecting or sending, "terminated" while reading the body) whose cause carries a socket or DNS code.
// A TypeError without one (a redirect refused by redirect:'error', a bad URL or header, a fault in this code) is not.
// A dual-stack connect gives an AggregateError whose own code is only its first attempt's: every attempt's code counts.
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'ENETDOWN', 'EHOSTDOWN', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
export const transientFetchError = error => error?.name === 'TimeoutError'
  || (error instanceof TypeError && ['fetch failed', 'terminated'].includes(error.message)
    && [error.cause?.code, ...(Array.isArray(error.cause?.errors) ? error.cause.errors.map(e => e?.code) : [])].some(code => NETWORK_CODES.has(code)));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// The protected observation port of a v2 scanner publisher (this entry): the
// read-only Native verify RPC for the batch claim generation. It never binds a PR or charges a meter.
// clock (audit anchors), monotonic (answer age and retry budget), sleep and timeoutSignal are the tests' seams.
export function protectedAuthority({ config, accepted, bindingId, github, fetchImpl, nativeToken, live, log, clock = Date.now, monotonic = () => performance.now(), sleep = pause,
  timeoutSignal = ms => AbortSignal.timeout(ms), recoveryState = null }) {
  return { async observe(subject, claimGen) {
    live();
    const state = recoveryState?.();
    const windowStarted = monotonic();
    if (state && state.deadline === null) { state.startedAt = monotonic(); state.wallAnchorAt = new Date(clock()).toISOString(); state.deadline = state.startedAt + PUBLICATION_OBSERVE_BUDGET_MS; }
    // Generation 13 (resident DESIGN §57.2, Owner Decision 36946d8b): once the check was sent, the observations that confirm it (the
    // boundary after the write, and the one complete re-evaluation of an admission that aged during the read-back) share a window of
    // their own, PUBLICATION_POST_WRITE_OBSERVE_BUDGET_MS, which starts at the first of them. The pre-write deadline above, its recovery
    // and its audit are unchanged.
    if (state?.written === true && state.postWriteDeadline === null) state.postWriteDeadline = monotonic() + PUBLICATION_POST_WRITE_OBSERVE_BUDGET_MS;
    const cap = state ? (state.written === true ? state.postWriteDeadline : state.deadline) : Infinity;
    if (state) state.observationCalls++;
    const packet = await github.readChangedPaths(subject);
    const url = `${config.supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/whimwren_work_verify_v1`;
    const request = JSON.stringify({ p_token_hash: digest(nativeToken), p_input: { scope: config.scope, claim_id: claimGen.claimId, changed_paths: packet.paths } });
    const deadline = Math.min((state ? windowStarted : monotonic()) + OBSERVE_BUDGET_MS, cap);
    let lastTransient = false;
    const unavailable = data => {
      log('native_claim_observation_unavailable', data);
      if (state) state.exhaustion = { subjectSha256: digest(subjectOfV2(subject)), claimSha256: digest(claimGeneration(claimGen)), transient: lastTransient, ...data, observationDeadlineMonotonicMs: deadline, exhaustedAtMonotonicMs: monotonic() };
      stop('native_claim_observation_unavailable');
    };
    for (let attempt = 1; ; attempt++) {
      live();
      const remaining = deadline - monotonic();
      if (remaining <= 0) {
        unavailable({ attempt: attempt - 1, cause: 'budget', status: null });
      }
      let response = null, body, cause = null;
      const sentMono = monotonic();
      try {
        if (state) state.verifyRequests++;
        response = await fetchImpl(url, { method: 'POST', redirect: 'error', signal: timeoutSignal(Math.max(1, Math.min(OBSERVE_ATTEMPT_MS, Math.ceil(remaining)))),
          headers: { apikey: config.publishableKey, authorization: `Bearer ${config.publishableKey}`, 'content-type': 'application/json' }, body: request });
        if (transientStatus(response.status)) {
          cause = 'status';
          try { await response.body?.cancel(); } catch { /* the answer is discarded either way */ }
        } else body = await response.json();
      } catch (error) {
        if (!transientFetchError(error)) stop('native_claim_observation_unconfirmed');
        cause = response ? 'body' : 'transport';
      }
      // Generation 13 (resident DESIGN §57.2, review rounds 6 and 7, MAJOR 1): how long the slowest verify attempt of this publisher try
      // took before the write, answered or not (a timeout says the line is at least that slow). The publisher estimates the Native calls
      // between its last check and the write from it (writeFits). The recovery's second try starts it again (run below), so the first
      // try's timeouts or slow answers never hold back the audited second round.
      if (state && state.written !== true) state.slowestReadMs = Math.max(state.slowestReadMs, monotonic() - sentMono);
      if (cause === null) {
        let facts;
        try { facts = protectedFactsFromVerify({ job: subject, batchClaim: claimGen, body, status: response.status, config, accepted, bindingId, sentMono, nowMono: monotonic() }); }
        catch (error) {
          // Retain the existing deadline outcome for an otherwise valid answer
          // whose timer ran late. A semantic refusal is never made retryable.
          if (error.code === 'native_claim_observation_refused' && error.checks.length === 1
            && error.checks[0] === 'round_trip_age' && monotonic() > deadline) unavailable({ attempt, cause: 'budget', status: response.status });
          // observationLog stores only a digest of its data. Put each fixed
          // check name in the kind, never raw replies, tokens or unknown text.
          if (error.code === 'native_claim_observation_refused') for (const name of error.checks) log(`native_claim_observation_refused_${name}`, {});
          throw error;
        }
        live();
        if (monotonic() > deadline) {
          unavailable({ attempt, cause: 'budget', status: response.status });
        }
        facts.packetSha256 = digest(packet);
        retainServerAnswerForFacts(facts, { verifiedAt: body.verified_at, expiresAt: body.claim.expires_at, sentMono }, monotonic);
        log('native_claim_observation', body);
        return facts;
      }
      lastTransient = true;
      const wait = OBSERVE_RETRY_WAITS_MS[attempt - 1];
      const exhausted = wait === undefined || monotonic() + wait + OBSERVE_MIN_ATTEMPT_MS > deadline;
      if (exhausted) unavailable({ attempt, cause, status: response?.status ?? null });
      log('native_claim_observation_retry', { attempt, cause, status: response?.status ?? null });
      await sleep(wait);
    }
  } };
}

// Task a3ad42a9, alternative A: one recovery of only the current publisher, inside the SAME
// native helper/nonce. The original helper's absolute phase deadline and final cleanup receipt
// remain authoritative. This is explicitly up to two pre-write observation rounds, not a 30 s
// total promise: all pre-write observations, intervening guards and waits share one fixed 60 s deadline.
// A crash never resumes this in-memory continuation; existing resident crash/HALT rules apply.
// Generation 13 (resident DESIGN §57.2, Owner Decision 36946d8b): this deadline bounds the observations BEFORE the write only. It
// used to bound the confirmation after the write too; that is a change of the a3ad42a9 bound, made by the Owner.
export const PUBLICATION_OBSERVE_BUDGET_MS = 60000;
export const PUBLICATION_READBACK_RESERVE_MS = OBSERVE_MIN_ATTEMPT_MS;
// The observations after the write (protectedAuthority): a window of their own, started by the first of them. A confirmation that
// cannot be made inside it compensates the write as before.
export const PUBLICATION_POST_WRITE_OBSERVE_BUDGET_MS = 60000;
const AUDIT_SCHEMA = 'whimwren.independent-ci.publication-recovery-audit/1';
const auditBytesHash = bytes => createHash('sha256').update(bytes).digest('hex');
const auditHash = value => /^[a-f0-9]{64}$/.test(value ?? '');
const auditExact = (value, fields) => value && Object.getPrototypeOf(value) === Object.prototype
  && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const CONTEXT_FIELDS = ['nonce', 'stage', 'entryRole', 'batchKey', 'configSha256', 'sourceManifestSha256', 'acceptanceSha256', 'entrySha256'];
function auditContextValid(c) {
  return auditExact(c, CONTEXT_FIELDS) && /^[a-f0-9]{32}$/.test(c.nonce ?? '') && [3, 5, 7].includes(c.stage)
    && c.entryRole === 'check-publisher'
    && CONTEXT_FIELDS.filter(k => k.endsWith('Sha256') || k === 'batchKey').every(k => auditHash(c[k]));
}
function validateRecoveryAudit(record, context, domain) {
  const deny = ok => { if (!ok) stop('publication_recovery_audit_refused'); };
  deny(auditContextValid(context) && ['production', 'fixture'].includes(domain));
  deny(auditExact(record, ['schema', 'domain', 'kind', 'auditOnly', 'grantsExecution', 'context', 'job', 'identity', 'clock', 'counters', 'firstExhaustion', 'negativeProof', 'intentSha256', 'publisherResult'])
    && record.schema === AUDIT_SCHEMA && record.domain === domain && ['intent', 'result'].includes(record.kind)
    && record.auditOnly === true && record.grantsExecution === false && digest(record.context) === digest(context));
  validateJobV2(record.job);
  const role = ({ 3: 'gitleaks', 5: 'trivy', 7: 'contract-placement' })[context.stage];
  deny(record.job.sourceManifestSha256 === context.sourceManifestSha256 && record.job.role === role);
  const i = record.identity, c = record.clock, n = record.counters, e = record.firstExhaustion, p = record.negativeProof;
  deny(auditExact(i, ['effectKey', 'roleMutexKey', 'inputSha256', 'evidenceSha256', 'claim'])
    && ['effectKey', 'roleMutexKey', 'inputSha256', 'evidenceSha256'].every(k => auditHash(i[k]))
    && auditExact(i.claim, ['claimId', 'fence', 'epoch']) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(i.claim.claimId ?? '')
    && ['fence', 'epoch'].every(k => Number.isSafeInteger(i.claim[k]) && i.claim[k] > 0));
  deny(auditExact(c, ['monotonicAnchorMs', 'deadlineMonotonicMs', 'wallAnchorAt', 'recordedAt', 'elapsedMs', 'remainingMs', 'budgetMs'])
    && ['monotonicAnchorMs', 'deadlineMonotonicMs', 'elapsedMs', 'remainingMs'].every(k => Number.isFinite(c[k]) && c[k] >= 0)
    && c.budgetMs === PUBLICATION_OBSERVE_BUDGET_MS && Math.abs(c.deadlineMonotonicMs - c.monotonicAnchorMs - c.budgetMs) < 0.000001
    && c.remainingMs <= c.budgetMs && [c.wallAnchorAt, c.recordedAt].every(x => typeof x === 'string' && Number.isFinite(Date.parse(x))));
  deny(auditExact(n, ['publisherAttempts', 'observationCalls', 'verifyRequests', 'fullEvaluations', 'mutationAttempted'])
    && [1, 2].includes(n.publisherAttempts) && ['observationCalls', 'verifyRequests', 'fullEvaluations'].every(k => Number.isSafeInteger(n[k]) && n[k] >= 0)
    && typeof n.mutationAttempted === 'boolean');
  deny(auditExact(e, ['subjectSha256', 'claimSha256', 'transient', 'attempt', 'cause', 'status', 'observationDeadlineMonotonicMs', 'exhaustedAtMonotonicMs'])
    && auditHash(e.subjectSha256) && e.subjectSha256 === digest(subjectOfV2(record.job)) && e.claimSha256 === digest(i.claim)
    && e.transient === true && Number.isSafeInteger(e.attempt) && e.attempt > 0 && e.attempt <= 4
    && ['status', 'transport', 'body', 'budget'].includes(e.cause) && (e.status === null || Number.isInteger(e.status) && e.status >= 100 && e.status <= 599)
    && Number.isFinite(e.observationDeadlineMonotonicMs) && Number.isFinite(e.exhaustedAtMonotonicMs));
  deny(auditExact(p, ['ownEffectKeyNull', 'roleMutexKeyNull', 'remoteComplete', 'appId', 'checkName', 'headSha', 'inventorySha256', 'inventoryCount', 'matchingCount', 'observedAt'])
    && p.ownEffectKeyNull === true && p.roleMutexKeyNull === true && p.remoteComplete === true
    && Number.isSafeInteger(p.appId) && p.appId > 0 && typeof p.checkName === 'string' && p.checkName.length > 0 && p.checkName.length <= 100
    && p.headSha === record.job.headSha && auditHash(p.inventorySha256) && Number.isSafeInteger(p.inventoryCount) && p.inventoryCount >= 0 && p.inventoryCount <= 10000
    && p.matchingCount === 0 && typeof p.observedAt === 'string' && Number.isFinite(Date.parse(p.observedAt)));
  if (record.kind === 'intent') deny(record.intentSha256 === null && record.publisherResult === null && n.publisherAttempts === 1 && n.fullEvaluations === 0 && n.mutationAttempted === false);
  else {
    const r = record.publisherResult;
    deny(auditHash(record.intentSha256) && auditExact(r, ['status', 'reason', 'sideEffects', 'mayHavePublished'])
      && /^[A-Z][A-Z_]{1,60}$/.test(r.status ?? '') && (r.reason === null || /^[a-z][a-z0-9_]{0,80}$/.test(r.reason))
      && Number.isSafeInteger(r.sideEffects) && r.sideEffects >= 0 && typeof r.mayHavePublished === 'boolean');
  }
  return record;
}

// Public audit only, in its own filename namespace under the already-qualified receipt directory.
// Never touches an effect/K key, never changes an ACL, and never accepts a path from a stage input.
// fixtureDirectory is an offline test seam confined to the system TEMP tree; production uses the fixed root.
export function createPublicationRecoveryAuditWriter({ context, domain = 'production', fixtureDirectory = null }) {
  if (!auditContextValid(context) || !['production', 'fixture'].includes(domain)
    || (fixtureDirectory !== null && domain !== 'fixture') || (domain === 'fixture' && fixtureDirectory === null)) stop('publication_recovery_audit_refused');
  const binding = structuredClone(context), root = path.resolve(fixtureDirectory ?? STATE_V2.receipts);
  const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (fixtureDirectory !== null) {
    const rel = path.relative(path.resolve(os.tmpdir()), root);
    if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) stop('publication_recovery_audit_refused');
  }
  return record => {
    validateRecoveryAudit(record, binding, domain);
    for (let d = root; ; d = path.dirname(d)) {
      const st = fs.lstatSync(d);
      if (!st.isDirectory() || st.isSymbolicLink()) stop('publication_recovery_audit_refused');
      if (d === path.dirname(d)) break;
    }
    if (!samePath(fs.realpathSync(root), root)) stop('publication_recovery_audit_refused');
    const fileName = `publication-recovery-${binding.nonce}-${record.job.id}-${record.kind}.json`, file = path.join(root, fileName);
    const bytes = Buffer.from(canonical(record) + '\n');
    if (bytes.length > 65536) stop('publication_recovery_audit_refused');
    const fd = fs.openSync(file, 'wx+', 0o600);
    try {
      const before = fs.fstatSync(fd);
      if (!before.isFile() || before.nlink !== 1) stop('publication_recovery_audit_refused');
      if (fs.writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) stop('publication_recovery_audit_refused');
      fs.fsyncSync(fd);
      const back = Buffer.alloc(bytes.length);
      if (fs.readSync(fd, back, 0, back.length, 0) !== bytes.length || !back.equals(bytes)) stop('publication_recovery_audit_refused');
      const after = fs.fstatSync(fd), named = fs.lstatSync(file);
      if (!after.isFile() || after.nlink !== 1 || after.size !== bytes.length || after.ino !== before.ino || after.dev !== before.dev
        || !named.isFile() || named.isSymbolicLink() || named.nlink !== 1 || named.ino !== after.ino || named.dev !== after.dev) stop('publication_recovery_audit_refused');
      return Object.freeze({ fileName, bytes: bytes.length, sha256: auditBytesHash(bytes) });
    } finally { fs.closeSync(fd); }
  };
}

export function bindStagedScanJournal(getJournal) {
  let stagedScanKey;
  return {
    stagedScanJournal: {
      read: key => key === stagedScanKey ? getJournal().read(key) : null,
      transition(key, ...args) {
        if (key !== stagedScanKey) stop('staged_scan_journal_conflict');
        return getJournal().transition(key, ...args);
      },
    },
    publisherJournal: {
      read: key => getJournal().read(key),
      begin: (...args) => getJournal().begin(...args),
      async transition(key, from, to, details) {
        const value = await getJournal().transition(key, from, to, details);
        // A pending effect left behind by another invocation is inert.
        if (to === 'created') stagedScanKey = key;
        return value;
      },
    },
  };
}

export function createRecoverableCheckPublisherV2({ publisherOptions, authorityOptions, readCurrentBatchClaim, live, log, recoveryContext = null, auditWriter = null,
  clock = Date.now, monotonic = () => performance.now() }) {
  if (typeof readCurrentBatchClaim !== 'function' || typeof live !== 'function' || typeof log !== 'function') stop('publication_recovery_unconfirmed');
  let active = null;
  const usedRoles = new Set();
  const safeLog = (kind, data) => {
    try { log(kind, data); } catch { if (active) active.unsafe = true; stop('publication_recovery_unconfirmed'); }
  };
  const safeLive = () => {
    try { live(); } catch {
      if (active && !active.stagedScan) active.unsafe = true;
      stop('publication_recovery_unconfirmed');
    }
  };
  const markMutation = () => { if (!active) stop('publication_recovery_unconfirmed'); active.mutationAttempted = true; };
  const guardNewPublication = () => {
    if (!active || !Number.isFinite(active.observation.deadline) || monotonic() + PUBLICATION_READBACK_RESERVE_MS > active.observation.deadline) {
      if (active && !active.stagedScan) active.unsafe = true;
      stop('publication_recovery_unconfirmed');
    }
  };
  const journal = Object.fromEntries(['read', 'begin', 'transition'].map(name => [name, async (...args) => {
    if (name !== 'read') markMutation();
    if (name === 'begin' && active?.observedJob) {
      const j = active.observedJob, d = publisherOptions.configuredChecks[j.role];
      if (args[0] === rolePublicationKey({ repo: j.repo, headSha: j.headSha, role: j.role, checkName: d.name, appId: d.appId })) guardNewPublication();
    }
    const value = await publisherOptions.journal[name](...args);
    // A record appearing after the persisted negative proof is a conflict, not a
    // previous SETTLED effect for this recovery to re-enter or compensate.
    if (name === 'read' && active?.attempts === 2 && !active.mutationAttempted && value !== null) {
      active.unsafe = true; stop('publication_recovery_unconfirmed');
    }
    return value;
  }]));
  // The production port is frozen. Keep it immutable and adapt through a private
  // facade: a get trap cannot replace its non-configurable own function values.
  // Read/call the original port so its receiver and later lookups stay unchanged.
  const githubPort = publisherOptions.github;
  const github = new Proxy({ ...githubPort }, { get(_adapter, name) {
    const value = Reflect.get(githubPort, name);
    if (typeof value !== 'function') return value;
    return async (...args) => {
      safeLive();
      if (['createCheck', 'revokeCheck', 'completeStagedScan', 'failStagedScan'].includes(name)) markMutation();
      if (name === 'createCheck') {
        guardNewPublication();
        active.observation.written = true;
      }
      // Revocation and journal persistence are compensation, never bounded by the retry deadline.
      const result = await value.apply(githubPort, args);
      safeLive();
      return result;
    };
  } });
  const nativeAdmission = { ...publisherOptions.nativeAdmission, async evaluatePr(...args) {
    if (!active) stop('publication_recovery_unconfirmed');
    active.evaluations++;
    safeLive();
    const result = await publisherOptions.nativeAdmission.evaluatePr(...args);
    safeLive();
    return result;
  } };
  const baseAuthority = protectedAuthority({ ...authorityOptions, github, live: safeLive, log: safeLog, clock, monotonic,
    recoveryState: () => active?.observation ?? null });
  const authority = { ...(publisherOptions.domain === 'fixture' ? { fixture: true } : {}), async observe(job, claim) {
    if (!active) stop('publication_recovery_unconfirmed');
    active.observedJob = structuredClone(job);
    return baseAuthority.observe(job, claim);
  },
  // Generation 13 (resident DESIGN §57.2): what is left of the publication's pre-write observation window (PUBLICATION_OBSERVE_BUDGET_MS),
  // null before its first observation; and the window the confirmation after the write will have (PUBLICATION_POST_WRITE_OBSERVE_BUDGET_MS,
  // Owner Decision 36946d8b). The publisher reads both before the write, so that a write that cannot be made, or whose confirmation
  // cannot fit, is not made (staged-check-publisher-v2.mjs#writeFits).
  windowLeftMs() {
    const deadline = active?.observation?.deadline;
    return Number.isFinite(deadline) ? deadline - monotonic() : null;
  },
  confirmationWindowMs() { return PUBLICATION_POST_WRITE_OBSERVE_BUDGET_MS; },
  beginStagedScan() { active.stagedScan = true; },
  monotonicMs: monotonic,
  async recheckBatchClaim(job) {
    if (!sameClaimGeneration(await readCurrentBatchClaim(job), publisherOptions.batchClaim)) stop('protected_claim_changed');
  },
  assertCompletionWindow(reserve) {
    safeLive();
    const now = monotonic();
    // Keep time on the held record for the PATCH, two single-ID reads and
    // possible cleanup. These do not extend the verification window.
    if (now + reserve > (active.observation.postWriteDeadline ?? -Infinity)
      || now + 4 * reserve > active.heldDeadline) stop('staged_scan_completion_window_elapsed');
  },
  // How long the slowest Native verify attempt of this publisher try took before the write, answered or not; 0 before any (review
  // rounds 6 and 7, MAJOR 1).
  slowestNativeReadMs() { return active?.observation?.slowestReadMs ?? 0; },
  // How much of that window is used so far (0 before its first observation, which starts it): the publisher measures a boundary as
  // the difference, its first observation included (review round 3, MINOR 1).
  windowUsedMs() {
    const started = active?.observation?.startedAt;
    return Number.isFinite(started) ? monotonic() - started : 0;
  } };
  const publisher = createStagedCheckPublisherV2({ ...publisherOptions, journal, github, nativeAdmission, authority, clock });
  const requireGuard = condition => { if (!condition) stop('publication_recovery_unconfirmed'); };
  async function proveNoEffects(op, result) {
    const job = op.observedJob;
    validateJobV2(job);
    requireGuard(SCANNER_ROLES_V2.includes(job.role) && digest(op.input) === op.inputSha256);
    const definition = publisherOptions.configuredChecks[job.role];
    requireGuard(definition && Object.keys(definition).sort().join('|') === 'appId|name'
      && Number.isSafeInteger(definition.appId) && definition.appId > 0 && typeof definition.name === 'string');
    const mutexKey = rolePublicationKey({ repo: job.repo, headSha: job.headSha, role: job.role, checkName: definition.name, appId: definition.appId });
    const evidence = async () => {
      safeLive();
      requireGuard(digest(subjectOfV2(op.input.job)) === digest(subjectOfV2(job)));
      verifyResultV2({ job, envelope: op.input.envelope, signers: publisherOptions.signers, now: clock(), domain: publisherOptions.domain });
      requireGuard(sameClaimGeneration(await readCurrentBatchClaim(job), publisherOptions.batchClaim));
      safeLive();
    };
    const key = scanEffectKeyV2(job, definition);
    requireGuard(result.effectKey === key);
    const latch = op.observation.exhaustion;
    requireGuard(latch?.transient === true && latch.attempt > 0 && latch.subjectSha256 === digest(subjectOfV2(job))
      && latch.claimSha256 === digest(claimGeneration(publisherOptions.batchClaim)));
    const within = () => requireGuard(monotonic() + OBSERVE_MIN_ATTEMPT_MS <= op.observation.deadline);
    within();
    await evidence();
    requireGuard(await journal.read(key) === null && await journal.read(mutexKey) === null);
    const inventory = await readPublishedChecks(github, job.headSha, definition.appId);
    requireGuard(inventory.filter(check => check.name === definition.name).length === 0);
    // Recheck after the potentially slow remote read. No absence inferred from any thrown read.
    requireGuard(await journal.read(key) === null && await journal.read(mutexKey) === null);
    await evidence();
    within();
    requireGuard(!op.mutationAttempted && op.evaluations === 0 && !op.unsafe);
    requireGuard(auditContextValid(recoveryContext) && typeof auditWriter === 'function' && recoveryContext.sourceManifestSha256 === job.sourceManifestSha256);
    op.firstExhaustion = structuredClone(latch);
    op.auditJob = structuredClone(job);
    op.auditIdentity = { effectKey: key, roleMutexKey: mutexKey, inputSha256: op.inputSha256,
      evidenceSha256: digest(op.input.envelope), claim: claimGeneration(publisherOptions.batchClaim) };
    op.negativeProof = { ownEffectKeyNull: true, roleMutexKeyNull: true, remoteComplete: true, appId: definition.appId, checkName: definition.name,
      headSha: job.headSha, inventorySha256: digest(inventory), inventoryCount: inventory.length, matchingCount: 0, observedAt: new Date(clock()).toISOString() };
    return { jobId: job.id, role: job.role, ...op.auditIdentity, maxPublisherAttempts: 2, maxObservationMs: PUBLICATION_OBSERVE_BUDGET_MS };
  }
  async function persistAudit(op, kind, result = null) {
    const elapsed = monotonic() - op.observation.startedAt;
    const record = { schema: AUDIT_SCHEMA, domain: publisherOptions.domain, kind, auditOnly: true, grantsExecution: false,
      context: structuredClone(recoveryContext), job: op.auditJob, identity: op.auditIdentity,
      clock: { monotonicAnchorMs: op.observation.startedAt, deadlineMonotonicMs: op.observation.deadline, wallAnchorAt: op.observation.wallAnchorAt,
        recordedAt: new Date(clock()).toISOString(), elapsedMs: elapsed, remainingMs: Math.max(0, op.observation.deadline - monotonic()), budgetMs: PUBLICATION_OBSERVE_BUDGET_MS },
      counters: { publisherAttempts: op.attempts, observationCalls: op.observation.observationCalls, verifyRequests: op.observation.verifyRequests,
        fullEvaluations: op.evaluations, mutationAttempted: op.mutationAttempted },
      firstExhaustion: op.firstExhaustion, negativeProof: op.negativeProof, intentSha256: kind === 'intent' ? null : op.intentSha256,
      publisherResult: kind === 'intent' ? null : { status: op.unsafe ? 'UNCERTAIN' : result?.status ?? 'UNCERTAIN',
        reason: op.unsafe ? 'publication_recovery_unconfirmed' : result?.reason ?? null, sideEffects: result?.sideEffects ?? 0,
        mayHavePublished: op.unsafe || result?.status !== 'BLOCKED' || result?.sideEffects !== 0 } };
    validateRecoveryAudit(record, recoveryContext, publisherOptions.domain);
    const saved = await auditWriter(record), raw = Buffer.from(canonical(record) + '\n');
    const expectedName = `publication-recovery-${recoveryContext.nonce}-${op.auditJob.id}-${kind}.json`;
    requireGuard(saved?.fileName === expectedName && saved.bytes === raw.length && saved.sha256 === auditBytesHash(raw));
    if (kind === 'intent') op.intentSha256 = saved.sha256;
    safeLog(`publication_recovery_${kind}_persisted`, { fileName: saved.fileName, sha256: saved.sha256, bytes: saved.bytes,
      nonce: recoveryContext.nonce, configSha256: recoveryContext.configSha256, jobId: op.auditJob.id });
    return saved;
  }
  const run = async input => {
    if (active) stop('publication_recovery_unconfirmed');
    // Only the internal continuation below can use a role twice. A fresh public call must
    // never reset that role's 60 s allowance.
    const roleId = digest({ repo: input?.job?.repo, headSha: input?.job?.headSha, role: input?.job?.role });
    if (usedRoles.has(roleId)) return { status: 'UNCERTAIN', reason: 'publication_recovery_reentry_refused', sideEffects: 0,
      mayHavePublished: true, productionAuthorized: false };
    usedRoles.add(roleId);
    const op = { input: structuredClone(input), inputSha256: digest(input), mutationAttempted: false,
      stagedScan: false, heldDeadline: Number.isFinite(live.deadlineAt) ? monotonic() + (live.deadlineAt - clock()) : Infinity,
      evaluations: 0, unsafe: false, attempts: 1, observation: { deadline: null, startedAt: null, observationCalls: 0, verifyRequests: 0, exhaustion: null, written: false, postWriteDeadline: null, slowestReadMs: 0 }, observedJob: null };
    active = op;
    let result;
    try {
      result = await publisher.publish(op.input);
      const exhausted = result?.status === 'BLOCKED' && result.reason === 'native_claim_observation_unavailable' && result.sideEffects === 0;
      if (exhausted) {
        if (!op.observation.exhaustion || result.mayHavePublished === true || op.mutationAttempted || op.evaluations !== 0 || op.unsafe) op.unsafe = true;
        // Generation 28 (resident docs/adr/0015): a republication's effect key is not the original's and the original is on record (revoked),
        // so the no-effect proof below cannot hold for it: no second attempt in this window; the clean BLOCKED goes back as it is and the
        // resident's bounded publication retry runs the stage again.
        else if (Number.isSafeInteger(result.republication) && result.republication > 0) { /* returned as is */ }
        else if (monotonic() + OBSERVE_MIN_ATTEMPT_MS <= op.observation.deadline) {
          try {
            const proof = await proveNoEffects(op, result);
            await persistAudit(op, 'intent');
            safeLog('publication_recovery_intent', { ...proof, auditSha256: op.intentSha256, nonce: recoveryContext.nonce });
            // No new helper, nonce, job, evaluator operation or phase allowance is issued here.
            requireGuard(monotonic() + OBSERVE_MIN_ATTEMPT_MS <= op.observation.deadline && !op.unsafe && !op.mutationAttempted && op.evaluations === 0);
            safeLive();
            op.attempts = 2; op.observation.exhaustion = null; op.observation.slowestReadMs = 0;
            result = await publisher.publish(op.input);
          } catch { op.unsafe = true; }
        }
      }
      if (op.intentSha256) { try { await persistAudit(op, 'result', result); } catch { op.unsafe = true; } }
      safeLog('publication_recovery_result', { jobId: op.observedJob?.id ?? null, publisherAttempts: op.attempts,
        maxObservationMs: PUBLICATION_OBSERVE_BUDGET_MS, maxPostWriteObservationMs: PUBLICATION_POST_WRITE_OBSERVE_BUDGET_MS,
        postWriteObservationElapsedMs: op.observation.postWriteDeadline === null ? null : monotonic() - (op.observation.postWriteDeadline - PUBLICATION_POST_WRITE_OBSERVE_BUDGET_MS),
        postWriteObservationRemainingMs: op.observation.postWriteDeadline === null ? null : Math.max(0, op.observation.postWriteDeadline - monotonic()),
        observationCalls: op.observation.observationCalls, verifyRequests: op.observation.verifyRequests,
        observationElapsedMs: op.observation.startedAt === null ? 0 : monotonic() - op.observation.startedAt, observationBudgetRemainingMs: op.observation.deadline === null ? null : Math.max(0, op.observation.deadline - monotonic()),
        mutationAttempted: op.mutationAttempted, fullEvaluations: op.evaluations, status: result?.status ?? null, unconfirmed: op.unsafe });
    } catch { op.unsafe = true; }
    finally { active = null; }
    if (!op.unsafe) return result;
    // An UNCERTAIN is never safe to run again: the flag of the result it replaces is dropped (review round 2, MAJOR A), and so is a
    // withdrawal's republishSafe (generation 28).
    const { safeToRerun: _dropped, republishSafe: _droppedToo, ...rest } = result ?? {};
    return { ...rest, status: 'UNCERTAIN', reason: 'publication_recovery_unconfirmed', sideEffects: result?.sideEffects ?? 0,
      productionAuthorized: false, mayHavePublished: true };
  };
  return Object.freeze({ fixture: publisher.fixture, publish: run });
}

export async function main(argv = process.argv.slice(2), output = process.stdout) {
  return runEntry({ argv, entryRole: 'check-publisher', moduleUrl: import.meta.url, output, body: async ({ args, inputs, held, live, sourceRoot }) => {
    const job = inputs.jobs[0], envelope = inputs.resultEnvelope, { config, accepted } = inputs.record;
    const batchClaim = await readBatchClaim(STATE_V2.batchClaims, job);
    const { appKey, nativeToken, bindingId } = await controllerPrincipal(inputs.record);
    const log = observationLog(STATE_V2.effectsScan, job.id);
    // Construct the protected controller before opening local state, as for
    // the other entries. Its scan port and this publisher share one journal.
    let journal;
    const { stagedScanJournal, publisherJournal } = bindStagedScanJournal(() => journal);
    const ports = controllerPorts({ record: inputs.record, appKey, nativeToken, bindingId, policyText: held.policyText, sourceRoot, live, log, stagedScanJournal });
    const { admission, fetchImpl } = ports;
    journal = await EffectJournal.open(STATE_V2.effectsScan);
    const github = publicationControllerGithub({ ports, jobs: inputs.jobs, journal, args, record: inputs.record, plan: inputs.plan });
    const recoveryContext = { nonce: args.nonce, stage: inputs.plan.stage, entryRole: inputs.plan.entryRole, batchKey: inputs.plan.batchKey,
      configSha256: args.configSha256, sourceManifestSha256: inputs.plan.sourceManifestSha256, acceptanceSha256: inputs.plan.acceptanceSha256, entrySha256: inputs.plan.entrySha256 };
    const publisher = createRecoverableCheckPublisherV2({ recoveryContext, auditWriter: createPublicationRecoveryAuditWriter({ context: recoveryContext }), authorityOptions: { config, bindingId, accepted, github, fetchImpl, nativeToken },
      readCurrentBatchClaim: j => readBatchClaim(STATE_V2.batchClaims, j), live, log, publisherOptions: { nativeAdmission: admission, github, journal: publisherJournal, signers: inputs.record.signers, configuredChecks: config.checks,
      readChangedPaths: subject => github.readChangedPaths(subject), batchClaim,
      protectedDeployment: { enabled: true, domain: 'production', repository: config.repository, ciPrincipalBindingId: bindingId, ...Object.fromEntries(REFS.map(r => [r, accepted[r]])) },
      domain: 'production', requireVerifyFirst: true } });
    return publisher.publish({ job, envelope });
  } });
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
