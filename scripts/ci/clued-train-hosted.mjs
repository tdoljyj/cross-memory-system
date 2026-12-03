// The train tick (PLAN-cicd-endstate-v3-20261130 §1.2, §2.2 己′＋乙′): the merge train's only executor, one tick on a GitHub-hosted
// machine, run by .github/workflows/clued-train-hosted.yml. It is not resident and never waits for the required checks: it does
// what can be done now (form or take the batch, compose S, push clued-train/staging, read S's checks, land main or bisect) and
// exits; the next event (admission done, the boarding gate done, the required tests on S done, main moved, the hourly reverify)
// runs the next tick. It runs whether or not any node is on duty: no node is on its path. Two ticks never act together: the
// workflow runs one at a time, and the server keeps one open batch per target and refuses a second (ci_head_lease_held).
// The tick fails (exit 1) whenever its conclusion is not one of a working train (hostedTickFailure), K/'s caught errors included,
// so the run is red. When the tick on main has failed twice in a row and fails again, the workflow runs the newest code whose tick
// passed (scripts/ci/clued-train-rescue.mjs): a PR that broke the train cannot keep the PR that repairs it from landing. Any code takes
// over any open batch: the server keys batches by its own configured source, not by the code the tick runs (sharedBatchSource).
//
// It runs the node train's own code (K/ = work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2):
// stage 10 is runTrain over sharedTrainRuntime and sharedBatchEffects (train-maintenance.mjs), stage 8 the production control
// publisher over createSharedTrainPorts (train-shared-ports.mjs, publisher.mjs#landOneV2), assembled as a node's resident assembles
// them. Only three things differ, and they are passed in:
//   - the transport: the batch protocol's commands go to the server through the hosted connection, one action (hosted_train_command) of
//     clued_work_verify_v1, instead of a node's signed command port; the server answers them for its hosted executor row;
//   - the executor: the hosted admission App's installation tokens (its key is in the clued-admission environment), not this App; K/
//     reads main's rules and the rulesets' bypass as the App passed in (乙′: executorAppId);
//   - verifyMember while composing: the server admitted and queued each member (the hosted admission asks it), so the entry only
//     reads the member's paths for its layer; the server re-checks every member at batch_reserve and landing_prepare;
//   - the boarding gate (戊′, v3 §2.2): a member boards a new batch only when its head carries the hosted admission's success, every
//     light check of the policy's boarding list (by workflow, job and App) is green on it, and the PR is open and not a draft; the
//     unmet conditions, all of them, go into one comment on the PR, edited in place (hostedBoardMember).
// No installation record, stage file or local state directory: everything a node keeps there is either fixed below
// (HOSTED_TRAIN_LANDING) or kept by the server (the batch, its intents, the queue).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_CHECK_NAME, appJwt, cluedRpc, VERIFY_RPC } from './clued-work-admission.mjs';
import { recordTrainFlaky } from './clued-train-flaky.mjs';
import { ACTIONS_APP_ID, BOARDING_DEFAULT, layerOf, readPolicy } from './merge-admission-policy.mjs';
import { BOARDING_COMMENT_MARKER, RELEASE_COMMENT_MARKER, createGitHubChecksPort } from '../../work/actions-hosted-migration/independent-ci-v1/src/github.mjs';
import { batchJobsV2 } from '../../work/actions-hosted-migration/independent-ci-v1/src/job-v2.mjs';
import { protectedTrainPort } from '../../work/actions-hosted-migration/independent-ci-v1/src/resident-v2/entry-runtime.mjs';
import { makeTrainRun, TRAIN_RUN_SHADOW_DEFAULTS } from '../../work/actions-hosted-migration/independent-ci-v1/src/resident-v2/train-run.mjs';
import { createProductionControlPublisherV2 } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/publisher.mjs';
import { BATCH_MAX_LIMIT } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing.mjs';
import { createLandingPort } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing-port.mjs';
import { runTrain, sharedBatchEffects, sharedTrainRuntime } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-maintenance.mjs';
import { createSharedTrainPorts } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-shared-ports.mjs';

export const HOSTED_TRAIN_RPC = VERIFY_RPC;
// The hosted executor's batch command (甲: one more action of the clued_work_verify_v1 branch; the mode value is hosted_train).
export const HOSTED_TRAIN_ACTION = 'hosted_train_command';
// The hosted admission App: the train's executor (v3 §1.3: the seal is pinned to it and it alone bypasses main's rules).
export const HOSTED_EXECUTOR_APP_ID = 5164952;
// The workflow_run triggers of clued-train-hosted.yml (by workflow name); main's push and a ten-minute schedule are the other two triggers. The boarding gate's light
// checks run in clued-boarding (戊′) and, while the cutover lasts, in the scaffold hosted-required too (v3 §1.3, §4.2).
export const HOSTED_TRAIN_TRIGGERS = Object.freeze(['kooyumi-work-admission', 'clued-boarding', 'hosted-required', 'clued-required-tests',
  'clued-required-tests-windows']);
// A node reads this from its stage file train-landing.json; the hosted train has one: push, chained batches up to the limit.
export const HOSTED_TRAIN_LANDING = Object.freeze({ landing: 'push', batchMax: BATCH_MAX_LIMIT, batchChain: true, unreadable: false });
// Stage 8 checks once and exits (a node's STAGE8_CHECK_MS is its own bound for the same single look).
const STAGE8_WINDOW_MS = 90_000;
const TRAIN_PROTOCOL_VERSION = 2;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const K_SOURCE = 'work/actions-hosted-migration/independent-ci-v1/src';
const ENTRY = 'scripts/ci/clued-train-hosted.mjs';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const iso = ms => new Date(ms).toISOString();
const bj = s => new Date(Date.parse(s) + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

// The train source this entry runs: the digest of every file under K/'s source tree and of this entry, by repository path; the
// server echoes it on the probe.
export function hostedTrainSource(root = ROOT) {
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) files.push(rel);
    }
  };
  walk(K_SOURCE);
  files.push(ENTRY);
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    const bytes = fs.readFileSync(path.join(root, file));
    hash.update(`${file}\0${createHash('sha256').update(bytes).digest('hex')}\n`);
  }
  return hash.digest('hex');
}

// The hosted executor's transport: every batch command is the payload of one hosted_train_command call of clued_work_verify_v1. The
// first role_probe names the executor row (node_id, binding generation), the scope (tenant, project) and the atomic-landing
// qualification; the transport is then the node's protected train port over it (entry-runtime.mjs#protectedTrainPort), which
// pins scope, repository, target branch, protocol and source on every command exactly as for a node.
export async function openHostedTransport({ rpc, repository, repositoryId, sourceManifestSha256, live = () => {} }) {
  if (typeof rpc !== 'function' || !REPO.test(repository ?? '') || !(Number.isSafeInteger(repositoryId) && repositoryId > 0)
    || !/^[0-9a-f]{64}$/.test(sourceManifestSha256 ?? '')) fail('hosted_train_configuration_refused');
  const command = async payload => rpc(HOSTED_TRAIN_RPC, { action: HOSTED_TRAIN_ACTION, repository_id: repositoryId, repository, command: payload });
  const probe = await command({ action: 'role_probe', protocol_version: TRAIN_PROTOCOL_VERSION, repository, repository_id: repositoryId,
    target_branch: 'main', source_manifest_sha256: sourceManifestSha256 });
  if (probe?.status !== 'ok' || probe.protocol_version !== TRAIN_PROTOCOL_VERSION || !UUID.test(probe.node_id ?? '')
    || !Number.isSafeInteger(probe.binding_generation) || probe.binding_generation < 1 || !UUID.test(probe.tenant_id ?? '')
    || !UUID.test(probe.project_id ?? '') || !UUID.test(probe.atomic_landing_qualification_ref ?? ''))
    fail(probe?.status === 'ok' ? 'hosted_train_probe_invalid' : `hosted_train_refused:${String(probe?.reason ?? probe?.status ?? 'none').slice(0, 80)}`);
  if (typeof probe.execution_start_error === 'string' && probe.execution_start_error !== '')
    fail(`hosted_train_execution_not_started:${String(probe.execution_start_error).slice(0, 160)}`);
  const scope = { contextKey: `project:${probe.project_id}`, tenantId: probe.tenant_id, projectId: probe.project_id, repositoryId, targetBranch: 'main' };
  // sharedBatchSource: the server keys the executor's batches by its configured source (M/20261130150000 exempts the executor from
  // the source check and echoes the digest it sent), so K/ takes a batch's source from the batch, not from this code's digest.
  const config = Object.freeze({ repository, repositoryId, scope: scope.contextKey, sourceManifestSha256, sharedBatchSource: true,
    mergeTrainProtocolVersion: TRAIN_PROTOCOL_VERSION, mergeTrainNode: Object.freeze({ atomicLandingQualificationRef: probe.atomic_landing_qualification_ref }) });
  const port = protectedTrainPort({ config }, { nodeId: probe.node_id, bindingGeneration: probe.binding_generation, scope, command }, live);
  if (typeof port?.command !== 'function') fail('hosted_train_probe_invalid');
  return Object.freeze({ ...port, config });
}

// verifyMember while composing (sharedTrainRuntime): the member's own paths decide its layer. A protected change need not contain
// main's tip (戊′, v3 §6 卡点一): its protected paths go back to K/, which, once S is composed, sends the member back when one of them
// is in S otherwise than in its head (main changed the same file). Admission itself (claim, Grant) was decided by the server when it
// queued the member.
export async function hostedVerifyMember({ github, layerOfPaths, repository, member, pull }) {
  if (!SHA.test(pull?.base?.sha ?? '')) return { ready: false };
  let packet;
  try { packet = await github.readChangedPaths({ repo: repository, pr: member.pr, headSha: member.headSha, baseSha: pull.base.sha }); }
  catch { return { ready: false }; }
  if (packet?.complete !== true || packet.headSha !== member.headSha || !Array.isArray(packet.paths)) return { ready: false };
  const protectedLayer = layerOfPaths(packet.paths) === 'protected';
  return { ready: true, protectedLayer, protectedPaths: protectedLayer ? packet.paths.filter(file => layerOfPaths([file]) === 'protected') : [] };
}

// The boarding gate's verdict on one head (戊′, v3 §2.2), every unmet condition at once: -> { lines, failed }. lines are the unmet
// conditions (none: the head boards); failed is true when one of them is a finished red verdict (the front goes back; a head still
// waiting for a check, or a draft, stays queued).
//   - admission: the newest kooyumi-admission-verified check run on the head by the executor App, success;
//   - each light check of the boarding list (entries grouped by check: one green source suffices, the cutover lists the scaffold's
//     job too): in the newest pull_request run of the entry's workflow on the head, the job of the entry's name, success. A job of a
//     workflow run is GitHub Actions' (App 15368): an entry naming another App is never met here. A same-named check of another
//     workflow or another App is not read at all;
//   - the PR open and not a draft.
export function boardingVerdict({ boarding, runs, checks, pull, executorAppId }) {
  const lines = [];
  let failed = false;
  const admission = (checks ?? []).filter(c => c?.name === APP_CHECK_NAME && c.app?.id === executorAppId && c.head_sha === pull?.head?.sha)
    .sort((a, b) => b.id - a.id)[0];
  if (!admission) lines.push(`准入（${APP_CHECK_NAME}）缺失`);
  else if (admission.status !== 'completed') lines.push(`准入（${APP_CHECK_NAME}）未完成`);
  else if (admission.conclusion !== 'success') { lines.push(`准入（${APP_CHECK_NAME}）未通过`); failed = true; }
  const byCheck = new Map();
  for (const entry of boarding) byCheck.set(entry.check, [...byCheck.get(entry.check) ?? [], entry]);
  for (const [check, entries] of byCheck) {
    const jobs = entries.map(entry => {
      const run = runs?.[entry.workflow];
      if (entry.app !== ACTIONS_APP_ID || run?.event !== 'pull_request' || !Array.isArray(run.jobs)) return null;
      return run.jobs.find(job => job?.name === entry.job) ?? null;
    }).filter(Boolean);
    if (jobs.some(job => job.status === 'completed' && job.conclusion === 'success')) continue;
    if (jobs.some(job => job.status !== 'completed')) lines.push(`${check} 未完成`);
    else if (jobs.length) { lines.push(`${check} 未通过`); failed = true; }
    else lines.push(`${check} 缺失`);
  }
  if (pull?.state !== 'open') lines.push('PR 未开着');
  else if (pull.draft !== false) lines.push('PR 是草稿');
  return { lines, failed };
}

// The comment's body: the marker first (the port finds its own comment by it), then the head and the unmet conditions.
const boardingBody = (headSha, lines, failed) => [BOARDING_COMMENT_MARKER,
  `上车门未过（head ${headSha.slice(0, 12)}），以下各项满足后下一拍进批：`, ...lines.map(line => `- ${line}`),
  ...(failed ? ['', '有未通过项：仍在队里；修好推新提交即可；同一 head 上的检查重跑转绿后，下一拍自动上车。'] : [])].join('\n');

// train.boardMember (K/ train-maintenance.mjs#observeSharedMember, boarding): the gate on one queued member. An unreadable head waits
// ({ ready: false, boarding: true }); the comment is help, never a gate: a failed write is ignored. -> { ready: true } |
// { ready: false, boarding: true } (E2: a finished red verdict or a still-waiting one — the member stays in the queue, skipped this tick).
export async function hostedBoardMember({ github, comments, boarding, executorAppId, member, pull }) {
  let runs, checks;
  try {
    const workflows = [...new Set(boarding.map(entry => entry.workflow))];
    // 块 H：先读检查运行，再按它们找运行（带条件的运行列表会滞后，github.mjs#readHeadWorkflowJobs）。
    const read = await github.readChecks(member.headSha);
    if (read?.complete !== true) return { ready: false, boarding: true };
    const jobs = await github.readHeadWorkflowJobs({ headSha: member.headSha, workflows, checks: read.checks });
    if (jobs?.complete !== true) return { ready: false, boarding: true };
    ({ runs } = jobs);
    ({ checks } = read);
  } catch { return { ready: false, boarding: true }; }
  const { lines, failed } = boardingVerdict({ boarding, runs, checks, pull, executorAppId });
  const note = async body => { try { await comments?.upsertBoardingComment({ pr: member.pr, body, create: lines.length > 0 }); } catch {} };
  if (!lines.length) {
    await note(`${BOARDING_COMMENT_MARKER}\n上车门已过（head ${member.headSha.slice(0, 12)}）。`);
    return { ready: true };
  }
  await note(boardingBody(member.headSha, lines, failed));
  return { ready: false, boarding: true };
}

// The hosted executor joins no first queue itself: the server queues a member when the hosted admission passes.
const HOSTED_ADMISSION = Object.freeze({ async evaluatePr() { fail('hosted_admission_is_the_servers'); } });

// One tick: stage 10, then, for a front batch whose S is green, stage 8 (land main), as a node runs them.
// boarding: the policy's boarding list (merge-admission-policy.mjs, BOARDING_DEFAULT until the policy file names one); comments: the
// port that writes the boarding comment (null: no comment, the gate decides the same).
export async function hostedTrainTick({ transport, github, landing, job, layerOfPaths, executorAppId = HOSTED_EXECUTOR_APP_ID, boarding = BOARDING_DEFAULT,
  comments = null, clock = Date.now, live = () => {} }) {
  const config = transport?.config;
  if (typeof transport?.command !== 'function' || !config || typeof layerOfPaths !== 'function'
    || !(Number.isSafeInteger(executorAppId) && executorAppId > 0) || !Array.isArray(boarding) || boarding.length === 0)
    fail('hosted_train_configuration_refused');
  // The executor App: K/ reads main's rules and the rulesets' bypass as this App and lands as it (乙′: executorAppId).
  const executor = { executorAppId };
  const flat = createSharedTrainPorts({ transport, config, github, landing, clock, ...executor });
  // 评论写失败进拍输出（规划第 1 节第 5 条）：不再被 catch {} 吞掉，只记账，不让这一拍抛或变红。
  const commentFailures = [];
  const noteFailure = (pr, e) => commentFailures.push({ pr, reason: String(e?.code ?? e?.message ?? e) });
  const note = async (pr, body) => { try { await comments?.upsertBoardingComment({ pr, body }); } catch (e) { noteFailure(pr, e); } };
  // 上车门评论的写失败进同一本账；门本身照旧只把评论当帮助（hostedBoardMember 内仍吞掉，不动门）。
  const gateComments = comments && typeof comments.upsertBoardingComment === 'function'
    ? { ...comments, upsertBoardingComment: async input => {
        try { return await comments.upsertBoardingComment(input); }
        catch (e) { noteFailure(input?.pr ?? null, e); throw e; }
      } } : comments;
  const batchEffects = { ...sharedBatchEffects({ flat, landing, github, executorAppId }), sharedBatchSource: config.sharedBatchSource === true,
    verifyMember: input => hostedVerifyMember({ github, layerOfPaths, repository: config.repository, ...input }),
    boardMember: input => hostedBoardMember({ github, comments: gateComments, boarding, executorAppId, ...input }),
    // 两条退回路都写退回评论，用独立标记（RELEASE_COMMENT_MARKER），不被上车门评论覆盖。
    noteProtectedChanged: ({ member, files }) => note(member.pr, [RELEASE_COMMENT_MARKER,
      `合成时退回（head ${member.headSha.slice(0, 12)}）：受保护文件在 main 上已被改过，合成的 S 中与本 PR head 不同：`,
      ...files.map(file => `- ${file}`), '', '请合入 main 后推新提交重新入队。'].join('\n')),
    noteMergeConflict: ({ member }) => note(member.pr, [RELEASE_COMMENT_MARKER,
      `合成时退回（head ${member.headSha.slice(0, 12)}）：与 main 或同批前序成员合并冲突。`,
      '', '请合入 main 后推新提交重新入队。'].join('\n')) };
  const trainV2 = sharedTrainRuntime({ transport, batchEffects, admission: HOSTED_ADMISSION, github, job, live, executorAppId });
  const stage10 = await runTrain({ job, github, native: {}, landing, trainV2, admission: HOSTED_ADMISSION, live, assertLive: live, clock,
    trainLanding: HOSTED_TRAIN_LANDING, ...executor });
  for (const h of Array.isArray(stage10.facts?.held) ? stage10.facts.held : [])
    await note(h.pr, `${BOARDING_COMMENT_MARKER}
认领将在 ${bj(h.hardDeadlineAt)} 到硬期限（不足 120 分钟），列车不开批。请重新认领并授权本提交后重新准入。`);
  const front = stage10.facts.openFrontBatch;
  if (stage10.facts.decision !== 'OPEN_FRONT_BATCH' || !front) {
    const result = { stage10: stage10.facts.decision, stage8: null, facts: stage10.facts,
      ...(stage10.facts.reason ? { reason: stage10.facts.reason } : {}),
      ...(commentFailures.length ? { commentFailures } : {}) };
    if (hostedStandby(result) && typeof landing?.probe === 'function') {
      // 待命期间试铸落地令牌，只铸不用；铸不出这一拍红，原因同取令牌 422 的格式。
      try { await landing.probe(); } catch (e) { result.reason = String(e?.code ?? e?.message ?? e); }
    }
    return result;
  }
  const jobs = batchJobsV2({ repo: config.repository, pr: front.pr, headSha: front.headSha, baseSha: front.baseSha, testSha: front.testSha,
    sourceManifestSha256: config.sourceManifestSha256, createdAt: iso(clock()), attempt: front.attempt });
  const shared = createSharedTrainPorts({ transport, config, github, landing, clock, ...executor });
  // A pushed landing writes no check (ADR 0018 §2 item 6): no journal, ledger or authority is read on this path.
  const publisher = createProductionControlPublisherV2({ github, journal: {}, admission: {}, assertLive: live, record() {}, authority: {},
    batchClaim: null, trainMode: 'on', trainV2: shared, trainLanding: HOSTED_TRAIN_LANDING, landing, clock, ...executor });
  try {
    const stage8 = await publisher.publishPair([jobs['control-admission'], jobs['control-merge-slot']], { waitUntil: clock() + STAGE8_WINDOW_MS });
    return { stage10: stage10.facts.decision, stage8: stage8.status, reason: stage8.reason ?? null,
      ...(Array.isArray(stage8.missing) ? { missing: stage8.missing } : {}), facts: stage10.facts,
      ...(commentFailures.length ? { commentFailures } : {}) };
  } finally { await shared.release().catch(() => {}); }
}

// The conclusions of a working train: nothing to do, a batch formed, composed, staged or waiting, a front batch landed, or its landing
// waiting for S's checks or finding main moved under it (the next tick takes it from there). Anything else (K/'s caught errors,
// unreadable rules, a refusal, an uncertain landing) is a failure: -> its reason, or null.
// Standing by is not a failure (PLAN-train-not-configured-20261201 §2.2): while main's rules are the scaffold ruleset alone, no ruleset
// carries the seal, so K/ parks before it forms anything (TRAIN_SOURCE_UNREADABLE with landing.route park and landing.missing exactly
// main_ruleset_unidentified: train-landing.mjs#landingRoute). The train waits for the final rules; any other park (the final rules
// lacking something) and a TRAIN_SOURCE_UNREADABLE without these landing facts stay failures.
const HOSTED_TICK_WORKING = Object.freeze(['NO_FRONT', 'TRAIN_FRONT_BATCH_RUNNING', 'OPEN_FRONT_BATCH']);
const HOSTED_LANDING_WAITING = Object.freeze(['TRAIN_LANDING_CHECKS_PENDING', 'RESIDENT_BASE_MOVED']);
// 待命：脚手架规则集下 park 且恰缺 main_ruleset_unidentified（PLAN-train-not-configured-20261201 §2.2）。
export const hostedStandby = result => result?.stage10 === 'TRAIN_SOURCE_UNREADABLE' && result?.facts?.landing?.route === 'park'
  && Array.isArray(result.facts.landing.missing) && result.facts.landing.missing.length === 1
  && result.facts.landing.missing[0] === 'main_ruleset_unidentified';
export function hostedTickFailure(result) {
  if (hostedStandby(result)) return typeof result.reason === 'string' ? result.reason : null;
  if (!HOSTED_TICK_WORKING.includes(result?.stage10)) return String(result?.stage10 ?? 'hosted_tick_without_conclusion');
  if (result.stage8 === 'SETTLED') return null;
  if (result.stage8 === null || result.stage8 === undefined)
    // 没有“无声停住”（PLAN 第 285 行）：这一拍没能前进又不属于等待时 facts 带着 reason（如
    // TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING），照旧报绿就是“列车拍照报绿”（12-02 #1469）。
    return typeof result?.reason === 'string' && result.reason ? result.reason : null;
  if (result.stage8 === 'BLOCKED' && HOSTED_LANDING_WAITING.includes(result.reason)) return null;
  return `${result.stage8}:${result.reason ?? 'none'}`;
}

// PR-B（PLAN-ji2-gaps-20261201 §4）：一拍先给 S 上跑完的运行记不稳账，再走列车 tick；记账失败只多一行日志，不拦一拍。
// T1 (PLAN-pr-to-merge-latency-20261202 §2 T1): every tick re-runs the admission of an open PR whose admission check failed with
// train_not_queued (hostedRequeue), not only a scheduled one. T3 (§2 T3): a scheduled tick that pushed the train (staging_send,
// landing_send) means the event that should have fired is missing: one schedule_progress log line, kept as a defect record.
const TRAIN_PROGRESS_ACTIONS = Object.freeze(['staging_send', 'landing_send']);
// 同拍循环（规划第 1 节第 1 条）：每拍在同一次运行里循环到无事可做，上限 8 步。本步有推进类动作或落地（stage8 SETTLED）
// 才走下一步；没有进展、hostedTickFailure 非空、或到 8 步就停。batch_release、batch_acquire、queue_acquire、
// queue_action_acquire、claim_lease_extend、work_release 与读类不算进展：续租每步都发（train-maintenance.mjs#keepMember 的
// queue_action_acquire/claim_lease_extend/work_release 三连），算了每拍都会转满 8 步。required_run_recovery_send 也不算：
// 重跑刚发出，本拍对这批已无事可做；再走一步会在 GitHub 显示第 2 次尝试之前读检查，把旧的那次 cancelled 当成“重跑也无结论”
// 当拍作废（块 B 的 waiting_checks 新段）。
export const HOSTED_TICK_MAX_STEPS = 8;
export const HOSTED_TICK_PROGRESS_ACTIONS = Object.freeze(['batch_reserve', 'batch_seal', 'batch_cleanup', 'batch_bisect',
  'staging_send', 'landing_send']);
export async function hostedBeat({ actions, rpc, repository, log = console.log, transport, openTransport = null, github, landing, job, layerOfPaths,
  executorAppId = HOSTED_EXECUTOR_APP_ID, boarding = BOARDING_DEFAULT, comments = null, clock = Date.now, live = () => {},
  event = null }) {
  try { await recordTrainFlaky({ actions, rpc, repository, log }); }
  catch (e) { log(JSON.stringify({ flaky: 'skipped', reason: String(e?.message ?? e) })); }
  // 循环前打开 transport 一次、各步共用；每步的本步动作记在 stepActions，全拍合并后的动作判 schedule_progress。
  const t = transport ?? (typeof openTransport === 'function' ? await openTransport() : null);
  const progressed = [], steps = [], commentFailures = [];
  let stepActions = [];
  const watched = t && typeof t.command === 'function' ? { ...t, command: async payload => {
    try { return await t.command(payload); }
    finally {
      if (payload?.action) stepActions.push(payload.action);
      if (TRAIN_PROGRESS_ACTIONS.includes(payload?.action)) progressed.push(payload.action);
    }
  } } : t;
  try {
    let result = null;
    for (let step = 0; step < HOSTED_TICK_MAX_STEPS; step++) {
      stepActions = [];
      result = await hostedTrainTick({ transport: watched, github, landing, job, layerOfPaths, executorAppId, boarding, comments, clock, live });
      steps.push({ stage10: result.stage10, stage8: result.stage8 ?? null, reason: result.reason ?? null, actions: [...stepActions] });
      if (Array.isArray(result.commentFailures)) commentFailures.push(...result.commentFailures);
      const advanced = stepActions.some(action => HOSTED_TICK_PROGRESS_ACTIONS.includes(action)) || result.stage8 === 'SETTLED';
      if (!advanced || hostedTickFailure(result) !== null) break;
    }
    // 返回最后一步的 result（走到哪、在等什么），steps 记本拍每一步做了什么；评论写失败跨步合并。
    return { ...result, steps, ...(commentFailures.length ? { commentFailures } : {}) };
  } finally {
    await hostedRequeue({ actions, log });
    if (event === 'schedule' && progressed.length)
      log(JSON.stringify({ schedule_progress: '本该触发的事件缺了', actions: [...new Set(progressed)] }));
  }
}

// C6 (T1): every tick re-runs the admission run of an open PR whose admission check failed with train_not_queued (same head). Attempts 1-2
// are re-run at once (a self-triggering loop is capped there); from the 3rd attempt on, the re-run waits an exponential backoff after the
// last attempt finished: 10 minutes (the cron */10 period), doubling, capped at 60 minutes (the hourly recheck pace), so a head stuck
// on a server-side cause is woken within an hour once the server is fixed, with at most one admission run per hour. An aid only: any
// failure is one log line.
export const REQUEUE_IMMEDIATE_ATTEMPTS = 3, REQUEUE_BACKOFF_MIN_MS = 10 * 60_000, REQUEUE_BACKOFF_MAX_MS = 60 * 60_000;
export function requeueDue(run, now) {
  if (run?.status !== 'completed' || !Number.isInteger(run.run_attempt)) return false;
  if (run.run_attempt < REQUEUE_IMMEDIATE_ATTEMPTS) return true;
  const finished = Date.parse(run.updated_at);
  if (!Number.isFinite(finished)) return false;
  const wait = Math.min(REQUEUE_BACKOFF_MAX_MS, REQUEUE_BACKOFF_MIN_MS * 2 ** Math.min(run.run_attempt - REQUEUE_IMMEDIATE_ATTEMPTS, 20));
  return now - finished >= wait;
}
export async function hostedRequeue({ actions, log = console.log, clock = Date.now }) {
  try {
    const prs = await actions.getJson('/pulls?state=open&per_page=100');
    for (const p of (Array.isArray(prs) ? prs : []).filter(x => !x.draft)) {
      const pr = p.number;
      try {
        const sha = p.head.sha;
        const runs = (await actions.getJson(`/commits/${sha}/check-runs?check_name=${APP_CHECK_NAME}&per_page=100`)).check_runs ?? [];
        const latest = runs.filter(r => r.app?.id === HOSTED_EXECUTOR_APP_ID).sort((a, b) => b.id - a.id)[0];
        if (latest?.conclusion !== 'failure' || !`${latest.output?.summary ?? ''}${latest.output?.text ?? ''}`.includes('train_not_queued')) continue;
        // K4: editing the title/body yields skipped admission runs; re-running one replays the skip, so take the newest non-skipped run
        // (as clued-work-admission.mjs does when it reads its own runs).
        const run = ((await actions.getJson(`/actions/workflows/clued-work-admission.yml/runs?head_sha=${sha}&per_page=20`)).workflow_runs ?? [])
          .filter(r => r?.conclusion !== 'skipped').sort((a, b) => b.id - a.id)[0];
        if (!requeueDue(run, clock())) continue;
        const response = await actions.post(`/actions/runs/${run.id}/rerun`);
        if (response?.status !== undefined && response.status !== 201) log(JSON.stringify({ requeue: 'skipped', pr, reason: `rerun_${response.status}` }));
      } catch (e) { log(JSON.stringify({ requeue: 'skipped', pr, reason: String(e?.message ?? e) })); }
    }
  } catch (e) { log(JSON.stringify({ requeue: 'skipped', reason: String(e?.message ?? e) })); }
}

// GITHUB_RUN_ID and attempt as a train run id (16-12 hex).
export function hostedRunId(env) {
  if (!/^[0-9]{1,20}$/.test(env.GITHUB_RUN_ID ?? '') || !/^[0-9]{1,6}$/.test(env.GITHUB_RUN_ATTEMPT ?? '1')) fail('hosted_train_run_id_missing');
  const h = createHash('sha256').update(`github-actions:${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT ?? '1'}`).digest('hex');
  return `${h.slice(0, 16)}-${h.slice(16, 28)}`;
}

async function installationOf(fetchImpl, repository, jwt) {
  const response = await fetchImpl(`https://api.github.com/repos/${repository}/installation`, { headers: { accept: 'application/vnd.github+json',
    authorization: `Bearer ${jwt}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'clued-train-hosted' } });
  const body = response.status === 200 ? await response.json() : null;
  if (!(Number.isSafeInteger(body?.id) && body.id > 0)) fail(`hosted_train_installation_unavailable:${response.status}`);
  return body.id;
}

// PR-A（PLAN-ji2-gaps-20261201 §5.1）：Actions 相关的读写用工作流自带令牌（GITHUB_TOKEN），不再向执行者 App 申请 actions。
export function actionsPort({ token, repository, fetchImpl = globalThis.fetch }) {
  if (typeof token !== 'string' || !token || !REPO.test(repository ?? '') || typeof fetchImpl !== 'function')
    fail('actions_port_configuration_refused');
  const root = `https://api.github.com/repos/${repository}`;
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28', 'user-agent': 'clued-train-hosted' };
  const request = async (route, options = {}) => {
    if (!route.startsWith('/') || route.includes('..')) fail('invalid_actions_route');
    const response = await fetchImpl(`${root}${route}`, { ...options, headers });
    if (response.status !== 200) throw Object.assign(new Error(`actions_github_${response.status}`), { status: response.status });
    return response;
  };
  return Object.freeze({
    async getJson(route) { return (await request(route)).json(); },
    async download(route) { return Buffer.from(await (await request(route, { redirect: 'follow' })).arrayBuffer()); },
    async post(route) {
      if (!route.startsWith('/') || route.includes('..')) fail('invalid_actions_route');
      const response = await fetchImpl(`${root}${route}`, { method: 'POST', headers });
      return response;
    },
  });
}

export async function main({ env = process.env, fetchImpl = globalThis.fetch, clock = Date.now } = {}) {
  const repository = env.GITHUB_REPOSITORY, repositoryId = Number(env.GITHUB_REPOSITORY_ID), workspace = env.GITHUB_WORKSPACE;
  const appId = Number(env.CLUED_ADMISSION_APP_ID), key = env.CLUED_ADMISSION_APP_PRIVATE_KEY;
  if (!REPO.test(repository ?? '') || !(Number.isSafeInteger(repositoryId) && repositoryId > 0) || !workspace
    || appId !== HOSTED_EXECUTOR_APP_ID || !key || !env.CLUED_CONTEXT_READ_TOKEN || !env.GITHUB_TOKEN) fail('hosted_train_environment_incomplete');
  const installationId = await installationOf(fetchImpl, repository, appJwt(appId, key, Math.floor(clock() / 1000)));
  const app = { repository, repositoryId, appId, installationId, privateKeyProvider: async () => key, fetchImpl, clock, hostedExecutor: true };
  const actions = actionsPort({ token: env.GITHUB_TOKEN, repository, fetchImpl });
  const github = createGitHubChecksPort({ ...app, actionsRequest: actions.getJson, actionsPost: actions.post,
    trainActorLogin: 'clued-admission[bot]' });
  const landing = createLandingPort(app);
  const rpc = async (name, input) => {
    const reply = await cluedRpc(fetchImpl, env, workspace, name, input);
    if (reply.status !== 200) fail(`hosted_train_rpc_${reply.status}`);
    return reply.body;
  };
  // 庚′ 尾段：先给 S 上跑完的运行记不稳账；放在打开托管通道之前，服务端拒列车时也照记。辅助功能出错只能“不做”：只多一行日志。
  const source = hostedTrainSource(workspace);
  const { policy, errors } = readPolicy(workspace);
  const readable = Boolean(policy) && !errors?.length;
  // An unreadable policy reads every change as protected (the stricter layer), as the admission does; its boarding list is then the
  // default one.
  const layerOfPaths = paths => (readable ? layerOf(paths, policy) : 'protected');
  const boarding = readable && Array.isArray(policy.boarding) ? policy.boarding : BOARDING_DEFAULT;
  // The boarding comment: the same App with pull_requests: write, in its own port (the reading port keeps read).
  const comments = createGitHubChecksPort({ ...app, includeCommentWrite: true });
  const now = clock();
  const job = makeTrainRun({ ...TRAIN_RUN_SHADOW_DEFAULTS, repo: repository, runId: hostedRunId(env), mode: 'on', onSince: iso(now),
    sweep: 'off', sourceManifestSha256: source, createdAt: iso(now) });
  const result = await hostedBeat({ actions, rpc, repository, openTransport: () => openHostedTransport({ rpc, repository, repositoryId,
    sourceManifestSha256: source }), github, landing, job, layerOfPaths, executorAppId: appId, boarding, comments, clock,
    event: env.GITHUB_EVENT_NAME ?? null });
  // 拍输出（规划第 1 节第 6 条）：steps 是本拍做了什么，其余是本拍走到哪、在等什么；评论写失败一并列出。
  console.log(JSON.stringify({ stage10: result.stage10, stage8: result.stage8, reason: result.reason ?? null, missing: result.missing ?? null,
    ...(Array.isArray(result.steps) ? { steps: result.steps } : {}), ...(result.commentFailures?.length ? { commentFailures: result.commentFailures } : {}),
    source }));
  return result;
}

if (import.meta.main) {
  // The tick is the train's only executor: the server refusing it (no hosted connection, the train not configured) is a failure
  // like any other, never a quiet exit; so is a conclusion that is not a working train's.
  main().then(result => {
    const failure = hostedTickFailure(result);
    if (failure) {
      console.error(`clued-train-hosted: ${failure}`);
      process.exitCode = 1;
    } else if (result.stage10 === 'TRAIN_SOURCE_UNREADABLE') console.log('clued-train-hosted: train_standby:main_ruleset_unidentified');
  }, error => {
    console.error(`clued-train-hosted: ${String(error?.code ?? error?.message ?? error)}`);
    process.exitCode = 1;
  });
}
