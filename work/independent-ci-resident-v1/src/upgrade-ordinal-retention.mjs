// Only archived upgrade ordinals. Live content and upgrade-ordinals/ are outside this module's write boundary. Node governance v1
// (Owner decision): enabled, the three newest archived upgrade ordinals and the current one stay; settings may protect more.
import fs from 'node:fs/promises';
import path from 'node:path';
import { treeFacts, removeTree } from './retention.mjs';
import { readBounded } from './store.mjs';
import { UUID } from './canonical.mjs';
import { UPGRADE_OUTCOMES } from './upgrade-mailbox.mjs';
const NAME = /^o([1-9][0-9]{0,8})(?:-[0-9]{1,8})?$/;
const TERMINAL = '900-terminal.json';
const BOUNDARY = 'RETENTION_UPGRADE_ORDINALS_BOUNDARY_UNCONFIRMED';
// e1d617af: the upgrader carries every operation on to its terminal record, a failed rollback included (journal.mjs, machine.mjs),
// so an operation with a UUID name and no terminal, or one created but not yet written, is one thing only: an upgrade in progress.
// The review then only skips this round and reports nothing; the switch gap of current.json is inside that window.
export const UPGRADE_IN_PROGRESS = 'UPGRADE_IN_PROGRESS';
const BUSY = Object.freeze({ busy: true });
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
async function plain(dir) {
  const s = await fs.lstat(dir);
  return s.isDirectory() && !s.isSymbolicLink() && same(path.resolve(await fs.realpath(dir)), path.resolve(dir));
}
// No terminal yet: missing, or the create-only file exists but is still empty (writeBytesNew creates, then writes).
async function terminalPending(dir) {
  try {
    const s = await fs.lstat(path.join(dir, TERMINAL));
    return s.isFile() && !s.isSymbolicLink() && s.size === 0;
  } catch (e) { if (e.code === 'ENOENT') return true; throw e; }
}
// { current, upgradeOrdinal }: cleanup may go on. BUSY: an upgrade is in progress. null: the layout is not what the upgrader leaves.
async function boundary(root) {
  if (!await plain(root) || !await plain(path.join(root, 'archive'))) return null;
  if (!await plain(path.join(root, 'upgrade')) || !await plain(path.join(root, 'upgrade', 'ops'))) return null;
  // Operations first: an upgrade in progress may have current.json moved aside for the switch.
  let busy = false, bad = false;
  for (const op of await fs.readdir(path.join(root, 'upgrade', 'ops'))) {
    const dir = path.join(root, 'upgrade', 'ops', op);
    if (!UUID.test(op) || !await plain(dir)) { bad = true; continue; }
    if (await terminalPending(dir)) { busy = true; continue; }
    const terminal = JSON.parse((await readBounded(path.join(dir, TERMINAL), 65536, BOUNDARY)).toString('utf8'));
    // ROLLBACK_FAILED is a terminal, but the node needs the Owner (upgrade-apply.ps1 -Recover): reported, not cleaned around.
    if (terminal?.kind !== 'terminal' || !UPGRADE_OUTCOMES.includes(terminal.outcome) || terminal.outcome === 'ROLLBACK_FAILED') bad = true;
  }
  if (busy) return BUSY;
  if (bad) return null;
  const current = (await readBounded(path.join(root, 'upgrade', 'current.json'), 65536, BOUNDARY)).toString('utf8');
  const upgradeOrdinal = JSON.parse(current)?.upgradeOrdinal;
  if (!Number.isSafeInteger(upgradeOrdinal) || upgradeOrdinal < 1) return null;
  return { current, upgradeOrdinal };
}
// Only whether an operation is waiting for its terminal; any doubt is false, so a real problem is still reported.
export async function upgradeInFlight(root) {
  try {
    const ops = path.join(root, 'upgrade', 'ops');
    if (!await plain(root) || !await plain(path.join(root, 'upgrade')) || !await plain(ops)) return false;
    for (const op of await fs.readdir(ops)) {
      if (UUID.test(op) && await plain(path.join(ops, op)) && await terminalPending(path.join(ops, op))) return true;
    }
  } catch { /* unknown is not in flight */ }
  return false;
}
export async function pruneArchivedUpgradeOrdinals(options) {
  const result = await review(options);
  // A refusal seen while an upgrade began during the review (the archive or ops changing under it) is the upgrade, not a fault.
  // A partial delete is a fact about what was removed and stays reported.
  if (result.code && result.code !== 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED' && result.code !== 'RETENTION_UPGRADE_ORDINALS_DELETE_UNCONFIRMED'
    && await upgradeInFlight(options.root)) return { ...result, code: null, skipped: UPGRADE_IN_PROGRESS };
  return result;
}
async function review({ root, settings = {}, allowDelete = false, remove = removeTree, authorizeDelete = async () => true }) {
  const result = { keepNewest: 3, candidates: [], deleted: [], partial: null, code: null };
  try {
    try { await fs.lstat(path.join(root, 'archive')); } catch (e) { if (e.code === 'ENOENT') return result; throw e; }
    const before = await boundary(root);
    if (before?.busy) return { ...result, skipped: UPGRADE_IN_PROGRESS };
    if (!before) return { ...result, code: BOUNDARY };
    const dir = path.join(root, 'archive');
    const entries = (await fs.readdir(dir)).filter(n => NAME.test(n)).map(name => ({ name, upgradeOrdinal: Number(NAME.exec(name)[1]) }));
    // A name alone is not proof of an archived upgrade ordinal. Refuse the whole inventory if a record cannot be confirmed.
    for (const e of entries) {
      if (!await plain(path.join(dir, e.name))) return { ...result, code: BOUNDARY };
      const bytes = await readBounded(path.join(dir, e.name, 'ordinal.json'), 65536, 'RETENTION_UPGRADE_ORDINALS_RECORD_INVALID')
        .catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (!bytes) return { ...result, code: 'RETENTION_UPGRADE_ORDINALS_RECORD_INVALID' };
      const record = JSON.parse(bytes.toString('utf8'));
      if (record.upgradeOrdinal !== e.upgradeOrdinal || !/^[0-9a-f]{64}$/.test(record.packageManifestSha256 ?? '')
        || !/^[0-9a-f]{64}$/.test(record.filesSha256 ?? '') || !['residentBinPath', 'brokerBinPath', 'companionTaskArguments'].every(k => typeof record[k] === 'string' && record[k].length > 0))
        return { ...result, code: 'RETENTION_UPGRADE_ORDINALS_RECORD_INVALID' };
    }
    const latest = new Set([...new Set(entries.map(e => e.upgradeOrdinal))].sort((a, b) => b - a).slice(0, 3));
    const protectedNames = new Set(settings.upgradeOrdinals?.protected ?? []);
    const candidates = entries.filter(e => !latest.has(e.upgradeOrdinal) && e.upgradeOrdinal !== before.upgradeOrdinal && !protectedNames.has(e.name))
      .sort((a, b) => a.upgradeOrdinal - b.upgradeOrdinal || a.name.localeCompare(b.name));
    result.candidates = candidates.slice(0, 16).map(e => e.name);
    if (!candidates.length) return result;
    if (!allowDelete) return { ...result, code: 'RETENTION_UPGRADE_ORDINALS_MAINTENANCE_REQUIRED' };
    for (const e of candidates.slice(0, 16)) {
      const p = path.join(dir, e.name), original = await fs.lstat(p), facts = await treeFacts(p);
      const now = await boundary(root), current = await fs.lstat(p);
      if (now?.busy) return { ...result, skipped: UPGRADE_IN_PROGRESS };
      if (!await authorizeDelete() || !now || now.current !== before.current || !await plain(p) || !facts.complete || facts.links
        || original.ino !== current.ino || original.dev !== current.dev || original.mtimeMs !== current.mtimeMs)
        return { ...result, code: 'RETENTION_UPGRADE_ORDINALS_CHANGED' };
      try { await remove(p); } catch {
        return { ...result, partial: e.name, code: 'RETENTION_UPGRADE_ORDINALS_DELETE_UNCONFIRMED' };
      }
      result.deleted.push(e.name);
    }
    return result;
  } catch (e) {
    if (e.code === 'ENOENT') return { ...result, code: BOUNDARY };
    return { ...result, code: 'RETENTION_UPGRADE_ORDINALS_UNCONFIRMED' };
  }
}
