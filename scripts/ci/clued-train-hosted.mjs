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
//     reads the member's paths for its layer; the server re-checks every member at batch_reserve and landing_prepare.
// No installation record, stage file or local state directory: everything a node keeps there is either fixed below
// (HOSTED_TRAIN_LANDING) or kept by the server (the batch, its intents, the queue).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appJwt, cluedRpc, VERIFY_RPC } from './clued-work-admission.mjs';
import { recordTrainFlaky } from './clued-train-flaky.mjs';
import { layerOf, readPolicy } from './merge-admission-policy.mjs';
import { createGitHubChecksPort } from '../../work/actions-hosted-migration/independent-ci-v1/src/github.mjs';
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
// The workflow_run triggers of clued-train-hosted.yml (by workflow name); main's push is the sixth trigger. The boarding gate is the
// scaffold hosted-required while it runs the light checks (v3 §1.3, the cutover); 戊′ adds clued-boarding next to it.
export const HOSTED_TRAIN_TRIGGERS = Object.freeze(['kooyumi-work-admission', 'hosted-required', 'clued-required-tests',
  'clued-required-tests-windows', 'clued-work-admission-reverify']);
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
  const scope = { contextKey: `project:${probe.project_id}`, tenantId: probe.tenant_id, projectId: probe.project_id, repositoryId, targetBranch: 'main' };
  // sharedBatchSource: the server keys the executor's batches by its configured source (M/20261130150000 exempts the executor from
  // the source check and echoes the digest it sent), so K/ takes a batch's source from the batch, not from this code's digest.
  const config = Object.freeze({ repository, repositoryId, scope: scope.contextKey, sourceManifestSha256, sharedBatchSource: true,
    mergeTrainProtocolVersion: TRAIN_PROTOCOL_VERSION, mergeTrainNode: Object.freeze({ atomicLandingQualificationRef: probe.atomic_landing_qualification_ref }) });
  const port = protectedTrainPort({ config }, { nodeId: probe.node_id, bindingGeneration: probe.binding_generation, scope, command }, live);
  if (typeof port?.command !== 'function') fail('hosted_train_probe_invalid');
  return Object.freeze({ ...port, config });
}

// verifyMember while composing (sharedTrainRuntime): the member's own paths decide its layer; a protected change must already
// contain main (as a node requires). Admission itself (claim, Grant) was decided by the server when it queued the member.
export async function hostedVerifyMember({ github, layerOfPaths, repository, member, pull, baseSha }) {
  if (!SHA.test(pull?.base?.sha ?? '')) return { ready: false };
  let packet;
  try { packet = await github.readChangedPaths({ repo: repository, pr: member.pr, headSha: member.headSha, baseSha: pull.base.sha }); }
  catch { return { ready: false }; }
  if (packet?.complete !== true || packet.headSha !== member.headSha || !Array.isArray(packet.paths)) return { ready: false };
  const protectedLayer = layerOfPaths(packet.paths) === 'protected';
  if (protectedLayer && baseSha !== member.headSha) {
    const comparison = await github.readCompare(baseSha, member.headSha);
    if (comparison?.status !== 'ahead' || comparison.behindBy !== 0) return { reason: 'FRONT_NEEDS_MAIN_MERGE' };
  }
  return { ready: true, protectedLayer };
}

// The hosted executor joins no first queue itself: the server queues a member when the hosted admission passes.
const HOSTED_ADMISSION = Object.freeze({ async evaluatePr() { fail('hosted_admission_is_the_servers'); } });

// One tick: stage 10, then, for a front batch whose S is green, stage 8 (land main), as a node runs them.
export async function hostedTrainTick({ transport, github, landing, job, layerOfPaths, executorAppId = HOSTED_EXECUTOR_APP_ID, clock = Date.now, live = () => {} }) {
  const config = transport?.config;
  if (typeof transport?.command !== 'function' || !config || typeof layerOfPaths !== 'function'
    || !(Number.isSafeInteger(executorAppId) && executorAppId > 0)) fail('hosted_train_configuration_refused');
  // The executor App: K/ reads main's rules and the rulesets' bypass as this App and lands as it (乙′: executorAppId).
  const executor = { executorAppId };
  const flat = createSharedTrainPorts({ transport, config, github, landing, clock, ...executor });
  const batchEffects = { ...sharedBatchEffects({ flat, landing, github, executorAppId }), sharedBatchSource: config.sharedBatchSource === true,
    verifyMember: input => hostedVerifyMember({ github, layerOfPaths, repository: config.repository, ...input }) };
  const trainV2 = sharedTrainRuntime({ transport, batchEffects, admission: HOSTED_ADMISSION, github, job, live });
  const stage10 = await runTrain({ job, github, native: {}, landing, trainV2, admission: HOSTED_ADMISSION, live, assertLive: live, clock,
    trainLanding: HOSTED_TRAIN_LANDING, ...executor });
  const front = stage10.facts.openFrontBatch;
  if (stage10.facts.decision !== 'OPEN_FRONT_BATCH' || !front) return { stage10: stage10.facts.decision, stage8: null, facts: stage10.facts };
  const jobs = batchJobsV2({ repo: config.repository, pr: front.pr, headSha: front.headSha, baseSha: front.baseSha, testSha: front.testSha,
    sourceManifestSha256: config.sourceManifestSha256, createdAt: iso(clock()), attempt: front.attempt });
  const shared = createSharedTrainPorts({ transport, config, github, landing, clock, ...executor });
  // A pushed landing writes no check (ADR 0018 §2 item 6): no journal, ledger or authority is read on this path.
  const publisher = createProductionControlPublisherV2({ github, journal: {}, admission: {}, assertLive: live, record() {}, authority: {},
    batchClaim: null, trainMode: 'on', trainV2: shared, trainLanding: HOSTED_TRAIN_LANDING, landing, clock, ...executor });
  try {
    const stage8 = await publisher.publishPair([jobs['control-admission'], jobs['control-merge-slot']], { waitUntil: clock() + STAGE8_WINDOW_MS });
    return { stage10: stage10.facts.decision, stage8: stage8.status, reason: stage8.reason ?? null,
      ...(Array.isArray(stage8.missing) ? { missing: stage8.missing } : {}), facts: stage10.facts };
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
export function hostedTickFailure(result) {
  const parked = result?.facts?.landing;
  if (result?.stage10 === 'TRAIN_SOURCE_UNREADABLE' && parked?.route === 'park' && Array.isArray(parked.missing)
    && parked.missing.length === 1 && parked.missing[0] === 'main_ruleset_unidentified') return null;
  if (!HOSTED_TICK_WORKING.includes(result?.stage10)) return String(result?.stage10 ?? 'hosted_tick_without_conclusion');
  if (result.stage8 === null || result.stage8 === undefined || result.stage8 === 'SETTLED') return null;
  if (result.stage8 === 'BLOCKED' && HOSTED_LANDING_WAITING.includes(result.reason)) return null;
  return `${result.stage8}:${result.reason ?? 'none'}`;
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

export async function main({ env = process.env, fetchImpl = globalThis.fetch, clock = Date.now } = {}) {
  const repository = env.GITHUB_REPOSITORY, repositoryId = Number(env.GITHUB_REPOSITORY_ID), workspace = env.GITHUB_WORKSPACE;
  const appId = Number(env.CLUED_ADMISSION_APP_ID), key = env.CLUED_ADMISSION_APP_PRIVATE_KEY;
  if (!REPO.test(repository ?? '') || !(Number.isSafeInteger(repositoryId) && repositoryId > 0) || !workspace
    || appId !== HOSTED_EXECUTOR_APP_ID || !key || !env.CLUED_CONTEXT_READ_TOKEN) fail('hosted_train_environment_incomplete');
  const installationId = await installationOf(fetchImpl, repository, appJwt(appId, key, Math.floor(clock() / 1000)));
  const app = { repository, repositoryId, appId, installationId, privateKeyProvider: async () => key, fetchImpl, clock, hostedExecutor: true };
  const github = createGitHubChecksPort({ ...app, includeActionsRead: true });
  const landing = createLandingPort(app);
  const rpc = async (name, input) => {
    const reply = await cluedRpc(fetchImpl, env, workspace, name, input);
    if (reply.status !== 200) fail(`hosted_train_rpc_${reply.status}`);
    return reply.body;
  };
  // 庚′ 尾段：先给 S 上跑完的运行记不稳账；放在打开托管通道之前，服务端拒列车时也照记。辅助功能出错只能“不做”：只多一行日志。
  try { await recordTrainFlaky({ github, fetchImpl, rpc, repository, log: console.log }); }
  catch (e) { console.log(JSON.stringify({ flaky: 'skipped', reason: String(e?.message ?? e) })); }
  const source = hostedTrainSource(workspace);
  const transport = await openHostedTransport({ rpc, repository, repositoryId, sourceManifestSha256: source });
  const { policy, errors } = readPolicy(workspace);
  // An unreadable policy reads every change as protected (the stricter layer), as the admission does.
  const layerOfPaths = paths => (policy && !errors?.length ? layerOf(paths, policy) : 'protected');
  const now = clock();
  const job = makeTrainRun({ ...TRAIN_RUN_SHADOW_DEFAULTS, repo: repository, runId: hostedRunId(env), mode: 'on', onSince: iso(now),
    sweep: 'off', sourceManifestSha256: source, createdAt: iso(now) });
  const result = await hostedTrainTick({ transport, github, landing, job, layerOfPaths, executorAppId: appId, clock });
  console.log(JSON.stringify({ stage10: result.stage10, stage8: result.stage8, reason: result.reason ?? null, missing: result.missing ?? null, source }));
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
