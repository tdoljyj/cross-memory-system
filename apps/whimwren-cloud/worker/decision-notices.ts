// New Owner decisions reach the work they concern (Task eb115050, plan v0.4). The database decides everything
// (migration 20261230110000); here are only the fields a call may carry and where the list stands in an answer.

export const decisionAnswersSchema = {
  type: "array", maxItems: 50,
  description: "Your answers to the decisions listed in new_decisions, when the project has that check on.",
  items: {
    type: "object", required: ["decisions", "answer", "note"], additionalProperties: false,
    properties: {
      decisions: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", pattern: "^[0-9a-fA-F-]{36}@[0-9]{1,18}$" },
        description: "Refs exactly as listed: <decision id>@<version>." },
      answer: { type: "string", enum: ["changed", "later", "unrelated"],
        description: "changed: this work now follows it. later: it will be done elsewhere or at a later step. unrelated: it does not touch this work." },
      note: { type: "string", minLength: 1, maxLength: 500, description: "What you changed, where it will be done, or why it does not apply." },
      left_to: { type: "string", minLength: 1, maxLength: 200, description: "The Task or version that takes a decision left for later. Required for later when closing a Task or writing a plan note." },
    },
  },
} as const;

export const recordDecisionProperties = {
  decision_answers: decisionAnswersSchema,
  owner_decision: { type: "string", pattern: "^(not_a_decision|[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$",
    description: "For a task or note with authority=user_explicit: the id of the active decision record that holds what the Owner decided, or not_a_decision when the Owner's words decide nothing." },
  wording_only: { type: "boolean",
    description: "On an update of a decision: true when only the wording changes and what was decided stays the same, so work that has answered it is not asked again." },
} as const;

/** The list of new decisions comes first in a resume: the database's jsonb cannot keep an order. */
export function withNewDecisionsFirst(tool: string, value: unknown): unknown {
  if (tool !== "whimwren_session_resume" || !value || typeof value !== "object" || Array.isArray(value)) return value;
  const { new_decisions: list, ...rest } = value as Record<string, unknown>;
  return list === undefined ? value : { new_decisions: list, ...rest };
}
