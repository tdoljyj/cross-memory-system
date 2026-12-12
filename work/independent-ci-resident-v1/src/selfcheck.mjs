// The node proves for itself that its Linux execution side is used once and thrown away (DESIGN §70.7, Task 4a).
//
// The root tool's `selfcheck` (linux/bin/clued-ci-resident-linux) runs, between batches only, the rehearsal probe of §70.7 (the worker unit's
// own view settings handed to systemd-run, view-check inside) and counts the labelled containers (must be 0). The companion carries its
// one JSON answer into upgrade\mailbox\responses\selfcheck.json (replaced whole), the same lane that keeps the version facts, so the same
// generic package brings the check to every node after an install or an upgrade and nobody runs it by hand. The resident reads the file
// every tick (status.mjs versionsView) and shows it in status /8 `versions.selfcheck`; a failure is also a notice (`selfcheck-failed`).
// It only shows and warns: a missing, stale or failed self-check never stops admission or a merge (a helper that cannot run does nothing).
// Not imported by the upgrader (its frozen copy is src/canonical, inbox, instance-lock, intake-pause, store, upgrade-mailbox).
import fs from 'node:fs/promises';
import path from 'node:path';
import { HEX40, HEX64, canonicalJson, check, exactKeys, parseBoundedJson } from './canonical.mjs';
import { TEMP_PREFIX, exists, nonce, readBounded } from './store.mjs';

export const SELFCHECK_CONTRACT = 'clued.independent-ci.node-selfcheck/1';
export const LINUX_SELFCHECK_CONTRACT = 'clued.independent-ci.resident-linux-selfcheck/1';
export const SELFCHECK_FILE = 'selfcheck.json';
export const SELFCHECK_MAX_BYTES = 8 * 1024;
export const SELFCHECK_TIMEOUT_MS = 150_000;
// A result older than this is shown as STALE (the companion or the Linux side did not answer), never as the old verdict.
export const SELFCHECK_FRESH_MS = 30 * 60_000;
export const SELFCHECK_REFRESH_MS = 10 * 60_000;
export const SELFCHECK_BUSY_RETRY_MS = 60_000;
// Task d9f98014: the one-shot "selfcheck due" marker, kept next to selfcheck.json in the same responses directory. The installer writes
// it once after the verify_started receipt was read back, so the next self-check's observedAt is later than the server's
// verify_started_at and a returning node does not wait for the next SELFCHECK_REFRESH_MS tick. The lane consumes it: present -> due now
// (the BUSY retry gate still holds); it is cleared only when a run actually wrote a result (a BUSY, timed-out or refused run keeps it).
// A stray marker costs one read-only probe and nothing else; a self-check that FAILs still blocks the return as before.
export const SELFCHECK_DUE_FILE = 'selfcheck-due';
export async function selfcheckDue(dir) {
  try { return typeof dir === 'string' && (await exists(path.join(dir, SELFCHECK_DUE_FILE))); } catch { return false; }
}
export async function clearSelfcheckDue(dir) {
  try { if (typeof dir === 'string') await fs.unlink(path.join(dir, SELFCHECK_DUE_FILE)); } catch { /* absent is fine */ }
}
const ITEM = /^[A-Z][A-Z0-9_]{2,59}(?::[A-Za-z0-9/._-]{1,120})?$/;
const isIso = v => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// The generic node package's name (task d8cca54f). Old numbered packages: g + exactly six digits (g000001..g000037, never renamed).
// New packages: g + year + MMDDHHMMSS in Beijing time (UTC+8), taken when the publisher allocates the name. The year has no
// fixed width and no upper limit; the last ten digits are fixed, so the decimal number after the `g` orders names by time,
// and every old name is smaller than every new one. Only the field ranges are checked here, not whether the day exists.
// One spelling per value: no leading zero in the year, no other padding. This is the only source of the syntax in JavaScript;
// PowerShell, C#, Python and SQL keep the same regular expression as a literal, and test/fleet-package-version.test.mjs
// compares them.
export const PACKAGE_VERSION_BODY = 'g(?:(?!000000)[0-9]{6}|[1-9][0-9]*(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9])';
export const PACKAGE_VERSION = new RegExp(`^${PACKAGE_VERSION_BODY}$`);
const JSON_LIMIT = 10n ** 15n;

// The generation as a BigInt (arbitrary size), or null when `version` is not a package name (or is g000000).
export function packageGenerationOf(version) {
  if (typeof version !== 'string' || !PACKAGE_VERSION.test(version)) return null;
  const n = BigInt(version.slice(1));
  return n > 0n ? n : null;
}

const asBig = x => (typeof x === 'string' && x.startsWith('g') ? packageGenerationOf(x) : typeof x === 'bigint' ? x : null);
// -1, 0 or 1 for two names (or two BigInt generations); throws on anything else, so a bad name never sorts silently.
export function compareGeneration(a, b) {
  const x = asBig(a), y = asBig(b);
  if (x === null || y === null) throw new Error('PACKAGE_GENERATION_REFUSED');
  return x < y ? -1 : x > y ? 1 : 0;
}

// The wire form of a generation: a JSON number below 10^15 (what every node sent before), a canonical decimal string above.
export function generationJson(generation) {
  if (typeof generation !== 'bigint' || generation <= 0n) throw new Error('PACKAGE_GENERATION_REFUSED');
  return generation < JSON_LIMIT ? Number(generation) : generation.toString();
}
export function generationFromJson(x) {
  if (typeof x === 'number') return Number.isSafeInteger(x) && x >= 1 && x < 1e15 ? BigInt(x) : null;
  return typeof x === 'string' && /^[1-9][0-9]{15,}$/.test(x) ? BigInt(x) : null;
}

const two = n => String(n).padStart(2, '0');
// The name for a moment (milliseconds, UTC clock): Beijing time, seconds, no fraction.
export function packageVersionAt(ms) {
  if (!Number.isFinite(ms)) throw new Error('PACKAGE_GENERATION_REFUSED');
  const d = new Date(Math.floor(ms / 1000) * 1000 + 8 * 3600_000);
  return `g${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;
}

const isTimestamp = version => packageGenerationOf(version) !== null && version.length >= 12;
const leap = year => (year % 4n === 0n && year % 100n !== 0n) || year % 400n === 0n;
const daysIn = (year, month) => (month === 2 ? (leap(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31);
function plusOneSecond(version) {
  const body = version.slice(1);
  let year = BigInt(body.slice(0, -10));
  let [month, day, hour, minute, second] = [2, 4, 6, 8, 10].map(i => Number(body.slice(body.length - 10 + i - 2, body.length - 10 + i)));
  if (++second > 59) { second = 0; if (++minute > 59) { minute = 0; if (++hour > 23) { hour = 0;
    if (++day > daysIn(year, month) || day > 31) { day = 1; if (++month > 12) { month = 1; year += 1n; } } } } }
  return `g${year}${two(month)}${two(day)}${two(hour)}${two(minute)}${two(second)}`;
}
// max(now, last + 1 second): never the same name twice, never backwards. `last` is the newest name so far (or null / an old number).
export function nextPackageVersion(last, ms) {
  const now = packageVersionAt(ms);
  if (last === null || last === undefined || !isTimestamp(last)) return now;
  return compareGeneration(now, last) > 0 ? now : plusOneSecond(last);
}

// What a person reads: the time in Beijing time for a new name, the name itself for an old one; null for anything else.
export function packageLabelOf(version) {
  if (packageGenerationOf(version) === null) return null;
  if (!isTimestamp(version)) return version;
  const body = version.slice(1), year = body.slice(0, -10), t = body.slice(-10);
  return `${year}-${t.slice(0, 2)}-${t.slice(2, 4)} ${t.slice(4, 6)}:${t.slice(6, 8)}:${t.slice(8, 10)}`;
}
// A name with its context, for titles (the Release, the acceptance run summary): the time says it is Beijing time and keeps the name.
export function packageTitleOf(version) {
  const label = packageLabelOf(version);
  return label === null || label === version ? label : `${label}（北京时间，${version}）`;
}
export const isTimestampPackage = version => packageGenerationOf(version) !== null && isTimestamp(version);

export function parseInstalledPackage(v) {
  if (!plain(v)) return null;
  const packageGeneration = packageGenerationOf(v.version);
  if (packageGeneration === null || generationFromJson(v.packageGeneration) !== packageGeneration || v.releaseTag !== `fleet-node-${v.version}`
    || typeof v.commit !== 'string' || !HEX40.test(v.commit)
    || typeof v.archiveSha256 !== 'string' || !HEX64.test(v.archiveSha256)
    || typeof v.ciSourceManifestSha256 !== 'string' || !HEX64.test(v.ciSourceManifestSha256)) return null;
  return { packageGeneration: generationJson(packageGeneration), version: v.version, releaseTag: v.releaseTag, commit: v.commit,
    archiveSha256: v.archiveSha256, ciSourceManifestSha256: v.ciSourceManifestSha256 };
}

export function installedPackageView(status, identity = null, observedAt = null) {
  return { packageGeneration: null, version: null, releaseTag: null, commit: null, archiveSha256: null, ciSourceManifestSha256: null,
    ...(status === 'verified' ? identity : null), status,
    display: status === 'verified' ? packageLabelOf(identity.version) : status === 'failed' ? '版本核验失败' : '未标注', observedAt };
}

// This verdict belongs to the live Windows/Linux comparison. The Linux-only
// selfcheck.json stays on its existing contract.
export function withPackageSelfcheck(view, installedPackage) {
  if (installedPackage.status === 'unmarked') return view;
  return { ...view, installedPackage: { status: installedPackage.status, observedAt: installedPackage.observedAt } };
}

// The tool's DONE answer, re-checked field by field (BUSY and anything else is not a result: null). Returns the document the file holds.
export function selfcheckDocument(tool, now) {
  if (!plain(tool) || tool.contract !== LINUX_SELFCHECK_CONTRACT || tool.state !== 'DONE') return null;
  try {
    const doc = { contract: SELFCHECK_CONTRACT, observedAt: new Date(now).toISOString(), at: tool.at,
      view: { ok: tool.view?.ok, code: tool.view?.code ?? null, failures: tool.view?.failures },
      containers: { count: tool.containers?.count, code: tool.containers?.code ?? null } };
    return validateSelfcheck(doc);
  } catch { return null; }
}

export function validateSelfcheck(v) {
  exactKeys(v, ['contract', 'observedAt', 'at', 'view', 'containers'], 'SELFCHECK_REFUSED');
  check(v.contract === SELFCHECK_CONTRACT && isIso(v.observedAt) && isIso(v.at), 'SELFCHECK_REFUSED', 'head');
  exactKeys(v.view, ['ok', 'code', 'failures'], 'SELFCHECK_REFUSED');
  check(typeof v.view.ok === 'boolean' && (v.view.code === null || ITEM.test(v.view.code)) && Array.isArray(v.view.failures) && v.view.failures.length <= 12
    && v.view.failures.every(f => typeof f === 'string' && ITEM.test(f)) && (v.view.ok ? v.view.code === null : v.view.code !== null), 'SELFCHECK_REFUSED', 'view');
  exactKeys(v.containers, ['count', 'code'], 'SELFCHECK_REFUSED');
  check((v.containers.count === null ? ITEM.test(v.containers.code ?? '') : Number.isSafeInteger(v.containers.count) && v.containers.count >= 0 && v.containers.code === null), 'SELFCHECK_REFUSED', 'containers');
  return v;
}

// The view the status shows: null (no file), or { observedAt, result: PASS | FAIL | STALE, viewOk, viewCode, failures, containers, containerCode }.
// PASS only when the view probe passed and no labelled container is left; a count that could not be read is FAIL (never a silent 0).
export function selfcheckView(doc, now) {
  if (!doc) return null;
  let v;
  try { v = validateSelfcheck(doc); } catch { return null; }
  const stale = now - Date.parse(v.observedAt) > SELFCHECK_FRESH_MS;
  const pass = v.view.ok && v.containers.count === 0;
  return { observedAt: new Date(Date.parse(v.observedAt)).toISOString(), result: stale ? 'STALE' : pass ? 'PASS' : 'FAIL', viewOk: v.view.ok, viewCode: v.view.code,
    failures: v.view.failures, containers: v.containers.count, containerCode: v.containers.code };
}

export async function readSelfcheck(dir) {
  const file = path.join(dir, SELFCHECK_FILE);
  try {
    if (!(await exists(file))) return null;
    return validateSelfcheck(parseBoundedJson(await readBounded(file, SELFCHECK_MAX_BYTES, 'SELFCHECK_REFUSED'), SELFCHECK_MAX_BYTES, 'SELFCHECK_REFUSED'));
  } catch { return null; }
}

// Replaced whole (temporary file + rename), as the version facts are: a reader finds the old or the new file.
export async function writeSelfcheck(dir, doc) {
  validateSelfcheck(doc);
  const tmp = path.join(dir, `${TEMP_PREFIX}${nonce()}-${SELFCHECK_FILE}`);
  try {
    const handle = await fs.open(tmp, 'wx');
    try { await handle.writeFile(canonicalJson(doc) + '\n'); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(tmp, path.join(dir, SELFCHECK_FILE));
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

// The view as the board keeps it and the reader returns it: every field re-checked, null for what does not fit.
export function parseSelfcheckView(v) {
  if (!plain(v) || !['PASS', 'FAIL', 'STALE'].includes(v.result) || !isIso(v.observedAt) || typeof v.viewOk !== 'boolean') return null;
  const item = x => (typeof x === 'string' && ITEM.test(x) ? x : null);
  return { observedAt: new Date(Date.parse(v.observedAt)).toISOString(), result: v.result, viewOk: v.viewOk, viewCode: item(v.viewCode),
    failures: Array.isArray(v.failures) ? v.failures.map(item).filter(Boolean).slice(0, 12) : [],
    containers: Number.isSafeInteger(v.containers) && v.containers >= 0 ? v.containers : null, containerCode: item(v.containerCode) };
}

// The one notice: the self-check ran and failed (the first code, so the key changes when the reason does). STALE and PASS are no notice.
export function selfcheckNotice(view) {
  if (!view || view.result !== 'FAIL') return null;
  const code = view.viewCode ?? view.containerCode ?? (view.containers > 0 ? 'EARLIER_CONTAINER_PRESENT' : 'SELFCHECK_FAILED');
  return { key: `selfcheck-failed:${code.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}`, kind: 'selfcheck-failed', pr: null, headSha: null, code: code.includes(':') ? code.split(':')[0] : code, at: view.observedAt, until: null };
}
