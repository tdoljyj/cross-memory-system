// The pause door of the slimmed resident, without the ledger. PR-A (task 53326f79, plan S8 癸′-2 2.1) deletes ledger.mjs, which owned
// state\PAUSED.json. The frozen upgrade channel still needs it exactly as it was:
//   - a pause request R from requests\ is written as state\PAUSED.json { at, source: { reason, requestSha256 } } (the upgrader's own
//     bytes name it, resident-ports.mjs#pauseRequestBytes);
//   - a latch may take the place of a reinstall window's pause (compare-and-swap on the bytes in force, the old bytes kept in halts\);
//   - owner\ resumes the pause by compare-and-swap on the exact bytes the Owner reviewed (the fleet reinstall's Resume door, and the
//     upgrader's own resume), with its own receipt.
// Nothing here decides about batches: the slimmed resident opens none.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { check } from './canonical.mjs';
import { nonce, readJson, renameToNew, sweepTemp, writeNew } from './store.mjs';
import { pauseKind } from './pause-kind.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stamp = ms => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '');

export class PauseStore {
  constructor({ root, clock = Date.now }) {
    this.root = root;
    this.halts = path.join(root, 'halts');
    this.clock = clock;
    this.deferred = new Map(); // pause requests waiting in requests\: file name -> { reason, requestSha256 }
  }

  file() { return path.join(this.root, 'PAUSED.json'); }

  // Written only when no pause is in force: create-only, so a pause is never silently replaced.
  async pause(source) {
    const file = this.file();
    try { await fs.access(file); return false; } catch { /* none in force */ }
    await writeNew(file, { source, at: new Date(this.clock()).toISOString() });
    return true;
  }

  // A torn PAUSED record is still a pause, named by its raw-bytes digest (the Owner's resume clears it through the same path).
  async paused() {
    const file = this.file();
    try { await fs.access(file); } catch { return null; }
    try {
      return await readJson(file);
    } catch {
      const raw = await fs.readFile(file);
      return { value: { source: 'PAUSE_RECORD_UNREADABLE' }, sha256: digest(raw), bytes: raw.length };
    }
  }

  // A latch takes the place of a reinstall window (DESIGN §34.12): compare-and-swap on the exact bytes in force, a create-only copy of
  // those bytes in halts\ (kept forever), then the new record written under a temporary name and renamed over PAUSED.json. There is
  // never a moment without a pause. A rename Windows refuses while a reader holds the file is judged by what is there now.
  async supersede(expectedSha256, source) {
    const file = this.file();
    await sweepTemp(this.root);
    try { await fs.access(file); } catch { throw Object.assign(new Error('PAUSE_CHANGED_SINCE_REVIEW'), { code: 'PAUSE_CHANGED_SINCE_REVIEW' }); }
    const raw = await fs.readFile(file);
    check(digest(raw) === expectedSha256, 'PAUSE_CHANGED_SINCE_REVIEW');
    await fs.mkdir(this.halts, { recursive: true });
    const archived = path.join(this.halts, `superseded-${stamp(this.clock())}-${nonce()}.json`);
    const copy = await fs.open(archived, 'wx');
    try { await copy.writeFile(raw); await copy.sync(); } finally { await copy.close(); }
    const temporary = path.join(this.root, `.tmp-${nonce()}-PAUSED.json`);
    let written;
    try {
      written = await writeNew(temporary, { source, at: new Date(this.clock()).toISOString() });
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
    try {
      await fs.rename(temporary, file);
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      let now;
      try { now = digest(await fs.readFile(file)); } catch { throw error; }
      if (now === expectedSha256) return { archived, replaced: false };
      if (now !== written) throw error;
    }
    return { archived, replaced: true };
  }

  // Compare-and-swap on the exact bytes, then the pause is renamed into halts\ next to a record of who lifted it.
  async resume(expectedSha256, by) {
    const current = await this.paused();
    check(current && current.sha256 === expectedSha256, 'PAUSE_CHANGED_SINCE_REVIEW');
    await fs.mkdir(this.halts, { recursive: true });
    const archived = path.join(this.halts, `resumed-${stamp(this.clock())}-${nonce()}.json`);
    await renameToNew(this.file(), archived);
    await writeNew(`${archived}.resume.json`, { pauseSha256: expectedSha256, by, at: new Date(this.clock()).toISOString() });
    return archived;
  }
}

// One valid pause request R against the pause in force P (the rules executor.mjs#takePause kept; pause-kind.mjs says which kind each is):
//   no P                         R is written ('paused');
//   the same reason as P         already in force ('pause-already-in-force');
//   R a window                   not stacked ('pause-not-applied', naming P's digest);
//   R a latch, P a reinstall     R takes P's place, P's bytes kept in halts\ ('pause-superseded');
//   R a latch, P something else  R waits in requests\ ('keep') and is read again every tick; one with the reason of a request already
//                                waiting is processed ('pause-already-deferred'), so at most one waits per reason.
// 'processed' or 'keep'. Any write or receipt that fails throws; the caller keeps the request.
export async function takePause({ store, receipts, deferred }, source, name) {
  const current = await store.paused();
  if (!current) {
    if (await store.pause(source)) {
      await receipts.append('paused', source);
      return 'processed';
    }
    return 'keep'; // written meanwhile by another writer: read again next tick
  }
  const inForce = current.value?.source;
  const inForceReason = typeof inForce?.reason === 'string' ? inForce.reason : null;
  const facts = { ...source, pausedSha256: current.sha256 };
  if (inForceReason === source.reason) { await receipts.append('pause-already-in-force', facts); return 'processed'; }
  if (pauseKind(source) !== 'latch') { await receipts.append('pause-not-applied', { ...facts, pausedReason: inForceReason }); return 'processed'; }
  if (pauseKind(inForce) === 'reinstall') {
    if (!(await store.supersede(current.sha256, source)).replaced) return 'keep';
    await receipts.append('pause-superseded', { ...source, supersededReason: inForceReason, supersededSha256: current.sha256 });
    return 'processed';
  }
  if (!deferred.has(name)) {
    const waiting = [...deferred.values()].find(d => d.reason === source.reason);
    if (waiting) { await receipts.append('pause-already-deferred', { ...facts, deferredRequestSha256: waiting.requestSha256 }); return 'processed'; }
    await receipts.append('pause-deferred', { ...facts, pausedReason: inForceReason });
    deferred.set(name, { reason: source.reason, requestSha256: source.requestSha256 });
  }
  return 'keep';
}
