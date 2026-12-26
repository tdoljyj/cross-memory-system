// Task f0be28e2: whimwren_record_mutate used to list missing fields for create
// only. Every other operation went to the database, which stops at the first
// fault: a missing authority came back as invalid_authority, a missing id as
// RECORD_NOT_FOUND, and a misplaced closure_summary was dropped without a word.
//
// Rule for this file: refuse only what the database refuses anyway
// (whimwren_private.record_mutation_core), or a mutation field sent at the top
// level, which the tool schema does not allow and the database ignores.
// Reported names come from the constants below; no value is ever echoed.

type FieldError = { field: string; error: string };
export type RecordFieldFaults = { missing: string[]; invalid: FieldError[] };

const AUTHORITIES = ["user_explicit", "observed", "inferred", "imported"];
const RECORD_TYPES = ["state", "task", "decision", "profile_fact", "note"];
const CLOSE_STATUSES = ["completed", "cancelled", "archived", "revoked"];
const OPERATIONS = ["create", "update", "close", "restore", "reclassify_scope"];
const MUTATION_FIELDS = ["title", "content", "type_fields", "relations", "closure_summary", "closed_reason"];
const LIFECYCLE_FORBIDDEN = ["source_refs", "source_unavailable_reason", "observed_at", "confidence"];
const LIFECYCLE_FORBIDDEN_MUTATION = ["title", "content", "type_fields", "relations"];
const COMMON_REQUIRED = ["record_type", "record_schema_version", "scope", "idempotency_key", "authority", "confidence_reason"];
const TOP_LEVEL_FIELDS = [
  "operation", "id", "base_version", "lifecycle_status", ...COMMON_REQUIRED, "field_mode", "mutation",
  ...LIFECYCLE_FORBIDDEN, "user_confirmed", "reclassification_reason", "reopen_reason", "terminal_receipt_id", "request_hash",
];

const ERRORS = {
  operation: "must_be_create_update_close_restore_or_reclassify_scope",
  record_type: "must_be_state_task_decision_profile_fact_or_note",
  id: "must_be_the_full_record_uuid",
  base_version: "must_be_the_current_record_version",
  lifecycle_status: "close_needs_completed_cancelled_archived_or_revoked",
  authority: "must_be_user_explicit_observed_inferred_or_imported",
  mutation: "must_be_object",
} as const;
const MISPLACED = "belongs_inside_mutation";
const NOT_ALLOWED = "not_allowed_for_close_or_restore";
const INFERRED_LIFECYCLE = "inferred_needs_confidence_which_close_and_restore_do_not_accept";
const RESTORE_AUTHORITY = "restore_needs_user_explicit";
const UNCONFIRMED = "authority_escalation_forbidden";

/** Every missing-field name this check can report. */
export const RECORD_MISSING_FIELDS: readonly string[] = [
  "operation", ...COMMON_REQUIRED, "id", "base_version", "lifecycle_status", "confidence",
  "reclassification_reason", "reopen_reason", "terminal_receipt_id",
];

const INVALID_PAIRS = new Set([
  ...Object.entries(ERRORS).map(([field, error]) => `${field}|${error}`),
  ...MUTATION_FIELDS.map((field) => `${field}|${MISPLACED}`),
  ...LIFECYCLE_FORBIDDEN.map((field) => `${field}|${NOT_ALLOWED}`),
  ...LIFECYCLE_FORBIDDEN_MUTATION.map((field) => `mutation.${field}|${NOT_ALLOWED}`),
  `authority|${INFERRED_LIFECYCLE}`, `authority|${RESTORE_AUTHORITY}`, `user_confirmed|${UNCONFIRMED}`,
]);

/** True for a field/error pair this check defines. */
export function isRecordFieldError(field: string, error: string) {
  return INVALID_PAIRS.has(`${field}|${error}`);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const absent = (value: unknown) => value === undefined || value === null || (typeof value === "string" && !value.trim());
// The database casts these from text, so "1" and "true" work there too.
const isUuid = (value: unknown) => typeof value === "string" && /^[0-9a-f]{32}$/i.test(value.trim().replace(/[-{}]/g, ""));
const isPositiveVersion = (value: unknown) => /^\+?\d+$/.test(String(value).trim()) && Number(value) > 0;
const isTrue = (value: unknown) => value === true || /^(t|tr|tru|true|y|ye|yes|on|1)$/i.test(String(value ?? "").trim());

/** Lists every fault of one request together, with "not sent" kept apart from "sent but wrong". */
export function recordFieldFaults(input: Record<string, unknown>): RecordFieldFaults {
  const missing: string[] = [];
  const invalid: FieldError[] = [];
  const bad = (field: keyof typeof ERRORS) => invalid.push({ field, error: ERRORS[field] });
  const need = (field: string) => {
    if (!absent(input[field])) return true;
    missing.push(field);
    return false;
  };
  const operation = input.operation;
  if (need("operation") && !OPERATIONS.includes(String(operation))) bad("operation");
  for (const field of COMMON_REQUIRED) need(field);
  if (!absent(input.record_type) && !RECORD_TYPES.includes(String(input.record_type))) bad("record_type");
  if (!absent(input.authority) && !AUTHORITIES.includes(String(input.authority))) bad("authority");
  for (const field of MUTATION_FIELDS) {
    if (field in input) invalid.push({ field, error: MISPLACED });
  }
  if (!OPERATIONS.includes(String(operation)) || operation === "create") return { missing, invalid };

  if (need("id") && !isUuid(input.id)) bad("id");
  if (need("base_version") && !isPositiveVersion(input.base_version)) bad("base_version");
  if (!absent(input.mutation) && !isObject(input.mutation)) bad("mutation");
  const lifecycle = operation === "close" || operation === "restore";
  if (operation === "close" && need("lifecycle_status") && !CLOSE_STATUSES.includes(String(input.lifecycle_status))) {
    bad("lifecycle_status");
  }
  if (operation === "reclassify_scope") need("reclassification_reason");
  if (operation === "restore") {
    need("reopen_reason");
    need("terminal_receipt_id");
    if (AUTHORITIES.includes(String(input.authority)) && input.authority !== "user_explicit") {
      invalid.push({ field: "authority", error: RESTORE_AUTHORITY });
    }
  }
  if (input.authority === "user_explicit" && !isTrue(input.user_confirmed)) {
    invalid.push({ field: "user_confirmed", error: UNCONFIRMED });
  }
  if (input.authority === "inferred" && absent(input.confidence) && operation !== "restore") {
    if (lifecycle) invalid.push({ field: "authority", error: INFERRED_LIFECYCLE });
    else missing.push("confidence");
  }
  // Whether these alone refuse a close depends on the connection's grant, so the
  // database decides that case. Listed here only next to another fault, so that
  // one correction is enough.
  if (lifecycle && (missing.length || invalid.length)) {
    for (const field of LIFECYCLE_FORBIDDEN) if (field in input) invalid.push({ field, error: NOT_ALLOWED });
    const mutation = isObject(input.mutation) ? input.mutation : {};
    for (const field of LIFECYCLE_FORBIDDEN_MUTATION) {
      if (field in mutation) invalid.push({ field: `mutation.${field}`, error: NOT_ALLOWED });
    }
  }
  return { missing, invalid };
}

/** Names of the declared fields that arrived. Undeclared names are only counted: a caller chose them. */
export function receivedRecordFields(input: Record<string, unknown>) {
  const known = new Set([...TOP_LEVEL_FIELDS, ...MUTATION_FIELDS]);
  const names = Object.keys(input);
  const mutation = isObject(input.mutation) ? Object.keys(input.mutation) : [];
  const received = [
    ...names.filter((name) => known.has(name)),
    ...mutation.filter((name) => MUTATION_FIELDS.includes(name)).map((name) => `mutation.${name}`),
  ];
  return { received_fields: received, undeclared_field_count: names.length + mutation.length - received.length };
}

const EXISTING_RECORD = {
  id: "<full record id>", base_version: "<the record's current version>", record_type: "<its record_type>",
  record_schema_version: 1, scope: "<its scope>", idempotency_key: "<new key for a corrected request>",
};
const REASON = "<the source this claim rests on>";
const EXPECTED: Readonly<Record<string, object>> = {
  update: { operation: "update", ...EXISTING_RECORD, lifecycle_status: "active",
    authority: "<observed; user_explicit with user_confirmed: true; or inferred with confidence>",
    confidence_reason: REASON, mutation: { content: "<only the fields that change>" } },
  close: { operation: "close", ...EXISTING_RECORD, lifecycle_status: "<completed, cancelled, archived or revoked>",
    authority: "<observed; or user_explicit with user_confirmed: true>", confidence_reason: REASON,
    mutation: { closure_summary: "<result, citing PR, commit or receipt>", closed_reason: "<optional>" } },
  restore: { operation: "restore", ...EXISTING_RECORD, lifecycle_status: "active", authority: "user_explicit",
    user_confirmed: true, confidence_reason: REASON, reopen_reason: "<why it reopens>",
    terminal_receipt_id: "<receipt_id of the closed record>" },
  reclassify_scope: { operation: "reclassify_scope", ...EXISTING_RECORD, scope: "<the new scope>", lifecycle_status: "active",
    authority: "<observed; user_explicit with user_confirmed: true; or inferred with confidence>",
    confidence_reason: REASON, reclassification_reason: "<why the scope changes>" },
};

/** The shape to copy for an operation on an existing record; undefined for create and unknown operations. */
export function expectedRecordRequest(operation: unknown) {
  return typeof operation === "string" && Object.hasOwn(EXPECTED, operation) ? EXPECTED[operation] : undefined;
}
