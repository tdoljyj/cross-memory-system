// The node proves for itself that its Linux execution side is used once and thrown away (DESIGN §70.7, Task 4a).
//
// The root tool's `selfcheck` (linux/bin/whimwren-ci-resident-linux) runs, between batches only, the rehearsal probe of §70.7 (the worker unit's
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

export const SELFCHECK_CONTRACT = 'whimwren.independent-ci.node-selfcheck/1';
export const LINUX_SELFCHECK_CONTRACT = 'whimwren.independent-ci.resident-linux-selfcheck/1';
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

// 版本的语法（task d8cca54f 起；task b886f783 PR-B 改名，方案 §3）：新串是 v + 北京时间年月日时分秒（例如 v20261213093000），
// 由发布端分配，年份恰好四位；旧串只读兼容——g + 恰好六位编号（g000001..g000040，永不改名），或 g + 时间戳（年份位宽不定、无上限）。
// 后十位固定，所以去掉前缀的数字主体就能按时间排序，每个旧编号都小于任何时间戳。这里只核字段范围，不核那一天是否存在。
// 一个值一种写法：年份无前导零，别的位不补零。JavaScript 里只有这一处语法源；PowerShell、C#、Python、SQL 各留同一表达式
// 字面量，由 rollout/test/fleet-package-version.test.mjs 比对（注释里的 test/… 路径是旧写法，实际在 rollout/test/）。
const DATE_TIME = '(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]';
// 旧串：年份位宽不定；新 v 串：恰好四位年（无前导零）共 14 位，与服务端 20261212060000_fleet_version_v2.sql 同一个文法。
const LEGACY_STAMP = `(?:(?!000000)[0-9]{6}|[1-9][0-9]*${DATE_TIME})`;
export const VERSION_BODY = `v[1-9][0-9]{3}${DATE_TIME}`;
// 永久兼容：旧 tag 不可变，旧串只会越来越少，不会改写。
export const LEGACY_VERSION_BODY = `g${LEGACY_STAMP}`;
export const VERSION = new RegExp(`^(?:${VERSION_BODY}|${LEGACY_VERSION_BODY})$`);
// 前缀集合（任务 b886f783 PR-D）：'g' 是现行默认，'v' 是目标前缀；发布端按服务端全局判定选用哪一个。
// 集合外的前缀一律抛 VERSION_ORDER_REFUSED；产出串不过 VERSION 的（例如 v 串遇上五位年）同样抛，绝不静默放行。
export const VERSION_PREFIXES = Object.freeze(['g', 'v']);
const checkPrefix = prefix => { if (!VERSION_PREFIXES.includes(prefix)) throw new Error('VERSION_ORDER_REFUSED'); return prefix; };
const withVersion = value => { if (versionOrderOf(value) === null) throw new Error('VERSION_ORDER_REFUSED'); return value; };

// 版本的比较键：数字主体（BigInt，任意位）；不是版本串就是 null。任何地方都不存数字副本，比较键一律现算（方案 §3）。
export function versionOrderOf(version) {
  if (typeof version !== 'string' || !VERSION.test(version)) return null;
  const n = BigInt(version.slice(1));
  return n > 0n ? n : null;
}
// 旧串（g 前缀）：只读兼容用，新发布的串一律 v 前缀。
export const isLegacyVersion = version => typeof version === 'string' && version.startsWith('g') && versionOrderOf(version) !== null;
// -1、0 或 1；不是版本串就抛，坏串绝不静默排序。
export function compareVersion(a, b) {
  const x = versionOrderOf(a), y = versionOrderOf(b);
  if (x === null || y === null) throw new Error('VERSION_ORDER_REFUSED');
  return x < y ? -1 : x > y ? 1 : 0;
}

const two = n => String(n).padStart(2, '0');
// 某个时刻的版本串（毫秒，UTC 时钟）：北京时间、到秒、不带小数。前缀默认 g，给 'v' 产 v 串（任务 b886f783 PR-D）。
export function packageVersionAt(ms, prefix = 'g') {
  checkPrefix(prefix);
  if (!Number.isFinite(ms)) throw new Error('VERSION_ORDER_REFUSED');
  const d = new Date(Math.floor(ms / 1000) * 1000 + 8 * 3600_000);
  return withVersion(`${prefix}${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`);
}

const isTimestamp = version => versionOrderOf(version) !== null && version.length >= 12;
const leap = year => (year % 4n === 0n && year % 100n !== 0n) || year % 400n === 0n;
const daysIn = (year, month) => (month === 2 ? (leap(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31);
function plusOneSecond(version, prefix = 'g') {
  checkPrefix(prefix);
  const body = version.slice(1);
  let year = BigInt(body.slice(0, -10));
  let [month, day, hour, minute, second] = [2, 4, 6, 8, 10].map(i => Number(body.slice(body.length - 10 + i - 2, body.length - 10 + i)));
  if (++second > 59) { second = 0; if (++minute > 59) { minute = 0; if (++hour > 23) { hour = 0;
    if (++day > daysIn(year, month) || day > 31) { day = 1; if (++month > 12) { month = 1; year += 1n; } } } } }
  return withVersion(`${prefix}${year}${two(month)}${two(day)}${two(hour)}${two(minute)}${two(second)}`);
}
// max(now, last + 1 second)：同号不重发、永不倒退。`last` 是迄今最新的版本串（或 null / 旧编号）。
// prefix 默认 g；给 'v' 时产出与进位都必须是过得了 VERSION 的 v 串，否则 VERSION_ORDER_REFUSED（任务 b886f783 PR-D）。
export function nextPackageVersion(last, ms, prefix = 'g') {
  checkPrefix(prefix);
  const now = packageVersionAt(ms, prefix);
  if (last === null || last === undefined || !isTimestamp(last)) return now;
  return compareVersion(now, last) > 0 ? now : plusOneSecond(last, prefix);
}

// 人看的显示：时间戳版本给北京时间，旧编号给原名；其余为 null。
export function versionLabelOf(version) {
  if (versionOrderOf(version) === null) return null;
  if (!isTimestamp(version)) return version;
  const body = version.slice(1), year = body.slice(0, -10), t = body.slice(-10);
  return `${year}-${t.slice(0, 2)}-${t.slice(2, 4)} ${t.slice(4, 6)}:${t.slice(6, 8)}:${t.slice(8, 10)}`;
}
// 版本标题（Release、封存运行摘要用）：时间说明是北京时间，并保留版本串。
export function versionTitleOf(version) {
  const label = versionLabelOf(version);
  return label === null || label === version ? label : `${label}（北京时间，${version}）`;
}
export const isTimestampVersion = version => versionOrderOf(version) !== null && isTimestamp(version);

// 已装版本记录（install-receipt.json 与 config\installed-version.json 里的 installedPackage/installedVersion 都是它）。
// 版本只带串，不再带数字副本（方案 §4.2）。
export function parseInstalledPackage(v) {
  if (!plain(v)) return null;
  if (versionOrderOf(v.version) === null || v.releaseTag !== `fleet-node-${v.version}`
    || typeof v.commit !== 'string' || !HEX40.test(v.commit)
    || typeof v.archiveSha256 !== 'string' || !HEX64.test(v.archiveSha256)
    || typeof v.ciSourceManifestSha256 !== 'string' || !HEX64.test(v.ciSourceManifestSha256)) return null;
  return { version: v.version, releaseTag: v.releaseTag, commit: v.commit,
    archiveSha256: v.archiveSha256, ciSourceManifestSha256: v.ciSourceManifestSha256 };
}

export function installedPackageView(status, identity = null, observedAt = null) {
  return { version: null, releaseTag: null, commit: null, archiveSha256: null, ciSourceManifestSha256: null,
    ...(status === 'verified' ? identity : null), status,
    display: status === 'verified' ? versionLabelOf(identity.version) : status === 'failed' ? '版本核验失败' : '未标注', observedAt };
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
