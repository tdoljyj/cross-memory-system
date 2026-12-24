// The halt of the automatic production release (task 57445713; FABLE-auto-release-20261122 §4).
//
// After the release job of a whimwren-migrate-on-main.yml run (its first attempt), that workflow's halt job decides from the
// Actions API alone whether to stop it, in exactly three cases (the third, recovery_failed, from Task 6794b63f below):
//   - rollback_failed: the release job handed the rollback over and the rollback job's rollback step did not succeed (a
//     rollback that did not restore, or whose final reading disagreed, fails it; one that never ran or did not finish
//     counts the same), or the hand-over step itself failed;
//   - consecutive_rollbacks: this run and the automatic runs before it, HALT_AFTER_ROLLBACKS commits in a row, each
//     ended in a rollback. Runs that deployed nothing neither count nor break the row; a run that released, or that
//     halted (the Owner re-enabled the workflow after it), ends the look back.
// To halt, it disables whimwren-migrate-on-main.yml with the job's own token (Actions: write on the halt job alone), which
// stops automatic migrations and releases together, and leaves a note for the Owner on the fixed status issue: where the
// run stopped, which commit each edge serves and the workflow page to re-enable it on. The Owner re-enabling the
// workflow on GitHub resets it. Nothing else halts: a refused gate (a not_tip included), a failed build or a rollback
// that restored leaves the next tip to release itself (PLAN-57445713-3c-open §B3, §B5).
// The look back reads one page of 100 runs and never pages (§B6): it ends at the first release, failed rollback or
// halt, and the summary says how many runs it read.
// Task 6794b63f: a run cut off after its first deploy (runner lost, force-cancelled: no hand-over, no G6 verdict) is
// unresolved. The recovery workflow (whimwren-cloud-release-recover.yml) restores it, so it does not halt by itself, and it
// counts as a rollback in the look back. A release whose opening recovery failed (recovery_failed) halts: production may
// still serve what the earlier run left. The recovery workflow's own halt job uses halt with HALT_REASON recovery_failed.
import fs from 'node:fs';
import { readEdgeCommits, FIRST_DEPLOY_STEP, PREDECESSOR_FIRST_DEPLOY_STEP, HANDOFF_STEP, ROLLBACK_STEP, G6_STEP, RECOVER_STEP } from './release-worker-versions.mjs';

export { FIRST_DEPLOY_STEP, HANDOFF_STEP, ROLLBACK_STEP, G6_STEP, RECOVER_STEP };

/**
 * The jobs API names a called job "<caller job id> / <called job name>": the release workflow's release job (no name,
 * so its id) called by whimwren-migrate-on-main's release job. "migrate / release" is a migration, never a release attempt.
 */
export const RELEASE_JOB = 'release / release';
// Task 57445713 (方案甲): the release job only hands the rollback over; the rollback job, which a cancellation does not
// mark, rolls back. Both are named "release / <job id>" by the jobs API.
export const ROLLBACK_JOB = 'release / rollback';
export const HALT_STEP = 'Disable this workflow and tell the Owner';
export const HALT_JOB = 'hosted-release-halt';
export const HALT_AFTER_ROLLBACKS = 2;
export const WORKFLOW_FILE = 'whimwren-migrate-on-main.yml';
export const STATUS_ISSUE_TITLE = 'Whimwren 生产自动发布已停用（whimwren-migrate-on-main）';
// B7 rename: an issue still open under the pre-rename title gets the comment instead of a second issue.
export const LEGACY_STATUS_ISSUE_TITLES = Object.freeze(['Clued 生产自动发布已停用（clued-migrate-on-main）']);
const STATUS_ISSUE_TITLES = new Set([STATUS_ISSUE_TITLE, ...LEGACY_STATUS_ISSUE_TITLES]);

const conclusionOf = (job, step) => job?.steps?.find((entry) => entry.name === step)?.conclusion ?? null;
const ATTEMPTED = new Set(['success', 'failure', 'cancelled']);

/**
 * classifyRun(jobs) -> { outcome: 'rolled_back' | 'rollback_failed' | 'recovery_failed' | 'released' | 'unresolved' |
 * 'not_attempted', halted }. released: the release job succeeded or G6 reached its verdict.
 */
export function classifyRun(jobs) {
  const release = jobs.find((job) => job.name === RELEASE_JOB);
  const handoff = conclusionOf(release, HANDOFF_STEP);
  const rollback = conclusionOf(jobs.find((job) => job.name === ROLLBACK_JOB), ROLLBACK_STEP);
  // A run from before the rename names its first deploy step by the old name.
  const deploy = conclusionOf(release, FIRST_DEPLOY_STEP) ?? conclusionOf(release, PREDECESSOR_FIRST_DEPLOY_STEP);
  const recovery = conclusionOf(release, RECOVER_STEP);
  const g6 = conclusionOf(release, G6_STEP);
  const outcome = handoff === 'success' ? (rollback === 'success' ? 'rolled_back' : 'rollback_failed')
    : handoff === 'failure' || handoff === 'cancelled' ? 'rollback_failed'
      : recovery === 'failure' || recovery === 'cancelled' ? 'recovery_failed'
        : !ATTEMPTED.has(deploy) ? 'not_attempted'
          : release?.conclusion === 'success' || g6 === 'success' || g6 === 'failure' ? 'released' : 'unresolved';
  const halted = conclusionOf(jobs.find((job) => job.name === HALT_JOB), HALT_STEP) === 'success';
  return { outcome, halted };
}

const ENDS_LOOK_BACK = new Set(['released', 'rollback_failed', 'recovery_failed']);

/** decideHalt(current, previousNewestFirst) -> { halt: true, reason } | { halt: false } */
export function decideHalt(current, previous) {
  if (current.outcome === 'rollback_failed') return { halt: true, reason: 'rollback_failed' };
  if (current.outcome === 'recovery_failed') return { halt: true, reason: 'recovery_failed' };
  if (current.outcome !== 'rolled_back') return { halt: false };
  let rollbacks = 1;
  for (const run of previous) {
    if (rollbacks >= HALT_AFTER_ROLLBACKS) break;
    if (ENDS_LOOK_BACK.has(run.outcome) || run.halted) break;
    // An unresolved run was rolled back by the recovery that followed it.
    if (run.outcome === 'rolled_back' || run.outcome === 'unresolved') rollbacks += 1;
  }
  return rollbacks >= HALT_AFTER_ROLLBACKS ? { halt: true, reason: 'consecutive_rollbacks' } : { halt: false };
}

/** Whether a run can no longer change the decision: it ends the look back, or the count is reached with it. */
const settles = (current, previous) => decideHalt(current, previous).halt ||
  previous.some((run) => run.halted || ENDS_LOOK_BACK.has(run.outcome));

function api(env, fetchImpl) {
  const base = `${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`;
  return async (method, path, body) => {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GH_TOKEN}`, 'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
    return response.status === 204 ? null : response.json();
  };
}
const firstAttemptJobs = async (call, runId) => (await call('GET', `/actions/runs/${runId}/attempts/1/jobs?per_page=100`)).jobs;

/** decide: write halt=true|false and reason to GITHUB_OUTPUT. */
export async function decide({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const call = api(env, fetchImpl);
  const runId = Number(env.GITHUB_RUN_ID);
  const current = classifyRun(await firstAttemptJobs(call, runId));
  const previous = [];
  if (current.outcome === 'rolled_back') {
    // The automatic runs before this one, newest first: push runs on main of this workflow, one page of 100 (§B6).
    const { workflow_runs: runs } = await call('GET', `/actions/workflows/${WORKFLOW_FILE}/runs?branch=main&event=push&per_page=100`);
    for (const run of runs.filter((entry) => entry.id < runId).sort((a, b) => b.id - a.id)) {
      previous.push(classifyRun(await firstAttemptJobs(call, run.id)));
      if (settles(current, previous)) break;
    }
  }
  const decision = decideHalt(current, previous);
  const line = `本次运行：${current.outcome}；回看了 ${previous.length} 个运行（只取一页，最多 100 个）；判停：${decision.halt ? decision.reason : '否'}`;
  console.log(line);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### 自动发布判停\n\n${line}\n`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `halt=${decision.halt}\nreason=${decision.reason ?? ''}\n`);
  return decision;
}

const REASONS = {
  rollback_failed: '回滚失败或读回不一致：生产状态不明。',
  recovery_failed: '未完成的发布（runner 丢失或强制取消）没能恢复到记录的版本，或读不到记录：生产状态不明。',
  consecutive_rollbacks: `连续 ${HALT_AFTER_ROLLBACKS} 个提交的自动发布都以回滚告终。`,
};

/** halt: disable this workflow, then note it on the fixed status issue. A failed disable still leaves the note, and fails. */
export async function halt({ env = process.env, fetchImpl = globalThis.fetch, readEdges = readEdgeCommits } = {}) {
  const call = api(env, fetchImpl);
  let disableError = null;
  try { await call('PUT', `/actions/workflows/${WORKFLOW_FILE}/disable`); } catch (error) { disableError = error; }
  const jobs = await firstAttemptJobs(call, Number(env.GITHUB_RUN_ID)).catch(() => []);
  const failed = jobs.filter((job) => job.name === RELEASE_JOB || job.name === ROLLBACK_JOB || job.name === 'recover').flatMap((job) => job.steps ?? []).filter((step) => step.conclusion === 'failure' || step.conclusion === 'cancelled').map((step) => step.name);
  const edge = await readEdges().catch((error) => ({ error: error?.message ?? String(error) }));
  const served = Object.entries(edge).map(([name, value]) => `- ${name}：${value?.source_commit ? `\`${value.source_commit}\`` : `读不到（${value?.error ?? value}）`}`);
  const run = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const page = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/workflows/${WORKFLOW_FILE}`;
  const body = [
    `@${env.GITHUB_REPOSITORY_OWNER} 生产自动发布已判停：${REASONS[env.HALT_REASON] ?? env.HALT_REASON}`,
    '',
    `- 运行：${run}`,
    ...(env.SOURCE_RUN_ID ? [`- 恢复所跟的发布运行：${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.SOURCE_RUN_ID}`] : []),
    `- 提交：\`${env.GITHUB_SHA}\``,
    `- 停在：${failed.length ? failed.map((name) => `\`${name}\``).join('、') : '（未读到失败步骤）'}`,
    `- 工作流停用：${disableError ? `失败（${disableError.message}），工作流仍启用` : '已停用'}`,
    '',
    '线上正在服务的提交：',
    ...served,
    '',
    `核清生产状态后，在 ${page} 点 Enable workflow 重新启用 whimwren-migrate-on-main 即复位；自动迁移和自动发布一起恢复。`,
  ].join('\n');
  const issues = await call('GET', '/issues?state=open&per_page=100');
  const issue = issues.find((entry) => STATUS_ISSUE_TITLES.has(entry.title) && !entry.pull_request);
  if (issue) await call('POST', `/issues/${issue.number}/comments`, { body });
  else await call('POST', '/issues', { title: STATUS_ISSUE_TITLE, body });
  console.log(body);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### 自动发布已判停\n\n${body}\n`);
  if (disableError) throw disableError;
}

if (import.meta.main) {
  const command = process.argv[2];
  const run = command === 'decide' ? decide : command === 'halt' ? halt : null;
  if (!run) {
    console.error('usage: node scripts/release-halt.mjs decide|halt');
    process.exitCode = 2;
  } else {
    run().catch((error) => {
      console.error(`::error title=Release halt ${command} failed::${error?.message ?? error}`);
      process.exitCode = 1;
    });
  }
}
