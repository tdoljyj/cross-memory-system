export const PROJECT_CONTEXT_KEY = "system:projects";

export const projectTools = [
  {
    name: "whimwren_project_mutate",
    description:
      "Create, update, complete, archive, restore, delete, or merge one Project Lifecycle v2 Canonical Project with CAS, Event, and immutable Receipt. Recognition metadata is evidence, not a lifecycle state. delete hides the Project, can be undone with restore, and keeps its name reserved. merge folds canonical_project_id into target_project_id, needs both base_version and target_base_version, and cannot be undone. A Project is created only when the Owner explicitly asked for it in this conversation: recognition.source=v2_explicit_create, the Owner's words in recognition.reason, user_confirmed=true. Never create one on your own recognition. update, complete, archive, restore and delete run only when the Owner asked for that operation on that Project: send the Owner's words in owner_instruction (never secrets or unrelated content) with user_confirmed=true; the connection needs write on that Project, and delete also needs expected_name, its current name. merge never runs from this tool: the refusal returns suggested_request for whimwren_owner_request, and the Owner's one approval on the confirm page merges. A Project with dismissed_at set in whimwren_project_list is a deleted one that restore brings back.",
    inputSchema: {
      type: "object",
      required: ["operation", "project_schema_version", "idempotency_key"],
      properties: {
        operation: { type: "string", enum: ["create", "update", "complete", "archive", "restore", "delete", "merge"] },
        canonical_project_id: { type: "string", format: "uuid" },
        project_schema_version: { type: "integer", const: 2 },
        base_version: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] },
        idempotency_key: { type: "string", minLength: 8, maxLength: 160 },
        request_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
        mutation: { type: "object" },
        recognition: {
          type: "object",
          properties: {
            confidence: { type: "number", minimum: 0, maximum: 1 },
            reason: { type: "string", minLength: 1, maxLength: 500 },
            source: { type: "string", enum: ["v2_explicit_create"] },
            source_refs: { type: "array", uniqueItems: true, items: { type: "string", format: "uuid" } },
          },
          additionalProperties: false,
        },
        target_project_id: { type: "string", format: "uuid" },
        target_base_version: { type: "integer", minimum: 1 },
        merge_reason: { type: "string", minLength: 1, maxLength: 500 },
        user_confirmed: { type: "boolean" },
        owner_instruction: { type: "string", minLength: 1, maxLength: 500 },
        expected_name: { type: "string", minLength: 1, maxLength: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "whimwren_project_list",
    description:
      "List the user's recognized canonical Projects, optionally filtering work progress. Recognition metadata and legacy certainty compatibility fields are not exposed. Dismissed and merged records are hidden by default.",
    inputSchema: {
      type: "object",
      properties: {
        progress_status: {
          type: "string",
          enum: ["not_started", "active", "paused", "completed", "archived"],
        },
        include_dismissed: { type: "boolean", default: false },
        query: { type: "string", maxLength: 120 },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
      },
      additionalProperties: false,
    },
  },
] as const;

export const projectRpcByTool = {
  whimwren_project_mutate: "whimwren_project_mutate_v2",
  whimwren_project_list: "whimwren_project_list_v2",
} as const;

export type ProjectToolName = keyof typeof projectRpcByTool;

export function isProjectTool(value: string): value is ProjectToolName {
  return value in projectRpcByTool;
}
