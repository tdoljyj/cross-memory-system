// The train's self-rescue (PLAN-cicd-endstate-v3-20261130 §2.2 己′, §4.4): when the tick on main has failed in the last
// RESCUE_AFTER_FAILURES completed runs of whimwren-train-hosted.yml in a row and fails again, the workflow runs one more tick with the
// newest train code whose tick passed: the head of the newest successful run of this workflow on main. A run's conclusion is the tick on
// main's (the rescue never turns it green), so a successful run means that code's tick passed, and a rescue tick's own landings never
// become the code the next rescue picks: a PR that broke the train cannot keep the PR that repairs it from landing, however many PRs
// the rescue lands before it. When that head is this main, the failure is not the code's: no rescue.
// Auxiliary: any read that fails, or no successful run on record, is "no rescue", never an error (the run is red already). Reads: the
// workflow's runs (actions: read), with the run's own GITHUB_TOKEN.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

export const RESCUE_AFTER_FAILURES = 2;
const WORKFLOW = 'whimwren-train-hosted.yml';
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

async function readRuns(fetchImpl, token, root, query) {
  const response = await fetchImpl(`${root}/actions/workflows/${WORKFLOW}/runs?branch=main&exclude_pull_requests=true&${query}`, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28',
      'user-agent': 'whimwren-train-rescue' } });
  if (response.status !== 200) throw new Error(`github_http_${response.status}`);
  const runs = (await response.json())?.workflow_runs;
  if (!Array.isArray(runs)) throw new Error('github_runs_unreadable');
  return runs;
}

// -> { ref, reason }: ref is the commit whose train code to run, or null.
export async function rescueRef({ fetchImpl = globalThis.fetch, repository, token, runId, headSha }) {
  const none = reason => ({ ref: null, reason });
  if (!REPO.test(repository ?? '') || !token || !Number.isSafeInteger(runId)) return none('read_failed');
  const root = `https://api.github.com/repos/${repository}`;
  let completed, succeeded;
  try {
    completed = await readRuns(fetchImpl, token, root, 'status=completed');
    succeeded = await readRuns(fetchImpl, token, root, 'status=success&per_page=1');
  } catch { return none('read_failed'); }
  // The newest completed runs before this one that ended in success or failure (a cancelled or skipped run says nothing of the code).
  const ended = completed.filter(r => r?.id !== runId && r?.head_branch === 'main' && ['success', 'failure'].includes(r?.conclusion)
    && Number.isSafeInteger(r.run_number)).sort((a, b) => b.run_number - a.run_number).slice(0, RESCUE_AFTER_FAILURES);
  if (ended.length < RESCUE_AFTER_FAILURES || ended.some(r => r.conclusion !== 'failure')) return none('not_consecutive');
  const passed = succeeded.find(r => r?.id !== runId && r?.head_branch === 'main' && r?.conclusion === 'success');
  if (!SHA.test(passed?.head_sha ?? '') || /^0+$/.test(passed.head_sha)) return none('no_success');
  if (passed.head_sha === headSha) return none('same_code');
  return { ref: passed.head_sha, reason: 'rescue' };
}

if (import.meta.main) {
  const env = process.env;
  let headSha = env.GITHUB_SHA;
  try { headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.GITHUB_WORKSPACE, encoding: 'utf8' }).trim(); } catch { /* GITHUB_SHA */ }
  const decision = await rescueRef({ repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, runId: Number(env.GITHUB_RUN_ID), headSha })
    .catch(() => ({ ref: null, reason: 'read_failed' }));
  console.log(`whimwren-train-rescue: ${decision.reason}${decision.ref ? ` ${decision.ref}` : ''}`);
  if (decision.ref && env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `ref=${decision.ref}\n`);
}
