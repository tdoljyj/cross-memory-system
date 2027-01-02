'use strict';

// Read-only currentness for an ALREADY issued exact M2 qualification binding.
// The qualified Host captures the original successful Owner-binding write result
// (a decision record whose type_fields.binding carries the exact bounded
// qualification approval) and the issued profile pins. Serialized Profiles,
// relayed Agent messages, adoption receipts and test callbacks are not trusted
// capture inputs. No Profile, permission, Gate, Grant, qualification or attempt
// is issued here. This reader is the live half of the trusted execution entry;
// Host installation and Owner verification remain separate, later gates.
const SCOPE = 'project:0597aa60-9b98-4da6-a4ab-63d7705b632f';
const TASK = '1502fd80-8ff8-4adc-b4f5-da6d462f4f8a';
const PROFILE_ID = 'M2-QUALIFICATION-REFERENCE-BASELINE-0ceb6352ce11';
const FOUR_B_BUDGET_CLASS = 'm1_shortlist_4b_bf16_cpu8_v1';
// The bound qualification window spans seven days; longer spans are refused.
const WINDOW_LIMIT_MS = 604800000;
const PHASES = new Set(['preflight', 'before_observation_open', 'observation_opened',
  'consume', 'before_start', 'before_resume', 'running', 'before_result']);
const SHA = /^[0-9a-f]{64}$/;
const HEX_DIGEST = /^[0-9a-f]{64}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECONCILIATION_READ_HINTS = Object.freeze(['project.task', 'project.state', 'global.authority']);
const clone = value => JSON.parse(JSON.stringify(value));
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']' :
  value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}' : JSON.stringify(value);
const need = (condition, code) => { if (!condition) throw new Error('QUALIFICATION_WHIMWREN_' + code); };

function utcInstant(value) {
  const match = typeof value === 'string'
    && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(value);
  need(match, 'UTC_WINDOW_REQUIRED');
  const milliseconds = Date.parse(value);
  // Date.parse normalizes some impossible dates. Compare the calendar fields,
  // including millisecond precision, before accepting the parsed instant.
  const expected = match[1] + '.' + (match[2] || '').padEnd(3, '0').slice(0, 3) + 'Z';
  need(Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === expected,
    'UTC_WINDOW_REQUIRED');
  return milliseconds;
}

function decode(result) {
  need(result && !result.isError, 'TOOL_REFUSED');
  if (result.structuredContent) return result.structuredContent;
  const text = (result.content || []).find(item => item.type === 'text');
  need(text && typeof text.text === 'string' && text.text.length <= 262144, 'TOOL_RESPONSE_SHAPE');
  return JSON.parse(text.text);
}

function currentRecord(result, id) {
  need(result.status === 'ok' && !result.absence_claim, 'CURRENT_VIEW_UNAVAILABLE');
  const rows = (result.results || []).filter(row => row.kind === 'record' && row.id === id);
  need(rows.length === 1, 'EXACT_CURRENT_RECORD_UNAVAILABLE');
  const row = rows[0];
  need(row.scope === SCOPE && row.authoritative === true
    && row.record_currentness === 'CURRENT' && row.projection_currentness === 'CURRENT'
    && row.lifecycle_status === 'active', 'RECORD_NOT_CURRENT_ACTIVE');
  return row;
}

// An authorization artifact is identity-bound, not type-bound: the three M2
// qualification records are verified by exact id, scope, version and currentness.
function currentArtifact(result, id, version) {
  const row = currentRecord(result, id);
  need(row.version === version, 'ARTIFACT_VERSION_MISMATCH');
  return row;
}

function makeQualificationCurrentnessReader({tools, ownerCapture, issued, sessionRef, readPrerequisiteRefs = []}) {
  // ownerCapture must come directly from the Host's admitted, successful write
  // of the human's exact qualification binding decision, never a Profile file.
  const capture = decode(ownerCapture);
  const record = capture.supplemental?.record;
  need(capture.status === 'committed' && typeof capture.receipt_id === 'string'
    && Array.isArray(capture.event_ids) && capture.event_ids.length > 0, 'ORIGINAL_OWNER_CAPTURE_REQUIRED');
  need(record?.record_type === 'decision' && record.authority === 'user_explicit'
    && record.lifecycle_status === 'active' && record.canonical_scope === SCOPE
    && record.receipt_id === capture.receipt_id && SHA.test(record.content_hash), 'EXACT_OWNER_DECISION_REQUIRED');
  const binding = record.type_fields?.binding;
  need(binding && typeof binding === 'object' && !Array.isArray(binding), 'EXACT_QUALIFICATION_BINDING_REQUIRED');
  need(binding.kind === 'EXACT_BOUNDED_QUALIFICATION_EXPERIMENT'
    && binding.task_id === TASK && binding.purpose_id === 'qualification',
  'EXACT_QUALIFICATION_BINDING_REQUIRED');
  const approval = binding;
  const start = utcInstant(approval.window?.not_before);
  const stop = utcInstant(approval.window?.stop_at);
  need(Number.isFinite(start) && Number.isFinite(stop) && start < stop
    && stop - start <= WINDOW_LIMIT_MS, 'APPROVAL_WINDOW');
  const budget = approval.budget;
  need(budget && budget.attempts === 1 && budget.model_calls === 1 && budget.paid_cost === 0
    && budget.development_budget_class === FOUR_B_BUDGET_CLASS
    && Number.isFinite(budget.wall_seconds) && budget.wall_seconds > 0
    && Number.isFinite(budget.control_total_seconds) && budget.control_total_seconds >= budget.wall_seconds,
  'EXACT_SINGLE_ATTEMPT_BUDGET_REQUIRED');
  const artifacts = approval.authorization_artifacts;
  need(artifacts && typeof artifacts === 'object' && !Array.isArray(artifacts)
    && Object.keys(artifacts).sort().join(',') ===
      'data_permission,domain_authority_receipt,experiment_profile', 'ARTIFACT_SET_REQUIRED');
  const pins = clone(issued);
  need(pins && pins.task_id === TASK && pins.profile_id === PROFILE_ID
    && typeof pins.profile_record_id === 'string' && UUID.test(pins.profile_record_id)
    && SHA.test(pins.profile_sha256) && SHA.test(pins.request_sha256)
    && SHA.test(pins.execution_plan_sha256)
    && typeof pins.claim_id === 'string' && Number.isInteger(pins.claim_fence)
    && pins.claim_fence > 0 && Number.isInteger(pins.task_version) && pins.task_version > 0
    && typeof pins.task_query === 'string' && pins.task_query.length > 0,
  'ISSUED_EXACT_BINDING_REQUIRED');
  const artifactRefs = clone(artifacts);
  need(artifactRefs.experiment_profile === pins.profile_record_id + '@1', 'PROFILE_ARTIFACT_MISMATCH');
  need(Array.isArray(pins.artifact_pins) && pins.artifact_pins.length === 3, 'ARTIFACT_PINS_REQUIRED');
  const pinned = new Map();
  for (const ref of pins.artifact_pins) {
    const match = typeof ref === 'string' && /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@([1-9][0-9]*)$/.exec(ref);
    need(match, 'ARTIFACT_PINS_REQUIRED');
    need(!pinned.has(match[1]), 'ARTIFACT_PIN_DUPLICATE');
    pinned.set(match[1], Number(match[2]));
  }
  need(Object.values(artifactRefs).every(ref => {
    const match = typeof ref === 'string' && /^([0-9a-f-]{36})@([0-9]+)$/.exec(ref);
    return match && pinned.get(match[1]) === Number(match[2]);
  }), 'ARTIFACT_PIN_SET_MISMATCH');
  need(pinned.has(artifacts.experiment_profile.split('@')[0])
    && pinned.has(artifacts.domain_authority_receipt.split('@')[0])
    && pinned.has(artifacts.data_permission.split('@')[0]), 'ARTIFACT_PIN_SET_MISMATCH');
  const modelPin = approval.model_pin;
  need(modelPin && typeof modelPin.path === 'string' && modelPin.path.length > 0
    && Number.isSafeInteger(modelPin.bytes) && modelPin.bytes > 0 && SHA.test(modelPin.sha256),
  'MODEL_PIN_REQUIRED');
  need(Array.isArray(approval.execution_gates) && approval.execution_gates.length === 5
    && ['trusted_execution_entry_installed',
        'owner_host_verification_EXTERNALLY_ADMITTED_FOR_EXACT_EXECUTION',
        'binding_and_artifacts_CURRENT', 'create_only_ledger_max1_no_retry',
        'stop_on_consumed_or_unknown'].every(gate => approval.execution_gates.includes(gate)),
  'EXECUTION_GATES_REQUIRED');
  need(Array.isArray(approval.prohibited) && approval.prohibited.length > 0, 'PROHIBITED_REQUIRED');
  const rationale = record.type_fields?.rationale;
  need(typeof rationale === 'string' && rationale.length > 0, 'EXACT_OWNER_DECISION_REQUIRED');
  need(typeof sessionRef === 'string' && sessionRef.length > 0, 'HOST_SESSION_REQUIRED');
  // The Host has already classified the upstream constraints and completed
  // applicable full reads. These id/version pins record that prerequisite;
  // they grant no permission and never substitute for the final live checks.
  need(Array.isArray(readPrerequisiteRefs), 'UPSTREAM_READ_REFS_REQUIRED');
  const readConstraints = new Map();
  for (const ref of readPrerequisiteRefs) {
    need(ref && typeof ref.id === 'string' && ref.id.length > 0
      && Number.isInteger(ref.version) && ref.version > 0 && !readConstraints.has(ref.id),
    'UPSTREAM_READ_REFS_REQUIRED');
    readConstraints.set(ref.id, ref.version);
  }
  const checkReadPrerequisites = (view, requireReadList) => {
    if (requireReadList || Object.hasOwn(view, 'required_reads')) {
      const reads = view.required_reads;
      const evaluation = view.currentness_evaluation;
      // The Host has completed the real Canonical prerequisite reads. A
      // restored stale/unknown checkpoint may still request these exact
      // reconciliation hints. Preserve them and enter the formal reconcile;
      // no other read gap, or hint returned by reconcile, can use this branch.
      const reconcileHints = requireReadList && Array.isArray(reads) && reads.length === 3
        && RECONCILIATION_READ_HINTS.every((hint, index) => reads[index] === hint)
        && evaluation && typeof evaluation === 'object' && !Array.isArray(evaluation)
        && ['STALE', 'UNKNOWN'].includes(evaluation.overall)
        && evaluation.authoritative === false && evaluation.reconciliation_required === true;
      need(Array.isArray(reads) && (reads.length === 0 || reconcileHints),
        'UPSTREAM_READS_REQUIRED');
    }
    for (const field of ['active_constraints', 'active_constraint_refs', 'active_constraints_delivered']) {
      if (!Object.hasOwn(view, field)) continue;
      need(Array.isArray(view[field]), 'UPSTREAM_READS_REQUIRED');
      for (const ref of view[field]) {
        need(ref && typeof ref.id === 'string' && Number.isInteger(ref.version)
          && readConstraints.get(ref.id) === ref.version, 'UPSTREAM_READS_REQUIRED');
      }
    }
  };
  const original = {id: record.id, version: record.version, content: record.content,
    binding: canonical(record.type_fields.binding), content_hash: record.content_hash,
    receipt_id: capture.receipt_id};
  // The request pin is the binding decision's own content hash. A host-captured
  // request that does not bind those exact bytes is refused before any read.
  need(pins.request_sha256 === original.content_hash, 'REQUEST_BINDING_MISMATCH');
  const methods = ['whimwren_session_resume', 'whimwren_search_context',
    'whimwren_session_reconcile', 'whimwren_work_verify'];
  const calls = {};
  for (const method of methods) {
    const name = 'mcp__codex_apps__whimwren_' + method;
    need(typeof tools?.[name] === 'function', 'ACTUAL_PROTECTED_TOOL_REQUIRED');
    calls[method] = tools[name].bind(tools);
  }

  async function read(phase, bound) {
    need(PHASES.has(phase), 'PHASE');
    const identity = bound?.identity;
    need(identity?.task_id === TASK && identity.profile_id === pins.profile_id
      && identity.profile_sha256 === pins.profile_sha256 && identity.request_sha256 === pins.request_sha256
      && identity.binding_record_id === original.id && identity.binding_version === original.version
      && identity.binding_receipt_id === original.receipt_id
      && bound.execution_plan_sha256 === pins.execution_plan_sha256, 'REQUEST_BINDING_DRIFT');
    need(Date.now() >= start && Date.now() < stop, 'APPROVAL_EXPIRED_OR_EARLY');
    const resumed = decode(await calls.whimwren_session_resume({context_key: SCOPE,
      client_session_id: sessionRef, event_limit: 1, event_budget_bytes: 4096}));
    need(resumed.status === 'restored' && resumed.context_key === SCOPE
      && typeof resumed.session_token === 'string', 'AUTHORIZED_SESSION_REQUIRED');
    checkReadPrerequisites(resumed, true);
    const claim = (resumed.active_work_claims || []).find(row => row.claim_id === pins.claim_id);
    need(claim?.status === 'ACTIVE' && claim.task_id === TASK && claim.context_key === SCOPE
      && claim.fence === pins.claim_fence && claim.holder_session_ref === sessionRef
      && claim.execution_handover_pending === false, 'CLAIM_NOT_CURRENT');
    const observe = () => [
      calls.whimwren_search_context({session_token: resumed.session_token, context_key: SCOPE,
        scope: 'context', query: original.id, limit: 5, max_bytes: 65536}),
      calls.whimwren_search_context({session_token: resumed.session_token, context_key: SCOPE,
        scope: 'context', query: pins.task_query, limit: 20, max_bytes: 262144}),
      calls.whimwren_search_context({session_token: resumed.session_token, context_key: SCOPE,
        scope: 'context', query: artifacts.experiment_profile.split('@')[0], limit: 5, max_bytes: 65536}),
      calls.whimwren_search_context({session_token: resumed.session_token, context_key: SCOPE,
        scope: 'context', query: artifacts.domain_authority_receipt.split('@')[0], limit: 5, max_bytes: 65536}),
      calls.whimwren_search_context({session_token: resumed.session_token, context_key: SCOPE,
        scope: 'context', query: artifacts.data_permission.split('@')[0], limit: 5, max_bytes: 65536})];
    const checkReads = async views => {
      const [bindingRead, taskRead] = views;
      const live = currentRecord(decode(bindingRead), original.id);
      need(live.record_type === 'decision' && live.version === original.version
        && live.content === original.content
        && canonical(live.type_fields?.binding) === original.binding,
      'APPROVAL_CHANGED_OR_REVOKED');
      const task = currentRecord(decode(taskRead), TASK);
      need(task.version === pins.task_version, 'TASK_CHANGED_REVALIDATION_REQUIRED');
      const artifactIds = [artifacts.experiment_profile, artifacts.domain_authority_receipt,
        artifacts.data_permission];
      views.slice(2, 5).forEach((view, index) => {
        const [id, version] = artifactIds[index].split('@');
        currentArtifact(decode(view), id, Number(version));
      });
      return task;
    };
    const reconciled = decode(await calls.whimwren_session_reconcile({session_token: resumed.session_token,
      context_key: SCOPE}));
    need(reconciled.status === 'current' && reconciled.receipt_kind === 'CURRENTNESS_ADMISSION'
      && reconciled.currentness_state === 'CURRENT' && reconciled.admission_eligible === true
      && typeof reconciled.currentness_receipt_id === 'string' && UUID.test(reconciled.currentness_receipt_id)
      && typeof reconciled.evaluation_digest === 'string' && HEX_DIGEST.test(reconciled.evaluation_digest)
      && typeof reconciled.currentness_vector_digest === 'string' && HEX_DIGEST.test(reconciled.currentness_vector_digest),
      'CURRENTNESS_UNAVAILABLE');
    checkReadPrerequisites(reconciled, false);
    // Reconcile may adopt a new vector. Re-read the exact binding/task/claims
    // and every authorization artifact afterwards; CURRENT alone cannot bless
    // changed or revoked approvals. This remains a bounded point observation,
    // not an atomic execution grant.
    const finalRead = await Promise.all([...observe(),
      calls.whimwren_work_verify({claim_id: pins.claim_id, scope: SCOPE})]);
    const task = await checkReads(finalRead);
    const gate = decode(finalRead[5]);
    need(gate.status === 'ok' && gate.verdict === 'ADMITTED' && gate.current_fence === pins.claim_fence
      && gate.claim?.claim_id === pins.claim_id && gate.claim.fence === pins.claim_fence
      && gate.claim.task_id === TASK && gate.claim.context_key === SCOPE
      && gate.claim.status === 'ACTIVE' && gate.claim.execution_handover_pending === false
      && gate.claim.holder_session_ref === sessionRef, 'CLAIM_NOT_VERIFIED');
    need(Date.now() >= start && Date.now() < stop, 'APPROVAL_EXPIRED_DURING_READ');
    return {kind: 'CURRENT_OWNER_BINDING_AND_ARTIFACTS_OBSERVATION',
      binding_record_id: original.id, binding_version: original.version,
      binding_receipt_id: original.receipt_id, binding_content_hash: original.content_hash,
      task_id: TASK, task_version: task.version, claim_id: claim.claim_id, claim_fence: claim.fence,
      request_sha256: pins.request_sha256, profile_sha256: pins.profile_sha256,
      authorization_artifacts: clone(artifactRefs),
      authority_effect: 'NONE', permission_issued: false, attempt_consumed: false};
  }
  return Object.freeze({read});
}

module.exports = Object.freeze({makeQualificationCurrentnessReader});
