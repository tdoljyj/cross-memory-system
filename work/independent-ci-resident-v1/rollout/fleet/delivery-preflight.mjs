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

// A registry the check refuses comes back as `problems`: every bad row at once (its id and name as given, and why), none for a snapshot
// refused as a whole (incomplete, stale or another scope's).
function readRegistration(doc, candidate, now) {
  const observedAt = Date.parse(doc?.observedAt);
  if (doc?.complete !== true || typeof doc.observedAt !== 'string' || !deliveryBound(doc, { repository: candidate.repository, scope: candidate.scope }) ||
      !Number.isFinite(observedAt) || observedAt > now || now - observedAt > 15 * 60_000 || !Array.isArray(doc.nodes)) return { problems: [] };
  const rows = new Map(), names = new Set(), problems = [], residents = new Map();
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

export async function fleetDeliveryPreflight({ candidate, readFleetRegistry, clock = Date.now, signal }) {
  const refused = reason => ({ status: 'UNKNOWN', reason });
  if (typeof readFleetRegistry !== 'function') return refused('FLEET_REGISTRY_READ_UNAVAILABLE');
  const read = async () => {
    try {
      signal?.throwIfAborted();
      const doc = await readFleetRegistry(candidate, { signal });
      signal?.throwIfAborted();
      return readRegistration(doc, candidate, clock());
    } catch { return { problems: [] }; }
  };
  const first = await read();
  if (!first.rows) return { ...refused('FLEET_REGISTRY_INCOMPLETE'), ...(first.problems.length ? { problems: first.problems } : {}) };
  const last = await read();
  const registrySha256 = digest(first.rows);
  if (!last.rows || first.snapshotToken !== last.snapshotToken || digest(last.rows) !== registrySha256) return refused('FLEET_REGISTRY_CHANGED');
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
