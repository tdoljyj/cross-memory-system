#!/usr/bin/env node
// Work Claim Admission v0.1, step 3 (development/contracts/execution-admission/
// WorkClaimAdmission.v0.1.md §4.6 L0a/L0b). One script, four modes:
//
//   --mode required   the unfiltered `whimwren-work-admission` check on every PR
//   --mode gate       the `admission-gate` job that heavy self-hosted workflows
//                     run first; they `needs:` it and run only on admitted=true.
//                     It does not call Whimwren and holds no Whimwren token: it reads
//                     the result of the trusted required check (see gate())
//   --mode dispatch-admit
//                     the `whimwren-work-admission-dispatch` run on the default
//                     branch: verifies a claim before a heavy workflow is
//                     dispatched by hand (see dispatchAdmit())
//   --mode reverify   the scheduled re-check: every open PR whose last
//                     admission run passed is verified again, and that run is
//                     re-run when its claim no longer admits the PR (expired,
//                     released, superseded, or bound to another PR), so a
//                     green check does not outlive its claim
//
// The admission run no longer posts the whimwren-merge-slot check (块 C,
// PLAN-train-f-leftovers-20261203 项 C: the github-merge route is gone; the
// train lands main by push). mergeSlotState() still reports the slot in the
// outcome and the step outputs.
//
// The required check runs on `pull_request_target`: the workflow file and this
// script come from the base branch, and no code of the PR is checked out or
// executed. The PR is read through the API only, fetched fresh on every run so
// a re-run sees the current PR head and target.
//
// Native owns PR -> Task identity. A CI resolve may discover a previously
// unknown PR only from one current holder-key-authorized exact head/target.
// One Task can have several PRs; text never selects their Task or claim.
// The following full verification still checks the current generation,
// scope, paths, head, role, Owner approval and all existing CI limits.
//
// The required and reverify modes ask Whimwren whether the PR's work claim admits
// the PR's head, base and changed files: whimwren_work_verify_v1, called on
// the Whimwren database's PostgREST endpoint with the public publishable key and
// the SHA-256 of the read-only Binding token in WHIMWREN_CONTEXT_READ_TOKEN. The
// database resolves the Binding and its scope itself, exactly as it does for
// the Worker. The public /mcp route cannot be used here: in production it is
// owned by the delegated OAuth provider and accepts OAuth access tokens only.
//
// Admission is always enforced: a missing Native binding, a REJECTED verdict, a
// missing RPC, a refused token or a transport error all fail closed, except
// where the merge admission policy itself only advises the claim (below).
// Until Merge Admission step 6 (2026-10-09) the repository variables
// WHIMWREN_WORK_ADMISSION_ENFORCE and WHIMWREN_OWNER_REVIEW_ENFORCE could turn the
// check into an advisory one; they are no longer read. The rollback is the
// frozen state and the main ruleset's Owner emergency steps
// (MergeAdmission.v0.1.md §13). Non-PR events (push to main, dispatch) are
// not admission subjects and are admitted.
//
// WHIMWREN_CONTEXT_READ_TOKEN is read only by the jobs that run default-branch
// code (the pull_request_target check, the scheduled re-verification and the
// dispatch admission), all in the `whimwren-admission` environment. No `pull_request` job, whose code the PR
// controls, is given it.
//
// Merge Admission v0.1 (MergeAdmission.v0.1.md, Owner Decision d130195e): what
// a pull request needs besides its claim is no longer a set of constants here
// but the merge admission policy (merge-admission-policy.mjs and
// config/merge-admission-policy.json, read from the default branch's
// checkout). The pull request's paths give its layer (protected, code or
// docs), the Owner's variable WHIMWREN_MERGE_ADMISSION_STATE the state (normal,
// efficiency or frozen), and the two give the rules: whether the claim is
// enforced or only advised, whether an Owner Grant and the base branch's tip
// are needed, whether the merge slot is required and whether auto-merge is
// allowed. The summary and the App check's title show the mode a head was
// judged in.
//
// No dependencies: Node 20+ fetch, crypto and fs only, so a hosted runner
// finishes in seconds without an install.

import { createHash, createSign, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { computeMechanicalPathsProven, parseMechanicalPolicy } from './component-version-integration-policy.mjs';
import {isDeepStrictEqual} from "node:util";
import {ACTOR_WORKFLOW,registeredActorTransition as actorSourceTransition} from './whimwren-standard-runner-actor-source.mjs';
import {PUBLISHER_FILES,registeredPublisherTransition} from "./whimwren-production-publisher-source.mjs";
import {PUBLISHER_PR_QUALIFICATION_FILES,registeredPublisherPrQualificationTransition} from "./whimwren-publisher-qualification-source.mjs";
import {compileRegisteredWorkflow,registeredWorkflowSource,rolesForSource,roleDefinitionDigest,workflowBlob,parseWorkflowProfiles,WORKFLOW_PROFILES_MAX_BYTES} from "./whimwren-workflow-profile.mjs";
import {createNaturalRecorder,observeEvaluation} from "./merge-admission-source-producer.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { proxyBootstrapArguments } from "../runner/whimwren-runner-job-started.mjs";
// The one failure rule (Fable 11-20, 单一判定): the classifier and the repair history, in the protected scripts/ci/** path.
import { MAX_LOG_CHARS, requiredTestsRepairHistory } from "./required-tests-failure-rule.mjs";
export { SETUP_STEPS, MAX_LOG_CHARS, failedSteps, diedInSetup, neverAssigned, jobFailureKind, requiredTestsRepairHistory } from "./required-tests-failure-rule.mjs";
import { resolvePRTaskBinding, claimReferenceFromBinding, PRTaskBindingError } from './whimwren-pr-task-binding.mjs';

import {
  effectiveProtectedPaths,
  effectiveRules,
  globToRegExp,
  layerOf,
  loadPolicy,
  modeLabel,
  parseModeLabel,
  POLICY_PATH,
  isCheckName,
  resolveMode,
} from "./merge-admission-policy.mjs";

export { globToRegExp };

// The public project URL and publishable key come from the repository's single
// source for them, app/supabase-public-config.ts (the web app and the Worker
// default to the same values), or from WHIMWREN_SUPABASE_URL /
// WHIMWREN_SUPABASE_PUBLISHABLE_KEY when both are set. The script never carries a
// copy of the key. A publishable key is not a secret; the Binding token is,
// and only its hash leaves the runner.
export const PUBLIC_CONFIG_SOURCE = "apps/whimwren-cloud/app/supabase-public-config.ts";
export const VERIFY_RPC = "whimwren_work_verify_v1";

export function resolvePublicSupabaseConfig(env, workspace, readFile = fs.readFileSync) {
  const url = (env.WHIMWREN_SUPABASE_URL ?? "").trim();
  const key = (env.WHIMWREN_SUPABASE_PUBLISHABLE_KEY ?? "").trim();
  if (url && key) return { url: url.replace(/\/$/, ""), key, source: "env" };
  if (url || key) throw new Error("WHIMWREN_SUPABASE_URL and WHIMWREN_SUPABASE_PUBLISHABLE_KEY must be set together.");
  if (!workspace) throw new Error(`GITHUB_WORKSPACE is not set; cannot read ${PUBLIC_CONFIG_SOURCE}.`);
  const file = PUBLIC_CONFIG_SOURCE;
  const text = readFile(path.join(workspace, file), "utf8");
  const match = /return \{ url: "(https:\/\/[^"]+)", key: "(sb_publishable_[A-Za-z0-9_-]+)" \};/.exec(text);
  if (!match) throw new Error(`${file} has no recognizable public default; set WHIMWREN_SUPABASE_URL and WHIMWREN_SUPABASE_PUBLISHABLE_KEY.`);
  return { url: match[1].replace(/\/$/, ""), key: match[2], source: PUBLIC_CONFIG_SOURCE };
}

// Read only the current epoch of a target whose GitHub gate has already
// qualified it. A public observation cannot create or refresh an admission.
// No CI Binding, lease key, or GitHub App private key is needed on a runner.
export async function executionEpochCurrent(fetchImpl, env, workspace, input) {
  const config = resolvePublicSupabaseConfig(env, workspace);
  const response = await fetchImpl(`${config.url}/rest/v1/rpc/${VERIFY_RPC}`, {
    method: "POST", signal: AbortSignal.timeout(10000), headers: { apikey: config.key, authorization: `Bearer ${config.key}`, "content-type": "application/json" },
    body: JSON.stringify({ p_token_hash: null, p_input: { action: "execution_current", ...input } }),
  });
  if (response.status !== 200) throw new Error(`Whimwren execution epoch unavailable (${response.status})`);
  const result = await response.json();
  if (result?.status !== "ok" || typeof result.guard_required !== "boolean"
    || (result.guard_required && typeof result.epoch_current !== "boolean"))
    throw new Error("Whimwren execution epoch observation is invalid");
  return !result.guard_required || result.epoch_current === true;
}
const CLAIM_TRAILER = /^Whimwren-Work-Claim:[ \t]*([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})[ \t]*$/m;
const SCOPE_TRAILER = /^Whimwren-Work-Scope:[ \t]*(global|project:[0-9a-fA-F-]{36})[ \t]*$/m;

// ---------------------------------------------------------------------------
// Claim reference: PR body first, then the head commit message.

export function parseClaimReference(text) {
  if (typeof text !== "string") return null;
  const claim = CLAIM_TRAILER.exec(text);
  if (!claim) return null;
  const scope = SCOPE_TRAILER.exec(text);
  return { claim_id: claim[1].toLowerCase(), scope: scope ? scope[1] : "global" };
}

// ---------------------------------------------------------------------------
// Workflow path filters (GitHub `on.pull_request.paths` / `paths-ignore`).
// A line-based reader is enough for this repository's workflows and keeps the
// script dependency-free; it is exercised against the real files in the test.
// globToRegExp lives in merge-admission-policy.mjs, which matches the policy's
// layers with the same semantics.

function unquote(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);

export function parseWorkflowTriggers(text) {
  const lines = text.split(/\r?\n/);
  let name = null;
  const triggers = { pull_request: null };
  const all = [];
  const open = () => {
    triggers.pull_request = { paths: [], pathsIgnore: [] };
    all.push(triggers.pull_request);
  };
  let inOn = false;
  let trigger = null;
  let listKey = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, "").replace(/\s+$/, "");
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      const top = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
      if (top && top[1] === "name" && name === null) name = unquote(top[2]);
      if (top && top[1] === "on") {
        inOn = true;
        const flow = /^\[(.*)\]$/.exec(top[2].trim());
        if (flow) {
          for (const item of flow[1].split(",").map(unquote)) {
            if (PR_EVENTS.has(item)) open();
          }
          inOn = false;
        } else if (PR_EVENTS.has(top[2].trim())) {
          open();
          inOn = false;
        }
        continue;
      }
      inOn = false;
      trigger = null;
      listKey = null;
      continue;
    }
    if (!inOn) continue;
    if (indent === 2) {
      const key = /^([A-Za-z_-]+):\s*(.*)$/.exec(line.trim());
      if (/^-\s/.test(line.trim())) {
        // `on:` as a block list of event names.
        if (PR_EVENTS.has(unquote(line.trim().slice(1)))) open();
        continue;
      }
      trigger = key ? key[1] : null;
      if (trigger === "pull_request_target") trigger = "pull_request";
      listKey = null;
      if (trigger === "pull_request") open();
      continue;
    }
    if (trigger !== "pull_request") continue;
    if (indent === 4) {
      const key = /^([A-Za-z_-]+):\s*(.*)$/.exec(line.trim());
      listKey = key && (key[1] === "paths" || key[1] === "paths-ignore") ? key[1] : null;
      if (listKey && key[2]) {
        const flow = /^\[(.*)\]$/.exec(key[2].trim());
        if (flow) {
          for (const item of flow[1].split(",").map(unquote).filter(Boolean)) {
            triggers.pull_request[listKey === "paths" ? "paths" : "pathsIgnore"].push(item);
          }
        }
      }
      continue;
    }
    if (indent >= 6 && listKey && /^-\s/.test(line.trim())) {
      triggers.pull_request[listKey === "paths" ? "paths" : "pathsIgnore"].push(unquote(line.trim().slice(1)));
    }
  }
  // pull_request and pull_request_target together: the workflow runs when
  // either does, so one unfiltered trigger makes the whole workflow unfiltered.
  if (all.length === 0) return { name, pull_request: null };
  if (all.some((t) => t.paths.length === 0 && t.pathsIgnore.length === 0)) {
    return { name, pull_request: { paths: [], pathsIgnore: [] } };
  }
  if (all.length === 1) return { name, pull_request: all[0] };
  return { name, pull_request: { ...all[0], any: all } };
}

export function workflowApplies(trigger, changedPaths) {
  if (!trigger) return { applies: false, reason: "no pull_request trigger" };
  if (trigger.any) {
    const hit = trigger.any.map((one) => workflowApplies(one, changedPaths)).find((d) => d.applies);
    return hit ?? { applies: false, reason: "no changed path matches its filter" };
  }
  const { paths, pathsIgnore } = trigger;
  if (paths.length === 0 && pathsIgnore.length === 0) return { applies: true, reason: "unfiltered" };
  if (paths.length > 0) {
    const regexps = paths.map(globToRegExp);
    const hit = changedPaths.find((file) => regexps.some((re) => re.test(file)));
    return hit ? { applies: true, reason: `matches ${hit}` } : { applies: false, reason: "no changed path matches its filter" };
  }
  const regexps = pathsIgnore.map(globToRegExp);
  const hit = changedPaths.find((file) => !regexps.some((re) => re.test(file)));
  return hit ? { applies: true, reason: `${hit} is not ignored` } : { applies: false, reason: "every changed path is ignored" };
}

export function readWorkflowTriggers(workspace, readDir = fs.readdirSync, readFile = fs.readFileSync) {
  const dir = path.join(workspace, ".github", "workflows");
  let entries = [];
  try {
    entries = readDir(dir).filter((file) => /\.ya?ml$/.test(file)).sort();
  } catch {
    return [];
  }
  return entries.map((file) => ({ file, ...parseWorkflowTriggers(readFile(path.join(dir, file), "utf8")) }));
}

// ---------------------------------------------------------------------------
// GitHub REST (GITHUB_TOKEN of the run; read-only).

export async function githubJson(fetchImpl, env, route, { allowMissing = false } = {}) {
  const base = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
  const response = await fetchImpl(`${base}${route}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "whimwren-work-admission",
    },
  });
  if (allowMissing && response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub API ${route} returned ${response.status}`);
  return await response.json();
}

// A job's log is plain text behind a redirect; fetch follows it (and drops the token for the other host).
export async function githubText(fetchImpl, env, route) {
  const base = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
  const response = await fetchImpl(`${base}${route}`, {
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "x-github-api-version": "2022-11-28", "user-agent": "whimwren-work-admission" },
  });
  if (!response.ok) throw new Error(`GitHub API ${route} returned ${response.status}`);
  const text = await response.text();
  return typeof text === "string" && text.length <= MAX_LOG_CHARS ? text : "";
}

export async function githubPaged(fetchImpl, env, route, key) {
  const items = [];
  for (let page = 1; page <= 50; page += 1) {
    const sep = route.includes("?") ? "&" : "?";
    const body = await githubJson(fetchImpl, env, `${route}${sep}per_page=100&page=${page}`);
    const chunk = key ? body[key] : body;
    items.push(...chunk);
    if (chunk.length < 100) break;
  }
  return items;
}

// Task 6c49037d (PLAN-ci-transient-self-recover-20261205 §2, §3): the one bounded retry of a passing fault, shared by the
// GitHub reads (withGithubReadRetry) and the Whimwren calls whose server side may be sent again (whimwrenRpc, WHIMWREN_RETRY_CALLS).
// A passing fault is a network failure or timeout (fetch rejected with a TypeError or a TimeoutError; an abort or any
// refusal of the caller's own is thrown at once) or an answer 408, 429, 500, 502, 503 or 504. Three attempts in all, 1s
// then 2s apart (the AWS SDK standard mode's default count); a 429 or 503 that names Retry-After (RFC 9110 §10.2.3) waits
// that long instead. Each attempt keeps fetch's own default timeout; the job's timeout-minutes bounds the whole. Every
// other answer, each other 4xx included, is final at once. The pauses are added to `budget.spentMs`, which the gate counts
// into its wait. A fault the retry absorbed is one line, `::notice title=transient-retry::<call> HTTP 503 → 第 2 次成功`.
// Returns { response } (the last answer, a passing fault too when the attempts ran out) or { failure } (the last error),
// with the number of attempts made.
export const TRANSIENT_RETRY_ATTEMPTS = 3;
export const TRANSIENT_RETRY_BASE_MS = 1000;
export const TRANSIENT_STATUSES = Object.freeze([408, 429, 500, 502, 503, 504]);
const RETRY_AFTER_STATUSES = Object.freeze([429, 503]);
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const transientFailure = (error) => error instanceof TypeError || error?.name === "TimeoutError";
// A test switch scales the first pause (WHIMWREN_GITHUB_RETRY_BASE_MS, WHIMWREN_RPC_RETRY_BASE_MS); unset, 1s.
export function retryBaseMs(value) {
  const configured = Number.parseInt(value ?? "", 10);
  return Number.isInteger(configured) && configured >= 0 ? Math.min(configured, 10000) : TRANSIENT_RETRY_BASE_MS;
}
export function retryAfterMs(headers, now = Date.now()) {
  const value = headers && typeof headers.get === "function" ? headers.get("retry-after") : null;
  if (typeof value !== "string" || !value.trim()) return null;
  if (/^[0-9]+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}
export async function withTransientRetry(attempt, { sleep = sleepMs, budget = null, baseMs = TRANSIENT_RETRY_BASE_MS, label = "request",
  log = (line) => console.error(line) } = {}) {
  const faults = [];
  for (let n = 1; ; n += 1) {
    let response = null;
    let failure = null;
    try { response = await attempt(); } catch (error) { failure = error; }
    const transient = failure !== null ? transientFailure(failure) : TRANSIENT_STATUSES.includes(response?.status);
    if (!transient || n >= TRANSIENT_RETRY_ATTEMPTS) {
      if (!transient && faults.length) {
        const ended = failure !== null ? ` ${failure instanceof Error ? failure.message : String(failure)}`
          : response.status >= 200 && response.status < 300 ? "成功" : ` HTTP ${response.status}`;
        log(`::notice title=transient-retry::${label} ${faults.join(", ")} → 第 ${n} 次${ended}`.replace(/[\r\n]+/g, " "));
      }
      return { response, failure, attempts: n };
    }
    faults.push(failure !== null ? (failure instanceof Error ? failure.message : String(failure)) : `HTTP ${response.status}`);
    const after = failure === null && RETRY_AFTER_STATUSES.includes(response.status) ? retryAfterMs(response.headers) : null;
    const pause = after ?? baseMs * 2 ** (n - 1);
    if (budget) budget.spentMs += pause;
    await sleep(pause);
  }
}

// The read-only GitHub API calls through withTransientRetry: nothing but a GET to the GitHub API is ever repeated, so the
// App's writes are untouched. When the attempts run out the last response is returned (the caller throws its usual
// `GitHub API <route> returned 5xx`), or, for a network failure, an error `GitHub API <route> could not be reached`.
const RETRY_ORIGINAL = Symbol("githubReadRetryOriginal");
export function withGithubReadRetry(fetchImpl, env = {}, { sleep = sleepMs, budget = null } = {}) {
  if (typeof fetchImpl !== "function") return fetchImpl;
  const inner = fetchImpl[RETRY_ORIGINAL] ?? fetchImpl;
  const base = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
  const baseMs = retryBaseMs(env.WHIMWREN_GITHUB_RETRY_BASE_MS);
  const wrapped = async (url, init = {}) => {
    const target = String(url);
    if ((init.method ?? "GET") !== "GET" || !target.startsWith(`${base}/`)) return inner(url, init);
    const route = target.slice(base.length);
    const { response, failure, attempts } = await withTransientRetry(() => inner(url, init), { sleep, budget, baseMs, label: `GitHub GET ${route}` });
    if (failure === null) return response;
    if (!transientFailure(failure)) throw failure;
    throw new Error(`GitHub API ${route} could not be reached after ${attempts} attempts (${failure instanceof Error ? failure.message : String(failure)})`);
  };
  wrapped[RETRY_ORIGINAL] = inner;
  return wrapped;
}

// The files endpoint stops at 3000 entries. Callers compare file_count with
// the PR's changed_files and fail closed when the list came back short.
const PULL_FILES_LIMIT = 3000;

// Task 0d0abf47: the large-PR size gate that used to live in a machine-local
// push hook, judged by admission instead so it covers every user and host.
// Same thresholds the local gate had: over 500 changed files or over 200
// renames needs an Owner Grant on the exact head (the owner-review door
// below), so a legitimate bulk rename or archive migration is approved once
// per head, never by a standing exemption list.
export const PR_SIZE_LIMITS = Object.freeze({ files: 500, renames: 200 });
export function prSizeFinding(files, changedFiles) {
  const list = Array.isArray(files) ? files : [];
  const fileCount = Number.isInteger(changedFiles) ? changedFiles : list.length;
  const renames = list.filter((file) => file && file.status === "renamed").length;
  const over = [];
  if (fileCount > PR_SIZE_LIMITS.files) over.push(`files=${fileCount}>${PR_SIZE_LIMITS.files}`);
  if (renames > PR_SIZE_LIMITS.renames) over.push(`renames=${renames}>${PR_SIZE_LIMITS.renames}`);
  return over.length ? `pr_too_large:${over.join(",")}` : null;
}
export async function changedPathsOfPullRequest(fetchImpl, env, repository, number) {
  const files = await githubPaged(fetchImpl, env, `/repos/${repository}/pulls/${number}/files`);
  const paths = new Set();
  for (const file of files) {
    if (typeof file.filename === "string") paths.add(file.filename);
    if (typeof file.previous_filename === "string") paths.add(file.previous_filename);
  }
  return { paths: [...paths].sort(), file_count: files.length, files };
}

// ---------------------------------------------------------------------------
// Gate guard (Owner Decision 37e01bb1). The admission-gate job and the needs
// that tie heavy jobs to it live in the PR's own workflow files, so a pull
// request could delete them and run the heavy jobs anyway. This check runs
// base-branch code and reads every workflow the PR adds or changes. A
// workflow that is gated on the base branch, or a new workflow with a
// self-hosted job, must keep the admission-gate job exactly as one of
// GATE_JOB_SHA256 and
// make every other job need it with an `if:` that is the gate condition
// joined by && to one parenthesized group. Changing the gate job itself is a
// two-step change: first add the new job's digest here, then the workflows.

const GATE_JOB = "admission-gate";
export function gateJobRegistered(lines) {
  return GATE_JOB_SHA256.has(sha256Hex(lines.join("\n")));
}
const GATE_CONDITION = "needs.admission-gate.outputs.admitted == 'true'";
export const GATE_JOB_SHA256 = new Set([
  // Owner Decision f86179b3: the gate (with `checks: read`, re-review 2 N3c)
  // runs on the self-hosted Linux pool with a pinned Node, so it spends no
  // hosted minutes. The hosted variant (62f231ef…) is no longer accepted.
  "41e789754b90dcb27c8297bf83169194b7aaab2659d909859ddd8618d0fa07c4",
  // Task fb97ebd5: the same gate with Pull requests: read for private-PR
  // re-runs. Register this exact version before updating the workflows.
  "4136409cf9440c3e8755ed03014cd3c39f90a169f4f8a2ce3d83af2e4a0111cd",
  // Merge Admission step 6 (Task 958f8ed7): the same gate without the
  // WHIMWREN_WORK_ADMISSION_ENFORCE line, once enforcement no longer reads it.
  "37620beee0357ddf3b46f145e170ea7819db0fbbaded1156d656b9bbfbf2e7dc",
  // BUG-20261010-CI-TMP-001: exactly the same enforced gate, plus the
  // checked-out temporary-storage bootstrap immediately before its command.
  // Register on trusted main first; workflow rollout is a separate PR.
  "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
  // Stage C: the same trusted-base gate exports the independently observed
  // main-refresh route. Register these exact bytes before consumer rollout.
  "542e34a7c9c11bb713ff3db7e1b57e681e091e6716b29c9a016a86429a590bcb",
  // Owner Decisions 325717a6 and 22b0e0ed: the Stage C gate on
  // ubuntu-latest for the gitleaks, trivy and contract-placement hosted
  // executors on free minutes ($0 Actions budget cap). The hosted relay
  // these served is removed (resident DESIGN §76, §77). Admitting on the
  // independent CI's own admission (WHIMWREN_ADMISSION_GATE_SOURCE, a
  // 600-second bounded wait, a 15-minute job). Registered here (PR-A)
  // before the workflows change (PR-B).
  "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
  // Owner Decision b30b1b79 (Task 52157cac): the d6d96a1e… gate on any runner of the self-hosted
  // pool, Linux or Windows, at any site (runs-on without `Linux`), still self-hosted with the
  // pinned Node of Decision f86179b3, so the compute panel keeps alerting while the company's
  // Linux runners are offline. Registered here (PR-A) before whimwren-compute-panel.yml changes (PR-B).
  "b000e5a2bc4b0ca76de4beb7dfc3001dca7a428dde79578e457057081e1109ce",
  // Task 2a5fdb66 (Owner Decision 9eb313f8: new execution self-hosted only): the
  // 3f48159e… gate, admitting on the independent CI's own admission, with only
  // runs-on moved from ubuntu-latest to the self-hosted Linux pool, for the
  // required test checks of whimwren-required-tests.yml. Registered here (PR-A)
  // before that workflow is added (PR-B, #971).
  "9c582144f424d1bc9ef7d3b048d3b7771c7b639ef5544bc04a8a80515c52b2f2",
  // Task 3576b29c: cancel-only PR close skips this exact otherwise unchanged gate.
  "94c304b8aef3e7ce3e3919e5a86ac627ae7a79ba6c0a8b607a7be3f14e38a384",
  // PLAN-cicd-endstate-s6-s8-20261130 PR-戊 1 (Decision 7bfed3c9): the 9c582144… gate of the required test workflows moved to a
  // hosted machine (runs-on: ubuntu-slim), admitting on either admission (WHIMWREN_ADMISSION_GATE_SOURCE: either-admission), with
  // the two outputs that say where the heavy jobs run (runner, node_shadow). Registered here first; the workflows change in the
  // pull request after this one.
  "d32a62b46e757409b06f6b855eb98023570db537629764741fc65a01cc2f27e6",
  // Whimwren 改名 B4（预登记）：门的两个作业变量只设新名 WHIMWREN_ADMISSION_GATE_SOURCE / _WAIT_SECONDS（读取方 gateSetting
  // 先认新名、旧名兜底），别的字节不变。先在 main 上登记这两版，gitleaks / trivy / contract-placement（3f48159e… 的改名版）
  // 和 whimwren-g4-database（9c582144… 的改名版，盘上 whimwren 标签的那一版见本表末尾）下一个 PR 再改。
  "9b78998f98d145d8fb9824ec87e2165e5e79d7686af587947387aa3b921434c5",
  "d887be1cceb77f34494dfb554592de2d8fcbceabbc353582305edc06f795ed33",
  // Whimwren 改名 B4（PR-1 预登记）：上面三种门（9b78998f…、a998b5fb…、104912c7…，后两种是 whimwren 标签的那两版，见本表末尾）
  // 只把门里跑的评估器路径换成 scripts/ci/whimwren-work-admission.mjs，别的字节不变。先在 main 上登记，十二个工作流下一个 PR 再改。
  "5b602122ca65c23380f1d3fa8c3bb7fbafd6fe6fddd04108a35f3b3b8e6c3d04",
  "9284194747a0bb9594a41a6bd1d45d4c3d7cd6ef3cec44ed384d10f015217608",
  "69d93e3c1040c0e620c10e56911fe81a05553e32aa5c9727461fb06973ad8a95",
  // Whimwren 改名 B4（第四轮预登记）：上面 5b602122…（gitleaks / trivy / contract-placement）和 whimwren-g4-database 的门，
  // 只把注释里的准入 App 名换成现名 whimwren-work-admission。先在 main 上登记，四个工作流下一个 PR 再改。
  "060233f6bc4178b09302113573b7505d9b945c93c139a7ced29e41d78e2f5bc8",
  "423f786e3875d679f9a39f06c42067cc0b3aeaf1ce87cd075c5686d993f70c78",
  // Whimwren 改名收尾：d6d96a1e… 和 d887be1c… 两种门在 whimwren runner 标签下的原样字节。以前由“把标签换回旧名再比”的规则认，
  // 现在盘上的门都已逐字节登记，规则删掉，这两版直接登记（只有已装过的历史工作流还用它们）。
  "a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15",
  "104912c7993d76961b6ba08a56e51adaf39ad8f7a2408ef1c5e9e10e9d4143a9",
]);
const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
export const PRODUCTION_PUBLISHER_WORKFLOW = ".github/workflows/whimwren-cloud-production-release.yml";
export const PLACEMENT_WORKFLOW = ".github/workflows/contract-placement.yml";
const PLACEMENT_PREDECESSOR_BLOB = "90c632e917de5c84a3d8fb49e634f624703139cd";
// Prior local candidate only; never represented as a published main generation.
const PLACEMENT_DRAFT_V1_BLOB = "606e2179c957c1537320a71673a2c572cf1a037d";
// The self-hosted successor now on main. Owner Decisions 325717a6, 22b0e0ed
// and bc6fdad1 replace it with the exact PR-B hosted executor
// (contract-placement-hosted-executor, same checks). Its relay identity step
// is inert: contract-placement is never relayed (it runs PR code while it
// holds id-token: write); App 5368905 publishes contract-placement only from
// its formal local role, as the PR-B workflow comment states.
const PLACEMENT_SELF_HOSTED_SUCCESSOR_BLOB = "54ee2f11cc0f52d7cd9c0f6a63b75da8ef3e2b3a";
const PLACEMENT_SUCCESSOR_BLOB = "3640f0895cc72caffb8b2bc0c1df21b76b4b5340";
const PLACEMENT_SUCCESSOR_SHA256 = "4898299bee3e804a19acfef51d15b582e5a52526a655a290cf09bb56c39de84b";
const PLACEMENT_ROLE_SHA256 = "01d8c96aed0a55154156254899bd2e08dffaf7ec7ea8041acfaf6b2be5307e78";
const PLACEMENT_GATE_SHA256 = "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9";
// Whimwren 改名 B4（预登记）：PLACEMENT_SUCCESSOR 之后的下一版只改两处作业变量名：门里只设
// WHIMWREN_ADMISSION_GATE_SOURCE / _WAIT_SECONDS（门 9b78998f…），contract-placement 作业先设
// WHIMWREN_AUTOMATION_SELF_HOSTED、改名前的变量名照设（行内脚本仍读它）；PR-1 登记的再下一版（08754d49…）只设、只读新名。
// 它的前一版只能是已装的 PLACEMENT_SUCCESSOR 或它自己；跳代和回滚都不认。
const PLACEMENT_SUCCESSORS = Object.freeze([
  Object.freeze({ blob: PLACEMENT_SUCCESSOR_BLOB, sha256: PLACEMENT_SUCCESSOR_SHA256, role: PLACEMENT_ROLE_SHA256,
    gate: PLACEMENT_GATE_SHA256, bases: Object.freeze([PLACEMENT_PREDECESSOR_BLOB, PLACEMENT_DRAFT_V1_BLOB,
      PLACEMENT_SELF_HOSTED_SUCCESSOR_BLOB, PLACEMENT_SUCCESSOR_BLOB]) }),
  Object.freeze({ blob: "0f00c642b813551f15a7617a5af50397b66f4528",
    sha256: "8b105a255724073920855af6d5eb3776692f433afa587cc3eba6fc6e19788c93",
    role: "ca5a266ac5533bbf114f48a5c93a4e2792c64b651607bd581c9ef7846b52606c",
    gate: "9b78998f98d145d8fb9824ec87e2165e5e79d7686af587947387aa3b921434c5",
    bases: Object.freeze([PLACEMENT_SUCCESSOR_BLOB, "0f00c642b813551f15a7617a5af50397b66f4528"]) }),
  // Whimwren 改名 B4（PR-1 预登记）：再下一版只改两处：门里跑的评估器换成新路径
  // scripts/ci/whimwren-work-admission.mjs（门 5b602122…），作业里三处已失效的 apps/clued-cloud 路径换成 apps/whimwren-cloud。
  // 它的前一版只能是已装的 0f00c642… 或它自己；跳代和回滚都不认。
  Object.freeze({ blob: "08754d49dec6ba5534ed5e6a80a489d6c3c92433",
    sha256: "eaad3547e32139de79803d376faa10989fe20030dd212874f779f346fb2e88af",
    role: "1178fe95ff6c72a1725cfd31cdb7bed020c6fcc072b6723692ac687a0aa1f795",
    gate: "5b602122ca65c23380f1d3fa8c3bb7fbafd6fe6fddd04108a35f3b3b8e6c3d04",
    bases: Object.freeze(["0f00c642b813551f15a7617a5af50397b66f4528", "08754d49dec6ba5534ed5e6a80a489d6c3c92433"]) }),
  // Whimwren 改名 B4（第三轮预登记）：再下一版只改 contract-placement 作业里两处：中继 OIDC 受众与通知标题
  // clued-hosted-relay-v1 换成 whimwren-hosted-relay-v1，esbuild 在旧的 __CLUED_BUILD_SHA__ 之外再定义 __WHIMWREN_BUILD_SHA__
  // （同一个值）。门不变（5b602122…）。它的前一版只能是已装的 08754d49… 或它自己；跳代和回滚都不认。
  Object.freeze({ blob: "1360f654a972420766ff05008a7d93b3e30d4758",
    sha256: "9b1ef4ab69cf4f88ae30660eff5ea83cbce5bd668eddb9e94feed8f3f40e3296",
    role: "71a285f47416a19f5324fab2ae4f37bd6cbd079de004ab69dd782f7e6e294433",
    gate: "5b602122ca65c23380f1d3fa8c3bb7fbafd6fe6fddd04108a35f3b3b8e6c3d04",
    bases: Object.freeze(["08754d49dec6ba5534ed5e6a80a489d6c3c92433", "1360f654a972420766ff05008a7d93b3e30d4758"]) }),
  // Whimwren 改名 B4（第四轮预登记）：再下一版只认新名：门里的注释写准入 App 的现名（门 060233f6…），esbuild 不再定义
  // __CLUED_BUILD_SHA__。它的前一版只能是已装的 1360f654… 或它自己；跳代和回滚都不认。
  Object.freeze({ blob: "6385408a320e4e780feefc6bd9bcc7178ed2b607",
    sha256: "890a314e67346b1538cc50fc2128cb987eafbedf09b7800ce06d45b484434b4a",
    role: "ab7b7aba94afd2d38de957e8f9d2781b183575a65ed06789fb7265c14c86deed",
    gate: "060233f6bc4178b09302113573b7505d9b945c93c139a7ced29e41d78e2f5bc8",
    bases: Object.freeze(["1360f654a972420766ff05008a7d93b3e30d4758", "6385408a320e4e780feefc6bd9bcc7178ed2b607"]) }),
]);

// Only this independently reviewed Source/FullRole can cross the old ungated
// boundary. Keep checking later gated edits: a retained gate cannot authorize
// removing the ordinary-CI subject check or moving it onto another workflow.
export function registeredPlacementSuccessor({file,headText,baseText,profiles,roleSpecs}={}) {
  const no=reason=>({passed:false,registeredPlacementTransition:false,reason});
  try {
    if(file?.filename!==PLACEMENT_WORKFLOW || file.status!=="modified" ||
      file.previous_filename && file.previous_filename!==PLACEMENT_WORKFLOW ||
      typeof baseText!=="string" || typeof headText!=="string")return no("placement exact modified path/base required");
    const baseBlob=workflowBlob(baseText),headBlob=workflowBlob(headText);
    const successor=PLACEMENT_SUCCESSORS.find(row=>row.blob===headBlob);
    if(!successor || !successor.bases.includes(baseBlob) || sha256Hex(headText)!==successor.sha256)
      return no("placement exact predecessor/successor bytes required");
    const before=registeredWorkflowSource(profiles,PLACEMENT_WORKFLOW,baseBlob),
      after=registeredWorkflowSource(profiles,PLACEMENT_WORKFLOW,headBlob);
    if(!before.passed || !after.passed || before.profile.source_yaml!==baseText || after.profile.source_yaml!==headText)
      return no("placement Sources must already be registered on main");
    const profile=after.profile,roles=rolesForSource(roleSpecs,PLACEMENT_WORKFLOW,headBlob),role=roles?.[0];
    if(roles?.length!==1 || role.job_id!=="contract-placement" || !role.definition ||
      role.definition_sha256!==successor.role || roleDefinitionDigest(role.definition)!==successor.role)
      return no("placement independent complete Role required");
    // The exact Source hash binds the complete YAML. Recompile route/command
    // metadata from its separately accepted FullRole without executing a PR
    // parser or importing any candidate code.
    const compiled=compileRegisteredWorkflow(headText,{primary_ids:["contract-placement"],accepted_roles:roles,
      parseYaml:()=>({name:"contract-placement",on:{pull_request:null},jobs:{"admission-gate":{},"contract-placement":role.definition}})});
    if(!isDeepStrictEqual(compiled,profile) ||
      sha256Hex(workflowJobs(headText).find(job=>job.name===GATE_JOB)?.lines.join("\n")??"")!==successor.gate)
      return no("placement compiled Source/FrozenGate differs");
    return {passed:true,registeredPlacementTransition:before.profile.gated===false,profile,role};
  }catch{return no("placement Source/Role invalid");}
}

function trustedPlacementCatalogues() {
  const read=(name,limit)=>{
    const location=new URL(name,import.meta.url),info=fs.lstatSync(location);
    if(!info.isFile() || info.isSymbolicLink() || info.size>limit)throw Error("trusted placement catalogue unavailable");
    const bytes=fs.readFileSync(location),text=bytes.toString("utf8");
    if(bytes.length>limit || !Buffer.from(text,"utf8").equals(bytes))throw Error("trusted placement catalogue invalid");
    return name.endsWith("whimwren-gated-proof-profiles.json")?parseWorkflowProfiles(bytes):JSON.parse(text);
  };
  try{return {profiles:read("./whimwren-gated-proof-profiles.json",WORKFLOW_PROFILES_MAX_BYTES),
    roleSpecs:read("./whimwren-gated-proof-role-specs.json",524288)};}
  catch{return {profiles:null,roleSpecs:null};}
}

// BEGIN exact bootstrap ordinary Source integration; no runtime work inputs.
const BOOTSTRAP_ORDINARY_SOURCES=Object.freeze([
  {
    "file": ".github/workflows/clued-cloud-quality-gate.yml",
    "predecessor_blob": "a811a0128db82fb23f78b51fefea73288a103223",
    "candidate_blob": "f00faf1d60179780f26f25dd338f591c4319b352",
    "candidate_sha256": "dd05c39a6dee035a500d4ba56c5d49a7f5f784ddfa7aa2f2032493d7d809739d",
    "gate_sha256": "542e34a7c9c11bb713ff3db7e1b57e681e091e6716b29c9a016a86429a590bcb",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "fcdeb46431eb70d29f3027b9f99f3de2de9da3982594c62594eced64e5adf254"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "b6d8f88b6fde77d47735e9680d9c0e4418fcdffaf3d7f444c14ab855aaa1ded1"
      }
    ]
  },
  {
    "file": ".github/workflows/clued-components.yml",
    "predecessor_blob": "c1d5649e420263e313ff5d52247b09d27920536f",
    "candidate_blob": "c146ce2f79ab4f6228c079d31a3dd2b9cfb4ae07",
    "candidate_sha256": "e652630eb5048a28eccfb02aa272ff5cfcb2267932272ba0e2a6705b06e53b49",
    "gate_sha256": "542e34a7c9c11bb713ff3db7e1b57e681e091e6716b29c9a016a86429a590bcb",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "2df1e615ebc6a51510530d43bcfa96c4cd3e42d9bb5d61c4d64a65daedda09af"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "86f9463a0bb3f8c23e3e03499ce9cf171ec4a1e2562053c14a7a5b7f27e970bb"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "74043d68d20dbee9f9404a66f0a02d3285fea0aa",
    "candidate_blob": "95f4527be27d02889892d029b398ab1cf2e71429",
    "candidate_sha256": "688073ac1281c4322c90673816b761852989f6849083c07eca2cbd8f4e424091",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "a4aeb5d5ab4d38eac6bff4dcd68b19f0c7874ef009a17483d8e4375f3af4bfda"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "95f4527be27d02889892d029b398ab1cf2e71429",
    "candidate_blob": "d0fe73eeabc9c163d3216e57ca6a7633288262c5",
    "candidate_sha256": "46627f909229d06a6b5c35112f7619b28c6aa9f0a196a526b067e3a962d9da2b",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "ce19a253d56ca6b81ad83cb6d86045f30e679397e815f14a632fe8aada46dacc"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "d0fe73eeabc9c163d3216e57ca6a7633288262c5",
    "candidate_blob": "8d172bdfeda9b554d2c8c0e5868ccae6e1a3096d",
    "candidate_sha256": "6f61572b6cd7550772925b8ad3b26e129cf010901f04122662ceeb00d01c7cd1",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "6c30ca4a766e00abe10aa225ff8296d3903857d384e43ecbae5fd8c374281103"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "8d172bdfeda9b554d2c8c0e5868ccae6e1a3096d",
    "candidate_blob": "e6fafbb0a40ce37795f1e50bbda03cd33fbf40e0",
    "candidate_sha256": "9d6c23d2ae4769d123f7ddcd3a25810878d36a85efc2403c07ecec5ecd17cdab",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "339ea01c079430a47e66f1822cccdb281630117934158287dfbf1629c51e497f"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "f7f8d075d1a0f314a7c5eb295e459599288d538c",
    "candidate_blob": "300ad19a59bf529ccebd45ae7fbb76189f806316",
    "candidate_sha256": "94e9ac722e3a3e0c4f924ce3b27371803dc2a04b5e177a7b0bcffd2bdf28b810",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "c7b119873990af82908377518126526da392fb7aa351c4b00841d30970062625"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "300ad19a59bf529ccebd45ae7fbb76189f806316",
    "candidate_blob": "50bd4ae3312ea3c5b1896a9ec81922b0b392343b",
    "candidate_sha256": "8ec20479b6a7bbf3cc3c2b085271c9a7ed4dc06a16ea9e39c05900428adfa0d2",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "55d8a4d90ceb55f6abdd4ce583d0a0481987b28b9fbc7ba80372a455c48bdde8"
      }
    ]
  },
  {
    "file": ".github/workflows/runner-budget-policy.yml",
    "predecessor_blob": "9a5f46cdb30f2fb0394f0ea3c0fdb91a7539cb13",
    "candidate_blob": "5619452aa4e616a992861fa3f7f154f4b484f6a4",
    "candidate_sha256": "dda08be0e13d271d495a625d0ad25d4c60646ccc805bcc0542056b1c46fc778d",
    "gate_sha256": "542e34a7c9c11bb713ff3db7e1b57e681e091e6716b29c9a016a86429a590bcb",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "0c9bde9a02ccb317e593614441f564e522e98401597f6fd74b8be37096d0681c"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "6ef6e62469265c9d9222876fa029164e88661dbbccd8a3f8c3221fa74334d0d0"
      }
    ]
  },
  {
    "file": ".github/workflows/clued-connection-authorization.yml",
    "predecessor_blob": "3d20ba406c8397cfa86bf29be6904bf9fb6ba287",
    "candidate_blob": "90cac082bf246af83377b19669d21ea82abd026f",
    "candidate_sha256": "0de704b484c993d5a9d9759d4c17d1644e2035d9e71172b0259ad2b3c3519ba9",
    "gate_sha256": "542e34a7c9c11bb713ff3db7e1b57e681e091e6716b29c9a016a86429a590bcb",
    "roles": [
      {
        "job_id": "isolated-candidate-trusted-self-hosted",
        "definition_sha256": "023ff3555032c89046d457851c3d467cb29bbe9bc5d71c82292717c152cfe6c7"
      },
      {
        "job_id": "isolated-candidate-untrusted-hosted",
        "definition_sha256": "122289e1c2c3b0e2c32dceec654ab878043fa6b36f69017ae7e5ff53ff68d29c"
      }
    ]
  },
  {
    "file": ".github/workflows/information-flow-e2e.yml",
    "predecessor_blob": "312e1ef4d963ccf5be13ee9db57b30cdaef6cf99",
    "candidate_blob": "7b098eb798482099b2ffaf650a344e0d0ba12510",
    "candidate_sha256": "dfbe58c1edf4caacda109dfdf39b19fc66526bcb503ea10992472f8e9c086e1c",
    "gate_sha256": "542e34a7c9c11bb713ff3db7e1b57e681e091e6716b29c9a016a86429a590bcb",
    "roles": [
      {
        "job_id": "e2e-trusted-self-hosted",
        "definition_sha256": "41641adb256b4d24b73a15534df32b527165d6563ee36d3cd8d0d6766853f889"
      },
      {
        "job_id": "e2e-untrusted-hosted",
        "definition_sha256": "9d156e66707037d0eb4cda7df91d630bfb18871696897e9bcddbe7368da97e76"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-behavior.yml",
    "predecessor_blob": "05aaf31c642cee6be608b4aa1f635f6f1f9df5ec",
    "candidate_blob": "f21fc0ebc64d6ddef684c496ffd98a663564ed5d",
    "candidate_sha256": "644d79d52f4b3e376300461f8260f25715bfa254ed75b990bbb279f0f7cedc38",
    "gate_sha256": "542e34a7c9c11bb713ff3db7e1b57e681e091e6716b29c9a016a86429a590bcb",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "14b1c2ca529f017e926d28082009c5c3d3390894a1e8bb70d78639e0c9eaa8f4"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "7d7d11171c286b45a64096d36bdd9f064ec5573a60ac12d16f26683f59b565c0"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-protocol.yml",
    "predecessor_blob": "cdd4a4a1e55c3e59b933b8617fdd9c44310f2078",
    "candidate_blob": "482185df0d258a968bee7eb3500cdf1847ac6287",
    "candidate_sha256": "17fb876b9ef5b0f169b4601eb633381a677b9c9b02b5e23678ddba1a794daca9",
    "gate_sha256": "542e34a7c9c11bb713ff3db7e1b57e681e091e6716b29c9a016a86429a590bcb",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "446fd76242ded564e057f395419329b222bde354e258442999bf4555252399b1"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "f968f1e82055b40013ef4bb560b0b11bd7af6bc90b0817f821c59db273dc794a"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "e6fafbb0a40ce37795f1e50bbda03cd33fbf40e0",
    "candidate_blob": "ba4690650935961e7f4aa289a3aa0dc874b8b4fd",
    "candidate_sha256": "d8daffb6f35d572ada3028f1b372bc9e728edb9d757a6442a702ae423645ff77",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "2325e6f3f3d459f1204a77a842d4726b13cad06e73c1312478a6b9df013882bd"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "50bd4ae3312ea3c5b1896a9ec81922b0b392343b",
    "candidate_blob": "9867c4c847a61aa33761e27b793e0928bc6cbfdc",
    "candidate_sha256": "ef85f4ad53e75d2105c1892600b83b8b70b198dc1518ff856ba53fb6c4053ccb",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "7745a8c7286ffba75761d8ee00fbb099809318a9bdc6bf52760064d040cefa8f"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "ba4690650935961e7f4aa289a3aa0dc874b8b4fd",
    "candidate_blob": "6441fc32b084002de697415ea8343af07816c929",
    "candidate_sha256": "116e6b201e30251b0f702ff4416dcfd015d2b311cbd2f000cdcd3e81e6d29966",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "9dd1c58aa9a60dce0a079158bd0ce3ac47b93626854c85672e9c217f5a623caf"
      }
    ]
  },
  {
    "file": ".github/workflows/information-flow-e2e.yml",
    "predecessor_blob": "312e1ef4d963ccf5be13ee9db57b30cdaef6cf99",
    "candidate_blob": "36d6741c86cf7f1e1658a201d900ed747bf1af94",
    "candidate_sha256": "fe0d58ce35ff948aca28ddcec6b47fe676323f1e2805941b665086549bfe24c3",
    "gate_sha256": "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
    "roles": [
      {
        "job_id": "e2e-trusted-self-hosted",
        "definition_sha256": "fbc5be6f77fd0f3d2b68a528485a5a2f71644b2117fafe0a8f55d34b68569fe0"
      },
      {
        "job_id": "e2e-untrusted-hosted",
        "definition_sha256": "9953c379eaf83bb1ca9d5b194c04b2f095b2ac8b3883ab7455cd39af0c02d8c2"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-protocol.yml",
    "predecessor_blob": "cdd4a4a1e55c3e59b933b8617fdd9c44310f2078",
    "candidate_blob": "4bd82cc6a3862ef6def637b9210cd4759fd8846b",
    "candidate_sha256": "974f04c2718189f7cef884e3ba514435b249b167602eadeb8af610aa971c44e2",
    "gate_sha256": "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "65f4276b32728fc42226d3a4ff3dfb672407443c7fd2c892522d9b7870896fc5"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "37fae787eccda268563ffccef8c8b46ecf1cf722780836365304be21ebc3d195"
      }
    ]
  },
  {
    "file": ".github/workflows/information-flow-e2e.yml",
    "predecessor_blob": "36d6741c86cf7f1e1658a201d900ed747bf1af94",
    "candidate_blob": "e92668850d704659d94974bd1a09f8de532648f7",
    "candidate_sha256": "94bf4db03fda0c3840dfc17db12ac088f330d78194dde9d6bc6c8e21bad2afd1",
    "gate_sha256": "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
    "roles": [
      {
        "job_id": "e2e-trusted-self-hosted",
        "definition_sha256": "bd856ba34a1a61ba0facec03714e7cf5634c70eac1c1dfc9568f2db2f3dd88cd"
      },
      {
        "job_id": "e2e-untrusted-hosted",
        "definition_sha256": "c5c19dcff6273c63d32fb6f3f06f1dd3ca49ffc0ac7727fce1184923815942be"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-behavior.yml",
    "predecessor_blob": "05aaf31c642cee6be608b4aa1f635f6f1f9df5ec",
    "candidate_blob": "5a195fab7a261032b0d0db6b23000a8f83da2315",
    "candidate_sha256": "7546eba6f4ce983a3f6c57d9d4fe8772cbbaf05062d0ec27b5bae3d4cef264bd",
    "gate_sha256": "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "2b874cf3f3661b18bbc905106bb35639d74f31f217f5d0c5e7f82c8546513e11"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "3ab59bf3f6e283edced790b12e9319f6849bf0164d6335197b7e9b9379728325"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-protocol.yml",
    "predecessor_blob": "4bd82cc6a3862ef6def637b9210cd4759fd8846b",
    "candidate_blob": "eafe179711b488aa38b5087b1b0f78df295134b3",
    "candidate_sha256": "6e413dc02a661608f7a7835ea1019120dbb54cfe706989a4e08764368d29f42f",
    "gate_sha256": "d6d96a1eef2f756770304c25b1bf0aab3b8ec72408553ceb141edc0230a995c9",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "ec1e453b6de6bd3ac427247a81fce365f2f13585a1de865ab3a19a0dd9c07668"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "8c956fe1951f6171c904392fcc0dd706c21a23782fdaa3d709ed31ea36033fcf"
      }
    ]
  },
  {
    "file": ".github/workflows/information-flow-e2e.yml",
    "predecessor_blob": "e92668850d704659d94974bd1a09f8de532648f7",
    "candidate_blob": "5d46d256ee9a63594b1c7e624bfb4049ef6ad230",
    "candidate_sha256": "0f89704d62a4706f80687f3b6846607bf645c96bf693941d0a3639a6b0265175",
    "gate_sha256": "a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15",
    "roles": [
      {
        "job_id": "e2e-trusted-self-hosted",
        "definition_sha256": "269972f0a958ed2bfec1b9198cf1959198a4229eff9fb48ace395fc9cf8a3b94"
      },
      {
        "job_id": "e2e-untrusted-hosted",
        "definition_sha256": "c5c19dcff6273c63d32fb6f3f06f1dd3ca49ffc0ac7727fce1184923815942be"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-behavior.yml",
    "predecessor_blob": "5a195fab7a261032b0d0db6b23000a8f83da2315",
    "candidate_blob": "491cd992ff9af50b9719f3223c9c1dc766fdf79c",
    "candidate_sha256": "063bf1e4becc2c262f56b878e6f07dea52f408a11c6fb5157bb379c9cf9849f1",
    "gate_sha256": "a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "1955d3eb0046f9d4a01a1593458937e1af421603c54155f0aa720e83b1817405"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "3ab59bf3f6e283edced790b12e9319f6849bf0164d6335197b7e9b9379728325"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-protocol.yml",
    "predecessor_blob": "eafe179711b488aa38b5087b1b0f78df295134b3",
    "candidate_blob": "22ad7cb87dc883511795767dc150734f282e3581",
    "candidate_sha256": "b58b17a892e9772e143d33a716f4a932ad0ff220aa73cc615142463bd95c13ce",
    "gate_sha256": "a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "bf4ce1e742b2a8a3eac070c1775b4ce38775608c9ce46494dc99a5d40bad5c73"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "8c956fe1951f6171c904392fcc0dd706c21a23782fdaa3d709ed31ea36033fcf"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "6441fc32b084002de697415ea8343af07816c929",
    "candidate_blob": "c7e58a7a1e9bc383aac38105fd14639498bffdc2",
    "candidate_sha256": "8f26f68167abfc8310180d63ce5e50dab1a373550ca91b60ccd7b5d00813e740",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "26b339bf5c61c0b9b570e8a598c91c7ce9ef63bbb567da4f8dc05bd0ec6cb14d"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "9867c4c847a61aa33761e27b793e0928bc6cbfdc",
    "candidate_blob": "c4b2a0b5d26c77c42dd4dcceb7393f467a608921",
    "candidate_sha256": "56ae1b34169c34bad38eb8014fdc040cc73f6614c19c66ffa91de7399eda011c",
    "gate_sha256": "3f48159e97624c9dd17f6d3e3ae626bc145c69124e4f7e3fbe4de20474d0dfe9",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "26234638a1899a84b554e69665d78d4c3b878802837cfa8782419fde1b535f0b"
      }
    ]
  },
  {
    "file": ".github/workflows/information-flow-e2e.yml",
    "predecessor_blob": "5d46d256ee9a63594b1c7e624bfb4049ef6ad230",
    "candidate_blob": "1d4aadc8af4b9d4b1753961fdfe595d98ff64b3e",
    "candidate_sha256": "9b0e564a08334bce56f8dd859df5e928f970c5e435459fad7c02405049d2799a",
    "gate_sha256": "a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15",
    "roles": [
      {
        "job_id": "e2e-trusted-self-hosted",
        "definition_sha256": "04b9261c33910ada160f404af2e1ff763e52e5a0ea6d2bbd91f9486d3cf5dd41"
      },
      {
        "job_id": "e2e-untrusted-hosted",
        "definition_sha256": "c5c19dcff6273c63d32fb6f3f06f1dd3ca49ffc0ac7727fce1184923815942be"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "c7e58a7a1e9bc383aac38105fd14639498bffdc2",
    "candidate_blob": "e17e18a6fc581e47e42884119a0a4fe4ad8cc64c",
    "candidate_sha256": "59cd67f72d6eda22ad4d5d454b4021f148da0536f7085976e8b9434055cfbb08",
    "gate_sha256": "9b78998f98d145d8fb9824ec87e2165e5e79d7686af587947387aa3b921434c5",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "26b339bf5c61c0b9b570e8a598c91c7ce9ef63bbb567da4f8dc05bd0ec6cb14d"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "c4b2a0b5d26c77c42dd4dcceb7393f467a608921",
    "candidate_blob": "1f7382c531bbd20e3a67fea71c05cce9a2033b87",
    "candidate_sha256": "980dcc442258cc1dbd08d729c58fe434a67fed35e53a67848c80799efdb40162",
    "gate_sha256": "9b78998f98d145d8fb9824ec87e2165e5e79d7686af587947387aa3b921434c5",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "26234638a1899a84b554e69665d78d4c3b878802837cfa8782419fde1b535f0b"
      }
    ]
  },
  {
    "file": ".github/workflows/information-flow-e2e.yml",
    "predecessor_blob": "1d4aadc8af4b9d4b1753961fdfe595d98ff64b3e",
    "candidate_blob": "b94079eb97311d200158836f79da672af3565747",
    "candidate_sha256": "c1ad41cf047e86d37752589c49f6f8302925a3919efb1d5a03e53e55ce0ae5e0",
    "gate_sha256": "a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15",
    "roles": [
      {
        "job_id": "e2e-trusted-self-hosted",
        "definition_sha256": "c63bf2e736ef040af138199c343c7079b1f40aa8aa75a9c516713c8026191822"
      },
      {
        "job_id": "e2e-untrusted-hosted",
        "definition_sha256": "c5c19dcff6273c63d32fb6f3f06f1dd3ca49ffc0ac7727fce1184923815942be"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-behavior.yml",
    "predecessor_blob": "491cd992ff9af50b9719f3223c9c1dc766fdf79c",
    "candidate_blob": "ee63d664323e425fe05e6e7ec7dc647515893682",
    "candidate_sha256": "e0a05b7f2cd26b53171bd9d43b43c3e811dad649f4fb13ec47dbcdaf04d0be3f",
    "gate_sha256": "a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "db82e63afe3076460b372757a44b4c0ea466e4ab33a0fd50615b6a383bc4486c"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "2e626e6b9440859731322a8ff97e5ed31c2008b76fc60abef9fe11f65c5250b3"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-protocol.yml",
    "predecessor_blob": "22ad7cb87dc883511795767dc150734f282e3581",
    "candidate_blob": "901528fa81d97734e12def329bddaf3a42868cd3",
    "candidate_sha256": "a6bb52620af2444f03864ebd558bda16db52fe005b7fe8d94b40bdf94cf77a1c",
    "gate_sha256": "a998b5fbc442f3dbec9455afdd0b2a79792aedce62ef7f4d07387686fe91ed15",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "b08cf5dd9351b657e79dee8ae150a042d9f0f5016045f7b905990ea9bbf86df3"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "47f6389dbc85b29aa1eec5cb12481ade8843439e1ab43f14cd6df040b0942e37"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "e17e18a6fc581e47e42884119a0a4fe4ad8cc64c",
    "candidate_blob": "d7c2c7c5572d26b3feed2a6162ac3ae2bd5c1462",
    "candidate_sha256": "4f841a850f1b3845c46dfe1662ea4e2c01d8b9a5b597be2d043ae2c5a79b1b35",
    "gate_sha256": "5b602122ca65c23380f1d3fa8c3bb7fbafd6fe6fddd04108a35f3b3b8e6c3d04",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "807354a68364638817325537986247b93771fd87a360895a333a75cc0e7fac33"
      }
    ]
  },
  {
    "file": ".github/workflows/information-flow-e2e.yml",
    "predecessor_blob": "b94079eb97311d200158836f79da672af3565747",
    "candidate_blob": "3ff2119b7c31bee8306605eb31f66052809e4d5c",
    "candidate_sha256": "61469be2718e7b11df5b95e984a6bb5f884f30974dbdd8d7fb902e3e7b08bb96",
    "gate_sha256": "9284194747a0bb9594a41a6bd1d45d4c3d7cd6ef3cec44ed384d10f015217608",
    "roles": [
      {
        "job_id": "e2e-trusted-self-hosted",
        "definition_sha256": "0a8d2563255b76fc2693c9294542e012bea7a88c61cb346cabeca7c6b65321da"
      },
      {
        "job_id": "e2e-untrusted-hosted",
        "definition_sha256": "7d87f8ceb9c1b641696f698871c03303c8a6154d0fa44ca01a53b894d0d67d9a"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-behavior.yml",
    "predecessor_blob": "ee63d664323e425fe05e6e7ec7dc647515893682",
    "candidate_blob": "c31cbd450aec114ec1a9ee2c4de2d22d44a1ebdc",
    "candidate_sha256": "866f51b97f0186cb871d965e33e966781038641591fbd7623d8ce2b71ac487b3",
    "gate_sha256": "9284194747a0bb9594a41a6bd1d45d4c3d7cd6ef3cec44ed384d10f015217608",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "e2a9c70b7b2acd928d59c5e6e6e21ced0bf3faa482e5dcf02eb7cf22234d0080"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "47189daa9ad738e596066f898776a18313ee9972e5ae4d7545d86be6fb10657b"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-protocol.yml",
    "predecessor_blob": "901528fa81d97734e12def329bddaf3a42868cd3",
    "candidate_blob": "fb62f541786553e235a64976834b3c0fa3df0d42",
    "candidate_sha256": "3894e3b786c5b12bc2282f69e238a3739fccd57902d96b4338bb607efcfae18e",
    "gate_sha256": "9284194747a0bb9594a41a6bd1d45d4c3d7cd6ef3cec44ed384d10f015217608",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "27d403e1a997c8c80a313abe50722afb3d708f50676b5f231e9fdf5e3bb8c6e3"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "5d6de89c200636166a1dcfbb3a9c633e4cf3c6c55f0ec52c1fc693e6dd6111d6"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "1f7382c531bbd20e3a67fea71c05cce9a2033b87",
    "candidate_blob": "4b78f10ff2704ebd1dc9f9c740768fe68cc03866",
    "candidate_sha256": "d1b1c8db5ccb65fcb7fafbcf07e1cfcb01f8198d797cf55f152766f4cf4340a1",
    "gate_sha256": "5b602122ca65c23380f1d3fa8c3bb7fbafd6fe6fddd04108a35f3b3b8e6c3d04",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "68b54540dbb7329009536bbf35574b6c0d9d77f1f6b4dc1bdd176398558fea68"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "d7c2c7c5572d26b3feed2a6162ac3ae2bd5c1462",
    "candidate_blob": "4e1e50c8583a9ef5c970f058f216ee7e37260775",
    "candidate_sha256": "8a0d579e5951f672beb9ac1517eff5951c05a7649f3fb9d55f84f7dd3153f3c5",
    "gate_sha256": "5b602122ca65c23380f1d3fa8c3bb7fbafd6fe6fddd04108a35f3b3b8e6c3d04",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "d90fe91008cffa0596d57d531bc45d1ec1212a69c7416ddde6955a90a03c86b4"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-protocol.yml",
    "predecessor_blob": "fb62f541786553e235a64976834b3c0fa3df0d42",
    "candidate_blob": "95a1cab52361f9d26254158120ee80e0818c2393",
    "candidate_sha256": "701f833275bd57b42cdbd8b2e3e94540a2a520f5f69320a6aa7d5c6db69cfb96",
    "gate_sha256": "9284194747a0bb9594a41a6bd1d45d4c3d7cd6ef3cec44ed384d10f015217608",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "bb84823dc877ac70a92fb2e5d72f4272bb979a4cd795da31d3089511f556a102"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "e97ed49bbaecb50a48694a538670a4abade975d860885e3b6be14152bfa384c3"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "4b78f10ff2704ebd1dc9f9c740768fe68cc03866",
    "candidate_blob": "57b2dca597dcef3278653e4d54ba4b317f0244ef",
    "candidate_sha256": "b40a5e73c7e5a6277b398a198aed847cbc0fb440699ae828055c64d6c37786dd",
    "gate_sha256": "5b602122ca65c23380f1d3fa8c3bb7fbafd6fe6fddd04108a35f3b3b8e6c3d04",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "a23e793de9465283c47f6486e6427ec719bf166e23be8ae8e184e76e6d43e367"
      }
    ]
  },
  {
    "file": ".github/workflows/gitleaks.yml",
    "predecessor_blob": "4e1e50c8583a9ef5c970f058f216ee7e37260775",
    "candidate_blob": "6647e4cca9451bf7986ccd71d8f1f1fe120465a1",
    "candidate_sha256": "176c4bb0b24e4f417c820dd2c7f1cb6160a4b0c7e4c36749fe581db3dd0c0930",
    "gate_sha256": "060233f6bc4178b09302113573b7505d9b945c93c139a7ced29e41d78e2f5bc8",
    "roles": [
      {
        "job_id": "gitleaks-trusted-self-hosted",
        "definition_sha256": "1449261716581109e4aee92313767fb263281744288423b831857805827f9da7"
      }
    ]
  },
  {
    "file": ".github/workflows/public-mcp-protocol.yml",
    "predecessor_blob": "95a1cab52361f9d26254158120ee80e0818c2393",
    "candidate_blob": "4158cb22071576933ab8a00f276f47778ebdf0ea",
    "candidate_sha256": "1a55706a0b52ae2858cbd9b2b9e6be9e9e666ca8761ba9ffcc666b85b68cfe8b",
    "gate_sha256": "9284194747a0bb9594a41a6bd1d45d4c3d7cd6ef3cec44ed384d10f015217608",
    "roles": [
      {
        "job_id": "trusted-self-hosted",
        "definition_sha256": "413bde5bf7eec34eae2ea1ce14ca6498fb292435d252e158fd5cbf991aa18490"
      },
      {
        "job_id": "untrusted-hosted",
        "definition_sha256": "4ed864f7022d0d2e7cf3a301bb9273051bb687b6606a56a7672386e49eb853d3"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "57b2dca597dcef3278653e4d54ba4b317f0244ef",
    "candidate_blob": "187a26fbbdef173772a59a95175068c28be2f7d1",
    "candidate_sha256": "032078b4d1a010ffbaa59e399555e784d23021ab15c7faa502cf0c9c585829c1",
    "gate_sha256": "060233f6bc4178b09302113573b7505d9b945c93c139a7ced29e41d78e2f5bc8",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "a23e793de9465283c47f6486e6427ec719bf166e23be8ae8e184e76e6d43e367"
      }
    ]
  },
  {
    "file": ".github/workflows/trivy.yml",
    "predecessor_blob": "187a26fbbdef173772a59a95175068c28be2f7d1",
    "candidate_blob": "1bc317d333c004c92c6f4e6d6088d9cfa97fae29",
    "candidate_sha256": "4e4029c9c5dfa744bdae2204ab42db26c520336c24ad7a4dee4f53b764b31c7a",
    "gate_sha256": "060233f6bc4178b09302113573b7505d9b945c93c139a7ced29e41d78e2f5bc8",
    "roles": [
      {
        "job_id": "trivy-trusted-self-hosted",
        "definition_sha256": "462238b88877cc58cc0b6f7f18239e9a5bc785582ac5a7b0e2e5a54ded811c26"
      }
    ]
  }
]);
const BOOTSTRAP_ORDINARY_SOURCE_STAGE_SCHEMA='whimwren.bootstrap-ordinary-source-stage/1';
const BOOTSTRAP_ORDINARY_ROLE_STAGE_SCHEMA='whimwren.bootstrap-ordinary-role-stage/1';
const bootstrapOrdinarySame=(a,b)=>roleDefinitionDigest(a)===roleDefinitionDigest(b);
const bootstrapOrdinaryRefusal=reason=>({passed:false,registeredBootstrapOrdinaryTransition:false,reason});
export function bootstrapOrdinaryKnownFile(file){return BOOTSTRAP_ORDINARY_SOURCES.some(source=>source.file===file);}

export function bootstrapOrdinaryRegistryView(profiles,roleSpecs){
  const file='.github/workflows/runner-budget-policy.yml',source=profiles?.bootstrap_ordinary_sources,
    roles=roleSpecs?.bootstrap_ordinary_sources,descriptor=BOOTSTRAP_ORDINARY_SOURCES.find(row=>row.file===file);
  if(source===undefined&&roles===undefined)return {profiles,roleSpecs,staged:false};
  const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&bootstrapOrdinarySame(Object.keys(value).sort(),keys.sort());
  if(!exact(source,['schema','workflows'])||!exact(roles,['schema','workflows'])||
    source.schema!==BOOTSTRAP_ORDINARY_SOURCE_STAGE_SCHEMA||roles.schema!==BOOTSTRAP_ORDINARY_ROLE_STAGE_SCHEMA||
    !exact(source.workflows,[file])||!exact(roles.workflows,[file])||profiles.workflows?.[file]||roleSpecs.workflows?.[file])
    throw Error('bounded staged ordinary catalogue identity');
  const entry=source.workflows[file],roleEntry=roles.workflows[file];
  if(!exact(entry,['registration_status','predecessor','successor'])||entry.registration_status!=='accepted_not_installed'||
    entry.predecessor?.workflow_blob!==descriptor.predecessor_blob||entry.successor?.workflow_blob!==descriptor.candidate_blob||
    !exact(roleEntry,['sources'])||!exact(roleEntry.sources,[descriptor.predecessor_blob,descriptor.candidate_blob]))
    throw Error('bounded staged ordinary Source/Role identity');
  const view={...profiles,workflows:{...profiles.workflows,[file]:{...entry.predecessor,accepted_sources:[entry.successor]}}},
    specs={...roleSpecs,workflows:{...roleSpecs.workflows,[file]:roleEntry}};
  for(const blob of [descriptor.predecessor_blob,descriptor.candidate_blob])if(!registeredWorkflowSource(view,file,blob).passed||
    !rolesForSource(specs,file,blob))throw Error('staged ordinary Source/Role integrity');
  return {profiles:view,roleSpecs:specs,staged:true};
}

export function registeredBootstrapOrdinarySuccessor({file,headText,baseText,profiles,roleSpecs}={}){
  try{
    const candidates=BOOTSTRAP_ORDINARY_SOURCES.filter(row=>row.file===file?.filename);
    if(!candidates.length||file.status!=='modified'||file.previous_filename!==undefined&&file.previous_filename!==file.filename||
      typeof headText!=='string'||typeof baseText!=='string')return bootstrapOrdinaryRefusal('exact modified ordinary-CI identity');
    const beforeBlob=workflowBlob(baseText),headBlob=workflowBlob(headText);
    // Each exact successor keeps its own predecessor and already-installed self-pair.
    // A catalogue entry alone cannot permit a skipped generation or rollback.
    const matches=candidates.filter(row=>headBlob===row.candidate_blob&&
      [row.predecessor_blob,row.candidate_blob].includes(beforeBlob));
    if(matches.length!==1||sha256Hex(headText)!==matches[0].candidate_sha256)
      return bootstrapOrdinaryRefusal('exact ordinary-CI Source bytes');
    const descriptor=matches[0];
    ({profiles,roleSpecs}=bootstrapOrdinaryRegistryView(profiles,roleSpecs));
    const before=registeredWorkflowSource(profiles,descriptor.file,beforeBlob),after=registeredWorkflowSource(profiles,descriptor.file,headBlob);
    if(!before.passed||!after.passed||before.profile.source_yaml!==baseText||after.profile.source_yaml!==headText)
      return bootstrapOrdinaryRefusal('ordinary-CI Source must be registered on trusted main');
    const roles=rolesForSource(roleSpecs,descriptor.file,headBlob);
    if(!roles||roles.length!==descriptor.roles.length||!bootstrapOrdinarySame(roles.map(({job_id,definition_sha256})=>({job_id,definition_sha256})),descriptor.roles)||
      roles.some(role=>!role.definition||roleDefinitionDigest(role.definition)!==role.definition_sha256))return bootstrapOrdinaryRefusal('independent full ordinary-CI Roles');
    const profile=after.profile,compiled=compileRegisteredWorkflow(headText,{primary_ids:descriptor.roles.map(role=>role.job_id),accepted_roles:roles,
      parseYaml:()=>({name:descriptor.file==='.github/workflows/whimwren-cloud-quality-gate.yml'?'whimwren-cloud-quality':descriptor.file.split('/').pop().replace(/\.yml$/,''),
        on:{pull_request:profile.pull_request},jobs:{'admission-gate':{},...Object.fromEntries(roles.map(role=>[role.job_id,role.definition]))}})});
    if(!bootstrapOrdinarySame(compiled,profile)||sha256Hex(workflowJobs(headText).find(job=>job.name==='admission-gate')?.lines.join('\n')??'')!==descriptor.gate_sha256)
      return bootstrapOrdinaryRefusal('compiled ordinary-CI Source/FrozenGate differs');
    return {passed:true,scope:'exact_ordinary_ci_source_only',registeredBootstrapOrdinaryTransition:before.profile.gated===false,
      profile,roles,execution_authority:false,host_qualification:'separate_required'};
  }catch{return bootstrapOrdinaryRefusal('ordinary-CI Source invalid');}
}
// END exact bootstrap ordinary Source integration.

// A publisher conversion is registered on trusted main before its workflow
// changes. PR-provided profiles, flags and environment variables are not inputs.
// Unknown or ambiguous sources keep the original ungated-workflow refusal.
export function registeredPublisherGatedSuccessor(file, headText, baseText, profiles) {
  const workflowPath = file?.filename;
  if (workflowPath !== PRODUCTION_PUBLISHER_WORKFLOW || file.status !== "modified" ||
      workflowBasePath(file) !== PRODUCTION_PUBLISHER_WORKFLOW || baseText === null ||
      workflowIsGated(baseText) || !workflowIsGated(headText)) return false;
  return registeredPublisherTransition(profiles, workflowPath, headText, baseText).passed;
}

function trustedPublisherProfiles() {
  // The fixed adjacent default-branch catalogue is not a PR proof registry.
  // A caller workspace, environment variable or PR file cannot select it.
  const location = new URL("./whimwren-production-publisher-sources.json", import.meta.url);
  try {
    const info = fs.lstatSync(location);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 524288) return null;
    const bytes = fs.readFileSync(location);
    if (bytes.length > 524288) return null;
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

function trustedPublisherPrQualificationProfiles() {
  const location = new URL("./whimwren-publisher-qualification-sources.json", import.meta.url);
  try {
    const info=fs.lstatSync(location);
    if(!info.isFile()||info.isSymbolicLink()||info.size>524288)return null;
    const bytes=fs.readFileSync(location),text=bytes.toString('utf8');
    if(bytes.length>524288||!Buffer.from(text,'utf8').equals(bytes))return null;
    return JSON.parse(text);
  }catch{return null;}
}

export function workflowJobs(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^jobs:\s*(#.*)?$/.test(line));
  if (start < 0) return [];
  const jobs = [];
  let current = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[^\s#]/.test(line)) break;
    const key = /^  ([A-Za-z0-9_-]+):\s*(#.*)?$/.exec(line);
    if (key) {
      current = { name: key[1], lines: [] };
      jobs.push(current);
    }
    if (current) current.lines.push(line);
  }
  // Blank and comment lines before the next job belong to that job, not this one.
  for (const job of jobs) {
    while (job.lines.length > 1 && /^\s*(#.*)?$/.test(job.lines[job.lines.length - 1])) job.lines.pop();
  }
  return jobs;
}

function jobField(job, field) {
  const index = job.lines.findIndex((line) => line.startsWith(`    ${field}:`));
  if (index < 0) return null;
  const parts = [job.lines[index].slice(`    ${field}:`.length)];
  for (let i = index + 1; i < job.lines.length && /^ {5,}\S|^\s*$/.test(job.lines[i]); i += 1) parts.push(job.lines[i]);
  return parts.join("\n");
}

function jobNeeds(job) {
  const value = jobField(job, "needs");
  if (value === null) return [];
  const text = value.replace(/#.*$/gm, "");
  const inline = text.split("\n")[0].trim();
  if (inline.startsWith("[")) return inline.replace(/[[\]'"]/g, "").split(",").map((s) => s.trim()).filter(Boolean);
  if (inline) return [unquote(inline)];
  return [...text.matchAll(/^\s*-\s*(\S+)/gm)].map((m) => unquote(m[1]));
}

function jobCondition(job) {
  const value = jobField(job, "if");
  if (value === null) return null;
  let text = value.replace(/^\s*[>|][+-]?/, "").replace(/\s+/g, " ").trim();
  const wrapped = /^\$\{\{(.*)\}\}$/.exec(text);
  if (wrapped) text = wrapped[1].trim();
  return text;
}

// One parenthesized group spanning the whole string, quotes respected.
function singleGroup(text) {
  if (!text.startsWith("(") || !text.endsWith(")")) return false;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") depth += 1;
    if (ch === ")") { depth -= 1; if (depth === 0 && i < text.length - 1) return false; }
  }
  return depth === 0 && quote === null;
}

export function gateConditionHolds(condition) {
  if (condition === null) return false;
  if (condition === GATE_CONDITION) return true;
  const prefix = `${GATE_CONDITION} && `;
  return condition.startsWith(prefix) && singleGroup(condition.slice(prefix.length).trim());
}

export function workflowIsGated(text) {
  return workflowJobs(text).some((job) => job.name === GATE_JOB);
}

// Re-review N4 (Task 869d2db7): the line reader above understands one YAML
// form only, so a workflow the PR adds or changes must be in that form, or the
// check refuses it. The jobs block is one bare `jobs:` line; inside it every
// line is a blank or comment line, a bare `  <job>:` key line with nothing
// after the colon, or indented four or more spaces. Quoted, flow-style or
// aliased jobs, tabs and a second YAML document are refused.
// Re-review 2: the line reader splits on \n only, but YAML parsers also break
// lines at a lone \r (and some at U+0085, U+2028 and U+2029), so such a
// character could hide a whole job from it. Those characters, and the other
// control characters, are refused anywhere in the file.
const HIDDEN_LINE_BREAK = /\r(?!\n)|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/;
// Task 370d9953: the top-level keys GitHub's workflow schema allows, matched
// case-sensitively after the key's quotes are removed.
const TOP_LEVEL_WORKFLOW_KEYS = new Set(["name", "run-name", "on", "permissions", "env", "defaults", "concurrency", "jobs"]);
export function workflowFormFindings(text) {
  const raw = String(text ?? "");
  if (HIDDEN_LINE_BREAK.test(raw)) return ["workflow_not_canonical:line_break"];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const findings = [];
  const jobsLines = lines.map((line, i) => [line, i]).filter(([line]) => /^["']?jobs["']?\s*:/.test(line));
  if (jobsLines.length !== 1 || !/^jobs:\s*(#.*)?$/.test(jobsLines[0][0])) return ["workflow_not_canonical:jobs"];
  let started = false;
  lines.forEach((line, i) => {
    if (/\t/.test(line)) findings.push(`workflow_not_canonical:tab:${i + 1}`);
    if (started && /^(---|\.\.\.)\s*$/.test(line)) findings.push(`workflow_not_canonical:document:${i + 1}`);
    if (/^\S/.test(line) && !/^#/.test(line)) started = true;
  });
  const jobsStart = jobsLines[0][1];
  let jobsEnd = jobsStart + 1;
  while (jobsEnd < lines.length && !/^[^\s#]/.test(lines[jobsEnd])) jobsEnd += 1;
  findings.push(...layoutFindings(lines, jobsStart, jobsEnd));
  // Task b5234943, P4: every top-level line is a plain (or simply quoted) key
  // or a bare document marker, so none can be a tagged, anchored, explicit or
  // differently cased second `jobs` key, a merge key or a directive.
  // Task 370d9953: GitHub's template reader refuses a whole workflow when a
  // top-level key is defined twice (any spelling, case-insensitively) or is
  // outside its allow-list, so the gate refuses the same forms: the key must
  // be one of TOP_LEVEL_WORKFLOW_KEYS, spelled exactly, and given once.
  const seenTopLevelKeys = new Set();
  lines.forEach((line, i) => {
    if (!/^[^\s#]/.test(line) || i === jobsStart || /^(---|\.\.\.)(\s+#.*|\s*)$/.test(line)) return;
    const key = /^(?:([A-Za-z0-9_-]+)|"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)'):(?:\s|$)/.exec(line);
    const name = key ? (key[1] ?? key[2] ?? key[3]) : null;
    if (!key || /^jobs$/i.test(name) || !TOP_LEVEL_WORKFLOW_KEYS.has(name) || seenTopLevelKeys.has(name)) {
      findings.push(`workflow_not_canonical:top_level:${i + 1}`);
      return;
    }
    seenTopLevelKeys.add(name);
  });
  let inJob = false;
  const jobNames = new Set();
  let jobKeys = new Set();
  for (let i = jobsStart + 1; i < jobsEnd; i += 1) {
    const line = lines[i];
    if (/^\s*(#.*)?$/.test(line)) continue;
    const job = /^  ([A-Za-z0-9_-]+):\s*(#.*)?$/.exec(line);
    if (job) {
      // A second job of the same name replaces the first in lenient parsers.
      if (jobNames.has(job[1])) findings.push(`workflow_not_canonical:duplicate_job:${i + 1}`);
      jobNames.add(job[1]);
      jobKeys = new Set();
      inJob = true;
      continue;
    }
    if (inJob && /^ {4}\S/.test(line)) {
      // Task b5234943, P1, P6 and 7: a job key is plain and written once
      // (`strategy :`, `"strategy":`, `? strategy`, `!!str runs-on:`,
      // `&a needs:` and `!!merge <<:` are refused). A bare `<<:` merge key
      // stays readable here; jobIsHosted and the strategy check refuse it.
      // An indentless `- ` item belongs to the key above it.
      if (/^ {4}-(?: |$)/.test(line)) continue;
      const key = /^ {4}([A-Za-z0-9_-]+|<<):(?:\s|$)/.exec(line);
      if (!key) findings.push(`workflow_not_canonical:job_key:${i + 1}`);
      else if (jobKeys.has(key[1])) findings.push(`workflow_not_canonical:duplicate_job_key:${i + 1}`);
      else jobKeys.add(key[1]);
      continue;
    }
    if (inJob && /^ {5,}\S/.test(line)) continue;
    findings.push(`workflow_not_canonical:job_line:${i + 1}`);
  }
  return [...new Set(findings)];
}

// Task b5234943, P2 to P4: the line reader takes a line's indentation as its
// place in the YAML tree. A quoted scalar or a flow collection written over
// several lines breaks that: YAML reads its later lines as text of the one
// value (lenient parsers at any indentation), so such a line could pass for a
// job, a job key or the end of the jobs block, and one indented four spaces or
// less ends jobField's and strategyRegion's view of a strategy that YAML reads
// on. Inside the jobs block such a line must be indented five spaces or more,
// so it stays inside the job key it started under; elsewhere at least one, so
// it cannot pass for a top-level key. Block scalars and plain multi-line
// scalars are followed as YAML reads them (their lines are text). Explicit
// keys (`? `), block scalars with an indentation indicator, a quote inside an
// unquoted flow item and anything after a closed quote or flow collection
// other than a comment (or a key's `:`) are not read and are refused.
function quoteEnd(line, from, quote) {
  for (let i = from; i < line.length; i += 1) {
    if (quote === '"' && line[i] === "\\") { i += 1; continue; }
    if (line[i] !== quote) continue;
    if (quote === "'" && line[i + 1] === "'") { i += 1; continue; }
    return i + 1;
  }
  return -1;
}
function layoutFindings(lines, jobsStart, jobsEnd) {
  const unread = (i, what) => [`workflow_not_canonical:${what}:${i + 1}`];
  const isComment = (line, i) => line[i] === "#" && (i === 0 || line[i - 1] === " ");
  const restIsEmpty = (line, i) => { while (line[i] === " ") i += 1; return i >= line.length || isComment(line, i); };
  let block = null; // { n, content }: the lines of a block scalar.
  let plain = null; // n: a plain scalar that may go on below.
  let flow = null; // { depth, start, quote, quoted, threshold }: an open quoted scalar or flow collection.
  // Reads a flow collection from line[i] on; returns the index after it, or -1 at the end of the line.
  const scanFlow = (line, i, lineNo) => {
    while (i < line.length) {
      if (flow.quote) {
        const end = quoteEnd(line, i, flow.quote);
        if (end < 0) return -1;
        flow.quote = null;
        flow.start = false;
        flow.quoted = true;
        i = end;
        if (flow.depth === 0) return i;
        continue;
      }
      const ch = line[i];
      if (ch === " ") { i += 1; continue; }
      if (isComment(line, i)) return -1;
      const quoted = flow.quoted;
      flow.quoted = false;
      if (ch === "[" || ch === "{") { flow.depth += 1; flow.start = true; i += 1; continue; }
      if (ch === "]" || ch === "}") {
        flow.depth -= 1;
        flow.start = false;
        i += 1;
        if (flow.depth === 0) return i;
        continue;
      }
      if (ch === ",") { flow.start = true; i += 1; continue; }
      if (ch === '"' || ch === "'") {
        if (!flow.start) throw unread(lineNo, "flow_quote");
        flow.quote = ch;
        i += 1;
        continue;
      }
      if ((ch === ":" || ch === "?") && (quoted || i + 1 >= line.length || /[ ,[\]{}]/.test(line[i + 1]))) {
        flow.start = true;
        i += 1;
        continue;
      }
      if (flow.start && (ch === "|" || ch === ">" || ch === "%" || ch === "@" || ch === "`")) throw unread(lineNo, "flow_item");
      if (flow.start && (ch === "&" || ch === "!" || ch === "*")) {
        while (i < line.length && !/[ ,[\]{}]/.test(line[i])) i += 1;
        flow.start = ch !== "*";
        continue;
      }
      flow.start = false;
      i += 1;
    }
    return -1;
  };
  // Reads one node of a block line from line[i] on; n is the indentation it belongs to.
  const scanNode = (line, i, n, lineNo) => {
    for (;;) {
      while (line[i] === " ") i += 1;
      if (i >= line.length || isComment(line, i)) return;
      const ch = line[i];
      if (ch === "-" && (i + 1 >= line.length || line[i + 1] === " ")) { n = i; i += 1; continue; }
      if ((ch === "?" || ch === ":") && (i + 1 >= line.length || line[i + 1] === " ")) throw unread(lineNo, "explicit_key");
      if (ch === "&" || ch === "!") { while (i < line.length && line[i] !== " ") i += 1; continue; }
      if (ch === "|" || ch === ">") {
        const header = /^[|>]([+-]?)(?:\s+#.*|\s*)$/.exec(line.slice(i));
        if (!header) throw unread(lineNo, "block_scalar");
        block = { n, content: null };
        return;
      }
      if (ch === '"' || ch === "'" || ch === "[" || ch === "{") {
        flow = { depth: 0, start: true, quote: null, quoted: false };
        if (ch === '"' || ch === "'") flow.quote = ch; else flow.depth = 1;
        const end = scanFlow(line, i + 1, lineNo);
        if (end < 0) {
          flow.threshold = lineNo > jobsStart && lineNo < jobsEnd ? 5 : 1;
          return;
        }
        flow = null;
        let j = end;
        while (line[j] === " ") j += 1;
        if (line[j] === ":" && (j + 1 >= line.length || line[j + 1] === " ")) { n = i; i = j + 1; continue; }
        if (!restIsEmpty(line, j)) throw unread(lineNo, "after_value");
        return;
      }
      // A plain scalar, or a plain key when `: ` follows.
      let j = i;
      while (j < line.length && !(line[j] === ":" && (j + 1 >= line.length || line[j + 1] === " ")) && !isComment(line, j)) j += 1;
      if (j < line.length && line[j] === ":") { n = i; i = j + 1; continue; }
      if (j >= line.length) plain = n;
      return;
    }
  };
  try {
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const indent = line.length - line.trimStart().length;
      const blank = line.trim() === "";
      if (block) {
        if (blank) continue;
        if (block.content === null ? indent > block.n : indent >= block.content) { block.content ??= indent; continue; }
        block = null;
      }
      if (flow) {
        if (blank) continue;
        if (indent < flow.threshold) return unread(i, "continuation");
        const end = scanFlow(line, 0, i);
        if (end < 0) continue;
        flow = null;
        if (!restIsEmpty(line, end)) return unread(i, "after_value");
        continue;
      }
      if (blank) continue;
      if (plain !== null) {
        if (line.trimStart().startsWith("#")) { plain = null; continue; }
        if (indent > plain) {
          if (/ #/.test(line)) plain = null;
          continue;
        }
        plain = null;
      }
      scanNode(line, 0, indent, i);
    }
  } catch (error) {
    if (Array.isArray(error)) return error;
    throw error;
  }
  return flow ? unread(lines.length - 1, "continuation") : [];
}

// A job's literal timeout-minutes, or null when it has none or an expression.
export function jobTimeout(job) {
  const value = jobField(job, "timeout-minutes");
  if (value === null) return null;
  // Re-review 7, n2: a comment needs whitespace before its #, as in YAML.
  const match = /^\s*(\d{1,4})(\s+#.*|\s*)$/.exec(value.split("\n")[0]);
  return match && value.split("\n").slice(1).every((line) => /^\s*(#.*)?$/.test(line)) ? Number(match[1]) : null;
}

// A job counts as GitHub-hosted with one literal ubuntu-*, windows-* or
// macos-* label, or the exact state_change choice between two fixed hosted
// labels below. It must neither call a reusable workflow nor merge YAML
// anchors. Every other expression may reach a self-hosted runner.
const HOSTED_LABEL = /^(ubuntu|windows|macos)-[A-Za-z0-9.-]+$/;
const HOSTED_STATE_CHANGE_RUNNER = "${{ inputs.reason == 'state_change' && 'ubuntu-latest' || 'ubuntu-slim' }}";
export function jobIsHosted(job) {
  if (job.lines.some((line) => /^ {4}uses:/.test(line) || /^\s*<<\s*:/.test(line))) return false;
  // Task b5234943: one runs-on key in its own spelling; a second one in
  // another case, a uses key in another case, or a job key that is not plain
  // (tagged, anchored, quoted, explicit or a tagged merge) is not hosted.
  const runners = job.lines.filter((line) => /^ {4}(?:runs-on|uses)\s*:/i.test(line));
  if (runners.length !== 1 || !runners[0].startsWith("    runs-on:") ||
    job.lines.some((line) => /^ {4}[^\sA-Za-z0-9_#-]/.test(line) || /!!merge|tag:yaml\.org,2002:merge/.test(line))) return false;
  const value = jobField(job, "runs-on");
  if (value === null) return false;
  const text = value.replace(/(^|\s)#.*$/gm, "").trim();
  if (text.includes("\n")) return false;
  return HOSTED_LABEL.test(unquote(text)) || text === HOSTED_STATE_CHANGE_RUNNER;
}

// A job's strategy as a tree, or null when it is not in the one plain block
// form read here: mapping keys, `- ` items, and one-line values that are a
// plain or simply quoted scalar or a flow list of simple scalars. Blank and
// whole-line comment lines carry no value and are dropped (at any indent, as
// in YAML). Anchors, aliases, tags, merge keys, block or multi-line scalars,
// flow mappings, inline comments, a bare `-`, a duplicate key, uneven
// indentation and whitespace other than spaces are not read, nor is a job
// with a strategy key written in another case or given twice, or any job key
// that does not start with a plain key character (quoted, tagged, anchored).
const STRATEGY_KEY = /^([A-Za-z0-9_-]+):(?: +(.+))?$/;
const STRATEGY_MAX_DEPTH = 32;
const STRATEGY_PLAIN = /^(?:[^ [\]{},#&*!|>'"%@`?:-]|-[^ ])/;
const STRATEGY_FLOW_ITEM = /^(?:(?!-$)[A-Za-z0-9_./+-]+|"[^"\\,[\]{}]*"|'[^',[\]{}]*')$/;
function strategyValue(text) {
  if (/^"[^"\\]*"$|^'[^']*'$/.test(text)) return { scalar: text };
  const flow = /^\[(.*)\]$/.exec(text);
  if (flow) {
    const items = flow[1].split(",").map((item) => item.trim());
    return items.every((item) => STRATEGY_FLOW_ITEM.test(item)) ? { flow: items } : null;
  }
  return STRATEGY_PLAIN.test(text) && !/:( |$)| #/.test(text) ? { scalar: text } : null;
}
function strategyTree(job) {
  const keyLines = job.lines.filter((line) => /^ {4}(?:[^\sA-Za-z0-9_#-]|strategy\s*:)/i.test(line));
  if (keyLines.length !== 1 || !/^ {4}strategy: *$/.test(keyLines[0]) ||
    job.lines.some((line) => /^ *(?:- +)?<<\s*:/.test(line))) return null;
  const rows = [];
  for (const line of job.lines.slice(job.lines.indexOf(keyLines[0]) + 1)) {
    if (/[^\S ]/.test(line) || HIDDEN_LINE_BREAK.test(line)) return null;
    if (/^ *(#.*)?$/.test(line)) continue;
    if (!line.startsWith("     ")) break;
    // Only spaces are left as whitespace here, so trim() strips exactly those
    // (a / +$/ replace is quadratic on a long run of spaces).
    const text = line.trimEnd();
    const indent = text.length - text.trimStart().length;
    rows.push({ indent, text: text.slice(indent) });
  }
  let i = 0;
  const unread = new Error("strategy not read");
  // Task b5234943, item 8: nesting is read to a fixed depth (a strategy has a
  // few levels), so a deep one is unread rather than a stack overflow.
  let depth = 0;
  const block = (indent) => {
    if (++depth > STRATEGY_MAX_DEPTH) throw unread;
    const node = rows[i].text.startsWith("- ") ? { seq: [] } : { map: [] };
    const names = new Set();
    while (i < rows.length && rows[i].indent === indent) {
      if (node.seq) {
        if (!rows[i].text.startsWith("- ")) throw unread;
        const rest = rows[i].text.slice(2);
        if (STRATEGY_KEY.test(rest)) {
          // `- key: ...` opens a mapping whose keys sit two columns in.
          rows[i] = { indent: indent + 2, text: rest };
          node.seq.push(block(indent + 2));
        } else {
          const value = strategyValue(rest);
          if (!value) throw unread;
          node.seq.push(value);
          i += 1;
        }
      } else {
        const key = STRATEGY_KEY.exec(rows[i].text);
        if (!key || names.has(key[1])) throw unread;
        names.add(key[1]);
        i += 1;
        if (key[2] === undefined) {
          if (i >= rows.length || rows[i].indent <= indent) throw unread;
          node.map.push([key[1], block(rows[i].indent)]);
        } else {
          const value = strategyValue(key[2]);
          if (!value) throw unread;
          node.map.push([key[1], value]);
        }
      }
      if (i < rows.length && rows[i].indent > indent) throw unread;
    }
    depth -= 1;
    return node;
  };
  try {
    if (!rows.length) return null;
    const tree = block(rows[0].indent);
    return i === rows.length && tree.map ? tree : null;
  } catch (error) {
    if (error === unread || error instanceof RangeError) return null;
    throw error;
  }
}

// Task b5234943, P1, 5, 6 and 7: every place a job could hold a strategy that
// YAML reads and jobField or strategyRegion do not: each job key that is not
// a plain key (a merge key above all) or is `strategy` in any spelling or
// case, with the lines that belong to it as in strategyRegion, and indentless
// `- ` items after it. workflowFormFindings refuses most of these spellings
// at the head; the base may still hold them.
const STRATEGY_KEY_LINE = /^ {4}(?:[^\sA-Za-z0-9_#-]|strategy\s*:)/i;
function strategyRegions(job) {
  const regions = [];
  for (let start = 0; start < job.lines.length; start += 1) {
    if (!STRATEGY_KEY_LINE.test(job.lines[start])) continue;
    let end = start + 1;
    while (end < job.lines.length && (/^\s*(#.*)?$/.test(job.lines[end]) || job.lines[end].startsWith("     ") ||
      /^ {4}-(?: |$)/.test(job.lines[end]))) end += 1;
    while (end > start + 1 && /^\s*(#.*)?$/.test(job.lines[end - 1])) end -= 1;
    regions.push(job.lines.slice(start, end).join("\n"));
  }
  return regions.join("\n\u0000\n");
}

// Item 5: an alias in a strategy region names a node written elsewhere in the
// file, so equal text does not mean an equal strategy. Any `*name` that may be
// an alias (outside whole-line comments) counts.
function strategyHasAlias(regions) {
  return regions.split("\n").some((line) => !/^\s*#/.test(line) && /(?:^|[\s[{,:])\*[^\s,[\]{}]/.test(line));
}

// The lines of a job's strategy as YAML reads them, or null without one.
// Bootstrap review 11af4710, finding 1: jobField ends the field at the first
// comment line indented four spaces or less, but YAML ignores the indentation
// of comments, so entries after such a line still belong to the strategy. The
// region runs from the strategy key to the first other line indented less
// than five spaces, comment and blank lines inside it included; trailing ones
// carry nothing and are left out.
function strategyRegion(job) {
  const start = job.lines.findIndex((line) => line.startsWith("    strategy:"));
  if (start < 0) return null;
  let end = start + 1;
  while (end < job.lines.length && (/^\s*(#.*)?$/.test(job.lines[end]) || job.lines[end].startsWith("     "))) end += 1;
  while (end > start + 1 && /^\s*(#.*)?$/.test(job.lines[end - 1])) end -= 1;
  return job.lines.slice(start, end).join("\n");
}

// Owner Decision 586181ec: true only when the head job's strategy is the base
// job's with entries removed and nothing else changed. Entries may go from
// matrix.include, or from a matrix axis list when the matrix has no include:
// a removed axis value could turn an include entry that extended its
// combinations into new combinations of its own. Each changed list keeps at
// least one entry and the rest in their order (an include entry may overwrite
// values an earlier one added, so a reorder is a change). Keys, their order,
// every other value, exclude, fail-fast and max-parallel stay as they are. A
// change of comments or blank lines alone removes nothing and stays a change.
function strategyShrinks(job, old) {
  const head = strategyTree(job);
  const base = strategyTree(old);
  if (!head || !base) return false;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const keys = (node) => node.map.map(([key]) => key);
  if (!same(keys(head), keys(base))) return false;
  let removed = 0;
  for (const [i, [key, was]] of base.map.entries()) {
    const now = head.map[i][1];
    if (same(was, now)) continue;
    if (key !== "matrix" || !was.map || !now.map || !same(keys(was), keys(now))) return false;
    // `Include` or `EXCLUDE` would be an axis to GitHub; refuse rather than guess.
    if (keys(was).some((name) => /^(?:in|ex)clude$/i.test(name) && name !== name.toLowerCase())) return false;
    const hasInclude = keys(was).includes("include");
    for (const [j, [list, entries]] of was.map.entries()) {
      const kept = now.map[j][1];
      if (same(entries, kept)) continue;
      if (list === "exclude" || (list !== "include" && hasInclude)) return false;
      const kind = entries.seq ? "seq" : entries.flow ? "flow" : null;
      const from = kind && entries[kind];
      const to = kind && kept[kind];
      if (!to || to.length < 1 || to.length >= from.length) return false;
      // The kept entries, in their order, are a subsequence of the base's.
      // Each entry is serialized once, so a large one is not compared again and again.
      const fromText = from.map((entry) => JSON.stringify(entry));
      let k = 0;
      for (const entry of to.map((item) => JSON.stringify(item))) {
        while (k < fromText.length && fromText[k] !== entry) k += 1;
        if (k === fromText.length) return false;
        k += 1;
      }
      removed += from.length - to.length;
    }
  }
  return removed > 0;
}

// Findings for one workflow at the PR head; baseText is its base-branch
// version, or null when the PR adds it. Existing ungated workflows (the
// short checks of Owner Decision 75abfe80) stay ungated.
export function gateFindings(headText, baseText, { registeredPublisherTransition = false, registeredPlacementTransition = false, registeredBootstrapOrdinaryTransition = false, registeredActorTransition = false } = {}) {
  const form = workflowFormFindings(headText);
  if (form.length) return form;
  if(registeredActorTransition===true&&actorSourceTransition(ACTOR_WORKFLOW,headText).passed)return [];
  // 丁′ (PLAN-cicd-endstate-v3-20261130 1.4, 2.2): a workflow that only a push to main or to the train's staging branch
  // starts never runs a PR head, so it needs no admission gate. 丁′ 豁免对新增、有门、无门三种 base 一律适用：main is
  // merged code, and the runner hook admits S on the train login and every member's admission. Any other trigger or
  // branch keeps the gate (or, for an existing ungated workflow, its short checks).
  if (triggersArePushToTrustedBranches(workflowTriggers(headText))) return [];
  const jobs = workflowJobs(headText);
  const selfHosted = jobs.some((job) => !jobIsHosted(job));
  const required = baseText === null ? selfHosted : workflowIsGated(baseText) ||
    ((registeredPublisherTransition === true || registeredPlacementTransition === true || registeredBootstrapOrdinaryTransition === true) && workflowIsGated(headText));
  if (!required) {
    // An existing ungated workflow (a short check) may not grow a job that can
    // reach a self-hosted runner: no new one, no hosted job moved to a
    // self-hosted runner, and (re-review 3, N-R5) no self-hosted job that
    // drops or raises its timeout-minutes.
    if (baseText === null) return [];
    // Task b5234943, P3: a base the line reader does not follow (a flow or
    // quoted value running over lines indented four spaces or less, say) may
    // hold a strategy it does not see, so no self-hosted strategy counts as
    // unchanged against it.
    const baseUnread = workflowFormFindings(baseText).length > 0;
    const before = new Map(workflowJobs(baseText).map((job) => [job.name, job]));
    const findings = [];
    for (const job of jobs) {
      if (jobIsHosted(job)) continue;
      const old = before.get(job.name);
      if (!old) findings.push(`self_hosted_job_added_ungated:${job.name}`);
      else if (jobIsHosted(old)) findings.push(`self_hosted_job_switched_ungated:${job.name}`);
      else {
        const was = jobTimeout(old);
        const now = jobTimeout(job);
        if (now === null || (was !== null && now > was)) findings.push(`self_hosted_timeout_raised_ungated:${job.name}`);
        // Re-review 4, m3: a new or changed strategy (a matrix) multiplies the
        // job; one admitted head would buy many self-hosted runs. Owner
        // Decision 586181ec: a strategy that only loses matrix entries runs the
        // job fewer times and passes (strategyShrinks). A change counts in
        // jobField's view or in the whole region (strategyRegion).
        // Task b5234943: also every other spelling of a strategy key and every
        // merge key (strategyRegions), a strategy that names an alias, and any
        // strategy against a base not read with certainty.
        const regions = strategyRegions(job);
        // Review of b5234943 (M1): a base not read with certainty, or a strategy naming an alias, is never
        // excused as a shrink: the line reader may have seen a matrix the base never had.
        if (baseUnread || strategyHasAlias(regions) ||
          (((jobField(job, "strategy") ?? "").trim() !== (jobField(old, "strategy") ?? "").trim() ||
          strategyRegion(job) !== strategyRegion(old) || regions !== strategyRegions(old)) &&
          !strategyShrinks(job, old))) {
          findings.push(`self_hosted_strategy_changed_ungated:${job.name}`);
        }
      }
    }
    return findings;
  }
  const gate = jobs.find((job) => job.name === GATE_JOB);
  if (!gate) return ["admission_gate_missing"];
  const findings = [];
  if (!gateJobRegistered(gate.lines)) findings.push("admission_gate_changed");
  for (const job of jobs) {
    if (job.name === GATE_JOB) continue;
    if (!jobNeeds(job).includes(GATE_JOB)) findings.push(`job_not_gated:${job.name}`);
    else if (!gateConditionHolds(jobCondition(job))) findings.push(`job_condition_not_gated:${job.name}`);
  }
  return findings;
}

async function fileAt(fetchImpl, env, repository, path, ref) {
  const body = await githubJson(fetchImpl, env,
    `/repos/${repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`, { allowMissing: true });
  if (!body) return null;
  if (typeof body.content !== "string") throw new Error(`${path}@${ref} has no inline content.`);
  return Buffer.from(body.content, "base64").toString("utf8");
}

// Task 5283e7a9: what the pull request's files are judged with is read through one reader, readAt(path, ref) ->
// text or null when the path is missing at ref. CI reads the GitHub contents API; the prepush mode reads git.
export function githubReadAt(fetchImpl, env, repository) {
  return (file, ref) => fileAt(fetchImpl, env, repository, file, ref);
}

// The one generated-file list, as bytes of the accepted gate's own checkout
// (the default branch), never PR input. Native reads exactly these bytes.
const MECHANICAL_POLICY_FILE = new URL('../../config/whimwren-mechanical-files.json', import.meta.url);
export const readMechanicalPolicyText = () => fs.readFileSync(MECHANICAL_POLICY_FILE, 'utf8');

// What CI admission publishes to Native: the list and the trusted main commit it
// belongs to. Without that commit (no Git checkout) nothing is published and
// Native keeps the list it has.
export function trustedMechanicalPolicy({ text = readMechanicalPolicyText(), git = args => spawnSync('git', args,
  { cwd: path.resolve(path.dirname(fileURLToPath(MECHANICAL_POLICY_FILE)), '..'), encoding: 'utf8' }) } = {}) {
  parseMechanicalPolicy(text);
  const head = git(['log', '-1', '--format=%H %cI', 'HEAD']);
  const match = head.status === 0 && /^([0-9a-f]{40}) (\S+)\s*$/.exec(head.stdout ?? '');
  if (!match) return null;
  return { text, sha256: createHash('sha256').update(text, 'utf8').digest('hex'), base_sha: match[1], base_committed_at: match[2] };
}

export async function mechanicalProofForPull(fetchImpl, env, repository, pr, paths) {
  const policy = parseMechanicalPolicy(readMechanicalPolicyText());
  if (repository.toLowerCase() !== policy.repository) return [];
  const trees = new Map(), entries = new Map(), blobs = new Map();
  const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
  const treeAt = ref => {
    if (!sha(ref)) return Promise.resolve(null);
    if (!trees.has(ref)) trees.set(ref, githubJson(fetchImpl, env, `/repos/${repository}/git/trees/${ref}`));
    return trees.get(ref);
  };
  const readFileEntryAt = (file, ref) => {
    const key = `${ref}:${file}`;
    if (!entries.has(key)) entries.set(key, (async () => {
      const parts = file.split('/');
      if (!parts.length || parts.some(p => !p || p === '.' || p === '..')) return null;
      let current = ref;
      for (let i = 0; i < parts.length; i += 1) {
        const tree = await treeAt(current);
        if (!tree || tree.truncated !== false || !Array.isArray(tree.tree)) return null;
        const matches = tree.tree.filter(entry => entry.path === parts[i]);
        if (matches.length !== 1 || !sha(matches[0].sha)) return null;
        const entry = matches[0];
        if (i === parts.length - 1) return entry;
        if (entry.type !== 'tree' || entry.mode !== '040000') return null;
        current = entry.sha;
      }
      return null;
    })());
    return entries.get(key);
  };
  return computeMechanicalPathsProven({ policy, changedPaths: paths,
    baseSha: pr.base.sha, headSha: pr.head.sha,
    readFileEntryAt,
    readFileAt: async (file, ref) => {
      const entry = await readFileEntryAt(file, ref);
      if (!entry || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) return null;
      if (!blobs.has(entry.sha)) blobs.set(entry.sha, githubJson(fetchImpl, env, `/repos/${repository}/git/blobs/${entry.sha}`));
      const body = await blobs.get(entry.sha);
      if (!body || body.encoding !== 'base64' || typeof body.content !== 'string' || body.content.length > 3 * 2 ** 20) return null;
      const encoded = body.content.replace(/\s/g, '');
      const bytes = Buffer.from(encoded, 'base64');
      const text = bytes.toString('utf8');
      if (bytes.length > 2 ** 21 || bytes.toString('base64') !== encoded || !Buffer.from(text, 'utf8').equals(bytes)) return null;
      return text;
    } });
}

// The base version a changed workflow is compared with. Re-review 7, MAJOR-2:
// a file renamed into .github/workflows/ from anywhere else, or copied, is a
// new workflow; only a rename between two workflow files keeps its base.
export function workflowBasePath(file) {
  if (file.status === "added" || file.status === "copied") return null;
  if (file.status === "renamed") return WORKFLOW_FILE.test(file.previous_filename ?? "") ? file.previous_filename : null;
  return file.filename;
}

// Workflow findings of a pull request: `gate` are refused outright (the gate
// guard above), `owner` need an Owner Grant on the head commit (ownerReviewFindings).
// Framework revision 15 (Decision 7bfed3c9): a control workflow has no byte
// registry here; it is a protected path, and the Owner Grant on the exact head
// covers its bytes, so it is judged like any other workflow.
async function collectWorkflowFindings(readAt, repository, files, headSha, baseSha) {
  const gate = [];
  const owner = [];
  for (const file of files) {
    if (file.status === "removed" || !WORKFLOW_FILE.test(file.filename ?? "")) continue;
    const head = await readAt(file.filename, headSha);
    if (head === null) throw new Error(`${file.filename} is missing at ${headSha}.`);
    const basePath = workflowBasePath(file);
    const base = basePath === null ? null : await readAt(basePath, baseSha);
    if(Object.hasOwn(PUBLISHER_PR_QUALIFICATION_FILES,file.filename)&&
      (!['added','modified'].includes(file.status)||
        file.status==='modified'&&basePath!==file.filename||
        !registeredPublisherPrQualificationTransition(trustedPublisherPrQualificationProfiles(),file.filename,head,base,{repository}).passed)) {
      gate.push(`workflow_gate:${file.filename}:publisher_PR_qualification_Source_not_registered`);
    }
    const actorKnown=file.filename===ACTOR_WORKFLOW||file.previous_filename===ACTOR_WORKFLOW;
    const actorSource=actorKnown&&file.filename===ACTOR_WORKFLOW&&['added','modified'].includes(file.status)&&
      (file.status==='added'||basePath===file.filename)?actorSourceTransition(file.filename,head):null;
    if(actorKnown&&!actorSource?.passed)gate.push(`workflow_gate:${file.filename}:actor_Source_FullRoles_not_registered`);
    const registeredPublisherTransition = file.filename === PRODUCTION_PUBLISHER_WORKFLOW &&
      registeredPublisherGatedSuccessor(file, head, base, trustedPublisherProfiles());
    const placement=(file.filename===PLACEMENT_WORKFLOW || file.previous_filename===PLACEMENT_WORKFLOW) &&
      (workflowIsGated(head) || base!==null && workflowIsGated(base));
    const placementSource=placement?registeredPlacementSuccessor({file,headText:head,baseText:base,
      ...trustedPlacementCatalogues()}):null;
    if(placement && !placementSource.passed)gate.push(`workflow_gate:${file.filename}:placement_Source_not_registered`);
    const ordinaryKnown=bootstrapOrdinaryKnownFile(file.filename)||bootstrapOrdinaryKnownFile(file.previous_filename);
    const ordinaryRequired=ordinaryKnown&&(workflowIsGated(head)||base!==null&&workflowIsGated(base));
    const ordinarySource=ordinaryRequired?registeredBootstrapOrdinarySuccessor({file,headText:head,baseText:base,...trustedPlacementCatalogues()}):null;
    if(ordinaryRequired&&!ordinarySource.passed)gate.push(`workflow_gate:${file.filename}:bootstrap_ordinary_Source_not_registered`);
    for (const finding of gateFindings(head, base, { registeredActorTransition:actorSource?.passed===true, registeredPublisherTransition,
      registeredPlacementTransition:placementSource?.registeredPlacementTransition===true,
      registeredBootstrapOrdinaryTransition:ordinarySource?.registeredBootstrapOrdinaryTransition===true })) {
      gate.push(`workflow_gate:${file.filename}:${finding}`);
    }
    for (const finding of ownerReviewFindings(head, base)) owner.push(`${file.filename}:${finding}`);
  }
  // A workflow the pull request deletes or renames away may be the one that
  // holds a guard (an environment, the release door): its removal is owner-reviewed too.
  for (const file of files) {
    const gone = file.status === "removed" ? file.filename : file.status === "renamed" ? file.previous_filename : null;
    if (!gone || !WORKFLOW_FILE.test(gone) || (file.status === "renamed" && WORKFLOW_FILE.test(file.filename ?? ""))) continue;
    const base = await readAt(gone, baseSha);
    if (base !== null && workflowHasEnvironment(base)) owner.push(`${gone}:environment_workflow_removed`);
  }
  return { gate, owner };
}

export async function workflowFindings(fetchImpl, env, repository, files, headSha, baseSha) {
  return collectWorkflowFindings(githubReadAt(fetchImpl, env, repository), repository, files, headSha, baseSha);
}

export async function workflowGateFindings(fetchImpl, env, repository, files, headSha, baseSha) {
  return (await workflowFindings(fetchImpl, env, repository, files, headSha, baseSha)).gate;
}

// Merge Admission v0.1 §3.3, review MAJOR-1: a broken policy file on the
// default branch judges every pull request as frozen. A pull request that
// changes the file is refused outright, as the workflow guard refuses a
// workflow, when its head's file would not load or when it removes the file.
// The head's file is checked with the default branch's loadPolicy, so a new
// schema is a two-step change: first a loader that accepts it, then the file.
export async function policyFileFindings(fetchImpl, env, repository, files, headSha) {
  return policyFindingsAt(githubReadAt(fetchImpl, env, repository), files, headSha);
}

async function policyFindingsAt(readAt, files, headSha) {
  const findings = [];
  for (const file of files) {
    if (file.filename !== POLICY_PATH && file.previous_filename !== POLICY_PATH) continue;
    // A copy of the file elsewhere leaves it as it is.
    if (file.status === "copied" && file.filename !== POLICY_PATH) continue;
    if (file.status === "removed" || file.filename !== POLICY_PATH) {
      findings.push(`policy_file_removed:${POLICY_PATH}`);
      continue;
    }
    const text = await readAt(POLICY_PATH, headSha);
    const { errors } = text === null ? { errors: ["missing at the head"] } : loadPolicy(text);
    if (errors.length) findings.push(`policy_file_invalid:${errors[0]}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ""}`);
  }
  return findings;
}

// Task 5283e7a9 (PLAN-5283e7a9-prepush-admission-gate-20261211 §2.2): everything admission decides from the pull
// request's files alone, for CI (evaluateCore) and the push entry's prepush mode alike. `gate` refuses (workflow
// and policy file findings), `owner` are workflow review hints, `truncated` is a file list shorter than the pull
// request's changed_files (GitHub's files endpoint stops at PULL_FILES_LIMIT entries). Reads go in CI's order:
// every workflow, then the policy file.
export async function prFileFindings({ readAt, repository, files, headSha, baseSha, changedFiles }) {
  const workflow = await collectWorkflowFindings(readAt, repository, files, headSha, baseSha);
  const gate = [...workflow.gate, ...await policyFindingsAt(readAt, files, headSha)];
  return { gate, owner: workflow.owner, truncated: Number.isInteger(changedFiles) && files.length < changedFiles };
}

// git status letters as GitHub's pull request files report them.
const GIT_FILE_STATUS = { A: "added", M: "modified", D: "removed", R: "renamed", C: "copied", T: "changed" };
function gitText(gitDir, args) {
  const result = spawnSync("git", ["-C", gitDir, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.error) throw new Error(`git ${args[0]} could not start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} exited ${result.status}: ${String(result.stderr).trim()}`);
  return result.stdout;
}

// The files a pull request from head into base lists: a three-dot comparison from their merge-base, as
// /pulls/N/files is; a rename keeps its previous_filename for workflowBasePath.
export function gitChangedFiles(gitDir, base, head) {
  const mergeBase = gitText(gitDir, ["merge-base", base, head]).trim();
  const fields = gitText(gitDir, ["-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-relative", "-M", "--name-status", "-z", mergeBase, head]).split("\0");
  if (fields.at(-1) === "") fields.pop();
  const files = [];
  for (let i = 0; i < fields.length;) {
    const letter = fields[i++].charAt(0);
    const status = GIT_FILE_STATUS[letter];
    if (!status) throw new Error(`git diff reported an unknown status ${letter}.`);
    if (letter === "R" || letter === "C") {
      const previous = fields[i++];
      files.push({ filename: fields[i++], status, previous_filename: previous });
    } else files.push({ filename: fields[i++], status });
  }
  return files;
}

// The git reader of the prepush mode: a path that is no blob at ref is missing (null), as a contents 404 is.
export function gitReadAt(gitDir) {
  return async (file, ref) => {
    const result = spawnSync("git", ["-C", gitDir, "cat-file", "blob", `${ref}:${file}`], { encoding: "buffer", maxBuffer: 1 << 28 });
    if (result.error) throw new Error(`git cat-file could not start: ${result.error.message}`);
    return result.status === 0 ? result.stdout.toString("utf8") : null;
  };
}

// --mode prepush (task 5283e7a9): the push entry runs this in a checkout of the remote main tip, so the code and
// the registries are the ones admission will use, and judges the pushed head's files offline: no network, no
// token. Exit 0: no finding; 1: findings, one "准入预判红：<finding>" line each, all at once; 3: it could not judge.
const PREPUSH_ERROR_EXIT = 3;
export async function prepush(argv) {
  const value = (name) => { const i = argv.indexOf(name); return i >= 0 && typeof argv[i + 1] === "string" && !argv[i + 1].startsWith("--") ? argv[i + 1] : null; };
  try {
    const gitDir = value("--git-dir"), base = value("--base"), head = value("--head"), repository = value("--repository");
    if (!gitDir || !base || !head || !repository) {
      throw new Error("usage: whimwren-work-admission.mjs --mode prepush --git-dir <worktree> --base <main sha> --head <sha> --repository <owner/name>");
    }
    const [baseSha, headSha] = [base, head].map((ref) => gitText(gitDir, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim());
    const all = gitChangedFiles(gitDir, baseSha, headSha);
    // What CI sees: the files endpoint's first PULL_FILES_LIMIT entries of the pull request's changed_files.
    const result = await prFileFindings({ readAt: gitReadAt(gitDir), repository, files: all.slice(0, PULL_FILES_LIMIT),
      headSha, baseSha, changedFiles: all.length });
    const size = prSizeFinding(all, all.length);
    const findings = [...result.gate, ...(size ? [size] : []), ...(result.truncated ? [`changed_files_truncated:${all.length}`] : [])];
    for (const finding of findings) console.log(`准入预判红：${finding}`);
    if (findings.length) return 1;
    console.log(`准入预判：无发现（${all.length} 个改动文件，main ${baseSha.slice(0, 12)} 的准入代码）`);
    return 0;
  } catch (error) {
    console.error(`准入预判跑不成：${error instanceof Error ? error.message : String(error)}`);
    return PREPUSH_ERROR_EXIT;
  }
}

// ---------------------------------------------------------------------------
// Owner review (re-review 7, MAJOR-3; re-review 8, Owner Decision f2bf949a).
// The main ruleset requires no approving review, so whatever the admission
// check admits can be merged by an Agent, and a merged change to the code that
// guards production applies to every later run: it could drop the release
// door's grant step, read the whimwren-release or whimwren-admission environment's
// secrets, point admission at another server or give a self-hosted workflow a
// schedule. A pull request that changes any PROTECTED_PATHS entry is admitted
// only with an Owner Grant of repo.protected_change on its exact head commit
// (OwnerCredential §6.3), asked of Whimwren's admission door with the admission
// Binding. Always enforced (until Merge Admission step 6 the Owner's switch
// WHIMWREN_OWNER_REVIEW_ENFORCE could reduce it to a notice).
// Re-review 8, MAJOR-1/2: the decision is by path only. Reading a workflow's
// environments, secrets and triggers line by line missed YAML escapes,
// explicit keys and aliases, and the admission job's own tests ran with its
// keys; ownerReviewFindings now only adds hints to the summary.
//
// Not covered, and written down (WorkClaimAdmission §4.7): code outside these
// paths that a job with secrets imports or builds (the Worker source), the
// repository-level secrets and hosted minutes (any branch can add an on: push
// workflow), and anyone holding the repository's admin rights.

export const OWNER_REVIEW_ACTION = "repo.protected_change";
export const PR_SIZE_EXCEPTION_ACTION = "repo.pr_size_exception";
export const INDEPENDENT_REVIEW_WAIVER_ACTION = "repo.independent_review_waiver";
export const OWNER_REVIEW_RPC = "whimwren_owner_grant_admission_door_v1";
// The protected paths: the merge admission policy's CORE_PROTECTED_PATHS
// (merge-admission-policy.mjs) and the policy file itself. The policy can add
// more (effectiveProtectedPaths), never remove any; the name stays for the
// references to it.
export const PROTECTED_PATHS = Object.freeze(effectiveProtectedPaths(null));

export function protectedPathFindings(paths, protectedPaths = effectiveProtectedPaths(null)) {
  const patterns = protectedPaths.map((pattern) => [pattern, globToRegExp(pattern)]);
  const findings = [];
  for (const changed of paths) {
    const hit = patterns.find(([, regex]) => regex.test(changed));
    if (hit) findings.push(`protected_path:${changed}`);
  }
  return findings;
}

// A YAML comment starts at a # that follows whitespace (or starts the line)
// outside quotes.
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function codeLines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").split("\n").map(stripComment);
}

// Any environment key, quoted or not, block or flow; or an anchor merge,
// which could carry one.
export function workflowHasEnvironment(text) {
  return codeLines(text).some((line) => /["']?\benvironment\b["']?\s*:/.test(line) || /<<\s*:/.test(line));
}

// The secrets a workflow names; "*" when it reads them by a computed name,
// passes them all on, or serializes them.
export function workflowSecrets(text) {
  const names = new Set();
  for (const line of codeLines(text)) {
    for (const match of line.matchAll(/\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(match[1]);
    if (/\bsecrets\s*\[|toJSON\s*\(\s*secrets\s*\)|secrets\s*:\s*inherit|\bsecrets\s*[),}]/.test(line)) names.add("*");
  }
  names.delete("GITHUB_TOKEN");
  return names;
}

// The top-level `on:` block (or `true:`, the same key in YAML 1.1), comments
// and blank lines dropped.
export function workflowTriggers(text) {
  const lines = codeLines(text);
  const start = lines.findIndex((line) => /^["']?(on|true)["']?\s*:/.test(line));
  if (start < 0) return "";
  const block = [lines[start].trim()];
  for (let i = start + 1; i < lines.length && !/^\S/.test(lines[i]); i += 1) {
    if (lines[i].trim()) block.push(lines[i].trimEnd());
  }
  return block.join("\n");
}

// 暂存分支按名字逐个列出：whimwren-train/staging.tmp、whimwren-train/staging-other 一概不在这里。
const TRUSTED_PUSH_BRANCHES = new Set(["main", "whimwren-train/staging", "whimwren-train/staging-hosted"]);
// 丁′ (Decision 3ba39ac0): the trigger block is exactly a push to main and/or the train's staging refs (whimwren-train/staging,
// and whimwren-train/staging-hosted, where the train beat pushes S when no node runner is online: PLAN-s6v3-ding-followup-20261130
// 第 2 条); such a workflow never runs on a pull request. Any other spelling reads as "not only these pushes".
export const workflowRunsOnlyOnTrustedPushes = (text) => triggersArePushToTrustedBranches(workflowTriggers(text));
function triggersArePushToTrustedBranches(triggers) {
  const lines = triggers.split("\n");
  if (lines.length < 3 || lines[0] !== "on:" || lines[1] !== "  push:") return false;
  // 任务 812e332f：branches 之后只许零个或恰好一个收窄型过滤（paths / paths-ignore），后跟至少一条安全字符集的 glob；
  // 在 push 触发下它只会让触发变少，不会让 PR 头的代码运行，也不扩大分支范围。
  if (lines.length > 3) {
    if (!/^    paths(-ignore)?:$/.test(lines[3]) || lines.length < 5) return false;
    if (!lines.slice(4).every((line) => /^      - '[A-Za-z0-9._/*-]+'$/.test(line))) return false;
  }
  const list = /^    branches: \[([a-z0-9/_-]+(?:, [a-z0-9/_-]+)*)\]$/.exec(lines[2]);
  const branches = list ? list[1].split(", ") : [];
  return branches.length > 0 && new Set(branches).size === branches.length && branches.every((branch) => TRUSTED_PUSH_BRANCHES.has(branch));
}

const PR_ONLY_TRIGGERS = /^(on|true)\s*:\s*(\[\s*)?(pull_request|workflow_dispatch)(\s*,\s*(pull_request|workflow_dispatch))*(\s*\])?\s*$/;
function triggersArePrOnly(triggers) {
  const [first, ...rest] = triggers.split("\n");
  if (PR_ONLY_TRIGGERS.test(first.replace(/["']/g, ""))) return rest.length === 0;
  if (!/^["']?(on|true)["']?\s*:\s*$/.test(first)) return false;
  const keys = rest.filter((line) => /^  \S/.test(line)).map((line) => line.trim().replace(/["']/g, "").replace(/:.*$/, ""));
  return keys.length > 0 && keys.every((key) => key === "pull_request" || key === "workflow_dispatch");
}

// Findings for one workflow that need the Owner; baseText is null for a new one.
export function ownerReviewFindings(headText, baseText) {
  const findings = [];
  if (workflowHasEnvironment(headText) || (baseText !== null && workflowHasEnvironment(baseText))) {
    findings.push("environment_workflow_changed");
  }
  const before = baseText === null ? new Set() : workflowSecrets(baseText);
  const added = [...workflowSecrets(headText)].filter((name) => !before.has(name)).sort();
  for (const name of added) findings.push(`secret_added:${name}`);
  if (workflowJobs(headText).some((job) => !jobIsHosted(job))) {
    const triggers = workflowTriggers(headText);
    if (baseText === null ? !triggersArePrOnly(triggers) : triggers !== workflowTriggers(baseText)) {
      findings.push("self_hosted_triggers_changed");
    }
  }
  return findings;
}

// Task 2b2359da: the door can exceed the anon role's 3 s statement timeout (500, code 57014) on a fresh database connection.
// A cancelled call rolls back as a whole and the door is idempotent (it reuses the pending request and replays a grant use),
// so a passing fault is retried like every call of WHIMWREN_RETRY_CALLS (Task 6c49037d: 57014 is a 500, in the set).
export async function ownerReviewDoor(fetchImpl, env, repository, headSha, workspace, note, { sleep = sleepMs, action = OWNER_REVIEW_ACTION } = {}) {
  const resource = `repo:${repository}/${headSha}`;
  const response = await whimwrenRpc(fetchImpl, env, workspace, OWNER_REVIEW_RPC,
    { action, resources: [resource], ...(note ? { note } : {}) }, { sleep });
  const { body, detail } = response;
  if (response.status === 404 && body && body.code === "PGRST202") return { kind: "rpc_unavailable", detail, resource };
  // Re-review 9, MINOR-4: a server or gateway error says nothing about the
  // pull request; the hourly re-verification must not turn a check red for it.
  if (response.status >= 500 || response.status === 429) return { kind: "transient", detail, resource };
  if (response.status !== 200 || !body || body.status !== "ok") return { kind: "refused", detail, resource };
  const request = body.owner_request;
  const confirmUrl = request && typeof request.confirm_path === "string"
    ? (env.WHIMWREN_CONFIRM_ORIGIN || DEFAULT_CONFIRM_ORIGIN).replace(/\/$/, "") + request.confirm_path : null;
  return { kind: body.admitted === true ? "granted" : "pending", resource, grant: body.grant ?? null, confirm_url: confirmUrl };
}
const DEFAULT_CONFIRM_ORIGIN = "https://whimwren.com";

function admissionAppConfigured(env) {
  return Boolean(String(env.WHIMWREN_ADMISSION_APP_ID ?? "").trim()
    && String(env.WHIMWREN_ADMISSION_APP_PRIVATE_KEY ?? "").trim());
}
const CONTEXT_READ_TOKEN_MISSING = "WHIMWREN_CONTEXT_READ_TOKEN is not set; admission cannot be verified.";
const ADMISSION_APP_NOT_CONFIGURED = "the whimwren-admission App is not configured (WHIMWREN_ADMISSION_APP_ID / WHIMWREN_ADMISSION_APP_PRIVATE_KEY)";

// ---------------------------------------------------------------------------
// Whimwren database RPC (PostgREST, publishable key, Binding token hash).

export function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function describe(status, body, text, headers) {
  const parts = [];
  if (body && typeof body === "object") {
    const fields = ["code", "message", "details", "hint"].map((k) => (body[k] ? `${k}=${body[k]}` : null)).filter(Boolean);
    if (fields.length) parts.push(fields.join(" "));
  } else if (text) {
    parts.push(text.replace(/\s+/g, " ").slice(0, 300));
  }
  const diag = ["server", "cf-ray", "www-authenticate", "content-type"]
    .map((k) => (headers && typeof headers.get === "function" && headers.get(k) ? `${k}=${headers.get(k)}` : null))
    .filter(Boolean)
    .join(" ");
  if (diag) parts.push(`[${diag}]`);
  return `${status}${parts.length ? `: ${parts.join(" ")}` : ""}`;
}

// Returns one of:
//   { kind: "verdict", verdict, reasons, payload }
//   { kind: "rpc_unavailable", detail }   the function is not deployed (PGRST202)
//   { kind: "refused", detail }           the database refused the Binding or input
// and throws on transport failures or unexpected answers.
export async function verifyClaim(fetchImpl, env, args, workspace) {
  const response = await whimwrenRpc(fetchImpl, env, workspace, VERIFY_RPC, args);
  const { body, detail } = response;
  if (response.status === 404 && body && body.code === "PGRST202") return { kind: "rpc_unavailable", detail };
  if (response.status === 401 || response.status === 403 || (response.status === 400 && body && typeof body.code === "string")) {
    return { kind: "refused", detail };
  }
  if (response.status !== 200 || !body || typeof body !== "object") {
    throw new Error(`Whimwren ${VERIFY_RPC} returned ${detail}`);
  }
  if (body.status === "rejected") return { kind: "refused", detail: `${response.status}: error_code=${body.error_code ?? "unknown"}` };
  if (body.verdict !== "ADMITTED" && body.verdict !== "REJECTED") throw new Error(`Whimwren ${VERIFY_RPC} returned no verdict (${detail}).`);
  return { kind: "verdict", verdict: body.verdict, reasons: Array.isArray(body.reasons) ? body.reasons : [], payload: body };
}

// ---------------------------------------------------------------------------
// Evaluation.

// enforced is always true since Merge Admission step 6; it stays in the
// outcome for the `enforced` output of the registered admission-gate job.
function emptyOutcome(eventName) {
  return {
    mode: null, event: eventName, admitted: false, enforced: true, verdict: null, reasons: [], notices: [],
    claim_id: null, scope: null, task_id: null, claim_binding: null, head_sha: null, base_sha: null, pr_ref: null, changed_paths: [],
    applicable_workflows: [], error: null, admission_mode: null,
  };
}

async function summarizeWorkflows(fetchImpl, env, repository, headSha, changedPaths, workspace, outcome) {
  const triggers = readWorkflowTriggers(workspace);
  let runsByPath = new Map();
  try {
    const runs = await githubPaged(fetchImpl, env, `/repos/${repository}/actions/runs?head_sha=${headSha}&event=pull_request`, "workflow_runs");
    runsByPath = new Map(runs.map((run) => [run.path, run]));
  } catch (error) {
    outcome.reasons.push(`workflow runs unavailable: ${error.message}`);
  }
  outcome.applicable_workflows = triggers.map((workflow) => {
    const decision = workflowApplies(workflow.pull_request, changedPaths);
    const run = runsByPath.get(`.github/workflows/${workflow.file}`);
    return {
      file: workflow.file,
      name: workflow.name ?? workflow.file,
      applies: decision.applies,
      reason: decision.reason,
      run_status: run ? run.status : null,
      run_conclusion: run ? run.conclusion : null,
    };
  });
}

// Re-review 7, MAJOR-3: a pull request with owner-review findings needs an
// Owner Grant on its head commit; anything short of a grant rejects it.
// Path names come from the pull request: only plain characters reach the
// summary, the Owner's note and the check (re-review 10 MINOR-1, re-review 11 NIT).
export function plainFinding(finding) {
  return String(finding).replace(/[^A-Za-z0-9._/*:()=,> -]/g, "?").slice(0, 160);
}

// ---------------------------------------------------------------------------
// Independent review gate (task 22c5a0ff, batch 2; proposal v2 §3-§5).
// Batch 1 (server) attaches independent_review to the default verify payload:
// { gate, effective_gate, version, default, verdict, reviewer_label,
//   receipt_seq, reviewed_head (sha7 or null) } with verdict one of
// passed/conditional_pass/failed/stale/required/unverifiable. The server went
// first, so the field should always be there; a missing or malformed field
// (or an unknown gate) is unverifiable and fails closed, never a silent pass.
// effective_gate wins over gate (the server lowers enforce to warn while
// independent review is switched off account-wide, and for the 48h grace).
// gate off: silent. warn: a blocking verdict is a notice only. enforce (or an
// unknown gate): a blocking verdict rejects unless the Owner waives this
// exact head through the door (repo.independent_review_waiver, never carried).
const REVIEW_GATES = new Set(["off", "warn", "enforce"]);
const REVIEW_VERDICTS = new Set(["passed", "conditional_pass", "failed", "stale", "required", "unverifiable"]);
export function independentReviewState(field, headSha) {
  const f = field && typeof field === "object" && !Array.isArray(field) ? field : null;
  const gateRaw = f ? (f.effective_gate ?? f.gate) : null;
  const gate = REVIEW_GATES.has(gateRaw) ? gateRaw : null;
  let verdict = f && REVIEW_VERDICTS.has(f.verdict) ? f.verdict : "unverifiable";
  if (!f || gate === null) verdict = "unverifiable";
  const reviewed = f && typeof f.reviewed_head === "string" && /^[0-9a-f]{7}$/.test(f.reviewed_head)
    ? f.reviewed_head : null;
  if (verdict === "stale" && !reviewed) verdict = "unverifiable";
  const label = f && typeof f.reviewer_label === "string" && f.reviewer_label.trim()
    ? plainFinding(f.reviewer_label.trim()) : null;
  const reason = verdict === "required" ? "independent_review_required"
    : verdict === "failed" ? "independent_review_failed"
    : verdict === "stale" ? `independent_review_stale_head:reviewed=${reviewed} head=${String(headSha ?? "").slice(0, 7)}`
    : verdict === "unverifiable" ? "independent_review_unverifiable" : null;
  return { gate, verdict, reviewer_label: label,
    receipt_seq: f && Number.isSafeInteger(f.receipt_seq) ? f.receipt_seq : null,
    reviewed_head: reviewed, reason, blocking: reason !== null };
}

// Mechanical exemption, narrowed (proposal §3.1, claim-brief gate 4): only a
// pull request whose every change modifies an existing file inside the base
// mechanical_paths list is exempt. mechanical_paths_proven (computed above
// from the trusted base list) already proves the file exists as a blob with
// the same mode at base and head; the status check here excludes added,
// removed, renamed and copied files, the config itself never exempts, and a
// truncated file list never exempts. Marker paths are not mechanical_paths,
// so a marker-only change still needs review.
export const MECHANICAL_POLICY_PATH = "config/whimwren-mechanical-files.json";
export function mechanicalReviewExempt({ files, proven, truncated = false, policyText = null } = {}) {
  if (truncated || !Array.isArray(files) || files.length === 0 || !Array.isArray(proven)) return false;
  let policy;
  try { policy = parseMechanicalPolicy(policyText ?? readMechanicalPolicyText()); } catch { return false; }
  const provenSet = new Set(proven);
  const matches = (name) => policy.mechanical_paths.some((pattern) => name === pattern
    || (pattern.endsWith("/**") && name.startsWith(pattern.slice(0, -2)) && name.length > pattern.length - 2));
  return files.every((file) => file && file.status === "modified" && typeof file.filename === "string"
    && !file.previous_filename && file.filename !== MECHANICAL_POLICY_PATH
    && provenSet.has(file.filename) && matches(file.filename));
}

// Carry-over for a stale receipt (proposal §4.2, claim-brief gate 4/7):
// verified here, with the local git history, never taken on trust. The
// reviewed sha7 must resolve to exactly one commit, be an ancestor of the
// head, and reach the head along its first-parent chain through at most 3
// two-parent merge commits and nothing else; the pull request's tree-level diff (path, mode and blob,
// from git diff --raw --no-renames, so renames read as delete+add) against
// its merge base with the base branch tip must be identical before and
// after those merges, which is
// what a crafted merge mixing author changes into a merge commit breaks.
// The 14-day cap is measured from the reviewed commit's time: the payload
// carries no receipt time, and a receipt can only be submitted after the
// commit exists, so commit age overstates receipt age (the stricter side);
// a future-dated reviewed commit does not carry either. Any git failure,
// unknown object or doubt means no carry, never a crash.
export const REVIEW_CARRY_MAX_MERGES = 3;
export const REVIEW_CARRY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export function reviewCarryOver({ reviewed, head, baseTip, workspace, git = null, now = Date.now() } = {}) {
  const no = (detail) => ({ ok: false, detail });
  if (!/^[0-9a-f]{7}$/.test(reviewed ?? "") || !/^[0-9a-f]{40}$/.test(head ?? "") || !/^[0-9a-f]{40}$/.test(baseTip ?? ""))
    return no("bad sha");
  const run = git ?? ((args) => spawnSync("git", ["-C", workspace ?? ".", ...args],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }));
  const out = (args) => {
    try {
      const result = run(args);
      return result && result.status === 0 && typeof result.stdout === "string" ? result.stdout : null;
    } catch { return null; }
  };
  const disambiguated = out(["rev-parse", `--disambiguate=${reviewed}`]);
  if (disambiguated === null) return no("git unavailable or the reviewed head is unknown locally");
  const commits = disambiguated.split(/\s+/).filter(Boolean)
    .filter((id) => (out(["cat-file", "-t", id]) ?? "").trim() === "commit");
  if (commits.length !== 1 || !commits[0].startsWith(reviewed)) return no("the reviewed sha7 is not one unique commit");
  const reviewedFull = commits[0];
  for (const sha of [head, baseTip]) {
    if ((out(["rev-parse", "--verify", "-q", `${sha}^{commit}`]) ?? "").trim() !== sha)
      return no("the head or base tip is unknown locally");
  }
  try {
    if (run(["merge-base", "--is-ancestor", reviewedFull, head]).status !== 0)
      return no("the reviewed head is not an ancestor of the head");
  } catch { return no("git unavailable"); }
  // The first-parent chain is the pull request's own line: the commits a
  // merge of main brings in sit on the second parent, not on this chain.
  const range = out(["rev-list", "--first-parent", "--reverse", `${reviewedFull}..${head}`]);
  if (range === null) return no("the reviewed..head range could not be read");
  const steps = range.split(/\s+/).filter(Boolean);
  if (steps.length < 1 || steps.length > REVIEW_CARRY_MAX_MERGES)
    return no(`${steps.length} first-parent commits since the reviewed head (carry allows at most ${REVIEW_CARRY_MAX_MERGES} merges)`);
  for (const [index, step] of steps.entries()) {
    const parents = out(["rev-list", "--parents", "-n", "1", step]);
    const list = parents ? parents.trim().split(/\s+/) : [];
    if (list.length !== 3)
      return no("a non-merge (or octopus) commit sits between the reviewed head and the head");
    if (index === 0 && list[1] !== reviewedFull)
      return no("the reviewed head is not on the head's first-parent chain");
  }
  const mergeBase = (sha) => {
    const value = (out(["merge-base", baseTip, sha]) ?? "").trim();
    return /^[0-9a-f]{40}$/.test(value) ? value : null;
  };
  const baseReviewed = mergeBase(reviewedFull);
  const baseHead = mergeBase(head);
  if (!baseReviewed || !baseHead) return no("no merge base with the base branch");
  const rawDiff = (from, to) => {
    const raw = out(["diff", "--raw", "-z", "--no-renames", "--no-abbrev", from, to]);
    if (raw === null) return null;
    const parts = raw.split("\0").filter((part) => part !== "");
    if (parts.length % 2 !== 0) return null;
    const records = new Set();
    for (let i = 0; i < parts.length; i += 2) records.add(`${parts[i]}\0${parts[i + 1]}`);
    return records;
  };
  const before = rawDiff(baseReviewed, reviewedFull);
  const after = rawDiff(baseHead, head);
  if (!before || !after || before.size !== after.size || ![...before].every((record) => after.has(record)))
    return no("the pull request diff is not tree-equivalent to the reviewed diff");
  const committedAt = Number((out(["log", "-1", "--format=%ct", reviewedFull]) ?? "").trim());
  if (!Number.isSafeInteger(committedAt) || committedAt <= 0) return no("the reviewed commit time could not be read");
  const age = now - committedAt * 1000;
  if (age < -3_600_000 || age > REVIEW_CARRY_MAX_AGE_MS)
    return no("the reviewed commit is older than 14 days (or future-dated)");
  return { ok: true, reviewed: reviewedFull, merges: steps.length,
    detail: `${steps.length} merge commit(s), tree-equivalent diff` };
}

// Merge Admission v0.1: asked whenever the rules say owner_grant: required.
// In frozen a pull request outside the protected layer is asked too (the
// frozen item names its layer in the Owner's note), and no approval is
// carried over, so every head needs its own grant. Task 22c5a0ff batch 2:
// each trigger is asked separately under its own action (protected / size /
// review waiver / frozen), so a grant for one never covers another; only
// the protected item may carry an earlier head's approval over a merge of
// the base branch, size and review are bound to the exact head.
async function ownerReview(fetchImpl, env, repository, pr, workspace, items, outcome, tipCompare,
  { protectedPaths } = {}) {
  const baseTip = tipCompare ? tipCompare.tip : null;
  const headSha = pr.head.sha;
  const results = {};
  for (const item of items) {
    const findings = item.findings;
    const summary = findings.slice(0, 10).map(plainFinding).join(", ")
      + (findings.length > 10 ? `, and ${findings.length - 10} more` : "");
    let result = null;
    // Owner Decision a0d93cd0: the base branch merged into an approved head.
    let source = null;
    if (item.carryOver) {
      try {
        source = await carriedApprovalSource(fetchImpl, env, repository, headSha, tipCompare, protectedPaths);
      } catch (error) {
        outcome.notices.push(`owner_review_carry_over_unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (source) {
      const carryNote = `${outcome.pr_ref ?? repository} @ ${source.slice(0, 12)}: earlier head of this pull request; its approval would carry over to ${headSha.slice(0, 12)}, which only merged ${pr.base.ref} into it`.slice(0, 2000);
      let carried;
      try {
        carried = await ownerReviewDoor(fetchImpl, env, repository, source, workspace, carryNote, { action: item.action });
      } catch (error) {
        carried = { kind: "transient", detail: error instanceof Error ? error.message : String(error) };
      }
      if (carried.kind === "granted" || carried.kind === "transient") {
        result = { kind: carried.kind, resource: carried.resource ?? null, confirm_url: null,
          grant_id: carried.grant && carried.grant.grant_id ? carried.grant.grant_id : null, carried_from: source };
        if (carried.kind === "granted") {
          outcome.notices.push(`owner_review_carried:${result.grant_id} from ${source} (${summary})`);
        } else {
          outcome.reasons.push(`owner_review_unavailable:transient (${summary}; ${carried.detail})`);
        }
      } else {
        outcome.notices.push(`owner_review_not_carried: ${source} is not admitted by a live Owner Grant (${carried.kind})`);
      }
    }
    if (!result) {
      // Re-review 8, MINOR-3; re-review 9, MAJOR-2: the request tells the Owner
      // which pull request and which changes it is for, with the compare link of
      // the pushed commits (the confirmation page marks this note as written by
      // the admission check, not by an Agent).
      // Re-review 10, MINOR-1: path names come from the pull request, so they are
      // reduced to plain characters and only counted beyond the first ten; the
      // compare link is the record of what changed.
      const listed = findings.slice(0, 10)
        .map((finding) => finding.replace(/^protected_path:/, "").replace(/[^A-Za-z0-9._/*-]/g, "?").slice(0, 120)).join(", ");
      // Re-review 11, NIT: compared with the tip the pull request must contain.
      const compare = `https://github.com/${repository}/compare/${baseTip ?? pr.base.sha}...${headSha}`;
      const note = (item.kind === "frozen"
        ? `${outcome.pr_ref ?? repository} @ ${headSha.slice(0, 12)}: merge admission is frozen, so this ${item.frozenLayer}-layer change of ${outcome.changed_paths.length} path(s) needs an Owner Grant too, see ${compare}`
        : item.kind === "size"
          ? `${outcome.pr_ref ?? repository} @ ${headSha.slice(0, 12)}: large pull request (${summary}), see ${compare}; approve this exact head as the size exception, or it must be split`
          : item.kind === "review"
            ? `${outcome.pr_ref ?? repository} @ ${headSha.slice(0, 12)}: independent review waiver for this exact head (${summary}), see ${compare}; approve only if this head may merge without a passing independent review receipt`
            : `${outcome.pr_ref ?? repository} @ ${headSha.slice(0, 12)}: ${findings.length} protected path(s) changed, see ${compare} (${listed}${findings.length > 10 ? `, and ${findings.length - 10} more` : ""})`).slice(0, 2000);
      let door;
      try {
        door = await ownerReviewDoor(fetchImpl, env, repository, headSha, workspace, note, { action: item.action });
      } catch (error) {
        door = { kind: "transient", detail: error instanceof Error ? error.message : String(error) };
      }
      result = { kind: door.kind, resource: door.resource ?? null, confirm_url: door.confirm_url ?? null,
        grant_id: door.grant && door.grant.grant_id ? door.grant.grant_id : null };
      if (door.kind === "granted") {
        outcome.notices.push(item.kind === "review"
          ? `independent_review_waived_by_owner:${result.grant_id} (${summary})`
          : `owner_review_granted:${result.grant_id} (${summary})`);
      } else if (item.kind === "review") {
        // The code stays prefix-matchable (guidance, re-judge): code, space, detail.
        outcome.reasons.push(door.kind === "pending"
          ? `${item.reason} (ask the Owner to approve ${door.confirm_url ?? "the pending request"} as the independent review waiver for this exact head)`
          : `${item.reason} (independent review waiver door unavailable:${door.kind} (${door.detail}))`);
      } else {
        outcome.reasons.push(door.kind === "pending"
          ? `owner_review_required (${summary}); ask the Owner to approve ${door.confirm_url ?? "the pending request"}`
          : `owner_review_unavailable:${door.kind} (${summary}; ${door.detail})`);
      }
    }
    results[item.kind] = result;
  }
  const list = items.map((item) => results[item.kind]);
  const kind = list.some((result) => result.kind === "transient") ? "transient"
    : list.every((result) => result.kind === "granted") ? "granted"
    : (list.find((result) => result.kind !== "granted")?.kind ?? "granted");
  outcome.owner_review = { kind, resource: list[0]?.resource ?? null,
    confirm_url: list.find((result) => result.confirm_url)?.confirm_url ?? null,
    grant_id: list.find((result) => result.grant_id)?.grant_id ?? null,
    ...(list[0]?.carried_from ? { carried_from: list[0].carried_from } : {}),
    ...(items.length > 1 ? { items: results } : {}) };
  if (kind !== "granted") outcome.verdict = "REJECTED";
}

// Re-review 9 MAJOR-1, re-review 10 MAJOR-1/2 (Owner Decision 5a3b4935): a
// pull request's file list is relative to a merge base that stays put while
// main moves on, so a branch could carry a change to a protected path that
// cancels out against an older main and comes back once main has moved, and a
// grant on its head would keep admitting it. Two rules close this:
//   - the protected paths are read from the pull request's files and from
//     the compare of the base branch's current tip with the head (whose merge
//     base moves with main), and
//   - a pull request with protected paths must contain that tip (the head is
//     ahead of it, or is it), so merging it yields exactly the head the Owner
//     approved. When main moves, the next evaluation (a push to main runs the
//     re-verification) refuses it until main is merged in: a new head, a new
//     grant.
export const BASE_COMPARE_LIMIT = 300;
export async function baseTipCompare(fetchImpl, env, repository, pr) {
  const branch = await githubJson(fetchImpl, env, `/repos/${repository}/branches/${encodeURIComponent(pr.base.ref)}`);
  const tip = branch && branch.commit && branch.commit.sha;
  if (typeof tip !== "string" || !/^[0-9a-f]{40}$/.test(tip)) throw new Error(`the tip of ${pr.base.ref} could not be read`);
  if (tip === pr.head.sha) return { tip, upToDate: true, paths: [], truncated: false };
  const body = await githubJson(fetchImpl, env, `/repos/${repository}/compare/${tip}...${pr.head.sha}`);
  const files = body && Array.isArray(body.files) ? body.files : [];
  const paths = new Set();
  for (const file of files) {
    if (typeof file.filename === "string") paths.add(file.filename);
    if (typeof file.previous_filename === "string") paths.add(file.previous_filename);
  }
  return {
    tip,
    upToDate: Boolean(body) && (body.status === "ahead" || body.status === "identical"),
    paths: [...paths].sort(),
    truncated: !body || !Array.isArray(body.files) || files.length >= BASE_COMPARE_LIMIT,
  };
}

// The train front brought up to date with main (Owner Decisions 9e2511fe item 3
// and 78a3052f item 2; resident DESIGN §80; migration 20261116090000). One fact
// links the two halves: the whimwren-admission App's check whimwren-main-merge on
// the new head, which scripts/ci/whimwren-train-bring-up.mjs posts only after
// its own update-branch of the PR (expected head = the authorized head) made a
// GitHub merge commit whose parents are exactly [authorized head, main]. Nobody
// else holds that App's key (whimwren-admission environment, main only). Kept in
// this file: a new imported file would widen the pinned Source closure.
export const MAIN_MERGE_CHECK = "whimwren-main-merge";
// B7 第 3 步：只认新名 whimwren-main-merge。
export const MAIN_MERGE_CHECK_NAMES = Object.freeze([MAIN_MERGE_CHECK]);
export function mainMergeExternalId({ pr, from, main }) {
  if (!Number.isSafeInteger(pr) || pr < 1 || !/^[0-9a-f]{40}$/.test(from ?? "") || !/^[0-9a-f]{40}$/.test(main ?? ""))
    throw new Error("main merge attestation subject invalid");
  return `main-merge:1:${pr}:${from}:${main}`;
}
export function parseMainMergeExternalId(value) {
  const m = /^main-merge:1:([1-9][0-9]{0,9}):([0-9a-f]{40}):([0-9a-f]{40})$/.exec(String(value ?? ""));
  return m ? { pr: Number(m[1]), from: m[2], main: m[3] } : null;
}

// The authorized head this head only merged main into, { from, main }, or null
// whenever anything is missing or different (the holder's own authorize_head is
// then needed, as before): the newest successful main-merge check of
// the whimwren-admission App on this head names this PR, the head's parents are
// exactly [from, main], and main (tip) still contains main.
export async function mainMergeSource(fetchImpl, env, repository, prNumber, headSha, tip, { proof = false } = {}) {
  if (!/^[0-9a-f]{40}$/.test(headSha ?? "") || !/^[0-9a-f]{40}$/.test(tip ?? "")) return null;
  const runs = [];
  for (const name of MAIN_MERGE_CHECK_NAMES) {
    const listed = await githubJson(fetchImpl, env, `/repos/${repository}/commits/${headSha}/check-runs?check_name=${name}&filter=all`);
    if (Array.isArray(listed?.check_runs)) runs.push(...listed.check_runs);
  }
  const attested = runs
    .filter((c) => MAIN_MERGE_CHECK_NAMES.includes(c?.name) && c.head_sha === headSha && Number(c.app?.id) === ADMISSION_APP_ID
      && c.status === "completed" && c.conclusion === "success")
    .sort((a, b) => Number(b.id) - Number(a.id))
    .map((c) => ({ ...parseMainMergeExternalId(c.external_id), checkRunId: Number(c.id) }))
    .find((a) => a.pr === prNumber);
  if (!attested) return null;
  const commit = await githubJson(fetchImpl, env, `/repos/${repository}/commits/${headSha}`);
  const parents = Array.isArray(commit?.parents) ? commit.parents.map((p) => p?.sha) : [];
  if (commit?.sha !== headSha || parents.length !== 2 || parents[0] !== attested.from || parents[1] !== attested.main) return null;
  let compare = 'identical';
  if (attested.main !== tip) {
    const onMain = await githubJson(fetchImpl, env, `/repos/${repository}/compare/${attested.main}...${tip}`);
    if (onMain?.status !== "ahead" && onMain?.status !== "identical") return null;
    if (proof && (onMain.status !== 'ahead' || onMain.base_commit?.sha !== attested.main
      || onMain.merge_base_commit?.sha !== attested.main || onMain.behind_by !== 0
      || !Number.isSafeInteger(onMain.ahead_by) || onMain.ahead_by < 1)) return null;
    compare = onMain.status;
  }
  const { checkRunId, ...source } = attested;
  if (!proof) return source;
  return Number.isSafeInteger(checkRunId) && checkRunId > 0
    ? { ...source, checkRunId, headSha, tip, compare, parents } : null;
}

// For a head the PR's claim has not authorized: when it only merged main into
// an authorized head, Native carries that authorization (carry_main_merge; the
// on-duty issuer only). Returns the source or null; never throws (an
// unavailable read or refusal leaves the head unauthorized, as before).
//
// Task 30643342 (#1220): main can move again before the node on duty ever
// admits a merge commit, so the newest attestation names a merge commit that
// has no authorization row of its own. The admission therefore follows the
// attested merges back from the head (mainMergeSource for every hop, checked
// exactly as for one) at most MAIN_MERGE_CHAIN_DEPTH hops; the first hop that
// is unreadable or does not qualify ends the chain there. It then asks Native
// for each hop, the oldest first, with the same one-hop carry: Native still
// trusts one hop at a time, only from a head this claim authorized (a hop
// already carried answers replayed). An unauthorized source does not stop
// later hops: a middle head the holder authorized directly can still carry
// onwards. Any other refusal stops the chain.
export const MAIN_MERGE_CHAIN_DEPTH = 8;

async function carryMainMerge(fetchImpl, env, workspace, pr, binding, tip, outcome) {
  const notCarried = (why) => outcome.notices.push(`main_merge_not_carried: ${plainFinding(why)}`);
  const message = (error) => error instanceof Error ? error.message : String(error);
  const chain = [];
  for (let head = pr.head.sha, seen = new Set([head]); chain.length < MAIN_MERGE_CHAIN_DEPTH;) {
    let source;
    try {
      source = await mainMergeSource(fetchImpl, env, env.GITHUB_REPOSITORY, pr.number, head, tip);
    } catch (error) {
      notCarried(chain.length ? `chain cut at ${head.slice(0, 12)}: ${message(error)}` : message(error));
      break;
    }
    if (!source || seen.has(source.from)) break;
    chain.unshift({ head, ...source });
    seen.add(source.from);
    head = source.from;
  }
  let carried = null;
  for (const hop of chain) {
    let reply;
    try {
      reply = await whimwrenRpc(fetchImpl, env, workspace, VERIFY_RPC, { action: "carry_main_merge",
        ...(binding.scope == null ? {} : { scope: binding.scope }),
        pr_ref: `${env.GITHUB_REPOSITORY}#${pr.number}`, from_head_sha: hop.from, head_sha: hop.head, main_sha: hop.main,
        target_branch: pr.base.ref });
    } catch (error) {
      notCarried(message(error));
      return null;
    }
    if (reply.status !== 200 || reply.body?.status !== "committed") {
      const code = reply.body?.error_code ?? reply.detail ?? reply.status;
      notCarried(code);
      carried = null;
      if (code === "source_head_not_authorized" || code === "head_authorization_required") continue;
      return null;
    }
    outcome.notices.push(`main_merge_carried: ${hop.from.slice(0, 12)} + main ${hop.main.slice(0, 12)}${reply.body.replayed === true ? " (already carried)" : ""}`);
    carried = hop;
  }
  return carried && carried.head === pr.head.sha ? { from: carried.from, main: carried.main } : null;
}

// Owner Decision a0d93cd0: merging the base branch into a head the Owner
// approved keeps that approval when the protected change stays the one the
// Owner saw. Each step back from the head must be a two-parent merge whose
// second parent the base branch's tip contains (the base branch merged in),
// and its first parent is the earlier head. An earlier head qualifies when:
//   - no protected path the head changes against the tip was touched by the
//     merges since that earlier head (so the head's content of those files is
//     the approved head's), and
//   - the base branch did not touch them either between the approved head's
//     merge base with the tip and the tip (so the base side is the same),
// which makes the head's protected diff against the tip the approved head's
// diff against its own base. Any protected file a merge brought in differs
// from the tip in nothing (it is not in the head's diff): it is main's.
// Only an earlier head whose trusted admission check ever passed is
// asked about, the deepest one first (a head admitted this way leads back to
// the head the Owner approved), and the Owner review door stays the authority:
// it admits a head again only while the grant that admitted it is not revoked.
// A later failing check on that head does not count against it: once main
// moves, the re-verification posts "RE-VERIFIED: REJECTED" on the approved head
// (it no longer contains the tip), which is exactly why the author merges main.
export const CARRY_OVER_DEPTH = 10;

async function compareSummary(fetchImpl, env, repository, from, to) {
  const body = await githubJson(fetchImpl, env, `/repos/${repository}/compare/${from}...${to}`);
  const files = body && Array.isArray(body.files) ? body.files : null;
  if (!files || files.length >= BASE_COMPARE_LIMIT) return null;
  const paths = new Set();
  for (const file of files) {
    if (typeof file.filename === "string") paths.add(file.filename);
    if (typeof file.previous_filename === "string") paths.add(file.previous_filename);
  }
  const mergeBase = body.merge_base_commit && typeof body.merge_base_commit.sha === "string" ? body.merge_base_commit.sha : null;
  return { status: body.status, mergeBase, paths: [...paths] };
}

// The earlier head whose Owner Grant the head may keep, or null.
export async function carriedApprovalSource(fetchImpl, env, repository, headSha, tipCompare, protectedPaths = effectiveProtectedPaths(null)) {
  if (tipCompare.truncated || !tipCompare.upToDate) return null;
  const protectedOf = (paths) => protectedPathFindings(paths, protectedPaths).map((finding) => finding.replace(/^protected_path:/, ""));
  const changedNow = new Set(protectedOf(tipCompare.paths));
  const untouched = (paths) => !protectedOf(paths).some((path) => changedNow.has(path));
  let source = null;
  let current = headSha;
  for (let step = 0; step < CARRY_OVER_DEPTH; step += 1) {
    const commit = await githubJson(fetchImpl, env, `/repos/${repository}/commits/${current}`);
    const parents = commit && Array.isArray(commit.parents) ? commit.parents.map((parent) => parent && parent.sha) : [];
    if (parents.length !== 2 || !parents.every((sha) => typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha))) break;
    const [earlier, merged] = parents;
    const fromBase = await compareSummary(fetchImpl, env, repository, merged, tipCompare.tip);
    if (!fromBase || (fromBase.status !== "ahead" && fromBase.status !== "identical")) break;
    const sinceEarlier = await compareSummary(fetchImpl, env, repository, earlier, headSha);
    if (!sinceEarlier || !untouched(sinceEarlier.paths)) break;
    const earlierToTip = await compareSummary(fetchImpl, env, repository, tipCompare.tip, earlier);
    if (!earlierToTip || !earlierToTip.mergeBase) break;
    const onBase = await compareSummary(fetchImpl, env, repository, earlierToTip.mergeBase, tipCompare.tip);
    if (!onBase || !untouched(onBase.paths)) break;
    // Historical proof may predate the display-name cutover. The live Owner
    // door still revalidates the original Grant; current gates use new names.
    const checks = await appChecksOnHead(fetchImpl, env, repository, earlier, null);
    if (checks.some((check) => check.status === "completed" && check.conclusion === "success")) source = earlier;
    current = earlier;
  }
  return source;
}

// The mode as the summary and the outputs report it; layer, rules and label
// are added once the pull request's paths are known.
function modeOutcome(mode) {
  return { state: mode.state, requested: mode.requested, source: mode.source, policy_version: mode.policy_version,
    errors: mode.errors, layer: null, rules: null, label: null };
}

// readPolicyFile reads config/merge-admission-policy.json of the workspace;
// the self-tests pass a fixed table so that they never depend on the
// repository's copy (review MAJOR-1).
async function evaluateCore({ env, event, eventName, fetchImpl, workspace, withSummary, bindingScope,
  readPolicyFile = fs.readFileSync, observation_recorder, evaluation_id, observation_entry = "required" }) {
  const mode = resolveMode({ env, workspace, readFile: readPolicyFile });
  const outcome = emptyOutcome(eventName);
  outcome.admission_mode = modeOutcome(mode);
  if (!PR_EVENTS.has(eventName)) {
    outcome.admitted = true;
    outcome.verdict = "NOT_APPLICABLE";
    outcome.reasons = [`event ${eventName} is not an admission subject`];
    return outcome;
  }
  let pr = event && event.pull_request;
  if (!pr || !pr.head || !pr.base) throw new Error("pull_request payload is missing head/base.");
  if (eventName === "pull_request_target") {
    // A re-run replays the original payload; the PR itself may have moved.
    if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set.");
    pr = await githubJson(fetchImpl, env, `/repos/${env.GITHUB_REPOSITORY}/pulls/${pr.number}`);
    if (!pr || !pr.head || !pr.base) throw new Error(`pull request ${event.pull_request.number} could not be read.`);
  }
  outcome.head_sha = pr.head.sha;
  outcome.base_sha = pr.base.sha;
  outcome.pr_ref = `${env.GITHUB_REPOSITORY}#${pr.number}`;
  observation_recorder?.record("admission_selected",{evaluation_id,pr,entry:observation_entry});
  // Merge Admission step 2: auto_merge_disabled can arrive for a pull request
  // that was just merged or closed. It is not judged, and nothing passes.
  if (typeof pr.state === "string" && pr.state !== "open") {
    outcome.verdict = "PR_NOT_OPEN";
    outcome.reasons.push(`pull request #${pr.number} is ${plainFinding(pr.state)}; nothing to judge`);
    return outcome;
  }

  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set.");
  const repository = env.GITHUB_REPOSITORY;
  const changed = await changedPathsOfPullRequest(fetchImpl, env, repository, pr.number);
  outcome.changed_paths = changed.paths;
  const fileFindings = await prFileFindings({ readAt: githubReadAt(fetchImpl, env, repository), repository,
    files: changed.files, headSha: pr.head.sha, baseSha: pr.base.sha, changedFiles: pr.changed_files });
  const truncated = fileFindings.truncated;
  const gateFindingsOfPr = fileFindings.gate;
  const sizeFinding = prSizeFinding(changed.files, pr.changed_files);
  if (sizeFinding) outcome.pr_size_finding = sizeFinding;
  if (gateFindingsOfPr.length) outcome.workflow_gate_findings = gateFindingsOfPr;
  const tipCompare = await baseTipCompare(fetchImpl, env, repository, pr);
  const allPaths = [...new Set([...changed.paths, ...tipCompare.paths])].sort();
  const protectedPaths = effectiveProtectedPaths(mode.policy);
  const ownerFindings = protectedPathFindings(allPaths, protectedPaths);
  // A long compare may hide a protected path: the Owner is asked.
  if (tipCompare.truncated) ownerFindings.push(`protected_path_unknown:the compare of ${tipCompare.tip} with the head is unavailable or lists ${BASE_COMPARE_LIMIT} or more files`);
  if (ownerFindings.length) outcome.owner_review_findings = ownerFindings;
  // Merge Admission v0.1 §3.2: the strictest layer of all paths decides,
  // and the rules follow from it and the state (protected exactly when
  // ownerFindings is not empty).
  const layer = layerOf(allPaths, mode.policy, { unknown: tipCompare.truncated });
  const rules = effectiveRules(mode.policy, mode.state, layer);
  Object.assign(outcome.admission_mode, { layer, rules, label: modeLabel(mode.state, layer, rules) });
  const claimAdvisory = rules.work_claim === "advise";
  for (const hint of fileFindings.owner) outcome.notices.push(`workflow_review_hint:${hint}`);
  if (withSummary && workspace) {
    await summarizeWorkflows(fetchImpl, env, repository, pr.head.sha, outcome.changed_paths, workspace, outcome);
  }

  if (!env.WHIMWREN_CONTEXT_READ_TOKEN) throw new Error(CONTEXT_READ_TOKEN_MISSING);

  // Resolving under a CI identity may create the Task relation. An incomplete
  // file packet must refuse before even that first Native side effect.
  if (truncated) {
    outcome.verdict = "REJECTED";
    outcome.reasons.push(`changed_files_truncated:${pr.changed_files}`);
    return outcome;
  }

  let reference = null;
  try {
    outcome.claim_binding = await resolvePullRequestBinding(fetchImpl, env, pr,
      { workspace, scope: bindingScope, readOnly: gateFindingsOfPr.length > 0 });
    // DESIGN §80: a head that only merged main into the authorized head keeps
    // that authorization (never in frozen, never for a read-only verification).
    const { binding_status, reason } = outcome.claim_binding;
    const needsCarry = binding_status === 'head_not_authorized'
      || (binding_status === 'unbound' && reason === 'head_authorization_required');
    if (needsCarry && !gateFindingsOfPr.length && mode.state !== 'frozen'
      && await carryMainMerge(fetchImpl, env, workspace, pr, outcome.claim_binding, tipCompare.tip, outcome))
      outcome.claim_binding = await resolvePullRequestBinding(fetchImpl, env, pr, { workspace, scope: bindingScope, readOnly: false });
    if (outcome.claim_binding.binding_status === 'bound') reference = claimReferenceFromBinding(outcome.claim_binding);
  } catch (error) {
    if (!claimAdvisory) throw error;
    outcome.notices.push(`claim_advisory_unverified: ${error.code ?? 'pr_binding_unavailable'}`);
  }
  if (!reference) {
    if (!claimAdvisory) {
      outcome.verdict = "REJECTED";
      outcome.reasons.push(`pr_task_binding_${outcome.claim_binding?.binding_status ?? 'unknown'}`, ...gateFindingsOfPr);
      return outcome;
    }
    // Merge Admission v0.1 §5.1: work_claim: advise admits it and says so.
    outcome.notices.push(`claim_advisory_missing: no current Native PR Task binding (the ${layer} layer only advises a claim in ${mode.state})`);
  } else {
    outcome.claim_id = reference.claim_id;
    outcome.scope = reference.scope;
    outcome.task_id = reference.task_id;
  }
  let verified = null;
  let mechanicalProof = [];
  if (reference) {
    // Re-review N8: a PR the workflow guard already refuses is verified
    // read-only, so it neither binds the claim nor uses the Task's CI budget.
    const reasonsBefore = outcome.reasons.length;
    let result;
    try {
      mechanicalProof = gateFindingsOfPr.length ? []
        : await mechanicalProofForPull(fetchImpl, env, repository, pr, outcome.changed_paths);
      const mechanicalList = gateFindingsOfPr.length ? null : trustedMechanicalPolicy();
      result = await verifyClaim(fetchImpl, env, gateFindingsOfPr.length ? {
        scope: reference.scope,
        claim_id: reference.claim_id,
        changed_paths: outcome.changed_paths,
      } : {
        scope: reference.scope,
        claim_id: reference.claim_id,
        changed_paths: outcome.changed_paths,
        head_sha: pr.head.sha,
        base_sha: pr.base.sha,
        pr_ref: outcome.pr_ref,
        mechanical_paths_proven: mechanicalProof,
        ...(pr.base.ref === 'main' && mechanicalList ? { mechanical_policy: mechanicalList } : {}),
        target_branch: pr.base.ref,
        // Merge Admission v0.1 §10 (step 3): the Receipts of the binding and
        // of a newly admitted head name the mode it was judged in. A service
        // before migration 20261009010000 ignores the key.
        admission_mode: { state: mode.state, layer, reruns_per_head: rules.reruns_per_head },
      }, workspace);
    } catch (error) {
      if (!claimAdvisory) throw error;
      result = { kind: "unavailable", detail: error instanceof Error ? error.message : String(error) };
    }
    if (result.kind !== "verdict") {
      const what = result.kind === "rpc_unavailable" ? `${VERIFY_RPC} is not deployed (${result.detail})`
        : result.kind === "refused" ? `Whimwren refused the verification request (${result.detail})`
          : `the verification is unavailable (${result.detail})`;
      if (claimAdvisory) {
        outcome.notices.push(`claim_advisory_unverified: ${what}`);
      } else if (result.kind === "rpc_unavailable") {
        throw new Error(`Whimwren ${VERIFY_RPC} is not deployed (${result.detail}); admission cannot be verified.`);
      } else {
        throw new Error(`Whimwren refused the verification request (${result.detail}).`);
      }
    } else {
      verified = result;
      observation_recorder?.record("claim_verification",{evaluation_id,input:{scope:reference.scope,claim_id:reference.claim_id,head_sha:pr.head.sha},result});
      outcome.verdict = verified.verdict;
      outcome.reasons.push(...verified.reasons);
      if (verified.verdict === 'ADMITTED') {
        const current = verified.payload.claim;
        if (!current || current.claim_id !== reference.claim_id || current.task_id !== reference.task_id
          || current.context_key !== reference.scope || current.fence !== reference.fence
          || current.execution_epoch !== reference.execution_epoch
          || (verified.payload.current_fence !== undefined && verified.payload.current_fence !== reference.fence)
          || (verified.payload.execution_epoch !== undefined && verified.payload.execution_epoch !== reference.execution_epoch)) {
          outcome.verdict = 'REJECTED';
          outcome.reasons.push('pr_task_binding_changed');
        }
        // C4（方案 W）：托管列车的入队结果是准入判据之一——verify 答 ADMITTED
        // 但 train_queue=not_queued 就判 REJECTED，原因原样含 train_not_queued
        // 这个词（C6 的定时拍凭它找要重跑的准入运行）。
        if (verified.payload.train_queue === 'not_queued') {
          outcome.verdict = 'REJECTED';
          outcome.reasons.push('train_not_queued:' + (verified.payload.reason ?? 'unknown'));
        }
      }
      const outside = verified.payload.paths_outside_write_set;
      if (Array.isArray(outside) && outside.length) outcome.paths_outside_write_set = outside;
      if (Number.isInteger(verified.payload.admitted_heads)) {
        outcome.admitted_heads = verified.payload.admitted_heads;
        outcome.max_heads_per_claim = verified.payload.max_heads_per_claim ?? null;
      }
      // GitHub CI per Task in 24 hours (GenericWorkClaim §10.4, Task bb9f1e36).
      if (Number.isInteger(verified.payload.task_ci_heads_24h)) {
        outcome.task_ci_heads_24h = verified.payload.task_ci_heads_24h;
        outcome.task_ci_head_cap = verified.payload.task_ci_head_cap ?? null;
        outcome.ci_retry_after = verified.payload.ci_retry_after ?? null;
      }
      if (verified.payload.claim && typeof verified.payload.claim === "object") {
        const { claim } = verified.payload;
        outcome.claim = {
          task_id: claim.task_id ?? null, status: claim.status ?? null, fence: claim.fence ?? null,
          expires_at: claim.expires_at ?? null, base_commit: claim.base_commit ?? null,
          bound_pr: claim.bound_pr ?? null,
          write_set: Array.isArray(claim.write_set) ? claim.write_set : [],
        };
      }
      // Owner Decision 36b50981: the Agent declares base_commit, so the comparison
      // cannot catch a wrong claim. An unknown or newer claim base is a notice.
      const claimBase = outcome.claim && outcome.claim.base_commit;
      if (outcome.verdict === "ADMITTED" && typeof claimBase === "string" && claimBase) {
        let compare;
        try {
          compare = await githubJson(fetchImpl, env, `/repos/${repository}/compare/${claimBase}...${pr.base.sha}`, { allowMissing: true });
        } catch (error) {
          if (!claimAdvisory) throw error;
          outcome.notices.push(`claim_advisory_unverified: the claim's base_commit could not be compared (${error instanceof Error ? error.message : String(error)})`);
        }
        if (compare === undefined) {
          // work_claim: advise and the compare failed: noted above.
        } else if (!compare) {
          outcome.notices.push(`claim_base_unknown:${claimBase}`);
        } else if (compare.status !== "ahead" && compare.status !== "identical") {
          outcome.notices.push(`base_behind_claim:${compare.status} (the claim's base_commit ${claimBase} is newer than this PR's base ${pr.base.sha}; merge main into the branch or claim with the branch's merge-base)`);
        }
      }
    }
    // Merge Admission v0.1 §5.1: work_claim: advise admits a claim that does
    // not admit the pull request, and moves its reasons to the notices.
    if (claimAdvisory && outcome.verdict !== "ADMITTED") {
      if (outcome.verdict) outcome.claim_verdict = outcome.verdict;
      for (const reason of outcome.reasons.splice(reasonsBefore)) outcome.notices.push(`claim_advisory:${reason}`);
    }
  }
  if (claimAdvisory) outcome.verdict = "ADMITTED";
  if (gateFindingsOfPr.length) {
    outcome.verdict = "REJECTED";
    outcome.reasons.push(...gateFindingsOfPr);
  }
  // Merge Admission v0.1 §5.1 owner_grant (WorkClaimAdmission §4.6, re-review
  // 10): the protected layer's, and every layer's in frozen. up_to_date is not
  // judged here any more (PLAN-cicd-endstate-v3-20261130 §6 卡点一, 戊′): a
  // protected head need not contain main's tip; the train, composing S, sends
  // a member back when a protected file it changed is in S otherwise than in
  // the head its Grant approved (K/ train-maintenance.mjs).
  const frozen = mode.state === "frozen";
  // Independent review gate (task 22c5a0ff batch 2): judged from the verify
  // payload whenever there is one. Without a verified claim there is no
  // server verdict to read (the claim-advisory path keeps its semantics).
  // A blocking verdict under enforce (or an unknown gate: fail closed) is
  // waived only by the Owner's exact-head grant; already rejected for
  // another reason, the review code is appended and the door is not asked,
  // so one round names everything still to fix.
  let reviewReason = null;
  if (verified) {
    const review = independentReviewState(verified.payload.independent_review, pr.head.sha);
    outcome.independent_review = { gate: review.gate, verdict: review.verdict,
      reviewer_label: review.reviewer_label, receipt_seq: review.receipt_seq,
      reviewed_head: review.reviewed_head, exempt: false, carried: false };
    if (review.gate === "off") {
      // The Owner switched the gate off server-side: no notice, no reason.
    } else if (!review.blocking) {
      const label = review.reviewer_label ?? "unknown";
      outcome.notices.push(review.verdict === "conditional_pass"
        ? `independent_review_passed:${label} (conditional_pass; non-blocking conditions only)`
        : `independent_review_passed:${label}`);
    } else if (mechanicalReviewExempt({ files: changed.files, proven: mechanicalProof, truncated })) {
      outcome.independent_review.exempt = true;
      outcome.notices.push(`independent_review_mechanical_exempt (${review.reason})`);
    } else if (review.verdict === "stale"
      && reviewCarryOver({ reviewed: review.reviewed_head, head: pr.head.sha, baseTip: tipCompare.tip, workspace }).ok) {
      outcome.independent_review.carried = true;
      outcome.notices.push(`independent_review_carried:reviewed=${review.reviewed_head} head=${pr.head.sha.slice(0, 7)} (${review.reviewer_label ?? "unknown"})`);
    } else if (review.gate === "warn") {
      outcome.notices.push(`independent_review_warn:${review.reason}`);
    } else {
      reviewReason = review.reason;
    }
  }
  // Review MINOR-1: in frozen every head needs its own grant (§4.2), the
  // protected layer's too, so no approval is carried over. A size exception
  // is bound to the exact head the same way (task 0d0abf47): a head that only
  // merged main in still needs its own grant, because its size is its own.
  // The review waiver is exact-head too. Each trigger is its own door item
  // under its own action, so one grant never covers another trigger.
  const ownerItems = [];
  if (ownerFindings.length && (rules.owner_grant === "required" || sizeFinding))
    ownerItems.push({ kind: "protected", action: OWNER_REVIEW_ACTION, findings: ownerFindings, carryOver: !frozen });
  if (rules.owner_grant === "required" && !ownerFindings.length)
    ownerItems.push({ kind: "frozen", action: OWNER_REVIEW_ACTION, findings: [`state_frozen:${layer}`],
      carryOver: false, frozenLayer: layer });
  if (sizeFinding)
    ownerItems.push({ kind: "size", action: PR_SIZE_EXCEPTION_ACTION, findings: [sizeFinding], carryOver: false });
  if (reviewReason)
    ownerItems.push({ kind: "review", action: INDEPENDENT_REVIEW_WAIVER_ACTION, findings: [reviewReason],
      carryOver: false, reason: reviewReason });
  if (ownerItems.length && outcome.verdict === "ADMITTED") {
    await ownerReview(fetchImpl, env, repository, pr, workspace, ownerItems, outcome, tipCompare, { protectedPaths });
  } else if (outcome.verdict !== "ADMITTED") {
    // Already rejected: do not ask the Owner, but name the size and the
    // review state too so the agent fixes everything in the same round.
    if (sizeFinding) outcome.reasons.push(sizeFinding);
    if (reviewReason) outcome.reasons.push(reviewReason);
  }
  // Re-review 7, m2: the file list was read after the head, so a push in
  // between would pair this head's verdict with another head's files.
  if (outcome.verdict === "ADMITTED") {
    const now = await githubJson(fetchImpl, env, `/repos/${repository}/pulls/${pr.number}`);
    if (!now || !now.head || now.head.sha !== pr.head.sha) {
      throw new Error(`the pull request's head moved from ${pr.head.sha} to ${now && now.head ? now.head.sha : "(unknown)"} during admission; the next run judges the new head`);
    }
  }
  // Owner Decision 2ea795e4: a head that contains the base branch's tip can
  // merge, so only the claim holding the merge slot may have it.
  // Merge Admission v0.1: merge_slot: advise passes it as not_required, and
  // auto_merge: forbidden (frozen) fails it while auto-merge is on.
  const slot = mergeSlotState({ repository, branch: pr.base.ref, tip: tipCompare.tip,
    upToDate: tipCompare.upToDate, claim: verified ? verified.payload.claim : null,
    verifiedAt: verified ? verified.payload.verified_at : null, claimless: !verified });
  if (rules.auto_merge === "forbidden" && pr.auto_merge) outcome.merge_slot = { ...slot, observed: slot.state, state: "auto_merge_forbidden" };
  else if (rules.merge_slot === "advise") outcome.merge_slot = { ...slot, observed: slot.state, state: "not_required" };
  else outcome.merge_slot = slot;
  outcome.admitted = outcome.verdict === "ADMITTED";
  return outcome;
}

// ---------------------------------------------------------------------------
// Merge slot (agent contract v33 §1.7; Owner Decisions 0edf7889, 2ea795e4).
// The default branch requires a pull request to contain its tip before it
// merges, so a merge by another session during a CI run wastes that run. The
// merge slot, the trigger ref merge:<owner>/<name>:<branch>, is a first-in,
// first-out queue whose head holds the slot (migration 20261009080000, Merge
// Admission step 4); merge_slot_until is set only for the head. The admission run
// posts the whimwren-merge-slot check as the whimwren-admission App: it fails while
// the head contains the base branch's tip and the claim does not hold the slot,
// so once the Owner makes the check required, nobody can merge without it.
// A head that does not contain the tip passes: GitHub blocks its merge anyway.
// It is a check of its own because the heavy workflows' gates follow
// whimwren-admission-verified, and they must still run on a head that merely
// happens to contain the tip.

// Observe the original evaluator; no permission/result/return-code change.
// Task 9a248591 d: pushing first and authorizing a moment later used to stay
// red until someone re-ran the check by hand, because authorize_head is a
// Whimwren-side act and fires no GitHub event for admission to re-judge on.
// The safe half of auto re-judging is inside this run: when the ONLY reasons
// are "this head is not authorized yet", wait briefly and judge again (the
// verify call is idempotent — a head verified again is not counted again).
// Bounded (2 waits), required-mode only (withSummary), and it never admits
// anything the re-judge does not itself admit. Authorizing after the run has
// ended still needs one manual re-run, which the guidance above now says.
export const AUTHORIZATION_ONLY_REASONS = new Set([
  "head_authorization_required", "head_not_authorized", "source_head_not_authorized",
  // Task 22c5a0ff batch 2: the review receipt (or the Owner waiver) is a
  // Whimwren-side act that fires no GitHub event, exactly like authorize_head.
  "independent_review_required", "independent_review_stale_head",
  "independent_review_failed", "independent_review_unverifiable",
]);
export function authorizationOnlyRejection(outcome) {
  return Boolean(outcome) && !outcome.admitted && Array.isArray(outcome.reasons)
    && outcome.reasons.length > 0
    && outcome.reasons.every((reason) => AUTHORIZATION_ONLY_REASONS.has(String(reason).split(/[: (]/)[0]));
}
export async function evaluate(args) {
  const recorder=args.observation_recorder??createNaturalRecorder({env:args.env,workspace:args.workspace,sourceUrl:import.meta.url,sourcePath:"scripts/ci/whimwren-work-admission.mjs"});
  // The recorder is finished here, not by the first judgement, so a re-judge
  // in the same run still records into it.
  try {
    let outcome = await observeEvaluation(evaluateCore,{...args,observation_close_owned:false},recorder);
    if (!args.withSummary) return outcome;
    const sleep = args.sleep ?? sleepMs;
    for (let attempt = 1; attempt <= 2 && authorizationOnlyRejection(outcome); attempt += 1) {
      await sleep(20_000);
      const again = await observeEvaluation(evaluateCore,{...args,observation_close_owned:false},recorder);
      again.notices = [...(again.notices ?? []),
        `admission_rejudged_after_authorization_wait:${attempt} (the first verdict was ${outcome.reasons.join("; ")}; judged again in the same run in case authorize_head or an independent review receipt landed after the push)`];
      outcome = again;
    }
    return outcome;
  } finally {
    if (!args.observation_recorder) recorder.finish('returned');
  }
}

// Whimwren rename B7 step 3: the merge-slot check is read and posted under its new name only.
export const MERGE_SLOT_CHECK_NAME = "whimwren-merge-slot";

export function mergeSlotRef(repository, branch) {
  return `merge:${repository}:${branch}`;
}

// states: held, not_needed (the head does not contain the tip), not_reported
// (the Whimwren service predates merge slots), missing. A pull request admitted
// with no verified claim (work_claim: advise) holds no slot (claimless).
// evaluate() adds not_required (merge_slot: advise) and auto_merge_forbidden
// (frozen with auto-merge on).
export function mergeSlotState({ repository, branch, tip, upToDate, claim, verifiedAt, claimless = false }) {
  const ref = mergeSlotRef(repository, branch);
  const base = { ref, tip: tip ?? null, until: null };
  if (!upToDate) return { ...base, state: "not_needed" };
  if (claimless) return { ...base, state: "missing" };
  if (!claim || typeof claim !== "object" || !Object.hasOwn(claim, "merge_slot_until")) return { ...base, state: "not_reported" };
  const refs = Array.isArray(claim.trigger_refs) ? claim.trigger_refs : [];
  const named = refs.some((value) => typeof value === "string" && value.toLowerCase() === ref.toLowerCase());
  const until = typeof claim.merge_slot_until === "string" ? claim.merge_slot_until : null;
  const at = Date.parse(verifiedAt ?? "");
  const live = until !== null && Number.isFinite(at) && Date.parse(until) > at;
  return { ...base, until, state: named && live ? "held" : "missing" };
}

// The check for one admission result: admitted and holding (or not needing)
// the slot passes; everything else fails. mode is the admission's mode label
// ("<state> · <layer> · reruns <n>", Merge Admission v0.1 §10).
export function mergeSlotCheck({ admitted, state, ref, until, tip, claimId, branch, mode }) {
  const slot = ref || "merge:<owner>/<name>:<branch>";
  const target = branch || "the base branch";
  const [modeState, modeLayer] = String(mode ?? "").split(" · ");
  if (!admitted) {
    return { success: false, title: "Not admitted",
      summary: "whimwren-work-admission did not admit this head, so it cannot hold the merge slot." };
  }
  switch (state) {
    case "not_required":
      return { success: true, title: `not_required(${modeLayer || "layer"}, ${modeState || "state"})`,
        summary: `The merge admission policy only advises the merge slot for the ${modeLayer || "pull request's"} layer in the ${modeState || "current"} state, so this check does not require \`${slot}\` (Merge Admission v0.1 §5).` };
    case "auto_merge_forbidden":
      return { success: false, title: "Auto-merge is not allowed while merge admission is frozen",
        summary: "Merge admission is frozen: only the Owner merges, and auto-merge is forbidden (Merge Admission v0.1 §4.2). "
          + "Turn auto-merge off for this pull request; then push, or edit the pull request body, to run this check again." };
    case "held":
      return { success: true, title: `Merge slot held until ${until}`,
        summary: `The claim holds \`${slot}\` until ${until}. Merge, then give the slot back (renew without the ref, or release the claim).` };
    case "not_needed":
      return { success: true, title: `Not needed: the branch does not contain ${target}'s tip`,
        summary: `This head does not contain ${tip ? `\`${tip}\`` : `the tip of ${target}`}, so GitHub does not let it merge yet. Take \`${slot}\` before you bring ${target} in for the final run.` };
    case "not_reported":
      return { success: true, title: "Not checked: Whimwren does not report merge slots yet",
        summary: "The Whimwren service does not report merge_slot_until yet (migration 20261006120000 is not applied), so the merge slot is not checked." };
    case "missing":
      return { success: false, title: "Merge slot not held",
        summary: `This head contains the tip of ${target}, so it could merge now, and only the session holding the merge slot may merge. `
          + `Join the merge queue by renewing the claim${claimId ? ` \`${claimId}\`` : ""} with \`${slot}\` added to its trigger_refs, or, if it is already there, wait until its merge_queue shows it as head (agent contract §1.7). `
          + "Then push, or edit the pull request body, to run this check again." };
    default:
      return { success: false, title: "Merge slot unknown",
        summary: "The admission run reported no merge slot state for this head." };
  }
}

// ---------------------------------------------------------------------------
// Re-verification. A check run is a verdict at one moment; the claim behind it
// can expire, be released or be taken over afterwards. Every hour, for every
// open, non-draft pull request into the default branch whose newest
// whimwren-admission-verified App check (the one the ruleset reads) is a success,
// the pull request is evaluated again; when it is no longer admitted, a failing
// App check is posted on its head, which blocks the merge until a new event
// re-admits it.
// Re-review 7, MAJOR-1: this used to pick the newest admission run on the
// head, whatever pull request it belonged to, and re-run it only when it had
// succeeded. A second pull request with the same head into another branch (its
// admission job is skipped) or a cancelled run then hid the first one's run,
// and its green check outlived its claim. It now reads the App checks, which
// name their pull request, and posts the failing check itself. Without the
// App's key it re-verifies nothing and fails (re-review 8: re-running a run
// named by an App check could pick the re-verification's own run).
// Transport errors are reported, never turned into a verdict.

export const ADMISSION_WORKFLOW = "whimwren-work-admission.yml";
const REQUIRED_TESTS_WORKFLOW = "whimwren-required-tests.yml";

// Whimwren rename B7 step 3: a named read takes the check under that name only; the historical read (name null) takes
// the admission check under its new name only.
export async function appChecksOnHead(fetchImpl, env, repository, headSha, name = APP_CHECK_NAME) {
  const historical = name === null;
  const names = new Set([historical ? APP_CHECK_NAME : name]);
  const checks = [];
  for (const query of historical ? [""] : [...names].map((one) => `check_name=${one}&`)) {
    checks.push(...await githubPaged(fetchImpl, env, `/repos/${repository}/commits/${headSha}/check-runs?${query}filter=all`, "check_runs"));
  }
  const seen = new Set();
  return checks
    .filter((check) => check && names.has(check.name) && check.head_sha === headSha
      && check.app && Number(check.app.id) === ADMISSION_APP_ID && !seen.has(check.id) && seen.add(check.id))
    .sort((a, b) => Number(b.id) - Number(a.id));
}

// Merge Admission v0.1 §4.1 item 3 (step 3): after the Owner switches the
// state, the Owner dispatches this workflow with reason=state_change. Every
// open, non-draft pull request into the default branch is then judged again
// and gets both App checks anew, passing or failing, with the new mode in the
// title, since a switch back from frozen must turn its red checks green. The
// hourly run keeps posting failures only.
export const STATE_CHANGE_REASON = "state_change";
const STATE_CHANGE_PREFIX = "RE-VERIFIED (state change): ";

async function rejudge({ env, fetchImpl, now, pr, outcome, result }) {
  const label = outcome.admission_mode && outcome.admission_mode.label;
  // A transient Owner review door leaves both checks as they are (review MINOR-2).
  if (outcome.owner_review && outcome.owner_review.kind === "transient") {
    throw new Error(`Whimwren's Owner review door is unavailable (${outcome.reasons.join("; ")}); the checks stay as they are until the next run`);
  }
  const verdict = outcome.verdict ?? (outcome.admitted ? "ADMITTED" : "NOT ADMITTED");
  const admission = await postAppCheck({
    env, fetchImpl, now, headSha: pr.head.sha, success: outcome.admitted, prNumber: pr.number,
    title: `${STATE_CHANGE_PREFIX}${verdict}${label ? ` [${label}]` : ""}`,
    summary: `Merge admission state changed; #${pr.number} was judged again${label ? ` in mode ${label}` : ""}: `
      + (outcome.admitted ? "admitted." : `not admitted: ${outcome.reasons.join("; ") || "no reason given"}.`),
  });
  if (!admission.posted) throw new Error(`no ${APP_CHECK_NAME} check could be posted: ${admission.error ?? admission.reason}`);
  result.rejudged.push({ pr: pr.number, verdict, admitted: outcome.admitted, check_run_id: admission.check_run_id });
}

async function reverifyCore({ env, fetchImpl, workspace, now = () => Date.now(), readPolicyFile = fs.readFileSync, observation_recorder }) {
  const mode = resolveMode({ env, workspace, readFile: readPolicyFile });
  const stateChange = (env.WHIMWREN_REVERIFY_REASON ?? "").trim() === STATE_CHANGE_REASON;
  const result = { mode: { state: mode.state, source: mode.source, errors: mode.errors },
    reason: stateChange ? STATE_CHANGE_REASON : "scheduled", checked: [], blocked: [], rejudged: [], errors: [] };
  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set.");
  // Re-review 8, NIT: without the App nothing can be blocked, and the App
  // checks this reads would not exist; say so instead of passing quietly.
  if (!admissionAppConfigured(env)) {
    result.errors.push({ pr: null, error: `${ADMISSION_APP_NOT_CONFIGURED}; nothing can be re-verified` });
    return result;
  }
  const repository = env.GITHUB_REPOSITORY;
  const recorder=observation_recorder;
  const batch_id=recorder.newId(),selected=[];
  const pulls = await githubPaged(fetchImpl, env, `/repos/${repository}/pulls?state=open`);
  recorder.record("batch_initial",{batch_id,pulls,entry:stateChange?"rejudge":"reverify"});
  for (const pr of pulls) {
    if (pr.draft || !pr.head || !pr.base) {
      recorder.record("batch_candidate",{batch_id,pr,selection_state:pr.draft?"excluded":"unknown",reason_code:pr.draft?"DRAFT":"NATIVE_PR_IDENTITY_UNAVAILABLE"});
      continue;
    }
    const defaultBranch = pr.base.repo && pr.base.repo.default_branch;
    if (defaultBranch && pr.base.ref !== defaultBranch) {recorder.record("batch_candidate",{batch_id,pr,selection_state:"excluded",reason_code:"OTHER_BASE"});continue;}
    if (stateChange) {
      try {
        const observation_evaluation_id=recorder.newId();selected.push({pr,evaluation_id:observation_evaluation_id});
        recorder.record("batch_selection",{batch_id,pr,evaluation_id:observation_evaluation_id,entry:"rejudge",criterion:"state_change"});
        const outcome = await evaluate({ env, event: { pull_request: pr }, eventName: "pull_request_target", fetchImpl, workspace, withSummary: false, readPolicyFile,observation_recorder:recorder,observation_evaluation_id,observation_entry:"rejudge" });
        if (outcome.verdict === "PR_NOT_OPEN") continue;
        await rejudge({ env, fetchImpl, now, pr, outcome, result });
      } catch (error) {
        result.errors.push({ pr: pr.number, error: error instanceof Error ? error.message : String(error) });
      }
      continue;
    }
    try {
      const green = (checks) => Boolean(checks[0]) && checks[0].status === "completed" && checks[0].conclusion === "success";
      const admissionGreen = green(await appChecksOnHead(fetchImpl, env, repository, pr.head.sha));
      if (!admissionGreen) {recorder.record("batch_candidate",{batch_id,pr,selection_state:"excluded",reason_code:"NO_PRIOR_GREEN",admission_green:admissionGreen});continue;}
      const observation_evaluation_id=recorder.newId();selected.push({pr,evaluation_id:observation_evaluation_id});
      recorder.record("batch_selection",{batch_id,pr,evaluation_id:observation_evaluation_id,entry:"reverify",criterion:"prior_app_green",admission_green:admissionGreen});
      const outcome = await evaluate({ env, event: { pull_request: pr }, eventName: "pull_request_target", fetchImpl, workspace, withSummary: false, readPolicyFile,observation_recorder:recorder,observation_evaluation_id,observation_entry:"reverify" });
      // Closed between the list and the fresh read: nothing to re-verify.
      if (outcome.verdict === "PR_NOT_OPEN") continue;
      const label = outcome.admission_mode && outcome.admission_mode.label;
      result.checked.push({ pr: pr.number, verdict: outcome.verdict, reasons: outcome.reasons,
        ...(label ? { mode: label } : {}),
        ...(outcome.merge_slot ? { merge_slot: outcome.merge_slot.state } : {}) });
      if (outcome.admitted) continue;
      // The Owner review runs only on an otherwise admitted pull request, so a
      // transient door error is the only thing standing against it (re-review 10, NIT).
      if (outcome.owner_review && outcome.owner_review.kind === "transient") {
        throw new Error(`Whimwren's Owner review door is unavailable (${outcome.reasons.join("; ")}); the check stays as it is until the next run`);
      }
      const verdict = `RE-VERIFIED: ${outcome.verdict ?? "NOT ADMITTED"}${label ? ` [${label}]` : ""}`;
      const posted = await postAppCheck({
        env, fetchImpl, now, headSha: pr.head.sha, success: false, title: verdict, prNumber: pr.number,
        summary: `The re-verification no longer admits #${pr.number}: ${outcome.reasons.join("; ") || "no reason given"}. `
          + "Push a commit or edit the pull request once it is admitted again.",
      });
      if (!posted.posted) throw new Error(`not admitted (${outcome.verdict}) and no failing check could be posted: ${posted.error ?? posted.reason}`);
      result.blocked.push({ pr: pr.number, check_run_id: posted.check_run_id, verdict: outcome.verdict, reasons: outcome.reasons });
    } catch (error) {
      recorder.record("batch_candidate",{batch_id,pr,selection_state:"unknown",reason_code:"SELECTION_READ_FAILED"});
      result.errors.push({ pr: pr.number, error: error instanceof Error ? error.message : String(error) });
    }
  }
  // PR-戊 2: the list of the admission mode's current generation, cleared by the same code as the hosted admission's own run.
  try {
    const subject = admissionModeSubject(env);
    const admissionMode = await readAdmissionMode({ env, fetchImpl, workspace, now, subject });
    if (admissionMode) {
      result.admission_mode = { mode: admissionMode.mode, generation: admissionMode.generation };
      result.mode_rejudged = await clearAdmissionRejudge({ env, fetchImpl, now, workspace, readPolicyFile, mode: admissionMode, subject });
      for (const row of result.mode_rejudged) if (row.done === "error") result.errors.push({ pr: row.pr, error: `admission mode list: ${row.error}` });
    }
  } catch (error) {
    // The mode could not be read: its list is not cleared this hour (the next run or the next hosted admission does it); the
    // re-verification itself is not failed by it.
    result.mode_error = error instanceof Error ? error.message : String(error);
  }
  recorder.record("batch_closing",{batch_id,selected,completion:"normal"});
  return result;
}

export async function reverify(args) {
  const recorder=args.observation_recorder??createNaturalRecorder({env:args.env,workspace:args.workspace,sourceUrl:import.meta.url,sourcePath:"scripts/ci/whimwren-work-admission.mjs"});
  let completion="exception";
  try {const result=await reverifyCore({...args,observation_recorder:recorder});completion="returned";return result;}
  finally {if(!args.observation_recorder)recorder.finish(completion);}
}

export function renderReverifySummary(result) {
  const lines = ["## whimwren-work-admission re-verification", ""];
  if (result.mode) {
    lines.push(`**Mode:** \`${result.mode.state}\` · source \`${result.mode.source}\``);
    for (const error of result.mode.errors ?? []) lines.push(`- fail closed to frozen: ${error}`);
    lines.push("");
  }
  if (result.reason === STATE_CHANGE_REASON) {
    lines.push(`State change: open PRs judged again: ${result.rejudged.length} · errors: ${result.errors.length}`);
    for (const pr of result.rejudged) {
      lines.push(`- #${pr.pr}: ${pr.verdict} (check ${pr.check_run_id})`);
    }
    for (const error of result.errors) lines.push(`- ${error.pr === null ? "re-verification" : `#${error.pr}`}: error ${error.error}`);
    lines.push("");
    return lines.join("\n");
  }
  lines.push(`Open PRs with a passing admission check checked: ${result.checked.length} · failing checks posted: ${result.blocked.length} · errors: ${result.errors.length}`);
  for (const blocked of result.blocked) lines.push(`- #${blocked.pr}: failing ${blocked.check ?? "check"} ${blocked.check_run_id} posted, ${blocked.verdict}: ${blocked.reasons.join("; ")}`);
  for (const error of result.errors) lines.push(`- ${error.pr === null ? "re-verification" : `#${error.pr}`}: error ${error.error}`);
  lines.push("");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Gate. The admission-gate jobs run inside `pull_request` workflows, whose
// workflow file and checkout come from the PR, so they must not hold the Whimwren
// token. They do not ask Whimwren. They read the verdict of the trusted check:
// the whimwren-admission-verified check of the whimwren-admission App that main's
// admission run of the same event posts on this head (eventAdmissionCheck
// below); only main's admission run can post it, so neither a look-alike job in a PR workflow nor an admission run of
// a pull request into another branch satisfies the gate. Both start on the
// same push, so the gate waits for the check. A PR that edits this script or
// its gate job changes only its own cost gating; the required check, which
// merging needs, is unaffected.

// R1: release the gate's self-hosted slot after three minutes of polling.
// A late App check never changes this attempt's admitted=false output. The
// executor must qualify a current-head gate-only attempt and run all jobs
// once, within the live admission's rerun allowance, before considering merge.
export const GATE_WAIT_SECONDS = 180;
export const GATE_POLL_SECONDS = 10;

// Owner Decision 22b0e0ed (PR-B hosted executors): a gate whose job names
// this source admits on the independent CI's own admission. The
// whimwren-admission App no longer runs on pull requests (its workflow is
// disabled), so the gate reads App 5368905's whimwren-work-admission check of
// the exact head, which the resident executor's stage 1 publishes before it
// waits for hosted results. It polls every INDEPENDENT_GATE_POLL_SECONDS for
// at most INDEPENDENT_GATE_WAIT_SECONDS. Only the newest check of App 5368905
// counts: success, the exact head, the independent CI's native-work-admission
// external_id and a summary that names this pull request. A same-name check
// of any other App is never read. Task f79929d9 (框架修订 12; PLAN-f79929d9-
// 20261210 §B): the hosted admission of this event (whimwren-admission-verified
// of App 5164952, as read under EITHER_GATE_SOURCE below) admits as well, so
// this source is judged as either-admission is (FABLE-scaffold-open-qs 问题 1
// 改法 2, Native alone, is withdrawn: a protected workflow change admitted only
// by the hosted admission was refused by this gate). It differs in two points:
// a Native check that settles first still decides at once, and the outcome
// keeps this source and names no runner. The job is digest-pinned, so a pull
// request cannot select this source for another workflow.
export const INDEPENDENT_GATE_SOURCE = "independent-ci-native-work-admission";
export const INDEPENDENT_ADMISSION_APP_ID = 5368905;
export const INDEPENDENT_ADMISSION_CHECK = "whimwren-work-admission";
// Whimwren 改名 B7 第 3 步：App 5368905 的写侧（formal-work-admission-check-v2/publisher.mjs、
// scripts/ci/whimwren-independent-publication-identity.mjs）发的就是这个名字，这里只认它。
export const INDEPENDENT_ADMISSION_CHECKS = Object.freeze([INDEPENDENT_ADMISSION_CHECK]);
export const INDEPENDENT_GATE_WAIT_SECONDS = 600;
export const INDEPENDENT_GATE_POLL_SECONDS = 30;
export const gateSetting = (env, rest) => env[`WHIMWREN_ADMISSION_GATE_${rest}`];
// WHIMWREN_ADMISSION_GATE_WAIT_SECONDS may lower the wait or raise it up to this
// ceiling. The gate job holds one runner while it polls, and the registered
// job's timeout-minutes (15) must still cover checkout, setup and the wait, so
// a longer wait is a workflow change (the env value, and the timeout beyond
// this ceiling) that registers a new gate digest.
export const INDEPENDENT_GATE_WAIT_CEILING_SECONDS = 780;
// PLAN-cicd-endstate-s6-s8-20261130 §1.2, PR-戊 1: the gate that reads both admissions, for the final ruleset. It runs on a hosted
// machine and says where the heavy jobs run (outcome.runner) and whether the nodes run them once more as a shadow
// (outcome.node_shadow):
//   the hosted admission (whimwren-admission-verified of App 5164952) green  -> "hosted"; the shadow when the node admission is green too
//   it is not green and the node admission (whimwren-work-admission of App 5368905) is   -> "self-hosted", no shadow
//   neither                                                                             -> not admitted
// In node mode the hosted admission is the unfinished "由列车落地" check (appCheck below): not green, so the node admission decides.
// The gate waits for the node admission only when the hosted check says one is coming (its mode line: node-shadow=expected, or the
// unfinished check), within the wait of the independent source; hosted mode with no node waits for nothing.
export const EITHER_GATE_SOURCE = "either-admission";
// The admission mode (§4.2): one fact Whimwren holds, with a generation that grows on every turn. The hosted admission asks for it
// before it posts, through the verify endpoint (PR-甲, migration 20261130120000_admission_mode_v1, ci_admission_inquiry_v1):
//   whimwren_work_verify_v1 { action: "admission_mode", scope: "project:<id>", repository_id, [pr, head_sha, [claim_id, claim_fence,
//     execution_epoch]], [rejudged: [head_sha]], [visibility] }
//     -> { status: "ok", admission_mode, mode_generation, node_admission, ask_again_at?, rejudge: [{ pr, head_sha, mode_generation, mode }] }
//        node_admission "leased" | "issued": a node is admitting this head. ask_again_at: ask again then (Whimwren counts the lease
//        cycles in which nobody claimed this head's node admission by being asked, and turns the mode back itself).
//        rejudge: the in-flight heads this generation has not judged yet; rejudged: the heads of it that are done.
// Fail closed (review of a2040e3ae): only an answer with status ok and a mode is a mode. A refusal, a service that does not know the
// action, any 4xx or 5xx, a value that is no mode, a lost connection: unread, and the hosted admission is not posted. The order is
// kept outside this file: PR-甲 is in force before the workflow hands ADMISSION_SCOPE to the step that posts (PR-戊 2).
export const ADMISSION_MODE_ACTION = "admission_mode";
// PLAN-public-train-parallel-20261130 §1: the third mode, the train on hosted machines (the repository is public). A head the
// hosted admission admits gets the same unfinished check as in node mode, its mode line ending in " admitted"; the gate takes that
// for the admission and names the hosted machines. A head it does not admit gets the completed failure.
export const HOSTED_TRAIN_MODE = "hosted_train";
export const TRAIN_ADMITTED_TITLE = "已准入，由列车落地";
export const ADMISSION_MODES = Object.freeze(["hosted", HOSTED_TRAIN_MODE]);
export const TRAIN_LANDS_TITLE = "由列车落地";
const ADMISSION_MODE_LINE = /^admission-mode: (hosted|hosted_train) generation=(0|[1-9][0-9]{0,14}) node-shadow=(expected|none)( admitted)?$/m;
// The mode a hosted admission check was posted in, as one line of its summary: the gate reads node-shadow from it, and the list
// of a generation is cleared once by it (clearAdmissionRejudge).
export const admissionModeLine = (mode, admitted = false) => `admission-mode: ${mode.mode} generation=${mode.generation} node-shadow=${mode.node_expected ? "expected" : "none"}${admitted ? " admitted" : ""}`;
// The unfinished hosted admission of a head the hosted train mode admitted.
export const trainAdmittedCheck = (check) => {
  if (!check || check.status === "completed") return false;
  const line = parseAdmissionModeLine(check.output && check.output.summary);
  return Boolean(line) && line.mode === HOSTED_TRAIN_MODE && line.admitted;
};
export function parseAdmissionModeLine(summary) {
  const match = ADMISSION_MODE_LINE.exec(typeof summary === "string" ? summary : "");
  return match ? { mode: match[1], generation: Number(match[2]), node_expected: match[3] === "expected", admitted: match[4] !== undefined } : null;
}
// The one job of the workflow that is the gate; every other job of the run is
// a heavy job (independentRepairRerun).
export const INDEPENDENT_GATE_JOB_NAME = "admission-gate";
// The independent CI's native-work-admission ids: v1 (<job id>:f<fence>:e<epoch>:a<attempt>) and
// Source v2 (src/job-v2.mjs admissionExternalIdV2: v2:<job id>:a<1|2>:c<claim prefix>:f<fence>:e<epoch>).
const INDEPENDENT_NATIVE_ADMISSION_ID = /^independent-ci:native-work-admission:(?:[a-f0-9]{64}:f[1-9][0-9]{0,9}:e[1-9][0-9]{0,9}:a[1-9][0-9]{0,9}|v2:[a-f0-9]{64}:a[12]:c[a-f0-9]{8}:f[1-9][0-9]{0,9}:e[1-9][0-9]{0,9})$/;
export async function independentAdmissionCheck(fetchImpl, env, repository, headSha, prNumber) {
  // check-runs?check_name= 只收单名，所以每个名字各读一遍，全部收完后在本地按集合筛、按 id 排序取最新一条。App id 守卫仍在这里。
  const checks = [];
  for (const name of INDEPENDENT_ADMISSION_CHECKS) {
    try {
      const listed = await githubPaged(fetchImpl, env,
        `/repos/${repository}/commits/${headSha}/check-runs?check_name=${name}&filter=all`, "check_runs");
      checks.push(...(Array.isArray(listed) ? listed : []));
    } catch (error) {
      if (/ returned 403$/.test(String(error && error.message))) throw new Error(`${error.message}: the admission-gate job needs \`checks: read\``);
      throw error;
    }
  }
  const newest = checks
    .filter((check) => check && INDEPENDENT_ADMISSION_CHECKS.includes(check.name) && check.head_sha === headSha
      && check.app && Number(check.app.id) === INDEPENDENT_ADMISSION_APP_ID)
    .sort((a, b) => Number(b.id) - Number(a.id))[0] ?? null;
  if (!newest || newest.status !== "completed") return { settled: false, check: newest };
  const named = [...String((newest.output && newest.output.summary) ?? "").matchAll(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([0-9]{1,10})(?![0-9])/g)]
    .filter((match) => match[1].toLowerCase() === String(repository).toLowerCase()).map((match) => Number(match[2]));
  const bound = INDEPENDENT_NATIVE_ADMISSION_ID.test(String(newest.external_id ?? "")) &&
    named.length > 0 && named.every((number) => number === Number(prNumber));
  return { settled: true, check: newest, bound, admitted: bound && newest.conclusion === "success" };
}

// Task 2fb32dc7 (PLAN-train-full-and-gate-poll-20261125 §2.3): the admission side says on the PR page, under its
// resident-queue/<node> status, when it will not propose this head (behind main under github-merge landing, or a stale PR base;
// the resident package's src/pr-status.mjs#describe). The head is fixed and main only moves on, so that admission is not
// coming: the gate stops polling and ends not admitted instead of holding its runner for the whole wait; the robot's new head runs
// again. Only ever stricter, so who posted the status does not matter: it can end a wait, never admit. The newest resident-queue/
// status decides (GitHub lists a commit's statuses newest first). One read without retries per poll: an error or any other text
// (another node's, an older or a newer sentence) keeps the wait as before.
// The held texts: pr-status.mjs writes them and holds the block between the held-texts marks byte for byte (the gate imports nothing
// outside scripts/ci, that package nothing from scripts/ci); the admission self-tests lock the two.
// held-texts: begin
const HELD_TEXTS = Object.freeze({
  'merge-main': behindBy => `落后 main ${behindBy} 个提交：轮到时机器人合入 main，不用手工合（没开自动合入的先开）`,
  'push-any-commit': () => '已包含 main，但 PR 的基准还是旧的：推一个任意提交即可',
});
const HELD_NUMBER = '\u0000';
const HELD_PATTERNS = Object.entries(HELD_TEXTS).map(([hint, text]) =>
  [hint, new RegExp(`^${text(HELD_NUMBER).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(HELD_NUMBER, '[0-9]{1,10}')}$`, 'u')]);
// { hint, text }: the held part of a PR page text (text is that part alone: a fixed sentence and digits), or null.
export function heldPartOf(description) {
  if (typeof description !== 'string' || description.length > 1000) return null;
  for (const part of description.split('；')) for (const [hint, pattern] of HELD_PATTERNS) if (pattern.test(part)) return { hint, text: part };
  return null;
}
// held-texts: end
export const RESIDENT_STATUS_CONTEXT_PREFIX = "resident-queue/";
export async function residentHeldHint(fetchImpl, env, repository, headSha) {
  try {
    const statuses = await githubJson(fetchImpl[RETRY_ORIGINAL] ?? fetchImpl, env, `/repos/${repository}/commits/${headSha}/statuses?per_page=100`);
    if (!Array.isArray(statuses)) return null;
    const newest = statuses.find((status) => status && typeof status.context === "string" && status.context.startsWith(RESIDENT_STATUS_CONTEXT_PREFIX));
    return heldPartOf(newest && newest.description);
  } catch {
    return null;
  }
}
// 提交 D (PLAN-claim-pr-binding-20261125 §3): a gate that ends with no Native check at all quotes why, in the admission side's own
// words: each resident-queue/<node>'s newest text on the head (CLAIM_NOT_CURRENT and what to do, a wait, a stop), into the reason,
// so the annotation and the step summary say it. Text only, like residentHeldHint: never admits, never ends a wait; one read
// without retries; a failure or no such status leaves the reason word for word. scripts/runner/whimwren-runner-job-started.mjs holds
// the same residentSaying (a test compares them).
export function residentSaying(statuses) {
  if (!Array.isArray(statuses)) return "";
  const oneLine = (value, max) => { const text = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`; };
  const newest = new Map();
  for (const status of statuses.filter((s) => s && typeof s.context === "string" && s.context.startsWith(RESIDENT_STATUS_CONTEXT_PREFIX))
    .sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0))) if (!newest.has(status.context)) newest.set(status.context, status.description);
  return [...newest].filter(([, description]) => typeof description === "string" && description.trim()).slice(0, 3)
    .map(([context, description]) => `${oneLine(context, 80)}: ${oneLine(description, 200)}`).join("; ");
}
export async function residentStatusSaying(fetchImpl, env, repository, headSha) {
  try {
    return residentSaying(await githubJson(fetchImpl[RETRY_ORIGINAL] ?? fetchImpl, env, `/repos/${repository}/commits/${headSha}/statuses?per_page=100`));
  } catch {
    return "";
  }
}

export async function independentRepairRerun({ fetchImpl, env, pr, head = pr?.head.sha, attempt, self }) {
  const repository = env.GITHUB_REPOSITORY;
  const runId = env.GITHUB_RUN_ID;
  if (!/^[0-9a-f]{40}$/.test(head ?? "") || self?.head_sha !== head || Number(self.run_attempt) !== attempt)
    return { allowed: false, reason: `run ${runId} is not attempt ${attempt} of a run of ${head}` };
  return requiredTestsRepairHistory({ repository, runId, head, attempt, workflowId: self.workflow_id,
    read: route => githubJson(fetchImpl, env, route), readLog: route => githubText(fetchImpl, env, route) });
}

async function independentGateOutcome({ env, event, fetchImpl, outcome, pr, attempt, independent, limit, self, held = null }) {
  const what = `${INDEPENDENT_ADMISSION_CHECK} of App ${INDEPENDENT_ADMISSION_APP_ID} for #${pr.number} on ${pr.head.sha}`;
  outcome.admission_source = INDEPENDENT_GATE_SOURCE;
  outcome.automation_self_hosted = false;
  const check = independent && independent.check;
  let repair = null;
  if (check) outcome.admission_run = { id: check.id, status: check.status, conclusion: check.conclusion ?? null,
    html_url: check.html_url ?? null, source: what };
  if (!independent || !independent.settled) {
    outcome.verdict = "ADMISSION_PENDING";
    if (held) outcome.reasons.push(`${what}: 准入方不提议（${held.hint}）：${held.text}；机器人带上来后新 head 重新跑`);
    else {
      // 提交 D: no check at all; the admission side's own words say why (residentStatusSaying). Text only.
      const saying = check ? "" : await residentStatusSaying(fetchImpl, env, env.GITHUB_REPOSITORY, pr.head.sha);
      outcome.reasons.push(`${what}: ${check ? `check ${check.id} still ${check.status}` : "has posted no check"} after ${limit}s`
        + `${saying ? `; admission side's status: ${saying}` : ""}`);
    }
  } else if (!independent.bound) {
    outcome.verdict = "REJECTED";
    outcome.reasons.push(`${what}: check ${check.id} does not bind this pull request (external_id or summary)`);
  } else if (!independent.admitted) {
    outcome.verdict = "REJECTED";
    outcome.reasons.push(`${what} ${check.id} concluded ${check.conclusion}`);
  } else if (!pr.base || !pr.base.repo || pr.base.ref !== pr.base.repo.default_branch) {
    outcome.verdict = "REJECTED";
    outcome.reasons.push("the independent CI admits only pull requests into the default branch");
  } else if (attempt && !(repair = await independentRepairRerun({ fetchImpl, env, pr, attempt, self })).allowed) {
    outcome.verdict = "RERUN_REFUSED";
    outcome.reasons.push(`run attempt ${attempt}: required-tests repair refused (${repair.reason})`);
  } else if (!await executionEpochCurrent(fetchImpl, env, env.GITHUB_WORKSPACE, {
    repository: env.GITHUB_REPOSITORY, head_sha: pr.head.sha, pr_ref: outcome.pr_ref, target_branch: pr.base.ref,
  })) {
    outcome.verdict = "REJECTED";
    outcome.reasons.push("work_claim_execution_epoch_stale");
  } else {
    outcome.verdict = "ADMITTED";
    outcome.admitted = true;
    if (repair) outcome.repair_rerun = { attempt, earlier_attempts: repair.attempts };
  }
  if (outcome.admitted && automationRouteRequested({ env, run: self })) {
    const route = await qualifyTrustedAutomationRoute({ env, event: { ...event, pull_request: pr }, run: self,
      currentAdmission: check, read: route => githubJson(fetchImpl, env, route) });
    outcome.automation_route = route;
    if (!route.qualified) {
      outcome.admitted = false;
      outcome.verdict = "REJECTED";
      outcome.reasons.push(`trusted_automation_route:${route.reason}`);
    } else if (!await executionEpochCurrent(fetchImpl, env, env.GITHUB_WORKSPACE, {
      repository: env.GITHUB_REPOSITORY, head_sha: pr.head.sha, pr_ref: outcome.pr_ref, target_branch: pr.base.ref,
    })) {
      outcome.automation_route = { ...route, qualified: false, reason: "execution_epoch_changed" };
      outcome.admitted = false;
      outcome.verdict = "REJECTED";
      outcome.reasons.push("work_claim_execution_epoch_stale");
    } else outcome.automation_self_hosted = true;
  }
  return outcome;
}

// Re-review 2, N3c: the pull_requests list of a run names every open pull
// request with that head, not the one that triggered it, so a pull request
// into another branch, whose copy of the admission workflow passes anything,
// could stand in. The trusted signal is the whimwren-admission-verified check of
// the whimwren-admission App on the head: its key lives in the whimwren-admission
// environment, which deploys from main only, and main's admission job checks
// out main and runs only for pull requests into main (re-review 6, B1). The
// gate job needs `checks: read` to read it.
export const ADMISSION_APP_ID = 5164952;

// A GitHub App login alone never qualifies candidate code for the internal
// pool. This observer is called only after the ordinary exact-head admission,
// execution epoch and rerun checks; it adds bounded main-refresh provenance.
export const AUTOMATION_BOT = Object.freeze({ id: 337003645, login: 'whimwren-admission[bot]', type: 'Bot' });
const WEB_FLOW = Object.freeze({ id: 19864447, login: 'web-flow', type: 'User' });
// The workflow GITHUB_TOKEN's identity: the train's automatic rerun of an admission-class run is triggered by it
// (Task 674630b7). Accepted as triggering_actor of a rerun only; run.actor stays AUTOMATION_BOT.
const ACTIONS_BOT = Object.freeze({ id: 41898282, login: 'github-actions[bot]', type: 'Bot' });
const APP_ID = ADMISSION_APP_ID;
const SHA = /^[a-f0-9]{40}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const identity = (value, expected) => value?.id === expected.id && value?.type === expected.type && value?.login === expected.login;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const denied = reason => ({ qualified: false, reason });
class RouteRefusal extends Error {}
const requireProof = (condition, reason) => { if (!condition) throw new RouteRefusal(reason); };

export function automationRouteRequested({ env, run }) {
  return run?.actor?.type === 'Bot' || run?.actor?.id === AUTOMATION_BOT.id ||
    run?.actor?.login === AUTOMATION_BOT.login || /\[bot\]$/.test(env.GITHUB_ACTOR ?? '');
}

function checkFor(check, head, prNumber) {
  const externalId = String(check?.external_id ?? '');
  const match = EXTERNAL_ID.exec(externalId);
  return positive(check?.id) && isCheckName(check.name, APP_CHECK_NAME) && check.app?.id === APP_ID &&
    check.app?.slug === 'whimwren-admission' && check.head_sha === head &&
    match !== null && match[0] === externalId && positive(prNumber) &&
    Number(match[1]) === prNumber && positive(Number(match[2]));
}
// Native admission has no GitHub Actions origin run. Bind its registered App,
// immutable Native external id, exact head and every named PR instead.
function nativeCheckFor(check, head, repository, prNumber) {
  const named = [...String(check?.output?.summary ?? '').matchAll(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([0-9]{1,10})(?![0-9])/g)]
    .filter(match => match[1].toLowerCase() === repository.toLowerCase()).map(match => Number(match[2]));
  return positive(check?.id) && INDEPENDENT_ADMISSION_CHECKS.includes(check.name) && check.app?.id === INDEPENDENT_ADMISSION_APP_ID &&
    check.head_sha === head && INDEPENDENT_NATIVE_ADMISSION_ID.test(String(check.external_id ?? '')) &&
    positive(prNumber) && named.length > 0 && named.every(number => number === prNumber);
}
function successful(check) { return check.status === 'completed' && check.conclusion === 'success'; }
function boundedChecks(value) {
  requireProof(Number.isSafeInteger(value?.total_count) && value.total_count >= 0 && value.total_count < 100 &&
    Array.isArray(value.check_runs) && value.check_runs.length === value.total_count, 'check_listing_incomplete');
  return value.check_runs;
}
function samePRFields(pr, { repository, number, head, base, branch, owner }) {
  return pr?.number === number && identity(pr.user, owner) &&
    pr.head?.sha === head && pr.head.ref === branch && pr.head.repo?.full_name === repository &&
    pr.base?.sha === base && pr.base.ref === 'main' && pr.base.repo?.full_name === repository;
}
function samePR(pr, context) { return pr?.state === 'open' && samePRFields(pr, context); }
// 戊 (FABLE-main-push-same-tree-parallel-20261123 §7): the same PR, merged with this very head.
function mergedAsIs(pr, context) {
  return pr?.state === 'closed' && pr.merged === true && SHA.test(pr.merge_commit_sha ?? '') && samePRFields(pr, context);
}
// The PR as it is now. Open: null, and the caller compares main's tip with the base as before. Merged with this very
// head (when the admission is the last required check, GitHub merges within seconds, while the gate polls every
// 30 s): its merge commit must have exactly the parents [base, head]; that is the after-the-fact proof of "open, and
// main's tip at the base", since the first parent of GitHub's merge commit is main's tip when it merged. Anything
// else (closed unmerged, another head, a squash, a first parent that is not the base) is refused as before.
async function livePR(read, repository, context) {
  const live = await read(`/repos/${repository}/pulls/${context.number}`);
  if (samePR(live, context)) return null;
  requireProof(mergedAsIs(live, context), 'live_pr_changed');
  const merge = await read(`/repos/${repository}/commits/${live.merge_commit_sha}`);
  const parents = merge?.parents?.map(parent => parent?.sha);
  requireProof(merge?.sha === live.merge_commit_sha && parents?.length === 2 && parents[1] === context.head, 'live_pr_changed');
  requireProof(parents[0] === context.base, 'main_tip_changed');
  return live.merge_commit_sha;
}

// read is the gate's authenticated, GET-only GitHub JSON reader. Returned
// evidence contains identifiers only; payloads, credentials and exception text
// never enter route diagnostics. An unavailable observation is a refusal.
export async function qualifyTrustedAutomationRoute({ env, event, run, currentAdmission, read }) {
  let reason = 'automation_route_unavailable';
  try {
    const repository = env.GITHUB_REPOSITORY;
    requireProof(typeof repository === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) &&
      env.GITHUB_REPOSITORY_OWNER === repository.split('/')[0] && typeof read === 'function', 'repository_identity');
    // Whimwren 改名（B7-1c-b）：两处名字判等都改集合判断（新旧都认），app.id 守卫不变。
    const native = gateSetting(env, 'SOURCE') === INDEPENDENT_GATE_SOURCE &&
      INDEPENDENT_ADMISSION_CHECKS.includes(currentAdmission?.name) && currentAdmission?.app?.id === INDEPENDENT_ADMISSION_APP_ID;
    const admissionNames = native ? INDEPENDENT_ADMISSION_CHECKS : [APP_CHECK_NAME];
    const validCheck = (check, head, number) => native ? nativeCheckFor(check, head, repository, number) : checkFor(check, head, number);
    const pr = event?.pull_request;
    requireProof(env.GITHUB_EVENT_NAME === 'pull_request' && event?.action === 'synchronize' &&
      positive(pr?.number) && SHA.test(pr.head?.sha ?? '') && SHA.test(pr.base?.sha ?? '') &&
      typeof pr.head?.ref === 'string' && pr.head.ref.length > 0, 'refresh_event_identity');
    const attempt = Number(env.GITHUB_RUN_ATTEMPT ?? '1');
    requireProof(positive(run?.id) && String(run.id) === env.GITHUB_RUN_ID && positive(attempt) &&
      run.run_attempt === attempt && run.event === 'pull_request' && run.head_sha === pr.head.sha &&
      run.head_branch === pr.head.ref && run.repository?.full_name === repository &&
      run.head_repository?.full_name === repository && /^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(run.path ?? '') &&
      env.GITHUB_REF === `refs/pull/${pr.number}/merge` && env.GITHUB_HEAD_REF === pr.head.ref &&
      env.GITHUB_BASE_REF === 'main', 'native_run_identity');
    requireProof(identity(run.actor, AUTOMATION_BOT) && env.GITHUB_ACTOR === AUTOMATION_BOT.login,
      'automation_actor_identity');
    requireProof(validCheck(currentAdmission, pr.head.sha, pr.number) && successful(currentAdmission), 'current_admission_identity');
    const repo = await read(`/repos/${repository}`);
    const owner = repo?.owner;
    requireProof(repo?.full_name === repository && repo.default_branch === 'main' && positive(owner?.id) &&
      owner.login === env.GITHUB_REPOSITORY_OWNER && owner.type === 'User', 'repository_owner_identity');
    const context = { repository, number: pr.number, head: pr.head.sha, base: pr.base.sha, branch: pr.head.ref, owner };
    requireProof(samePR(pr, context), 'owner_pr_identity');
    requireProof(run.triggering_actor?.login === env.GITHUB_TRIGGERING_ACTOR &&
      (attempt === 1 ? identity(run.triggering_actor, AUTOMATION_BOT) :
        [AUTOMATION_BOT, owner, ACTIONS_BOT].some(allowed => identity(run.triggering_actor, allowed))), 'triggering_actor_identity');
    if (await livePR(read, repository, context) === null) {
      const main = await read(`/repos/${repository}/branches/main`);
      requireProof(main?.name === 'main' && main.commit?.sha === pr.base.sha, 'main_tip_changed');
    }
    const commit = await read(`/repos/${repository}/commits/${pr.head.sha}`);
    const parents = commit?.parents?.map(parent => parent?.sha);
    requireProof(commit?.sha === pr.head.sha && parents?.length === 2 && parents.every(parent => SHA.test(parent ?? '')) &&
      parents[0] !== parents[1] && !parents.includes(pr.head.sha) && parents[1] === pr.base.sha, 'refresh_parents');
    requireProof(identity(commit.author, AUTOMATION_BOT) && identity(commit.committer, WEB_FLOW), 'refresh_platform_identity');
    const verification = commit.commit?.verification;
    requireProof(SHA.test(commit.commit?.tree?.sha ?? '') && verification?.verified === true && verification.reason === 'valid' &&
      typeof verification.signature === 'string' && verification.signature.length > 0 &&
      typeof verification.payload === 'string' && verification.payload.startsWith(
        `tree ${commit.commit.tree.sha}\nparent ${parents[0]}\nparent ${parents[1]}\n`), 'refresh_signature');
    const mergedAt = timestamp(commit.commit?.committer?.date), createdAt = timestamp(run.created_at);
    requireProof(mergedAt !== null && createdAt !== null && mergedAt <= createdAt, 'refresh_time');
    // check-runs?check_name= 只收单名：读侧每个名字各读一遍，收完在本地按集合筛、按 id 取最新（B7-1c-b）。
    const readAdmissionChecks = async head => {
      const checks = [];
      for (const name of admissionNames) {
        checks.push(...boundedChecks(await read(`/repos/${repository}/commits/${head}/check-runs?check_name=${name}&filter=all&per_page=100`)));
      }
      return checks;
    };
    // FABLE-scaffold-shadow-fix-20261122 §2 A: under Native the earlier head's
    // admission is not read. The current head's exact Native admission (claim,
    // authorization, write_set, Grant of this head) and the main-only
    // attestation below decide, as for a head the author refreshed and pushed;
    // a behind protected head is never admitted, so requiring it refused every
    // bot refresh of one. The legacy branch keeps the earlier-head proof.
    const prior = native ? null : (await readAdmissionChecks(parents[0])).filter(check => {
      const finished = timestamp(check.completed_at);
      return validCheck(check, parents[0], pr.number) && successful(check) && finished !== null && finished <= mergedAt;
    }).sort((a, b) => b.id - a.id)[0];
    // This earlier successful check proves provenance only. It cannot replace
    // the current head's live admission, epoch or rerun authorization.
    if (!native) requireProof(prior, 'prior_pr_admission_missing');
    let priorRunId = null;
    if (native) {
      // The existing main-only App attests the exact two-parent refresh. A
      // Native check is not an Actions run and must never be parsed as one.
      const attestations = [];
      for (const name of MAIN_MERGE_CHECK_NAMES)
        attestations.push(...boundedChecks(await read(`/repos/${repository}/commits/${pr.head.sha}/check-runs?check_name=${name}&filter=all&per_page=100`)));
      const attestation = attestations.filter(check => MAIN_MERGE_CHECK_NAMES.includes(check.name) &&
        check.app?.id === APP_ID && check.head_sha === pr.head.sha).sort((a, b) => b.id - a.id)[0];
      const subject = parseMainMergeExternalId(attestation?.external_id);
      requireProof(successful(attestation ?? {}) && subject?.pr === pr.number && subject.from === parents[0] && subject.main === parents[1],
        'main_refresh_attestation_missing');
    } else {
      priorRunId = Number(EXTERNAL_ID.exec(prior.external_id)?.[2]);
      requireProof(positive(priorRunId), 'prior_admission_origin');
      const priorRun = await read(`/repos/${repository}/actions/runs/${priorRunId}`);
      requireProof(positive(priorRunId) && priorRun?.id === priorRunId && priorRun.event === 'pull_request_target' &&
        priorRun.path === `.github/workflows/${ADMISSION_WORKFLOW}` && priorRun.status === 'completed' &&
        priorRun.conclusion === 'success' && priorRun.repository?.full_name === repository &&
        priorRun.head_repository?.full_name === repository && timestamp(priorRun.created_at) !== null &&
        timestamp(priorRun.created_at) <= timestamp(prior.completed_at) &&
        (identity(priorRun.actor, owner) || identity(priorRun.actor, AUTOMATION_BOT)), 'prior_admission_origin');
    }
    const latest = (await readAdmissionChecks(pr.head.sha)).filter(check =>
      (native ? INDEPENDENT_ADMISSION_CHECKS.includes(check?.name) && check?.app?.id === INDEPENDENT_ADMISSION_APP_ID && check?.head_sha === pr.head.sha : validCheck(check, pr.head.sha, pr.number))).sort((a, b) => b.id - a.id)[0];
    requireProof(latest?.id === currentAdmission.id && validCheck(latest, pr.head.sha, pr.number) && successful(latest), 'current_admission_changed');
    await livePR(read, repository, context);
    return { qualified: true, reason: 'admitted_owner_pr_signed_main_refresh', run_id: run.id, run_attempt: attempt,
      pr_number: pr.number, head_sha: pr.head.sha, previous_head_sha: parents[0], main_sha: parents[1],
      actor_id: AUTOMATION_BOT.id, prior_check_id: prior?.id ?? null, prior_admission_run_id: priorRunId,
      current_check_id: currentAdmission.id };
  } catch (error) {
    if (error instanceof RouteRefusal) reason = error.message;
    return denied(reason);
  }
}

// Re-review 3, N-R1: the App check is posted when an admission run ends, so
// until then an older success on the same head (a force-push back to an
// admitted commit, a reopened pull request, a second pull request with the
// same head) could stand in for it.
// Re-review 4, m1: main's admission run names its pull request and itself in
// the check's external_id ("pr:<number>:run:<run id>"), so a pull request with
// the same head cannot ride another pull request's admission.
// Re-review 5, n1: the check's posting time does not tell events apart (a pull
// request closed and reopened within two minutes), so the gate binds to the
// admission run of its own event instead. GitHub creates the runs of one event
// together (measured: within a second). The event's admission run is the newest
// main admission run (pull_request_target, this head) created no earlier than
// SAME_EVENT_MS before this run, leaving out runs whose check names another
// pull request. Only that run's check decides; while the run has posted
// nothing, the gate waits. The run list only locates the run: the authority
// stays the App check, which only main's admission run can post.
export const SAME_EVENT_MS = 15_000;
const EXTERNAL_ID = /^pr:([0-9]{1,10}):run:([0-9]{1,20})(?::publication:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/;
export function checkNamesPullRequest(check, prNumber) {
  const match = EXTERNAL_ID.exec(String((check && check.external_id) ?? ""));
  return Boolean(match) && Number(match[1]) === Number(prNumber);
}

export async function eventAdmissionCheck(fetchImpl, env, repository, headSha, since, prNumber) {
  const base = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
  // Whimwren rename B7 (readers accept both names): the App check under its old and its new name, one check_name query per
  // name (the API takes one name); the same check run read twice counts once.
  const listedChecks = [];
  for (const name of [APP_CHECK_NAME]) {
    const route = `/repos/${repository}/commits/${headSha}/check-runs?check_name=${name}&filter=all&per_page=100`;
    const response = await fetchImpl(`${base}${route}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "whimwren-work-admission",
      },
    });
    if (response.status === 403) {
      throw new Error(`GitHub API ${route} returned 403: the admission-gate job needs \`checks: read\``);
    }
    if (!response.ok) throw new Error(`GitHub API ${route} returned ${response.status}`);
    const body = await response.json();
    listedChecks.push(...((body && body.check_runs) || []));
  }
  // The newest App check of each admission run, with the pull request it names,
  // and the newest naming this pull request from any run (re-verification
  // included), which a re-run also has to pass (Merge Admission step 2).
  const posted = new Map();
  let newestForPr = null;
  const seenChecks = new Set();
  for (const check of listedChecks) {
    if (!check || seenChecks.has(check.id)) continue;
    seenChecks.add(check.id);
    if (!isCheckName(check.name, APP_CHECK_NAME) || check.head_sha !== headSha) continue;
    if (!check.app || Number(check.app.id) !== ADMISSION_APP_ID) continue;
    const match = EXTERNAL_ID.exec(String(check.external_id ?? ""));
    if (!match) continue;
    const prior = posted.get(match[2]);
    if (!prior || Number(check.id) > Number(prior.check.id)) posted.set(match[2], { check, pr: Number(match[1]) });
    if (Number(match[1]) === Number(prNumber) && (!newestForPr || Number(check.id) > Number(newestForPr.id))) newestForPr = check;
  }
  // A workflow that does not exist answers 404: no runs.
  const body = await githubJson(fetchImpl, env,
    `/repos/${repository}/actions/workflows/${ADMISSION_WORKFLOW}/runs?head_sha=${headSha}&event=pull_request_target&per_page=100`, { allowMissing: true });
  const runs = (body?.workflow_runs ?? [])
    .filter((run) => run?.path === undefined || run.path === `.github/workflows/${ADMISSION_WORKFLOW}`);
  const fresh = runs
    .filter((run) => run && run.event === "pull_request_target" && run.conclusion !== "skipped"
      && Date.parse(run.created_at) >= since - SAME_EVENT_MS)
    .sort((a, b) => (Date.parse(b.created_at) - Date.parse(a.created_at)) || (Number(b.id) - Number(a.id)));
  for (const run of fresh) {
    const entry = posted.get(String(run.id));
    if (entry && entry.pr !== Number(prNumber)) continue;
    return { run, check: entry ? entry.check : null, newestForPr };
  }
  return { run: null, check: null, newestForPr };
}

// Re-review 3, N-R3: a re-run replays the run's own workflow file and event,
// so one of a run from before the gates existed has no gate, and "re-run
// failed jobs" keeps the gate's earlier output. The gate refuses re-runs of
// branch dispatch runs; push a new commit instead.
// Merge Admission v0.1 §8 (step 2, Owner Decisions 77216370, 1b93760d): a
// pull request run's "Re-run all jobs" runs this gate again, which admits it
// only on the pull request's current head and only while the attempt is at
// most 1 + the reruns_per_head in the admission check's title. "Re-run failed
// jobs" does not run the gate again; the runner check refuses its heavy jobs.
export function rerunAttempt(env) {
  const attempt = Number.parseInt(String(env.GITHUB_RUN_ATTEMPT ?? "1"), 10);
  return Number.isInteger(attempt) && attempt > 1 ? attempt : null;
}
const RERUN_HOWTO = "re-runs are not admitted; push a new commit";
const PR_RERUN_HOWTO = "only \"Re-run all jobs\" of the current head's run, as many times as the whimwren-admission-verified title allows; push a new commit otherwise";

// The pull request as it is now, for a re-run (the event payload is the
// original one). GitHub lets a token with contents: read read it.
async function currentHeadOf(fetchImpl, env, pr) {
  let now;
  try {
    now = await githubJson(fetchImpl, env, `/repos/${env.GITHUB_REPOSITORY}/pulls/${pr.number}`);
  } catch (error) {
    return `pull request #${pr.number} could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
  if (!now || now.state !== "open") return `pull request #${pr.number} is ${now && now.state ? now.state : "unreadable"}`;
  if (!now.head || now.head.sha !== pr.head.sha) return `${pr.head.sha} is no longer the head of #${pr.number} (now ${now.head && now.head.sha})`;
  if (!now.base || now.base.ref !== pr.base.ref) return `#${pr.number} now targets ${now.base && now.base.ref}, not ${pr.base.ref}`;
  return null;
}

export async function gate({ env, event, eventName, fetchImpl, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() }) {
  const outcome = emptyOutcome(eventName);
  const retryBudget = { spentMs: 0 };
  fetchImpl = withGithubReadRetry(fetchImpl, env, { sleep, budget: retryBudget });
  if (eventName === "workflow_dispatch" && workflowFileOf(env) === REQUIRED_TESTS_WORKFLOW)
    return requiredTestsDispatchGate({ env, event, fetchImpl, sleep, now, outcome });
  if (eventName === "workflow_dispatch") return dispatchGate({ env, event, fetchImpl, now, outcome });
  const attempt = rerunAttempt(env);
  if (attempt && eventName === "push" && STAGING_REPAIR_REFS.has(env.GITHUB_REF)
    && workflowFileOf(env) === REQUIRED_TESTS_WORKFLOW)
    return stagingRepairGate({ env, fetchImpl, outcome, attempt });
  if (!attempt && eventName === "push" && env.GITHUB_REF === "refs/heads/main") {
    const reused = await mainPushTreeReuse({ env, fetchImpl, sleep });
    if (reused && reused.run_heavy === false) {
      outcome.verdict = "TREE_ALREADY_TESTED";
      outcome.head_sha = env.GITHUB_SHA;
      outcome.tree_reuse = reused;
      outcome.reasons = [`main push ${env.GITHUB_SHA}: tree ${reused.tested_tree} already passed ${workflowFileOf(env)} `
        + `in run ${reused.source_run_id} attempt ${reused.source_attempt} of PR #${reused.source_pr}; `
        + `prior PR evidence only, the skipped heavy jobs do not qualify this main commit; "Re-run all jobs" runs them`];
      return outcome;
    }
    // 甲2 (FABLE-same-tree-main-push-redesign-20261123 §3): the merged head's run of this very tree is still going
    // and its gate was seen to admit it (scaffold: its heavy jobs start after the merge). That run is the tree's one
    // real run; this push runs no heavy job. Not a pass: run_heavy stays true and nothing here claims one. A gate
    // still deciding, a refusal or a failed job comes back as another code and takes the notice below.
    if (reused && reused.run_heavy === true && reused.reason === "pr_run_in_flight") {
      outcome.verdict = "TREE_RUN_IN_FLIGHT";
      outcome.head_sha = env.GITHUB_SHA;
      outcome.tree_reuse = reused;
      outcome.reasons = [`main push ${env.GITHUB_SHA}: tree ${reused.tested_tree} is being tested by ${workflowFileOf(env)} `
        + `in run ${reused.source_run_id} attempt ${reused.source_attempt} of PR #${reused.source_pr} `
        + `(${reused.source_status}; its gate admitted, ${reused.source_jobs} jobs listed); `
        + `that run is this tree's one real run, so the heavy jobs do not run here; "Re-run all jobs" runs them`];
      return outcome;
    }
    if (reused) outcome.notices.push(`main push tree reuse: ${reused.reason}; the heavy jobs run`);
  }
  if (!PR_EVENTS.has(eventName)) {
    outcome.admitted = true;
    outcome.verdict = "NOT_APPLICABLE";
    outcome.reasons = [`event ${eventName} is not an admission subject`];
    return outcome;
  }
  const pr = event && event.pull_request;
  if (!pr || !pr.head || !pr.base) throw new Error("pull_request payload is missing head/base.");
  outcome.head_sha = pr.head.sha;
  outcome.base_sha = pr.base.sha;
  outcome.pr_ref = `${env.GITHUB_REPOSITORY}#${pr.number}`;
  // A fork pull request, like any other, follows the App check that main's
  // admission run posts; the gate reads no repository variable.
  const source = gateSetting(env, 'SOURCE');
  if (source !== undefined && source !== "" && source !== INDEPENDENT_GATE_SOURCE && source !== EITHER_GATE_SOURCE)
    throw new Error(`unknown admission gate source ${JSON.stringify(String(source)).slice(0, 80)}`);
  const independentSource = source === INDEPENDENT_GATE_SOURCE;
  const eitherSource = source === EITHER_GATE_SOURCE;
  const nodeWait = independentSource || eitherSource;
  const maxWait = nodeWait ? INDEPENDENT_GATE_WAIT_SECONDS : GATE_WAIT_SECONDS;
  const pollSeconds = nodeWait ? INDEPENDENT_GATE_POLL_SECONDS : GATE_POLL_SECONDS;
  const waitSeconds = Number.parseInt(gateSetting(env, 'WAIT_SECONDS') ?? "", 10);
  // The independent source may be configured above its default, up to the
  // ceiling its registered job can hold; the default gate only lowers its wait.
  const ceiling = nodeWait ? INDEPENDENT_GATE_WAIT_CEILING_SECONDS : maxWait;
  const limit = Number.isInteger(waitSeconds) && waitSeconds >= 0
    ? Math.min(waitSeconds, ceiling) : maxWait;
  try {
    if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set.");
    if (attempt) {
      const stale = await currentHeadOf(fetchImpl, env, pr);
      if (stale) {
        outcome.verdict = "RERUN_REFUSED";
        outcome.reasons.push(`run attempt ${attempt}: ${stale}; ${PR_RERUN_HOWTO}`);
        throw Object.assign(new Error("refused"), { refused: true });
      }
    }
    if (!/^[0-9]{1,20}$/.test(String(env.GITHUB_RUN_ID ?? ""))) throw new Error("GITHUB_RUN_ID is not set.");
    const self = await githubJson(fetchImpl, env, `/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`);
    const since = Date.parse(self && self.created_at);
    if (!Number.isFinite(since)) throw new Error(`run ${env.GITHUB_RUN_ID} has no created_at.`);
    let found = { run: null, check: null };
    let independent = null;
    let held = null;
    let hostedGreen = false;
    const what = `${APP_CHECK_NAME} of App ${ADMISSION_APP_ID} for #${pr.number} from the admission run of this event (created since ${self.created_at} less ${SAME_EVENT_MS / 1000}s)`;
    for (let waited = 0; ;) {
      let settled;
      if (independentSource || eitherSource) {
        // Task f79929d9 (修订 12): the independent source reads the hosted admission of this event as the either source does. Its read
        // is an addition there: one that fails counts as no hosted admission yet (noted once), and Native decides as before.
        if (eitherSource) found = await eventAdmissionCheck(fetchImpl, env, env.GITHUB_REPOSITORY, pr.head.sha, since, pr.number);
        else {
          try { found = await eventAdmissionCheck(fetchImpl, env, env.GITHUB_REPOSITORY, pr.head.sha, since, pr.number); } catch (error) {
            found = { run: null, check: null };
            const notice = `hosted_admission_unread: ${error instanceof Error ? error.message : String(error)}`;
            if (!outcome.notices.includes(notice)) outcome.notices.push(notice);
          }
        }
        independent = await independentAdmissionCheck(fetchImpl, env, env.GITHUB_REPOSITORY, pr.head.sha, pr.number);
        const hosted = found.check;
        // Hosted train mode: the unfinished check of an admitted head is the admission (no node is waited for).
        const trainAdmitted = trainAdmittedCheck(hosted);
        const unfinished = Boolean(hosted) && hosted.status !== "completed" && !trainAdmitted;
        const hostedDone = Boolean(hosted) && !unfinished && (trainAdmitted || !attempt || !found.run || found.run.status === "completed");
        hostedGreen = hostedDone && (trainAdmitted || hosted.conclusion === "success");
        const nodeExpected = unfinished || (Boolean(hosted) && parseAdmissionModeLine(hosted.output && hosted.output.summary)?.node_expected === true);
        const hostedSettled = (hostedDone || unfinished) && !nodeExpected;
        // Either: the hosted admission always comes and is waited for. Independent: Native settling still decides at once, as before.
        settled = eitherSource ? (hostedDone || unfinished) && (independent.settled || !nodeExpected) : independent.settled || hostedSettled;
      } else {
        found = await eventAdmissionCheck(fetchImpl, env, env.GITHUB_REPOSITORY, pr.head.sha, since, pr.number);
        // On a re-run the admission run may itself be running again under its
        // old id, with its previous attempt's check posted: wait for it to end.
        settled = found.check && found.check.status === "completed" && (!attempt || !found.run || found.run.status === "completed");
      }
      // The pauses of retried GitHub reads count into the wait.
      const used = waited + retryBudget.spentMs / 1000;
      if (settled || used >= limit) break;
      // The admission side said it will not propose this head: no admission is coming (residentHeldHint).
      if (nodeWait && (held = await residentHeldHint(fetchImpl, env, env.GITHUB_REPOSITORY, pr.head.sha))) break;
      const delay = Math.min(pollSeconds, limit - used);
      await sleep(delay * 1000);
      waited += delay;
    }
    // The hosted admission not green: the node admission decides (independentGateOutcome), and under the either source the heavy
    // jobs run on the nodes. A finished hosted refusal with no green node admission is the refusal. Task f79929d9: the independent
    // source is judged the same way; it only keeps its own admission_source and never sets runner or node_shadow.
    if ((independentSource || eitherSource) && !hostedGreen) {
      const hosted = found.check;
      if (hosted && hosted.status === "completed" && !(independent && independent.settled && independent.admitted)) {
        outcome.admission_source = eitherSource ? EITHER_GATE_SOURCE : INDEPENDENT_GATE_SOURCE;
        outcome.admission_run = { id: hosted.id, status: hosted.status, conclusion: hosted.conclusion ?? null, html_url: hosted.html_url ?? null, source: what };
        outcome.verdict = "REJECTED";
        outcome.reasons.push(`${what} ${hosted.id} concluded ${hosted.conclusion}`);
        return outcome;
      }
      const decided = await independentGateOutcome({ env, event, fetchImpl, outcome, pr, attempt, independent, limit, self, held });
      if (eitherSource && decided.admitted) { decided.runner = "self-hosted"; decided.node_shadow = false; }
      return decided;
    }
    // Merge Admission step 2 (review MINOR-3/4): on a re-run, the newest
    // check for this pull request on this head decides, whichever admission
    // run (or re-verification) posted it: every later check is a later
    // judgement of the same head.
    // (postAppCheck only ever posts completed checks, so an unfinished newer
    // one does not occur.)
    const newer = attempt && found.check && found.newestForPr && found.newestForPr.status === "completed"
      && Number(found.newestForPr.id) > Number(found.check.id) ? found.newestForPr : null;
    const run = newer ?? found.check;
    if (run) {
      outcome.admission_run = { id: run.id, status: run.status, conclusion: run.conclusion ?? null, html_url: run.html_url ?? null,
        workflow_run_id: found.run.id, source: what };
    }
    if (!found.run) {
      outcome.verdict = "NO_ADMISSION_RUN";
      outcome.reasons.push(`no ${what} on ${pr.head.sha} within ${limit}s`);
    } else if ((independentSource || eitherSource) && trainAdmittedCheck(run)) {
      outcome.verdict = "ADMITTED";
      outcome.admitted = true;
    } else if (!run || run.status !== "completed") {
      outcome.verdict = "ADMISSION_PENDING";
      outcome.reasons.push(`${what}: run ${found.run.id} ${run ? `check ${run.id} still ${run.status}` : "has posted no check"} after ${limit}s`);
    } else if (attempt && !newer && found.run.status !== "completed") {
      outcome.verdict = "ADMISSION_PENDING";
      outcome.reasons.push(`${what}: run ${found.run.id} is running again (${found.run.status}) after ${limit}s; its check ${run.id} is from an earlier attempt`);
    } else if (run.conclusion === "success") {
      outcome.verdict = "ADMITTED";
      outcome.admitted = true;
    } else {
      outcome.verdict = "REJECTED";
      outcome.reasons.push(`${what} ${run.id} concluded ${run.conclusion}`);
    }
    if (outcome.admitted && !await executionEpochCurrent(fetchImpl, env, env.GITHUB_WORKSPACE, {
      repository: env.GITHUB_REPOSITORY, head_sha: pr.head.sha, pr_ref: outcome.pr_ref, target_branch: pr.base.ref,
    })) {
      outcome.admitted = false;
      outcome.verdict = "REJECTED";
      outcome.reasons.push("work_claim_execution_epoch_stale");
    }
    // Merge Admission v0.1 §10: the gate does not read the policy; it reads
    // the mode main's admission run put in the check's title.
    const label = run && run.status === "completed" ? parseModeLabel(run.output && run.output.title) : null;
    if (label) {
      outcome.admission_mode = { state: label.state, layer: label.layer, reruns_per_head: label.reruns_per_head, source: "admission check title",
        label: `${label.state} · ${label.layer} · reruns ${label.reruns_per_head}` };
    }
    if (attempt && outcome.admitted) {
      const allowed = label ? label.reruns_per_head : 0;
      if (attempt > 1 + allowed) {
        outcome.admitted = false;
        outcome.verdict = "RERUN_REFUSED";
        outcome.reasons.push(`run attempt ${attempt}: ${label ? `the ${label.layer} layer allows ${allowed} re-run(s) per head in ${label.state}` : "the admission check names no re-run allowance"}; ${PR_RERUN_HOWTO}`);
      }
    }
    if (outcome.admitted && automationRouteRequested({ env, run: self })) {
      const route = await qualifyTrustedAutomationRoute({ env, event, run: self, currentAdmission: run,
        read: (route) => githubJson(fetchImpl, env, route) });
      outcome.automation_route = route;
      outcome.automation_self_hosted = false;
      if (!route.qualified) {
        outcome.admitted = false;
        outcome.verdict = "REJECTED";
        outcome.reasons.push(`trusted_automation_route:${route.reason}`);
      } else if (!await executionEpochCurrent(fetchImpl, env, env.GITHUB_WORKSPACE, {
        repository: env.GITHUB_REPOSITORY, head_sha: pr.head.sha, pr_ref: outcome.pr_ref, target_branch: pr.base.ref,
      })) {
        outcome.automation_route = { ...route, qualified: false, reason: "execution_epoch_changed" };
        outcome.admitted = false;
        outcome.verdict = "REJECTED";
        outcome.reasons.push("work_claim_execution_epoch_stale");
      } else outcome.automation_self_hosted = true;
    }
    if (eitherSource) {
      outcome.admission_source = EITHER_GATE_SOURCE;
      if (outcome.admitted) {
        outcome.runner = "hosted";
        outcome.node_shadow = Boolean(independent && independent.settled && independent.admitted);
      }
    } else if (independentSource) outcome.admission_source = INDEPENDENT_GATE_SOURCE;
  } catch (error) {
    if (!(error && error.refused)) throw error;
  }
  return outcome;
}

// ---------------------------------------------------------------------------
// Hand dispatch (Owner Decision 75abfe80). Agents act through the Owner's
// account, so "only the Owner may dispatch" does not require a claim. A heavy
// workflow dispatched by hand runs only after a claim was verified:
//
//   1. Dispatch whimwren-work-admission-dispatch.yml on the default branch with
//      inputs workflow (one of DISPATCH_GATED_WORKFLOWS), ref and claim_id.
//      That run holds the Whimwren token (whimwren-admission environment), verifies
//      the claim and names itself "admit <workflow> <ref> <claim_id>".
//   2. Dispatch the heavy workflow on that ref with admission_run_id = the
//      run id of step 1. Its admission-gate (no token) reads that run and
//      admits only when it succeeded on the default branch within
//      DISPATCH_ADMISSION_TTL_SECONDS and names this workflow and ref.
//
// The admission run must come from the default branch: a copy of the
// dispatch workflow on another branch could skip the check, and the
// environment's branch policy keeps the token from it anyway.

export const DISPATCH_ADMISSION_WORKFLOW = "whimwren-work-admission-dispatch.yml";
// B4 批三 PR-α（双认）：g4 的新文件名也列（旧名照旧，到 B8 删）。External2 退役：两个 handover 工作流（新旧名）已从名单去掉。
export const DISPATCH_GATED_WORKFLOWS = ["whimwren-connection-authorization.yml", "whimwren-g4-database.yml", "information-flow-e2e.yml", "whimwren-standard-runner-actor-qualification.yml"];
export const DISPATCH_ADMISSION_TTL_SECONDS = 1800;
export const ADMITTED_HEAD_TITLE = "whimwren-admitted-head";
export const DISPATCH_NATIVE_VERDICT_TITLE = "whimwren-dispatch-native-verdict-v1";
// Only the real Native response is projected; a missing field stays null.
// This carrier records an existing admission, never creates an OS permission.
export function closeNativeDispatchVerdict(payload,request){
  const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
  const positive=v=>Number.isSafeInteger(v)&&v>0;
  const claim=payload?.claim;
  const expiry=typeof claim?.expires_at==='string'&&claim.expires_at.length<=64&&Number.isFinite(Date.parse(claim.expires_at))?claim.expires_at:null;
  const fields={verdict:payload?.verdict==='ADMITTED'?'ADMITTED':null,
    execution_authorized:typeof payload?.execution_authorized==='boolean'?payload.execution_authorized:null,
    execution_epoch:positive(payload?.execution_epoch)?payload.execution_epoch:null,
    execution_policy:['active','staged'].includes(payload?.execution_policy)?payload.execution_policy:null,
    head_authorization_id:uuid(payload?.head_authorization_id)?payload.head_authorization_id:null,
    task_id:uuid(claim?.task_id)?claim.task_id:null,fence:positive(claim?.fence)?claim.fence:null,
    claim_status:['ACTIVE','DRAINING'].includes(claim?.status)?claim.status:null,expires_at:expiry};
  return {contract:'whimwren.native-ci-dispatch-verdict/1',subject:{scope:request.scope,claim_id:request.claim_id,
    repository:request.repository,head_sha:request.head_sha,target_branch:request.target_branch,workflow:request.workflow},
    native:fields,complete:fields.verdict==='ADMITTED'&&fields.execution_authorized===true&&fields.execution_epoch!==null&&fields.execution_policy!==null&&fields.task_id!==null&&fields.fence!==null&&fields.claim_status!==null&&fields.expires_at!==null};
}


// The head the admission run verified, from its own notice annotation. The
// run executes default-branch code only, so the annotation is that code's.
async function admittedHeadOf(fetchImpl, env, runId) {
  const jobs = await githubJson(fetchImpl, env, `/repos/${env.GITHUB_REPOSITORY}/actions/runs/${runId}/jobs`);
  for (const job of (jobs && jobs.jobs) || []) {
    const annotations = await githubJson(fetchImpl, env, `/repos/${env.GITHUB_REPOSITORY}/check-runs/${job.id}/annotations`);
    for (const note of Array.isArray(annotations) ? annotations : []) {
      if (note && note.title === ADMITTED_HEAD_TITLE && /^[0-9a-f]{40}$/.test(String(note.message ?? "").trim())) {
        return String(note.message).trim();
      }
    }
  }
  return null;
}
const CLAIM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPE = /^(global|project:[0-9a-fA-F-]{36})$/;
const GIT_REF = /^[A-Za-z0-9._/-]{1,200}$/;

export function dispatchTitle(workflow, ref, claimId) {
  return `admit ${workflow} ${ref} ${claimId}`;
}

function workflowFileOf(env) {
  const match = /\.github\/workflows\/([^@/]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? "");
  return match ? match[1] : null;
}

// Rule 41ab823a by tree (FABLE-main-push-tree-reuse §2.2): the first attempt of a main push of a required-test
// workflow in the reuse table (proof "ancestry") reuses the merged PR head's passing run of the same tree.
// scripts/ci/whimwren-tree-reuse.mjs decides (no repository imports); it reads only GitHub's own records with this job's token and
// returns run_heavy=true on anything it cannot prove. Null: not a subject, nothing was read.
async function mainPushTreeReuse({ env, fetchImpl, sleep }) {
  const workflow = workflowFileOf(env);
  let reuse;
  try {
    reuse = await import("./whimwren-tree-reuse.mjs");
  } catch (error) {
    return { run_heavy: true, reason: `reuse table unreadable (${error instanceof Error ? error.message : String(error)})` };
  }
  const target = workflow || null;
  if (!target || !Object.hasOwn(reuse.TARGETS, target) || reuse.TARGETS[target].proof !== "ancestry") return null;
  return reuse.evaluatePush({ ...env, REUSE_WORKFLOW: workflow }, fetchImpl, { sleep });
}

// Whimwren 改名（B7-1c-a/b）：暂存分支与列车 App 登录名读侧新旧都认（显式枚举，staging.tmp / staging-other 一概不认）。
// 这里的 login 没有 id 可钉（App 5368905 的 bot 用户 id 仓内没有，未核实），所以按 login 集合判断；旧名留到 B7-3/B8。
const STAGING_REPAIR_REFS = new Set(["refs/heads/whimwren-train/staging"]);
const STAGING_REPAIR_BRANCHES = new Set(["whimwren-train/staging"]);
const TRAIN_APP_LOGINS = Object.freeze(["whimwren-ci-checks-turing-20261018[bot]"]);

async function stagingRepairGate({ env, fetchImpl, outcome, attempt }) {
  const refuse = reason => Object.assign(outcome, { verdict: "RERUN_REFUSED", reasons: [`staging run attempt ${attempt}: ${reason}`] });
  const repository = env.GITHUB_REPOSITORY;
  const head = env.GITHUB_SHA;
  const runId = env.GITHUB_RUN_ID;
  if (!/^[a-f0-9]{40}$/.test(head ?? "") || !/^[0-9]{1,20}$/.test(runId ?? "")
    || !env.GITHUB_TOKEN || !TRAIN_APP_LOGINS.includes(env.GITHUB_ACTOR))
    return refuse("the S, run ID, token or train App actor is missing or invalid");
  let self;
  try {
    self = await githubJson(fetchImpl, env, `/repos/${repository}/actions/runs/${runId}`);
  } catch (error) {
    return refuse(`the staging run could not be read (${error instanceof Error ? error.message : String(error)})`);
  }
  if (String(self?.id) !== runId || self.event !== "push" || !STAGING_REPAIR_BRANCHES.has(self.head_branch)
    || self.path !== `.github/workflows/${REQUIRED_TESTS_WORKFLOW}` || self.actor?.login !== env.GITHUB_ACTOR)
    return refuse("the run does not bind the staging ref, workflow and train App");
  const repair = await independentRepairRerun({ fetchImpl, env, head, attempt, self });
  if (!repair.allowed) return refuse(repair.reason);
  return Object.assign(outcome, { admitted: true, verdict: "ADMITTED", head_sha: head,
    repair_rerun: { attempt, earlier_attempts: repair.attempts } });
}

// A missing or entirely skipped PR run is a PR admission subject, never a generic hand dispatch.
// Dispatch on the PR branch so Actions reports its checks on this exact head.
// No token, App, rerun allowance or automation identity is added here.
async function requiredTestsDispatchGate({ env, event, fetchImpl, sleep, now, outcome }) {
  const refuse = reason => Object.assign(outcome, { admitted: false, verdict: 'REJECTED', reasons: [reason] });
  const { pr: number, head } = event?.inputs ?? {};
  if (!/^[1-9][0-9]{0,9}$/.test(String(number ?? '')) || !/^[a-f0-9]{40}$/.test(head ?? '')
    || env.GITHUB_ACTOR !== env.GITHUB_REPOSITORY_OWNER || !env.GITHUB_REPOSITORY_OWNER
    || gateSetting(env, 'SOURCE') !== INDEPENDENT_GATE_SOURCE
    || String(env.GITHUB_RUN_ATTEMPT ?? '1') !== '1' || env.GITHUB_SHA !== head)
    return refuse('required_tests_dispatch_invalid_target_actor_or_attempt');
  const repository = env.GITHUB_REPOSITORY;
  const defaultBranch = event?.repository?.default_branch;
  const live = pr => pr?.number === Number(number) && pr.state === 'open' && pr.head?.sha === head
    && pr.head?.repo?.full_name === repository && pr.base?.repo?.full_name === repository
    && pr.base?.ref === defaultBranch && defaultBranch === 'main'
    && env.GITHUB_REF === `refs/heads/${pr.head.ref}` && env.GITHUB_REF_NAME === pr.head.ref;
  const pr = await githubJson(fetchImpl, env, `/repos/${repository}/pulls/${number}`);
  if (!live(pr)) return refuse('required_tests_dispatch_pr_closed_or_moved');
  if (!/^[1-9][0-9]{0,19}$/.test(String(env.GITHUB_RUN_ID ?? '')))
    return refuse('required_tests_dispatch_run_missing');
  const self = await githubJson(fetchImpl, env, `/repos/${repository}/actions/runs/${env.GITHUB_RUN_ID}`);
  if (self?.id !== Number(env.GITHUB_RUN_ID) || self.event !== 'workflow_dispatch' || self.head_sha !== head
    || self.head_branch !== pr.head.ref || self.run_attempt !== 1
    || self.path?.split('@')[0] !== `.github/workflows/${REQUIRED_TESTS_WORKFLOW}`)
    return refuse('required_tests_dispatch_run_mismatch');
  const list = await githubJson(fetchImpl, env,
    `/repos/${repository}/actions/workflows/${REQUIRED_TESTS_WORKFLOW}/runs?head_sha=${head}&per_page=100`, { allowMissing: true });
  if (list !== null && (!Array.isArray(list?.workflow_runs) || list.total_count !== list.workflow_runs.length || list.workflow_runs.length > 100))
    return refuse('required_tests_dispatch_run_not_missing_or_unknown');
  const runs = (list?.workflow_runs ?? [])
    .filter((run) => run?.path === undefined || run.path === `.github/workflows/${REQUIRED_TESTS_WORKFLOW}`);
  // The complete head inventory must contain this dispatch exactly once. Older
  // PR runs may exist only if every attempt completed without running a heavy
  // job. A prior dispatch still consumes this recovery, whatever its outcome.
  if (runs.some(r => !r || typeof r !== 'object')
    || runs.filter(r => r?.id === self.id && r.head_sha === head).length !== 1
    || new Set(runs.map(r => r?.id)).size !== runs.length)
    return refuse('required_tests_dispatch_run_not_missing_or_unknown');
  for (const run of runs.filter(r => r.id !== self.id)) {
    if (!Number.isSafeInteger(run.id) || run.id <= 0 || run.head_sha !== head || run.event !== 'pull_request'
      || run.status !== 'completed' || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || run.run_attempt > 100)
      return refuse('required_tests_dispatch_prior_run_not_completed_pr');
    for (let attempt = 1; attempt <= run.run_attempt; attempt += 1) {
      const body = await githubJson(fetchImpl, env,
        `/repos/${repository}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`);
      const jobs = body?.jobs;
      if (!Array.isArray(jobs) || body.total_count !== jobs.length || jobs.length > 100
        || jobs.some(j => !j || j.head_sha !== head || j.status !== 'completed')
        || jobs.filter(j => j.name === INDEPENDENT_GATE_JOB_NAME).length !== 1
        || !jobs.some(j => j.name !== INDEPENDENT_GATE_JOB_NAME)
        || jobs.some(j => j.name !== INDEPENDENT_GATE_JOB_NAME && j.conclusion !== 'skipped'))
        return refuse('required_tests_dispatch_prior_jobs_ran_or_unknown');
    }
  }
  // Fable 11-20 补“补跑上限的范围”: the re-run budget is per run ID; this dispatch is a new run (its own first attempt), and a re-run of it
  // is judged by required-tests-failure-rule.mjs on its own attempts. Earlier runs bound it only as above: one dispatch a head, none after a
  // heavy job ran.
  const admitted = await gate({ env, event: { ...event, pull_request: pr }, eventName: 'pull_request', fetchImpl, sleep, now });
  if (!live(await githubJson(fetchImpl, env, `/repos/${repository}/pulls/${number}`)))
    return refuse('required_tests_dispatch_pr_changed_during_gate');
  return { ...admitted, event: 'workflow_dispatch' };
}

const DISPATCH_HOWTO = `dispatch ${DISPATCH_ADMISSION_WORKFLOW} on the default branch with workflow, ref and claim_id first, then pass its run id as admission_run_id`;

async function dispatchGate({ env, event, fetchImpl, now, outcome }) {
  const workflow = workflowFileOf(env);
  const ref = env.GITHUB_REF_NAME ?? "";
  if(workflow && Object.hasOwn(PUBLISHER_FILES,`.github/workflows/${workflow}`) &&
    !DISPATCH_GATED_WORKFLOWS.includes(workflow)) {
    outcome.verdict="REJECTED";
    outcome.reasons=["publisher_dispatch_not_installed: a qualified self-hosted admission control is required"];
    return outcome;
  }
  if (!workflow || !DISPATCH_GATED_WORKFLOWS.includes(workflow)) {
    outcome.admitted = true;
    outcome.verdict = "NOT_APPLICABLE";
    outcome.reasons = [`workflow ${workflow ?? "unknown"} is not dispatch-gated`];
    return outcome;
  }
  const defaultBranch = (event && event.repository && event.repository.default_branch) || "main";
  const runId = String((event && event.inputs && event.inputs.admission_run_id) ?? "").trim();
  const attempt = rerunAttempt(env);
  if (attempt) {
    outcome.verdict = "RERUN_REFUSED";
    outcome.reasons.push(`run attempt ${attempt}: ${RERUN_HOWTO}`);
  } else if (!/^[0-9]{1,20}$/.test(runId)) {
    outcome.verdict = "REJECTED";
    outcome.reasons.push(`admission_run_missing: ${DISPATCH_HOWTO}`);
  } else {
    if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set.");
    const run = await githubJson(fetchImpl, env, `/repos/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`, { allowMissing: true });
    if (!run) {
      outcome.verdict = "REJECTED";
      outcome.reasons.push(`admission_run_not_found:${runId}`);
    } else {
      outcome.admission_run = { id: run.id, status: run.status, conclusion: run.conclusion ?? null, html_url: run.html_url ?? null };
      const title = String(run.display_title ?? "").split(" ");
      const expectedPath = `.github/workflows/${DISPATCH_ADMISSION_WORKFLOW}`;
      const runPath = String(run.path ?? "");
      const checks = [
        [runPath === expectedPath || runPath.startsWith(`${expectedPath}@`), `admission_run_wrong_workflow:${runPath}`],
        [run.event === "workflow_dispatch", `admission_run_wrong_event:${run.event}`],
        [run.head_branch === defaultBranch, `admission_run_not_on_default_branch:${run.head_branch}`],
        [run.status === "completed" && run.conclusion === "success", `admission_run_not_successful:${run.status}/${run.conclusion}`],
        [now() - Date.parse(run.created_at) <= DISPATCH_ADMISSION_TTL_SECONDS * 1000, `admission_run_expired:${run.created_at}`],
        [title.length === 4 && title[0] === "admit" && title[1] === workflow && title[2] === ref && CLAIM_ID.test(title[3]),
          `admission_run_other_target:${run.display_title}`],
      ];
      for (const [ok, reason] of checks) if (!ok) outcome.reasons.push(reason);
      if (title.length === 4 && CLAIM_ID.test(title[3])) outcome.claim_id = title[3];
      if (outcome.reasons.length === 0) {
        // Re-review N3: the admission covers the commit it verified, not
        // whatever the ref points at later.
        const admitted = await admittedHeadOf(fetchImpl, env, run.id);
        outcome.head_sha = env.GITHUB_SHA ?? null;
        if (!admitted) outcome.reasons.push("admission_run_head_unknown");
        else if (admitted !== String(env.GITHUB_SHA ?? "").toLowerCase()) outcome.reasons.push(`admission_run_other_head:${admitted}`);
      }
      if (outcome.reasons.length === 0) {
        if (!await executionEpochCurrent(fetchImpl, env, env.GITHUB_WORKSPACE, {
          repository: env.GITHUB_REPOSITORY, head_sha: env.GITHUB_SHA, target_branch: ref, workflow,
        })) outcome.reasons.push("work_claim_execution_epoch_stale");
      }
      if (outcome.reasons.length === 0) {
        outcome.verdict = "ADMITTED";
        outcome.admitted = true;
      } else {
        outcome.verdict = "REJECTED";
      }
    }
  }
  return outcome;
}

// The dispatch admission run (step 1 above). Inputs arrive as environment
// variables; the run must be on the default branch.
async function dispatchAdmitCore({ env, fetchImpl, workspace }) {
  const outcome = emptyOutcome("workflow_dispatch");
  const workflow = String(env.ADMIT_WORKFLOW ?? "").trim();
  const ref = String(env.ADMIT_REF ?? "").trim();
  const claimId = String(env.ADMIT_CLAIM_ID ?? "").trim();
  const scope = String(env.ADMIT_SCOPE ?? "").trim() || "global";
  const defaultBranch = String(env.WHIMWREN_DEFAULT_BRANCH ?? "").trim() || "main";
  if (env.GITHUB_REF !== `refs/heads/${defaultBranch}`) throw new Error(`dispatch admission runs only on ${defaultBranch}, not ${env.GITHUB_REF}.`);
  if (!DISPATCH_GATED_WORKFLOWS.includes(workflow)) throw new Error(`workflow ${workflow} is not dispatch-gated.`);
  if (!GIT_REF.test(ref) || ref.includes("..")) throw new Error(`ref ${ref} is not a branch or tag name.`);
  if (!CLAIM_ID.test(claimId)) throw new Error("claim_id is not a claim id.");
  if (!SCOPE.test(scope)) throw new Error(`scope ${scope} is not global or project:<id>.`);
  if (!env.GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not set.");
  outcome.claim_id = claimId;
  outcome.scope = scope;
  const commit = await githubJson(fetchImpl, env, `/repos/${env.GITHUB_REPOSITORY}/commits/${encodeURIComponent(ref)}`, { allowMissing: true });
  if (!commit || typeof commit.sha !== "string") throw new Error(`ref ${ref} was not found.`);
  outcome.head_sha = commit.sha;
  if (!env.WHIMWREN_CONTEXT_READ_TOKEN) throw new Error(CONTEXT_READ_TOKEN_MISSING);
  // The dispatched head is metered against the Task's CI budget like a pull
  // request head (re-review MAJOR-6), and the run records the head it
  // admitted, which the heavy workflow's gate compares with its own commit.
  const verified = await verifyClaim(fetchImpl, env, { scope, claim_id: claimId, head_sha: commit.sha,
    ci_dispatch: true, repository: env.GITHUB_REPOSITORY, target_branch: ref, workflow }, workspace);
  if (verified.kind === "rpc_unavailable") throw new Error(`Whimwren ${VERIFY_RPC} is not deployed (${verified.detail}).`);
  if (verified.kind === "refused") throw new Error(`Whimwren refused the verification request (${verified.detail}).`);
  outcome.verdict = verified.verdict;
  outcome.reasons.push(...verified.reasons);
  outcome.dispatch_admission = closeNativeDispatchVerdict(verified.payload,{scope,claim_id:claimId,head_sha:commit.sha,repository:env.GITHUB_REPOSITORY,target_branch:ref,workflow});
  if(outcome.dispatch_admission.complete) console.log(`::notice title=${DISPATCH_NATIVE_VERDICT_TITLE}::${JSON.stringify(outcome.dispatch_admission)}`);

  if (verified.payload.claim && typeof verified.payload.claim === "object") {
    const { claim } = verified.payload;
    outcome.claim = {
      task_id: claim.task_id ?? null, status: claim.status ?? null, fence: claim.fence ?? null,
      expires_at: claim.expires_at ?? null, base_commit: claim.base_commit ?? null,
      bound_pr: claim.bound_pr ?? null,
      write_set: Array.isArray(claim.write_set) ? claim.write_set : [],
    };
  }
  outcome.admitted = outcome.verdict === "ADMITTED";
  if (outcome.admitted) console.log(`::notice title=${ADMITTED_HEAD_TITLE}::${commit.sha}`);
  return outcome;
}

// ---------------------------------------------------------------------------
// Reporting.

// Task 9a248591 c: a REJECTED verdict used to show only the bare reason code,
// so the agent that had to fix it could not tell what was wrong or what to do
// next. Every known code now carries one plain sentence: what it means and
// the next step. Prefix-matched, because several codes carry a suffix
// (owner_review_unavailable:transient, train_not_queued:<why>). Unknown codes
// still get the generic re-judge instruction instead of silence.
const AUTHORIZE_THEN_RERUN = "authorize this exact head first (whimwren_work_renew action=authorize_head with this head_sha and the PR number), "
  + "then re-run this admission check (gh run rerun --failed, or the Re-run button) — no new push is needed while the head is unchanged";
export const ADMISSION_REASON_GUIDANCE = [
  ["head_authorization_required", `no live claim has authorized this head, so admission cannot tell whose work it is; ${AUTHORIZE_THEN_RERUN}`],
  ["head_not_authorized", `the claim has not authorized this exact head (it authorized an older one, or none); ${AUTHORIZE_THEN_RERUN}`],
  ["source_head_not_authorized", `the source head this was carried from was not authorized; ${AUTHORIZE_THEN_RERUN}`],
  ["paths_outside_write_set", "the PR changes files outside the claim's write set; renew the claim with a wider write set covering them, then re-run this check"],
  ["owner_review_required", "this change needs the Owner's approval first; ask the Owner to approve the pending request named above, then re-run this check"],
  ["owner_review_unavailable", "the Owner review door could not be reached or answered; this is not a refusal of the change — re-run this check later"],
  ["pr_task_binding_unbound", "this PR is not bound to a Task claim; put the claim reference in the PR body or head commit and authorize the head, then re-run this check"],
  ["pr_task_binding_ambiguous", "more than one Task claim could own this PR; keep exactly one claim reference on the PR, then re-run this check"],
  ["pr_task_binding_changed", "the PR's Task binding changed while it was being judged; re-run this check so it judges the current binding"],
  ["pr_task_binding", "the PR's Task binding could not be resolved; check the claim reference on the PR, then re-run this check"],
  ["work_claim_execution_epoch_stale", "the claim was handed over or superseded after this head was authorized; the current holder must authorize this head, then re-run this check"],
  ["claim_expired", "the claim's lease has expired; renew or re-claim the Task, authorize this head, then re-run this check"],
  ["no_live_claim", "there is no live claim for this work; claim the Task, authorize this head, then re-run this check"],
  ["train_not_queued", "this head is not in the merge train queue; join the queue as the contract says, then re-run this check"],
  ["pr_too_large", "this PR is over the size limit (500 changed files / 200 renames); split it into smaller PRs, or ask the Owner to approve the pending request named above as the exact-head size exception, then re-run this check"],
  ["independent_review_required", "no passing independent review receipt covers this exact head; get the full head (gh pr view <pr-number> --json headRefOid), have another Binding agent review that exact head and submit the receipt (whimwren_work_review_submit), then re-run this admission check (gh run rerun --failed) — do not push an empty commit, a new head needs a new review and no new push is needed while the head is unchanged; or ask the Owner to approve the waiver request named above"],
  ["independent_review_stale_head", "the independent review receipt covers an older head (reviewed= and head= in the code above), not this one; get the full current head (gh pr view <pr-number> --json headRefOid), have another Binding agent review that exact head and submit a new receipt (whimwren_work_review_submit), then re-run this admission check (gh run rerun --failed) — do not push an empty commit, it only moves the head again; or ask the Owner to approve the waiver request named above"],
  ["independent_review_failed", "an independent reviewer failed this head and the fail is sticky: another reviewer's pass does not clear it; read the receipt (whimwren_work_review_read), fix the findings and push a new head for re-review, or ask the same reviewer to supersede it or the Owner to void it, then re-run this admission check (gh run rerun --failed) — do not push an empty commit"],
  ["independent_review_unverifiable", "the independent review state could not be verified (the server field was missing or malformed), so admission fails closed; re-run this admission check later (gh run rerun --failed) — do not push an empty commit, the head is not the problem; if it persists, tell the Owner"],
  ["changed_files_truncated", "the PR changes too many files for admission to list them all; split the PR, or ask the Owner"],
  ["admission_run_missing", "no admission run was found for this head; re-run the whimwren-work-admission workflow"],
  ["admission_run_not_found", "the named admission run does not exist; re-run the whimwren-work-admission workflow"],
  ["admission_run_other_head", "the admission run judged a different head; re-run admission on this head"],
  ["admission_run_head_unknown", "the admission run did not name the head it judged; re-run the whimwren-work-admission workflow"],
  ["task_ci_head_cap_reached", "this Task used up its CI heads for the last 24 hours; wait for the window named below, another claim does not help"],
  ["claim_head_cap_reached", "this claim admitted its maximum number of heads; claim the Task again and put the new claim on the PR"],
];
export function admissionReasonGuidance(reason) {
  const text = String(reason ?? "");
  for (const [code, guidance] of ADMISSION_REASON_GUIDANCE) {
    if (text === code || text.startsWith(`${code}:`) || text.startsWith(`${code} `) || text.startsWith(`${code}(`)) return guidance;
  }
  return "fix the cause named by this code, then re-run this admission check (gh run rerun --failed); a new push is only needed if the head itself must change";
}
export function admissionReasonsWithGuidance(reasons) {
  return (reasons ?? []).map((reason) => `${reason} — ${admissionReasonGuidance(reason)}`);
}

export function renderSummary(outcome) {
  const lines = [];
  lines.push("## whimwren-work-admission");
  lines.push("");
  // Merge Admission v0.1 §10: the mode first, then the rules it gave.
  const admission = outcome.admission_mode;
  if (admission) {
    lines.push(`**Mode:** \`${admission.state}\`${admission.layer ? ` · layer \`${admission.layer}\`` : ""} · source \`${admission.source}\`${admission.policy_version ? ` · policy v${admission.policy_version}` : ""}`);
    for (const error of admission.errors ?? []) lines.push(`- fail closed to frozen: ${error}`);
  }
  lines.push(`**Verdict:** \`${outcome.verdict}\` · admitted: \`${outcome.admitted}\` · enforced`);
  if (admission && admission.rules) {
    const columns = ["work_claim", "owner_grant", "up_to_date", "merge_slot", "reruns_per_head", "auto_merge", "merge_actor"];
    lines.push("");
    lines.push(`| ${columns.join(" | ")} |`);
    lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
    lines.push(`| ${columns.map((column) => admission.rules[column]).join(" | ")} |`);
    lines.push("");
  }
  if (outcome.claim_id) lines.push(`**Claim:** \`${outcome.claim_id}\` (scope \`${outcome.scope}\`)`);
  if (outcome.claim) {
    lines.push(`**Claim state:** task \`${outcome.claim.task_id}\` · ${outcome.claim.status} · fence ${outcome.claim.fence} · expires ${outcome.claim.expires_at}${outcome.claim.base_commit ? ` · base \`${outcome.claim.base_commit}\`` : ""}`);
  }
  if (outcome.head_sha) lines.push(`**Head:** \`${outcome.head_sha}\` · **Base:** \`${outcome.base_sha}\``);
  if (outcome.claim && outcome.claim.bound_pr) lines.push(`**Claim bound to:** \`${outcome.claim.bound_pr}\``);
  if (outcome.merge_slot) {
    lines.push(`**Merge slot:** \`${outcome.merge_slot.ref}\` · ${outcome.merge_slot.state}${outcome.merge_slot.until ? ` until ${outcome.merge_slot.until}` : ""}`);
  }
  if (outcome.admission_run) {
    const run = outcome.admission_run;
    lines.push(`**Admission run:** ${run.html_url ? `[${run.id}](${run.html_url})` : run.id} · ${run.status}${run.conclusion ? ` / ${run.conclusion}` : ""}`);
  }
  if (outcome.error) lines.push(`**Error:** ${outcome.error}`);
  if (outcome.reasons.length) {
    lines.push("");
    lines.push("Reasons:");
    for (const reason of admissionReasonsWithGuidance(outcome.reasons)) lines.push(`- ${reason}`);
  }
  if (outcome.notices && outcome.notices.length) {
    lines.push("");
    lines.push("Notices (not blocking):");
    for (const notice of outcome.notices) lines.push(`- ${notice}`);
  }
  if (outcome.reasons.includes("task_ci_head_cap_reached")) {
    lines.push("");
    lines.push(`This Task already ran CI on ${outcome.task_ci_heads_24h ?? "the maximum number of"} pull-request heads in the last 24 hours (cap ${outcome.task_ci_head_cap ?? 40}, all of its claims together). Each push is one head; the next place frees up at ${outcome.ci_retry_after ?? "the end of the 24-hour window"}. Another claim does not help; push again after that, or tell the Owner.`);
  }
  if (outcome.reasons.includes("claim_head_cap_reached")) {
    lines.push("");
    lines.push(`This claim already admitted ${outcome.admitted_heads ?? "the maximum number of"} pull-request heads (cap ${outcome.max_heads_per_claim ?? 20}, Owner Decision a264ea02). Each push is one head; claim the Task again and put the new claim in the PR.`);
  }
  if (outcome.paths_outside_write_set && outcome.paths_outside_write_set.length) {
    lines.push("");
    lines.push("Changed paths outside the claim's write set (renew the claim with a wider write set first):");
    for (const file of outcome.paths_outside_write_set) lines.push(`- \`${file}\``);
  }
  if (outcome.applicable_workflows.length) {
    lines.push("");
    lines.push(`Path-filtered workflows against the ${outcome.changed_paths.length} changed path(s) of this PR:`);
    lines.push("");
    lines.push("| Workflow | Applies | Why | Run on head |");
    lines.push("| --- | --- | --- | --- |");
    for (const workflow of outcome.applicable_workflows) {
      const run = workflow.run_status ? `${workflow.run_status}${workflow.run_conclusion ? ` / ${workflow.run_conclusion}` : ""}` : "none";
      lines.push(`| \`${workflow.file}\` | ${workflow.applies ? "yes" : "no"} | ${workflow.reason} | ${run} |`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function appendFile(file, text) {
  if (file) fs.appendFileSync(file, text);
}

// ---------------------------------------------------------------------------
// App-posted check (Owner Decision 37e01bb1). Any job can be named
// whimwren-work-admission, so a pull request could add one that passes. This
// mode posts the admission result once more as the Owner's dedicated GitHub
// App, whose private key lives only in the whimwren-admission environment
// (deployment branches: main). The main ruleset can then require
// APP_CHECK_NAME from that App, which no pull-request workflow can post.
// Without the App's id and key it posts nothing and says so.

// Whimwren rename B7 step 3: APP_CHECK_NAME and MERGE_SLOT_CHECK_NAME are the new names, the ones the App posts and the
// only ones readers accept.
export const APP_CHECK_NAME = "whimwren-admission-verified";

function base64url(input) {
  return Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export function appJwt(appId, privateKeyPem, nowSeconds) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${base64url(signer.sign(privateKeyPem))}`;
}

async function appRequest(fetchImpl, env, method, route, bearer, body) {
  const base = (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/$/, "");
  const response = await fetchImpl(`${base}${route}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${bearer}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "whimwren-work-admission",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`GitHub API ${method} ${route} returned ${response.status}`);
  return response.json();
}

// Posts one completed whimwren-admission-verified check as the App. externalId
// names the pull request and the run that decided ("pr:<n>:run:<run id>").
export async function postAppCheckCore({ env, fetchImpl, now = () => Date.now(), headSha, success, title, summary, prNumber, name = APP_CHECK_NAME,
  readPolicyFile = fs.readFileSync }) {
  const appId = String(env.WHIMWREN_ADMISSION_APP_ID ?? "").trim();
  const key = String(env.WHIMWREN_ADMISSION_APP_PRIVATE_KEY ?? "").trim();
  if (!appId || !key) return { posted: false, reason: ADMISSION_APP_NOT_CONFIGURED };
  const repository = env.GITHUB_REPOSITORY;
  let publication = null;
  let publicationSettlement = null;
  let publicationScope = null;
  let publicationPostStarted = false;
  try {
    if (success) {
      if (!env.WHIMWREN_CONTEXT_READ_TOKEN || !env.GITHUB_TOKEN || !/^[0-9]{1,10}$/.test(String(prNumber ?? ""))) {
        throw new Error("live publication verification credentials or pull request are missing");
      }
      const pr = await githubJson(fetchImpl, env, `/repos/${repository}/pulls/${prNumber}`);
      if (pr?.state !== "open" || pr?.head?.sha !== headSha) throw new Error("the publication head is no longer current");
      const binding = await resolvePullRequestBinding(fetchImpl, env, pr, { readOnly: true });
      const reference = binding.binding_status === 'bound' ? claimReferenceFromBinding(binding) : null;
      const unbound = binding.binding_status === 'unbound' && binding.task_id === null && binding.claim === null;
      if (!reference && !unbound) throw new PRTaskBindingError('pr_binding_current_claim_required');
      publicationScope = reference?.scope ?? null;
      const paths = await changedPathsOfPullRequest(fetchImpl, env, repository, prNumber);
      if (paths.file_count !== pr.changed_files) throw new Error("publication changed paths are incomplete");
      if (!reference) {
        // Preserve the existing Owner-policy advisory case. The trusted
        // Source classifies actual paths, including changes against main's
        // current tip; it does not invent a Task scope or waive Native's
        // existing publication_begin decision.
        const mode = resolveMode({ env, workspace: env.GITHUB_WORKSPACE, readFile: readPolicyFile });
        const comparison = await baseTipCompare(fetchImpl, env, repository, pr);
        const layer = layerOf([...new Set([...paths.paths, ...comparison.paths])], mode.policy,
          { unknown: comparison.truncated });
        if (effectiveRules(mode.policy, mode.state, layer).work_claim !== 'advise')
          throw new PRTaskBindingError('pr_binding_current_claim_required');
      }
      const publicationReply = await whimwrenRpc(fetchImpl, env, env.GITHUB_WORKSPACE, VERIFY_RPC, {
        action: "publication_begin", ...(reference ? { scope: reference.scope, claim_id: reference.claim_id } : {}),
        pr_ref: `${repository}#${prNumber}`, head_sha: headSha, base_sha: pr.base.sha,
        target_branch: pr.base.ref, changed_paths: paths.paths, run_id: String(env.GITHUB_RUN_ID),
        publication_key: randomUUID(),
      });
      if (publicationReply.status !== 200 || !publicationReply.body || typeof publicationReply.body !== "object") {
        throw new Error(`live publication verification failed: ${publicationReply.detail}`);
      }
      publication = publicationReply.body;
      if (!reference && !(publication.status === 'ok' && publication.publication_required === false
        && !publication.publication_id && (!Object.hasOwn(publication, 'verdict') || publication.verdict === 'ADMITTED')))
        throw new PRTaskBindingError('pr_binding_publication_not_exempt');
      if (typeof publication.scope === "string") publicationScope = publication.scope;
      if (publication.publication_required !== false && publication.verdict !== "ADMITTED") {
        success = false; title = "REJECTED: handover authorization changed";
        summary = "The live work authorization no longer admits this publication.";
      }
    }
    const jwt = appJwt(appId, key, Math.floor(now() / 1000));
    const installation = await appRequest(fetchImpl, env, "GET", `/repos/${repository}/installation`, jwt);
    const token = await appRequest(fetchImpl, env, "POST", `/app/installations/${installation.id}/access_tokens`, jwt,
      { repositories: [repository.split("/")[1]], permissions: { checks: "write" } });
    const number = String(prNumber ?? "").trim();
    const runId = String(env.GITHUB_RUN_ID ?? "").trim();
    const externalId = /^[0-9]{1,10}$/.test(number) && /^[0-9]{1,20}$/.test(runId)
      ? `pr:${number}:run:${runId}` + (publication?.publication_id ? `:publication:${publication.publication_id}` : "") : undefined;
    publicationPostStarted = true;
    const posting = {
      name, head_sha: headSha, status: "completed", conclusion: success ? "success" : "failure",
      ...(externalId ? { external_id: externalId } : {}),
      output: { title, summary },
    };
    const check = await appRequest(fetchImpl, env, "POST", `/repos/${repository}/check-runs`, token.token, posting);
    if (publication?.publication_id) {
      const finishReply = await whimwrenRpc(fetchImpl, env, env.GITHUB_WORKSPACE, VERIFY_RPC, {
        action: "publication_finish", scope: publicationScope,
        publication_id: publication.publication_id, check_run_id: String(check.id),
      });
      if (finishReply.status !== 200 || finishReply.body?.status !== "committed") {
        throw new Error(`publication settlement failed: ${finishReply.detail}`);
      }
      const finished = finishReply.body;
      publicationSettlement = finished;
      if (finished.must_revoke) {
        await appRequest(fetchImpl, env, "PATCH", `/repos/${repository}/check-runs/${check.id}`, token.token, {
          status: "completed", conclusion: "failure", output: {
            title: "REJECTED: handover superseded this publication",
            summary: "This publication finished after its execution epoch was revoked.",
          },
        });
        success = false;
      }
    }
    return { posted: true, head_sha: headSha, conclusion: success ? "success" : "failure", check_run_id: check.id ?? null,
      ...(publication?.publication_id ? { external_id: externalId, publication_observation: {
        publication_id: publication.publication_id, begin_receipt_id: publication.receipt_id,
        begin_execution_epoch: publication.execution_epoch ?? publication.claim?.execution_epoch,
        finish_receipt_id: publicationSettlement?.receipt_id,
        finish_execution_epoch: publicationSettlement?.execution_epoch,
        finish_status: publicationSettlement?.status, must_revoke: publicationSettlement?.must_revoke,
      }} : {}) };
  } catch (error) {
    if (publication?.publication_id && !publicationPostStarted) {
      // This path knows the check POST was never sent. An uncertain POST
      // leaves its ticket open until its exact external effect is found.
      await whimwrenRpc(fetchImpl, env, env.GITHUB_WORKSPACE, VERIFY_RPC, {
        action: "publication_abort", scope: publicationScope, publication_id: publication.publication_id, not_sent: true,
      }).catch(() => {});
    }
    return { posted: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function postAppCheck(args) {
  const recorder=args.observation_recorder??createNaturalRecorder({env:args.env,sourceUrl:import.meta.url,sourcePath:"scripts/ci/whimwren-work-admission.mjs"});let result=null;
  try {result=await postAppCheckCore(args);return result;}
  finally {
    recorder.record("app_check",{prNumber:args.prNumber,headSha:args.headSha,name:args.name??APP_CHECK_NAME,result,
      admitStepOutcome:args.env.ADMISSION_OUTCOME,failure_code:!String(args.env.WHIMWREN_ADMISSION_APP_ID??"").trim()?"APP_NOT_CONFIGURED":"APP_POST_FAILED"});
    if(!args.observation_recorder)recorder.finish(result===null?"exception":"returned");
  }
}

// PLAN-cicd-endstate-s6-s8-20261130 §14 (S9): the visibility of the repository as the event of this run has it
// (github.event.repository.visibility), reported to Whimwren with every read of the mode: "public" | "private", or null when the
// event does not say (Whimwren then keeps hosted).
export function repositoryVisibility(env) {
  const named = String(env.ADMISSION_REPOSITORY_VISIBILITY ?? "").trim();
  if (named === "public" || named === "private") return named;
  try {
    const repository = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8")).repository;
    if (repository.visibility === "public" || repository.visibility === "private") return repository.visibility;
    return repository.private === true ? "private" : repository.private === false ? "public" : null;
  } catch {
    return null;
  }
}

// Whom the mode is asked about: the scope of the claim of this pull request (global when it has none; Whimwren tells the mode by the
// repository id), the repository, and, for the admission of one head, the head and the claim the node admission would be for.
// null only when the workflow does not hand a scope to this step at all (ADMISSION_SCOPE undefined: before PR-戊 2 the mode is not
// part of the run). Throws when the scope is no scope or the repository id is missing: nobody to ask about is unread as well.
const MODE_SCOPE = /^(global|project:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const CLAIM_UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const POSITIVE = /^[1-9][0-9]{0,14}$/;
const modeUnread = (why) => new Error(`the admission mode could not be read (${VERIFY_RPC} ${ADMISSION_MODE_ACTION}: ${why}); nothing is posted`);
export function admissionModeSubject(env, { headSha = null, prNumber = null } = {}) {
  if (env.ADMISSION_SCOPE === undefined) return null;
  const word = (value) => String(value ?? "").trim();
  const scope = word(env.ADMISSION_SCOPE).toLowerCase() || "global";
  if (!MODE_SCOPE.test(scope)) throw modeUnread("ADMISSION_SCOPE is neither global nor project:<id>");
  if (!POSITIVE.test(word(env.GITHUB_REPOSITORY_ID))) throw modeUnread("GITHUB_REPOSITORY_ID is missing");
  const subject = { scope, repository_id: Number(word(env.GITHUB_REPOSITORY_ID)) };
  if (/^[0-9a-f]{40}$/.test(word(headSha)) && /^[1-9][0-9]{0,9}$/.test(word(prNumber))) {
    subject.pr = Number(word(prNumber));
    subject.head_sha = word(headSha);
    const claim = word(env.ADMISSION_CLAIM_ID).toLowerCase(), fence = word(env.ADMISSION_CLAIM_FENCE), epoch = word(env.ADMISSION_EXECUTION_EPOCH);
    if (CLAIM_UUID.test(claim) && POSITIVE.test(fence) && POSITIVE.test(epoch)) Object.assign(subject, { claim_id: claim, claim_fence: Number(fence), execution_epoch: Number(epoch) });
  }
  return subject;
}

// PLAN-cicd-endstate-s6-s8-20261130 §4.2, PR-戊 2: the admission mode as Whimwren holds it now (see ADMISSION_MODE_ACTION). null only for
// a null subject (admissionModeSubject). rejudged: the listed heads that are done. Throws whenever the answer is not a mode.
export async function readAdmissionMode({ env, fetchImpl, workspace = env.GITHUB_WORKSPACE, subject, now = () => Date.now(), rejudged = [] }) {
  if (!subject) return null;
  const visibility = repositoryVisibility(env);
  const reply = await whimwrenRpc(fetchImpl, env, workspace, VERIFY_RPC, { action: ADMISSION_MODE_ACTION, ...subject,
    ...(rejudged.length ? { rejudged } : {}), ...(visibility ? { visibility } : {}) });
  const body = reply.body;
  if (reply.status !== 200) throw modeUnread(reply.detail || `HTTP ${reply.status}`);
  if (!body || typeof body !== "object" || body.status !== "ok" || !ADMISSION_MODES.includes(body.admission_mode)
    || !Number.isSafeInteger(body.mode_generation) || body.mode_generation < 0) {
    throw modeUnread(body && typeof body === "object" && body.status === "rejected" ? `rejected: ${String(body.error_code ?? "no error code").slice(0, 80)}` : "not a mode");
  }
  const rejudge = (Array.isArray(body.rejudge) ? body.rejudge : [])
    .filter((entry) => entry && Number.isSafeInteger(entry.pr) && entry.pr > 0 && /^[0-9a-f]{40}$/.test(String(entry.head_sha ?? "")))
    .map((entry) => ({ pr_number: entry.pr, head_sha: entry.head_sha }));
  const again = Date.parse(typeof body.ask_again_at === "string" ? body.ask_again_at : "");
  return { mode: body.admission_mode, generation: body.mode_generation, node_expected: body.node_admission === "leased" || body.node_admission === "issued",
    recheck_after_seconds: Number.isFinite(again) ? Math.max(1, Math.ceil((again - now()) / 1000)) : 0, rejudge };
}

// The hosted admission of one head as the mode has it. Hosted mode (or no mode interface): the verdict, as a completed check with
// the mode line. Node mode: one unfinished check, "由列车落地", whatever the verdict; it is never green, so the PR page cannot
// merge and the train (which reads this required check as the seal) lands the head. A later hosted-mode check on the same head
// is newer and decides again.
export async function postModeAdmission({ env, fetchImpl, now = () => Date.now(), observation_recorder, admissionMode, headSha, success, title, summary, prNumber }) {
  if (!admissionMode) return postAppCheck({ env, fetchImpl, now, observation_recorder, headSha, success, title, summary, prNumber });
  const line = admissionModeLine(admissionMode);
  const train = admissionMode.mode === HOSTED_TRAIN_MODE;
  if (!(train && success)) return postAppCheck({ env, fetchImpl, now, observation_recorder, headSha, success, title, summary: `${summary}\n\n${line}`, prNumber });
  const appId = String(env.WHIMWREN_ADMISSION_APP_ID ?? "").trim();
  const key = String(env.WHIMWREN_ADMISSION_APP_PRIVATE_KEY ?? "").trim();
  if (!appId || !key) return { posted: false, reason: ADMISSION_APP_NOT_CONFIGURED };
  const repository = env.GITHUB_REPOSITORY;
  try {
    const jwt = appJwt(appId, key, Math.floor(now() / 1000));
    const installation = await appRequest(fetchImpl, env, "GET", `/repos/${repository}/installation`, jwt);
    const token = await appRequest(fetchImpl, env, "POST", `/app/installations/${installation.id}/access_tokens`, jwt,
      { repositories: [repository.split("/")[1]], permissions: { checks: "write" } });
    const number = String(prNumber ?? "").trim();
    const runId = String(env.GITHUB_RUN_ID ?? "").trim();
    const externalId = /^[0-9]{1,10}$/.test(number) && /^[0-9]{1,20}$/.test(runId) ? `pr:${number}:run:${runId}` : undefined;
    const inProgress = {
      name: APP_CHECK_NAME, head_sha: headSha, status: "in_progress", ...(externalId ? { external_id: externalId } : {}),
      output: train ? { title: TRAIN_ADMITTED_TITLE, summary: `${summary}\n\n已准入：这个提交由托管列车成批落地，PR 页面不合入；这条检查不结束。\n\n${admissionModeLine(admissionMode, true)}` }
        : { title: TRAIN_LANDS_TITLE, summary: `准入模式为节点：这个提交由列车落地，PR 页面不合入；这条检查不结束。\n\n${line}` },
    };
    const check = await appRequest(fetchImpl, env, "POST", `/repos/${repository}/check-runs`, token.token, inProgress);
    return { posted: true, head_sha: headSha, conclusion: null, check_run_id: check.id ?? null };
  } catch (error) {
    return { posted: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// The in-flight heads a turn of the mode left to judge again (mode.rejudge), each once per generation: the hosted admission's own
// run, the hourly re-verification and every push to main all come here, and whoever comes first does it. Hosted mode: the head is
// judged now (judge; by default the admission's own evaluation) and gets the completed check. Node mode: the unfinished check
// over whatever green stood there. Done is read off the head itself: its newest hosted admission naming the pull request carries
// this mode and generation, so a lost settlement or two runs at once post nothing twice. The heads that are done are then told to
// Whimwren in one more inquiry (rejudged; subject: the project and the repository).
export async function clearAdmissionRejudge({ env, fetchImpl, now = () => Date.now(), workspace = env.GITHUB_WORKSPACE, readPolicyFile, observation_recorder, mode, judge, subject = null }) {
  const repository = env.GITHUB_REPOSITORY;
  judge ??= ({ pr }) => evaluate({ env, event: { pull_request: pr }, eventName: "pull_request_target", fetchImpl, workspace, withSummary: false,
    ...(readPolicyFile ? { readPolicyFile } : {}) });
  const rows = [];
  for (const entry of mode.rejudge) {
    const row = { pr: entry.pr_number, head: entry.head_sha, done: null };
    rows.push(row);
    try {
      const newest = (await appChecksOnHead(fetchImpl, env, repository, entry.head_sha)).find((check) => checkNamesPullRequest(check, entry.pr_number));
      const marked = newest ? parseAdmissionModeLine(newest.output && newest.output.summary) : null;
      if (marked && marked.mode === mode.mode && marked.generation === mode.generation) {
        row.done = "already";
        row.check_run_id = newest.id;
      } else {
        const pr = await githubJson(fetchImpl, env, `/repos/${repository}/pulls/${entry.pr_number}`);
        const outcome = pr && pr.state === "open" && pr.head && pr.head.sha === entry.head_sha
          ? (await judge({ pr })) : null;
        if (!outcome || outcome.verdict === "PR_NOT_OPEN") row.done = "stale";
        else {
          // A transient Owner review door is no verdict: the entry stays for the next run.
          if (outcome.owner_review && outcome.owner_review.kind === "transient") throw new Error(`Whimwren's Owner review door is unavailable (${(outcome.reasons ?? []).join("; ")})`);
          const label = outcome.admission_mode && outcome.admission_mode.label;
          const verdict = outcome.verdict ?? (outcome.admitted ? "ADMITTED" : "NOT ADMITTED");
          const posted = await postModeAdmission({ env, fetchImpl, now, observation_recorder, admissionMode: mode, headSha: entry.head_sha,
            success: outcome.admitted === true, prNumber: entry.pr_number, title: `${verdict}${label ? ` [${label}]` : ""}`,
            summary: `The admission mode turned (generation ${mode.generation}); #${entry.pr_number} was judged again: `
              + (outcome.admitted === true ? "admitted." : `not admitted: ${(outcome.reasons ?? []).join("; ") || "no reason given"}.`) });
          if (!posted.posted) throw new Error(`no ${APP_CHECK_NAME} check could be posted: ${posted.error ?? posted.reason}`);
          row.done = "posted";
          row.check_run_id = posted.check_run_id;
        }
      }
    } catch (error) {
      row.done = "error";
      row.error = error instanceof Error ? error.message : String(error);
    }
  }
  const done = [...new Set(rows.filter((row) => row.done !== "error").map((row) => row.head))];
  if (subject && done.length) {
    try {
      await readAdmissionMode({ env, fetchImpl, workspace, now, subject: { scope: subject.scope, repository_id: subject.repository_id }, rejudged: done });
    } catch (error) {
      for (const row of rows) if (row.done !== "error") row.settle_error = error instanceof Error ? error.message : String(error);
    }
  }
  return rows;
}

export async function appCheck({ env, fetchImpl, now = () => Date.now(), observation_recorder, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), judge }) {
  const headSha = (env.ADMISSION_HEAD_SHA ?? "").trim();
  if (!/^[0-9a-f]{40}$/.test(headSha)) {
    if (!admissionAppConfigured(env)) return { posted: false, reason: ADMISSION_APP_NOT_CONFIGURED };
    return { posted: false, reason: "the admission step reported no head commit; nothing to post (the required check stays missing)" };
  }
  const success = env.ADMISSION_OUTCOME === "success";
  const verdict = (env.ADMISSION_VERDICT ?? "").trim() || (success ? "ADMITTED" : "NOT ADMITTED");
  // Merge Admission v0.1 §10: the title names the mode, "ADMITTED [normal · code · reruns 0]".
  const mode = (env.ADMISSION_MODE ?? "").replace(/[\r\n[\]]/g, " ").trim();
  // PR-戊 2: the admission mode first. Unread, nothing is posted (in node mode a green check here would open the PR page's merge).
  let admissionMode, unread = null, subject = null;
  try {
    subject = admissionModeSubject(env, { headSha, prNumber: env.ADMISSION_PR_NUMBER });
    admissionMode = await readAdmissionMode({ env, fetchImpl, now, subject });
  } catch (error) {
    unread = { posted: false, error: error instanceof Error ? error.message : String(error) };
    // The same record a failed post leaves (postAppCheck); the merge slot check below does not depend on the mode.
    const recorder = observation_recorder ?? createNaturalRecorder({ env, sourceUrl: import.meta.url, sourcePath: "scripts/ci/whimwren-work-admission.mjs" });
    recorder.record("app_check", { prNumber: env.ADMISSION_PR_NUMBER, headSha, name: APP_CHECK_NAME, result: unread, admitStepOutcome: env.ADMISSION_OUTCOME, failure_code: "APP_POST_FAILED" });
    if (!observation_recorder) recorder.finish("returned");
  }
  const result = unread ?? await postModeAdmission({
    env, fetchImpl, now, observation_recorder, admissionMode, headSha, success, title: mode ? `${verdict} [${mode}]` : verdict, prNumber: env.ADMISSION_PR_NUMBER,
    summary: `whimwren-work-admission ${success ? "admitted" : "did not admit"} this head (run ${env.GITHUB_RUN_ID ?? "?"})${mode ? ` in mode ${mode}` : ""}.`
      + (!success && (env.ADMISSION_REASONS ?? "").trim()
        ? ` Reasons: ${admissionReasonsWithGuidance(env.ADMISSION_REASONS.split(";").map((one) => one.trim()).filter(Boolean)).join("; ")}.`
        : ""),
  });
  result.admission_mode = admissionMode ? { mode: admissionMode.mode, generation: admissionMode.generation } : null;
  // The lease cycles nobody claimed are counted by asking again as long as Whimwren says so; then the list of the generation that
  // is current by then is cleared. The check of this head is posted already: a failure here is said and left to the next run
  // (every pull request event, the hourly re-verification, every push to main).
  if (admissionMode && result.posted) {
    try {
      let current = admissionMode;
      while (current && current.recheck_after_seconds > 0) {
        await sleep(current.recheck_after_seconds * 1000);
        current = await readAdmissionMode({ env, fetchImpl, now, subject });
      }
      if (current) {
        result.admission_mode = { mode: current.mode, generation: current.generation };
        result.rejudged = await clearAdmissionRejudge({ env, fetchImpl, now, observation_recorder, mode: current, judge, subject });
      }
    } catch (error) {
      result.rejudge_error = error instanceof Error ? error.message : String(error);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// The pull request's Binding (read by the gate, whimwren-merge-executor, whimwren-merge-slot-ci, pr-repush-preflight).

export async function resolvePullRequestBinding(fetchImpl, env, pr,
  { workspace = env.GITHUB_WORKSPACE, scope, readOnly = false } = {}) {
  return resolvePRTaskBinding({ scope, repository: env.GITHUB_REPOSITORY, prNumber: pr?.number,
    headSha: pr?.head?.sha, baseSha: pr?.base?.sha, targetBranch: pr?.base?.ref, readOnly,
    command: async input => {
      const response = await whimwrenRpc(fetchImpl, env, workspace, VERIFY_RPC, input);
      // The code stays; the message names the answer (Task 6c49037d: it was lost, so #1532's status is unknown).
      if (response.status !== 200)
        throw Object.assign(new PRTaskBindingError('pr_binding_transport_refused'),
          { httpStatus: response.status, message: `pr_binding_transport_refused (HTTP ${response.detail})` });
      if (response.body?.status === 'rejected') {
        const code = response.body.error_code;
        throw new PRTaskBindingError(typeof code === 'string' && /^[a-z][a-z0-9_]{0,100}$/i.test(code)
          ? code : 'pr_binding_native_refused');
      }
      return response.body;
    } });
}

// Task 6c49037d (PLAN-ci-transient-self-recover-20261205 §1.3, §3.2): the Whimwren calls ("<rpc>#<action>") whose server side
// may be sent again, each with its evidence. Only these go through withTransientRetry, the same request body each time.
// Everything else is sent once: the hosted train's calls (its next tick asks again; except role_probe and work_pending, which
// hostedRpcPort in whimwren-train-hosted.mjs replays), the admission mode read (the migrations define no admission_mode action of
// whimwren_work_verify_v1: no evidence it only reads), publication_abort (an aid).
export const WHIMWREN_RETRY_CALLS = Object.freeze([
  // Takes work_claim_lock before it writes and never writes an existing binding again (20261108161615 :444-511).
  `${VERIFY_RPC}#resolve_pr_claim`,
  // The head verification: a head verified again is not counted again (20261003180000 :8-9).
  `${VERIFY_RPC}#`,
  // A hop already carried answers replayed.
  `${VERIFY_RPC}#carry_main_merge`,
  // unique (claim_id, execution_epoch, publication_key), on conflict do nothing (20261011131755 :661, :922); the key is in the body.
  `${VERIFY_RPC}#publication_begin`,
  // The same check_run_id answers replayed (20261031090000 :818-821).
  `${VERIFY_RPC}#publication_finish`,
  // The Owner review door reuses the pending request and replays a grant use (Task 2b2359da).
  `${OWNER_REVIEW_RPC}#${OWNER_REVIEW_ACTION}`,
  // The same door under the size and review-waiver actions (task 22c5a0ff).
  `${OWNER_REVIEW_RPC}#${PR_SIZE_EXCEPTION_ACTION}`,
  `${OWNER_REVIEW_RPC}#${INDEPENDENT_REVIEW_WAIVER_ACTION}`,
]);

// Hosted identity (Task 73ec65dd; PLAN-train-executor-credential-20261205; framework revision 23). A job that GitHub
// gives identity variables to (permissions id-token: write) asks GitHub for a proof with a fixed audience and sends the
// call to the Worker's hosted door instead of sending a token hash. The three values below are the contract's
// (apps/whimwren-cloud/worker/ci-hosted-identity.contract.json; whimwren-work-admission.test.mjs compares them). The token is
// used only when the door answers that nothing ran: the door's own header with an error_code starting HOSTED_IDENTITY_,
// or, from a Worker that has no such door yet, 404 or 405. Every other answer is final. Callers without the two
// variables (the resident node, local tools) are unchanged.
export const HOSTED_IDENTITY_ENDPOINT = "https://whimwren.com/v1/ci/hosted/rpc";
export const HOSTED_IDENTITY_AUDIENCE = "whimwren-ci-hosted-v1";
export const HOSTED_IDENTITY_RPCS = Object.freeze(["whimwren_owner_grant_admission_door_v1", "whimwren_owner_grant_door_consume_v1",
  "whimwren_work_claim_adopt_v1", "whimwren_work_claims_active_v1", "whimwren_work_merge_slot_holders_v1", "whimwren_work_merge_slot_return_v1",
  "whimwren_work_merge_slot_touch_v1", "whimwren_work_verify_v1"]);
const HOSTED_IDENTITY_ABSENT_STATUSES = Object.freeze([404, 405]);
const hostedIdentityProofs = new Map();
let hostedIdentityNoted = "";
// One line per run and path: which credential the Whimwren calls used.
function noteCredentialPath(text) {
  if (hostedIdentityNoted === text) return;
  hostedIdentityNoted = text;
  process.stderr.write(`whimwren credential path: ${text}\n`);
}
async function hostedIdentityProof(fetchImpl, env) {
  let requestUrl;
  try { requestUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL); } catch { return null; }
  if (requestUrl.protocol !== "https:" || !/^[a-z0-9-]+\.actions\.githubusercontent\.com$/.test(requestUrl.hostname)) return null;
  requestUrl.searchParams.set("audience", HOSTED_IDENTITY_AUDIENCE);
  const cached = hostedIdentityProofs.get(requestUrl.href);
  if (cached && cached.exp - 60 > Date.now() / 1000) return cached.value;
  try {
    const response = await fetchImpl(requestUrl.href, { method: "GET",
      headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`, accept: "application/json", "user-agent": "whimwren-work-admission" } });
    const value = response.status === 200 ? (await response.json())?.value : null;
    if (typeof value !== "string" || value.split(".").length !== 3) return null;
    const exp = JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString("utf8")).exp;
    if (typeof exp === "number") hostedIdentityProofs.set(requestUrl.href, { value, exp });
    return value;
  } catch { return null; }
}
function hostedIdentityDoor(headers) {
  return headers?.get?.("x-whimwren-hosted-identity") === "1";
}
// The door's reply when it is final, or null when the token is to be used.
async function hostedIdentityCall(fetchImpl, env, rpc, input, listed) {
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || !HOSTED_IDENTITY_RPCS.includes(rpc)) return null;
  const proof = await hostedIdentityProof(fetchImpl, env);
  let reason = "HOSTED_IDENTITY_PROOF_UNAVAILABLE";
  let reply = { status: 401, body: { error_code: reason }, detail: `HTTP 401 ${reason} (GitHub issued no identity proof)`, headers: new Headers() };
  if (proof) {
    const init = { method: "POST", headers: { authorization: `Bearer ${proof}`, "content-type": "application/json", accept: "application/json",
      "user-agent": "whimwren-work-admission" }, body: JSON.stringify({ p_input: input }) };
    if (listed) init[Symbol.for("whimwren-read-request-no-retry")] = true;
    const response = await fetchImpl(`${HOSTED_IDENTITY_ENDPOINT}/${rpc}`, init);
    let text = "";
    let body = null;
    try {
      text = await response.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    reply = { status: response.status, body, detail: describe(response.status, body, text, response.headers), headers: response.headers };
    const code = typeof body?.error_code === "string" ? body.error_code : "";
    const door = hostedIdentityDoor(response.headers);
    if (!(door ? code.startsWith("HOSTED_IDENTITY_") : HOSTED_IDENTITY_ABSENT_STATUSES.includes(response.status))) {
      noteCredentialPath("oidc");
      return reply;
    }
    reason = `${code || `HTTP ${response.status}`}${typeof body?.confirm_path === "string"
      ? `; Owner confirmation: ${DEFAULT_CONFIRM_ORIGIN}${body.confirm_path}` : ""}`;
  }
  if (!env.WHIMWREN_CONTEXT_READ_TOKEN) {
    noteCredentialPath(`none; hosted identity not used (${reason})`);
    return reply;
  }
  noteCredentialPath(`token; hosted identity not used (${reason})`);
  return null;
}

export async function whimwrenRpc(fetchImpl, env, workspace, rpc, input, { sleep = sleepMs } = {}) {
  const { url: base, key } = resolvePublicSupabaseConfig(env, workspace);
  const init = {
    method: "POST",
    headers: {
      apikey: key,
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "whimwren-work-admission",
    },
    // With GitHub's identity variables and no token the hosted door's answer is final and this body is never sent.
    body: JSON.stringify({ p_token_hash: env.WHIMWREN_CONTEXT_READ_TOKEN || !env.ACTIONS_ID_TOKEN_REQUEST_URL
      ? sha256Hex(env.WHIMWREN_CONTEXT_READ_TOKEN) : null, p_input: input }),
  };
  const action = typeof input?.action === "string" ? input.action : "";
  const listed = WHIMWREN_RETRY_CALLS.includes(`${rpc}#${action}`);
  // The one bounded retry (review of Task 6c49037d): a call retried here tells a caller's own read retry (the resident node's
  // withReadRetry, read-retry.mjs) not to repeat it; that wrapper then sends it once, still with its stage's timeout.
  if (listed) init[Symbol.for("whimwren-read-request-no-retry")] = true;
  const once = async () => {
    const hosted = await hostedIdentityCall(fetchImpl, env, rpc, input, listed);
    if (hosted) return hosted;
    const response = await fetchImpl(`${base}/rest/v1/rpc/${rpc}`, init);
    let text = "";
    let body = null;
    try {
      text = await response.text();
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body, detail: describe(response.status, body, text, response.headers), headers: response.headers };
  };
  if (!listed) {
    const { headers, ...reply } = await once();
    return reply;
  }
  const { response, failure } = await withTransientRetry(once, { sleep, baseMs: retryBaseMs(env.WHIMWREN_RPC_RETRY_BASE_MS),
    label: action ? `${rpc} ${action}` : rpc });
  if (failure !== null) throw failure;
  const { headers, ...reply } = response;
  return reply;
}

// The merge slot state for the app-check step; without one (admission
// stopped before verifying), unknown, which fails the check.
export function mergeSlotOutputs(outcome) {
  const slot = outcome.merge_slot;
  const clean = (value) => String(value ?? "").replace(/[\r\n]/g, " ");
  const state = slot ? slot.state : "unknown";
  return [`merge_slot=${clean(state)}`, `merge_slot_ref=${clean(slot && slot.ref)}`,
    `merge_slot_until=${clean(slot && slot.until)}`, `merge_slot_tip=${clean(slot && slot.tip)}`];
}

export async function main(argv = process.argv.slice(2), env = process.env, fetchImpl = globalThis.fetch, { readPolicyFile = fs.readFileSync } = {}) {
  const modeIndex = argv.indexOf("--mode");
  const mode = modeIndex >= 0 ? argv[modeIndex + 1] : "required";
  // Offline: neither the fetch nor the environment's tokens are touched.
  if (mode === "prepush") return prepush(argv);
  fetchImpl = withGithubReadRetry(fetchImpl, env);
  if (!["required", "gate", "reverify", "dispatch-admit", "app-check"].includes(mode)) {
    console.error("usage: whimwren-work-admission.mjs --mode required|gate|reverify|dispatch-admit|app-check|prepush");
    return 2;
  }
  if (mode === "app-check") {
    const result = await appCheck({ env, fetchImpl });
    console.log(JSON.stringify(result, null, 2));
    if (result.error) {
      console.error(`::error title=${APP_CHECK_NAME}::${result.error}`);
      return 1;
    }
    if (!result.posted) console.error(`::notice title=${APP_CHECK_NAME}::${result.reason}`);
    const unsettled = [...(result.rejudge_error ? [result.rejudge_error] : []),
      ...(result.rejudged ?? []).filter((row) => row.done === "error").map((row) => `#${row.pr}: ${row.error}`)];
    if (unsettled.length) console.error(`::warning title=${APP_CHECK_NAME}::admission mode list not cleared (the next run clears it): ${unsettled.join("; ").replace(/[\r\n]+/g, " ")}`);
    return 0;
  }
  if (mode === "reverify") {
    const result = await reverify({ env, fetchImpl, workspace: env.GITHUB_WORKSPACE, readPolicyFile });
    console.log(JSON.stringify(result, null, 2));
    appendFile(env.GITHUB_STEP_SUMMARY, renderReverifySummary(result));
    if (result.errors.length) {
      console.error(`::error title=whimwren-work-admission re-verification::${result.errors.length} PR(s) could not be re-verified`);
      return 1;
    }
    return 0;
  }
  const eventName = env.GITHUB_EVENT_NAME ?? "";
  let event = null;
  if (env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH)) {
    event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  }
  let outcome;
  try {
    if (mode === "gate") outcome = await gate({ env, event, eventName, fetchImpl });
    else if (mode === "dispatch-admit") outcome = await dispatchAdmit({ env, fetchImpl, workspace: env.GITHUB_WORKSPACE });
    else outcome = await evaluate({ env, event, eventName, fetchImpl, workspace: env.GITHUB_WORKSPACE, withSummary: true, readPolicyFile });
  } catch (error) {
    // Review MINOR-2: an admission run that fails still says in which mode.
    const admissionMode = mode === "required" ? resolveMode({ env, workspace: env.GITHUB_WORKSPACE, readFile: readPolicyFile }) : null;
    outcome = emptyOutcome(eventName);
    if (admissionMode) outcome.admission_mode = modeOutcome(admissionMode);
    outcome.verdict = "ERROR";
    outcome.error = error instanceof Error ? error.message : String(error);
  }
  outcome.mode = mode;
  console.log(JSON.stringify(outcome, null, 2));
  appendFile(env.GITHUB_STEP_SUMMARY, renderSummary(outcome));
  appendFile(env.GITHUB_OUTPUT, [
    `admitted=${outcome.admitted ? "true" : "false"}`,
    `automation_self_hosted=${outcome.admitted && outcome.automation_self_hosted === true ? "true" : "false"}`,
    // PR-戊 1 (EITHER_GATE_SOURCE): where the heavy jobs run, and whether the nodes run them once more as a shadow.
    `runner=${outcome.admitted && (outcome.runner === "hosted" || outcome.runner === "self-hosted") ? outcome.runner : ""}`,
    `node_shadow=${outcome.admitted && outcome.node_shadow === true ? "true" : "false"}`,
    `enforced=${String(outcome.enforced)}`,
    `verdict=${outcome.verdict ?? ""}`,
    `reasons=${(outcome.reasons ?? []).join("; ").replace(/[\r\n]/g, " ")}`,
    `claim_id=${outcome.claim_id ?? ""}`,
    // PR-戊 2: whom the admission mode is asked about (admissionModeSubject: ADMISSION_SCOPE, ADMISSION_CLAIM_FENCE, ADMISSION_EXECUTION_EPOCH).
    `scope=${outcome.scope ?? ""}`,
    `claim_fence=${(outcome.claim && outcome.claim.fence) ?? (outcome.claim_binding && outcome.claim_binding.fence) ?? ""}`,
    `execution_epoch=${(outcome.claim_binding && outcome.claim_binding.execution_epoch) ?? ""}`,
    `head_sha=${outcome.head_sha ?? ""}`,
    `admission_mode=${String((outcome.admission_mode && outcome.admission_mode.label) ?? "").replace(/[\r\n]/g, " ")}`,
    ...mergeSlotOutputs(outcome),
    "",
  ].join("\n"));
  // Task 9a248591 c: hand the reasons to the app-check step in the same job
  // via GITHUB_ENV, so the workflow file itself stays byte-identical (its
  // bytes are pinned by the runner-budget legacy policy).
  if (mode === "required") {
    appendFile(env.GITHUB_ENV,
      `ADMISSION_REASONS=${(outcome.reasons ?? []).join("; ").replace(/[\r\n]/g, " ")}\n`);
  }
  if (outcome.error) {
    console.error(`::error title=whimwren-work-admission::${withTokenHint(outcome.error)}`);
    return 1;
  }
  // PR_NOT_OPEN: the workflow posts no check for it, but the run still fails:
  // the runner hook admits a workflow-changing pull request's jobs on the
  // admission run's success alone (confirmation review MAJOR-N1).
  if (outcome.verdict === "PR_NOT_OPEN") {
    console.error(`::error title=whimwren-work-admission::${outcome.reasons.join("; ")}`);
    return 1;
  }
  if (!outcome.admitted) {
    const text = withTokenHint(`${outcome.verdict}: ${admissionReasonsWithGuidance(outcome.reasons).join("; ")}`);
    if (mode === "required" || mode === "dispatch-admit") {
      console.error(`::error title=whimwren-work-admission::${text}`);
      return 1;
    }
    // Merge Admission step 2 (review MAJOR-1): on attempt 1 a gate that does
    // not admit succeeds and its heavy jobs are skipped (the admission check
    // already shows why). A re-run that is not admitted fails instead, so the
    // run is red and skipped heavy jobs never look like a pass.
    if (mode === "gate" && rerunAttempt(env)) {
      console.error(`::error title=admission-gate::${text}; this re-run did not run the heavy jobs.`);
      return 1;
    }
    console.error(`::warning title=admission-gate::${text}; heavy jobs are skipped.`);
    return 0;
  }
  return 0;
}

// PermissionSimplification §3.5: a missing token, or one whose Binding no
// longer holds the ci-admission role (for example after a rotation moved the
// role to a new token), names the secret to update instead of only the code.
export const ADMISSION_TOKEN_HINT = "Fix: set the whimwren-admission environment secret WHIMWREN_ADMISSION_TOKEN "
  + "to the token of the Binding that holds the ci-admission role (Whimwren /oauth/connections). "
  + "A rotation moves the role to the new token at once; update the secret with the new token.";
export function withTokenHint(text) {
  return /WHIMWREN_CONTEXT_READ_TOKEN is not set|admission_binding_required/.test(text)
    ? `${text} ${ADMISSION_TOKEN_HINT}` : text;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Both the trusted publisher and the branch gate use native fetch. Reuse
  // the installed hook's bounded routing setup without changing credentials,
  // TLS, admission rules or any machine setting.
  try {
    // The prepush mode never uses the network, so it needs no proxy routing.
    const cliArguments = process.argv.slice(2);
    const offline = cliArguments.includes("--mode") && cliArguments[cliArguments.indexOf("--mode") + 1] === "prepush";
    const proxyArguments = offline ? null : proxyBootstrapArguments();
    if (proxyArguments) {
      const child = spawnSync(process.execPath, proxyArguments, { env: process.env, stdio: "inherit" });
      if (child.error) throw new Error("The proxy-enabled admission process could not start.");
      process.exit(Number.isInteger(child.status) ? child.status : 1);
    }
  } catch (error) {
    console.error(`::error title=admission-gate::${error.message}`);
    process.exit(1);
  }
  main().then((code) => process.exit(code), (error) => {
    console.error(error);
    process.exit(1);
  });
}

// The original dispatch has no per-PR final envelope; retain its real event without assigning a fake target.
export async function dispatchAdmit(args) {
  const recorder=createNaturalRecorder({env:args.env,workspace:args.workspace,sourceUrl:import.meta.url,sourcePath:"scripts/ci/whimwren-work-admission.mjs"});
  return observeEvaluation(dispatchAdmitCore,{...args,observation_entry:"dispatch_admit",observation_close_owned:true},recorder);
}
