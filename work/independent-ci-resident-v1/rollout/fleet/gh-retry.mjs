// The one place the fleet delivery path keeps its gh retry limits and its dispatch (task ff0d17f6;
// PLAN-delivery-workflow-gh-transient-20261205 §4.2, §4.3). Every number here is one the repository already used:
// publish.mjs's RELEASE_MAX_ATTEMPTS (4) and retryReleaseGh's 250 ms doubling, release-migration-workflow.mjs's
// readinessMs (60 s) and pollMs (5 s), and delivery-workflow.mjs's 2 s status poll. publish.mjs imports
// delivery-workflow.mjs, so the shared constants live here and both import this file: this file imports neither.
export const GH_MAX_ATTEMPTS = 4;
export const GH_BACKOFF_MS = 250;
export const DISPATCH_READY_MS = 60_000;
export const DISPATCH_POLL_MS = 5_000;
export const STATUS_POLL_MS = 2_000;

const RUN_ID = /^[1-9][0-9]{0,15}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isRunId = value => typeof value === 'string' && RUN_ID.test(value);
export const isDispatchKey = value => typeof value === 'string' && UUID.test(value);

// An explicit refusal: the same request will answer the same way again. 403 counts only when its wording is not the rate
// limiter's (§4.1 "403 (not rate-limit wording)"): a throttled 403 is the same "this read failed" as any other, so the
// caller retries it. 404 only counts after the readiness window a just-dispatched run may need
// (release-migration-workflow.mjs's readinessMs); everything else is "this read failed".
const THROTTLED = /rate.?limit|abuse/i;
export function refusedNow(stderr, { ready = true } = {}) {
  const status = Number(/(?:^|[^0-9])HTTP(?:\/[\d.]+)?\s+([1-5]\d{2})\b/i.exec(stderr ?? '')?.[1]);
  if (status === 401 || status === 422) return true;
  if (status === 403) return !THROTTLED.test(stderr ?? '');
  return status === 404 && ready;
}

// One refusal code carrying what the next reader needs (§4.4): the step, the exit code, the stderr tail gh already
// truncated to 300 characters, how many attempts were made, the run key and the run id when one is known.
export function workflowUnavailable({ step, stderr = '', exit = null, attempts = 1, key = null, runId = null }) {
  return Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_UNAVAILABLE'), { detail: {
    step, exit, stderr: String(stderr ?? '').slice(-300), attempts,
    ...(key ? { key } : {}), ...(runId ? { runId } : {}) } });
}

// The run a dispatch with this key created, if GitHub lists it: the earliest one first (the concurrency group ran it
// first). A list that cannot be read is "not found"; the caller decides what that means.
export function findRunByKey({ runGh, repository, workflow, key }) {
  const listed = runGh(['api', `repos/${repository}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&per_page=100`,
    '--hostname', 'github.com']);
  if (listed?.status !== 0) return null;
  let body;
  try { body = JSON.parse(listed.stdout); } catch { return null; }
  const title = `fleet-accept-${key}`;
  const found = (Array.isArray(body?.workflow_runs) ? body.workflow_runs : [])
    .filter(run => run?.display_title === title && isRunId(String(run?.id ?? '')))
    .sort((a, b) => Number(a.id) - Number(b.id));
  return found.length ? String(found[0].id) : null;
}

// Dispatch one release run with a key in its run-name (§4.2). A zero exit with this repository's run URL is the
// answer; a non-zero exit or a reply without a usable URL is "unknown", so the run is looked up by key for readyMs
// before the same key dispatches again. An explicit HTTP refusal is thrown at once, never looked up or re-dispatched.
// Returns { runId, key, attempts, at }.
export async function dispatchReleaseRun({ runGh, sleep, signal, now = Date.now, repository, workflow, key, fields,
  readyMs = DISPATCH_READY_MS, pollMs = DISPATCH_POLL_MS, attempts = GH_MAX_ATTEMPTS, requireUrl = true }) {
  if (!isDispatchKey(key)) throw new Error('FLEET_DELIVERY_WORKFLOW_RUN_UNKNOWN');
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    signal?.throwIfAborted();
    const at = now();
    const result = runGh(['workflow', 'run', workflow, '--repo', repository, '--ref', 'main', ...fields,
      '-f', 'fleet_dispatch_key=' + key]);
    if (result?.status === 0) {
      const match = /https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/([1-9][0-9]*)\s*$/.exec(result.stdout ?? '');
      if (match?.[1] === repository) return { runId: match[2], key, attempts: attempt, at };
      // gh exited 0: the run was queued and gh printed no run URL. The door path reads the door anyway (nothing there needs the
      // id), so it keeps the old "queued, id unknown" answer instead of looking a run up that this call cannot even name.
      if (!requireUrl) return { runId: null, key, attempts: attempt, at };
    } else if (refusedNow(result?.stderr, { ready: true })) {
      throw workflowUnavailable({ step: 'dispatch', stderr: result?.stderr, exit: result?.status ?? null, attempts: attempt, key });
    }
    last = result;
    // 结果不明：按键查回。查到就认领这个运行，不重派；查不到才判定没建。
    for (let waited = 0; ; waited += pollMs) {
      signal?.throwIfAborted();
      const runId = findRunByKey({ runGh, repository, workflow, key });
      if (runId) return { runId, key, attempts: attempt, at };
      if (waited + pollMs > readyMs) break;
      await sleep(pollMs);
    }
    if (attempt < attempts) await sleep(GH_BACKOFF_MS * 2 ** (attempt - 1));
  }
  throw workflowUnavailable({ step: 'dispatch', stderr: last?.stderr, exit: last?.status ?? null, attempts, key });
}
