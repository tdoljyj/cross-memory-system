// The companion's node heartbeat for ci-admission automatic take-over (merge train step 3c-2b, DESIGN §41.6a; Decision
// 199cf3de). The companion runs in the Owner's session and may reach the network; the service may not (§8). Every
// NODE_HEARTBEAT_EVERY_MS, whatever the train mode, PAUSE, HALT or a batch in flight, and at once when what it reports changed, it
// sends this node's self-report with the node's own heartbeat-only token (installed by -HeartbeatTokenFile into
// resident\secrets\heartbeat\, the Owner may read it). The server writes the time and binds the report to the token's node; the
// name in the payload is informational. Without a usable token the companion samples locally without authenticating a beat.
//
// The wire (step 2b, migration 20261031090000_merge_train_failover_v1.sql, whimwren_private.ci_node_heartbeat_v1): the CI command
// door action ci_node_heartbeat, POST <supabase>/rest/v1/rpc/whimwren_work_verify_v1 { p_token_hash: sha256 hex of the token,
// p_input } with p_input exactly { action, scope (the installed record's), state, mode, probe, [intake_paused_until], halt,
// ci_source_manifest_sha256, service_running, snapshot_age_seconds, node_name, [fleet_delivery], [fleet_runtime], [alerts], [fleet_facts] } (heartbeatPayload; the server refuses any other
// key). The self-report: the Source the executor actually runs (status versions.windows.ciSourceManifestSha256, never the
// companion's own configuration), the node mode and the newest probe result, the state (NORMAL, HALTED with its code and time
// from status.halt and the batch's PR and head from status.current, PAUSED, INTAKE_PAUSED with its end, or UNKNOWN when the
// service is stopped, the snapshot cannot be read or is older than SNAPSHOT_FRESH_MS), whether the service runs (SCM) and the
// snapshot's age.
//
// The answer { status:'ok', received_at, node_ids, node_binding_id, via_link, intake_paused_until, watchdog:{ last_tick_at, stale },
// auto_handovers:[{ receipt_id, from_binding_id, to_binding_id, effective_at, trigger, created_at }] } (parseHeartbeatReply, tolerant:
// a missing or unknown optional part never makes a beat count as failed; node_binding_id is the node's CI connection the beat was
// recorded on, via_link whether it came through the linked heartbeat connection) or { status:'rejected', error_code:
// 'ci_node_not_registered' } (the heartbeat connection is not linked to a node; the link is made when the token is issued
// on Whimwren's /oauth/connections, where the Owner picks the node) or 'heartbeat_connection_only' (the server took the token for a heartbeat connection and refused the action:
// should not happen for ci_node_heartbeat; a misconfiguration, never "token refused"). The server lists only automatic take-overs TO this node's connection (the last 24 hours), by connection id, never by
// node name (so there is no name to compare: R3 MINOR 9 is moot on the real wire): the companion comments once per receipt on the
// compute panel's issue with the Owner's gh login, @-mentioning the Owner, marked <!-- whimwren-auto-handover:<receipt id> --> (the
// panel recognises the marker and does not mention the Owner again). The watchdog: stale (the server's own five minutes, or
// older than WATCHDOG_STALE_MS) is kept as watchdogStale. None of the channel's own troubles (not registered, connection only,
// failing beats or a refused token, a stale watchdog, an undelivered take-over comment) raises a notification on the node (Owner
// 12-10, PLAN-notify-delivery-20261210 第三节): the cloud reports a node it does not hear from as silent, and after
// FAILOVER_SILENCE_MINUTES hands the role over, unless the Owner turned the master switch off.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
// PR-A (task 53326f79, plan S8 癸′-2 2.1): node-duty.mjs and poller.mjs went with the old road. The two things this module borrowed
// (the node-name shape and the intake-pause view) are kept here, unchanged; a gh --include answer is only parsed by panel-dispatch now.
const NODE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
// Protocol 2 ignores the retired dual-active holder only (node-duty.mjs#operationalIntakePause); every other hold still stands.
const RETIRED_DUAL_ACTIVE_HOLDER = 'dual-active';
function operationalIntakePause(pause, protocolVersion = 1) {
  if (protocolVersion !== 2 || !Array.isArray(pause?.holders) || !pause.holders.some(h => h?.holder === RETIRED_DUAL_ACTIVE_HOLDER)) return pause;
  const holders = pause.holders.filter(h => h?.holder !== RETIRED_DUAL_ACTIVE_HOLDER);
  if (holders.length === 0) return null;
  const until = holders.every(h => Number.isFinite(h?.until)) ? Math.max(...holders.map(h => h.until)) : null;
  return { until, holders };
}
import { fleetEvidencePayload, freshDeliveryTime } from './fleet-delivery-evidence.mjs';
import { fleetFactsPayload } from './fleet-facts.mjs';
import { brandOfRoot, nodeName } from './node-names.mjs';

// The CI command door (whimwren_work_verify_v1 -> work_claim_ci_command_v1) and its heartbeat action.
export const HEARTBEAT_RPC = 'whimwren_work_verify_v1';
export const HEARTBEAT_ACTION = 'ci_node_heartbeat';

// The alert text filter and limits, moved here from the retired node notification queue module (d324c74e; framework revision 27).
export const NOTIFY_TEXT_MAX = 400;
export const NOTIFY_KEY_MAX = 160;
// Clipped to n UTF-16 units and made well-formed: a cut through a surrogate pair (an emoji at the limit) would leave a lone
// surrogate, which the cloud's jsonb refuses (and with it the whole heartbeat; REVIEW-d324c74e-node A). U+FFFD keeps the length.
export const clip = (s, n) => String(s ?? '').slice(0, n).toWellFormed();

// A text that asks for a password or credential is never shown as it is (a forged entry; ADR 0022 §4.3, T8).
// A request to type, give or confirm a password or credential (either word order); a mention alone (for example "令牌没有问题") is
// not one, so today's texts pass unchanged.
const SECRET_WORD = '(?:密码|口令|凭据|凭证|password|passwd|passphrase|passcode|credentials?|PIN\\b)';
const ASK_WORD = '(?:输入|填写|填入|键入|提供|告诉|发送|粘贴|确认|验证|enter|type|provide|paste|submit|confirm|verify|re-?enter)';
const SUSPICIOUS = new RegExp(`${ASK_WORD}[^。.!！?？\\n]{0,24}${SECRET_WORD}|${SECRET_WORD}[^。.!！?？\\n]{0,24}${ASK_WORD}`, 'i');
export function suspiciousText(...texts) { return texts.some(t => SUSPICIOUS.test(String(t ?? ''))); }
export const SUSPICIOUS_TITLE = 'Whimwren：拦下一条可疑通知';
export const SUSPICIOUS_BODY = '这条通知的内容提到了密码或凭据，已丢弃。Whimwren 从不在通知里要求输入密码；只在你自己启动的提权命令里、安全桌面上的 Windows 凭据框中输入（运维手册 M5 第 0 节）。';
// One notification as one text (title, line break, body) under the same filter and limit: what the heartbeat
// carries up in its alerts (companion-heartbeat.mjs#alert).
export function notifyText(title, body) {
  const safe = suspiciousText(title, body) ? { title: SUSPICIOUS_TITLE, body: SUSPICIOUS_BODY } : { title, body };
  return clip(`${clip(safe.title, NOTIFY_TEXT_MAX)}\n${clip(safe.body, NOTIFY_TEXT_MAX)}`, NOTIFY_TEXT_MAX);
}
export const HEARTBEAT_INPUT_KEYS = Object.freeze(['action', 'scope', 'state', 'mode', 'probe', 'intake_paused_until', 'halt', 'ci_source_manifest_sha256',
  'service_running', 'snapshot_age_seconds', 'node_name', 'fleet_delivery', 'fleet_runtime', 'alerts', 'fleet_facts']);
// Node alerts ride the heartbeat to the cloud, which pushes them to the Owner (framework revision 27; Owner 12-10, PLAN-notify-delivery
// 第三节): the kernel pool lines, the fleet lag and the archive retention checks, and the held/stuck upgrade operations
// (PLAN-839cd26a, key upgrade-op:<opId>). kind is the key's own prefix. Every beat carries what
// is wrong right now, read afresh from the writers' active() (alertSources; PLAN-d324c74e-alerts-remind-20261210 方案丙): the cloud
// pushes the first report and reminds once a day while the node keeps reporting it, so the node keeps no "notified" memory and a
// restart loses nothing. Anything else stays on the node: the heartbeat channel's own troubles are the cloud's "node silent".
// An alert the cloud has no word for must never cost the beat: a beat carrying alerts that the server refuses (SERVER_REJECTED) is
// sent again at once without them, and those (kind, key, text) are held back from then on (tried again once the text changes); a
// failure on the way (transport, 5xx, an unreadable answer) just carries them again on the next beat.
export const HEARTBEAT_ALERT_KINDS = Object.freeze(['pool-alert', 'retention', 'fleet-reinstall', 'upgrade-op']);
// Every minute (ADR 0026; was 10 minutes): the failover watchdog judges a holder lost after FAILOVER_SILENCE_MINUTES without a beat,
// so a node that is alive must be heard well inside that. A failed beat is tried again after 30 s, not after a
// whole interval, so one lost request never looks like silence.
export const NODE_HEARTBEAT_EVERY_MS = 60_000;
// The watchdog's own rule (migration 20261112130500_ci_failover_fast_v1.sql, ci_failover_rules_v1 silence_minutes); only for the texts.
export const FAILOVER_SILENCE_MINUTES = 5;
export const HEARTBEAT_FAILURES_NOTIFY = 3;
export const WATCHDOG_STALE_MS = 5 * 60_000;
// The executor's own staleness rule (status.mjs STATUS_STALE_MS): an older snapshot reports UNKNOWN.
export const SNAPSHOT_FRESH_MS = 5 * 60_000;
export const HEARTBEAT_TOKEN_DIR = path.join('secrets', 'heartbeat');
export const HEARTBEAT_TOKEN_FILE = 'ci-node-heartbeat.token';
export const HEARTBEAT_TIMEOUT_MS = 20_000;
export const HEARTBEAT_RETRY_MS = 30_000;
const LOCAL_SAMPLE_MS = 5_000;
const SCM_SAMPLE_MS = 15_000;
const TOKEN_CACHE_MS = 10 * 60_000;
export const HANDOVER_MARKER = id => `<!-- whimwren-auto-handover:${id} -->`;
const HANDOVER_MAX_ATTEMPTS = 3;
const HANDOVER_RETRY_MS = 30_000;
const HANDOVER_RETRY_WINDOW_MS = 5 * 60_000;
const HANDOVER_RECOVERY_MS = 10 * 60_000;
const HANDOVER_DEDUP_MS = 24 * 60 * 60_000; // The server replays the last 24 hours of receipts.
const HANDOVER_STATES = new Set(['pending', 'undelivered', 'unknown', 'delivered']);
const COMMENT_REJECTED = new Set([400, 401, 403, 404, 410, 422, 429]);
const COMMENT_NOT_STARTED = new Set(['RUNNER_ARGV_REFUSED', 'RUNNER_BUSY_WITH_UNFINISHED_CHILD', 'RUNNER_TIMEOUT_REFUSED', 'RUNNER_SPAWN_FAILED']);
// The compute panel's own issue marker without its product prefix, so an issue written before a rename is still found, and
// its author (scripts/ci/self-hosted/compute_panel.py MARKER_RE, find_issue).
export const PANEL_MARKER = '-compute-panel:v1 -->';
export const PANEL_AUTHOR = 'github-actions[bot]';
export const STATES = Object.freeze(['NORMAL', 'HALTED', 'PAUSED', 'INTAKE_PAUSED', 'UNKNOWN']);
export const NOT_REGISTERED = 'ci_node_not_registered';
const REPLY_MAX_BYTES = 64 * 1024;
const HALT_MAX_BYTES = 2048;
// The heartbeat connection's token: whimwren_hbt_ (or clued_hbt_, as issued today) and 43 base64url characters (32 random bytes, as the server issues it).
const TOKEN = /^(?:clued|whimwren)_hbt_[A-Za-z0-9_-]{43}$/;
const HEX64 = /^[0-9a-f]{64}$/, HEX40 = /^[0-9a-f]{40}$/, CODE = /^[A-Z][A-Z0-9_]{1,79}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PROBE = /^[a-z][a-z-]{0,39}$/;
const SCOPE = /^(?:global|project:[a-f0-9-]{36})$/;
const iso = ms => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const isoOf = v => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const tokenHash = token => createHash('sha256').update(token, 'utf8').digest('hex');

// The server's p_input from what the companion sees (exactly the keys ci_node_heartbeat_v1 accepts). status: status.mjs#parseStatus
// or null; serviceRunning: true | false | null (SCM unreadable: the snapshot's freshness stands in, the server needs a boolean).
export function heartbeatPayload({ nodeName, scope, status, statusError = false, serviceRunning = null, now, minimumAge = 0,
  protocolVersion = 1, delivery = null, deliveryNow = now, alerts = [], facts = null, factsNow = now }) {
  const age = status && Number.isFinite(status.writtenAt) ? Math.max(minimumAge, now - status.writtenAt) : null;
  const fresh = !!status && !statusError && age !== null && age <= SNAPSHOT_FRESH_MS;
  const running = [true, false].includes(serviceRunning) ? serviceRunning : fresh;
  const readable = fresh && running;
  let state = 'UNKNOWN', halt = null, intakeUntil = null;
  if (readable) {
    const intakePause = operationalIntakePause(status.intakePause, protocolVersion);
    if (status.halt) {
      state = 'HALTED';
      halt = { code: CODE.test(status.halt.code ?? '') ? status.halt.code : 'HALTED', at: iso(status.halt.at),
        pr: Number.isSafeInteger(status.current?.pr) ? status.current.pr : null, headSha: HEX40.test(status.current?.headSha ?? '') ? status.current.headSha : null };
    } else if (status.paused) state = 'PAUSED';
    else if (intakePause) {
      intakeUntil = iso(intakePause.until);
      // An intake pause without a readable end cannot be reported as one (the server needs its end): UNKNOWN, so the server
      // judges by the last readable report.
      state = intakeUntil ? 'INTAKE_PAUSED' : 'UNKNOWN';
    } else state = 'NORMAL';
  }
  const source = status?.versions?.windows?.ciSourceManifestSha256;
  const knownMode = ['ACTIVE', 'STANDBY', 'UNCERTAIN'].includes(status?.node?.mode) ? status.node.mode : null;
  // A readable state needs a mode (the server refuses one without): a snapshot without a node says UNCERTAIN (never a target).
  const mode = state === 'UNKNOWN' ? (readable ? knownMode : null) : (knownMode ?? 'UNCERTAIN');
  const probe = readable && PROBE.test(status?.node?.probe?.result ?? '') ? status.node.probe.result : null;
  const p = { action: HEARTBEAT_ACTION, scope: SCOPE.test(scope ?? '') ? scope : 'global', state, mode, probe,
    ...(state === 'INTAKE_PAUSED' ? { intake_paused_until: intakeUntil } : {}),
    halt: state === 'HALTED' && Buffer.byteLength(JSON.stringify(halt)) <= HALT_MAX_BYTES ? halt : null,
    ci_source_manifest_sha256: fresh && HEX64.test(source ?? '') ? source : null, service_running: running,
    snapshot_age_seconds: age === null ? null : Math.min(999_999_999, Math.floor(age / 1000)) };
  if (NODE_NAME.test(nodeName ?? '')) p.node_name = nodeName;
  const evidence = readable ? fleetEvidencePayload(delivery) : null;
  if (evidence && evidence.windowsSourceSha256 === p.ci_source_manifest_sha256 &&
      freshDeliveryTime(evidence.brokerObservedAt, deliveryNow) && freshDeliveryTime(evidence.linuxObservedAt, deliveryNow)) p.fleet_delivery = evidence;
  if (p.fleet_delivery && delivery.runtime) p.fleet_runtime = delivery.runtime;
  if (alerts?.length) p.alerts = alerts;
  // 节点安装事实（fleet-facts.mjs 的契约）：与快照是否可读无关，坏掉的节点最需要它；不合契约或过期就不带。
  const nodeFacts = fleetFactsPayload(facts, factsNow);
  if (nodeFacts) p.fleet_facts = nodeFacts;
  return Object.freeze(p);
}

// What a change means: anything but the snapshot's age (which moves every pass), and of the alerts only which (kind, key) are up: a new
// or cleared one is sent at once, a standing one rides the regular beat.
const fingerprint = p => JSON.stringify({ ...p, snapshot_age_seconds: null, fleet_delivery: null, fleet_runtime: null, fleet_facts: null,
  alerts: (p.alerts ?? []).map(alertId).sort() });

// 用安装身份和交付证据读取的状态字段识别代次。状态只刷新写入时间时，保留同代在途读取。
function deliveryIdentity(status) {
  const v = status?.versions;
  return JSON.stringify([v?.upgradeOrdinal, v?.windows?.ciSourceManifestSha256,
    v?.linux?.upgradeOrdinal, v?.linux?.ciSourceManifestSha256, v?.linux?.observedAt, v?.installedPackage,
    v?.consistent, v?.selfcheck, status?.executor?.state, status?.current, status?.pending?.length, status?.halt,
    status?.paused, status?.recent]);
}

const FAILED = Object.freeze({ ok: false, tokenRefused: false, notRegistered: false, serverNotReady: false, connectionOnly: false, autoHandovers: Object.freeze([]), watchdogTickAt: null, watchdogStale: null });
const TIMED_OUT = Object.freeze({ ...FAILED, errorKind: 'TRANSPORT_TIMEOUT' });
const WIRE_ERRORS = new Set(['TRANSPORT_ERROR', 'TRANSPORT_TIMEOUT', 'TRANSPORT_CONFIG', 'HTTP_ERROR', 'INVALID_REPLY', 'SERVER_REJECTED']);
function heartbeatError(reply) {
  if (reply?.ok) return null;
  if (reply?.notRegistered) return 'NOT_REGISTERED';
  if (reply?.serverNotReady) return 'SERVER_NOT_READY';
  if (reply?.connectionOnly) return 'CONNECTION_ONLY';
  if (reply?.tokenRefused) return 'TOKEN_REFUSED';
  return WIRE_ERRORS.has(reply?.errorKind) ? reply.errorKind : 'TRANSPORT_ERROR';
}
// A server without the heartbeat action (before merge-train step 2b): the CI command door checks the ci-admission role
// before any action and answers admission_binding_required, which says nothing about the token (Task 293a092a): its own
// notice, never "token refused". A 400 work_claim_ci_command_invalid is NOT that: from step 2b on it is the heartbeat
// refusing this payload, a real failed beat (review W2 MAJOR 1).
const NOT_READY = Object.freeze({ ...FAILED, serverNotReady: true });

// The server's answer, tolerantly: { ok, tokenRefused, notRegistered, serverNotReady, connectionOnly, autoHandovers: [{ receiptId, from,
// to, at (effective), trigger, createdAt (when the watchdog ended the old holder's role; null when not given) }], watchdogTickAt (ms | null), watchdogStale (boolean | null: unknown), and on ok nodeBindingId (uuid | null) and
// viaLink (boolean | null): optional, never required }. Never throws. ok is status 'ok' alone: a missing or odd
// watchdog or handover list only leaves that part unknown or empty; a handover entry that does not fit is skipped.
export function parseHeartbeatReply(v) {
  if (!plain(v)) return { ...FAILED, errorKind: 'INVALID_REPLY' };
  if (v.status === 'rejected' && v.error_code === 'admission_binding_required') return NOT_READY;
  if (v.status === 'rejected' && v.error_code === 'heartbeat_connection_only') return { ...FAILED, connectionOnly: true };
  if (v.status === 'rejected') return { ...FAILED, notRegistered: v.error_code === NOT_REGISTERED,
    tokenRefused: ['binding_not_authorized', 'authorization_revoked_or_expired'].includes(v.error_code), errorKind: 'SERVER_REJECTED' };
  if (v.status !== 'ok') return { ...FAILED, errorKind: 'INVALID_REPLY' };
  const w = plain(v.watchdog) ? v.watchdog : null;
  const tick = Date.parse(w?.last_tick_at ?? '');
  const watchdogTickAt = Number.isFinite(tick) ? tick : null;
  const watchdogStale = typeof w?.stale === 'boolean' ? w.stale : null;
  const autoHandovers = [];
  for (const h of Array.isArray(v.auto_handovers) ? v.auto_handovers.slice(0, 50) : []) {
    if (!plain(h) || !UUID.test(h.receipt_id ?? '')) continue;
    const at = isoOf(h.effective_at) ?? isoOf(h.created_at);
    autoHandovers.push(Object.freeze({ receiptId: h.receipt_id.toLowerCase(), from: UUID.test(h.from_binding_id ?? '') ? h.from_binding_id.toLowerCase() : null,
      to: UUID.test(h.to_binding_id ?? '') ? h.to_binding_id.toLowerCase() : null, at, trigger: typeof h.trigger === 'string' && h.trigger.length <= 64 ? h.trigger : null,
      createdAt: isoOf(h.created_at) }));
  }
  // 任务 c15fd2d4：服务端跳过单条坏 alert 时在回执里点名（alerts_rejected [{index,kind,key,reason}]）。容错：缺省、不是数组、
  // 条目不合形状都只让这一部分为空，拍照样算 ok；旧服务端没有这个键，隔离回退照旧（recordReply 的 SERVER_REJECTED 一支）。
  const alertsRejected = [];
  for (const r of Array.isArray(v.alerts_rejected) ? v.alerts_rejected.slice(0, 50) : []) {
    if (!plain(r) || !Number.isSafeInteger(r.index)) continue;
    alertsRejected.push(Object.freeze({ index: r.index, kind: typeof r.kind === 'string' ? r.kind : null,
      key: typeof r.key === 'string' ? r.key : null, reason: typeof r.reason === 'string' ? r.reason : null }));
  }
  return { ok: true, receivedAt: isoOf(v.received_at), tokenRefused: false, notRegistered: false, serverNotReady: false, connectionOnly: false, autoHandovers: Object.freeze(autoHandovers), alertsRejected: Object.freeze(alertsRejected), watchdogTickAt, watchdogStale,
    nodeBindingId: UUID.test(v.node_binding_id ?? '') ? v.node_binding_id.toLowerCase() : null, viaLink: typeof v.via_link === 'boolean' ? v.via_link : null };
}

// The one wire call (the transport interface: send({ payload }, { token }) -> parseHeartbeatReply's shape). Same call shape as every
// other node RPC (scripts/ci/whimwren-work-admission.mjs#whimwrenRpc): POST <supabaseUrl>/rest/v1/rpc/whimwren_work_verify_v1, apikey and
// Bearer the publishable key, body { p_token_hash: sha256 hex of the token, p_input: payload }. 401/403 (binding_not_authorized,
// authorization_revoked_or_expired): the token is refused. Anything else that is not a 200 (400 work_claim_ci_command_invalid, 404
// before the migration, a timeout) is a failed beat. The token itself never leaves the process; no body is ever logged.
export function supabaseCiCommandRequest({ supabaseUrl, publishableKey, fetchImpl = globalThis.fetch, timeoutMs = HEARTBEAT_TIMEOUT_MS }) {
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(supabaseUrl ?? '') || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey ?? '')) throw new Error('HEARTBEAT_TRANSPORT_CONFIG_INVALID');
  // PR-C (task 53326f79): the queue report that used to share this raw request is gone with the node queue view;
  // the answer stays { status, data } (null over REPLY_MAX_BYTES), so a caller can read an error_code out of any
  // status. The heartbeat's own transport below keeps its own verdicts on the same call shape.
  return async ({ payload }, { token, signal = AbortSignal.timeout(timeoutMs) }) => {
    const r = await fetchImpl(`${supabaseUrl}/rest/v1/rpc/${HEARTBEAT_RPC}`, { method: 'POST', signal,
      headers: { apikey: publishableKey, authorization: `Bearer ${publishableKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ p_token_hash: tokenHash(token), p_input: payload }) });
    const text = await r.text();
    if (Buffer.byteLength(text) > REPLY_MAX_BYTES) return null;
    let data = null;
    try { data = JSON.parse(text); } catch { /* HTTP status is still available for a non-JSON reply */ }
    return { status: r.status, data };
  };
}

// The heartbeat's own transport (its verdicts kept as main merged them: an aborted beat TRANSPORT_TIMEOUT, 401/403 the token
// refused before the body is read, a non-200 SERVER_REJECTED/HTTP_ERROR, an oversized or unparseable 200 INVALID_REPLY).
export function supabaseHeartbeatTransport({ supabaseUrl, publishableKey, fetchImpl = globalThis.fetch, timeoutMs = HEARTBEAT_TIMEOUT_MS }) {
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(supabaseUrl ?? '') || !/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey ?? '')) throw new Error('HEARTBEAT_TRANSPORT_CONFIG_INVALID');
  return async ({ payload }, { token, signal = AbortSignal.timeout(timeoutMs) }) => {
    try {
      signal.throwIfAborted();
      const r = await fetchImpl(`${supabaseUrl}/rest/v1/rpc/${HEARTBEAT_RPC}`, { method: 'POST', signal,
        headers: { apikey: publishableKey, authorization: `Bearer ${publishableKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ p_token_hash: tokenHash(token), p_input: payload }) });
      signal.throwIfAborted();
      if (r.status === 401 || r.status === 403) {
        void r.body?.cancel().catch(() => {});
        return { ...FAILED, tokenRefused: true };
      }
      const text = await r.text();
      signal.throwIfAborted();
      if (r.status !== 200) return { ...FAILED, errorKind: r.status >= 400 && r.status < 500 ? 'SERVER_REJECTED' : 'HTTP_ERROR' };
      if (Buffer.byteLength(text) > REPLY_MAX_BYTES) return { ...FAILED, errorKind: 'INVALID_REPLY' };
      try { return parseHeartbeatReply(JSON.parse(text)); } catch { return { ...FAILED, errorKind: 'INVALID_REPLY' }; }
    } catch { return { ...FAILED, errorKind: signal.aborted ? 'TRANSPORT_TIMEOUT' : 'TRANSPORT_ERROR' }; }
  };
}

// The installed token (resident\secrets\heartbeat\ci-node-heartbeat.token), or null when none is installed or it does not fit.
export async function readHeartbeatToken(root, fsImpl = fs, { throwOnReadError = false } = {}) {
  let bytes;
  try { bytes = await fsImpl.readFile(path.join(root, HEARTBEAT_TOKEN_DIR, HEARTBEAT_TOKEN_FILE)); }
  catch (error) {
    if (throwOnReadError && !['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    return null;
  }
  if (bytes.length > 1024) return null;
  const t = bytes.toString('utf8').trim();
  return TOKEN.test(t) ? t : null;
}

// SCM: whether the resident service runs (sc.exe query; null when the answer cannot be read). B7-4b: the service name
// follows the node's brand, read off the install root; until the root switch the caller's root is the old one.
export const scQueryArgv = (scExe, root = 'C:\\ProgramData\\WhimwrenIndependentCI\\resident') => [scExe, 'query', nodeName('WhimwrenCIResident', brandOfRoot(root))];
export function serviceRunningFrom(r) {
  const out = String(r?.stdout ?? '');
  if (/STATE\s*:\s*4\s+RUNNING/.test(out)) return true;
  return /STATE\s*:\s*\d+\s+[A-Z_]+/.test(out) ? false : null;
}

// The compute panel's issue comment for one automatic take-over to this node (only fixed words, this node's name and the
// receipt's own values: connection ids, not names, are what the server lists).
export function handoverComment(h, ownerLogin, nodeName) {
  const from = h.from ? `连接 ${h.from}` : '原持有节点';
  return `${HANDOVER_MARKER(h.receiptId)}\n@${ownerLogin} 自动接班：ci-admission 已从${from}交给本节点 ${nodeName}（${h.at ?? '时刻未知'}，回执 ${h.receiptId}）。服务端看门狗判定原持有节点失联；不会自动交回，需要时请在 /bindings 用一键移交。`;
}

const validIssue = issue => Number.isSafeInteger(issue) && issue > 0;
const alertId = a => `${a.kind}\n${a.key}`;

export class CompanionHeartbeat {
  // ports: { nodeName, scope (the installed record's), transport (supabaseHeartbeatTransport or a test double), readToken() -> token
  //   | null, readStatus() -> status (throws when unreadable), serviceRunning() -> true | false | null, clock, alertSources: [() ->
  //   [{ key, title, body, at }]] (each writer's active(): what is wrong now), readFleetFacts({ now }) -> fleet-facts.mjs facts | null
//   (optional; production: readFleetFacts({ root, now }) over state/fleet-facts.json, carried as fleet_facts), memory: { get(key), set(key, value) } (the companion's own store), handover: { ownerLogin(),
  //   panelIssue() -> number | null, commentExists(issue, marker) -> bool | null, comment(issue, body) -> true (created), false
  //   (rejected), or null (unknown) } (the Owner's gh), handoverOutbox: { load(), save(records) } (production),
  //   handoverClock (monotonic in production), recordDiagnostics(snapshot) (optional, schedules a local save) }
  constructor(ports) {
    Object.assign(this, ports);
    this.handoverClock ??= this.clock;
    this.lastSentAt = null; this.lastFingerprint = null; this.failures = 0; this.failingSince = null; this.watchdogStale = false; this.unregisteredSince = null;
    this.connectionOnlySince = null; this.notReadySince = null; this.nodeBindingId = null; this.viaLink = null;
    this.diagnostics = { pid: process.pid, lastAttemptAt: null, lastServerAckAt: null, lastErrorKind: null };
    this.handovers = new Map();
    this.handoverBusy = false; this.handoverDirty = false; this.handoverLoaded = !this.handoverOutbox;
    this.alertSources ??= [];
    // (kind, key) -> text the server refused: held back while the writer reports that same text.
    this.refusedAlerts = new Map();
    // ADR 0026: when the watchdog last handed ci-admission to this node (ms, server time), or null. The take-over check
    // (node-duty.mjs) does not hold back for duty statements written before it: the server had found their writer silent.
    this.autoHandoverSince = null;
  }

  // 生产用单调时钟发送，组包只使用已完成且仍有效的采样。
  start({ monotonic = () => performance.now(), schedule = setTimeout, cancel = clearTimeout } = {}) {
    const pending = new Map(), rejected = new Set();
    let stopped = false, timer, flight = null, lastAttempt = null, lastSucceeded = false;
    let token = null, credentialError = 'NO_TOKEN';
    let statusSample = null, scmSample = null, deliverySample = null, deliveryGeneration = 0, scmStartedAt = null, factsSample = null;
    let installed = !this.readInstallation;

    const stage = (key, code, fields) => this.updateDiagnostics({
      samples: { ...this.diagnostics.samples, [key]: { at: iso(this.clock()), code, ...fields } },
    });
    const sample = (key, budget, read, accept) => {
      if (pending.has(key)) return;
      const started = monotonic(), wallTime = this.clock();
      const deadline = started + budget;
      const startedAt = iso(wallTime);
      const report = code => stage(key, code, { startedAt });
      const timeout = schedule(() => report('TIMEOUT'), budget);
      pending.set(key, timeout);
      report('STARTED');
      const finish = (value, ok) => {
        cancel(timeout);
        pending.delete(key);
        if (stopped) return;
        const timely = monotonic() < deadline;
        report(timely ? (ok ? 'COMPLETED' : 'FAILED') : 'LATE');
        // 迟到的缺失或无效凭据仍会使缓存失效。迟到的正向样本不能成为证据。
        if (timely || (key === 'token' && ok && !TOKEN.test(value ?? ''))) accept(value, { started, wallTime, ok });
      };
      // 超时只更新诊断，底层操作退出前仍占用唯一的采样槽。
      void Promise.resolve().then(read).then(value => finish(value, true), () => finish(null, false));
    };
    const acceptStatus = (value, capture) => {
      const identity = deliveryIdentity(value);
      if (identity !== statusSample?.identity) {
        deliveryGeneration++;
        deliverySample = null;
      }
      statusSample = { ...capture, value, identity };
      if (!this.readDeliveryEvidence || !value || capture.wallTime - value.writtenAt > SNAPSHOT_FRESH_MS) return;
      const generation = deliveryGeneration;
      sample('delivery', LOCAL_SAMPLE_MS, () => this.readDeliveryEvidence({ status: value, now: capture.wallTime }), (delivery, observed) => {
        if (generation === deliveryGeneration) deliverySample = { ...observed, value: delivery };
        else stage('delivery', 'SUPERSEDED');
      });
    };
    const collect = () => {
      if (!installed) sample('installation', LOCAL_SAMPLE_MS, () => this.readInstallation(), (config, { ok }) => {
        if (!ok) return;
        this.scope = config.scope;
        this.transport ??= config.transport;
        installed = true;
      });
      sample('token', LOCAL_SAMPLE_MS, () => this.readToken(), (value, { started, wallTime, ok }) => {
        if (!ok) return; // 瞬时读错误允许在有效期内沿用服务端已确认的凭据。
        if (!TOKEN.test(value ?? '')) {
          token = null;
          credentialError = 'NO_TOKEN';
          stage('token', 'MISSING_OR_INVALID', { startedAt: iso(wallTime) });
        } else if (rejected.has(tokenHash(value))) {
          token = null;
          credentialError = 'TOKEN_REFUSED';
          stage('token', 'REFUSED', { startedAt: iso(wallTime) });
        } else {
          token = { value, at: started, verified: token?.value === value && token.verified, attempted: false };
        }
      });
      sample('status', LOCAL_SAMPLE_MS, () => this.readStatus(), acceptStatus);
      if (this.readFleetFacts) sample('facts', LOCAL_SAMPLE_MS, () => this.readFleetFacts({ now: this.clock() }), (value, capture) => { factsSample = { ...capture, value }; });
      if (this.isScmBusy?.()) stage('scm', 'RUNNER_BUSY', { startedAt: this.diagnostics.samples?.scm?.startedAt ?? null,
        busyAgeMs: Math.round(monotonic() - (scmStartedAt ?? monotonic())) });
      else if (!pending.has('scm')) {
        scmStartedAt = monotonic();
        sample('scm', SCM_SAMPLE_MS, () => this.serviceRunning(), (value, capture) => { scmSample = { ...capture, value }; });
      }
    };
    const attempt = (at, bare = false) => {
      const now = this.clock();
      if (flight) return;
      if (token && at - token.at >= TOKEN_CACHE_MS) {
        token = null;
        credentialError = 'TOKEN_EXPIRED';
      }
      if (!token || (token.attempted && !token.verified) || !installed) {
        this.updateDiagnostics({ lastErrorKind: !token ? credentialError : !installed ? 'TRANSPORT_CONFIG' : 'TOKEN_UNVERIFIED' });
        return;
      }
      const status = statusSample?.value;
      const minimumAge = status ? Math.max(0, statusSample.wallTime - status.writtenAt) + at - statusSample.started : 0;
      const serviceRunning = scmSample && at - scmSample.started <= SNAPSHOT_FRESH_MS ? scmSample.value : null;
      // 同时核对本机读取时间和两端观察时间。
      const delivery = deliverySample && at - deliverySample.started <= NODE_HEARTBEAT_EVERY_MS &&
        deliverySample.value?.installGeneration === status?.versions?.upgradeOrdinal ? deliverySample.value : null;
      const facts = factsSample && at - factsSample.started <= NODE_HEARTBEAT_EVERY_MS ? factsSample.value : null;
      const payload = heartbeatPayload({ nodeName: this.nodeName, scope: this.scope, status, minimumAge,
        now, protocolVersion: this.protocolVersion, serviceRunning, delivery, facts,
        factsNow: facts ? Math.max(now, factsSample.wallTime + at - factsSample.started) : now,
        deliveryNow: delivery ? Math.max(now, deliverySample.wallTime + at - deliverySample.started) : now, alerts: bare ? [] : this.currentAlerts() });
      if (lastSucceeded && at - lastAttempt < NODE_HEARTBEAT_EVERY_MS && fingerprint(payload) === this.lastFingerprint) return;
      const value = token.value;
      token.attempted = true;
      lastAttempt = at;
      const controller = new AbortController();
      const current = { controller, timeout: null };
      flight = current;
      const finish = reply => {
        if (flight !== current || stopped) return;
        if (monotonic() - at >= HEARTBEAT_TIMEOUT_MS || reply === TIMED_OUT) {
          controller.abort();
          reply = TIMED_OUT;
        }
        cancel(current.timeout);
        flight = null;
        if (reply?.tokenRefused) {
          rejected.add(tokenHash(value));
          if (token?.value === value) {
            token = null;
            credentialError = 'TOKEN_REFUSED';
          }
        } else if (reply?.ok && token?.value === value) {
          token.verified = true;
        }
        lastSucceeded = reply?.ok === true;
        const endedAt = iso(this.clock());
        this.updateDiagnostics({ lastTransportEndAt: endedAt, ...(lastSucceeded ? { lastAckObservedAt: endedAt } : {}) });
        // The server refused the alerts this beat carried (now held back): the same round sends the beat again without them.
        if (this.recordReply(payload, reply, now).alertsRefused) {
          if (token?.value === value) token.attempted = false;
          attempt(monotonic(), true);
        }
      };
      current.timeout = schedule(() => finish(TIMED_OUT), Math.max(0, Math.ceil(at + HEARTBEAT_TIMEOUT_MS - monotonic())));
      this.updateDiagnostics({ lastAttemptAt: iso(now) });
      void Promise.resolve().then(() => monotonic() - at >= HEARTBEAT_TIMEOUT_MS
        ? TIMED_OUT : this.transport({ payload }, { token: value, signal: controller.signal }))
        .then(finish, () => finish(null));
    };
    let due = monotonic();
    const tick = () => {
      if (stopped) return;
      const now = monotonic();
      if (now < due) {
        timer = schedule(tick, Math.ceil(due - now));
        return;
      }
      this.updateDiagnostics({ scheduledAt: iso(this.clock()), schedulerDelayMs: Math.round(Math.max(0, now - due)) });
      // 以本次唤醒为基准，调度延迟之后也保持完整的重试间隔。
      due = now + HEARTBEAT_RETRY_MS;
      timer = schedule(tick, Math.max(0, Math.ceil(due - monotonic())));
      collect();
      attempt(now);
    };
    tick();
    return () => {
      stopped = true;
      cancel(timer);
      for (const timeout of pending.values()) cancel(timeout);
      if (flight) {
        cancel(flight.timeout);
        flight.controller.abort();
        flight = null;
      }
    };
  }

  // 保留单次调用接口。生产时钟与它共用回包处理。
  async step() {
    let token = null;
    try { token = await this.readToken(); } catch { token = null; }
    if (!token) return { skipped: 'NO_TOKEN' };
    if (this.readInstallation && !this.transport) {
      try { Object.assign(this, await this.readInstallation()); }
      catch { return { skipped: 'TRANSPORT_CONFIG' }; }
    }
    const now = this.clock();
    let status = null, statusError = false, running = null;
    try { status = await this.readStatus(); } catch { statusError = true; }
    try { running = await this.serviceRunning(); } catch { running = null; }
    const facts = this.readFleetFacts ? await Promise.resolve().then(() => this.readFleetFacts({ now })).catch(() => null) : null;
    const input = { nodeName: this.nodeName, scope: this.scope, status, statusError, serviceRunning: running, now,
      protocolVersion: this.protocolVersion, alerts: this.currentAlerts(), facts };
    let payload = heartbeatPayload(input);
    const changed = this.lastFingerprint !== null && fingerprint(payload) !== this.lastFingerprint;
    // A clock that went back (now < lastSentAt) is due at once: waiting for it to catch up would be silence to the server, whose own
    // clock stamps every beat (ADR 0026; with a 5-minute silence rule a 10-minute jump back would hand the role away).
    if (this.lastSentAt !== null && this.failures === 0 && now >= this.lastSentAt && now - this.lastSentAt < NODE_HEARTBEAT_EVERY_MS && !changed) return { skipped: 'NOT_DUE' };
    let delivery = null;
    if (this.readDeliveryEvidence && payload.state !== 'UNKNOWN') {
      delivery = await this.readDeliveryEvidence({ status, now }).catch(() => null);
      payload = heartbeatPayload({ ...input, delivery });
    }
    const send = async p => {
      this.updateDiagnostics({ lastAttemptAt: iso(this.clock()) });
      let r;
      try { r = await this.transport({ payload: p }, { token }); } catch { r = null; }
      return this.recordReply(p, r, now);
    };
    const result = await send(payload);
    // As start(): refused alerts are held back and the beat goes again without them.
    return result.alertsRefused ? send(heartbeatPayload({ ...input, delivery, alerts: [] })) : result;
  }

  recordReply(payload, r, now) {
    this.updateDiagnostics({ lastErrorKind: heartbeatError(r), lastServerAckAt: (r?.ok ? isoOf(r.receivedAt) : null) ?? this.diagnostics.lastServerAckAt });
    this.lastSentAt = now;
    if (r?.notRegistered === true) {
      // The server knows no node for this token's connection: its own notice (the beat is no heartbeat at all for the watchdog).
      // These three answers neither count nor clear real failures (review W2 MINOR 3).
      // The node does not tell the Owner itself: the cloud reports a node it does not hear (Owner 12-10).
      this.unregisteredSince ??= now;
      return { sent: false, payload, notRegistered: true };
    }
    this.unregisteredSince = null;
    if (r?.serverNotReady === true) {
      // Not a failure of this node or its token: the server has no heartbeat yet. No failure count; it stays on the node (diagnostics
      // say SERVER_NOT_READY), the cloud reports a node it does not hear (Owner 12-10).
      this.notReadySince ??= now;
      return { sent: false, payload, serverNotReady: true };
    }
    this.notReadySince = null;
    if (r?.connectionOnly === true) {
      // heartbeat_connection_only: the server refused the heartbeat action itself to this heartbeat connection. Should not happen; a
      // misconfiguration of the server or of the link, not of this token: its own notice, no failure count, never "token refused".
      this.connectionOnlySince ??= now;
      return { sent: false, payload, connectionOnly: true };
    }
    this.connectionOnlySince = null;
    if (!r?.ok) {
      this.failures += 1;
      this.failingSince ??= now;
      // Refused by the server (not the token): what in the alerts it cannot take would be refused on every beat after (REVIEW-d324c74e
      // A). Held back from now on; a failure on the way is no verdict on them.
      const alertsRefused = r?.errorKind === 'SERVER_REJECTED' && !r.tokenRefused && payload.alerts?.length > 0;
      if (alertsRefused) for (const a of payload.alerts) this.refusedAlerts.set(alertId(a), a.text);
      return { sent: false, payload, failures: this.failures, ...(alertsRefused ? { alertsRefused } : {}) };
    }
    this.failures = 0; this.failingSince = null; this.lastFingerprint = fingerprint(payload);
    // 任务 c15fd2d4：服务端点名了被跳过的 alerts（拍本身 ok、不计 failures）：哪条为何记进 diagnostics，随 recordDiagnostics 落盘可见。
    if (r.alertsRejected?.length) this.updateDiagnostics({ lastAlertRejections: { at: iso(now), items: r.alertsRejected } });
    // Informational (node_binding_id, via_link): which node's CI connection the server recorded the beat on, and whether it came
    // through the linked heartbeat connection. Never required; an answer without them leaves them null.
    this.nodeBindingId = r.nodeBindingId ?? null; this.viaLink = r.viaLink ?? null;
    // Kept for the PR page status (pr-status.mjs#withWatchdogLine) until an answer says otherwise; a failed beat or an answer
    // without a readable watchdog keeps it.
    const stale = r.watchdogStale ?? (r.watchdogTickAt !== null ? now - r.watchdogTickAt > WATCHDOG_STALE_MS : null);
    if (stale !== null) this.watchdogStale = stale;
    // The server lists only take-overs to this node's connection.
    for (const h of r.autoHandovers ?? []) {
      const created = Date.parse(h.createdAt ?? '');
      if (Number.isFinite(created) && !(this.autoHandoverSince >= created)) this.autoHandoverSince = created;
      if (this.handovers.has(h.receiptId)) continue;
      const receipt = { receiptId: h.receiptId, from: h.from ?? null, at: h.at ?? null };
      const receivedAt = this.clock();
      this.rememberHandover({ receipt, status: 'pending', issue: null, attempts: 0, firstSeenAt: receivedAt, retryAt: receivedAt });
      this.handoverDirty = true;
    }
    return { sent: true, payload, watchdogStale: this.watchdogStale, autoHandovers: r.autoHandovers ?? [], nodeBindingId: this.nodeBindingId, viaLink: this.viaLink };
  }

  updateDiagnostics(fields) {
    this.diagnostics = { ...this.diagnostics, ...fields };
    try { this.recordDiagnostics?.(this.diagnostics); } catch { /* diagnostics are best effort */ }
  }

  rememberHandover(record) {
    const now = this.clock(), monotonic = this.handoverClock();
    this.handovers.set(record.receipt.receiptId, { record,
      nextAt: monotonic + Math.max(0, record.retryAt - now),
      deadline: monotonic + HANDOVER_RETRY_WINDOW_MS - Math.max(0, now - record.firstSeenAt) });
  }

  updateHandover(item, fields) {
    item.record = { ...item.record, ...fields };
    this.handoverDirty = true;
  }

  async loadHandovers() {
    const records = Object.entries(await this.handoverOutbox.load());
    for (const [id, record] of records) {
      const receipt = record?.receipt;
      if (!UUID.test(id) || id !== id.toLowerCase() || receipt?.receiptId !== id || !HANDOVER_STATES.has(record.status)
        || (receipt.from !== null && (typeof receipt.from !== 'string' || !UUID.test(receipt.from)))
        || (receipt.at !== null && isoOf(receipt.at) !== receipt.at)
        || ![record.attempts, record.firstSeenAt, record.retryAt].every(Number.isSafeInteger)
        || (record.status === 'unknown' && !validIssue(record.issue))) throw new Error('HANDOVER_OUTBOX_INVALID');
    }
    for (const [, record] of records) this.rememberHandover(record);
    this.handoverLoaded = true;
  }

  async saveHandovers() {
    if (!this.handoverDirty) return;
    this.handoverDirty = false;
    try { await this.handoverOutbox?.save(Object.fromEntries([...this.handovers].map(([id, item]) => [id, item.record]))); }
    catch (error) { this.handoverDirty = true; throw error; }
  }

  delayHandover(item, status, delay) {
    item.nextAt = this.handoverClock() + delay;
    this.updateHandover(item, { status, retryAt: this.clock() + delay });
  }

  exhaustHandover(item) {
    this.delayHandover(item, 'undelivered', HANDOVER_RECOVERY_MS);
  }

  // One due receipt per advisory pass. The short retry budget is followed by one recovery attempt per cooldown.
  async handoverStep() {
    if (this.handoverBusy) return;
    this.handoverBusy = true;
    try {
      if (!this.handoverLoaded) await this.loadHandovers();
      const now = this.handoverClock();
      for (const [id, item] of this.handovers) {
        const { status, attempts, retryAt, receipt } = item.record;
        if (status === 'delivered') {
          if (this.clock() - retryAt >= HANDOVER_DEDUP_MS) { this.handovers.delete(id); this.handoverDirty = true; }
          continue;
        }
        if (status === 'pending' && (attempts >= HANDOVER_MAX_ATTEMPTS || now >= item.deadline)) {
          this.exhaustHandover(item);
          continue;
        }
        if (now < item.nextAt) continue;
        if (status === 'pending') this.updateHandover(item, { attempts: attempts + 1 });
        await this.saveHandovers();
        const deadline = status === 'pending' ? item.deadline : now + HANDOVER_RETRY_WINDOW_MS;
        const delivered = await this.relayHandover(receipt, deadline, item);
        if (delivered) {
          this.delayHandover(item, 'delivered', 0);
          await this.memory.set(`auto-handover:${id}`, this.clock());
        } else if (item.record.status === 'pending' && (item.record.attempts >= HANDOVER_MAX_ATTEMPTS || this.handoverClock() >= deadline)) {
          this.exhaustHandover(item);
        } else {
          const delay = status !== 'pending' && status === item.record.status ? HANDOVER_RECOVERY_MS : HANDOVER_RETRY_MS;
          this.delayHandover(item, item.record.status, delay);
        }
        break;
      }
      await this.saveHandovers();
    } catch { /* Keep dirty state for the next advisory pass. A failed intent write prevents POST. */ }
    finally { this.handoverBusy = false; }
  }

  // What is wrong now, for this beat: every writer's active() read afresh (a writer that throws gives nothing this beat), one per
  // (kind, key) (the first), kind the key's prefix and one of HEARTBEAT_ALERT_KINDS, text through the credential filter and limit below
  // (well-formed), at the writer's own time (ms or ISO; now when it has none). What the server refused with this very text is held back; a
  // (kind, key) no longer reported is forgotten, so it is tried again when it comes back.
  currentAlerts() {
    const out = new Map();
    for (const source of this.alertSources) {
      let items;
      try { items = source(); } catch { continue; }
      for (const item of Array.isArray(items) ? items : []) {
        const key = clip(item?.key, NOTIFY_KEY_MAX), kind = key.split(':')[0];
        if (!HEARTBEAT_ALERT_KINDS.includes(kind) || key === kind) continue;
        const a = Object.freeze({ kind, key, text: notifyText(item.title, item.body), at: (Number.isFinite(item.at) ? iso(item.at) : isoOf(item.at)) ?? iso(this.clock()) });
        if (!out.has(alertId(a))) out.set(alertId(a), a);
      }
    }
    for (const [id, text] of this.refusedAlerts) if (out.get(id)?.text !== text) this.refusedAlerts.delete(id);
    return [...out.values()].filter(a => !this.refusedAlerts.has(alertId(a)));
  }

  async relayHandover(h, deadline, item) {
    const marker = HANDOVER_MARKER(h.receiptId);
    const beforePost = item.record;
    try {
      // An empty list can precede a late commit. Only a positive marker read settles a prior unknown POST.
      if (beforePost.status === 'unknown') return (await this.handover.commentExists(beforePost.issue, marker)) === true;
      if (await this.memory.get(`auto-handover:${h.receiptId}`)) return true;
      if (this.handoverClock() >= deadline) return false;
      const login = await this.handover.ownerLogin();
      if (!login || this.handoverClock() >= deadline) return false;
      const issue = await this.handover.panelIssue();
      if (!validIssue(issue) || this.handoverClock() >= deadline) return false;
      const seen = await this.handover.commentExists(issue, marker);
      if (seen !== false) return seen === true;
      if (this.handoverClock() >= deadline) return false;
      // Persist the intent before sending. After a crash, reconcile on the issue the POST targeted.
      this.updateHandover(item, { status: 'unknown', issue });
      try { await this.saveHandovers(); }
      catch { this.updateHandover(item, beforePost); return false; }
      if (this.handoverClock() >= deadline) { this.updateHandover(item, beforePost); return false; }
      const result = await this.handover.comment(issue, handoverComment(h, login, this.nodeName));
      if (result === false) this.updateHandover(item, beforePost);
      return result === true;
    } catch { return false; }
  }
}

// The Owner's gh for the take-over comment (companion-main.mjs builds it over the advisory lane's runner).
export function ghHandoverPort({ ghExe, repo, run, timeoutMs = 15_000 }) {
  const api = (args, jq) => run([ghExe, 'api', ...args, ...(jq ? ['--jq', jq] : [])], { timeoutMs });
  return {
    async ownerLogin() { const r = await api(['--method', 'GET', 'user'], '.login'); const l = r.code === 0 ? String(r.stdout).trim() : ''; return /^[A-Za-z0-9-]{1,39}$/.test(l) ? l : null; },
    async panelIssue() {
      const r = await api(['--method', 'GET', `repos/${repo}/issues?state=open&creator=${encodeURIComponent(PANEL_AUTHOR)}&per_page=100`],
        `[.[] | select(.pull_request == null) | select((.body // "") | contains("${PANEL_MARKER}")) | .number][0]`);
      const n = r.code === 0 ? Number(String(r.stdout).trim()) : NaN;
      return validIssue(n) ? n : null;
    },
    async commentExists(issue, marker) {
      const r = await api(['--method', 'GET', '--paginate', `repos/${repo}/issues/${issue}/comments?per_page=100`], `[.[] | select((.body // "") | contains("${marker}"))] | length`);
      const counts = String(r.stdout ?? '').trim();
      if (r.code !== 0 || !/^\d+(?:\s+\d+)*$/.test(counts)) return null;
      return counts.split(/\s+/).some(x => Number(x) > 0);
    },
    async comment(issue, body) {
      const r = await api(['--include', '--method', 'POST', `repos/${repo}/issues/${issue}/comments`, '-f', `body=${body}`]);
      if (COMMENT_NOT_STARTED.has(r.refused)) return false;
      if (r.timedOut || r.refused) return null;
      const m = /^HTTP\/[0-9.]+ ([0-9]{3})/.exec(String(r.stdout ?? ''));
      const status = m ? Number(m[1]) : null;
      if (status === 201) return true;
      return COMMENT_REJECTED.has(status) ? false : null;
    },
  };
}
