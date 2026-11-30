// Same tree, same check, one real run (rule 41ab823a; FABLE-main-push-tree-reuse §2.2): whether a main push may
// reuse the merged PR head's passing run of the same tree. Pure judgement over GitHub's own records: it imports no
// repository file, so the admission gate (a Source v2 walk entry) pulls only this file into the resident closure.
// scripts/ci/clued-push-reuse.mjs re-exports it and adds the tested-tree artifact proof of G4 and IFE2E.
//
// Why a push ran its heavy jobs (FABLE-tree-reuse-close-out §3): `reason` is always one code of REASONS below, never an
// error text, a reply body or a URL. The gate prints it as "main push tree reuse: <code>; the heavy jobs run".
// How to read it:
//   merged_tree_differs, base_not_ancestor, required_jobs_not_passed, pr_run_not_passed, pr_run_actor,
//   merged_pr_missing: this tree has no evidence that counts; the real run is right.
//   pr_run_in_flight (gate-decided workflows only): the head's run of this very tree is still going and its gate was
//   seen to admit it (every required job listed under its real name), so it is the tree's one real run; the gate
//   answers TREE_RUN_IN_FLIGHT and runs no heavy job (run_heavy stays true: no proof).
//   pr_run_gate_undecided: that run's gate was still deciding after TREE_RUN_POLLS more reads, TREE_RUN_POLL_INTERVAL_MS
//   apart; pr_run_not_admitted: its gate refused ("-skipped" names), a required job already failed, or the job list is
//   not that of an admitted run. Either way the PR run may never test the tree, so this push is its real run.
//   github_request_failed@<step>:<HTTP status>, github_request_threw@<step> (timeout, no network),
//   *_listing_incomplete, latest_attempt_changed, request_budget, unexpected_error@<step>: the evidence may exist
//   but was not read; look into it when it shows up.
// <step> is the read in progress, one of STEPS.
// When that reuse proves nothing (and is not pr_run_in_flight), C2 decides the same push by main's required checks on
// the commit or its same-tree second parent (evaluateRequiredChecks, at the end); if it refuses too, the gate also
// prints "main push required checks by tree: <code>; the heavy jobs run" with its own code (checks_reason).

export const SHA = /^[a-f0-9]{40}$/;
export const MAX_BYTES = 64 * 1024;
// Workflows whose main push may reuse the merged PR head's passing run of the same tree.
// proof 'tree-report': the workflow's own push-reuse job reads the tested-tree artifact the PR run uploaded
//   (clued-push-reuse.mjs supplies that proof).
// proof 'ancestry': the admission gate decides (clued-work-admission.mjs gate()); main's old tip must be an
//   ancestor of the head, so the PR run's test merge had the head's tree, and every listed job (each a required
//   check under its job id) plus the gate must have passed exactly once in the head's latest run.
export const TARGETS = Object.freeze({
  'clued-g4-database.yml': {
    proof: 'tree-report',
    job: 'Supabase migration, RLS, transaction, and pgTAP',
    steps: ['Prepare, start and verify one fresh isolated Supabase runtime', 'Run Unified Record V2 RLS and transaction tests', 'Run Project Lifecycle Successor v2 database and surface tests'],
  },
  'information-flow-e2e.yml': {
    proof: 'tree-report',
    job: 'Information Flow E2E over the local Worker and Supabase stack',
    steps: ['Run the Information Flow E2E harness', 'Recompute normalized evidence digests'],
  },
  'clued-required-tests.yml': { proof: 'ancestry', jobs: Object.freeze(['clued-cloud-tests', 'ci-suites', 'migration-verify', 'gitleaks', 'trivy', 'contract-placement']) },
  'clued-required-tests-windows.yml': { proof: 'ancestry', jobs: Object.freeze(['ci-suites-windows']) },
});
const GATE_JOB = 'admission-gate';
// Existing repository executor identity, observed on PR #688. This permits
// proof lookup only; it does not move a bot onto the trusted runner route.
const EXECUTOR_LOGIN = 'clued-admission[bot]';
const executorMerged = (actor) => actor?.login === EXECUTOR_LOGIN && actor.id === 337003645 && actor.type === 'Bot';
// Who may have triggered the PR run. The caller decides; without a caller's word only the owner counts.
const ownerTriggered = (owner) => (actor) => actor?.login === owner;
// The closed vocabulary of refusals, clued-push-reuse.mjs's included (R3c scans both files against it).
export const REASONS = Object.freeze([
  // the push is not a subject
  'pr_and_dispatch_always_run', 'push_context_not_eligible', 'tree_report_proof_unavailable',
  // the merge, its PR and the head's run
  'merge_identity', 'merged_pr_identity', 'merged_tree_differs', 'pr_listing_incomplete', 'merged_pr_missing',
  'run_listing_incomplete', 'pr_run_not_passed', 'pr_run_in_flight', 'pr_run_gate_undecided', 'pr_run_not_admitted',
  'pr_run_actor', 'pr_run_identity', 'job_listing_incomplete',
  'latest_run_listing_incomplete', 'latest_attempt_changed', 'proof_kind', 'base_not_ancestor', 'required_jobs_not_passed',
  // reading: the last three carry "@<step>", a failed request also ":<HTTP status>"
  'request_budget', 'artifact_too_large', 'github_request_failed', 'github_request_threw', 'unexpected_error',
  // the tested-tree artifact proof (clued-push-reuse.mjs)
  'isolation_project', 'isolation_ports', 'archive_size', 'archive_directory', 'archive_entries', 'archive_entry',
  'archive_shape', 'archive_local_entry', 'archive_unpacked_size', 'heavy_job_missing', 'heavy_steps_not_passed',
  'tested_tree_identity', 'tested_isolation_identity', 'artifact_listing_incomplete', 'artifact_identity', 'artifact_digest',
  'report_context', 'report_checkout', 'report_run', 'report_dirty_paths', 'report_isolation_diff',
  // C2, by main's required checks (evaluateRequiredChecks)
  'rules_listing_incomplete', 'main_not_fast_forward_only', 'required_checks_unlisted', 'check_listing_incomplete',
  'required_checks_not_passed',
]);
// The reads, in the reuse branch's order; "report" is every read of the tested-tree artifact proof. The in-flight
// branch (甲2) reads compare before jobs, and jobs up to 1 + TREE_RUN_POLLS times.
// C2 reads merge, rules, checks (the commit's), then source, compare and checks (the second parent's).
export const STEPS = Object.freeze(['merge', 'pulls', 'pr', 'source', 'runs', 'jobs', 'runs_again', 'compare', 'report', 'rules', 'checks']);
// 甲2: a head run whose gate is still deciding is read again this often, at most this many more times (60 s in all).
export const TREE_RUN_POLL_INTERVAL_MS = 10_000;
export const TREE_RUN_POLLS = 6;
// Reads per push: the reuse and the tree-report proof stay within 9; the in-flight branch reads merge, pulls, pr,
// source, runs, compare and then the job list up to 1 + TREE_RUN_POLLS times (13).
const REQUEST_BUDGET = 9;
const IN_FLIGHT_REQUEST_BUDGET = 14;
export class ProofRefusal extends Error {
  constructor(code) { super(code); this.name = 'ProofRefusal'; this.code = code; }
}
const fallback = (reason) => ({ run_heavy: true, reason, current_sha_pass: false });
export const requireProof = (condition, reason) => { if (!condition) throw new ProofRefusal(reason); };

// The merge and its PR: an owner PR into main from this repository, merged as this commit, whose tree is the head's.
function validateMerge({ repository, owner, sha, workflow, merge, pr, sourceCommit }) {
  requireProof(TARGETS[workflow] && merge.sha === sha && SHA.test(sha), 'merge_identity');
  requireProof(pr.state === 'closed' && pr.merged === true && pr.merge_commit_sha === sha &&
    Number.isSafeInteger(pr.number) && pr.base?.ref === 'main' &&
    pr.base?.repo?.full_name === repository && pr.head?.repo?.full_name === repository &&
    pr.user?.login === owner && (pr.merged_by?.login === owner || executorMerged(pr.merged_by)) &&
    SHA.test(pr.head?.sha), 'merged_pr_identity');
  requireProof(merge.parents?.length === 2 && merge.parents[1].sha === pr.head.sha &&
    sourceCommit.sha === pr.head.sha && SHA.test(merge.commit?.tree?.sha) &&
    merge.commit.tree.sha === sourceCommit.commit?.tree?.sha, 'merged_tree_differs');
}
// The run: the head's pull_request run of this workflow in this repository, triggered by whom the caller allows.
function validateRun({ repository, workflow, pr, run, runActorAllowed }) {
  requireProof(runActorAllowed(run.actor) === true, 'pr_run_actor');
  requireProof(run.event === 'pull_request' &&
    run.path === `.github/workflows/${workflow}` && run.head_sha === pr.head.sha &&
    run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
    Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_attempt) &&
    run.run_attempt > 0 && Array.isArray(run.pull_requests) &&
    (run.pull_requests.length === 0 || run.pull_requests.some((p) => p.number === pr.number)), 'pr_run_identity');
}
// The merge, its PR and the PR's latest run of this workflow, as both proofs require them.
export function validateMergedRun({ repository, owner, sha, workflow, merge, pr, sourceCommit, run, jobs,
  runActorAllowed = ownerTriggered(owner) }) {
  validateMerge({ repository, owner, sha, workflow, merge, pr, sourceCommit });
  requireProof(run.status === 'completed' && run.conclusion === 'success', 'pr_run_not_passed');
  validateRun({ repository, workflow, pr, run, runActorAllowed });
  // GitHub clears pull_requests on closed-PR runs (#688 was observed empty). The tree-report proof binds the PR
  // number through its immutable report; the ancestry proof needs every required job under its real name, which
  // the workflows give only to an admitted owner PR against main from this repository.
  requireProof(Number.isSafeInteger(jobs.total_count) && jobs.total_count < 100 &&
    jobs.jobs?.length === jobs.total_count, 'job_listing_incomplete');
}

// The executor bot's run counts for the 'ancestry' workflows only (validateAncestryEvidence says why).
const ancestryActor = (owner) => (actor) => actor?.login === owner || executorMerged(actor);
// main's old tip (the merge's first parent) is an ancestor of the head, so every earlier PR test merge had its tree.
function validateAncestry({ merge, compare }) {
  const base = merge.parents[0]?.sha;
  requireProof(SHA.test(base) && ['ahead', 'identical'].includes(compare?.status) && compare.behind_by === 0 &&
    compare.base_commit?.sha === base && compare.merge_base_commit?.sha === base, 'base_not_ancestor');
}

// No artifact: main's old tip (the merge's first parent) must be an ancestor of the head. main only moves
// forward (non_fast_forward rule), so the base of every earlier PR test merge was one too, and that merge's
// tree was the head's tree. Each listed job and the gate passed exactly once; any other job (a "-skipped"
// copy, a job the table does not know) means the run is not the evidence this table describes.
export function validateAncestryEvidence({ repository, owner, sha, workflow, merge, pr, sourceCommit, run, jobs, compare }) {
  const target = TARGETS[workflow];
  requireProof(target?.proof === 'ancestry', 'proof_kind');
  // The executor bot's run counts here and only here (#1202: the head was its merge of main). The heavy jobs carry
  // their real names on a bot run only after the gate proved that merge (automation_self_hosted), and the names are
  // required below; a bot run without that proof has "-skipped" names. The tree-report workflows (G4, IFE2E) have no
  // such name proof, so clued-push-reuse.mjs passes nothing and keeps the owner only.
  validateMergedRun({ repository, owner, sha, workflow, merge, pr, sourceCommit, run, jobs, runActorAllowed: ancestryActor(owner) });
  validateAncestry({ merge, compare });
  const expected = [GATE_JOB, ...target.jobs];
  requireProof(jobs.jobs.length === expected.length && expected.every((name) =>
    jobs.jobs.filter((job) => job.name === name && job.run_id === run.id && job.status === 'completed' &&
      job.conclusion === 'success').length === 1), 'required_jobs_not_passed');
  return { run_heavy: false, reason: 'prior_pr_tested_identical_tree', source_run_id: run.id,
    source_attempt: run.run_attempt, source_pr: pr.number, tested_tree: merge.commit.tree.sha,
    current_sha_pass: false, qualification: 'PR_EVIDENCE_ONLY' };
}

// 甲2 (FABLE-same-tree-main-push-redesign-20261123 §3): the head's latest run of an 'ancestry' workflow is not
// finished. Everything validateAncestryEvidence proves without the jobs is proved here the same way: this merge of this
// owner PR, the head's tree, the head's pull_request run of this workflow by the owner or the executor bot, main's old
// tip an ancestor of the head. evaluatePush proves this before it reads any job.
export function validateInFlightRun({ repository, owner, sha, workflow, merge, pr, sourceCommit, run, compare }) {
  requireProof(TARGETS[workflow]?.proof === 'ancestry', 'proof_kind');
  validateMerge({ repository, owner, sha, workflow, merge, pr, sourceCommit });
  requireProof(run.status !== 'completed', 'pr_run_not_passed');
  validateRun({ repository, workflow, pr, run, runActorAllowed: ancestryActor(owner) });
  validateAncestry({ merge, compare });
}
// Then the run's job list must show its gate admitted: the gate job once and passed, every required job once under
// its real name (the workflows give those names only to an admitted run) and not failed, and no other job. Only then
// is that run sure to test this very tree, the tree's one real run, and the gate runs no heavy job of the main push.
// The gate seen still deciding (the run's only job, not concluded otherwise than success) is pr_run_gate_undecided,
// which evaluatePush reads again; anything else is pr_run_not_admitted. It is no evidence of a pass: run_heavy stays
// true and current_sha_pass false, so no reader can take it for a green result; a re-run of the main push (attempt 2)
// never comes here and runs for real.
export function validateInFlightEvidence({ repository, owner, sha, workflow, merge, pr, sourceCommit, run, compare, jobs }) {
  validateInFlightRun({ repository, owner, sha, workflow, merge, pr, sourceCommit, run, compare });
  requireProof(Number.isSafeInteger(jobs?.total_count) && jobs.total_count < 100 &&
    jobs.jobs?.length === jobs.total_count, 'job_listing_incomplete');
  const ofRun = (name) => jobs.jobs.filter((job) => job.name === name && job.run_id === run.id);
  const gates = ofRun(GATE_JOB);
  requireProof(!(jobs.jobs.length === 1 && gates.length === 1 &&
    (gates[0].status !== 'completed' || gates[0].conclusion === 'success')), 'pr_run_gate_undecided');
  const required = TARGETS[workflow].jobs;
  requireProof(gates.length === 1 && gates[0].status === 'completed' && gates[0].conclusion === 'success' &&
    jobs.jobs.length === 1 + required.length && required.every((name) => ofRun(name).length === 1 &&
      [null, 'success'].includes(ofRun(name)[0].conclusion)), 'pr_run_not_admitted');
  return { ...fallback('pr_run_in_flight'), source_run_id: run.id, source_attempt: run.run_attempt,
    source_pr: pr.number, source_status: String(run.status), source_jobs: jobs.total_count, tested_tree: merge.commit.tree.sha };
}

async function limitedBody(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    requireProof(size <= MAX_BYTES, 'artifact_too_large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// A first-attempt push to main of a table workflow in this owner's repository, by one of `actors`, with a token.
const pushContextEligible = (env, actors) => env.GITHUB_REF === 'refs/heads/main' && actors.includes(env.GITHUB_ACTOR) &&
  SHA.test(env.GITHUB_SHA) && Object.hasOwn(TARGETS, env.REUSE_WORKFLOW ?? '') &&
  /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? '') &&
  env.GITHUB_REPOSITORY.split('/')[0] === env.GITHUB_REPOSITORY_OWNER && Boolean(env.GITHUB_TOKEN);

// GitHub reads for one judgement: each read names its step, at most `budget` reads, a failed or thrown read is a
// refusal naming the step (and the HTTP status), never the error text.
function githubReader(env, fetchImpl, budget) {
  const base = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}`;
  const reader = { budget, requests: 0, step: STEPS[0] };
  reader.get = async (name, suffix, binary = false) => {
    reader.step = name;
    requireProof(++reader.requests <= reader.budget, 'request_budget');
    let response;
    try {
      response = await fetchImpl(base + suffix, { headers: {
        accept: 'application/vnd.github+json', authorization: `Bearer ${env.GITHUB_TOKEN}`,
        'x-github-api-version': '2022-11-28',
      }, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new ProofRefusal(`github_request_threw@${name}`);
    }
    if (!response.ok) throw new ProofRefusal(`github_request_failed@${name}:${Number.isSafeInteger(response.status) ? response.status : 0}`);
    if (binary) return limitedBody(response);
    const body = await response.json();
    // Every reply read here is a JSON object or array; anything else is unexpected at this step.
    if (body === null || typeof body !== 'object') throw new TypeError('reply shape');
    return body;
  };
  return reader;
}
// Unavailable, stale or unqualified proof costs a real run, never a fake PASS; the reason is a code of REASONS
// and nothing else: an error that is not a refusal gives only the step it happened at.
function refusalOf(error, step) {
  if (error instanceof ProofRefusal && REASONS.includes(String(error.code).split('@')[0])) return fallback(error.code);
  return fallback(`unexpected_error@${step}`);
}

// run_heavy=false only on proof; any unavailable, stale or unqualified evidence costs a real run, never a fake PASS.
// `reportProof` (clued-push-reuse.mjs) completes a 'tree-report' target; without it such a target always runs.
// `sleep` is the pause between reads of an in-flight run's job list (the gate passes its own).
// For an 'ancestry' target the head's run of this workflow is read first (unchanged); when it proves nothing and is not
// the tree's run in flight, C2 (evaluateRequiredChecks below) decides by main's required checks, and its own code, when
// it refuses too, comes back as checks_reason beside the first one.
export async function evaluatePush(env, fetchImpl = fetch, options = {}) {
  const byRun = await evaluatePushByRun(env, fetchImpl, options);
  if (byRun.run_heavy === false || byRun.reason === 'pr_run_in_flight' || env.GITHUB_EVENT_NAME !== 'push' ||
    TARGETS[env.REUSE_WORKFLOW]?.proof !== 'ancestry') return byRun;
  const byChecks = await evaluateRequiredChecks(env, fetchImpl);
  return byChecks.run_heavy === false ? byChecks : { ...byRun, checks_reason: byChecks.reason };
}

async function evaluatePushByRun(env, fetchImpl, { reportProof = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  if (env.GITHUB_EVENT_NAME !== 'push') return fallback('pr_and_dispatch_always_run');
  if (!pushContextEligible(env, [env.GITHUB_REPOSITORY_OWNER, EXECUTOR_LOGIN])) return fallback('push_context_not_eligible');
  const target = TARGETS[env.REUSE_WORKFLOW];
  if (target.proof === 'tree-report' && typeof reportProof !== 'function') return fallback('tree_report_proof_unavailable');
  const reader = githubReader(env, fetchImpl, REQUEST_BUDGET);
  const { get } = reader;
  try {
    const sha = env.GITHUB_SHA;
    const merge = await get('merge', `/commits/${sha}`);
    const prs = await get('pulls', `/commits/${sha}/pulls?per_page=100`);
    requireProof(Array.isArray(prs) && prs.length < 100, 'pr_listing_incomplete');
    const exact = prs.filter((pr) => pr.merge_commit_sha === sha && pr.merged_at);
    requireProof(exact.length === 1, 'merged_pr_missing');
    const pr = await get('pr', `/pulls/${exact[0].number}`);
    const sourceCommit = await get('source', `/commits/${pr.head.sha}`);
    // Select the latest run, not an earlier green result after a failed retry.
    const runPath = `/actions/workflows/${env.REUSE_WORKFLOW}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`;
    const runs = await get('runs', runPath);
    requireProof(Number.isSafeInteger(runs.total_count) && runs.total_count > 0 && runs.total_count < 100 &&
      runs.workflow_runs?.length === runs.total_count, 'run_listing_incomplete');
    const run = [...runs.workflow_runs].sort((a, b) => b.run_number - a.run_number)[0];
    const jobsPath = `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`;
    // 甲2: an unfinished latest run of a gate-decided workflow is this tree's one real run once its gate is seen to
    // have admitted it. Identity, tree, actor and ancestry first; then its job list, read again while the gate decides.
    if (target.proof === 'ancestry' && run.status !== 'completed') {
      reader.budget = IN_FLIGHT_REQUEST_BUDGET;
      const compare = await get('compare', `/compare/${merge.parents?.[0]?.sha}...${pr.head.sha}`);
      const evidence = { repository: env.GITHUB_REPOSITORY, owner: env.GITHUB_REPOSITORY_OWNER,
        sha, workflow: env.REUSE_WORKFLOW, merge, pr, sourceCommit, run, compare };
      validateInFlightRun(evidence);
      for (let read = 0; ; read += 1) {
        const jobs = await get('jobs', jobsPath);
        try {
          return validateInFlightEvidence({ ...evidence, jobs });
        } catch (error) {
          if (!(error instanceof ProofRefusal) || error.code !== 'pr_run_gate_undecided' || read >= TREE_RUN_POLLS) throw error;
        }
        await sleep(TREE_RUN_POLL_INTERVAL_MS);
      }
    }
    // Said here, before anything else is read about it: a latest run that is unfinished or not green is no evidence.
    requireProof(run.status === 'completed' && run.conclusion === 'success', 'pr_run_not_passed');
    const jobs = await get('jobs', jobsPath);
    // Read again after the evidence: a retry or newer run that started meanwhile voids the earlier green proof.
    const latestUnchanged = async () => {
      const fresh = await get('runs_again', runPath);
      requireProof(Number.isSafeInteger(fresh.total_count) && fresh.total_count < 100 &&
        fresh.workflow_runs?.length === fresh.total_count, 'latest_run_listing_incomplete');
      const latest = [...fresh.workflow_runs].sort((a, b) => b.run_number - a.run_number)[0];
      requireProof(latest?.id === run.id && latest.run_attempt === run.run_attempt &&
        latest.status === 'completed' && latest.conclusion === 'success' &&
        latest.head_sha === run.head_sha && latest.path === run.path, 'latest_attempt_changed');
    };
    const evidence = { repository: env.GITHUB_REPOSITORY, owner: env.GITHUB_REPOSITORY_OWNER,
      sha, workflow: env.REUSE_WORKFLOW, merge, pr, sourceCommit, run, jobs };
    if (target.proof === 'ancestry') {
      await latestUnchanged();
      const compare = await get('compare', `/compare/${merge.parents?.[0]?.sha}...${pr.head.sha}`);
      return validateAncestryEvidence({ ...evidence, compare });
    }
    reader.step = 'report';
    return await reportProof({ env, get: (suffix, binary) => get('report', suffix, binary), evidence, latestUnchanged });
  } catch (error) {
    return refusalOf(error, reader.step);
  }
}

// C2 (FABLE-cicd-framework-v1 §2.5 item 2, PLAN-cicd-endstate-s6-s8 step 11): same tree, every required check passed,
// one real run. A main push runs no heavy job when its tree already passed every check main's rules require, on
// - the pushed commit itself: push landing fast-forwards main to S, which its clued-train/staging run checked; or
// - the merge's second parent of the same tree (github-merge; the PR kept up to date with main), main's old tip an
//   ancestor of it, so each PR test merge had this tree.
// The required list is GitHub's own rules for main, read at the push (rules/branches/main: every active ruleset's
// required_status_checks), never a copy. A check counts by its name and, when the rule names one, its App; per check the
// latest run that was not skipped (a skipped run tested nothing; the head's later copies are its PR's closed event)
// must be completed and successful. main must be fast-forward only, which the ancestry argument needs.
const TRAIN_LOGIN = 'clued-ci-checks-turing-20261018[bot]';
// Reads: the commit, the rules, up to 3 pages of check runs of each candidate, the second parent and the compare.
const CHECKS_REQUEST_BUDGET = 10;
const CHECK_PAGE = 100;

export function requiredChecksOf(rules) {
  requireProof(Array.isArray(rules) && rules.length < 100, 'rules_listing_incomplete');
  requireProof(rules.some((rule) => rule?.type === 'non_fast_forward'), 'main_not_fast_forward_only');
  const required = rules.filter((rule) => rule?.type === 'required_status_checks')
    .flatMap((rule) => (Array.isArray(rule.parameters?.required_status_checks) ? rule.parameters.required_status_checks : [null]));
  requireProof(required.length > 0 && required.every((check) => typeof check?.context === 'string' && check.context !== '' &&
    (check.integration_id == null || Number.isSafeInteger(check.integration_id))), 'required_checks_unlisted');
  return required;
}

export function validateRequiredChecks({ required, sha, listing }) {
  requireProof(Number.isSafeInteger(listing?.total_count) && Array.isArray(listing.check_runs) &&
    listing.check_runs.length === listing.total_count, 'check_listing_incomplete');
  const passed = ({ context, integration_id: app }) => {
    const latest = listing.check_runs.filter((run) => run?.name === context && run.head_sha === sha &&
      (app == null || run.app?.id === app) && run.conclusion !== 'skipped').sort((a, b) => b.id - a.id)[0];
    return latest?.status === 'completed' && latest.conclusion === 'success';
  };
  requireProof(required.every(passed), 'required_checks_not_passed');
}

export async function evaluateRequiredChecks(env, fetchImpl = fetch) {
  if (!pushContextEligible(env, [env.GITHUB_REPOSITORY_OWNER, EXECUTOR_LOGIN, TRAIN_LOGIN]) ||
    TARGETS[env.REUSE_WORKFLOW].proof !== 'ancestry') return fallback('push_context_not_eligible');
  const reader = githubReader(env, fetchImpl, CHECKS_REQUEST_BUDGET);
  const { get } = reader;
  const checksOf = async (sha) => {
    const first = await get('checks', `/commits/${sha}/check-runs?filter=all&per_page=${CHECK_PAGE}&page=1`);
    const runs = Array.isArray(first.check_runs) ? [...first.check_runs] : [];
    for (let page = 2; page <= Math.ceil(first.total_count / CHECK_PAGE) && runs.length < first.total_count; page += 1) {
      const next = await get('checks', `/commits/${sha}/check-runs?filter=all&per_page=${CHECK_PAGE}&page=${page}`);
      if (!Array.isArray(next.check_runs) || next.check_runs.length === 0) break;
      runs.push(...next.check_runs);
    }
    return { total_count: first.total_count, check_runs: runs };
  };
  try {
    const sha = env.GITHUB_SHA;
    const commit = await get('merge', `/commits/${sha}`);
    requireProof(commit.sha === sha && SHA.test(commit.commit?.tree?.sha) && Array.isArray(commit.parents), 'merge_identity');
    const tree = commit.commit.tree.sha;
    const required = requiredChecksOf(await get('rules', '/rules/branches/main?per_page=100'));
    const verified = (source) => ({ run_heavy: false, reason: 'required_checks_passed_on_same_tree', source_sha: source,
      tested_tree: tree, required_checks: required.map((check) => check.context), current_sha_pass: false,
      qualification: 'REQUIRED_CHECKS_SAME_TREE' });
    try {
      validateRequiredChecks({ required, sha, listing: await checksOf(sha) });
      return verified(sha);
    } catch (error) {
      // Not on the commit itself: a merge may have them on its second parent of the same tree. A failed read stops here.
      if (!(error instanceof ProofRefusal) || commit.parents.length !== 2 || String(error.code).includes('@')) throw error;
    }
    const [base, twin] = commit.parents.map((parent) => parent?.sha);
    const source = await get('source', `/commits/${twin}`);
    requireProof(SHA.test(twin) && source.sha === twin && source.commit?.tree?.sha === tree, 'merged_tree_differs');
    validateAncestry({ merge: commit, compare: await get('compare', `/compare/${base}...${twin}`) });
    validateRequiredChecks({ required, sha: twin, listing: await checksOf(twin) });
    return verified(twin);
  } catch (error) {
    return refusalOf(error, reader.step);
  }
}
