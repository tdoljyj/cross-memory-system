// Work Claim Admission v0.1, step 2 (development/contracts/execution-admission/
// WorkClaimAdmission.v0.1.md §4.2, §8.2). Five MCP tools over the step-1 RPCs,
// plus the resume fold-in. Behind WHIMWREN_WORK_CLAIMS_V1 so that deploying the
// Worker before the migration is applied changes nothing.

import { LEASE_KEY_PATTERN } from "./credential-prefix";
import { decisionAnswersSchema } from "./decision-notices";

export interface WorkClaimFeatureEnv {
  WHIMWREN_WORK_CLAIMS_V1?: string;
}

export function workClaimsEnabled(env: WorkClaimFeatureEnv) {
  return /^(1|true|on|enabled)$/i.test(env.WHIMWREN_WORK_CLAIMS_V1?.trim() ?? "");
}

export const WORK_CLAIMS_ACTIVE_RPC = "whimwren_work_claims_active_v1";
// Not an MCP tool: the p_tool whimwren_oauth_call dispatches on (a database name, changed with that function).
export const WORK_CLAIMS_ACTIVE_OAUTH_TOOL = "whimwren_work_claims_active";

export const workClaimRpcByTool = {
  whimwren_work_claim: "whimwren_work_claim_v1",
  whimwren_work_renew: "whimwren_work_renew_v1",
  whimwren_work_release: "whimwren_work_release_v1",
  whimwren_work_verify: "whimwren_work_verify_v1",
  whimwren_work_takeover: "whimwren_work_takeover_v1",
} as const;

// The numbers the texts below state. The database profile (work_claim_profile_v1) enforces them;
// work-claims-transport.test.mjs compares the two.
export const WORK_CLAIM_LIMITS = {
  lease_seconds: 7200, max_renewals: 12, hard_deadline_seconds: 86400,
  max_active_per_session: 3, max_active_per_binding: 60,
} as const;
const RENEW_WINDOW_MS = 30 * 60_000;

// Owner decision 26837596: where a claim's private key is written. Contract Appendix A.2 has the same text.
export const WORK_CLAIM_KEY_RULE = "Key: write lease_key only where this session alone can see it: your own context and your compaction summary. At every compaction, copy the current key into the summary character for character, or it is lost. Write it nowhere else: no file (local files included), memory, commit, pull request, record, log, or message to anyone or to another session (subagents included). When you use it, enter it only in a Whimwren tool that asks for it. The key proves this Task is yours; once another person or session sees it, it proves nothing. The session that actually claims is the claim's holder and the only party to it; delegating work does not move the claim or the key. A subagent does not claim: it works under the claim of the session that started it. A sub-session (a separate session that another session opened and the Owner does not talk to directly) may claim only work it can finish, release, or hand over within its own lifetime; it must not claim a pull request or other work that outlives it and then exit. A parent session must not expect a sub-session to return the key, and must not claim through a sub-session work the parent will still own after the sub-session ends.";
const KEEP_KEY = "Keep it in your own context and compaction summary, copied exactly at every compaction, and nowhere else.";

const scope = {
  type: "string",
  pattern: "^(global|project:[0-9a-fA-F-]{36})$",
  default: "global",
  description: "Context of the task: \"global\" (default) or \"project:<canonical_project_id>\".",
} as const;
const uuid = { type: "string", format: "uuid" } as const;
const writeSet = {
  type: "array", minItems: 1, maxItems: 200, uniqueItems: true,
  items: { type: "string", minLength: 1, maxLength: 400 },
  description: "Repository paths or globs this work will change (\"*\" within a segment, \"**\" across segments), or typed resources kind:value: storage:<connection_id>/<path under the registered root> (checked by the Whimwren storage write tools), repo:<owner>/<name>/<path>, record:<canonical id>. No whitespace; cover names with spaces by a glob. Normalized and sorted by the server.",
} as const;
const triggerRefs = {
  type: "array", maxItems: 50, uniqueItems: true,
  items: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_-]{0,31}:\\S{1,200}$" },
  description: "What set this work off, as kind:value (for example ghsa:GHSA-xxxx, ci:trivy@<base_sha>, issue:<n>, pr:<n>). Two claims that share a ref conflict whatever their titles, except a merge slot ref (merge:<owner>/<name>:<branch>), which names that branch's merge queue; in a repository the resident CI serves only the CI joins it, and a merge ref you send does not join it.",
} as const;
const idempotencyKey = { type: "string", minLength: 8, maxLength: 160 } as const;
const baseCommit = { type: "string", pattern: "^[0-9a-f]{7,64}$" } as const;
const holderSessionRef = { type: "string", minLength: 1, maxLength: 200, description: "Your client's own session id (Claude Code: the session_01… id; Codex: its session id), never a name you made up; leave it out when you cannot get it. The Owner opens your session from it." } as const;
const budget = { type: "object", description: "Declared estimates (model tokens, CI minutes). Recorded, not enforced in v1." } as const;
const leaseSeconds = { type: "integer", minimum: 60, maximum: 7200, description: "Shorter than the profile default (7200) if the work is small." } as const;
const holderLabel = {
  type: "string", minLength: 1, maxLength: 200,
  description: "One line for people, shown to the Owner on the Whimwren work claims page as self-reported: what you are doing, which client, which machine (for example \"C-3 baseline refreeze · Claude Code · office laptop\"). Send it with every claim and takeover.",
} as const;
const holderClient = { type: "string", minLength: 1, maxLength: 80, description: "Your client, as people know it: Claude Code, Codex, ChatGPT, claude.ai… Self-reported." } as const;
const holderSessionTitle = { type: "string", minLength: 1, maxLength: 200, description: "Your session's title as the Owner sees it in your client, when you can read it. Self-reported." } as const;
const leaseKey = {
  type: "string", pattern: LEASE_KEY_PATTERN,
  description: "The claim's current private lease key. Required for verify_edit, offer_handover, authorize_head and every renew/release after a handover, even on the same Binding. " + KEEP_KEY,
} as const;

const headAuthorization = {
  action: { type: "string", enum: ["authorize_head", "prepare_handover", "offer_handover", "accept_handover", "cancel_handover", "finish_handover", "ack_key", "shorten_lease"], description: "Optional command through the existing authenticated RPC. ack_key confirms receipt of the lease_key you were given (no renewal is spent); shorten_lease with shorten_seconds (60..7200) shortens the holder's own lease to that many seconds from now (bumps lease_version, refuses an open served pull request). For a page-free handover, the receiver prepares and keeps receiver_key private; the holder offers with its current lease_key; the receiver accepts with request_id and receiver_key. Only a public request_id is communicated. These commands do not spend a renewal. No Task, production or broader connection permission is granted." },
  request_id: uuid,
  delivery_id: uuid,
  receiver_key: { type: "string", pattern: LEASE_KEY_PATTERN, description: "Private receiving capability from prepare_handover. " + KEEP_KEY },
  repository: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$" },
  head_sha: { type: "string", pattern: "^[0-9a-f]{40}$", description: "Full exact commit SHA. No wildcard or future head is authorized." },
  target_branch: { type: "string", minLength: 1, maxLength: 200, pattern: "^\\S+$", description: "Omit it for a pull request: the server decides the branch a pull request merges into (main). Any other branch, such as the PR's own head branch, is refused with work_claim_target_branch_not_served. For a workflow dispatch, the exact ref the workflow runs on." },
  pr_ref: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}#[0-9]{1,10}$" },
  pr_number: { type: "integer", minimum: 1, maximum: 9999999999, description: "Optional known PR number for authorize_head. The holder-authorized call atomically binds this PR to the claim's Task; it must agree with pr_ref when both are given. A new relation has unknown PR lifecycle until the existing qualified CI observes it open; holder authorization never reopens a closed relation." },
  workflow: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,200}\\.ya?ml$", description: "Exact manually dispatched workflow file. Omit for a pull request." },
  idempotency_key: idempotencyKey,
} as const;

const renewProperties = {
  scope, claim_id: uuid, fence: { type: "integer", minimum: 1 }, lease_version: { type: "integer", minimum: 1 },
  progress_ref: { type: "string", minLength: 1, maxLength: 200 }, write_set: writeSet, trigger_refs: triggerRefs,
  lease_key: leaseKey, holder_session_ref: { ...holderSessionRef, description: "Host session id, audit only; recorded when lease_key moves the claim to your Binding." },
  holder_label: { ...holderLabel, description: "Replaces the claim's label (see whimwren_work_claim); omit to keep it." },
  holder_client: holderClient, holder_session_title: holderSessionTitle,
  shorten_seconds: { type: "integer", minimum: 60, maximum: 7200, description: "With action shorten_lease: the new remaining lease length in seconds from now. It must be strictly shorter than the current lease and is refused while an open pull request this claim served exists." },
  ...headAuthorization,
  decision_answers: { ...decisionAnswersSchema, description: "With action authorize_head: your answers to the decisions listed in new_decisions, when the project has that check on." },
} as const;
// Each alternative is a complete object: Hosts that normalize alternatives
// independently must preserve the surrounding business properties. anyOf
// also tolerates a Host that cannot apply `not`, without an ambiguous oneOf.
// SQL remains the command validator and authority boundary.
const renewCommand = (action: string, required: readonly string[]) => ({
  type: "object", properties: { ...renewProperties, action: { type: "string", const: action } },
  required, additionalProperties: false,
});

// Hosts may build a form from outer properties before selecting an alternative.
// Keep the complete union there, with no global default on the resolve path;
// each alternative independently remains closed and fully validates its input.
const verifyScope = {
  type: "string", pattern: "^(global|project:[0-9a-fA-F-]{36})$",
  description: "Optional fixed context constraint; omitted means derive and authorize the Task's actual context, never default global.",
} as const;
const verifyNormalProperties = {
  scope, claim_id: uuid,
  changed_paths: { type: "array", maxItems: 2000, items: { type: "string", minLength: 1, maxLength: 400 } },
  mechanical_paths_proven: {
    type: "array", maxItems: 2000,
    description: "CI-admission Binding only: declared mechanical literal paths independently verified against the exact PR base/head bytes; every entry must occur in changed_paths. Other callers cannot assert this proof. Without it full write-set coverage applies.",
    items: { type: "string", minLength: 1, maxLength: 400 },
  },
  mechanical_policy: {
    type: "object", additionalProperties: false, required: ["text", "sha256", "base_sha", "base_committed_at"],
    description: "CI-admission Binding only: the exact bytes of config/whimwren-mechanical-files.json at the trusted main commit the gate runs from. Native keeps the newest commit's list and reads only it; other callers cannot publish.",
    properties: {
      text: { type: "string", maxLength: 65536 }, sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
      base_sha: { type: "string", pattern: "^[0-9a-f]{40}$" }, base_committed_at: { type: "string", minLength: 20, maxLength: 40, pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T" },
    },
  },
  head_sha: { type: "string", pattern: "^[0-9a-f]{7,64}$" }, base_sha: { type: "string", pattern: "^[0-9a-f]{7,64}$" },
  pr_ref: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}#[0-9]{1,10}$" },
} as const;
const verifyResolveProperties = {
  action: { type: "string", const: "resolve_pr_claim" },
  scope: verifyScope,
  pr_ref: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}#[1-9][0-9]{0,9}$" },
  head_sha: { type: "string", pattern: "^[0-9a-f]{40}$" }, base_sha: { type: "string", pattern: "^[0-9a-f]{40}$" },
  target_branch: { type: "string", minLength: 1, maxLength: 200, pattern: "^\\S+$" },
  read_only: { type: "boolean", description: "True only narrows authority: do not bind or reactivate even for CI; ordinary Agents are always read-only." },
} as const;
const verifyEditProperties = {
  action: { type: "string", const: "verify_edit" },
  scope: { ...verifyScope, description: "Required actual Task context for holder editing; never inferred or defaulted." }, claim_id: uuid,
  fence: { type: "integer", minimum: 1 }, execution_epoch: { type: "integer", minimum: 1 },
  lease_version: { type: "integer", minimum: 1 },
  changed_paths: verifyNormalProperties.changed_paths, lease_key: leaseKey,
} as const;
const verifyProperties = {
  ...verifyNormalProperties, ...verifyResolveProperties, ...verifyEditProperties, scope: verifyScope,
  action: { type: "string", enum: ["resolve_pr_claim", "verify_edit"] },
  head_sha: verifyNormalProperties.head_sha, base_sha: verifyNormalProperties.base_sha,
  pr_ref: verifyNormalProperties.pr_ref,
} as const;


// Keep every known field name in every alternative. A Host that removes
// additional properties while trying an earlier alternative must not erase
// another command's discriminator, CAS or private proof. False schemas reject
// mode-inapplicable fields without treating them as removable extra fields.
// The outer object remains closed; the database remains the authority boundary.
const verifyAlternativeProperties = (allowed: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(Object.keys(verifyProperties).map((name) =>
    [name, Object.hasOwn(allowed, name) ? allowed[name] : false]));

export const workClaimTools = [
  {
    name: "whimwren_work_claim",
    description:
      "Claim one existing active Task for execution before spending anything on it: before model calls, installs, builds, tests, CI or subtasks. Declares the write set (paths or globs) and trigger refs. Rejected with work_claim_conflict when another live claim names the same task, intersects the write set, or shares a trigger ref (a merge slot ref merge:<owner>/<name>:<branch> never conflicts; in a repository the resident CI serves sending it does not join the queue, the CI joins once it has tested the pull request through); the conflict names the holder so you stop, not retry under another title. One session (holder_session_ref) holds at most 3 claims in hand (a claim whose Task has an open pull request, confirmed by the CI or named by your own authorize_head with its PR number, does not count) and one Binding at most 60 live claims across its sessions. Each new claim or takeover takes a token from the Task's bucket (8, one back per hour) and the Binding's bucket (30, one back per 15 minutes); claiming per step or keeping one claim are both fine. A continuation takes none: claiming a Task again within 15 minutes after your Binding released its latest claim as completed with a new evidence_ref, unless someone else waited for that claim (the answer names continued_from). work_claim_budget_exhausted names the limit hit, with retry_after for a rate bucket and continuation.reason when the claim did not continue. The claim carries a fence and a renewable lease: 2 h, set to 2 h from the moment of each whimwren_work_renew, at most 12 times and never past 24 h. A renewal needs new progress. A lease that is not renewed ends, and another session can take the Task. The answer gives your exact times and how to renew; write them in your notes. The answer's lease_key is the claim's private key: keep it in your own context and compaction summary, copied exactly at every compaction, and nowhere else; it lets this work continue after a reconnect gives you a new Binding. When the answer's claim says confirmed: false, the Task is only held for you until confirm_by: send whimwren_work_renew action=ack_key with the key first, and do nothing else with the claim before it succeeds. Idempotent by idempotency_key. A replay for a claim without confirmed returns a new lease_key and the earlier one stops working; a claim with confirmed never sends its key twice.",
    inputSchema: {
      type: "object",
      required: ["task_id", "write_set", "idempotency_key", "holder_label"],
      properties: {
        scope, task_id: uuid, write_set: writeSet, trigger_refs: triggerRefs, idempotency_key: idempotencyKey,
        base_commit: baseCommit, holder_session_ref: holderSessionRef, holder_label: holderLabel,
        holder_client: holderClient, holder_session_title: holderSessionTitle, budget, lease_seconds: leaseSeconds,
        decision_answers: decisionAnswersSchema,
      },
      additionalProperties: false,
    },
  },
  {
    name: "whimwren_work_renew",
    description:
      "Extend a claim's lease. Requires a new progress_ref (a head SHA or Receipt id you did not send before): a heartbeat without progress is refused with work_claim_no_progress. When the claim's Task is closed, renewals and authorize_head are refused with work_claim_task_closed: stop, close its open pull requests, then release the claim. Bumps lease_version, never the fence. Bounded by the profile's renewal count and hard deadline. A changed write_set or trigger_refs re-runs conflict detection before it is accepted. A merge slot ref (merge:<owner>/<name>:<branch>) never conflicts. In a repository the resident CI serves you do not join the merge queue yourself: the CI joins once it has tested the pull request's current head through, and a merge ref you send never puts you into the queue and is not an error; once the CI has put you in, a trigger_refs list without that ref leaves the queue and omitting trigger_refs keeps your place. merge_queue shows your state (head, waiting, lapsed, out), position and who is ahead. Only the head holds the slot (merge_slot_until, merge_slot_ci); you need not renew to keep a waiting place. The head's slot starts when it becomes head and lapses 45 minutes after that or its last renewal, later while CI reports on its pull request, and never after the hard cap; then the next entry becomes head, and a renewal that keeps the ref joins again at the back. The resident CI (the Owner's CI admission Binding) may also, for a live claim bound to a pull request whose current head it admitted, put the claim into that repository's merge:<owner>/<name>:main queue at the back (adding the ref, or joining again after a lapse, as such a renewal would) and extend its lease while CI runs, never past the hard deadline. It joins only a head that the resident's stage 8 has evaluated again and that passed the Owner review where one is required; joining is not merging, which still needs the required checks, and those require the Owner Grant where one is needed. Neither changes your fence, lease_version, progress_ref or renewal count, so your renewals stay valid. An explicit trigger_refs list replaces the whole list, including CI-added merge refs: leaving the ref out leaves the queue and keeps the work claim active. Omitting trigger_refs preserves the current refs and queue place. A confirmed latest required-check failure prevents the resident joining or extending and returns an already queued PR's slot. A renewal sets the later of the current expiry and the 2 h lease from now, within the hard deadline, so it never shortens a longer lease the CI gave; when a CI extension or a pull-request authorize_head already reached the hard deadline, a renewal is still accepted and the expiry stays at the deadline. When your Binding is not the holder (a reconnect gave you a new one), pass the claim's lease_key with a new progress_ref (for example reconnect:<session id>): the renewal then moves the claim to your Binding (transferred: true; fence unchanged), holder_session_ref names your session, and the answer carries a new lease_key that replaces the one you sent; keep it private. When an answer to a reconnect or a handover says key_status: confirm_to_move, the claim has not moved yet: the new key works only for action ack_key, until confirm_by, and the previous key and holder stay valid until that succeeds. Without the right key it is work_claim_not_holder; a wrong key from the holder is work_claim_lease_key_invalid. After the Owner hands a claim over on the Whimwren page (new fence, new key), every renew and release must carry the current key, even from the holder Binding; without it they are refused with work_claim_lease_key_required." + " Page-free voluntary handover uses action prepare_handover at the receiver, offer_handover at the current private-key holder, then accept_handover at the receiver. Only request_id is shared; receiver_key stays private. After execution protection is active, a reconnect or handover may return pending without a new key until all old executions are revoked; use the original receiving proof to finish or recover, and do not spend while pending. authorize_head approves one exact target with the current key; it is not a renewal and grants no CI/production permission, but for a pull-request target (not a workflow) it pins the lease to the claim's unchanged hard deadline, so the claim does not lapse while the PR waits; when the Task's last active PR is merged or closed the lease returns to 2 h from then. An authorized claim can hold its resources until the 24 h hard deadline. If you are dropping an open pull request this claim served, close it so the service can release the claim under the PR-end rules. See work_claim_release_pr_open before releasing it yourself. The Owner setting defaults On; Off blocks new exchanges, and staged rollout returns work_claim_handover_not_ready. Read Agent Contract Appendix A.2 before these commands. Claim views, including the one returned by authorize_head, list the Task's open pull requests in open_prs with pr_ref, status, covered and served. covered describes current head authorization coverage. served means this claim authorized with that pull request or was admitted for it." + " action ack_key confirms you received the claim's current lease_key after a new key is delivered: send claim_id and the current lease_key; it spends no renewal, changes no lease, fence, version or epoch, and a live claim whose current key is not confirmed after the grace period carries key_unconfirmed (an early loss signal, never proof of custody). When a claim says confirmed: false, or a move says key_status: confirm_to_move, ack_key is what makes it yours: before it only ack_key and release are accepted (work_claim_unconfirmed), and the 2 h lease starts with it. Handover text from the Whimwren page may ask you to add holder_session_ref and holder_label to it. action shorten_lease with claim_id, the current lease_key and shorten_seconds (60..7200) shortens your own lease to that many seconds from now: it must be strictly shorter, bumps lease_version, spends no renewal, and is refused with work_claim_shorten_lease_pr_open while an open pull request this claim served exists (close or finish the pull request first, or release under the PR-end rules).",
    inputSchema: {
      type: "object",
      anyOf: [
        renewCommand("authorize_head", ["action", "claim_id", "fence", "lease_version", "lease_key", "repository", "head_sha", "idempotency_key"]),
        renewCommand("prepare_handover", ["action", "claim_id", "fence", "holder_label", "idempotency_key"]),
        renewCommand("offer_handover", ["action", "request_id", "lease_key"]),
        renewCommand("accept_handover", ["action", "request_id", "receiver_key"]),
        renewCommand("cancel_handover", ["action", "request_id", "receiver_key"]),
        renewCommand("finish_handover", ["action", "delivery_id", "lease_key"]),
        renewCommand("ack_key", ["action", "claim_id", "lease_key"]),
        renewCommand("shorten_lease", ["action", "claim_id", "lease_key", "shorten_seconds"]),
        { type: "object", properties: renewProperties, additionalProperties: false,
          not: { required: ["action"] }, required: ["claim_id", "fence", "lease_version", "progress_ref"] },
      ],
      properties: renewProperties,
      additionalProperties: false,
    },
  },
  {
    name: "whimwren_work_release",
    description:
      "Release a claim you hold. completed or abandoned ends it; draining keeps it blocking conflicts while an already-dispatched, uncancellable action settles, and accepts no further renewal. When your Binding is not the holder, pass the claim's lease_key. Refused with work_claim_release_pr_open when there is an open pull request of the Task that this claim served (authorized with that pull request or admitted for it), unless another active claim of the Task is live or less than two hours remain before the hard deadline. Read open_prs for the list and served flags. Close a pull request if you are dropping it. Refused with work_claim_release_pr_unauthorized when completed cites a pull request as evidence but this claim never authorized a head: authorize_head with pr_number first, release after it merges.",
    inputSchema: {
      type: "object",
      required: ["claim_id", "fence", "outcome"],
      properties: {
        scope, claim_id: uuid, fence: { type: "integer", minimum: 1 },
        outcome: { type: "string", enum: ["completed", "abandoned", "draining"] },
        evidence_ref: { type: "string", minLength: 1, maxLength: 200, description: "PR, commit or Receipt the outcome rests on. With completed, a new one lets the next claim of the Task within 15 minutes continue without a token." },
        lease_key: leaseKey,
      },
      additionalProperties: false,
    },
  },
  {
    name: "whimwren_work_verify",
    description:
      "Check a CI gate, read the single Native PR-to-Task projection, or verify actual holder editing authority. Normal verify requires claim_id and preserves the live Task/fence, write-set, head authorization and CI-role checks; it never binds from PR prose. action=resolve_pr_claim takes an exact pr_ref/head_sha/base_sha/target_branch and derives the Task's current claim/scope/fence/epoch. Scope is optional only for this action: omission means unknown, never global; actual context permission is checked after deriving the Task. Ordinary Agents read existing bindings only. The existing explicit CI-admission Binding may discover an unbound PR from one unique current holder-key-authorized exact repo/head/target; read_only=true prohibits that write even for CI. read_only=false gives no extra authority. Resolution is not execution admission, never consumes the CI head meter and returns no private key. One PR belongs to one Task; a Task may have multiple PRs. action=verify_edit instead requires explicit scope, claim_id, fence, execution_epoch, lease_version, changed_paths and the current private lease_key. The server additionally checks context:write, the actual current holder, live Task and exact CAS/key/coverage; only success returns holder_edit_authorized:true. It creates no PR binding, execution admission, head-meter use or renewal; normal/resolve never accept a lease key or prove editing authority. Normal admitting verify still meters distinct heads per Task and requires the original CI identity and protected gates.",
    inputSchema: {
      type: "object", properties: verifyProperties, additionalProperties: false,
      anyOf: [
        { type: "object", required: ["claim_id"], not: { required: ["action"] },
          properties: verifyAlternativeProperties(verifyNormalProperties), additionalProperties: false },
        { type: "object", required: ["action", "pr_ref", "head_sha", "base_sha", "target_branch"],
          properties: verifyAlternativeProperties(verifyResolveProperties), additionalProperties: false },
        { type: "object", required: ["action", "scope", "claim_id", "fence", "execution_epoch", "lease_version", "changed_paths", "lease_key"],
          properties: verifyAlternativeProperties(verifyEditProperties), additionalProperties: false },
      ],
    },
  },
  {
    name: "whimwren_work_takeover",
    description:
      "Take over an expired claim (lease lapsed, holder gone). Issues a new claim on the same task with fence + 1 and marks the old one SUPERSEDED, so the old holder's fence is refused at verify and renew. A live, unexpired claim is refused with work_claim_still_active: priority never preempts. Inherits the old write set and trigger refs unless you pass new ones (re-checked for conflicts). Returns a new lease_key for the new claim (keep it private, and confirm it as for whimwren_work_claim); the old claim's key stops working. Idempotent by idempotency_key.",
    inputSchema: {
      type: "object",
      required: ["claim_id", "idempotency_key", "holder_label"],
      properties: {
        scope, claim_id: uuid, idempotency_key: idempotencyKey, write_set: writeSet, trigger_refs: triggerRefs,
        base_commit: baseCommit, holder_session_ref: holderSessionRef, holder_label: holderLabel,
        holder_client: holderClient, holder_session_title: holderSessionTitle, budget, lease_seconds: leaseSeconds,
        decision_answers: decisionAnswersSchema,
      },
      additionalProperties: false,
    },
  },
] as const;

export const workClaimToolPolicies = {
  whimwren_work_claim: {
    scopes: ["context:write"], readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
  whimwren_work_renew: {
    scopes: ["context:write"], readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
  },
  whimwren_work_release: {
    scopes: ["context:write"], readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true,
  },
  whimwren_work_verify: {
    // Qualified CI resolve may bind or reactivate a relation; ordinary Agents remain read-only.
    scopes: ["context:read"], readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
  whimwren_work_takeover: {
    scopes: ["context:write"], readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true,
  },
} as const;

// Resume fold-in. The Worker adds contract_version (what it serves at
// /whimwren-agent.md, so a Skill can compare its local copy) and the live claims
// of this user, and the Tasks of this scope that were claimed and left open.
// A failed claims read never fails the resume: the fields say so.
export function withWorkClaimContext(
  resume: unknown,
  contractVersion: number,
  claims: unknown,
): unknown {
  if (!resume || typeof resume !== "object" || Array.isArray(resume)) return resume;
  const record = resume as Record<string, unknown>;
  if (record.error) return resume;
  const body = claims && typeof claims === "object" && !Array.isArray(claims)
    ? claims as Record<string, unknown> : null;
  if (!body || body.status !== "ok" || !Array.isArray(body.active_work_claims)) {
    return { ...record, contract_version: contractVersion, active_work_claims: null, active_work_claims_unavailable: true };
  }
  return {
    ...record,
    contract_version: contractVersion,
    active_work_claims: body.active_work_claims,
    active_work_claim_count: body.active_work_claims.length,
    active_work_claims_next_step: "Claims this session made or took over: renew from 30 minutes before expires_at, as in your notes. A claim in your notes that is not listed has ended: if work remains, claim the Task again before writing. Leave other sessions' claims alone."
      + (body.active_work_claims.some((claim) => asRecord(claim)?.confirmed === false)
        ? " A claim with confirmed: false is only held until confirm_by: if it is yours, confirm it with whimwren_work_renew action=ack_key before anything else." : "")
      + (body.active_work_claims.some((claim) => asRecord(claim)?.confirmed === true)
        ? " First check the key of each claim that is yours: whimwren_work_renew action=ack_key with its claim_id and the lease_key from your compaction summary." : ""),
    ...(body.tasks_left_open ? { tasks_left_open: body.tasks_left_open } : {}),
    // Release reminders (task 2f860ac8): the SQL fold has carried
    // unreleased_work_claims since 20261229200000, but this fold-in
    // dropped it, so no Agent ever saw it on resume.
    ...(Array.isArray(body.unreleased_work_claims) && body.unreleased_work_claims.length
      ? {
          unreleased_work_claims: body.unreleased_work_claims,
          unreleased_work_claims_next_step:
            "Claims under this connection flagged as done or expiring but not released. For each: release it with whimwren_work_release if the work is done, renew it if you are still working, or say why it stays. Do not leave a finished claim unreleased.",
        }
      : {}),
    work_claim_profile: body.work_claim_profile ?? null,
  };
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const utcTime = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)}Z`;
const utcMinute = (ms: number) => `${utcDay(ms)} ${utcTime(ms)}`;

type JsonRecord = Record<string, unknown>;
const asRecord = (value: unknown): JsonRecord | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;

// Key confirmation (plan v0.5 §4.2, Owner decision aca0ac76). The database says which case it is; with its switch
// off none of these fields exists and the answers stay as they were.
export const WORK_CLAIM_CONFIRM_TEXT = {
  repeat: "Key is current.",
  previousConnection: "Key is current, but the claim is still on your previous connection. Renew once with this key to move it, then confirm the new key.",
  replayUnconfirmed: "This claim exists but is not confirmed, and its key is not sent twice. If you have the key, confirm it now. If you never received it, this claim failed: release it (whimwren_work_release with its fence and outcome abandoned) and claim again with a new idempotency_key. If the release asks for a key, wait until confirm_by, then claim again.",
  replayConfirmed: "The key was given once and is not repeated. Use the one in your context or compaction summary. If it is gone, follow lost key in contract Appendix A.2.",
  conflictHold: "Another claim is holding this until confirm_by and is not confirmed yet. Do not message its holder or the Owner. Try again after confirm_by. If it is your own lost claim, try to release it; if that is refused, wait until confirm_by.",
  released: "Released. This claim's key is void: remove it from your compaction summary.",
  holdEnded: "The hold ended without a confirmation, so nothing was claimed. Claim again with a new idempotency_key.",
} as const;
const until = (value: unknown) => {
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? utcMinute(at) : "confirm_by";
};
function confirmSteps(tool: string, answer: JsonRecord, claim: JsonRecord): string[] | null {
  if (answer.key_status === "not_repeated") {
    // "confirmed" is absent for a claim made before the switch and after it closed: that claim is a claim.
    return [claim.status !== "ACTIVE" ? ENDED
      : claim.confirmed === false ? WORK_CLAIM_CONFIRM_TEXT.replayUnconfirmed : WORK_CLAIM_CONFIRM_TEXT.replayConfirmed];
  }
  if (typeof answer.lease_key === "string" && answer.key_status === "confirm_to_move") {
    return [
      `Not moved yet: this new key works only for confirming, until ${until(answer.confirm_by)}. Confirm now: whimwren_work_renew action=ack_key with claim_id and this lease_key. Until it succeeds the Task has not moved: the previous key and holder stay valid, and you must not start work with this key. If this answer or the deadline is missed, repeat this call with your previous key (reconnect) or the same request_id and receiver_key (handover); if a handover is then refused as stale, prepare a new request. At a compaction before it succeeds, copy both this key and the previous key (or request_id and receiver_key) into the summary. After it succeeds the previous key is dead, the lease is 2 h, and earlier authorizations no longer count: authorize your current commit again.`,
      WORK_CLAIM_KEY_RULE,
    ];
  }
  if (typeof answer.lease_key === "string" && claim.confirmed === false) {
    return [
      `Not claimed yet: this Task is only held for you until ${until(claim.confirm_by)}. Confirm now: whimwren_work_renew action=ack_key with claim_id and this lease_key. Until it succeeds do not edit, push or delegate. If the confirm answer is lost, send the same confirm again. If the hold ends first, claim again with a new idempotency_key.`,
      WORK_CLAIM_KEY_RULE,
    ];
  }
  if (tool === "whimwren_work_renew" && answer.on_previous_connection === true) return [WORK_CLAIM_CONFIRM_TEXT.previousConnection];
  if (tool === "whimwren_work_renew" && answer.first_confirm === false) return [WORK_CLAIM_CONFIRM_TEXT.repeat];
  return null;
}

// The lines an answer that hands out a new lease_key carries, or the first confirmation of one, with this
// claim's own times. An ordinary renewal or head authorization returns no key and does not repeat them.
export function workClaimNextSteps(tool: string, answer: JsonRecord, now = Date.now()): string[] | null {
  if (tool === "whimwren_work_release") {
    // Only where key confirmation is on; otherwise the answer stays as it was.
    const ended = answer.status === "committed" ? asRecord(answer.claim) : null;
    return ended && ended.status !== "DRAINING" && typeof ended.confirmed === "boolean" ? [WORK_CLAIM_CONFIRM_TEXT.released] : null;
  }
  if (tool !== "whimwren_work_claim" && tool !== "whimwren_work_takeover" && tool !== "whimwren_work_renew") return null;
  const claim = asRecord(answer.claim);
  if (answer.status !== "committed" || !claim) return null;
  const confirm = confirmSteps(tool, answer, claim);
  if (confirm) return confirm;
  const confirmed = answer.first_confirm === true;
  if (typeof answer.lease_key !== "string" && !confirmed) return null;
  const expires = Date.parse(String(claim.expires_at)), latest = Date.parse(String(claim.hard_deadline_at));
  const renewals = claim.renewals;
  if (!Number.isFinite(expires) || !Number.isFinite(latest) || typeof renewals !== "number") return null;
  const left = Math.max(0, WORK_CLAIM_LIMITS.max_renewals - renewals);
  const renewable = expires < latest && left > 0 && claim.status !== "DRAINING";
  const from = expires - RENEW_WINDOW_MS;
  const renewFrom = from <= now ? "now" : `from ${utcDay(from) === utcDay(expires) ? utcTime(from) : utcMinute(from)}`;
  const lease = renewable
    ? `This lease is renewable. It ends ${utcMinute(expires)}; after that another session can take the Task. Renew ${renewFrom}, or before a command that would outlast it. ${left} renewal${left === 1 ? "" : "s"} left, latest end ${utcMinute(latest)}. Note claim_id, scope, this line and the next now.`
    : `This lease ends ${utcMinute(expires)} and cannot be extended now. Latest possible end: ${utcMinute(latest)}. Note claim_id, scope and this line now.`;
  // The Task had an earlier claim (its fence was raised), or the claim moved to another Binding or holder.
  const reauthorize = tool === "whimwren_work_takeover" || (tool === "whimwren_work_renew" && !confirmed)
    || answer.transferred === true || Number(claim.fence) > 1;
  return [
    confirmed ? "Claimed. After every compaction or resume, before anything else, send the same ack_key again with the key from your summary: it changes nothing and tells you at once whether the key survived. A lost key cannot be reissued."
      : WORK_CLAIM_KEY_RULE,
    `${lease} Notes kept anywhere but your own context and compaction summary must not hold the key; the compaction summary always must.${confirmed ? "" : " Keep your exact claim or takeover call, idempotency_key included, in the compaction summary too."}`,
    ...(renewable ? ["To renew: whimwren_work_renew with lease_key and a commit SHA or Receipt id never used on this claim. The new end is 2 h from that moment, not added on. Then update your notes."] : []),
    `${reauthorize ? "Earlier authorizations no longer count: authorize your current commit again. " : ""}Before pushing each commit: whimwren_work_renew action=authorize_head. For a pull request commit this holds the lease to the latest end, so ${confirmed ? "open the pull request right after; " : ""}no renewal is needed until a pull request of this Task merges or closes. Then the claim is usually released for you; if work remains, check whimwren_session_resume, then renew it or claim again.`,
    "Done or stopping: release the claim. Details: contract Appendix A.2 (key) and A.4 (renewal).",
  ];
}

const ENDED = "This claim has ended or is ending. Stop writing. If work remains, claim the Task again once it has ended, then authorize your current commit.";
const NO_EXTENSION = "The lease cannot be extended by renewal. Authorizing a pull request commit holds the lease to its limit. At the limit: contract Appendix A.4.";

// Structured refusal guidance: who can clear it, when, and the alternative path.
// next_step keeps the one-line text for older clients; next_step_detail carries the same
// guidance in fields a client can act on without parsing prose.
export interface WorkClaimNextStepDetail {
  code: string;
  who: "you" | "holder" | "owner" | "service" | "nobody";
  when: string;
  alternative: string;
}
interface RejectionGuidance { text: string; who: WorkClaimNextStepDetail["who"]; when: string; alternative: string; }
const guidance = (text: string, who: RejectionGuidance["who"], when: string, alternative: string): RejectionGuidance =>
  ({ text, who, when, alternative });
const rejectionGuidance: Readonly<Record<string, RejectionGuidance>> = {
  work_claim_lease_key_required: guidance("Pass the current lease_key from your own context or compaction summary. If it is truly gone, follow lost key in contract Appendix A.2. Do not ask the Owner.", "you", "now, or after the lease ends if the key is gone", "follow lost key in contract Appendix A.2; at the latest, wait for expiry and claim or take over"),
  work_claim_unconfirmed: guidance("Confirm first: whimwren_work_renew action=ack_key with claim_id and lease_key, before confirm_by.", "you", "now, before confirm_by", "confirm with ack_key; if the key never arrived, release the hold or let it end, then claim again with a new idempotency_key"),
  work_claim_unconfirmed_cooldown: guidance("Your last 3 holds on this Task were never confirmed. This connection can claim it again at retry_after. Confirm right after the next claim. Do not ask the Owner for extra claims.", "you", "at retry_after", "wait until retry_after, then claim and confirm at once"),
  work_claim_move_scope_changed: guidance("Move the claim first: renew with lease_key and a new progress_ref only, confirm the new key, then change write_set or trigger_refs with another renewal.", "you", "now", "repeat the renewal without write_set and trigger_refs"),
  work_claim_handover_text_already_delivered: guidance("The handover text was shown once and is not repeated. If it was lost, the Owner starts the handover again on the page, which voids the earlier text; until the new session confirms, the present holder keeps the claim.", "owner", "now", "start the handover again on the page, or leave the claim with its holder"),
  work_claim_lease_key_invalid: guidance("Check for a copy error. Otherwise this key was replaced: use the newest one this session confirmed or received. If this claim was offered or handed to another session, or that session now holds it: stop. If none of that applies and no key works: follow lost key in contract Appendix A.2.", "you", "now", "use the newest key this session received; if the claim went to another session, stop"),
  work_claim_expired: guidance(ENDED, "you", "once the claim has ended", "claim the Task again, then authorize your current commit"),
  work_claim_not_active: guidance(ENDED, "you", "once the claim has ended", "claim the Task again, then authorize your current commit"),
  work_claim_no_progress: guidance("Send a commit SHA or Receipt id not in used_progress_refs. Nothing new yet: commit your work, or record real progress with whimwren_event_append.", "you", "now", "commit work or record real progress, then renew with the new reference"),
  work_claim_renewal_budget_exhausted: guidance(NO_EXTENSION, "you", "before the lease limit", "authorize a pull request commit to hold the lease to its limit; at the limit, hand over or stop"),
  work_claim_hard_deadline: guidance(NO_EXTENSION, "you", "before the hard deadline", "authorize a pull request commit to hold the lease to its limit; at the limit, hand over or stop"),
  work_claim_not_holder: guidance("Not yours: leave it alone. Yours after a reconnect: renew with lease_key and a new progress_ref (for example reconnect:<session id>:<UTC time>, different each time), then authorize your current commit again.", "holder", "now", "if yours after a reconnect, renew with lease_key and a fresh progress_ref; otherwise coordinate with the holder"),
  work_claim_not_covered: guidance("Renew your claim with a write_set covering every path in uncovered, or claim again. Do not pass another holder's claim.", "you", "now, before writing", "widen the write_set by renewing, or claim the Task again"),
  work_claim_fence_mismatch: guidance("The claim moved to a newer fence: re-read the claim. If it is still yours, use the current fence and lease_version; if another session took it over, stop.", "you", "now", "re-read current claim state; continue only with the current fence if you still hold it"),
  work_claim_not_found: guidance("No such claim: check the claim_id and scope. If work remains, claim the Task first, then pass that claim.", "you", "now", "claim the Task and use the new claim_id"),
  work_claim_handover_pending: guidance("Stop new execution. Collect only through the original authenticated Native delivery or receiving Binding/private proof; no new claim, public id, fence or self-report bypasses the wait.", "service", "when old-execution revocation completes", "wait and collect through the original delivery path"),
  work_claim_free_handover_disabled: guidance("The Owner disabled free handover: do not exchange secrets or force a transfer. Keep the claim until it ends, or ask the Owner through the normal request path.", "owner", "when the Owner re-enables it or the lease ends", "wait for lease expiry and takeover, or an Owner decision"),
  work_claim_handover_not_ready: guidance("Handover rollout is not qualified yet: re-read the served capability and do not force a transfer.", "service", "when the rollout is qualified", "wait for lease expiry and takeover"),
  work_claim_handover_receiver_invalid: guidance("The receiving proof or Binding is wrong: the receiver re-prepares handover on its own Binding and shares only the new public request_id; never exchange keys.", "you", "now", "receiver calls prepare_handover again and the holder offers that exact request"),
  work_claim_handover_stale: guidance("The exact handover operation changed: re-read the current claim and capability, then prepare and offer a fresh request.", "you", "now", "start a fresh prepare/offer/accept sequence on current state"),
  work_claim_handover_no_renewal_left: guidance("No renewal is left to carry a handover: the Owner cannot bypass this. Finish within the lease or let it end for takeover.", "nobody", "at lease expiry", "complete within the remaining lease, or wait for expiry and takeover"),
  work_claim_budget_exhausted: guidance("Read limit: for a live-claim cap, finish or release a claim you hold first. For a rate bucket, wait until retry_after, or give the Owner the owner_request.confirm_url and claim again once approved. Never claim under another Task, key or Binding.", "you", "after releasing a claim, retry_after, or Owner approval", "release a held claim, wait out the rate bucket, or use the Owner request link"),
  work_claim_copies_full: guidance("Every race copy is taken: leave the race to the current copies and report to the Owner. Do not claim under another Task, key or Binding.", "owner", "when a copy ends or the Owner changes the race", "do other work; report to the Owner"),
  copy_not_adopted: guidance("Another copy was adopted first; yours is out. Stop work on this copy and tell the Owner; it needs no release.", "nobody", "never for this copy", "stop; pick up other work"),
  work_claim_still_active: guidance("The lease has not expired: leave it to its holder. Report to the Owner if you think it is stuck.", "holder", "when the lease expires", "coordinate with the holder, or take over after expiry"),
  work_claim_task_closed: guidance("The Task is closed: do not claim it. If work remains, the Owner reopens it or a new Task is created.", "owner", "when the Owner reopens or replaces the Task", "report to the Owner; do not work around the closure"),
  work_claim_target_branch_not_served: guidance("For a pull request, omit target_branch: the service decides main. Authorize again without it.", "you", "now", "retry authorize_head omitting target_branch"),
  work_claim_pr_binding_input_invalid: guidance("Fix the pull request reference so pr_ref and pr_number agree and name this repository, then authorize again.", "you", "now", "correct pr_ref/pr_number and retry authorize_head"),
};

// What to do about a refusal the holder can act on. The CI's normal verify and a losing race copy keep the
// database's own answer: neither may claim the Task again.
export function workClaimRejectionGuidance(tool: string, args: unknown, answer: JsonRecord):
  { next_step: string; next_step_detail: WorkClaimNextStepDetail } | null {
  // verify_edit answers a verdict with reasons, not status rejected.
  const verifyEdit = tool === "whimwren_work_verify" && asRecord(args)?.action === "verify_edit";
  if (tool === "whimwren_work_verify" && !verifyEdit) return null;
  const code = verifyEdit && answer.verdict === "REJECTED" && Array.isArray(answer.reasons) ? answer.reasons[0]
    : answer.status === "rejected" ? answer.error_code : null;
  if (typeof code !== "string" || answer.next_step !== undefined) return null;
  if (asRecord(answer.claim)?.copy_index != null) return null;
  if (code === "work_claim_release_pr_unauthorized") {
    const n = typeof answer.evidence_pr_number === "number" ? `PR #${answer.evidence_pr_number}` : "That pull request";
    return {
      next_step: `${n} is cited as evidence but this claim never authorized a head, so admission will reject it as unbound. Wanted: authorize_head on the current commit with pr_number, wait for admission to pass and the pull request to merge, then release. Already merged or closed: release citing the merge commit instead. Dropping it: close the pull request and release as abandoned.`,
      next_step_detail: { code, who: "you", when: "now, before releasing",
        alternative: "authorize_head with pr_number and release after merge, cite the merge commit, or close the pull request and release as abandoned" },
    };
  }
  if (code === "work_claim_release_pr_open") {
    const open = (Array.isArray(answer.open_prs) ? answer.open_prs : []).map(asRecord)
      .filter((pr) => pr?.served === true && typeof pr.pr_ref === "string")
      .map((pr) => `#${String(pr?.pr_ref).split("#")[1]}`);
    const [subject, it] = open.length === 1 ? [`PR ${open[0]} is`, "it"]
      : open.length ? [`PRs ${open.join(", ")} are`, "them"] : ["A pull request of this Task is", "it"];
    const merges = it === "it" ? "it merges" : "they merge";
    return {
      next_step: `${subject} still open. Wanted: keep the claim until ${merges}. Someone else continues: prepare_handover, offer_handover, accept_handover. Not wanted: close ${it}. Do not close and reopen ${it} just to release.`,
      next_step_detail: { code, who: "you", when: `when ${merges} or closes`,
        alternative: "hand over via prepare_handover/offer_handover/accept_handover, or close the pull request if it is not wanted" },
    };
  }
  // Every conflict is with a hold nobody confirmed yet: it is gone at confirm_by, so there is no one to write to.
  const conflicts = code === "work_claim_conflict" && Array.isArray(answer.conflicts) ? answer.conflicts.map(asRecord) : [];
  if (conflicts.length && conflicts.every((c) => c?.confirmed === false)) {
    return { next_step: WORK_CLAIM_CONFIRM_TEXT.conflictHold,
      next_step_detail: { code, who: "nobody", when: "after confirm_by", alternative: "try again after confirm_by; release it if it is your own lost claim" } };
  }
  if ((code === "work_claim_expired" || code === "work_claim_not_active" || code === "work_claim_idempotency_spent")
    && asRecord(answer.claim)?.confirmed === false) {
    return { next_step: WORK_CLAIM_CONFIRM_TEXT.holdEnded,
      next_step_detail: { code, who: "you", when: "now", alternative: "claim again with a new idempotency_key" } };
  }
  const found = Object.hasOwn(rejectionGuidance, code) ? rejectionGuidance[code] : null;
  return found ? { next_step: found.text,
    next_step_detail: { code, who: found.who, when: found.when, alternative: found.alternative } } : null;
}

export function workClaimRejectionNextStep(tool: string, args: unknown, answer: JsonRecord): string | null {
  return workClaimRejectionGuidance(tool, args, answer)?.next_step ?? null;
}

export function withWorkClaimGuidance(tool: string, args: unknown, answer: unknown): unknown {
  const record = asRecord(answer);
  if (!record || !(tool in workClaimRpcByTool)) return answer;
  const steps = workClaimNextSteps(tool, record);
  if (steps) return { ...record, next_steps: steps };
  const guidance = workClaimRejectionGuidance(tool, args, record);
  return guidance ? { ...record, ...guidance } : answer;
}
