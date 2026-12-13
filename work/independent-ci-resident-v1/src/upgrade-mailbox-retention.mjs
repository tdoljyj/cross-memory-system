// 9aa556fc: upgrade\mailbox\responses\ only grew. The companion's upgrade lane (the only role that may delete there) retires old
// requests - it neither answers them nor runs their tools - and deletes their answers, keeping the newest UPGRADE_RETAIN_KEEP pairs.
// requests\ is create-only for everyone but SYSTEM/admin (install-resident.ps1 ACL plan): its file is tried once and a refusal is
// only reported (UPGRADE_MAILBOX_REQUESTS_UNCONFIRMED). Not part of the upgrader's frozen import closure; nothing here is imported by it.
// One predicate serves both the deletion and the lane's filter, so a deleted answer is never written again by the lane.
// Retired = not among the newest 3 requests (by createdAt) AND deadline passed AND (opId null OR that operation is history).
// Gate (as upgrade-ordinal-retention.mjs): an operation in flight, held, stuck, foreign or bad pauses the whole round.
import fs from 'node:fs/promises';
import path from 'node:path';
import { UPGRADE_RETAIN_KEEP, UPGRADE_MAILBOX_REQUEST_CONTRACT, validateUpgradeRequest } from './upgrade-mailbox.mjs';
import { readBounded } from './store.mjs';
import { readUpgradeOps } from './upgrade-ops.mjs';
import { UPGRADE_IN_PROGRESS, UPGRADE_OP_HELD } from './upgrade-ordinal-retention.mjs';

export const UPGRADE_MAILBOX_REQUESTS_UNCONFIRMED = 'UPGRADE_MAILBOX_REQUESTS_UNCONFIRMED';
export const UPGRADE_MAILBOX_RESPONSES_DELETE_UNCONFIRMED = 'UPGRADE_MAILBOX_RESPONSES_DELETE_UNCONFIRMED';
export const UPGRADE_MAILBOX_BOUNDARY_UNCONFIRMED = 'UPGRADE_MAILBOX_BOUNDARY_UNCONFIRMED';
const PAIR_FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/;
const REQUEST_MAX_BYTES = 2048;

// Pure. request: a validated request; view: { newest: Set<requestId>, opClass: Map<opId, class> }; now: ms.
export function upgradeRequestRetired(request, { newest, opClass }, now) {
  if (!request || newest.has(request.requestId)) return false;
  const deadline = Date.parse(request.deadline);
  if (!Number.isFinite(deadline) || deadline >= now) return false;
  return request.opId === null || opClass.get(request.opId) === 'history';
}

// What the mailbox and the operation log say now: { skipped } | { code } | { requests, responseIds, newest, opClass }.
export async function readRetentionView({ root, box }) {
  try {
    const ops = await readUpgradeOps(root);
    if (!ops) return { code: UPGRADE_MAILBOX_BOUNDARY_UNCONFIRMED };
    if (ops.some(o => o.class === 'inFlight')) return { skipped: UPGRADE_IN_PROGRESS };
    if (ops.some(o => ['held', 'stuck', 'foreign', 'bad'].includes(o.class))) return { skipped: UPGRADE_OP_HELD };
    const opClass = new Map(ops.map(o => [o.opId, o.class]));
    const requests = [];
    for (const name of (await fs.readdir(box.requests)).sort()) {
      const m = PAIR_FILE.exec(name);
      if (!m) continue;
      try {
        const v = JSON.parse((await readBounded(path.join(box.requests, name), REQUEST_MAX_BYTES, 'UPGRADE_MAILBOX_REQUEST_REFUSED')).toString('utf8'));
        if (v?.contract === UPGRADE_MAILBOX_REQUEST_CONTRACT && v.requestId === m[1]) requests.push(validateUpgradeRequest(v));
      } catch { /* unreadable or invalid: neither counted nor retired */ }
    }
    const responseIds = new Set((await fs.readdir(box.responses)).map(n => PAIR_FILE.exec(n)?.[1]).filter(Boolean));
    const newest = new Set([...requests].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.requestId.localeCompare(a.requestId))
      .slice(0, UPGRADE_RETAIN_KEEP).map(r => r.requestId));
    return { requests, responseIds, newest, opClass };
  } catch { return { code: UPGRADE_MAILBOX_BOUNDARY_UNCONFIRMED }; }
}

// The retired request ids, oldest first.
export function retiredIds(view, now) {
  if (!view?.requests) return new Set();
  return new Set(view.requests.filter(r => upgradeRequestRetired(r, view, now))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.requestId.localeCompare(b.requestId)).map(r => r.requestId));
}

export async function pruneUpgradeMailbox({ root, box, now = Date.now(), remove = p => fs.unlink(p) }) {
  const result = { keep: UPGRADE_RETAIN_KEEP, candidates: [], deleted: [], partial: null, code: null };
  try {
    const view = await readRetentionView({ root, box });
    if (view.skipped) return { ...result, skipped: view.skipped };
    if (view.code) return { ...result, code: view.code };
    const retired = retiredIds(view, now);
    result.candidates = [...retired].filter(id => view.responseIds.has(id));
    for (const id of result.candidates) {
      try { await remove(path.join(box.responses, `${id}.json`)); }
      catch { return { ...result, partial: id, code: UPGRADE_MAILBOX_RESPONSES_DELETE_UNCONFIRMED }; }
      result.deleted.push(id);
      // The request is tried once, here, right after its answer went; create-only for this account, so a refusal is the usual case.
      try { await remove(path.join(box.requests, `${id}.json`)); } catch { result.code = UPGRADE_MAILBOX_REQUESTS_UNCONFIRMED; }
    }
    return result;
  } catch { return { ...result, code: UPGRADE_MAILBOX_BOUNDARY_UNCONFIRMED }; }
}
