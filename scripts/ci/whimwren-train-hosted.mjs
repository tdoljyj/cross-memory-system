// The train tick (PLAN-cicd-endstate-v3-20261130 §1.2, §2.2 己′＋乙′): the merge train's only executor, one tick on a GitHub-hosted
// machine, run by .github/workflows/whimwren-train-hosted.yml. It is not resident and never waits for the required checks: it does
// what can be done now (form or take the batch, compose S, push whimwren-train/staging, read S's checks, land main or bisect) and
// exits; the next event (admission done, the boarding gate done, the required tests on S done, main moved, the hourly reverify)
// runs the next tick. It runs whether or not any node is on duty: no node is on its path. Two ticks never act together: the
// workflow runs one at a time, and the server keeps one open batch per target and refuses a second (ci_head_lease_held).
// The tick fails (exit 1) whenever its conclusion is not one of a working train (hostedTickFailure), K/'s caught errors included,
// so the run is red. When the tick on main has failed twice in a row and fails again, the workflow runs the newest code whose tick
// passed (scripts/ci/whimwren-train-rescue.mjs): a PR that broke the train cannot keep the PR that repairs it from landing. Any code takes
// over any open batch: the server keys batches by its own configured source, not by the code the tick runs (sharedBatchSource).
//
// It runs the node train's own code (K/ = work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2):
// stage 10 is runTrain over sharedTrainRuntime and sharedBatchEffects (train-maintenance.mjs), stage 8 the production control
// publisher over createSharedTrainPorts (train-shared-ports.mjs, publisher.mjs#landOneV2), assembled as a node's resident assembles
// them. Only three things differ, and they are passed in:
//   - the transport: the batch protocol's commands go to the server through the hosted connection, one action (hosted_train_command) of
//     clued_work_verify_v1, instead of a node's signed command port; the server answers them for its hosted executor row;
//   - the executor: the hosted admission App's installation tokens (its key is in the whimwren-admission environment), not this App; K/
//     reads main's rules and the rulesets' bypass as the App passed in (乙′: executorAppId);
//   - verifyMember while composing: the server admitted and queued each member (the hosted admission asks it), so the entry only
//     reads the member's paths for its layer; the server re-checks every member at batch_reserve and landing_prepare;
//   - the boarding gate (戊′, v3 §2.2): a member boards a new batch only when its head carries the hosted admission's success, every
//     light check of the policy's boarding list (by workflow, job and App) is green on it, and the PR is open and not a draft; the
//     unmet conditions, all of them, go into the head's whimwren-train-status (boarding_wait). That check is the only source of the
//     member's state; the three results (landed, released, boarding_failed) also send one PR comment as a notification (框架修订 44).
// No installation record, stage file or local state directory: everything a node keeps there is either fixed below
// (HOSTED_TRAIN_LANDING) or kept by the server (the batch, its intents, the queue).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_CHECK_NAME, MAIN_MERGE_CHECK_NAMES, appJwt, whimwrenRpc, executionEpochCurrent, VERIFY_RPC, withTransientRetry, retryBaseMs } from './whimwren-work-admission.mjs';
import { GATE_JOB, hostedAdmissionCheck, ranNothing } from '../runner/whimwren-runner-job-started.mjs';
import { postTrainResults, trainBringUp } from './whimwren-train-bring-up.mjs';
import { runRedPrReport } from './whimwren-red-pr-report.mjs';
import { hostedFallback, neverPickedUp, nodeRunnersReady, placement, qualifiedNodeRunners, unservedNodeJobs } from './allocation.mjs';
import { readFlakyZip, affectedEscape, failedCasesAt, logAffectedEscape, recordTrainFlaky } from './whimwren-train-flaky.mjs';
import { ACTIONS_APP_ID, BOARDING_DEFAULT, isCheckName, layerOf, parseModeLabel, readPolicy } from './merge-admission-policy.mjs';
import { refreshTrainStatus, sameTrainStatus, trainStatusPlan, trainStatusStale } from './whimwren-train-status.mjs';
import { createGitHubChecksPort, HOSTED_TRAIN_ACTOR_LOGINS } from '../../work/actions-hosted-migration/independent-ci-v1/src/github.mjs';
import { batchJobsV2 } from '../../work/actions-hosted-migration/independent-ci-v1/src/job-v2.mjs';
import { protectedTrainPort } from '../../work/actions-hosted-migration/independent-ci-v1/src/resident-v2/entry-runtime.mjs';
import { makeTrainRun, TRAIN_RUN_SHADOW_DEFAULTS } from '../../work/actions-hosted-migration/independent-ci-v1/src/resident-v2/train-run.mjs';
import { createProductionControlPublisherV2 } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/publisher.mjs';
import { BATCH_MAX_LIMIT } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing.mjs';
import { createLandingPort } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing-port.mjs';
import { runTrain, sharedBatchEffects, sharedTrainRuntime } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-maintenance.mjs';
import { createSharedTrainPorts } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-shared-ports.mjs';
import { MECHANICAL_CONFIG, MECHANICAL_WORKFLOW, mechanicalCandidates, mechanicalDispatches, parseMechanicalTrainConfig }
  from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-mechanical.mjs';
import { createMechanicalOn } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-mechanical-on.mjs';
import { needsNumber, precheck, treeDelta, verifyCandidate } from './train-mechanical-candidate.mjs';
import { spawnSync } from 'node:child_process';

export const HOSTED_TRAIN_RPC = VERIFY_RPC;
// The hosted executor's batch command (甲: one more action of the clued_work_verify_v1 branch; the mode value is hosted_train).
export const HOSTED_TRAIN_ACTION = 'hosted_train_command';
// The hosted admission App: the train's executor (v3 §1.3: the seal is pinned to it and it alone bypasses main's rules).
export const HOSTED_EXECUTOR_APP_ID = 5164952;
// The workflow_run triggers of whimwren-train-hosted.yml (by workflow name); main's push and a ten-minute schedule are the other two triggers. The boarding gate's light
// checks run in whimwren-boarding (戊′, v3 §1.3).
// B4 批三 PR-α（双认）：按工作流 name 触发的新旧名字都列（GitHub 允许列出暂不存在的 name）；旧名到 B8 删。
// 改名 B7（读侧新旧都认）：准入工作流的新 name whimwren-work-admission 也列上（工作流的 name 仍是旧名，写侧以后再换）。
export const HOSTED_TRAIN_TRIGGERS = Object.freeze(['whimwren-work-admission', 'whimwren-boarding', 'whimwren-required-tests',
  'whimwren-required-tests-windows', 'whimwren-train-mechanical']);
// A node reads this from its stage file train-landing.json; the hosted train has one: push, chained batches up to the limit.
export const HOSTED_TRAIN_LANDING = Object.freeze({ landing: 'push', batchMax: BATCH_MAX_LIMIT, batchChain: true, unreadable: false });
// Stage 8 checks once and exits (a node's STAGE8_CHECK_MS is its own bound for the same single look).
const STAGE8_WINDOW_MS = 90_000;
const TRAIN_PROTOCOL_VERSION = 2;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const K_SOURCE = 'work/actions-hosted-migration/independent-ci-v1/src';
const ENTRY = 'scripts/ci/whimwren-train-hosted.mjs';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const iso = ms => new Date(ms).toISOString();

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
  // PR-B（PLAN-merge-queue-endstate-20261204 §4.2）：probe 带回本项目节点的在班状态，拍末的 beat 报告用它判合格节点 runner。
  return Object.freeze({ ...port, config, fleet: Array.isArray(probe.fleet) ? probe.fleet : null });
}

// verifyMember while composing (sharedTrainRuntime): the member's own paths decide its layer. A protected change need not contain
// main's tip (戊′, v3 §6 卡点一): its protected paths go back to K/, which, once S is composed, sends the member back when one of them
// is in S otherwise than in its head (main changed the same file). Admission itself (claim, Grant) was decided by the server when it
// queued the member.
export async function hostedVerifyMember({ github, layerOfPaths, repository, member, pull }) {
  // 任务 54bf0ccd：每条失败都带码，组批循环据此跳过这一个成员并写明原因（不用 reason：那会被当成退回）。
  if (!SHA.test(pull?.base?.sha ?? '')) return { ready: false, code: 'BASE_SHA_INVALID' };
  let packet;
  try { packet = await github.readChangedPaths({ repo: repository, pr: member.pr, headSha: member.headSha, baseSha: pull.base.sha }); }
  catch (error) { return { ready: false, code: error?.code ?? 'CHANGED_PATHS_UNREADABLE' }; }
  if (packet?.complete !== true || packet.headSha !== member.headSha || !Array.isArray(packet.paths))
    return { ready: false, code: 'PACKET_INCOMPLETE' };
  const protectedLayer = layerOfPaths(packet.paths) === 'protected';
  return { ready: true, protectedLayer, protectedPaths: protectedLayer ? packet.paths.filter(file => layerOfPaths([file]) === 'protected') : [] };
}

// The boarding gate's verdict on one head (戊′, v3 §2.2), every unmet condition at once: -> { lines, failed, red }. lines are the unmet
// conditions (none: the head boards); failed is true when one of them is a finished red verdict (the front goes back; a head still
// waiting for a check, or a draft, stays queued). red（caa4e357）records the finished red checks of that kind —
// [{ check, workflow, runId, attempt, conclusion, jobs: [{ name, url }] }] — for the train-status check (boarding_failed); the admission
// line never enters it.
//   - admission: the newest whimwren-admission-verified check run on the head by the executor App, success;
//   - each light check of the boarding list (entries grouped by check: one green source suffices): in the newest pull_request run of the entry's workflow on the head, the job of the entry's name, success. A job of a
//     workflow run is GitHub Actions' (App 15368): an entry naming another App is never met here. A same-named check of another
//     workflow or another App is not read at all; an entry with parts (matrix part-name prefix, 9fa79920) whose aggregate job is not yet
//     done — or not in the run's job list at all while its parts still run (DESK 12-12: affected-tests only appears once every part is
//     done) — is red as soon as one of its parts is done and neither success nor skipped（分份红）; an entry without parts whose aggregate
//     job is absent stays 缺失;
//   - the PR open and not a draft.
const boardingRunOf = (runs, entry) => {
  const run = runs?.[entry.workflow];
  return run && typeof run === 'object' ? run : null;
};
export function boardingVerdict({ boarding, runs, checks, pull, executorAppId }) {
  const lines = [];
  const red = [];
  let failed = false;
  // 改名 B7 第 3 步：准入检查只认新名（merge-admission-policy.mjs#isCheckName）。
  const admission = (checks ?? []).filter(c => isCheckName(c?.name, APP_CHECK_NAME) && c.app?.id === executorAppId && c.head_sha === pull?.head?.sha)
    .sort((a, b) => b.id - a.id)[0];
  if (!admission) lines.push(`准入（${APP_CHECK_NAME}）缺失`);
  else if (admission.status !== 'completed') lines.push(`准入（${APP_CHECK_NAME}）未完成`);
  else if (admission.conclusion !== 'success') { lines.push(`准入（${APP_CHECK_NAME}）未通过`); failed = true; }
  const byCheck = new Map();
  for (const entry of boarding) byCheck.set(entry.check, [...byCheck.get(entry.check) ?? [], entry]);
  for (const [check, entries] of byCheck) {
    const rows = entries.map(entry => {
      const run = boardingRunOf(runs, entry);
      if (entry.app !== ACTIONS_APP_ID || run?.event !== 'pull_request' || !Array.isArray(run.jobs)) return null;
      return { entry, run, job: run.jobs.find(job => job?.name === entry.job) ?? null };
    }).filter(row => row);
    // 9fa79920 返修（DESK 12-12 实测，运行 48819976600）：聚合作业（affected-tests，needs 所有分份，if: always()）在分份还没跑完时
    // 不在 GitHub 的作业列表里。聚合缺席 ≠ 条目缺失：运行在（有 jobs 数组、pull_request）而条目带 parts 的，聚合作业缺席时仍按分份判；
    // 不带 parts 的条目仍要找到聚合作业，否则条目缺失（照旧走“缺失”那一支）。
    const jobs = rows.filter(row => row.job || (typeof row.entry.parts === 'string' && row.entry.parts));
    if (jobs.some(({ job }) => job && job.status === 'completed' && job.conclusion === 'success')) continue;
    if (jobs.some(({ job }) => !job || job.status !== 'completed')) {
      // 9fa79920（框架修订 33）：条目带 parts（分份作业名前缀）、聚合作业还没完成或缺席时，同一运行同一最新尝试里已有分份完成且非 success/skipped
      // ——聚合规则保证任一分份红聚合必红（测试对照 whimwren-boarding.yml）——就提前判红；其余分份照跑，运行结束时补齐完整红单。
      // 返修 1：同一检查的多个条目互为替代（merge-admission-policy.mjs:183），只有每个条目都"确定红"才判 failed。
      // 确定红 = 聚合作业已完成且结论不是 success，或聚合未完成/缺席但该条目带 parts 且它自己那次运行里有分份作业已完成且结论不是 success/skipped。
      // 任一条目未完成且没有红分份，仍写"未完成"。red.jobs 汇总所有红条目。
      const allRed = jobs.every(({ entry, run, job }) => {
        if (job && job.status === 'completed' && job.conclusion !== 'success') return true;
        if (typeof entry.parts === 'string' && entry.parts) {
          const partsRed = run.jobs.filter(row => row.name.startsWith(entry.parts) && row.status === 'completed' && row.conclusion !== 'success' && row.conclusion !== 'skipped');
          if (partsRed.length > 0) return true;
        }
        return false;
      });
      if (!allRed) {
        lines.push(`${check} 未完成`);
      } else {
        // Collect all red evidence from every entry for the red record.
        const allPartsRed = [];
        let firstConclusion = null;
        let firstWorkflow = jobs[0].entry.workflow;
        let firstRunId = jobs[0].run.runId ?? null;
        let firstAttempt = jobs[0].run.runAttempt ?? null;
        for (const { entry, run, job } of jobs) {
          if (job && job.status === 'completed' && job.conclusion !== 'success') {
            firstConclusion = firstConclusion ?? job.conclusion;
            allPartsRed.push({ name: job.name, url: job.url ?? null });
          } else if (typeof entry.parts === 'string' && entry.parts) {
            const partsRed = run.jobs.filter(row => row.name.startsWith(entry.parts) && row.status === 'completed' && row.conclusion !== 'success' && row.conclusion !== 'skipped');
            for (const row of partsRed) {
              firstConclusion = firstConclusion ?? row.conclusion;
              allPartsRed.push({ name: row.name, url: row.url ?? null });
            }
          }
        }
        const isAllAggregateDone = jobs.every(({ job }) => job && job.status === 'completed');
        if (isAllAggregateDone) {
          // All aggregates completed and non-success — standard finished-red path.
          lines.push(`${check} 未通过（${jobs[0].job.conclusion}）`);
        } else {
          lines.push(`${check} 未通过（分份红：${allPartsRed.map(row => `${row.name}`).join('、')}）`);
        }
        failed = true;
        red.push({ check, workflow: firstWorkflow, runId: firstRunId, attempt: firstAttempt, conclusion: firstConclusion,
          jobs: allPartsRed });
      }
    } else if (jobs.length) {
      // T5/T7（caa4e357）：这一支是确定性红（finished red verdict），除了 lines / failed 之外把红的检查、运行与作业收进 red
      // （{ check, workflow, runId, attempt, conclusion, jobs: [{ name, url }] }），由状态计划写成 boarding_failed 的运行段。
      // jobs 只列 completed 非 success 的作业；准入未通过不进 red（上面那一支）。
      const [{ entry, run, job }] = jobs;
      lines.push(`${check} 未通过（${job.conclusion}）`);
      failed = true;
      red.push({ check, workflow: entry.workflow, runId: run.runId ?? null, attempt: run.runAttempt ?? null, conclusion: job.conclusion ?? null,
        jobs: jobs.filter(({ job: row }) => row.status === 'completed' && row.conclusion !== 'success')
          .map(({ job: row }) => ({ name: row.name, url: row.url ?? null })) });
    }
    else lines.push(`${check} 缺失`);
  }
  if (pull?.state !== 'open') lines.push('PR 未开着');
  else if (pull.draft !== false) lines.push('PR 是草稿');
  return { lines, failed, red };
}

// 框架修订 34（PLAN-fad5fe9b-batching-20261212 §3 方案 b）：开着的、非草稿的 PR，其上车门工作流运行（entry 的 App、pull_request 事件、
// 有 jobs 数组）里未完成（job.status !== 'completed'）且带合法 startedAt 的作业中最早的 startedAt 字符串；作业范围是 name === entry.job，
// 或 entry.parts 是非空字符串时 name.startsWith(entry.parts)。没有则 null（没有开跑时刻就不让拍）。
export function boardingRunningSince({ boarding, runs, pull }) {
  if (pull?.state !== 'open' || pull.draft !== false) return null;
  let earliest = null;
  for (const entry of boarding) {
    const run = boardingRunOf(runs, entry);
    if (entry.app !== ACTIONS_APP_ID || run?.event !== 'pull_request' || !Array.isArray(run.jobs)) continue;
    for (const job of run.jobs) {
      if (job?.status === 'completed') continue;
      const inScope = job?.name === entry.job || typeof entry.parts === 'string' && entry.parts && String(job.name ?? '').startsWith(entry.parts);
      if (!inScope) continue;
      const at = job.startedAt;
      if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) continue;
      if (earliest === null || Date.parse(at) < Date.parse(earliest)) earliest = at;
    }
  }
  return earliest;
}

// train.boardMember (K/ train-maintenance.mjs#observeSharedMember, boarding): the gate on one queued member. An unreadable head waits
// ({ ready: false, boarding: true }); the unmet conditions go back as lines (块 C: no comment). -> { ready: true } |
// { ready: false, boarding: true } (E2: a finished red verdict or a still-waiting one — the member stays in the queue, skipped this tick).
export async function hostedBoardMember({ github, boarding, executorAppId, member, pull }) {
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
  const { lines, failed, red } = boardingVerdict({ boarding, runs, checks, pull, executorAppId });
  // lines 随结论带回（块 V1）：入口记进本拍的上车门结论，拍末写进列车状态检查（boarding_wait / boarding_failed）；K/ 不读它。
  // red（caa4e357）只在 lines 非空那一支带上；ready 那一支照旧不带。
  // 框架修订 34：门没过、没有终结红（failed / red 都空）时，把还在跑的轻检查里最早的 startedAt 带出去（running），组批前让拍用。
  // PLAN-fad5fe9b-train-batching-20261213 §3：ready 那一支带出 readyAt——该成员上车门各检查 completed_at 的最大值（最早就绪者的
  // 就绪时刻；读不出即 null），组批让拍判“最早就绪者距今是否不足 5 分钟”用。
  const running = lines.length && failed !== true && red.length === 0 ? boardingRunningSince({ boarding, runs, pull }) : null;
  if (!lines.length) {
    let readyAt = null;
    for (const check of checks) {
      const finished = Date.parse(check?.completed_at ?? '');
      if (!Number.isFinite(finished)) continue;
      if (readyAt === null || finished > readyAt) readyAt = finished;
    }
    return { ready: true, lines, ...(readyAt !== null ? { readyAt: new Date(readyAt).toISOString() } : {}) };
  }
  return lines.length ? { ready: false, boarding: true, lines, red, ...(running ? { running: { startedAt: running } } : {}) }
    : { ready: true, lines };
}

// The hosted executor joins no first queue itself: the server queues a member when the hosted admission passes.
// K10 noteEscape 的总时限（毫秒）。
export const ESCAPE_NOTE_TIMEOUT_MS = 30_000;

const HOSTED_ADMISSION = Object.freeze({ async evaluatePr() { fail('hosted_admission_is_the_servers'); } });

// One tick: stage 10, then, for a front batch whose S is green, stage 8 (land main), as a node runs them.
// boarding: the policy's boarding list (merge-admission-policy.mjs, BOARDING_DEFAULT until the policy file names one).
// gate（块 V1）：每判完一个成员的上车门回调一次 { pr, headSha, lines }（lines 空即已过），拍末写列车状态检查用；缺省不回调。
// bringUp（块 A，PLAN-train-drift-automerge-20261203 §2；框架修订 17）：({ pr, headSha }) -> whimwren-train-bring-up.mjs#trainBringUp 的结论。
// 合成后受保护文件漂移退回（batch_cleanup FRONT_NEEDS_MAIN_MERGE 带被挡成员与漂移文件 changedFiles，服务端接受）的同一步，runTrain
// 之后对该成员调一次：用执行者 App 把 main 合进 PR 并发 whimwren-main-merge 证明，之后准入、授权沿用、入队走现有链路。叠批块 1 的
// 合成前漂移预判退回（noteReturn 带非空受保护文件清单，随后 merge_slot_return 被服务端接受；用 queue_action_acquire purpose
// merge_slot_return 回的 work_key 对回成员）前提相同（测试合并提交的父恰为 [当前 main, head]），同样带起（块 A 独审返修 1）。
// 合成冲突退回（不带 changedFiles）与其他合成前退回不带起。带起不成（422、403、合并提交核不过）
// 只把原因随本步结论带出（bringUps），拍末写进退回成员 head 上的 whimwren-train-status（块 C 后不写 PR 评论），这一拍不红、不重试，
// 成员保持退回。缺省（null）不带起。
// stagingRoute、hostedRefused（托管兜底，PLAN-train-hosted-fallback-20261205 2.2、2.4）：一拍入口给的落点判定与被拒判定，缺省不判（照旧推 staging）。
// releaseStranded（PLAN-train-node-offline-park-20261205 2.3）：被拒作废后撤掉旧 S 上排着的运行，辅助，缺省不撤。
export async function hostedTrainTick({ transport: given, github, landing, job, layerOfPaths, executorAppId = HOSTED_EXECUTOR_APP_ID, boarding = BOARDING_DEFAULT,
  clock = Date.now, live = () => {}, gate = null, noteReturn = null, bringUp = null, log = null, flakyActions = null, stagingRoute = null,
  hostedRefused = null, releaseStranded = null, noteConflictReturn = null, mechanical = null }) {
  const config = given?.config;
  const drifted = new Map(), noted = new Map(), returning = new Map();
  const transport = typeof bringUp === 'function' && typeof given?.command === 'function' ? { ...given, command: async payload => {
    const reply = await given.command(payload);
    const accepted = reply && typeof reply === 'object' && reply.status !== 'rejected';
    const member = payload?.blockedMember;
    if (payload?.action === 'batch_cleanup' && payload.reason === 'FRONT_NEEDS_MAIN_MERGE' && member
      && Array.isArray(payload.changedFiles) && payload.changedFiles.length > 0 && accepted) drifted.set(`${member.pr}@${member.headSha}`, member);
    // 叠批块 1 的预判退回：租约的 work_key 对回成员（同 observeTrainReply），merge_slot_return 被接受且 noteReturn 记过漂移文件才带起。
    const result = accepted && reply.result && typeof reply.result === 'object' ? reply.result : reply;
    if (accepted && payload?.action === 'queue_action_acquire' && payload.purpose === 'merge_slot_return' && result?.status === 'leased'
      && typeof result.work_key === 'string') returning.set(result.work_key, `${payload.pr}@${payload.head_sha}`);
    if (accepted && payload?.action === 'merge_slot_return' && returning.has(payload.work_key) && result?.status !== 'rejected') {
      const key = returning.get(payload.work_key);
      if (noted.has(key)) drifted.set(key, noted.get(key));
    }
    return reply;
  } } : given;
  if (typeof transport?.command !== 'function' || !config || typeof layerOfPaths !== 'function'
    || !(Number.isSafeInteger(executorAppId) && executorAppId > 0) || !Array.isArray(boarding) || boarding.length === 0)
    fail('hosted_train_configuration_refused');
  // The executor App: K/ reads main's rules and the rulesets' bypass as this App and lands as it (乙′: executorAppId).
  const executor = { executorAppId };
  const routed = typeof stagingRoute === 'function' ? { stagingRoute } : {};
  const flat = createSharedTrainPorts({ transport, config, github, landing, clock, ...executor, ...routed });
  const noteEscapeOnce = async ({ member, testSha, stopped }) => {
    try {
      const entry = boarding.find(e => e?.job === 'affected-tests' && e.app === ACTIONS_APP_ID);
      if (!entry) return;
      const read = await github.readChecks(member.headSha);
      if (read?.complete !== true) return;
      const jobs = await github.readHeadWorkflowJobs({ headSha: member.headSha, workflows: [entry.workflow], checks: read.checks });
      if (jobs?.complete !== true) return;
      const run = boardingRunOf(jobs.runs, entry);
      const job = run?.event === 'pull_request' && Array.isArray(run.jobs) ? run.jobs.find(j => j?.name === entry.job) : null;
      const affected = job?.status === 'completed' ? job.conclusion : null;
      if (affected !== 'success' || stopped()) return;
      let failed = [], files = [];
      try { failed = await failedCasesAt({ actions: flakyActions, testSha }); } catch { failed = []; }
      try {
        const pull = await github.readPullRequest(member.pr);
        if (SHA.test(pull?.base?.sha ?? '')) {
          const packet = await github.readChangedPaths({ repo: config.repository, pr: member.pr, headSha: member.headSha, baseSha: pull.base.sha });
          if (packet?.complete === true && packet.headSha === member.headSha && Array.isArray(packet.paths)) files = packet.paths;
        }
      } catch { files = []; }
      if (stopped()) return;
      logAffectedEscape(log, affectedEscape({ affected, pr: member.pr, headSha: member.headSha, failed, files }));
    } catch { /* 只是记录 */ }
  };
  // 块 C（PLAN-train-f-leftovers-20261203 项 C）：上车门、退回（受保护文件漂移、合成冲突）、认领到期都不再写 PR 评论，只由拍末对账
  // 写进 head 上的 whimwren-train-status（boarding_wait / released）。
  const batchEffects = { ...sharedBatchEffects({ flat, landing, github, executorAppId }), sharedBatchSource: config.sharedBatchSource === true,
    ...(typeof hostedRefused === 'function' ? { hostedRefused } : {}),
    ...(typeof releaseStranded === 'function' ? { releaseStranded } : {}),
    // 任务 12758e2a：打开档的端口（train-mechanical-on.mjs）；没有它时列车与从前一样。
    ...(mechanical ? { mechanical } : {}),
    // 读不出的成员：原因写进它 head 上的 whimwren-train-status（覆盖上车门刚记的“已过门”）。
    verifyMember: async input => {
      const decision = await hostedVerifyMember({ github, layerOfPaths, repository: config.repository, ...input });
      if (typeof gate === 'function' && decision.ready !== true && decision.code) {
        try { gate({ pr: input.member.pr, headSha: input.member.headSha,
          lines: [`成员改动清单读不全（${String(decision.code).toUpperCase()}）`], red: [] }); } catch { /* 只是显示 */ }
      }
      return decision;
    },
    boardMember: async input => {
      const verdict = await hostedBoardMember({ github, boarding, executorAppId, ...input });
      if (typeof gate === 'function' && Array.isArray(verdict?.lines)) {
        try { gate({ pr: input.member.pr, headSha: input.member.headSha, lines: [...verdict.lines],
          red: Array.isArray(verdict.red) ? verdict.red : [] }); } catch { /* 只是显示 */ }
      }
      return verdict;
    },
    // K10 / A2（PLAN-pr-to-merge-latency-20261202 §2）：单成员终结红踢出之后，若该成员 head 上 affected-tests 是绿的，记一行 affected_escape。
    // 只是记录：任何一步出错都只“不做”，不抛、不让本拍变红、不挡合入。
    // 总时限 ESCAPE_NOTE_TIMEOUT_MS（30 秒）：超时按“不做”返回，定时器 unref 且收尾必清。
    noteEscape: async ({ member, testSha }) => {
      if (typeof log !== 'function') return;
      let timer, done = false;
      const limit = new Promise(resolve => { timer = setTimeout(resolve, ESCAPE_NOTE_TIMEOUT_MS); timer.unref?.(); });
      try { await Promise.race([noteEscapeOnce({ member, testSha, stopped: () => done }), limit]); } catch { /* 只是记录 */ } finally { done = true; clearTimeout(timer); }
    },
    // 叠批块 1：漂移预判退回（K/ train-maintenance.mjs#checkQueueBehindBatch）的受保护文件清单；只记，拍末对账用。
    noteReturn: input => {
      const member = input?.member;
      if (Number.isSafeInteger(member?.pr) && SHA.test(member?.headSha ?? '') && Array.isArray(input.changedFiles) && input.changedFiles.length > 0)
        noted.set(`${member.pr}@${member.headSha}`, { pr: member.pr, headSha: member.headSha });
      if (typeof noteReturn === 'function') noteReturn(input);
    } };
  const trainV2 = sharedTrainRuntime({ transport, batchEffects, admission: HOSTED_ADMISSION, github, job, live, executorAppId });
  // 任务 12758e2a：合成前退回的原因与当时的 main 不在请求里（只有摘要），在运行时端口上记下；服务端是否接受仍以请求回复为准。
  const trainPort = typeof noteConflictReturn !== 'function' || typeof trainV2.returnMember !== 'function' ? trainV2
    : { ...trainV2, returnMember: async input => { noteConflictReturn(input); return trainV2.returnMember(input); } };
  // 块 A：本步漂移退回成功的成员，各带起一次；结论随本步结论带出（bringUps），拍末写进该成员 head 上的 whimwren-train-status。
  // 放在 finally：退回已被服务端接受，runTrain 之后再抛错（这一拍照旧抛出、照旧红）也先带起，结论挂在抛出的错误上（bringUps），不留给人手。
  const bringUps = [];
  let stage10, thrown = null;
  try {
    stage10 = await runTrain({ job, github, native: {}, landing, trainV2: trainPort, admission: HOSTED_ADMISSION, live, assertLive: live, clock,
      trainLanding: HOSTED_TRAIN_LANDING, ...executor });
  } catch (e) { thrown = e; throw e; } finally {
    for (const member of drifted.values()) {
      let outcome;
      try { outcome = await bringUp({ pr: member.pr, headSha: member.headSha }); }
      catch (e) { outcome = { result: 'error', reason: String(e?.code ?? e?.message ?? e) }; }
      const mergedHeadSha = SHA.test(outcome?.merged_head_sha ?? '') ? outcome.merged_head_sha : null;
      const merged = outcome?.result === 'merged' && mergedHeadSha !== null;
      const reason = String(outcome?.reason ?? outcome?.result ?? 'none').slice(0, 400);
      bringUps.push({ pr: member.pr, headSha: member.headSha, result: merged ? 'merged' : String(outcome?.result === 'merged' ? 'error' : outcome?.result ?? 'error'),
        ...(mergedHeadSha ? { mergedHeadSha } : {}), ...(merged ? {} : { reason }) });
    }
    if (thrown && typeof thrown === 'object' && bringUps.length) try { thrown.bringUps = [...bringUps]; } catch { /* 只是显示 */ }
  }
  const front = stage10.facts.openFrontBatch;
  if (stage10.facts.decision !== 'OPEN_FRONT_BATCH' || !front) {
    const result = { stage10: stage10.facts.decision, stage8: null, facts: stage10.facts,
      ...(stage10.facts.reason ? { reason: stage10.facts.reason } : {}), ...(bringUps.length ? { bringUps } : {}) };
    if (hostedStandby(result) && typeof landing?.probe === 'function') {
      // 待命期间试铸落地令牌，只铸不用；铸不出这一拍红，原因同取令牌 422 的格式。
      try { await landing.probe(); } catch (e) { result.reason = String(e?.code ?? e?.message ?? e); }
    }
    return result;
  }
  const jobs = batchJobsV2({ repo: config.repository, pr: front.pr, headSha: front.headSha, baseSha: front.baseSha, testSha: front.testSha,
    sourceManifestSha256: config.sourceManifestSha256, createdAt: iso(clock()), attempt: front.attempt });
  const shared = createSharedTrainPorts({ transport, config, github, landing, clock, ...executor, ...routed });
  // A pushed landing writes no check (ADR 0018 §2 item 6): no journal, ledger or authority is read on this path.
  const publisher = createProductionControlPublisherV2({ github, journal: {}, admission: {}, assertLive: live, record() {}, authority: {},
    batchClaim: null, trainMode: 'on', trainV2: shared, trainLanding: HOSTED_TRAIN_LANDING, landing, clock, ...executor });
  try {
    const stage8 = await publisher.publishPair([jobs['control-admission'], jobs['control-merge-slot']], { waitUntil: clock() + STAGE8_WINDOW_MS });
    return { stage10: stage10.facts.decision, stage8: stage8.status, reason: stage8.reason ?? null,
      ...(Array.isArray(stage8.missing) ? { missing: stage8.missing } : {}), facts: stage10.facts,
      ...(bringUps.length ? { bringUps } : {}) };
  } finally { await shared.release().catch(() => {}); }
}

// The conclusions of a working train: nothing to do, a batch formed, composed, staged or waiting, a front batch landed, or its landing
// waiting for S's checks or finding main moved under it (the next tick takes it from there). Anything else (K/'s caught errors,
// unreadable rules, a refusal, an uncertain landing) is a failure: -> its reason, or null.
// Standing by is not a failure (PLAN-train-not-configured-20261201 §2.2): while main's rules are the scaffold ruleset alone, no ruleset
// carries the seal, so K/ parks before it forms anything (TRAIN_SOURCE_UNREADABLE with landing.route park and landing.missing exactly
// main_ruleset_unidentified: train-landing.mjs#landingRoute). The train waits for the final rules; any other park (the final rules
// lacking something) and a TRAIN_SOURCE_UNREADABLE without these landing facts stay failures.
const HOSTED_TICK_WORKING = Object.freeze(['NO_FRONT', 'TRAIN_FRONT_BATCH_RUNNING', 'TRAIN_QUEUE_WAITING', 'OPEN_FRONT_BATCH']);
const HOSTED_LANDING_WAITING = Object.freeze(['TRAIN_LANDING_CHECKS_PENDING', 'RESIDENT_BASE_MOVED']);
// 待命：脚手架规则集下 park 且恰缺 main_ruleset_unidentified（PLAN-train-not-configured-20261201 §2.2）。
export const hostedStandby = result => result?.stage10 === 'TRAIN_SOURCE_UNREADABLE' && result?.facts?.landing?.route === 'park'
  && Array.isArray(result.facts.landing.missing) && result.facts.landing.missing.length === 1
  && result.facts.landing.missing[0] === 'main_ruleset_unidentified';
export function hostedTickFailure(result) {
  if (hostedStandby(result)) return typeof result.reason === 'string' ? result.reason : null;
  if (!HOSTED_TICK_WORKING.includes(result?.stage10)) return String(result?.stage10 ?? 'hosted_tick_without_conclusion');
  if (result.stage8 === 'SETTLED') return null;
  // 批内必需检查全绿超时限仍没落地：停在可等待的原因上也要判红叫醒（674630b7）。本拍落成的已在上一行放过。
  if (result?.facts?.greenStale) return result.facts.greenStale;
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
// 当拍作废（块 B 的 waiting_checks 新段）。被服务端拒的（回复 status rejected）推进类动作也不算（任务 92483ad3：被拒的
// batch_reserve 记成进展，一拍转满 8 步而什么都没做）。
export const HOSTED_TICK_MAX_STEPS = 8;
export const HOSTED_TICK_PROGRESS_ACTIONS = Object.freeze(['batch_reserve', 'batch_seal', 'batch_cleanup', 'batch_bisect',
  'staging_send', 'landing_send']);
// reader（托管兜底）：一拍只读一次的可见性、runner 列表、节点登记（beatFacts），推 S 前判落点用，拍末报告共用；缺省不判落点。
export async function hostedBeat({ actions, rpc, repository, log = console.log, transport, openTransport = null, github, landing, job, layerOfPaths,
  executorAppId = HOSTED_EXECUTOR_APP_ID, boarding = BOARDING_DEFAULT, clock = Date.now, live = () => {},
  event = null, status = null, bringUp = null, reader = null, env = process.env, mechanical = null, mechanicalOn = null }) {
  try { await recordTrainFlaky({ actions, rpc, repository, log }); }
  catch (e) { log(JSON.stringify({ flaky: 'skipped', reason: String(e?.message ?? e) })); }
  // 循环前打开 transport 一次、各步共用；每步的本步动作记在 stepActions，全拍合并后的动作判 schedule_progress。
  const t = transport ?? (typeof openTransport === 'function' ? await openTransport() : null);
  const progressed = [], steps = [], bringUps = [], beatLines = [];
  const conflictBases = new Map(), mechanicalReturns = new Map();
  const trainLanding = mechanical?.mode === 'log' ? watchConflictBases(landing, conflictBases) : landing;
  let stepActions = [], stepRejected = [];
  // 块 V1：本拍看到的批视图（按 batchId，取最后一次）与结清事件（退队/回队、对分），拍末对账写列车状态检查用。只记，不改任何请求或回复。
  const observed = { views: new Map(), events: [], gates: new Map(), held: new Map(), landed: [], returning: new Map(), returned: [],
    returnFiles: new Map(), bringUps: new Map() };
  const remember = view => {
    if (typeof view?.batchId === 'string' && Array.isArray(view.members)) observed.views.set(view.batchId, structuredClone(view));
  };
  // 任务 92483ad3（PLAN-train-head-rank-stall-20261203 §3.1）：被服务端拒的动作照记进本步 actions，另记进 stepRejected，不算进展。
  const watched = t && typeof t.command === 'function' ? { ...t, command: async payload => {
    const before = typeof payload?.batchId === 'string' ? observed.views.get(payload.batchId) ?? null : null;
    let rejected = false;
    try {
      const reply = await t.command(payload);
      rejected = (reply?.result ?? reply)?.status === 'rejected';
      try { observeTrainReply(observed, payload, reply, before, remember); } catch { /* 只是显示 */ }
      return reply;
    } finally {
      if (payload?.action) {
        stepActions.push(payload.action);
        if (rejected) stepRejected.push(payload.action);
      }
      if (!rejected && TRAIN_PROGRESS_ACTIONS.includes(payload?.action)) progressed.push(payload.action);
    }
  } } : t;
  // 托管兜底（PLAN-train-hosted-fallback-20261205 2.2、2.4）：落点在推 S 前判（在班名单取本拍打开通道时 role_probe 带回的 fleet）；
  // 被拒只看本批：本批暂存引用是 staging-hosted，且 S 在这条分支上的运行里有作业没被接走就结束。只在定时拍作废重组，且一拍最多
  // 作废一次（按拍记，不按 S 记：每次重组 S 都是新 sha——GitHub 建合并提交带时间戳——按 S 记会每步作废一个新 S′ 直到步数上限），
  // 之后停放到下一个定时拍。本拍的判定（读不到为 null）进报告。
  // 节点掉线（PLAN-train-node-offline-park-20261205 2.2）：本批引用是 staging（缺省）时，同一个端口判“作业排在没有合格 runner 的
  // 节点组上”（unservedNodeJobs），或有作业没被接走就结束（neverPickedUp）；判中停放 node_runners_missing，并带上有排队作业的运行
  // （strandedRuns，作废后撤掉）。仓库公开（含读不到）时什么都不读；任何一处读不到都当“没被拒”。
  const stagingRoute = reader && typeof reader.stagingRoute === 'function' ? () => reader.stagingRoute(t?.fleet ?? null) : null;
  let refusedThisBeat = false;
  let hostedJudged = false, hostedVerdict = null;
  const refusal = (park, extra = {}) => {
    const retry = event === 'schedule' && !refusedThisBeat;
    if (retry) refusedThisBeat = true;
    return { refused: true, retry, park, ...extra };
  };
  const hostedRefused = async batch => {
    if (!SHA.test(batch?.testSha ?? '')) return { refused: false };
    const stagingRef = batch.stagingIntent?.stagingRef ?? NODE_STAGING_REF;
    if (stagingRef === HOSTED_STAGING_REF) {
      const runs = await stagingRuns(actions, batch.testSha, [HOSTED_STAGING_BRANCH]);
      hostedJudged = true;
      hostedVerdict = runs ? runs.some(run => run.jobs.some(neverPickedUp)) : null;
      return hostedVerdict === true ? refusal('hosted_refused') : { refused: false };
    }
    if (stagingRef !== NODE_STAGING_REF || !reader || typeof reader.qualified !== 'function') return { refused: false };
    const seen = await reader.visibility();
    if (seen === null || seen === 'public') return { refused: false };
    const qualified = await reader.qualified(t?.fleet ?? null);
    if (!Array.isArray(qualified)) return { refused: false };
    const runs = await stagingRuns(actions, batch.testSha, [NODE_STAGING_BRANCH]);
    if (!runs) return { refused: false };
    const strandedRuns = runs.filter(run => unservedNodeJobs({ jobs: run.jobs, qualified }).length > 0).map(run => run.id);
    if (!strandedRuns.length && !runs.some(run => run.jobs.some(neverPickedUp))) return { refused: false };
    return refusal('node_runners_missing', { strandedRuns });
  };
  // 被拒作废后撤掉旧 S 上还在排的运行（节点回来先接旧活、同 sha 并发组排队）。辅助：出错只是“不做”。
  const releaseStranded = async refused => {
    for (const id of Array.isArray(refused?.strandedRuns) ? refused.strandedRuns : []) {
      if (!Number.isSafeInteger(id) || id < 1) continue;
      try { await actions.post(`/actions/runs/${id}/cancel`); } catch { /* 不做 */ }
    }
  };
  const gate = ({ pr, headSha, lines, red }) => observed.gates.set(`${pr}@${headSha}`, { pr, headSha, lines, red });
  const noteReturn = ({ member, changedFiles }) => observed.returnFiles.set(`${member.pr}@${member.headSha}`,
    Array.isArray(changedFiles) ? changedFiles.filter(file => typeof file === 'string') : []);
  const noteConflictReturn = mechanical?.mode === 'log'
    ? ({ member, baseSha, reason }) => mechanicalReturns.set(`${member?.pr}@${member?.headSha}`, { base: baseSha, reason }) : null;
  try {
    let result = null;
    for (let step = 0; step < HOSTED_TICK_MAX_STEPS; step++) {
      stepActions = [];
      stepRejected = [];
      result = await hostedTrainTick({ transport: watched, github, landing: trainLanding, job, layerOfPaths, executorAppId, boarding, clock, live,
        mechanical: mechanical?.mode === 'on' ? mechanicalOn : null,
        gate, noteReturn, bringUp, log, flakyActions: actions, stagingRoute, hostedRefused, releaseStranded, noteConflictReturn });
      steps.push({ stage10: result.stage10, stage8: result.stage8 ?? null, reason: result.reason ?? null, actions: [...stepActions],
        ...(stepRejected.length ? { rejected: [...stepRejected] } : {}) });
      beatSummary(env, step, steps.at(-1), result, beatLines);
      for (const h of Array.isArray(result.facts?.held) ? result.facts.held : []) observed.held.set(`${h.pr}@${h.headSha}`, h);
      const front = result.facts?.openFrontBatch;
      if (result.stage8 === 'SETTLED' && front) observed.landed.push({ kind: 'landed', mainSha: front.testSha,
        members: Array.isArray(front.members) ? front.members : [{ pr: front.pr, headSha: front.headSha }] });
      // 块 A：带起结论跨步合并，并挂到本拍记下的同一成员的退回事件上，拍末写进它 head 上的 whimwren-train-status（下一步）。
      for (const b of Array.isArray(result.bringUps) ? result.bringUps : []) {
        bringUps.push(b);
        observed.bringUps.set(`${b.pr}@${b.headSha}`, b);
        for (const e of observed.events) if (e?.kind === 'cleanup' && e.reason === 'FRONT_NEEDS_MAIN_MERGE' && e.blocked?.pr === b.pr
          && e.blocked?.headSha === b.headSha) e.bringUp = b;
      }
      // 被拒的不算进展（同一动作本步既有被拒又有受理时，受理的那次照算）。
      const accepted = [...stepActions];
      for (const action of stepRejected) accepted.splice(accepted.indexOf(action), 1);
      const advanced = accepted.some(action => HOSTED_TICK_PROGRESS_ACTIONS.includes(action)) || result.stage8 === 'SETTLED';
      if (!advanced || hostedTickFailure(result) !== null) break;
    }
    // 块 V1：拍末对账写列车状态检查。它是显示不是门：写失败不改本拍结论，只记进 statusFailures，下一拍对账自然补上。
    const reconciled = status ? await reconcileTrainStatus({ transport: t, github, status, repository, clock,
      reason: typeof result?.reason === 'string' ? result.reason : null, observed }) : { failures: [], members: null };
    const statusFailures = reconciled.failures;
    // 返回最后一步的 result（走到哪、在等什么），steps 记本拍每一步做了什么。
    // 块 A：本拍各步的带起结论跨步合并（最后一步带了 bringUps 时合并后的必非空，同名覆盖它）。
    // 任务 5fb01d08：本拍计划里每个成员的 {pr,state,title}（拍末报告 members 的来源）；对账没跑或读不出服务端状态时为 null。
    return { ...result, steps, statusMembers: reconciled.members, ...(statusFailures.length ? { statusFailures } : {}), ...(bringUps.length ? { bringUps } : {}),
      ...(reconciled.notices?.length ? { statusNotices: reconciled.notices } : {}),
      ...(hostedJudged ? { hostedRefused: hostedVerdict } : {}) };
  } catch (e) {
    // 块 A 独审返修 2：某一步抛错时，前面各步已做的带起也挂到错误上（入口拒绝分支打印），这一拍照旧抛出。
    if (bringUps.length && e && typeof e === 'object')
      try { e.bringUps = [...bringUps, ...(Array.isArray(e.bringUps) ? e.bringUps : [])]; } catch { /* 只是显示 */ }
    throw e;
  } finally {
    // 任务 889bc340：各步那一行拍末合成恰好一条 notice（经 API 的 check-run annotations 读得到）。辅助：出错只跳过。
    try { const notice = beatNotice(beatLines); if (notice) log(notice); } catch { /* 只是显示 */ }
    await hostedRequeue({ actions, rpc, repository, log });
    await hostedGateRerun({ actions, log, clock });
    await dispatchMechanical({ actions, config: mechanical, events: [...observed.events, ...returnEvents(observed, mechanicalReturns)],
      conflictBases, log });
    if (event === 'schedule' && progressed.length)
      log(JSON.stringify({ schedule_progress: '本该触发的事件缺了', actions: [...new Set(progressed)] }));
  }
}

// 任务 12758e2a：服务端接受了的合成前退回，补上原因与 main，写成同 batch_cleanup 事件一样的形状。
function returnEvents(observed, returns) {
  return observed.returned.flatMap(member => {
    const key = `${member.pr}@${member.headSha}`, noted = returns.get(key);
    return noted ? [{ kind: 'cleanup', reason: noted.reason, base: noted.base, files: observed.returnFiles.get(key) ?? [],
      blocked: member, batch: { members: [member] } }] : [];
  });
}

// 任务 12758e2a：记下每个没合进临时链的 head 是撞在哪一步提交上的，其余原样透传。
function watchConflictBases(landing, bases) {
  if (typeof landing?.prepareBatchTmp !== 'function' || typeof landing.mergeIntoBatchTmp !== 'function') return landing;
  let last = null;
  return { ...landing,
    prepareBatchTmp: async input => { last = input?.baseSha ?? null; return landing.prepareBatchTmp(input); },
    mergeIntoBatchTmp: async input => {
      const merged = await landing.mergeIntoBatchTmp(input);
      if (merged?.status === 201) last = merged.sha ?? null;
      else if (merged?.status === 409 && last) bases.set(input.headSha, last);
      return merged;
    } };
}

// 任务 12758e2a（ComponentVersioning v0.5 §2）：本拍被退回给人的撞车成员，各派一次无密钥的试算（只记“本来会怎么处理”，不改
// 退回本身）。派过几次看该工作流最近 100 次运行名。辅助功能：读不到、派不出只记日志，从不抛。
async function dispatchMechanical({ actions, config, events, conflictBases, log }) {
  // 打开档在组链时当场处理（train-mechanical-on.mjs），这里只服务只记录档。
  if (!config || config.mode !== 'log') return;
  try {
    const candidates = mechanicalCandidates(events, conflictBases);
    if (!candidates.length) return;
    const route = `/actions/workflows/${MECHANICAL_WORKFLOW}`;
    const limit = () => ({ signal: AbortSignal.timeout(10_000) });
    const read = await actions.getJson(`${route}/runs?per_page=100`, limit());
    const titles = Array.isArray(read?.workflow_runs) ? read.workflow_runs.map(run => run?.display_title) : null;
    for (const c of mechanicalDispatches({ config, candidates, titles })) {
      const response = c.run ? await actions.post(`${route}/dispatches`,
        { ref: 'main', inputs: { pr: String(c.pr), head: c.head, previous: c.previous, main: c.main, trigger: c.trigger } }, limit()) : null;
      log(JSON.stringify({ train_mechanical: { pr: c.pr, head: c.head, previous: c.previous, reason: c.reason,
        dispatched: response ? response.status : null } }));
    }
  } catch (e) { log(JSON.stringify({ train_mechanical: 'skipped', reason: String(e?.code ?? e?.message ?? e) })); }
}

// 任务 889bc340（PLAN-cebb0699 方案 B）：每一步之后追加一行 {step, action, reason, wait, batch, members}（外加 stage10、stage8、held）到
// GITHUB_STEP_SUMMARY，“拍成功但没组批”能从摘要直接读到原因；同一行 JSON 也攒进 lines，拍末由 beatNotice 合成一条 notice。
// 辅助：没设变量不写文件，写失败只跳过，不改拍的结论。
function beatSummary(env, step, entry, result, lines) {
  try {
    const front = result.facts?.openFrontBatch;
    const wait = result.facts?.wait ?? null;
    const members = front ? (Array.isArray(front.members) ? front.members.map(m => m?.pr) : [front.pr]) : (wait?.batch?.members ?? []);
    const held = Array.isArray(result.facts?.held) ? result.facts.held : [];
    const line = JSON.stringify({ step: step + 1, action: entry.actions, reason: entry.reason,
      wait: wait ? { code: wait.code, prs: wait.prs ?? [], red: wait.red ?? [],
        ...(wait.reason ? { reason: wait.reason } : {}), ...(wait.notReady ? { notReady: wait.notReady } : {}) } : null,
      batch: front?.batchId ?? front?.testSha ?? wait?.batch?.batchId ?? null, members, stage10: entry.stage10, stage8: entry.stage8, ...(held.length ? { held } : {}) });
    lines.push(line);
    const file = env?.GITHUB_STEP_SUMMARY;
    if (typeof file === 'string' && file) fs.appendFileSync(file, `- ${line}
`);
  } catch { /* 只是显示 */ }
}

// 任务 889bc340：本拍各步那一行（beatSummary 的同一个 JSON）合成恰好一条 GitHub 工作流命令 notice（只一条，避开每步 10 条注解的
// 上限）。步骤摘要只有网页能看，notice 进 check-run 的 annotations，经 API 读得到（#1652 合入后首拍 48724145928 的 output 为空）。
// 消息按工作流命令规则转义：% -> %25，回车 -> %0D，换行 -> %0A，各步以 %0A 连接。没有步骤 -> null（不输出）。
// 独审返修问题 1：runner 把注解消息截到前 4096 个字符，截掉的是最后一步。转义前按未转义长度控在上限内：从最前面的步骤丢，
// 用一行“前 N 步略（见步骤摘要）”代替，最后一步完整保留。
const NOTICE_MESSAGE_MAX = 4096; // actions/runner 注解消息上限（ExecutionContext.cs _maxIssueMessageLength）
export function beatNotice(lines) {
  if (!Array.isArray(lines) || !lines.length) return null;
  const kept = [...lines];
  let skipped = 0;
  const body = () => (skipped ? [`前 ${skipped} 步略（见步骤摘要）`, ...kept] : kept).join('\n');
  while (kept.length > 1 && body().length > NOTICE_MESSAGE_MAX) { kept.shift(); skipped++; }
  const message = body().replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  return `::notice title=列车拍每步结论::${message}`;
}

// 块 V1：一条服务端回复里看到的批视图与结清事件。batch_cleanup 记清掉的那一批（取它清之前的视图）、原因、被挡成员与受保护文件；
// batch_bisect 记被拆的父批。被拒的回复不算。
// 返修 R1：合成前退回（K/ train.returnMember：queue_action_acquire purpose merge_slot_return 取得租约，再 merge_slot_return）记成
// returned 事件（成员）；原因码不在请求里（只有摘要），拍末读 PR 定夺（reconcileTrainStatus）。
function observeTrainReply(observed, payload, reply, before, remember) {
  if (!reply || typeof reply !== 'object' || reply.status === 'rejected') return;
  const action = payload?.action;
  const result = reply.result && typeof reply.result === 'object' ? reply.result : reply;
  if (action === 'queue_action_acquire' && payload.purpose === 'merge_slot_return' && result.status === 'leased'
    && typeof result.work_key === 'string') observed.returning.set(result.work_key, { pr: payload.pr, headSha: payload.head_sha });
  if (action === 'merge_slot_return' && observed.returning.has(payload.work_key) && result.status !== 'rejected')
    observed.returned.push(observed.returning.get(payload.work_key));
  if (action === 'batch_cleanup') {
    observed.events.push({ kind: 'cleanup', reason: payload.reason ?? null, batch: before ?? { batchId: payload.batchId, members: [] },
      blocked: payload.blockedMember ?? null, base: payload.observedBaseSha ?? null, files: Array.isArray(payload.changedFiles) ? [...payload.changedFiles] : [] });
    if (typeof payload.batchId === 'string') observed.views.delete(payload.batchId);
  } else if (action === 'batch_bisect' && before) observed.events.push({ kind: 'bisected', batch: before });
  for (const view of [reply, reply.sibling, reply.successor]) remember(view);
}

// 块 V1：S 上检查的证据（Actions 的检查，每个名取最新一条，加上批登记的必需运行的检查名）：都已完成即 finished；有不是 success 的即
// 失败作业（链接是那条检查的页面）；失败用例取失败检查的 failure 级注解中标题含 new failure 的前 20 条。读不出 -> null。
async function trainEvidence({ github, repository, batch }) {
  const read = await github.readChecks(batch.testSha);
  if (read?.complete !== true || !Array.isArray(read.checks)) return null;
  const latest = new Map();
  for (const check of read.checks) {
    if (check?.app?.id !== ACTIONS_APP_ID || typeof check.name !== 'string') continue;
    const seen = latest.get(check.name);
    if (!seen || check.id > seen.id) latest.set(check.name, check);
  }
  const names = new Set([...latest.keys(), ...(Array.isArray(batch.requiredRuns) ? batch.requiredRuns : []).map(run => run?.checkName)
    .filter(name => typeof name === 'string')]);
  const rows = [...names].map(name => latest.get(name) ?? null);
  const finished = rows.length > 0 && rows.every(check => check?.status === 'completed');
  const failedRows = rows.filter(check => check?.status === 'completed' && check.conclusion !== 'success');
  const failures = [];
  for (const check of failedRows) {
    if (failures.length >= 20 || check.conclusion !== 'failure' || typeof github.readCheckAnnotations !== 'function') continue;
    try {
      const notes = await github.readCheckAnnotations(check.id);
      for (const note of Array.isArray(notes) ? notes : [])
        if (note?.annotation_level === 'failure' && /new failure/.test(note.title ?? '') && typeof note.message === 'string')
          failures.push(note.message.split('\n')[0]);
    } catch { /* 读不出注解只少列用例 */ }
  }
  return { finished, green: finished && failedRows.length === 0, failures: failures.slice(0, 20),
    failed: failedRows.map(check => ({ name: check.name, checkRunId: check.id,
      url: typeof check.html_url === 'string' && check.html_url.startsWith('https://github.com/') ? check.html_url
        : `https://github.com/${repository}/runs/${check.id}` })) };
}

// 块 V1（规划 §2）：拍末对账。读服务端此刻的队列与未结批，加上本拍看到的结清事件和上车门结论，算出每个成员该有的那条
// whimwren-train-status（whimwren-train-status.mjs#trainStatusPlan），与 head 上现有的最新一条不同才写。从不抛：每个读写失败记一条
// { pr, reason } 返回（pr 为 null 表示整拍读不出服务端状态）。
// 块 V2（规划 §2.7，任务 bd07572d）：结清（退队、落地）那一拍写失败时成员已离队离批，下一拍的队列与未结批里都没有它。服务端
// work_pending 的 settled 带回近 24 小时结清的成员（M/20261203150000）；本拍没见到、head 上最新一条也还不是该终态的，按它重放
// 当拍的结清事件算出同一条内容补写。已是该终态的只读不写。
// 任务 5fb01d08：返回 { failures, members }。members 是每个成员 PR 上那条检查现在该有的 {pr, state, title}：取 trainStatusPlan 的同一产物
// （不另算）；计划没改写的（在队、本拍没判门、上一条是 boarding_*）取它检查上现有的那条。整拍读不出服务端状态时 members 为 null。
export async function reconcileTrainStatus({ transport, github, status, repository, clock = Date.now, reason = null,
  observed = { views: new Map(), events: [], gates: new Map(), held: new Map(), landed: [], returning: new Map(), returned: [] } }) {
  const failures = [], notices = [];
  let members = null;
  const failed = (pr, e) => failures.push({ pr, reason: String(e?.code ?? e?.message ?? e) });
  try {
    const call = (action, fields = {}) => transport.command({ ...fields, action, scope: transport.scope?.contextKey,
      repository: transport.config?.repository ?? repository, protocol_version: TRAIN_PROTOCOL_VERSION });
    const pending = await call('work_pending');
    if (pending?.status !== 'ok') fail(`train_status_pending_${pending?.status ?? 'unreadable'}`);
    const ids = Array.isArray(pending.active_batch_ids) ? pending.active_batch_ids
      : typeof pending.active_batch_id === 'string' ? [pending.active_batch_id] : [];
    const batches = [];
    for (const batchId of ids) {
      const view = await call('batch_read', { batchId });
      if (view?.batchId === batchId && Array.isArray(view.members)) batches.push(view);
    }
    const events = [...observed.events, ...observed.landed];
    // 返修 R1：合成前退回的成员，读一次 PR：还开着且 head 没变，是 FRONT_NEEDS_MAIN_MERGE 退回（托管路径合成前退回只有这一种带
    // head 的原因），按被挡成员退队写；已关或 head 已换（PR_NOT_OPEN_OR_CHANGED）不往旧 head 补写。读不出也不写，只记一条。
    // 块 A 独审返修 1：本拍带起过的成员（叠批块 1 预判退回）head 已换成带起出的新 head（merged），或 update-branch 已受理而新 head
    // 未确认（unconfirmed，GitHub 随后才推上去）时，仍往旧 head 写 released，带上带起结论。
    for (const member of observed.returned ?? []) {
      try {
        const key = `${member.pr}@${member.headSha}`;
        const bringUp = observed.bringUps?.get(key) ?? null;
        const pull = await github.readPullRequest(member.pr);
        const head = pull?.head?.sha;
        const ours = head === member.headSha || bringUp?.result === 'merged' && head === bringUp.mergedHeadSha
          || bringUp?.result === 'unconfirmed';
        if (pull?.state === 'open' && ours)
          events.push({ kind: 'cleanup', reason: 'FRONT_NEEDS_MAIN_MERGE', batch: { batchId: null, members: [member] }, blocked: member,
            files: observed.returnFiles?.get(key) ?? [], ...(bringUp ? { bringUp } : {}) });
      } catch (e) { failed(member.pr, e); }
    }
    const queue = Array.isArray(pending.queue) ? pending.queue : [];
    const held = [...observed.held.values()];
    // 任务 92483ad3（§3.3）：本拍判过的门全部传下去，已过门的（lines 为空）让状态计划把旧的 boarding_wait 刷掉。
    const gates = [...observed.gates.values()];
    const keyOf = row => `${row.pr}@${row.headSha}`;
    const candidates = new Map();
    const add = row => { if (Number.isSafeInteger(row?.pr) && /^[0-9a-f]{40}$/.test(row?.headSha ?? '')) candidates.set(keyOf(row), row); };
    [...queue, ...held, ...gates, ...batches.flatMap(b => b.members), ...events.flatMap(e => [...(e.members ?? []), ...(e.batch?.members ?? [])])]
      .forEach(add);
    // 块 V2：本拍已见到的成员按本拍算；settled 只补其余的。
    // 任务 5a93b325：服务端辅助统计没取到（答 null，不是没有）时记一条，本拍不补写、不改结论。
    if (pending.settled === null) failed(null, 'train_settled_unread');
    const settled = (Array.isArray(pending.settled) ? pending.settled : []).filter(row => ['released', 'landed'].includes(row?.state)
      && Number.isSafeInteger(row.pr) && /^[0-9a-f]{40}$/.test(row.headSha ?? '') && !candidates.has(keyOf(row)));
    settled.forEach(add);
    const current = {}, previous = {};
    for (const [key, { pr, headSha }] of candidates) {
      try {
        current[key] = await status.readTrainStatus({ pr, headSha });
        if (current[key]?.text) try { previous[key] = JSON.parse(current[key].text); } catch { /* 读不懂当没有 */ }
      } catch (e) { current[key] = undefined; failed(pr, e); }
    }
    const stale = settled.filter(row => current[keyOf(row)] !== undefined && previous[keyOf(row)]?.state !== row.state);
    // 块 A 独审返修 2：补写 FRONT_NEEDS_MAIN_MERGE 退队时读一次 PR。head 已换、新 head 上有执行者 App 的 main-merge 证明成功
    // （external_id 的 from 是这个旧 head）即当拍已带起，补写带起结论；head 已换而没有证明的不往旧 head 补写（同返修 R1），
    // 免得写出相反的“合入 main 后推新提交”。读不出也不写，只记一条，下一拍再补。
    const healing = [], healEvents = [];
    for (const row of stale) {
      const event = settledEvent(row);
      if (event.kind === 'cleanup' && row.reason === 'FRONT_NEEDS_MAIN_MERGE') {
        try {
          const head = (await github.readPullRequest(row.pr))?.head?.sha;
          if (SHA.test(head ?? '') && head !== row.headSha) {
            if (!await mainMergeProven({ github, pr: row.pr, from: row.headSha, head })) continue;
            event.bringUp = { pr: row.pr, headSha: row.headSha, result: 'merged', mergedHeadSha: head };
          }
        } catch (e) { failed(row.pr, e); continue; }
      }
      healing.push(row);
      healEvents.push(event);
    }
    const evidence = {};
    const wanted = [...batches.filter(b => b.state === 'waiting_checks'), ...[...events, ...healEvents].flatMap(e => e.kind === 'bisected' ? [e.batch]
      : e.kind === 'cleanup' && ['TRAIN_LANDING_CHECK_FAILED', 'TRAIN_CHECK_UNDETERMINED_REPEATED'].includes(e.reason) ? [e.batch] : [])];
    for (const batch of wanted) {
      if (!/^[0-9a-f]{40}$/.test(batch?.testSha ?? '') || Object.hasOwn(evidence, batch.testSha)) continue;
      try { evidence[batch.testSha] = await trainEvidence({ github, repository, batch }); }
      catch { evidence[batch.testSha] = null; }
    }
    const at = new Date(clock()).toISOString();
    const plan = trainStatusPlan({ repository, at, queue, held, gates, batches, events, evidence, previous, reason });
    // 补写的成员单独算一遍（只取它们自己那一条：重放的退回事件不改同批其他成员的状态）。
    const healKeys = new Set(healing.map(keyOf));
    if (healKeys.size) plan.push(...trainStatusPlan({ repository, at, events: healEvents, evidence, previous })
      .filter(entry => healKeys.has(keyOf(entry))));
    const reported = new Map(plan.map(entry => [entry.pr, { pr: entry.pr, state: entry.state, title: entry.title }]));
    for (const [key, { pr }] of candidates) {
      const line = current[key];
      if (!reported.has(pr) && typeof previous[key]?.state === 'string' && typeof line?.title === 'string')
        reported.set(pr, { pr, state: previous[key].state, title: line.title });
    }
    members = [...reported.values()].sort((a, b) => a.pr - b.pr);
    for (const entry of plan) {
      const key = `${entry.pr}@${entry.headSha}`;
      if (!Object.hasOwn(current, key) || current[key] === undefined) continue;
      // 内容没变也要在心跳到点时重写一次（任务 86ff3f0b §2.3）。
      if (sameTrainStatus(current[key], entry) && !trainStatusStale(current[key], at)) continue;
      try {
        await status.upsertTrainStatus({ pr: entry.pr, headSha: entry.headSha, status: entry.status, conclusion: entry.conclusion,
          title: entry.title, summary: entry.summary, text: entry.text, detailsUrl: entry.detailsUrl, current: current[key] });
        // 结果（已合入、已退队、上车门红）的检查写成了才通知；没变的不重写，也就不再通知。
        if (entry.status === 'completed') notices.push({ pr: entry.pr, headSha: entry.headSha, state: entry.state,
          batchId: entry.json.batchId, headline: entry.headline, next: entry.json.next, detailsUrl: entry.detailsUrl });
      } catch (e) { failed(entry.pr, e); }
    }
    // 还在队里或批里、本拍没给出内容的成员（门没判、上一条是 boarding_wait）：心跳到点只换时间。
    const planned = new Set(plan.map(keyOf));
    for (const row of [...queue, ...batches.flatMap(b => b.members)]) {
      const key = keyOf(row ?? {});
      if (planned.has(key) || !trainStatusStale(current[key], at)) continue;
      planned.add(key);
      try {
        await status.upsertTrainStatus({ pr: row.pr, headSha: row.headSha, ...refreshTrainStatus(current[key], at), current: current[key] });
      } catch (e) { failed(row.pr, e); }
    }
  } catch (e) { failed(null, e); members = null; }
  return { failures, members, notices };
}

// 块 A 独审返修 2：head 上有执行者 App 发的、从 from 带起出来的 main-merge 证明成功（只认新名 whimwren-main-merge，改名 B7 第 3 步起旧名不认）（whimwren-train-bring-up.mjs 的证明）。
async function mainMergeProven({ github, pr, from, head }) {
  const read = await github.readChecks(head);
  if (read?.complete !== true || !Array.isArray(read.checks)) return false;
  const id = new RegExp(`^main-merge:1:${pr}:${from}:[0-9a-f]{40}$`);
  return read.checks.some(c => MAIN_MERGE_CHECK_NAMES.includes(c?.name) && c.head_sha === head && c.app?.id === HOSTED_EXECUTOR_APP_ID
    && c.status === 'completed' && c.conclusion === 'success' && id.test(c.external_id ?? ''));
}

// 块 V2：settled 的一行还原成当拍的结清事件（observeTrainReply 记的同一形状）。落地：成员与落地的 S；退队：退回原因、那一批的视图
// （服务端精简视图；旧留痕没有批号时只含本成员）、被挡成员（真红退队没有被挡成员）与受保护文件。
function settledEvent(row) {
  const member = { pr: row.pr, headSha: row.headSha };
  if (row.state === 'landed') return { kind: 'landed', members: [member], mainSha: row.mainSha ?? null };
  const batch = row.batch && typeof row.batch === 'object' && Array.isArray(row.batch.members) ? row.batch : { batchId: null, members: [member] };
  return { kind: 'cleanup', reason: row.reason ?? null, batch, blocked: row.reason === 'TRAIN_LANDING_CHECK_FAILED' ? null : member,
    files: Array.isArray(row.files) ? row.files.filter(file => typeof file === 'string') : [] };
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
// 块 A（PLAN-train-drift-automerge-20261203 §2）：带起出的新 head 一出现准入就跑（synchronize），那时证明还没发，授权带不过去，准入
// 失败；之后没有别的事件会再跑它。所以 head 上最新一条准入失败、且 head 上有执行者 App 的 main-merge 证明成功时也重跑，退避同
// #1493（requeueDue：前 2 次即刻，第 3 次起 10→60 分钟指数退避，之后每小时一次，直到 PR 关掉或 head 换了）。
// f6c8dcd7（PLAN-f6c8dcd7-A2 §3.4b）：交接换 epoch 后旧 epoch 的准入检查仍是 success，同一 head 不推送就没有事件再触发准入，
// PR 会一直停住。新 epoch 已对该 head 有未撤销授权、认领不是 pending、且当前 epoch 还没有准入时，服务端的 execution_current
// 回 authorized_current=true（guard_required 为真、epoch_current 为假）；此时重跑该 head 最新的准入 run。任何读不出都当否。
async function authorizedInNewEpoch({ rpc, repository, sha, pr, target, log }) {
  if (typeof rpc !== 'function' || !REPO.test(repository ?? '') || !SHA.test(sha ?? '') || !Number.isSafeInteger(pr) || pr < 1) return false;
  if (typeof target !== 'string' || target === '') return false;
  try {
    const reply = await rpc(VERIFY_RPC, { action: 'execution_current', repository, head_sha: sha,
      pr_ref: `${repository}#${pr}`, target_branch: target });
    // f6c8dcd7 N1：经 OIDC 托管门（hostedRpcPort → whimwrenRpc → hostedIdentityCall）时 rpc 解析到的是信封
    // {hosted_identity:'ok', result:{…}}，不是裸回包；先解信封再判四个字段（与同文件其它 rpc 调用点同一写法 reply?.result ?? reply）。
    const inner = reply?.result ?? reply;
    return inner?.status === 'ok' && inner.guard_required === true && inner.epoch_current === false
      && inner.authorized_current === true;
  } catch {
    // f6c8dcd7 O-b：这条 execution_current 是只读观测，读不出（rpc 在非 200 时抛）就当否，并把这一次跳过记一行日志；
    // 日志只写 reason，不写异常原文、不写任何令牌。
    log(JSON.stringify({ requeue: 'skipped', pr, reason: 'execution_current_error' }));
    return false;
  }
}
export async function hostedRequeue({ actions, rpc, repository, log = console.log, clock = Date.now }) {
  try {
    const prs = await actions.getJson('/pulls?state=open&per_page=100');
    for (const p of (Array.isArray(prs) ? prs : []).filter(x => !x.draft)) {
      const pr = p.number;
      try {
        const sha = p.head.sha;
        // 改名 B7 第 3 步：只读新名；同一条检查（同 id）只算一次。
        const runs = [];
        for (const name of [APP_CHECK_NAME]) {
          for (const row of (await actions.getJson(`/commits/${sha}/check-runs?check_name=${name}&per_page=100`)).check_runs ?? []) {
            if (!runs.some(seen => seen?.id === row?.id)) runs.push(row);
          }
        }
        const latest = runs.filter(r => r.app?.id === HOSTED_EXECUTOR_APP_ID).sort((a, b) => b.id - a.id)[0];
        // f6c8dcd7：head 上有 App 准入检查（success 也算），且服务端说新 epoch 已授权、尚无准入（authorized_current）时同样重跑，
        // 退避沿用下面的 requeueDue。其它情形一律照旧。
        // f6c8dcd7 O-a：base.ref 读不出时不回退到 main，直接当否（authorizedInNewEpoch 收到非串即 false）。
        const reauthorized = latest?.conclusion === 'success'
          && await authorizedInNewEpoch({ rpc, repository, sha, pr, target: p.base?.ref, log });
        // Task 6c49037d（PLAN-ci-transient-self-recover-20261205 §3.4）：准入出错（标题 ERROR：瞬时故障在进程内重试用尽）同样重跑；
        // head 上没有 App 准入检查时，看下面该 head 最新的准入运行是否失败（检查没发出来）。REJECTED、RERUN_REFUSED 是确定性判定，不重跑。
        if (latest && latest.conclusion !== 'failure' && !reauthorized) continue;
        const errored = /^ERROR\b/.test(latest?.output?.title ?? '');
        if (!reauthorized && latest && !errored && !`${latest.output?.summary ?? ''}${latest.output?.text ?? ''}`.includes('train_not_queued')) {
          const proofs = [];
          for (const name of MAIN_MERGE_CHECK_NAMES)
            proofs.push(...((await actions.getJson(`/commits/${sha}/check-runs?check_name=${name}&per_page=100`)).check_runs ?? []));
          if (!proofs.some(c => MAIN_MERGE_CHECK_NAMES.includes(c?.name) && c.head_sha === sha && c.app?.id === HOSTED_EXECUTOR_APP_ID
            && c.status === 'completed' && c.conclusion === 'success')) continue;
        }
        // K4: editing the title/body yields skipped admission runs; re-running one replays the skip, so take the newest non-skipped run
        // (as whimwren-work-admission.mjs does when it reads its own runs).
        // B4 批三 PR-α（双认）：准入工作流新旧两个文件名都查，结果合并后按原来的最新非 skipped 规则取。
        // 两个文件里总有一个不存在（PR-β 前是新名，PR-β 后是旧名），GitHub 对该路径答 404：按“没有运行”跳过；
        // 别的错误（包括非 404 的状态）照旧上抛，由外层记 requeue skipped。
        const admissionRuns = [];
        for (const file of ['whimwren-work-admission.yml']) {
          let listed;
          try { listed = (await actions.getJson(`/actions/workflows/${file}/runs?head_sha=${sha}&per_page=20`)).workflow_runs ?? []; }
          catch (error) { if (error?.status === 404) continue; throw error; }
          admissionRuns.push(...listed.filter(r => r?.path === undefined || r.path === `.github/workflows/${file}`));
        }
        const run = admissionRuns.filter(r => r?.conclusion !== 'skipped').sort((a, b) => b.id - a.id)[0];
        if (!latest && run?.conclusion !== 'failure') continue;
        if (!requeueDue(run, clock())) continue;
        const response = await actions.post(`/actions/runs/${run.id}/rerun`);
        if (response?.status !== undefined && response.status !== 201) log(JSON.stringify({ requeue: 'skipped', pr, reason: `rerun_${response.status}` }));
      } catch (e) { log(JSON.stringify({ requeue: 'skipped', pr, reason: String(e?.message ?? e) })); }
    }
  } catch (e) { log(JSON.stringify({ requeue: 'skipped', reason: String(e?.message ?? e) })); }
}

// 任务 f79929d9（PLAN-f79929d9-20261210 §A）：受保护工作流的准入晚到时，带门的 PR 运行第 1 次尝试被钩子拒（门死在 "Set up runner"，
// 重型 skipped，运行 failure），之后没有事件会再跑它。每一拍对开着的 PR 当前 head 补跑一次：本 PR 本事件的托管准入
// （whimwren-admission-verified@执行者 App，判定见下）success，运行是 pull_request 事件、已完成 failure、run_attempt 1、head 等于当前 head，作业里有门作业（钩子的 GATE_JOB）且每个
// 作业都没跑过（钩子的 ranNothing，与钩子放行第 2 次尝试同源）。靠 run_attempt 1 防循环，每条只补一次。不补的带门运行一行日志列全原因；
// 任务 9280bdc2 起无门运行同样在范围内（每个作业都 ranNothing 且至少一个 failure），补跑前核 executionEpochCurrent。
// 辅助性质：整个函数不抛，不改本拍结论。
// 返修 1（独审）：准入是否属于本事件用钩子第 2 次尝试的同一判定 hostedAdmissionCheck（external_id 绑本 PR，started_at 不早于运行创建
// 15s，completed_at 不晚于此刻），不另抄；它经列车自己的 actions 端口读（路由去掉 /repos/<仓库> 前缀交给 getJson）。原因：没有绑本 PR
// 的检查 admission_absent，未完成 admission_pending，结论非 success admission_failure，绑定或时刻不符 admission_not_this_event。
// 返修 2：标题读出 reruns 0 不补（reruns_0；读不出照旧）。
// 任务 9280bdc2（PLAN-9280bdc2-runner-refuse-20261216 §3）：推送后、托管准入运行写入执行准入行之前，钩子以
// "work claim execution epoch is stale or handover is pending" 拒跑第 1 次尝试；准入一到 epoch_current 变 true，下一拍补跑一次。原来只管带门运行；现在无门运行的每个作业都
// ranNothing 且至少一个 failure 时同样是候选（带门运行照旧按 ran:<name> 记原因，不补）。补跑前用公开观测
// executionEpochCurrent（与钩子同输入）核 epoch：!guard_required || epoch_current 才 POST /rerun（整次运行重跑），否则记
// epoch_not_current。准入运行本身是 pull_request_target，不在本列表内，归 hostedRequeue 管。
export async function hostedGateRerun({ actions, log = console.log, clock = Date.now,
  observeEpoch = (input) => executionEpochCurrent(globalThis.fetch, process.env, process.env.GITHUB_WORKSPACE, input) }) {
  const line = fields => log(JSON.stringify({ gate_rerun: 'skipped', ...fields }));
  const viaActions = async url => {
    const route = /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+(\/.*)$/.exec(String(url))?.[1];
    if (!route) throw new Error('gate_rerun_route_refused');
    return new Response(JSON.stringify(await actions.getJson(route)), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const admissionOf = async (p, run) => {
    const verdict = await hostedAdmissionCheck(viaActions, null, p.base.repo.full_name, p.head.sha, p.number, Date.parse(run.created_at), clock);
    const reasons = [!verdict.check ? 'admission_absent' : !verdict.settled ? 'admission_pending'
      : verdict.check.conclusion !== 'success' ? 'admission_failure' : !verdict.admitted ? 'admission_not_this_event' : null];
    if (parseModeLabel(verdict.check?.output?.title)?.reruns_per_head === 0) reasons.push('reruns_0');
    return reasons.filter(Boolean);
  };
  try {
    const prs = await actions.getJson('/pulls?state=open&per_page=100');
    for (const p of Array.isArray(prs) ? prs : []) {
      const pr = p?.number;
      try {
        const sha = p.head.sha;
        const listed = (await actions.getJson(`/actions/runs?head_sha=${sha}&event=pull_request&status=failure&per_page=100`)).workflow_runs ?? [];
        const failed = listed.filter(r => r?.status === 'completed' && r.conclusion === 'failure');
        for (const run of failed) {
          try {
            const body = await actions.getJson(`/actions/runs/${run.id}/jobs?per_page=100`);
            const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
            const allRanNothing = jobs.length > 0 && jobs.every(ranNothing);
            const failedJob = jobs.some(job => job?.conclusion === 'failure');
            // 候选：每个作业都没跑过且至少一个 failure（无门运行也管）。带门运行照旧进来看原因（真跑过的记 ran:<name>），
            // 无门运行若真有作业跑过就不归这里，静默跳过。
            if (!jobs.some(job => job?.name === GATE_JOB) && !(allRanNothing && failedJob)) continue;
            const reasons = [];
            if (p.draft) reasons.push('draft');
            reasons.push(...await admissionOf(p, run));
            if (run.head_sha !== sha) reasons.push('stale_head');
            if (run.event !== 'pull_request') reasons.push(`event_${run.event}`);
            if (run.run_attempt !== 1) reasons.push(`run_attempt_${run.run_attempt}`);
            if (!(Number(body.total_count) <= jobs.length)) reasons.push('jobs_incomplete');
            for (const job of jobs) if (!ranNothing(job)) reasons.push(`ran:${job?.name}`);
            if (!failedJob) reasons.push('no_failed_job');
            if (!reasons.length) {
              // 公开观测：epoch 已经是当前的才补；真过期不补。
              try {
                const current = await observeEpoch({ repository: p.base.repo.full_name, head_sha: sha,
                  pr_ref: `${p.base.repo.full_name}#${pr}`, target_branch: p.base.ref });
                if (current !== true) reasons.push('epoch_not_current');
              } catch (e) { reasons.push(`epoch_unreadable:${String(e?.message ?? e)}`); }
            }
            if (reasons.length) { line({ pr, run: run.id, reasons }); continue; }
            const response = await actions.post(`/actions/runs/${run.id}/rerun`);
            if (response?.status === 201) log(JSON.stringify({ gate_rerun: 'rerun', pr, run: run.id }));
            else line({ pr, run: run.id, reasons: [`rerun_${response?.status}`] });
          } catch (e) { line({ pr, run: run.id, reason: String(e?.message ?? e) }); }
        }
      } catch (e) { line({ pr, reason: String(e?.message ?? e) }); }
    }
  } catch (e) { line({ reason: String(e?.message ?? e) }); }
}

// GITHUB_RUN_ID and attempt as a train run id (16-12 hex).
export function hostedRunId(env) {
  if (!/^[0-9]{1,20}$/.test(env.GITHUB_RUN_ID ?? '') || !/^[0-9]{1,6}$/.test(env.GITHUB_RUN_ATTEMPT ?? '1')) fail('hosted_train_run_id_missing');
  const h = createHash('sha256').update(`github-actions:${env.GITHUB_RUN_ID}:${env.GITHUB_RUN_ATTEMPT ?? '1'}`).digest('hex');
  return `${h.slice(0, 16)}-${h.slice(16, 28)}`;
}

async function installationOf(fetchImpl, repository, jwt) {
  const response = await fetchImpl(`https://api.github.com/repos/${repository}/installation`, { headers: { accept: 'application/vnd.github+json',
    authorization: `Bearer ${jwt}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'whimwren-train-hosted' } });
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
    'x-github-api-version': '2022-11-28', 'user-agent': 'whimwren-train-hosted' };
  const request = async (route, options = {}) => {
    if (!route.startsWith('/') || route.includes('..')) fail('invalid_actions_route');
    const response = await fetchImpl(`${root}${route}`, { ...options, headers });
    if (response.status !== 200) throw Object.assign(new Error(`actions_github_${response.status}`), { status: response.status,
      rateLimited: response.headers?.get?.('x-ratelimit-remaining') === '0' || Boolean(response.headers?.get?.('retry-after')) });
    return response;
  };
  return Object.freeze({
    async getJson(route, { signal } = {}) { return (await request(route, signal ? { signal } : {})).json(); },
    async download(route, { signal } = {}) {
      return Buffer.from(await (await request(route, { redirect: 'follow', ...(signal ? { signal } : {}) })).arrayBuffer());
    },
    async post(route, body, { signal } = {}) {
      if (!route.startsWith('/') || route.includes('..')) fail('invalid_actions_route');
      const response = await fetchImpl(`${root}${route}`, { method: 'POST', headers,
        ...(body ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) });
      return response;
    },
  });
}

// PR-B（PLAN-merge-queue-endstate-20261204 §1.5、§4.2）：列车一拍的报告，拍末一次（停放、待命、被拒也报）。辅助功能：读不到的项
// 照实报 null 与原因，整份报告送不出只记一行日志，这一拍的结论不变。
// 暂存分支只有这两条，显式枚举（whimwren-train/staging.tmp、whimwren-train/staging-other 一概不认）；意图没有 stagingRef 按节点那条判。
const HOSTED_STAGING_BRANCH = 'whimwren-train/staging-hosted';
const NODE_STAGING_BRANCH = 'whimwren-train/staging';
const HOSTED_STAGING_REF = `refs/heads/${HOSTED_STAGING_BRANCH}`;
const NODE_STAGING_REF = `refs/heads/${NODE_STAGING_BRANCH}`;
const githubHeaders = token => ({ authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28',
  'user-agent': 'whimwren-train-hosted' });
const clip = value => String(value).slice(0, 200);

// 可见性：先读本拍事件的 repository.visibility，没有再用工作流令牌读仓库对象；都读不到报 null（落点按公开）。
async function beatVisibility({ env, fetchImpl, repository }) {
  try {
    const visibility = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))?.repository?.visibility;
    if (typeof visibility === 'string' && visibility) return visibility;
  } catch { /* 没有事件文件：读仓库对象 */ }
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}`, { headers: githubHeaders(env.GITHUB_TOKEN) });
    const visibility = response.status === 200 ? (await response.json())?.visibility : null;
    return typeof visibility === 'string' && visibility ? visibility : null;
  } catch { return null; }
}

// runner 列表（GET /actions/runners 要 Administration 只读）：用执行者 App 铸一枚只含 administration: read 的安装令牌读。
// 铸不出时读安装对象，缺这项权限就照实报 installation_permission_missing:administration。
async function beatRunners({ fetchImpl, repository, repositoryId, appId, key, installationId, clock }) {
  const jwtHeaders = () => githubHeaders(appJwt(appId, key, Math.floor(clock() / 1000)));
  try {
    const minted = await fetchImpl(`https://api.github.com/app/installations/${installationId}/access_tokens`, { method: 'POST',
      headers: { ...jwtHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ repository_ids: [repositoryId], permissions: { administration: 'read' } }) });
    if (minted.status !== 200 && minted.status !== 201) {
      const installation = await fetchImpl(`https://api.github.com/app/installations/${installationId}`, { headers: jwtHeaders() })
        .then(response => response.status === 200 ? response.json() : null, () => null);
      return { runners: null, reason: installation && !installation.permissions?.administration
        ? 'installation_permission_missing:administration' : `runners_token_${minted.status}` };
    }
    const { token } = await minted.json();
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/actions/runners?per_page=100`, { headers: githubHeaders(token) });
    if (response.status !== 200) return { runners: null, reason: `runners_github_${response.status}` };
    const body = await response.json();
    return Array.isArray(body?.runners) ? { runners: body.runners, reason: null } : { runners: null, reason: 'runners_unreadable' };
  } catch (e) { return { runners: null, reason: clip(`runners_unreadable:${e?.code ?? e?.message ?? e}`) }; }
}

// 托管兜底（PLAN-train-hosted-fallback-20261205 2.4）：S 在这条列车分支上的推送运行与各运行（最新一次尝试）的作业；读不全 -> null。
// Whimwren 改名（B7-1c-a）：branch 可以是分支名数组（新旧两个暂存名各读一遍，收完并成一份）；任何一遍读不全 -> null。
async function stagingRuns(actions, testSha, branch) {
  try {
    const branches = Array.isArray(branch) ? branch : [branch];
    const runs = [];
    for (const each of branches) {
      const query = new URLSearchParams({ head_sha: testSha, branch: each, event: 'push', per_page: '100' });
      const list = await actions.getJson(`/actions/runs?${query}`);
      if (!Array.isArray(list?.workflow_runs)) return null;
      for (const run of list.workflow_runs) {
        if (!Number.isSafeInteger(run?.id) || run.id < 1 || run.head_sha !== testSha) return null;
        const body = await actions.getJson(`/actions/runs/${run.id}/jobs?per_page=100`);
        if (!Array.isArray(body?.jobs)) return null;
        runs.push({ id: run.id, jobs: body.jobs });
      }
    }
    return runs;
  } catch { return null; }
}

// 一拍的只读事实（托管兜底，PLAN-train-hosted-fallback-20261205 2.2）：可见性、runner 列表、节点登记各只读一次，推 S 前判落点
// （stagingRoute）与拍末报告（beatReport）共用。stagingRoute(fleet)：公开（含读不到）直接答 staging，不读 runner；私有时合格节点
// runner 读得到（runner 列表、在班名单、节点登记都读到）而三组没齐答 staging-hosted，其余（含读不到）答 staging。
export function beatFacts({ env, fetchImpl, repository, repositoryId, appId, key, installationId, clock }) {
  const once = read => { let value = null; return () => (value ??= read()); };
  const visibility = once(() => beatVisibility({ env, fetchImpl, repository }));
  const runners = once(() => beatRunners({ fetchImpl, repository, repositoryId, appId, key, installationId, clock }));
  const profiles = once(() => {
    try { return { value: JSON.parse(fs.readFileSync(path.join(env.GITHUB_WORKSPACE, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8')) }; }
    catch { return { value: null }; }
  });
  // 合格节点 runner（allocation.mjs#qualifiedNodeRunners）：runner 列表、在班名单、节点登记任一读不到 → null。
  const qualified = async fleet => {
    const read = await runners();
    const registered = profiles().value;
    return read.runners && Array.isArray(fleet) && registered
      ? qualifiedNodeRunners({ runners: read.runners, nodes: fleet, profiles: registered }) : null;
  };
  return Object.freeze({
    visibility, runners, profiles: () => profiles().value, qualified,
    async stagingRoute(fleet) {
      const seen = await visibility();
      if (seen === null || seen === 'public') return NODE_STAGING_REF;
      return hostedFallback({ visibility: seen, qualified: await qualified(fleet) }) ? HOSTED_STAGING_REF : NODE_STAGING_REF;
    },
  });
}

// reader：本拍的 beatFacts（与推 S 前判落点共用同一份读取）；没给就现读。hosted_refused 只报本拍判过的托管批（result.hostedRefused，
// 读不到为 null）；本拍没有托管批时私有报 false、公开报 null。park 优先取列车的停放（facts.park）。
export async function beatReport({ env, fetchImpl, actions, repository, repositoryId, appId, key, installationId, clock, fleet, result, error,
  reader = null }) {
  const facts = reader ?? beatFacts({ env, fetchImpl, repository, repositoryId, appId, key, installationId, clock });
  const profiles = facts.profiles();
  const visibility = await facts.visibility();
  const isPrivate = !(visibility === null || visibility === 'public');
  const read = await facts.runners();
  // fleet 不是数组（role_probe 没答或没带）：在班读不到，合格节点台数照实报读不到，不当 0 台。
  const fleetRead = Array.isArray(fleet);
  const qualified = read.runners && fleetRead ? qualifiedNodeRunners({ runners: read.runners, nodes: fleet, profiles }) : [];
  const standby = !error && hostedStandby(result);
  const landing = result?.facts?.landing;
  return {
    outcome: clip(error ? (error.code ?? error.message ?? error) : standby ? 'standby' : (hostedTickFailure(result) ?? 'ok')),
    visibility,
    placement: placement({ visibility, nodeRunnersOnline: nodeRunnersReady(qualified) }),
    runners: read.runners && fleetRead ? { online: read.runners.filter(each => each?.status === 'online').map(each => String(each.name)).sort(), qualified } : null,
    runners_reason: read.reason ?? (fleetRead ? null : 'fleet_unread'),
    hosted_refused: result && Object.hasOwn(result, 'hostedRefused') ? result.hostedRefused : isPrivate ? false : null,
    park: typeof result?.facts?.park === 'string' && result.facts.park ? clip(result.facts.park) : standby ? 'hostedStandby' : landing?.route === 'park'
      ? clip(`landing_park:${Array.isArray(landing.missing) ? landing.missing.join(',') : 'unknown'}`) : null,
    // 任务 5fb01d08：成员各自的状态与一句话（取自拍末对账的 trainStatusPlan 产物）；本拍没对账或读不出为 null，页面写“未报”。
    members: Array.isArray(result?.statusMembers) ? result.statusMembers.slice(0, 200)
      .map(({ pr, state, title }) => ({ pr, state: String(state), title: String(title ?? '').slice(0, 200) })) : null,
  };
}

// 任务 15ffb256：列车 tick 偶发 500/57014（服务端超时整事务回滚）就判红。只读或幂等的两个调用碰到瞬时错误重放，其余命令仍只发一次。
// 判定键是 input.command.action（input.action 恒为 hosted_train_command）。重放安全：role_probe 只读；work_pending 的写入
// （ci_train_policy_invalidate_v1、ci_train_work_v2 版本归一）改好后再来无命中行。
export const HOSTED_REPLAYABLE = Object.freeze(['role_probe', 'work_pending']);
export function hostedRpcPort({ fetchImpl, env, workspace, sleep, log }) {
  return async (name, input) => {
    const action = input?.command?.action;
    const once = () => whimwrenRpc(fetchImpl, env, workspace, name, input);
    let reply;
    if (HOSTED_REPLAYABLE.includes(action)) {
      const opts = { baseMs: retryBaseMs(env?.WHIMWREN_RPC_RETRY_BASE_MS), label: `${name} ${action}` };
      if (sleep) opts.sleep = sleep;
      if (log) opts.log = log;
      const { response, failure } = await withTransientRetry(once, opts);
      if (failure !== null) throw failure;
      reply = response;
    } else reply = await once();
    if (reply.status !== 200) fail(`hosted_train_rpc_${reply.status}`);
    return reply.body;
  };
}

// 任务 12758e2a 打开档的本机 git：提交只当数据读（核对用 main 上的本文件旁的代码）。拍的检出是浅的，第一次取时补全历史；
// 令牌经环境变量给 git，不进命令行和仓库配置。
export function mechanicalGit(workspace, token) {
  const git = (args, env = {}) => {
    const done = spawnSync('git', ['-C', workspace, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120_000 });
    // A failed fetch is the network's trouble, not the pull request's.
    if (done.status !== 0) {
      throw Object.assign(new Error(`mechanical_git_${args[0]}_failed`), { code: `mechanical_git_${args[0]}_failed`,
        transient: args[0] === 'fetch' });
    }
    return done.stdout.trim();
  };
  const auth = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` };
  const fetched = new Set();
  return Object.freeze({
    async fetch(shas) {
      const wanted = [...new Set(shas)].filter(sha => !fetched.has(sha));
      if (!wanted.length) return;
      if (!wanted.every(sha => /^[0-9a-f]{40}$/.test(sha))) fail('mechanical_git_fetch_failed');
      const shallow = git(['rev-parse', '--is-shallow-repository']) === 'true';
      git(['fetch', '--quiet', '--no-tags', ...(shallow ? ['--unshallow'] : []), 'origin', ...wanted], auth);
      for (const sha of wanted) fetched.add(sha);
    },
    // The history of main once, ahead of any batch lease; later fetches are small.
    async prepare() {
      if (git(['rev-parse', '--is-shallow-repository']) === 'true') git(['fetch', '--quiet', '--no-tags', '--unshallow', 'origin', 'main'], auth);
    },
    async treeOf(sha) { return git(['rev-parse', `${sha}^{tree}`]); },
    // Is this commit in main's history as it is now. A commit that is not here at all is not.
    async onMain(sha) {
      if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return false;
      const shallow = git(['rev-parse', '--is-shallow-repository']) === 'true';
      git(['fetch', '--quiet', '--no-tags', ...(shallow ? ['--unshallow'] : []), 'origin', 'main'], auth);
      return spawnSync('git', ['-C', workspace, 'merge-base', '--is-ancestor', sha, 'FETCH_HEAD'], { timeout: 120_000 }).status === 0;
    },
    async precheck(input) { return precheck(workspace, input); },
    async needsNumber(input) { return needsNumber(workspace, input); },
    async verify(input) { return verifyCandidate(workspace, input); },
    async delta(input) { return treeDelta(workspace, input); },
  });
}

// 读不到配置按关。
function readMechanicalConfig(workspace) {
  try { return parseMechanicalTrainConfig(fs.readFileSync(path.join(workspace, MECHANICAL_CONFIG), 'utf8')); } catch { return null; }
}

export async function main({ env = process.env, fetchImpl = globalThis.fetch, clock = Date.now } = {}) {
  const repository = env.GITHUB_REPOSITORY, repositoryId = Number(env.GITHUB_REPOSITORY_ID), workspace = env.GITHUB_WORKSPACE;
  const appId = Number(env.WHIMWREN_ADMISSION_APP_ID), key = env.WHIMWREN_ADMISSION_APP_PRIVATE_KEY;
  if (!REPO.test(repository ?? '') || !(Number.isSafeInteger(repositoryId) && repositoryId > 0) || !workspace
    || appId !== HOSTED_EXECUTOR_APP_ID || !key || !(env.WHIMWREN_CONTEXT_READ_TOKEN || (env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)) || !env.GITHUB_TOKEN) fail('hosted_train_environment_incomplete');
  const installationId = await installationOf(fetchImpl, repository, appJwt(appId, key, Math.floor(clock() / 1000)));
  const app = { repository, repositoryId, appId, installationId, privateKeyProvider: async () => key, fetchImpl, clock, hostedExecutor: true };
  const actions = actionsPort({ token: env.GITHUB_TOKEN, repository, fetchImpl });
  const github = createGitHubChecksPort({ ...app, actionsRequest: actions.getJson, actionsPost: actions.post,
    // Whimwren 改名 B7：App 5164952 的 bot 登录名。
    trainActorLogin: HOSTED_TRAIN_ACTOR_LOGINS });
  const landing = createLandingPort(app);
  const rpc = hostedRpcPort({ fetchImpl, env, workspace });
  // 庚′ 尾段：先给 S 上跑完的运行记不稳账；放在打开托管通道之前，服务端拒列车时也照记。辅助功能出错只能“不做”：只多一行日志。
  const source = hostedTrainSource(workspace);
  const { policy, errors } = readPolicy(workspace);
  const readable = Boolean(policy) && !errors?.length;
  // An unreadable policy reads every change as protected (the stricter layer), as the admission does; its boarding list is then the
  // default one.
  const layerOfPaths = paths => (readable ? layerOf(paths, policy) : 'protected');
  const boarding = readable && Array.isArray(policy.boarding) ? policy.boarding : BOARDING_DEFAULT;
  const now = clock();
  const job = makeTrainRun({ ...TRAIN_RUN_SHADOW_DEFAULTS, repo: repository, runId: hostedRunId(env), mode: 'on', onSince: iso(now),
    sweep: 'off', sourceManifestSha256: source, createdAt: iso(now) });
  let opened = null, result = null, beatError = null;
  const mechanical = readMechanicalConfig(workspace);
  // 托管兜底：本拍的只读事实读一次，判落点与拍末报告共用。
  const reader = beatFacts({ env, fetchImpl, repository, repositoryId, appId, key, installationId, clock });
  try {
    result = await hostedBeat({ actions, rpc, repository, reader, openTransport: async () => (opened = await openHostedTransport({ rpc, repository,
      repositoryId, sourceManifestSha256: source })), github, landing, job, layerOfPaths, executorAppId: appId, boarding, clock,
      event: env.GITHUB_EVENT_NAME ?? null,
      // 块 A：漂移退回后由同一个执行者 App 带起（update-branch＋证明）；令牌由带起模块自己按需铸（contents、pull_requests、checks 写）。
      bringUp: ({ pr, headSha }) => trainBringUp({ env, fetchImpl, pr, head: headSha, now: clock }),
      // 块 V1：列车状态检查由执行者 App 写（hosted 端口本就带 checks: write）。
      status: github, mechanical, mechanicalOn: createMechanicalOn({ config: mechanical, git: mechanicalGit(workspace, env.GITHUB_TOKEN),
        actions, landing, log: line => console.log(line), clock }) });
  } catch (e) { beatError = e; }
  // PR-B：拍末报一次，送不出只记日志；之后照旧抛出本拍的错误或输出本拍结论。
  try {
    const report = await beatReport({ env, fetchImpl, actions, repository, repositoryId, appId, key, installationId, clock,
      fleet: opened?.fleet ?? null, result, error: beatError, reader });
    const reply = await rpc(HOSTED_TRAIN_RPC, { action: HOSTED_TRAIN_ACTION, repository_id: repositoryId, repository,
      command: { action: 'beat_report', protocol_version: TRAIN_PROTOCOL_VERSION, repository, repository_id: repositoryId,
        target_branch: 'main', source_manifest_sha256: source, report } });
    const answer = reply?.result ?? reply;
    if (answer?.status !== 'ok') fail(`beat_report_${String(answer?.reason ?? answer?.status ?? 'none').slice(0, 80)}`);
  } catch (e) { console.log(JSON.stringify({ beat_report: 'skipped', reason: String(e?.code ?? e?.message ?? e) })); }
  // 算力面板的工作流令牌读不到 runner 列表（要 Administration 只读），它从本拍日志读这一行；同一份读取，不多发请求。读不到就不写。
  try {
    const { runners } = await reader.runners();
    if (runners) console.log(JSON.stringify({ runners_seen: { at: iso(now), runners: runners.map(({ name, status, busy }) => ({ name, status, busy })) } }));
  } catch { /* 只影响面板显示，不影响这一拍 */ }
  // 结果通知（任务 86ff3f0b §2.6）：拍末报告之后发，任何失败只记日志、从不抛，不改本拍结论。
  if (result?.statusNotices) await postTrainResults({ env, fetchImpl, notices: result.statusNotices, now: clock });
  // 红 PR 上报（任务 8b5b3ef4 1a）：拍末报告之后扫一遍 open PR 的红头，报给库里记着、提示持有者；任何失败只记日志，从不抛，不改本拍结论。
  try {
    await runRedPrReport({ env, fetchImpl, rpc, repository });
  } catch (e) { console.log(JSON.stringify({ red_pr_report: 'skipped', reason: String(e?.code ?? e?.message ?? e) })); }
  if (beatError) throw beatError;
  // 拍输出（规划第 1 节第 6 条）：steps 是本拍做了什么，其余是本拍走到哪、在等什么。
  console.log(JSON.stringify({ stage10: result.stage10, stage8: result.stage8, reason: result.reason ?? null, missing: result.missing ?? null,
    ...(Array.isArray(result.steps) ? { steps: result.steps } : {}),
    ...(result.statusFailures?.length ? { statusFailures: result.statusFailures } : {}),
    ...(result.bringUps?.length ? { bringUps: result.bringUps } : {}), source }));
  return result;
}

if (import.meta.main) {
  // The tick is the train's only executor: the server refusing it (no hosted connection, the train not configured) is a failure
  // like any other, never a quiet exit; so is a conclusion that is not a working train's.
  main().then(result => {
    const failure = hostedTickFailure(result);
    if (failure) {
      console.error(`whimwren-train-hosted: ${failure}`);
      process.exitCode = 1;
    } else if (result.stage10 === 'TRAIN_SOURCE_UNREADABLE') console.log('whimwren-train-hosted: train_standby:main_ruleset_unidentified');
  }, error => {
    // 块 A 独审返修 2：抛错那一拍已做的带起（结论挂在错误上）也进本拍日志。
    if (Array.isArray(error?.bringUps) && error.bringUps.length) console.log(JSON.stringify({ bringUps: error.bringUps }));
    console.error(`whimwren-train-hosted: ${String(error?.code ?? error?.message ?? error)}`);
    process.exitCode = 1;
  });
}
