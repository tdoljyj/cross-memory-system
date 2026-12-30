// Task f0be28e2: whimwren_record_mutate used to list missing fields for create
// only. Every other operation went to the database, which stops at the first
// fault: a missing authority came back as invalid_authority, a missing id as
// RECORD_NOT_FOUND, and a misplaced closure_summary was dropped without a word.
//
// Rule for this file: refuse only what the database refuses anyway
// (whimwren_private.record_mutation_core). Two exceptions, both outside the tool
// schema and both dropped by the database without a word, so the write would
// commit and lose its text: a mutation field sent at the top level, and a
// mutation that is not an object.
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
  "decision_answers", "owner_decision", "wording_only",
];

const ERRORS = {
  operation: "must_be_create_update_close_restore_or_reclassify_scope",
  record_type: "must_be_state_task_decision_profile_fact_or_note",
  id: "must_be_the_full_record_uuid",
  base_version: "must_be_the_current_record_version",
  lifecycle_status: "close_needs_completed_cancelled_archived_or_revoked",
  authority: "must_be_user_explicit_observed_inferred_or_imported",
  mutation: "must_be_object",
  record_schema_version: "must_be_1",
  scope: "must_be_profile_global_or_project_colon_full_project_uuid",
  // 8 to 160 characters
  idempotency_key: "length_out_of_range",
  field_mode: "must_be_merge_or_replace",
  source_refs: "must_be_an_array_of_evidence_uuids",
  confidence: "must_be_a_number_from_0_to_1",
  reopen_reason: "must_be_at_most_1000_characters",
  terminal_receipt_id: "must_be_the_full_receipt_uuid",
} as const;
const CREATE_BASE_VERSION = "must_be_omitted_for_create";
const CREATE_LIFECYCLE = "create_needs_active";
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
  `base_version|${CREATE_BASE_VERSION}`, `lifecycle_status|${CREATE_LIFECYCLE}`, `authority|${INFERRED_LIFECYCLE}`, `authority|${RESTORE_AUTHORITY}`, `user_confirmed|${UNCONFIRMED}`,
]);

/** True for a field/error pair this check defines. */
export function isRecordFieldError(field: string, error: string) {
  return INVALID_PAIRS.has(`${field}|${error}`);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
// btrim() in the database strips spaces only, unlike String.trim().
const btrim = (value: unknown) => String(value).replace(/^ +| +$/g, "");
const absent = (value: unknown) => value === undefined || value === null || (typeof value === "string" && !btrim(value));
// The database casts these from text, so "1", "0x1" and "true" work there too.
const asNumber = (value: unknown) => Number(String(value).trim().replace(/_/g, "") || NaN);
const isUuid = (value: unknown) => typeof value === "string" && /^[0-9a-f]{32}$/i.test(value.trim().replace(/[-{}]/g, ""));
const isPositiveVersion = (value: unknown) => Number.isInteger(asNumber(value)) && asNumber(value) > 0;
export const isTrue = (value: unknown) => value === true || /^(t|tr|tru|true|y|ye|yes|on|1)$/i.test(String(value ?? "").trim());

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
  for (const field of COMMON_REQUIRED) {
    // A confidence_reason of spaces is a poor reason, but the database takes it.
    if (field !== "confidence_reason") need(field);
    else if (input[field] === undefined || input[field] === null || input[field] === "") missing.push(field);
  }
  if (!absent(input.record_type) && !RECORD_TYPES.includes(String(input.record_type))) bad("record_type");
  if (!absent(input.authority) && !AUTHORITIES.includes(String(input.authority))) bad("authority");
  if (!absent(input.record_schema_version) && asNumber(input.record_schema_version) !== 1) bad("record_schema_version");
  if (!absent(input.scope) && !/^(profile|global|project:[0-9a-f-]{36})$/.test(String(input.scope))) bad("scope");
  if (!absent(input.idempotency_key)) {
    const length = [...btrim(input.idempotency_key)].length;
    if (length < 8 || length > 160) bad("idempotency_key");
  }
  if ("field_mode" in input && input.field_mode !== "merge" && input.field_mode !== "replace") bad("field_mode");
  if (Array.isArray(input.source_refs) ? !input.source_refs.every(isUuid) : typeof input.source_refs === "string") bad("source_refs");
  const inferred = input.authority === "inferred";
  if (!absent(input.confidence)) {
    const value = asNumber(input.confidence);
    if (inferred ? !(value >= 0 && value <= 1) : Number.isNaN(value) && !/nan|inf/i.test(String(input.confidence))) bad("confidence");
  }
  for (const field of MUTATION_FIELDS) {
    if (field in input) invalid.push({ field, error: MISPLACED });
  }
  if (operation === "create") {
    if (input.base_version !== undefined && input.base_version !== null) invalid.push({ field: "base_version", error: CREATE_BASE_VERSION });
    if (input.lifecycle_status !== undefined && input.lifecycle_status !== null && input.lifecycle_status !== "active") {
      invalid.push({ field: "lifecycle_status", error: CREATE_LIFECYCLE });
    }
    if (inferred && absent(input.confidence)) missing.push("confidence");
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
    if (need("reopen_reason") && [...btrim(input.reopen_reason)].length > 1000) bad("reopen_reason");
    if (need("terminal_receipt_id") && !isUuid(input.terminal_receipt_id)) bad("terminal_receipt_id");
    if (AUTHORITIES.includes(String(input.authority)) && input.authority !== "user_explicit") {
      invalid.push({ field: "authority", error: RESTORE_AUTHORITY });
    }
  }
  if (input.authority === "user_explicit" && !isTrue(input.user_confirmed)) {
    invalid.push({ field: "user_confirmed", error: UNCONFIRMED });
  }
  if (inferred && !lifecycle && absent(input.confidence)) missing.push("confidence");
  // inferred with a confidence can close on an older connection; the database decides when that is the only question.
  if (inferred && operation === "close" && (absent(input.confidence) || missing.length || invalid.length)) {
    invalid.push({ field: "authority", error: INFERRED_LIFECYCLE });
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

const RECEIVED_NAMES = new Set([...TOP_LEVEL_FIELDS, ...MUTATION_FIELDS, ...MUTATION_FIELDS.map((field) => `mutation.${field}`)]);

/**
 * Names of the declared fields that arrived; null and "" are listed apart, because they count as not sent.
 * Undeclared names are only counted: a caller chose them. Hosts add _meta themselves, so it is not counted.
 */
export function receivedRecordFields(input: Record<string, unknown>) {
  const mutation = isObject(input.mutation) ? input.mutation : {};
  const entries: Array<[string, unknown]> = [
    ...Object.entries(input).filter(([name]) => name !== "_meta"),
    ...Object.entries(mutation).map(([name, value]): [string, unknown] => [`mutation.${name}`, value]),
  ];
  const declared = entries.filter(([name]) => RECEIVED_NAMES.has(name));
  const empty = (value: unknown) => value === null || value === "";
  return {
    received_fields: declared.filter(([, value]) => !empty(value)).map(([name]) => name),
    empty_fields: declared.filter(([, value]) => empty(value)).map(([name]) => name),
    undeclared_field_count: entries.length - declared.length,
  };
}

/** The same summary read back from error details, which an upstream 422 may also have produced: known names and a count only. */
export function projectReceivedFields(details: unknown) {
  if (!isObject(details)) return {};
  const namesIn = (value: unknown) => Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string" && RECEIVED_NAMES.has(name)) : [];
  const count = details.undeclared_field_count;
  return {
    received_fields: namesIn(details.received_fields),
    empty_fields: namesIn(details.empty_fields),
    undeclared_field_count: Number.isSafeInteger(count) && Number(count) >= 0 ? Number(count) : 0,
  };
}

const EXISTING_RECORD = {
  id: "<full record id>", base_version: "<the record's current version>", record_type: "<its record_type>",
  record_schema_version: 1, scope: "<its scope>", idempotency_key: "<new key for a corrected request>",
};
const REASON = "<the source this claim rests on>";
const EXPECTED: Readonly<Record<string, object>> = {
  create: { operation: "create", record_type: "<state, task, decision, profile_fact or note>", record_schema_version: 1,
    lifecycle_status: "active", scope: "<global, profile or project:<full project uuid>>", idempotency_key: "<new key for a corrected request>",
    authority: "<observed; user_explicit with user_confirmed: true; or inferred with confidence>", confidence_reason: REASON,
    source_refs: ["<Evidence id; [] when there is none>"], source_unavailable_reason: "<reason, or null>",
    mutation: { title: "<title>", content: "<content>", type_fields: "<object with the key create_contract names for this record_type>" } },
  update: { operation: "update", ...EXISTING_RECORD, lifecycle_status: "active",
    authority: "<observed; user_explicit with user_confirmed: true; or inferred with confidence>",
    confidence_reason: REASON, mutation: { content: "<only the fields that change>" } },
  close: { operation: "close", ...EXISTING_RECORD, lifecycle_status: "<completed, cancelled, archived or revoked>",
    authority: "<observed; or user_explicit with user_confirmed: true>", confidence_reason: REASON,
    mutation: { closure_summary: "<result, citing PR, commit or receipt>", closed_reason: "<optional>" } },
  restore: { operation: "restore", ...EXISTING_RECORD, lifecycle_status: "active",
    authority: "<user_explicit, only when the Owner asked in this conversation to reopen this record; otherwise do not restore>",
    user_confirmed: "<true, on the same condition>", confidence_reason: "<the Owner's words>", reopen_reason: "<why it reopens>",
    terminal_receipt_id: "<receipt_id of the closed record>" },
  reclassify_scope: { operation: "reclassify_scope", ...EXISTING_RECORD, scope: "<the new scope>", lifecycle_status: "active",
    authority: "<observed; user_explicit with user_confirmed: true; or inferred with confidence>",
    confidence_reason: REASON, reclassification_reason: "<why the scope changes>" },
};

/** The shape to follow for an operation; undefined for an unknown one. */
export function expectedRecordRequest(operation: unknown) {
  return typeof operation === "string" && Object.hasOwn(EXPECTED, operation) ? EXPECTED[operation] : undefined;
}

/** What to do about an unconfirmed user_explicit, by operation: not every operation accepts the other authorities. */
export function confirmationHint(operation: unknown) {
  const other = operation === "restore" ? "Without the Owner's own words, do not restore."
    : operation === "close" ? "Otherwise use observed when a system shows the result."
      : "Otherwise use observed/inferred.";
  return "authority=user_explicit requires user_confirmed=true, which records that the main claim is the Owner's own words in this conversation; " +
    `do not ask the Owner again. ${other}`;
}
