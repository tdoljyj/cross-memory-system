// PLAN-839cd26a: one classifier for every node-side reader of upgrade\ops. Nothing here is written and no directory is removed:
// the terminal record is create-only (spec A4) and its writers live in the frozen channel; a rollback failure stays ROLLBACK_FAILED
// forever, until the reinstall deletes the whole resident. Readers ask here what each operation directory means instead:
//   foreign  - not a UUID name, or not a plain directory: something this node does not know, judged bad as before;
//   inFlight - no terminal (missing, or the create-only file still empty) and a non-empty 000-request.json, no recover-*.json:
//              a real upgrade in progress;
//   stuck    - no terminal and the request missing or empty (code NO_REQUEST): the upgrader can never open it (s1);
//   held     - no terminal but a recover-*.json exists (code RECOVERED_WITHOUT_TERMINAL, s3: the operation is no longer in the
//              upgrader's hands), or the terminal is ROLLBACK_FAILED with no later SUCCEEDED / SUCCEEDED_STILL_PAUSED terminal
//              (code ROLLBACK_FAILED): a current fault, the node needs the Owner;
//   bad      - a terminal whose kind is not 'terminal', or whose outcome is unknown; a terminal that cannot be read at all;
//   history  - every other known terminal, and a ROLLBACK_FAILED superseded by a later successful upgrade.
// A terminal being written at this very moment (the JSON does not parse yet) is read as inFlight; the next pass decides, the same
// "look once more" the review's unified exit already relies on. "Superseded" uses only the log's own at fields: one source, no
// copied state. A clock going back can only keep a superseded ROLLBACK_FAILED reported (an extra report, never a missed one).
import fs from 'node:fs/promises';
import path from 'node:path';
import { UUID } from './canonical.mjs';
import { UPGRADE_OUTCOMES } from './upgrade-mailbox.mjs';
import { readBounded } from './store.mjs';

const TERMINAL = '900-terminal.json';
const REQUEST = '000-request.json';
const RECOVER = /^recover-.+\.json$/;
const MAX_BYTES = 65536;
const SUPERSEDES = new Set(['SUCCEEDED', 'SUCCEEDED_STILL_PAUSED']);
const time = v => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
async function plain(dir) {
  const s = await fs.lstat(dir);
  if (!s.isDirectory() || s.isSymbolicLink()) return false;
  const resolved = await fs.realpath(dir);
  return process.platform === 'win32' ? path.resolve(resolved).toLowerCase() === path.resolve(dir).toLowerCase()
    : path.resolve(resolved) === path.resolve(dir);
}
// The terminal of one operation directory, or null (missing, still empty, or unreadable as an object).
async function terminalOf(dir) {
  let bytes;
  try { bytes = await readBounded(path.join(dir, TERMINAL), MAX_BYTES); }
  catch (e) { if (e.code === 'ENOENT' || e.code === 'empty') return null; return null; }
  try {
    const v = JSON.parse(bytes.toString('utf8'));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
// bef039a5: what the retention sweep ranks a history directory by: the terminal's own at and the request file's mtime (ms or null).
async function facts(dir, terminal) {
  const s = await fs.lstat(path.join(dir, REQUEST)).catch(() => null);
  return { at: time(terminal.at), createdMs: s?.isFile() ? s.mtimeMs : null };
}
// One entry per directory in <root>\upgrade\ops: { opId, class, code? }. null when the ops directory is not a plain directory.
export async function readUpgradeOps(root) {
  const ops = path.join(root, 'upgrade', 'ops');
  if (!await plain(root) || !await plain(ops)) return null;
  const out = [];
  for (const name of await fs.readdir(ops)) {
    const dir = path.join(ops, name);
    try {
    if (!UUID.test(name) || !await plain(dir)) { out.push({ opId: name, class: 'foreign' }); continue; }
    // The terminal: missing, or the create-only file still empty (writeBytesNew creates, then writes), or content.
    let bytes = null, missing = false, broken = false;
    try {
      const s = await fs.lstat(path.join(dir, TERMINAL));
      if (!s.isFile() || s.isSymbolicLink() || s.size === 0) missing = true;
    } catch (e) { if (e.code === 'ENOENT') missing = true; else broken = true; }
    if (!missing) {
      try { bytes = await readBounded(path.join(dir, TERMINAL), MAX_BYTES); }
      catch { broken = true; }
    }
    if (broken) { out.push({ opId: name, class: 'bad' }); continue; }
    if (missing) {
      // No terminal yet: what the directory holds says which of the three it is.
      let recovered = false;
      for (const entry of await fs.readdir(dir)) if (RECOVER.test(entry)) { recovered = true; break; }
      if (recovered) { out.push({ opId: name, class: 'held', code: 'RECOVERED_WITHOUT_TERMINAL' }); continue; }
      let request = false;
      try { const s = await fs.lstat(path.join(dir, REQUEST)); request = s.isFile() && !s.isSymbolicLink() && s.size > 0; }
      catch { /* missing */ }
      out.push(request ? { opId: name, class: 'inFlight' } : { opId: name, class: 'stuck', code: 'NO_REQUEST' });
      continue;
    }
    let terminal;
    try { terminal = JSON.parse(bytes.toString('utf8')); }
    catch { out.push({ opId: name, class: 'inFlight' }); continue; } // half-written now, decided on the next pass
    if (terminal?.kind !== 'terminal' || !UPGRADE_OUTCOMES.includes(terminal.outcome)) { out.push({ opId: name, class: 'bad' }); continue; }
    if (terminal.outcome === 'ROLLBACK_FAILED') {
      // Superseded only by a later success in the same log (its own at fields); any doubt keeps the current fault.
      const at = time(terminal.at);
      let superseded = false;
      if (at !== null) {
        for (const other of await fs.readdir(ops)) {
          if (other === name) continue;
          const v = await terminalOf(path.join(ops, other));
          if (v?.kind !== 'terminal' || !SUPERSEDES.has(v.outcome)) continue;
          const when = time(v.at);
          if (when !== null && when > at) { superseded = true; break; }
        }
      }
      out.push(superseded ? { opId: name, class: 'history', ...await facts(dir, terminal) } : { opId: name, class: 'held', code: 'ROLLBACK_FAILED' });
      continue;
    }
    out.push({ opId: name, class: 'history', ...await facts(dir, terminal) });
    } catch (e) {
      // bef039a5: the Broker moves a history directory out of ops; one that vanished between the listing and its read is not listed.
      if (e.code === 'ENOENT' && !await fs.lstat(dir).then(() => true, () => false)) continue;
      throw e;
    }
  }
  return out;
}
