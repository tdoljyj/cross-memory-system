// Mechanical mode 'on' (ComponentVersioning v0.5 §2, Owner decision 0137a8bc): the port the train composes with, as
// train.mechanical. The release command runs only in the dispatched workflow (no secret, no write permission); its output is read
// here as data, verified with main's code (git.verify) and committed by the landing port. Every failure is a refusal, and a
// refusal leaves what the train does without this port. Git, the Actions API and the landing port are passed in.
import { createHash } from 'node:crypto';
import { MECHANICAL_WORKFLOW, decodeCandidateLog, mechanicalOnRunName, planMechanical } from './train-mechanical.mjs';

export const MECHANICAL_JOB = 'train-mechanical';
// A run without a result for this long is given up, so a lost runner cannot hold the queue.
export const MECHANICAL_RUN_TIMEOUT_MS = 30 * 60_000;
const RUN_PAGES = 3;
// The waits between the reads of one admission, and the time after which it is not read again.
const ADMIT_PAUSES_MS = Object.freeze([1_000, 3_000]);
const ADMIT_RETRY_LIMIT_MS = 30_000;
// A run that ended without a result is the runner's or GitHub's trouble (a failed release command or verification ends in a
// successful run whose result says so): it is dispatched again, at most max_attempts_per_pr times.
const NO_RESULT = Object.freeze(['cancelled', 'skipped', 'failure', 'timed_out', 'startup_failure', 'stale']);
const NETWORK = /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_[A-Z_]+)$/;
const busy = status => status === 429 || status >= 500;

// An error that says nothing about the pull request: no answer, 429, 5xx, a rate limit. The member waits for the next tick.
export function transientError(error) {
  return error?.transient === true || error?.rateLimited === true || busy(error?.status)
    || error?.name === 'TimeoutError' || error?.name === 'AbortError'
    || (error?.name === 'TypeError' && error.message === 'fetch failed')
    || NETWORK.test(error?.cause?.code ?? error?.code ?? '');
}

export function createMechanicalOn({ config, git, actions, landing, log = () => {}, clock = Date.now,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  if (config?.mode !== 'on') return null;
  const route = `/actions/workflows/${MECHANICAL_WORKFLOW}`;
  const limit = () => ({ signal: AbortSignal.timeout(10_000) });
  // Names dispatched by this port: the run list may not show them yet on the next step of the same beat.
  const sent = new Set();
  const say = fields => log(JSON.stringify({ train_mechanical: fields }));
  const why = error => String(error?.reason ?? error?.code ?? error?.message ?? error).slice(0, 200);

  async function runs() {
    const all = [];
    for (let page = 1; page <= RUN_PAGES; page++) {
      const read = await actions.getJson(`${route}/runs?per_page=100&page=${page}`, limit());
      if (!Array.isArray(read?.workflow_runs)) throw new Error('mechanical_runs_unreadable');
      all.push(...read.workflow_runs);
      if (read.workflow_runs.length < 100) break;
    }
    return all;
  }

  // The title and the conclusion of a run are whatever its own workflow file says, and any branch can carry this file: only a
  // dispatch of main's copy is a result (a tag may be named main, so the commit is checked too, where the run is used).
  const dispatched = run => run?.event === 'workflow_dispatch' && run.head_branch === 'main';

  // -> the candidate in the run's job log (no artifact is stored); null when the log has expired.
  async function candidate(run) {
    const read = await actions.getJson(`/actions/runs/${run.id}/jobs?per_page=100`, limit());
    const job = read?.jobs?.find(j => j?.name === MECHANICAL_JOB);
    if (!job) throw new Error('mechanical_result_missing');
    let log;
    try { log = await actions.download(`/actions/jobs/${job.id}/logs`, limit()); } catch (error) {
      if (error?.status === 404 || error?.status === 410) return null;
      throw error;
    }
    const text = decodeCandidateLog(log.toString('utf8'));
    if (text === null) throw new Error('mechanical_result_missing');
    return JSON.parse(text);
  }

  async function attempt({ batchId, generation, main, member, previous, tip, trigger }) {
    const { pr, headSha: head } = member;
    await git.fetch([main, previous, head]);
    const checked = await git.precheck({ previous, head, main });
    if (!checked.ok) return { state: 'refused', reason: checked.reason };
    // The tree, not the commit: a step commit composed again has another sha and the same content.
    const name = mechanicalOnRunName({ pr, head, tree: await git.treeOf(previous), trigger });
    const all = await runs();
    let found = null;
    for (const run of all.filter(r => dispatched(r) && r.display_title === name)) {
      if (!await git.onMain(run.head_sha)) continue;
      if (run.status !== 'completed') {
        if (clock() - Date.parse(run.created_at ?? '') > MECHANICAL_RUN_TIMEOUT_MS) return { state: 'refused', reason: 'run_timeout' };
        return { state: 'pending' };
      }
      if (NO_RESULT.includes(run.conclusion)) continue;
      if (run.conclusion !== 'success') return { state: 'refused', reason: 'run_failed' };
      found = await candidate(run);
      if (found) break;
    }
    if (!found) {
      if (sent.has(name)) return { state: 'pending' };
      const attempts = all.filter(r => dispatched(r) && String(r?.display_title).startsWith(`train-mechanical-on #${pr} `)).length;
      const plan = planMechanical({ config, trigger, attempts });
      if (!plan.run) return { state: 'refused', reason: plan.reason };
      const inputs = { pr: String(pr), head, previous, main, trigger, tree: await git.treeOf(previous) };
      // Before the call: an unclear answer may still have started a run, and the next tick finds it by name.
      sent.add(name);
      const response = await actions.post(`${route}/dispatches`, { ref: 'main', inputs }, limit());
      if (response?.status === 204) return { state: 'pending' };
      if (busy(response?.status) || response?.headers?.get?.('retry-after')) return { state: 'pending', unreadable: true, reason: 'dispatch_unanswered' };
      return { state: 'refused', reason: 'dispatch_failed' };
    }
    if (found.ok !== true) return { state: 'refused', reason: String(found.reason ?? 'result_invalid') };
    const verified = await git.verify({ previous, head, main, entries: found.entries });
    if (!verified.ok) return { state: 'refused', reason: verified.reason };
    const delta = await git.delta({ previous, head, tree: verified.tree });
    const sha = await landing.commitBatchStep({ batchId, generation, tipOid: tip, previous, head, ...delta, tree: verified.tree,
      message: `Merge train batch: #${pr} (${head.slice(0, 12)})`,
      effectId: createHash('sha256').update(`mechanical-step\0${batchId}\0${generation}\0${tip}\0${verified.tree}`).digest('hex') });
    say({ pr, head, previous, committed: sha, version: verified.pluginVersion ?? null });
    return { state: 'ready', sha };
  }

  return Object.freeze({
    // The checkout is shallow: the history is fetched here, before a batch lease (90 s, not renewable) starts.
    async prepare() {
      try { await git.prepare?.(); } catch (error) { say({ prepare_failed: why(error) }); }
    },
    // A pull request GitHub calls unmergeable: true only when nothing the train refuses up front is in its way. While it is
    // boarding, a read that keeps failing is read a few times and then refused: no run is dispatched for it, so no attempt would
    // ever be counted and the train would skip the member for good. A member already in a batch is not put out for a failed
    // read: 'unknown', the batch waits.
    async admits({ member, mainSha, boarding = false }) {
      const started = clock();
      for (let read = 0; ; read++) {
        try {
          await git.fetch([mainSha, member.headSha]);
          const checked = await git.precheck({ previous: mainSha, head: member.headSha, main: mainSha });
          if (!checked.ok) say({ pr: member.pr, head: member.headSha, refused: checked.reason });
          return checked.ok === true;
        } catch (error) {
          const waits = !boarding && transientError(error);
          const again = boarding && transientError(error) && read < ADMIT_PAUSES_MS.length && clock() - started < ADMIT_RETRY_LIMIT_MS;
          say({ pr: member.pr, head: member.headSha, [waits || again ? 'unread' : 'refused']: why(error) });
          if (waits) return 'unknown';
          if (!again) return false;
          await pause(ADMIT_PAUSES_MS[read]);
        }
      }
    },
    async collides({ previous, head }) {
      try {
        await git.fetch([previous, head]);
        return await git.needsNumber({ previous, head });
      } catch (error) {
        say({ head, previous, collision_unreadable: why(error) });
        return transientError(error) ? 'unknown' : false;
      }
    },
    async step(input) {
      let out;
      try { out = await attempt(input); } catch (error) {
        out = transientError(error) ? { state: 'pending', unreadable: true, reason: why(error) } : { state: 'refused', reason: why(error) };
      }
      if (out.state !== 'ready') say({ pr: input.member.pr, head: input.member.headSha, previous: input.previous, ...out });
      return out;
    },
  });
}
