// Independent review gate, batch 1 slice 2 (Task 22c5a0ff): the two MCP tools
// over the receipt doors of migration 20261231230000. The database resolves the
// claim from the PR, checks separation from the holder and head authorizers,
// and answers a refusal as {status:'rejected',code}; the Worker only registers
// the tools, their scopes and their schemas.

export const workReviewRpcByTool = {
  whimwren_work_review_submit: "whimwren_work_review_submit_v1",
  whimwren_work_review_read: "whimwren_work_review_read_v1",
} as const;

export const workReviewTools = [{
  name: "whimwren_work_review_submit",
  title: "Submit an independent review",
  description: "Submit an independent review receipt for one pull request's exact head, so the admission check can tell another connection reviewed that head. You must be a different connection (Binding) from the claim holder and from everyone who authorized a head for the claim; reviewing your own work is refused with review_same_binding. Do not send claim_id: the server finds the claim from repository and pr_number, refuses review_no_claim when no live claim is bound to the pull request, and refuses review_head_not_authorized when head_sha is not an authorized head of that claim, so push and authorize the head first and review after; a receipt cannot be planted for a future head. verdict pass or conditional_pass requires checked to contain diff_read, completion_criteria and tests_evidence, refused review_checked_incomplete otherwise. conditional_pass is only for non-blocking conditions that do not require changing this pull request's code, written into findings_summary; if the code must change, give fail. findings_summary is required, at least 200 characters: what you read and what you found. A fail is sticky: another reviewer's pass does not clear it; only your own later verdict on the same head, a pass on a new head, or the Owner voiding the receipt clears it. Receipts are immutable and bound to repository, pr_number, head_sha and base_ref, so a new head or a new base branch needs a new review; do not push an empty commit after a pass. Repeating the same idempotency_key with the same arguments returns the original receipt. A refusal has status rejected and code, for example review_no_claim.",
  inputSchema: {
    type: "object",
    properties: {
      repository: {type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$", description: "Repository as owner/name."},
      pr_number: {type: "integer", minimum: 1, maximum: 999999999, description: "Pull request number."},
      head_sha: {type: "string", pattern: "^[0-9a-fA-F]{40}$", description: "The exact head commit you reviewed, full 40-hex."},
      base_ref: {type: "string", minLength: 1, maxLength: 200, pattern: "^\\S+$", description: "Target branch the pull request merges into, for example main."},
      verdict: {type: "string", enum: ["pass", "conditional_pass", "fail"], description: "conditional_pass only for non-blocking conditions; code that must change is fail."},
      findings_summary: {type: "string", minLength: 200, maxLength: 20000, description: "What you read and what you found, at least 200 characters; for conditional_pass, the non-blocking conditions."},
      checked: {type: "array", maxItems: 20, uniqueItems: true,
        items: {type: "string", pattern: "^[a-z][a-z0-9_]{0,63}$"},
        description: "What you checked. pass and conditional_pass must include diff_read, completion_criteria and tests_evidence."},
      idempotency_key: {type: "string", minLength: 8, maxLength: 160, description: "New for each new review; repeating it with the same arguments returns the original receipt."},
    },
    required: ["repository", "pr_number", "head_sha", "base_ref", "verdict", "findings_summary", "checked", "idempotency_key"],
    additionalProperties: false,
  },
}, {
  name: "whimwren_work_review_read",
  title: "Read independent reviews",
  description: "Read the independent review receipts for one pull request, oldest first, each with its verdict, exact head, base branch, checked list and the server-derived reviewer label. The claim holder and each receipt's own reviewer also see findings_summary in full, so a fail is never a black box for the author; every other connection sees a summary without findings. Voided receipts stay listed with voided_at and void_reason and no longer count. Read-only: to review, call whimwren_work_review_submit from a connection that is neither the claim holder nor a head authorizer.",
  inputSchema: {
    type: "object",
    properties: {
      repository: {type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$", description: "Repository as owner/name."},
      pr_number: {type: "integer", minimum: 1, maximum: 999999999, description: "Pull request number."},
    },
    required: ["repository", "pr_number"],
    additionalProperties: false,
  },
}] as const;

export const workReviewToolPolicies = {
  whimwren_work_review_submit: {
    scopes: ["context:write"], readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
  whimwren_work_review_read: {
    scopes: ["context:read"], readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true,
  },
} as const;
