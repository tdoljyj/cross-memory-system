// Same tree, same check, one real run (rule 41ab823a; FABLE-main-push-tree-reuse §2.2): whether a main push may
// reuse the merged PR head's passing run of the same tree. Pure judgement over GitHub's own records: it imports no
// repository file, so the admission gate (a Source v2 walk entry) pulls only this file into the resident closure.
// scripts/ci/whimwren-push-reuse.mjs re-exports it and adds the tested-tree artifact proof of G4 and IFE2E.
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
// The gate never asks evaluateStagingRun (at the end): the place job of the heavy workflows does, on a main push, and
// prints its code; that judgement has its own closed vocabulary, STAGING_REASONS.

export const SHA = /^[a-f0-9]{40}$/;
export const MAX_BYTES = 64 * 1024;
// Workflows whose main push may reuse the merged PR head's passing run of the same tree.
// proof 'tree-report': the workflow's own push-reuse job reads the tested-tree artifact the PR run uploaded
//   (whimwren-push-reuse.mjs supplies that proof).
// proof 'ancestry': the admission gate decides (whimwren-work-admission.mjs gate()); main's old tip must be an
//   ancestor of the head, so the PR run's test merge had the head's tree, and every listed job (each a required
//   check under its job id) plus the gate must have passed exactly once in the head's latest run.
const TARGET_DEFINITIONS = Object.freeze({
  'whimwren-g4-database.yml': {
    proof: 'tree-report',
    job: 'Supabase migration, RLS, transaction, and pgTAP',
    steps: ['Prepare, start and verify one fresh isolated Supabase runtime', 'Run Unified Record V2 RLS and transaction tests', 'Run Project Lifecycle Successor v2 database and surface tests'],
  },
  'information-flow-e2e.yml': {
    proof: 'tree-report',
    job: 'Information Flow E2E over the local Worker and Supabase stack',
    steps: ['Run the Information Flow E2E harness', 'Recompute normalized evidence digests'],
  },
  // 戊′ (PLAN-cicd-endstate-v3-20261130 §1.3): the light checks run on the PR head (whimwren-boarding.yml), not on S or main, so
  // jobs (what a run of S has) leaves them out. prRunJobs: the jobs a PR run of this workflow had (the PR-run proofs below); 丁′
  // ended PR runs of it, so only recorded runs have them, and the list goes with those proofs when they are deleted.
  'whimwren-required-tests.yml': { proof: 'ancestry', jobs: Object.freeze(['whimwren-cloud-tests', 'ci-suites', 'migration-verify']),
    prRunJobs: Object.freeze(['clued-cloud-tests', 'ci-suites', 'migration-verify', 'gitleaks', 'trivy', 'contract-placement']) },
  'whimwren-required-tests-windows.yml': { proof: 'ancestry', jobs: Object.freeze(['ci-suites-windows']) },
});
// Whimwren 改名 B4 批三 PR-β（双认不变，规范首选翻到新名）：按文件做的键新旧双认，同一目标表；旧名仍在允许集合里，到 B8 删。
const g4Aliases = Object.freeze(['whimwren-g4-database.yml', 'clued-g4-database.yml']);
const linuxAliases = Object.freeze(['whimwren-required-tests.yml', 'clued-required-tests.yml']);
const windowsAliases = Object.freeze(['whimwren-required-tests-windows.yml', 'clued-required-tests-windows.yml']);
export const TARGET_ALIASES = Object.freeze({
  'clued-g4-database.yml': g4Aliases, 'whimwren-g4-database.yml': g4Aliases,
  'clued-required-tests.yml': linuxAliases, 'whimwren-required-tests.yml': linuxAliases,
  'clued-required-tests-windows.yml': windowsAliases, 'whimwren-required-tests-windows.yml': windowsAliases,
});
const aliasesOf = name => TARGET_ALIASES[name] ?? [name];
// 别名（新旧两个文件名）归一成规范键（PR-β 起是新名）；TARGETS 只保留规范键，下游按文件枚举的目标表不变。
export const targetOf = name => TARGET_ALIASES[name]?.[0] ?? name;
export const TARGETS = TARGET_DEFINITIONS;
const GATE_JOB = 'admission-gate';
// Existing repository executor identity, observed on PR #688. This permits
// proof lookup only; it does not move a bot onto the trusted runner route.
const EXECUTOR_LOGIN = 'clued-admission[bot]';
// Whimwren 改名（B7-1a）：身份以 App id 为主键（改名不改 id），login 只作兼容别名、新旧都认，旧名留到 B7-3/B8。
// 新 login 按 config/whimwren-rename-map.json 的行 b7-github-apps 与 config/whimwren-brand.json 的 case_rule：
// clued-admission → whimwren-admission，clued-ci-checks-turing-20261018 → whimwren-ci-checks-turing-20261018（登录名带 [bot]）。
const EXECUTOR_LOGINS = Object.freeze([EXECUTOR_LOGIN, 'whimwren-admission[bot]']);
// 列车登录名单，唯一出处：谁推到 clued-train/staging 的 S 算列车的。App 5368905 的 bot（节点开的列车，删净时去掉）与执行者
// App 5164952 的 bot（托管机上的列车一拍，PLAN-cicd-endstate-v3-20261130 1.2）。读它的：重套件工作流的 place 作业
// （scripts/ci/whimwren-place.mjs）；runner 钩子单独安装、留副本，测试逐字比对（clued-runner-job-started.test.mjs）。
export const TRAIN_LOGINS = Object.freeze(['clued-ci-checks-turing-20261018[bot]', 'whimwren-ci-checks-turing-20261018[bot]', ...EXECUTOR_LOGINS]);
// bot 用户 id 是主键（App 5164952 的 bot 337003645；App 5368905 的 bot 用户 id 仓内没有，未核实），login 只作兼容别名。
export const TRAIN_ACTOR_IDS = Object.freeze([337003645]);
export const isTrainActor = (actor) => TRAIN_ACTOR_IDS.includes(actor?.id) || TRAIN_LOGINS.includes(actor?.login);
const executorMerged = (actor) => EXECUTOR_LOGINS.includes(actor?.login) && actor.id === 337003645 && actor.type === 'Bot';
// Who may have triggered the PR run. The caller decides; without a caller's word only the owner counts.
const ownerTriggered = (owner) => (actor) => actor?.login === owner;
// The closed vocabulary of refusals, whimwren-push-reuse.mjs's included (R3c scans both files against it).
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
  // the tested-tree artifact proof (whimwren-push-reuse.mjs)
  'isolation_project', 'isolation_ports', 'archive_size', 'archive_directory', 'archive_entries', 'archive_entry',
  'archive_shape', 'archive_local_entry', 'archive_unpacked_size', 'heavy_job_missing', 'heavy_steps_not_passed',
  'tested_tree_identity', 'tested_isolation_identity', 'artifact_listing_incomplete', 'artifact_identity', 'artifact_digest',
  'report_context', 'report_checkout', 'report_run', 'report_dirty_paths', 'report_isolation_diff',
]);
// The reads, in the reuse branch's order; "report" is every read of the tested-tree artifact proof. The in-flight
// branch (甲2) reads compare before jobs, and jobs up to 1 + TREE_RUN_POLLS times.
export const STEPS = Object.freeze(['merge', 'pulls', 'pr', 'source', 'runs', 'jobs', 'runs_again', 'compare', 'report']);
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
  requireProof(TARGETS[targetOf(workflow)] && merge.sha === sha && SHA.test(sha), 'merge_identity');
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
  const target = TARGETS[targetOf(workflow)];
  requireProof(target?.proof === 'ancestry', 'proof_kind');
  // The executor bot's run counts here and only here (#1202: the head was its merge of main). The heavy jobs carry
  // their real names on a bot run only after the gate proved that merge (automation_self_hosted), and the names are
  // required below; a bot run without that proof has "-skipped" names. The tree-report workflows (G4, IFE2E) have no
  // such name proof, so whimwren-push-reuse.mjs passes nothing and keeps the owner only.
  validateMergedRun({ repository, owner, sha, workflow, merge, pr, sourceCommit, run, jobs, runActorAllowed: ancestryActor(owner) });
  validateAncestry({ merge, compare });
  const expected = [GATE_JOB, ...target.prRunJobs ?? target.jobs];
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
  requireProof(TARGETS[targetOf(workflow)]?.proof === 'ancestry', 'proof_kind');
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
  const required = TARGETS[targetOf(workflow)].prRunJobs ?? TARGETS[targetOf(workflow)].jobs;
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

// run_heavy=false only on proof; any unavailable, stale or unqualified evidence costs a real run, never a fake PASS.
// `reportProof` (whimwren-push-reuse.mjs) completes a 'tree-report' target; without it such a target always runs.
// `sleep` is the pause between reads of an in-flight run's job list (the gate passes its own).
export async function evaluatePush(env, fetchImpl = fetch, { reportProof = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  if (env.GITHUB_EVENT_NAME !== 'push') return fallback('pr_and_dispatch_always_run');
  if (env.GITHUB_REF !== 'refs/heads/main' ||
    ![env.GITHUB_REPOSITORY_OWNER, ...EXECUTOR_LOGINS].includes(env.GITHUB_ACTOR) ||
    !SHA.test(env.GITHUB_SHA) || !Object.hasOwn(TARGETS, targetOf(env.REUSE_WORKFLOW ?? '')) ||
    !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? '') ||
    env.GITHUB_REPOSITORY.split('/')[0] !== env.GITHUB_REPOSITORY_OWNER || !env.GITHUB_TOKEN) {
    return fallback('push_context_not_eligible');
  }
  const target = TARGETS[targetOf(env.REUSE_WORKFLOW)];
  if (target.proof === 'tree-report' && typeof reportProof !== 'function') return fallback('tree_report_proof_unavailable');
  const base = `https://api.github.com/repos/${env.GITHUB_REPOSITORY}`;
  let requests = 0;
  let budget = REQUEST_BUDGET;
  let step = STEPS[0];
  const get = async (name, suffix, binary = false) => {
    step = name;
    requireProof(++requests <= budget, 'request_budget');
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
      budget = IN_FLIGHT_REQUEST_BUDGET;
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
    step = 'report';
    return await reportProof({ env, get: (suffix, binary) => get('report', suffix, binary), evidence, latestUnchanged });
  } catch (error) {
    // Unavailable, stale or unqualified proof costs a real run, never a fake PASS; the reason is a code of REASONS
    // and nothing else: an error that is not a refusal gives only the step it happened at.
    if (error instanceof ProofRefusal && REASONS.includes(String(error.code).split('@')[0])) return fallback(error.code);
    return fallback(`unexpected_error@${step}`);
  }
}

// C2 (任务 a4980576, PLAN-s6v3-ding-followup-20261130 第 3 节): the train lands S by fast-forwarding main to the very
// commit it tested on a staging ref, so the main push of S needs no second heavy run when S's latest push run of this
// workflow on clued-train/staging or clued-train/staging-hosted was pushed by a bot of TRAIN_LOGINS, passed, and has
// every required name of TARGETS[workflow].jobs exactly once and passed, and no "-skipped" copy of one (a run whose
// place said no also ends in success, and it tested nothing). Other jobs (place, shards) are not read. A merge commit
// never ran on a staging ref, so its main push runs. Asked by scripts/ci/whimwren-place.mjs on a main push only; any read
// that fails or any record that does not fit answers run_heavy: true with a code of STAGING_REASONS, never an error text.
// Whimwren 改名（B7-1a；映射表 b4-train-branch）：暂存分支新旧名都认，显式枚举（whimwren-train/staging.tmp、
// whimwren-train/staging-other 之类一概不认）；旧名留到 B7-3/B8。
export const STAGING_BRANCHES = Object.freeze(['clued-train/staging', 'clued-train/staging-hosted',
  'whimwren-train/staging', 'whimwren-train/staging-hosted']);
// K9 (PLAN-pr-to-merge-latency-20261202 C): a staging push of S is asked too. S's tree equal to the tree of another
// staging run of this workflow (a different commit: same members and base re-composed after a source or policy change, a
// lapsed lease, a rescue) makes that run the tree's one real run (rule 41ab823a, same tree same check one real run); the
// qualification is STAGING_RUN_SAME_TREE, the same rules as below judge that run, and the run asking is never its own source.
// Reads: this workflow's push runs of S (main push: all branches of this sha, the staging ref is checked on the run;
// staging push: the runs of each staging ref, matched by the run's head_commit.tree_id), then the latest staging run's job
// list; a staging push first reads its own commit for the tree.
export const STAGING_STEPS = Object.freeze(['staging_runs', 'staging_jobs', 'staging_commit']);
export const STAGING_REASONS = Object.freeze([
  'push_context_not_eligible', 'staging_tree_unreadable', 'staging_run_listing_incomplete', 'staging_run_missing', 'staging_run_identity',
  'staging_run_actor', 'staging_run_in_flight', 'staging_run_not_passed', 'staging_job_listing_incomplete',
  'staging_required_job_skipped', 'staging_required_jobs_not_passed',
  // reading: each carries "@<step>" (a step of STAGING_STEPS), a failed request also ":<HTTP status>"
  'github_request_failed', 'github_request_threw', 'unexpected_error',
]);
class StagingRefusal extends Error {
  constructor(code) { super(code); this.name = 'StagingRefusal'; this.code = code; }
}
const requireStaging = (condition, reason) => { if (!condition) throw new StagingRefusal(reason); };
const stagingRefused = (reason) => ({ run_heavy: true, reason, current_sha_pass: false });
// A push to main (by the owner or a train bot) or to a staging ref (by a train bot) of a table workflow decided by job
// names, in this owner's repository.
const isStagingRef = (ref) => STAGING_BRANCHES.some((branch) => ref === `refs/heads/${branch}`);
const stagingContext = (env) => env.GITHUB_EVENT_NAME === 'push' &&
  ((env.GITHUB_REF === 'refs/heads/main' && [env.GITHUB_REPOSITORY_OWNER, ...TRAIN_LOGINS].includes(env.GITHUB_ACTOR)) ||
    (isStagingRef(env.GITHUB_REF) && TRAIN_LOGINS.includes(env.GITHUB_ACTOR))) && SHA.test(env.GITHUB_SHA ?? '') &&
  Object.hasOwn(TARGETS, targetOf(env.REUSE_WORKFLOW ?? '')) && TARGETS[targetOf(env.REUSE_WORKFLOW)].proof === 'ancestry' &&
  /^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY ?? '') &&
  env.GITHUB_REPOSITORY.split('/')[0] === env.GITHUB_REPOSITORY_OWNER && Boolean(env.GITHUB_TOKEN);

export async function evaluateStagingRun(env, fetchImpl = fetch) {
  if (!stagingContext(env)) return stagingRefused('push_context_not_eligible');
  let step = STAGING_STEPS[0];
  // The same read rules as evaluatePush: one bounded request each, a failure names the step, never the error text.
  const get = async (name, suffix) => {
    step = name;
    let response;
    try {
      response = await fetchImpl(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}${suffix}`, { headers: {
        accept: 'application/vnd.github+json', authorization: `Bearer ${env.GITHUB_TOKEN}`,
        'x-github-api-version': '2022-11-28',
      }, signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new StagingRefusal(`github_request_threw@${name}`);
    }
    if (!response.ok) throw new StagingRefusal(`github_request_failed@${name}:${Number.isSafeInteger(response.status) ? response.status : 0}`);
    const body = await response.json();
    if (body === null || typeof body !== 'object') throw new TypeError('reply shape');
    return body;
  };
  try {
    const sha = env.GITHUB_SHA;
    const workflow = targetOf(env.REUSE_WORKFLOW);
    const repository = env.GITHUB_REPOSITORY;
    // 双认：别名文件此刻可能还不存在（PR-β 才改名），GitHub 答 404：按“没有运行”跳过；别的错误照旧记该步失败。
    const listRuns = async suffix => {
      try { return await get('staging_runs', suffix); }
      catch (error) {
        if (error instanceof StagingRefusal && error.code === 'github_request_failed@staging_runs:404')
          return { workflow_runs: [], total_count: 0 };
        throw error;
      }
    };
    let staged;
    let tree = null;
    if (isStagingRef(env.GITHUB_REF)) {
      // Staging push: the tree of this commit, then the latest 100 runs of each staging ref (older ones are not looked for;
      // a miss only costs a real run). A listing that is not a list is incomplete.
      const commit = await get('staging_commit', `/commits/${sha}`);
      tree = commit.commit?.tree?.sha;
      requireStaging(SHA.test(tree ?? ''), 'staging_tree_unreadable');
      const listed = [];
      for (const branch of STAGING_BRANCHES) {
        // 双认：同一目标的新旧两个文件名各查一次，结果合并（按 run.path 只留属于这对别名的运行）。
        for (const file of aliasesOf(workflow)) {
          const runs = await listRuns(`/actions/workflows/${file}/runs?event=push&branch=${encodeURIComponent(branch)}&per_page=100`);
          requireStaging(Array.isArray(runs.workflow_runs), 'staging_run_listing_incomplete');
          listed.push(...runs.workflow_runs);
        }
      }
      staged = listed.filter((run) => STAGING_BRANCHES.includes(run?.head_branch) && run.head_commit?.tree_id === tree &&
        String(run.id) !== String(env.GITHUB_RUN_ID));
    } else {
      const listed = [];
      for (const file of aliasesOf(workflow)) {
        const runs = await listRuns(`/actions/workflows/${file}/runs?event=push&head_sha=${sha}&per_page=100`);
        requireStaging(Number.isSafeInteger(runs.total_count) && runs.total_count < 100 && Array.isArray(runs.workflow_runs) &&
          runs.workflow_runs.length === runs.total_count, 'staging_run_listing_incomplete');
        listed.push(...runs.workflow_runs);
      }
      staged = listed.filter((run) => STAGING_BRANCHES.includes(run?.head_branch));
    }
    requireStaging(staged.length > 0, 'staging_run_missing');
    // The latest run, not an earlier green one before a failed or unfinished retry.
    const run = [...staged].sort((a, b) => b.run_number - a.run_number)[0];
    requireStaging(run.event === 'push' && (tree === null ? run.head_sha === sha : SHA.test(run.head_sha ?? ''))
      && aliasesOf(workflow).some((file) => run.path === `.github/workflows/${file}`) &&
      run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
      Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0, 'staging_run_identity');
    requireStaging(run.actor?.type === 'Bot' && isTrainActor(run.actor), 'staging_run_actor');
    requireStaging(run.status === 'completed', 'staging_run_in_flight');
    requireStaging(run.conclusion === 'success', 'staging_run_not_passed');
    const jobs = await get('staging_jobs', `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
    requireStaging(Number.isSafeInteger(jobs.total_count) && jobs.total_count < 100 && Array.isArray(jobs.jobs) &&
      jobs.jobs.length === jobs.total_count, 'staging_job_listing_incomplete');
    const ofRun = jobs.jobs.filter((job) => job?.run_id === run.id && typeof job.name === 'string');
    const required = TARGETS[targetOf(workflow)].jobs;
    // A job place skipped is listed under its unevaluated name expression, which holds "<name>-skipped" (run 46404988656).
    requireStaging(!ofRun.some((job) => required.some((name) => job.name.includes(`${name}-skipped`))), 'staging_required_job_skipped');
    requireStaging(required.every((name) => {
      const named = ofRun.filter((job) => job.name === name);
      return named.length === 1 && named[0].status === 'completed' && named[0].conclusion === 'success';
    }), 'staging_required_jobs_not_passed');
    // A run of this very commit is the same sha; any other run reached here by its tree.
    return { run_heavy: false, reason: 'staging_run_passed', source_sha: run.head_sha, source_run_id: run.id,
      source_attempt: run.run_attempt, source_branch: run.head_branch, current_sha_pass: false,
      qualification: run.head_sha === sha ? 'STAGING_RUN_SAME_SHA' : 'STAGING_RUN_SAME_TREE' };
  } catch (error) {
    if (error instanceof StagingRefusal && STAGING_REASONS.includes(String(error.code).split('@')[0])) return stagingRefused(error.code);
    return stagingRefused(`unexpected_error@${step}`);
  }
}
