import { HEX40, digest } from './canonical.mjs';
// PR-A (task 53326f79, plan S8 癸′-2 2.1): node-duty.mjs and pr-status.mjs went with the old road. The node runs no batches any more, so
// this module only ever reports the empty queue view the server's fleet_idle_v1 reads; its shape is kept exactly as it was.
import { STATUS_STALE_MS } from './status.mjs';

const MINUTE_MS = 60_000;
export const NO_PROGRESS_MS = 15 * MINUTE_MS;
export const TRAIN_STALE_MS = 25 * MINUTE_MS;
export const PAUSE_ESCALATION_MS = 30 * MINUTE_MS;
const STAGE_WITHOUT_STATS_MS = 45 * MINUTE_MS;
const KEEPALIVE_MS = 10 * MINUTE_MS;
const UNAVAILABLE_MS = 60 * MINUTE_MS;
const LIVE = new Set(['QUEUED', 'PARKED', 'WAITING', 'BACKOFF']);
const TRANSIENT = new Set(['PAUSED', 'INTAKE_PAUSED', 'EXECUTOR_STARTING', 'BREAKER_OPEN', 'NODE_ROLE_UNCERTAIN']);
const UNSUPPORTED = new Set(['heartbeat_connection_only', 'work_claim_action_invalid', 'work_claim_ci_command_invalid', 'unknown_action']);
const MAX_VIEW_BYTES = 32 * 1024;
const MAX_ROWS = 30;
const ALERTS_MAX = 10;
const MAX_TEXT_LENGTH = 200;
const SCOPE = /^(?:global|project:[a-f0-9-]{36})$/;

const liveRows = status => (status?.pending ?? []).filter(row => LIVE.has(row.state));
const unqueuedPulls = (status, pulls) => pulls.filter(pull => pull.eligible === true && pull.draft !== true
  && Number.isSafeInteger(pull.pr) && pull.pr > 0 && HEX40.test(pull.headSha ?? '') && !ownAny(status, pull));

// Queue rows are in the executor's queue order, with an explicit runnable position where one is known.
export function queueFront(status) {
  const rows = liveRows(status);
  return rows.find(row => row.position === 1) ?? rows[0] ?? status?.current ?? null;
}

// The queue rows are always empty now: the slimmed resident opens no batch and takes no trigger (PR-A). One end for the whole
// stall detector: a node that runs nothing has nothing to report as stalled.
export function queueStall() { return null; }

// status is the bounded, parsed status.json view. Rebuild each object so new board fields are private by default.
// PR-A (plan S8 癸′-2 2.1): the node runs no batch, so every queue field is the empty one; the shape stays as the server reads it
// (fleet_idle_v1 reads executor.state IDLE, current null, pending []).
export function queueReport({ status } = {}) {
  const view = {
    contract: 'clued.merge-queue-node-view/1',
    node: { name: status?.node?.name ?? null, mode: 'STANDBY', source: status?.node?.source ?? null, generation: null,
      consistent: status?.versions?.consistent ?? null, upgrade: null, selfcheck: null },
    executor: status?.executor ? { state: status.executor.state, reason: status.executor.reason ?? null, since: status.executor.since ?? null } : null,
    halt: null,
    paused: status?.paused === true,
    intakePause: status?.intakePause ? { until: status.intakePause.until ?? null,
      holders: (status.intakePause.holders ?? []).map(({ holder, since, until }) => ({ holder, since, until })) } : null,
    breaker: null,
    queueHold: null,
    current: null,
    pending: [],
    unqueued: [],
    train: { enabled: null, last: null },
    alerts: [],
    stall: null,
  };
  if (Buffer.byteLength(JSON.stringify(view), 'utf8') > MAX_VIEW_BYTES) throw new Error('QUEUE_REPORT_TOO_LARGE');
  return view;
}

// A new minute by itself is no change to what is holding the queue (the reporter's keepalive key).
export const stableStallText = text => String(text ?? '').replace(/已 \d+ 分钟/g, '已若干分钟');

export class QueueReporter {
  constructor({ scope, nodeName, transport, readToken, clock = Date.now }) {
    this.scope = SCOPE.test(scope ?? '') ? scope : 'global';
    this.nodeName = nodeName;
    this.transport = transport;
    this.readToken = readToken;
    this.clock = clock;
    this.last = null;
    this.unavailableUntil = 0;
  }

  async step({ status, pulls = [] }) {
    const now = this.clock();
    if (now < this.unavailableUntil) return false;
    try {
      const view = queueReport({ status, pulls, now });
      view.node.name ??= this.nodeName ?? null;
      const key = digest(view.stall ? { ...view, stall: { ...view.stall, text: stableStallText(view.stall.text) } } : view);
      const same = key === this.last?.key;
      if (same && now - this.last.at < KEEPALIVE_MS) return false;
      const token = await this.readToken();
      if (!token) return false;
      // The server computes its own digest. Repeat the successful view verbatim for a keepalive.
      const sent = same ? this.last.view : view;
      const reply = await this.transport({ payload: { action: 'ci_queue_report', scope: this.scope, view: sent } }, { token });
      if (UNSUPPORTED.has(reply?.data?.error_code) || UNSUPPORTED.has(reply?.data?.message)) {
        this.unavailableUntil = this.clock() + UNAVAILABLE_MS;
      }
      if (reply?.status !== 200 || reply.data?.status !== 'ok') return false;
      this.last = { key, view: sent, at: this.clock() };
      return true;
    } catch { return false; }
  }
}
