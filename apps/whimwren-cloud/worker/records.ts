import { recordDecisionProperties } from "./decision-notices";
import { taskWorkflowSchema } from "./task-goal-delivery-schema";

export interface RecordFeatureEnv {
  PROJECT_VIEWS_V2?: string;
}

export function recordsV2Enabled(env: RecordFeatureEnv) {
  return /^(1|true|on|enabled)$/i.test(env.PROJECT_VIEWS_V2?.trim() ?? "");
}

export const P6_AUTHORITY_CONFLICT_POLICY = {
  current_fields: ["state", "task", "decision"],
  log_role: "historical_event_evidence_only",
  behavior: "retain_current_and_report_log_conflicts",
  silent_merge: false,
} as const;

export const currentWorkContract = {
  version: "whimwren-v1.6-m1-k-cont-project-v2",
  read_order: [
    "global_registry_and_priority",
    "project_state_task_decision",
    "log_and_archive_on_demand",
  ],
  current_truth: ["state", "task", "decision"],
  context_architecture: "whimwren-context-v2",
  standard_work_projection: ["state", "task", "decision", "archive", "log"],
  projection_levels: ["global", "profile", "project"],
  online_authority: "authenticated_canonical_service",
  current_sources: ["canonical_records", "active_event_truth_carriers"],
  task_execution_body: "canonical_task_only",
  state_next_action: "derived_task_reference_only",
  frontier_action: "versioned_task_rendering_with_currentness_and_authorization",
  checkpoint_authority: "continuity_only_reconcile_required",
  archive_authority: "terminal_lifecycle_projection_same_identity",
  log_authority: "history_view_event_carrier_authority_is_separate",
  request_idempotency_is_semantic_deduplication: false,
  semantic_intent_publication: "requires_verified_stable_relation_or_fail_closed",
  execution_authorization: "revalidate_at_actual_operation",
  history_on_demand: ["log", "archive"],
  write_order: ["canonical_entity", "event_and_receipt_same_transaction", "derived_views"],
  canonical_id_field: "id",
  mirror_mode: "query_results_or_stable_id_references",
  mirror_layout: {
    global_directory: "Global",
    project_directory_pattern: "Projects/{canonical_project_id}",
    view_files: ["State.md", "Task.md", "Decision.md", "Archive.md", "Log.md"],
    entry_mode: "query_conclusion_or_stable_id_reference",
    entry_template: "- `{id}` — {title}: {conclusion} [status={status}; version={version}]",
  },
  project_creation: "owner_explicit_instruction_then_create",
  idempotency_boundary: "verified_user_and_operation_family",
  event_stream_ordering_enabled: false,
  record_merge_write_enabled: false,
  project_merge_write_enabled: "owner_confirmation_only",
  canonical_export: "authorized_live_recheck",
  double_write: false,
  constraint_marker: "decision.type_fields.constraint=true",
  checkpoint_coverage: "explicit_context_track_and_event_ids",
  unabsorbed_owner_decisions: "remain_pending_until_explicitly_absorbed",
} as const;

export const recordTools = [
  {
    name: "whimwren_record_list",
    description:
      "Read canonical records at the overall planning level (compatible level=global), in the personal profile (level=profile, which needs its own read grant and is never part of level=global), or for one effective project. By default, only records proven current by the shared server Currentness Core are returned; an active Event remains a separate search_context current source. Set include_history=true explicitly for historical or diagnostic records, which are not authoritative current rows. Read overall planning priority first, then project State, Task and Decision; use Log or Archive only for history. Every view returns the same canonical id. Opted-in Tasks additionally return task_workflow metadata (the server goal_version, definition, delivery_refs and authorized file locators/Receipts). Each linked source is permission-checked again; an inaccessible source stays unknown. This projection grants no additional read or execution authority. A record list also returns page: total_count is the number of records readable under these arguments, and next_cursor is null on the last page; to read a whole list, call again with cursor=next_cursor until it is null. The list is complete when the number of distinct ids equals total_count and every page reported the same total_count; otherwise records changed meanwhile, so read again from the first page.",
    inputSchema: {
      type: "object",
      required: ["record_type"],
      properties: {
        level: { type: "string", enum: ["global", "profile", "project"], default: "global", description: "Use global for overall planning, profile for the personal profile, or project for one effective project." },
        project_id: { type: "string", format: "uuid" },
        record_type: {
          type: "string",
          enum: ["note", "state", "task", "decision", "profile_fact", "archive", "log"],
        },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
        include_history: { type: "boolean", default: false, description: "Explicit history/diagnostic view; shadowed records are non-authoritative." },
        lifecycle_status: {
          type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: ["active", "completed", "cancelled"] },
          description: "Keep only records in one of these lifecycle statuses. completed and cancelled records are history: for state, task and decision a value other than active requires include_history=true, otherwise the call is refused with lifecycle_status_requires_history. Not for record_type=log.",
        },
        cursor: { type: "string", description: "page.next_cursor of the previous page, with every other argument except limit unchanged. Not for record_type=log." },
        context_key: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "whimwren_record_mutate",
    description:
      "Create, update, close, restore, or explicitly reclassify one v1.6 Canonical Record with CAS, Evidence authorization, Event, and immutable Receipt. authority=user_explicit (the record's main claim is the Owner's own words in this conversation, or a retained Owner message checked as the Agent Contract requires) requires user_confirmed=true; those words are the confirmation, so do not ask the Owner again before writing. Otherwise use the actual observed/inferred authority. Create requires mutation, source_refs, and source_unavailable_reason; mutation.type_fields requires rationale (decision), state_kind (state), execution_bucket (task), fact_kind (profile_fact), or note_kind (note). execution_bucket accepts only now, next, blocked, later. The database requires the other four keys but imposes no value enum: use a rationale explaining the decision, state_kind=manual for a manual State, fact_kind=preference for a preference, or note_kind=log for a follow-up note. On an existing record, mutation.type_fields and mutation.relations merge into the stored top-level keys: omitted keys are kept and a key sent as null is removed; field_mode=replace replaces each object sent whole. Update, close, restore and reclassify_scope each require id and base_version (the record's current version). A close carries its text in mutation.closure_summary and mutation.closed_reason only, and no source_refs, source_unavailable_reason, observed_at or confidence. Close example: {\"operation\":\"close\",\"id\":\"00000000-0000-4000-8000-000000000001\",\"base_version\":1,\"record_type\":\"task\",\"record_schema_version\":1,\"lifecycle_status\":\"completed\",\"scope\":\"project:00000000-0000-4000-8000-0000000000aa\",\"idempotency_key\":\"session-1:task-1:completed\",\"authority\":\"observed\",\"confidence_reason\":\"PR #1 merged, read from GitHub\",\"mutation\":{\"closure_summary\":\"Fixed in PR #1\"}}. INVALID_RECORD_FIELDS lists every faulty field at once, the field names received and the expected request: compare it with what you sent and correct all of them in one retry. Closing a Task is refused with task_close_open_work while it has an unexpired claim or an open pull request, and the answer lists them: release first, then close. Only the Owner's own cancellation (lifecycle_status=cancelled, authority=user_explicit) closes it at once; still_open then lists the pull requests to close. Restore requires explicit user confirmation, a reason, and the current terminal Receipt ID. The profile scope accepts only profile_fact, and a new profile_fact must use scope=profile: the Owner's identity, preferences and requirements for every AI. For a resident constraint set type_fields.constraint=true: on a profile_fact when it applies to every AI, on a project decision when it applies to that project only. source_refs accepts Evidence IDs only ([] when there are none), never Record IDs; relations.supersedes changes only through whimwren_decision_supersede.",
    inputSchema: {
      type: "object",
      required: ["operation", "record_type", "record_schema_version", "lifecycle_status", "scope", "idempotency_key", "authority", "confidence_reason"],
      properties: {
        operation: { type: "string", enum: ["create", "update", "close", "restore", "reclassify_scope"] },
        idempotency_key: { type: "string", minLength: 8, maxLength: 160 },
        request_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
        id: { type: "string", format: "uuid", description: "The full record ID. Required for update, close, restore and reclassify_scope; optional for create." },
        record_type: { type: "string", enum: ["state", "task", "decision", "profile_fact", "note"] },
        record_schema_version: { type: "integer", const: 1 },
        lifecycle_status: { type: "string", enum: ["active", "completed", "cancelled", "archived", "revoked"] },
        scope: { type: "string", pattern: "^(profile|global|project:[0-9a-fA-F-]{36})$" },
        base_version: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }], description: "The record's current version. Required for update, close, restore and reclassify_scope; omit it for create." },
        field_mode: { type: "string", enum: ["merge", "replace"] },
        source_refs: { type: "array", uniqueItems: true, items: { type: "string", format: "uuid" }, description: "Evidence IDs only ([] when there are none). A Record ID is rejected as evidence_not_authorized." },
        source_unavailable_reason: { anyOf: [{ type: "string", maxLength: 1000 }, { type: "null" }] },
        mutation: {
          type: "object",
          properties: {
            title: { type: "string" },
            content: { type: "string" },
            type_fields: { type: "object", description: "Create requires the key for record_type. Only execution_bucket has a database value enum; other required keys have no value enum.", properties: {
              execution_bucket: { type: "string", enum: ["now", "next", "blocked", "later"], description: "Required for task." },
              rationale: { description: "Required for decision; explain the decision. No database value enum." },
              state_kind: { description: "Required for state; manual is used for a manual State. No database value enum." },
              fact_kind: { description: "Required for profile_fact; preference is used for a preference. No database value enum." },
              note_kind: { description: "Required for note; log is used for a follow-up note. No database value enum." },
              task_workflow: taskWorkflowSchema,
            } },
            relations: { type: "object" },
            closure_summary: { type: "string" },
            closed_reason: { type: "string" },
          },
          additionalProperties: false,
        },
        reclassification_reason: { anyOf: [{ type: "string" }, { type: "null" }] },
        reopen_reason: { type: "string", minLength: 1, maxLength: 1000 },
        terminal_receipt_id: { type: "string", format: "uuid" },
        ...recordDecisionProperties,
        authority: { type: "string", enum: ["user_explicit", "observed", "inferred", "imported"] },
        user_confirmed: { type: "boolean", description: "Must be true with authority=user_explicit. It records that the main claim is the Owner's own words in this conversation, or a retained Owner message checked as the Agent Contract requires; it is not a step to ask the Owner again." },
        observed_at: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
        confidence: { anyOf: [{ type: "number", minimum: 0, maximum: 1 }, { type: "null" }] },
        confidence_reason: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "whimwren_decision_supersede",
    description:
      "Atomically replace one or more active Decisions using multi-target CAS. source_decisions names each active Decision to retire with its current version as base_version; all must share one scope. replacement is the new Decision created in the same transaction and needs the same fields as a whimwren_record_mutate create: record_schema_version 1, the sources' scope, title, content, type_fields.rationale, relations.supersedes equal to the set of source_decisions ids, source_refs (Evidence IDs only, [] when there are none; a Record ID is rejected as evidence_not_authorized), source_unavailable_reason (string or null) and authority; authority=user_explicit requires top-level user_confirmed=true. A replacement that omits record_schema_version, scope or authority is rejected (replacement_record_schema_version_required, replacement_scope_required, invalid_authority) and no source Decision is closed.",
    inputSchema: { type: "object", required: ["source_decisions", "replacement", "supersede_reason", "idempotency_key"], properties: {
      source_decisions: {
        type: "array", minItems: 1, maxItems: 100, description: "Active Decisions to supersede; all must share one scope.",
        items: { type: "object", required: ["id", "base_version"], properties: {
          id: { type: "string", format: "uuid" },
          base_version: { type: "integer", minimum: 1, description: "The source Decision's current version (CAS)." },
        } },
      },
      replacement: {
        type: "object",
        description: "The new Decision. Same shape as a whimwren_record_mutate create, flattened: record fields next to the mutation fields.",
        required: ["record_schema_version", "scope", "title", "content", "type_fields", "relations", "source_refs", "source_unavailable_reason", "authority"],
        properties: {
          id: { type: "string", format: "uuid" },
          record_schema_version: { type: "integer", const: 1 },
          scope: { type: "string", pattern: "^(profile|global|project:[0-9a-fA-F-]{36})$", description: "Must equal the scope of every source Decision." },
          title: { type: "string" },
          content: { type: "string" },
          type_fields: { type: "object", required: ["rationale"], properties: {
            rationale: { description: "Required; explain the decision. No database value enum." },
            constraint: { type: "boolean", description: "true marks a resident constraint." },
          } },
          relations: { type: "object", required: ["supersedes"], properties: {
            supersedes: { type: "array", uniqueItems: true, items: { type: "string", format: "uuid" }, description: "Must equal the set of source_decisions ids (supersedes_set_mismatch otherwise)." },
          } },
          source_refs: { type: "array", uniqueItems: true, items: { type: "string", format: "uuid" }, description: "Evidence IDs only ([] when there are none). A Record ID is rejected as evidence_not_authorized." },
          source_unavailable_reason: { anyOf: [{ type: "string", maxLength: 1000 }, { type: "null" }] },
          authority: { type: "string", enum: ["user_explicit", "observed", "inferred", "imported"] },
          observed_at: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
          confidence: { anyOf: [{ type: "number", minimum: 0, maximum: 1 }, { type: "null" }] },
          confidence_reason: { type: "string" },
        },
      },
      supersede_reason: { type: "string", minLength: 1 }, idempotency_key: { type: "string", minLength: 8, maxLength: 160 },
      request_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
      user_confirmed: { type: "boolean", description: "Must be true with replacement.authority=user_explicit. It records that the replacement's main claim is the Owner's own words in this conversation, or a retained Owner message checked as the Agent Contract requires; it is not a step to ask the Owner again." },
    }, additionalProperties: false },
  },
  {
    name: "whimwren_evidence_ingest",
    description: "Ingest private Evidence and its committed Receipt atomically; standalone ingest emits no work Event.",
    inputSchema: { type: "object", required: ["evidence_schema_version", "evidence_type", "storage_ref", "content_hash", "idempotency_key"], properties: {
      evidence_id: { type: "string", format: "uuid" }, evidence_schema_version: { type: "integer", const: 1 },
      evidence_type: { type: "string", enum: ["user_quote", "file", "image", "web_ref", "test_output", "legacy_document"] },
      storage_ref: { type: "string", minLength: 1, maxLength: 1000 }, content_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
      mime_type: { anyOf: [{ type: "string" }, { type: "null" }] }, size_bytes: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] }, captured_at: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
      idempotency_key: { type: "string", minLength: 8, maxLength: 160 }, request_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
    }, additionalProperties: false },
  },
  {
    name: "whimwren_event_append",
    description: "Append an authorized extension Event without mutating a business entity; built-in business Event types are server-only.",
    inputSchema: { type: "object", required: ["event_schema_version", "event_type", "event_scope", "idempotency_key"], properties: {
      event_schema_version: { type: "integer", const: 1 }, event_type: { type: "string", pattern: "^extension:[a-z0-9_.-]+:[a-z0-9_.-]+$" },
      event_scope: { type: "string", pattern: "^(profile|global|project:[0-9a-fA-F-]{36})$" }, target_refs: { type: "array" }, change_summary: { anyOf: [{ type: "array" }, { type: "null" }] },
      audit_visibility: { type: "string", enum: ["audit_only", "work_log"] }, evidence_refs: { type: "array", items: { type: "string", format: "uuid" } }, artifact_refs: { type: "array" },
      idempotency_key: { type: "string", minLength: 8, maxLength: 160 }, request_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
    }, additionalProperties: false },
  },
  {
    name: "whimwren_canonical_export",
    description: "Create a Receipt-backed Canonical Export for live recheck; legacy rows remain explicit compatibility envelopes.",
    inputSchema: { type: "object", required: ["idempotency_key"], properties: {
      idempotency_key: { type: "string", minLength: 8, maxLength: 160 }, request_hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
    }, additionalProperties: false },
  },
] as const;

export const recordRpcByTool = {
  whimwren_record_list: "whimwren_record_list",
  whimwren_record_mutate: "whimwren_record_mutate",
  whimwren_decision_supersede: "whimwren_decision_supersede",
  whimwren_evidence_ingest: "whimwren_evidence_ingest",
  whimwren_event_append: "whimwren_event_append",
  whimwren_canonical_export: "whimwren_canonical_export_v2",
} as const;

export type UserRecordRpc = "whimwren_user_record_list" | "whimwren_user_record_mutate" |
  "whimwren_user_decision_supersede" | "whimwren_user_evidence_ingest" | "whimwren_user_event_append" |
  "whimwren_user_canonical_export_v2";
