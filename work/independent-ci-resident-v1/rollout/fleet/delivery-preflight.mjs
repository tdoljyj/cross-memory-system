import { createHash } from 'node:crypto';

const hex = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const eligible = new Set(['pending', 'active', 'draining']);
const inactive = new Set(['retired', 'revoked']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const inactiveReason = 'FLEET_RECIPIENT_INACTIVE';
const recipientReasons = new Set([inactiveReason, 'FLEET_RECIPIENT_REBIND_PENDING',
  'FLEET_RECIPIENT_BINDING_NOT_LIVE', 'FLEET_RECIPIENT_BINDING_UNCONFIRMED']);
const positive = n => Number.isSafeInteger(n) && n >= 1;

// Compatibility with registry snapshots written before the SQL classification was added.
function legacyExclusion(row) {
  if (!eligible.has(row.state)) return inactiveReason;
  if (row.rebindPending === true) return 'FLEET_RECIPIENT_REBIND_PENDING';
  if (row.bindingLive === false) return 'FLEET_RECIPIENT_BINDING_NOT_LIVE';
  if (!positive(row.registrationVersion) || !positive(row.bindingGeneration) ||
      !hex.test(row.identityFingerprint ?? '') || row.bindingLive !== true || row.rebindPending !== false) {
    return 'FLEET_RECIPIENT_BINDING_UNCONFIRMED';
  }
  return null;
}

export function deliverySubject(request, requestSha256) {
  return Object.freeze({ repository: request.repository, scope: 'global', version: request.version, commit: request.commit,
    archiveSha256: request.archive_sha256, sourceSha256: request.ciSourceManifestSha256,
    requestSha256, kitSha256: request.firstInstallKitSha256 });
}

export const deliveryBound = (observed, expected) => observed && Object.entries(expected).every(([key, value]) => observed[key] === value);

// A registry the check refuses comes back as `problems`: every bad row at once (its id and name as given, and why), and every
// whole-snapshot problem at once (id and node null): not complete, an unreadable clock, another scope's, a clock more than the
// tolerance in the future or stale, bad nodes, or a candidate binding that differs field by field (53326f79).
const CANDIDATE_FIELDS = ['version', 'commit', 'archiveSha256', 'sourceSha256', 'requestSha256', 'kitSha256'];
// observedAt is the database clock (statement_timestamp()); the runner clock may differ by up to a minute — the same tolerance the
// SQL of fleet_require_previous_interface_v1 uses (now_ms+60000).
const OBSERVED_AT_TOLERANCE_MS = 60_000;
const STALE_AFTER_MS = 15 * 60_000;
function readRegistration(doc, candidate, now) {
  const problems = [];
  const whole = (reason, extra) => problems.push({ id: null, node: null, reason, ...extra });
  const observedAt = Date.parse(doc?.observedAt);
  if (doc?.complete !== true) whole('FLEET_REGISTRY_NOT_COMPLETE');
  if (typeof doc?.observedAt !== 'string' || !Number.isFinite(observedAt)) whole('FLEET_REGISTRY_OBSERVED_AT_INVALID');
  else {
    if (observedAt > now + OBSERVED_AT_TOLERANCE_MS) whole('FLEET_REGISTRY_FROM_FUTURE', { detail: `+${observedAt - now}ms` });
    if (now - observedAt > STALE_AFTER_MS) whole('FLEET_REGISTRY_STALE', { detail: `${now - observedAt}ms` });
  }
  // 53326f79 审查第 7 条：repository 与 scope 逐个比较、逐个记录，两项同时不符时两项都报。
  for (const field of ['repository', 'scope']) {
    if (doc?.[field] !== candidate[field]) {
      whole('FLEET_REGISTRY_SCOPE_MISMATCH', { field, actual: doc?.[field] ?? null, expected: candidate[field] });
    }
  }
  if (!Array.isArray(doc?.nodes)) whole('FLEET_REGISTRY_NODES_INVALID');
  // The candidate binding (task 53326f79): the snapshot echoes its input; a field that differs is named, all fields at once.
  const echoed = doc?.candidate;
  if (echoed && typeof echoed === 'object' && !Array.isArray(echoed)) {
    for (const field of CANDIDATE_FIELDS) {
      if (!(field in candidate)) continue;
      if (echoed[field] !== candidate[field]) {
        whole('FLEET_REGISTRY_CANDIDATE_MISMATCH', { field, actual: echoed[field] ?? null, expected: candidate[field] });
      }
    }
  } else {
    // 53326f79 审查第 4、5 条：null 文档不得在这里抛 TypeError（会误报成 READ_FAILED）；缺 candidate 键
    // 与绑定不符同样对待：记 FLEET_REGISTRY_CANDIDATE_MISMATCH（field candidate，actual null）。
    whole('FLEET_REGISTRY_CANDIDATE_MISMATCH', { field: 'candidate', actual: null });
  }
  if (problems.length || !Array.isArray(doc?.nodes)) return { problems };
  const rows = new Map(), names = new Set(), residents = new Map();
  for (const row of doc.nodes) {
    const problem = reason => problems.push({ id: typeof row?.id === 'string' ? row.id : null, node: typeof row?.name === 'string' ? row.name : null, reason });
    if (!uuid.test(row?.id ?? '')) { problem('FLEET_REGISTRY_ID_INVALID'); continue; }
    if (typeof row.name !== 'string' || !row.name) { problem('FLEET_REGISTRY_NAME_INVALID'); continue; }
    if (!(eligible.has(row.state) || inactive.has(row.state))) { problem('FLEET_REGISTRY_STATE_UNKNOWN'); continue; }
    const { id, name, state, registrationVersion, bindingGeneration, identityFingerprint, bindingLive, rebindPending } = row;
    const registration = { id, name, state, registrationVersion, bindingGeneration, identityFingerprint, bindingLive, rebindPending };
    if (Object.hasOwn(row, 'recipientExclusion')) {
      const reason = row.recipientExclusion;
      if (reason !== null && !recipientReasons.has(reason)) { problem('FLEET_REGISTRY_EXCLUSION_UNKNOWN'); continue; }
      registration.recipientExclusion = reason;
    }
    if (rows.has(id)) { problem('FLEET_REGISTRY_ID_DUPLICATE'); continue; }
    if (eligible.has(state)) {
      if (names.has(name.toUpperCase())) { problem('FLEET_REGISTRY_NAME_DUPLICATE'); continue; }
      names.add(name.toUpperCase());
    }
    rows.set(id, registration);
    // What the node's resident last reported, kept outside the registration and its digest. A missing field reads as "not known":
    // the resident counts as seen and its package as unnamed.
    residents.set(id, { seen: row.residentSeen !== false, version: typeof row.packageVersion === 'string' ? row.packageVersion : null });
  }
  if (problems.length) return { problems };
  return { rows: [...rows.values()].sort((a, b) => a.id.localeCompare(b.id)), snapshotToken: doc.snapshotToken ?? null, residents };
}

// The classification of a failed registry read (task 53326f79): fixed tokens only — the error code (ETIMEDOUT, a SQLSTATE such as
// 42883), the exit status or signal of the call, and a class of the failure's own text (the three the design adds: an invalid
// delivery subject, a missing function, an image pull failure). No connection string, host name or command text: the detail reaches
// the run log and the DESK's one-line journal.
const READ_FAILURE_CLASSES = [
  [/fleet_delivery_subject_invalid/, 'fleet_delivery_subject_invalid'],
  [/\b42883\b|function .* does not exist/i, 'function_missing'],
  [/pull access denied|failed to resolve image|unable to find image|error pulling|failed to pull/i, 'image_pull_failed'],
  [/psql: error|connection to server|password authentication failed|could not translate host name|connection refused/i, 'database_unreachable'],
  // 53326f79 审查第 6 条：现有 REFUSALS 的这三类各映射一个固定词。
  [/release_door_identity_(missing|invalid)/, 'release_door_identity_missing_or_invalid'],
  [/\baccount_not_available\b/, 'account_not_available'],
  [/permission denied for (function|schema)/, 'permission_denied'],
];
export function readFailureDetail(error) {
  const parts = [];
  const code = typeof error?.code === 'string' ? error.code : null;
  if (code && !parts.includes(code)) parts.push(code);
  if (Number.isInteger(error?.status)) parts.push(`exit ${error.status}`);
  if (typeof error?.signal === 'string' && error.signal !== '') parts.push(error.signal);
  const text = `${error?.stderr ?? ''}\n${error?.message ?? ''}`;
  for (const [pattern, name] of READ_FAILURE_CLASSES) if (pattern.test(text) && !parts.includes(name)) parts.push(name);
  if (typeof error?.detail === 'string' && error.detail !== '' && !parts.includes(error.detail)) parts.push(error.detail);
  // 53326f79 审查第 2 条：镜像拉取的拒绝码单独认出；detail 已带分类词时不重复加。
  if (String(error?.message ?? '').startsWith('FLEET_DELIVERY_DB_IMAGE_UNAVAILABLE') &&
      !parts.some(part => part.includes('image_pull_failed'))) parts.push('image_pull_failed');
  return parts.join(' ') || 'read_failed';
}

export async function fleetDeliveryPreflight({ candidate, readFleetRegistry, clock = Date.now, signal }) {
  const refused = reason => ({ status: 'UNKNOWN', reason });
  if (typeof readFleetRegistry !== 'function') return refused('FLEET_REGISTRY_READ_UNAVAILABLE');
  const readFailure = detail => ({ ...refused('FLEET_REGISTRY_READ_FAILED'),
    problems: [{ id: null, node: null, reason: 'FLEET_REGISTRY_READ_FAILED', detail }] });
  const read = async () => {
    try {
      signal?.throwIfAborted();
      const doc = await readFleetRegistry(candidate, { signal });
      signal?.throwIfAborted();
      return readRegistration(doc, candidate, clock());
    } catch (error) {
      // 53326f79: a read that threw is reported as FLEET_REGISTRY_READ_FAILED with its classification, not swallowed into INCOMPLETE.
      if (error?.name === 'AbortError') throw error;
      return { failed: true, detail: readFailureDetail(error) };
    }
  };
  const first = await read();
  if (first.failed) return readFailure(first.detail);
  if (!first.rows) return { ...refused('FLEET_REGISTRY_INCOMPLETE'), ...(first.problems.length ? { problems: first.problems } : {}) };
  const last = await read();
  // The second read reports its own failure: a read that threw or was refused is not "the registry changed" (53326f79).
  if (last.failed) return readFailure(last.detail);
  if (!last.rows) return { ...refused('FLEET_REGISTRY_INCOMPLETE'), ...(last.problems.length ? { problems: last.problems } : {}) };
  const registrySha256 = digest(first.rows);
  if (first.snapshotToken !== last.snapshotToken || digest(last.rows) !== registrySha256) return refused('FLEET_REGISTRY_CHANGED');
  const nodes = [], excludedNodes = [], residents = [];
  for (const row of last.rows) {
    const { id, name: node, state } = row;
    const reason = Object.hasOwn(row, 'recipientExclusion') ? row.recipientExclusion : legacyExclusion(row);
    if (reason === inactiveReason) continue;
    const resident = last.residents.get(id);
    if (resident.seen) residents.push({ id, node, version: resident.version });
    if (reason) excludedNodes.push({ id, node, state, reason });
    else nodes.push({ id, node, state });
  }
  return { status: 'PASS', observedAt: new Date(clock()).toISOString(), registrySha256, nodes, excludedNodes, residents };
}
