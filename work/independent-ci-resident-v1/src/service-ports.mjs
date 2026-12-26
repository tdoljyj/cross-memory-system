// Real ports for the WhimwrenCIResident service: the companion over the mailbox, and installed-Source
// integrity. Both are deliberately thin; all decisions stay in executor.mjs.
import fs from 'node:fs/promises';
import path from 'node:path';
import { HEX64, check, exactKeys, parseBoundedJson, sha256 } from './canonical.mjs';
import { QUIESCENCE_REQUEST_MS, QUIESCENCE_RECHECK_MS, QUIESCENCE_FINAL_READ_MS, temporaryQuiescence } from './mailbox.mjs';

// Timeouts are upper bounds for one companion action; no answer by then is never success.
// PR-A (plan S8 癸′-2 2.1): the bundle, workspace, refs, PR-head and Linux-archive actions went with the old road; the retention
// actions (and the quiescence read below) are all the slimmed resident still asks the companion for.
const TIMEOUTS = { 'archive-usage': 3 * 60_000, 'archive-prune': 10 * 60_000 };
const NO_BATCH = '0000000000000000-000000000000';

// abandon (optional AbortSignal; defect 8f8240ff): the service is stopping. The retention requests (archive-usage, archive-prune), which
// the between-batches step asks beside the loop, are then no longer waited for (nor sent): no answer, as at their deadline, and one
// already sent is cancelled ('service-stopping'). A batch's requests always wait for their own deadline.
const ABANDONABLE = new Set(['archive-usage', 'archive-prune']);
export function mailboxCompanion(mailbox, sleep, { abandon = null } = {}) {
  const ask = async (kind, fields) => {
    if (!ABANDONABLE.has(kind) || !abandon) return mailbox.await(await mailbox.send(kind, fields, TIMEOUTS[kind]), sleep);
    if (abandon.aborted) return null;
    const request = await mailbox.send(kind, fields, TIMEOUTS[kind]);
    while (!abandon.aborted && mailbox.clock() < Date.parse(request.deadline)) {
      const r = await mailbox.poll(request);
      if (r) return r;
      await sleep(500);
    }
    // Given up: the companion does not start it if it has not yet (companion.mjs step); a cancel that cannot be written changes nothing.
    if (abandon.aborted) { try { await mailbox.cancel(request, 'service-stopping'); } catch { /* it runs at its own deadline then */ } }
    return null;
  };
  async function quiescenceRead(batch, { binding, previousRequestId, until = Infinity } = {}) {
    const proof = { linuxUnitsInactive: false, containersZero: false };
    const cap = previousRequestId ? QUIESCENCE_RECHECK_MS : QUIESCENCE_REQUEST_MS;
    const fields = { batchId: batch?.batchId ?? NO_BATCH, ...(binding && { binding }), ...(previousRequestId && { previousRequestId }) };
    let request, r, reason = 'QUIESCENCE_NO_ANSWER', retryable = false;
    try {
      request = await mailbox.send('linux-quiescence', fields, cap, until - QUIESCENCE_FINAL_READ_MS);
      if (!request) return { proof, requestId: null, reason: 'QUIESCENCE_TOTAL_EXHAUSTED', retryable: false, jobTree: null };
      r = await mailbox.await(request, sleep, QUIESCENCE_FINAL_READ_MS, true);
      if (r?.ok === true && r.code == null && r.jobTree !== 'unconfirmed' &&
          typeof r.proof?.linuxUnitsInactive === 'boolean' && typeof r.proof.containersZero === 'boolean') {
        Object.assign(proof, r.proof);
        reason = proof.linuxUnitsInactive && proof.containersZero ? 'QUIESCENCE_CONFIRMED' : 'QUIESCENCE_ACTIVE';
      } else if (r) reason = r.code ?? 'QUIESCENCE_PROBE_UNCONFIRMED';
      retryable = r == null || temporaryQuiescence(r);
    } catch { reason = 'QUIESCENCE_PROTOCOL_REFUSED'; }
    try { await mailbox.noteQuiescenceRead?.(request, mailbox.clock(), reason); } catch { /* 诊断不参与证明 */ }
    return { proof, requestId: request?.requestId ?? null, jobTree: r?.jobTree ?? null, reason, retryable };
  }
  return {
    quiescenceRead,
    heartbeat: () => mailbox.heartbeat(),
    // No answer, or anything but the root tool's own true/true, is "not quiescent".
    async linuxQuiescence(batch) {
      return (await quiescenceRead(batch)).proof;
    },
    async archiveUsage() {
      const r = await ask('archive-usage', { batchId: NO_BATCH });
      return r?.ok === true && r.usage ? { ok: true, ...r.usage } : { ok: false };
    },
    // DESIGN §35: one retention pass of the Linux spool. Asked only between batches, with no open batch and a fresh heartbeat
    // (retention.mjs). The facts come back even when the pass was refused or stopped; no answer is { ok: false } without facts.
    async archivePrune() {
      const r = await ask('archive-prune', { batchId: NO_BATCH });
      if (!r) return { ok: false, code: 'LINUX_ARCHIVE_PRUNE_UNCONFIRMED' };
      return { ok: r.ok === true, code: r.ok === true ? null : (r.code ?? 'LINUX_ARCHIVE_PRUNE_UNCONFIRMED'), prune: r.prune ?? null, usage: r.usage ?? null };
    },
  };
}

// Installed manifests list every file of the installed CI Source and of the resident layer with its
// SHA-256 and size. The service re-hashes all of them before every batch (RESIDENT_SOURCE_DRIFT).
export const INSTALLED_MANIFEST_CONTRACT = 'whimwren.independent-ci.resident-installed-manifest/1';

async function verifyManifest(root, manifestFile) {
  const bytes = await fs.readFile(manifestFile);
  const m = parseBoundedJson(bytes, 4 * 1024 * 1024, 'INSTALLED_MANIFEST_REFUSED');
  exactKeys(m, ['contract', 'root', 'files'], 'INSTALLED_MANIFEST_REFUSED');
  check(m.contract === INSTALLED_MANIFEST_CONTRACT && Array.isArray(m.files) && m.files.length > 0, 'INSTALLED_MANIFEST_REFUSED');
  for (const f of m.files) {
    exactKeys(f, ['path', 'sha256', 'bytes'], 'INSTALLED_MANIFEST_ENTRY_REFUSED');
    check(typeof f.path === 'string' && !f.path.includes('..') && !path.isAbsolute(f.path) && HEX64.test(f.sha256), 'INSTALLED_MANIFEST_ENTRY_REFUSED');
    const file = path.join(root, f.path);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size !== f.bytes) return { ok: false };
    if (sha256(await fs.readFile(file)) !== f.sha256) return { ok: false };
  }
  return { ok: true, sha256: sha256(bytes) };
}

export function installedIntegrity({ sourceRoot, sourceManifest, residentRoot, residentManifest }) {
  return async () => {
    try {
      const s = await verifyManifest(sourceRoot, sourceManifest);
      const r = await verifyManifest(residentRoot, residentManifest);
      return { ok: s.ok && r.ok, sourceManifestSha256: s.sha256 ?? null, residentManifestSha256: r.sha256 ?? null };
    } catch {
      return { ok: false };
    }
  };
}
