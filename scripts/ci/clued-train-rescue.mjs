// The train's self-rescue (PLAN-cicd-endstate-v3-20261130 §2.2 己′, §4.4): when the tick on main has failed in the last
// RESCUE_AFTER_FAILURES completed runs of clued-train-hosted.yml in a row and fails again, the workflow runs one more tick with the train
// code of main as it was when the executor App last landed: the `before` of its newest push to main. That code landed then; a PR that
// broke the train since cannot keep the PR that repairs it from landing. The run stays red (its conclusion is the tick on main's), so
// the run history keeps counting main's failures and the rescue goes on until main's own tick passes again.
// Auxiliary: any read that fails, no landing by the executor, or the last landing's main being this main, is "no rescue", never an
// error (the run is red already). Reads: the workflow's runs (actions: read) and the repository's activity (contents: read), each one
// page at GitHub's default size, with the run's own GITHUB_TOKEN.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { AUTOMATION_BOT } from './clued-work-admission.mjs';

export const RESCUE_AFTER_FAILURES = 2;
const WORKFLOW = 'clued-train-hosted.yml';
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

async function read(fetchImpl, token, url) {
  const response = await fetchImpl(url, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28', 'user-agent': 'clued-train-rescue' } });
  if (response.status !== 200) throw new Error(`github_http_${response.status}`);
  return response.json();
}

// -> { ref, reason }: ref is the commit whose train code to run, or null.
export async function rescueRef({ fetchImpl = globalThis.fetch, repository, token, runId, headSha, executorLogin = AUTOMATION_BOT.login }) {
  const none = reason => ({ ref: null, reason });
  if (!REPO.test(repository ?? '') || !token || !Number.isSafeInteger(runId)) return none('read_failed');
  const root = `https://api.github.com/repos/${repository}`;
  let runs, pushes;
  try {
    runs = (await read(fetchImpl, token, `${root}/actions/workflows/${WORKFLOW}/runs?branch=main&status=completed&exclude_pull_requests=true`))?.workflow_runs;
    pushes = await read(fetchImpl, token, `${root}/activity?ref=${encodeURIComponent('refs/heads/main')}&activity_type=push`);
  } catch { return none('read_failed'); }
  if (!Array.isArray(runs) || !Array.isArray(pushes)) return none('read_failed');
  // The newest completed runs before this one that ended in success or failure (a cancelled or skipped run says nothing of the code).
  const ended = runs.filter(r => r?.id !== runId && r?.head_branch === 'main' && ['success', 'failure'].includes(r?.conclusion)
    && Number.isSafeInteger(r.run_number)).sort((a, b) => b.run_number - a.run_number).slice(0, RESCUE_AFTER_FAILURES);
  if (ended.length < RESCUE_AFTER_FAILURES || ended.some(r => r.conclusion !== 'failure')) return none('not_consecutive');
  const landing = pushes.find(p => p?.activity_type === 'push' && p.ref === 'refs/heads/main' && p.actor?.login === executorLogin);
  if (!SHA.test(landing?.before ?? '')) return none('no_landing');
  if (landing.before === headSha) return none('same_code');
  return { ref: landing.before, reason: 'rescue' };
}

if (import.meta.main) {
  const env = process.env;
  let headSha = env.GITHUB_SHA;
  try { headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: env.GITHUB_WORKSPACE, encoding: 'utf8' }).trim(); } catch { /* GITHUB_SHA */ }
  const decision = await rescueRef({ repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, runId: Number(env.GITHUB_RUN_ID), headSha })
    .catch(() => ({ ref: null, reason: 'read_failed' }));
  console.log(`clued-train-rescue: ${decision.reason}${decision.ref ? ` ${decision.ref}` : ''}`);
  if (decision.ref && env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `ref=${decision.ref}\n`);
}
