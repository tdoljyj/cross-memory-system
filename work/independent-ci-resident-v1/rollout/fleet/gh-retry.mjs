// The one place the fleet delivery path keeps its gh retry limits and its dispatch (task ff0d17f6;
// PLAN-delivery-workflow-gh-transient-20261205 §4.2, §4.3; PLAN-9a53e7c8 §3.1). One executor, runRetried, takes every gh and git
// call of the publish path; the waits are google-resumable-media's RetryStrategy defaults (1 s, x2, no single wait over 64 s, full
// jitter, 600 s of accumulated waiting and no per-call attempt cap). release-migration-workflow.mjs's readinessMs (60 s) and
// pollMs (5 s) and delivery-workflow.mjs's 2 s status poll stay as they were. publish.mjs imports delivery-workflow.mjs, so the
// shared constants live here and both import this file: this file imports neither.
import { spawn } from 'node:child_process';
import { setTimeout as sleepFor } from 'node:timers/promises';
export const RETRY_INITIAL_MS = 1_000;
export const RETRY_MULTIPLIER = 2;
export const RETRY_MAX_SLEEP_MS = 64_000;
export const RETRY_MAX_CUMULATIVE_MS = 600_000;
export const THROTTLE_MIN_MS = 60_000;
export const DISPATCH_READY_MS = 60_000;
export const DISPATCH_POLL_MS = 5_000;
export const STATUS_POLL_MS = 2_000;

const RUN_ID = /^[1-9][0-9]{0,15}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isRunId = value => typeof value === 'string' && RUN_ID.test(value);
export const isDispatchKey = value => typeof value === 'string' && UUID.test(value);

// An explicit refusal: the same request will answer the same way again. 403 counts only when its wording is not the rate
// limiter's (§4.1 "403 (not rate-limit wording)"): a throttled 403 is the same "this read failed" as any other, so the
// caller retries it. 404 only counts after the readiness window a just-dispatched run may need
// (release-migration-workflow.mjs's readinessMs); everything else is "this read failed".
const THROTTLED = /rate.?limit|abuse/i;
export function refusedNow(stderr, { ready = true } = {}) {
  const status = Number(/(?:^|[^0-9])HTTP(?:\/[\d.]+)?\s+([1-5]\d{2})\b/i.exec(stderr ?? '')?.[1]);
  if (status === 401 || status === 422) return true;
  if (status === 403) return !THROTTLED.test(stderr ?? '');
  return status === 404 && ready;
}

// ---- runRetried: the one executor of every gh and git call on the publish path (PLAN-9a53e7c8 §3.1) ----
// What a failed attempt means: 'refusal' (the same request answers the same way: 401, 422, a 403 that is not the rate limiter's,
// 404 once the caller's readiness window has passed, every other 4xx but 408/429, and release not found / already_exists, which the
// caller reads as its own answer), 'transient' (5xx, 408, the network's own wording for a connection that died: r1's TLS handshake
// timeout, r2's unexpected EOF, r3's unexpected EOF, and a call that ran into its own timeout), 'throttle' (429 and the rate
// limiter's 403: at least 60 s, then the same exponential growth), or 'unknown' (an exit this file cannot place: V9 says stop).
const TRANSIENT = /unexpected EOF|(?:^|[^A-Za-z])EOF(?:[^A-Za-z]|$)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ECONNABORTED|EPIPE|connection reset|connection refused|connection (?:was forcibly |abruptly )?closed|forcibly closed|TLS handshake timeout|TLS connect error|error connecting to|i\/o timeout|timed out|time[ -]?out|socket hang up/i;
const AN_ANSWER = /release not found|already_exists/i;
// 限流时 GitHub 自己的 Retry-After（PLAN-9a53e7c8 §3.1 第 71 行）：失败输出（stderr 与 stdout）里 `Retry-After: <秒数>`，大小写不敏感；
// 只认整数秒，认不出按没有处理（不新增报错），由调用方照旧至少等 60 s。
const RETRY_AFTER = /retry-after\s*:\s*([0-9]+)/i;
export function retryAfterSeconds(...texts) {
  for (const text of texts) {
    const m = RETRY_AFTER.exec(String(text ?? ''));
    if (!m) continue;
    const seconds = Number(m[1]);
    if (Number.isSafeInteger(seconds)) return seconds;
  }
  return null;
}
export const COMMAND_TIMED_OUT = 'GitHub command timed out';
export function classifyFailure(stderr, { ready = true, timedOut = false } = {}) {
  const text = String(stderr ?? '');
  const status = Number(/(?:^|[^0-9])HTTP(?:\/[\d.]+)?\s+([1-5]\d{2})\b/i.exec(text)?.[1]
    ?? text.match(/\b(5\d{2}) (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i)?.[1]);
  const known = Number.isInteger(status);
  const at = known ? status : null;
  if (timedOut) return { kind: 'transient', status: at, why: 'its own timeout' };
  if (AN_ANSWER.test(text)) return { kind: 'refusal', status: at, why: 'an answer for the caller' };
  if (at === 429) return { kind: 'throttle', status: at };
  if (THROTTLED.test(text) && (!known || at === 403 || at === 429)) return { kind: 'throttle', status: at };
  if (at === 401 || at === 422 || at === 403) return { kind: 'refusal', status: at };
  if (at === 404) return { kind: ready ? 'refusal' : 'transient', status: at };
  if (at === 408 || at >= 500) return { kind: 'transient', status: at };
  if (at >= 400) return { kind: 'refusal', status: at };
  if (TRANSIENT.test(text)) return { kind: 'transient', status: at };
  return { kind: 'unknown', status: at, why: 'not a refusal this file can place' };
}

// One attempt. A test's in-process runner is called with the arguments alone; anything else is spawned as `command` + `args` with
// stdout buffered, or appended to `sink` as it arrives (a download: the bytes stay out of a string).
function attemptOnce({ command, args, run, env, timeout, sink }) {
  const startedAt = Date.now();
  const argv = typeof args === 'function' ? args() : args;
  const done = r => ({ ...r, startedAt, seconds: (Date.now() - startedAt) / 1000 });
  if (typeof run === 'function') {
    return Promise.resolve(run(argv, timeout)).then(async r => {
      r ??= {};
      const bytes = Buffer.isBuffer(r.stdoutBytes) ? r.stdoutBytes : Buffer.isBuffer(r.stdout) ? r.stdout
        : Buffer.from(String(r.stdout ?? ''), 'utf8');
      if (sink && bytes.length) await sink(bytes);
      return done({ status: r.status ?? (r.timedOut ? null : 0), stdout: sink ? '' : String(r.stdout ?? ''),
        stdoutBytes: sink ? Buffer.alloc(0) : bytes, stderr: String(r.timedOut ? COMMAND_TIMED_OUT : r.stderr ?? '').trim().slice(-300),
        timedOut: Boolean(r.timedOut) });
    });
  }
  return new Promise(resolve => {
    const child = spawn(command[0], [...command.slice(1), ...argv], { env: env ?? process.env, windowsHide: true });
    const out = [];
    let stderr = '', timedOut = false, settled = false, writing = Promise.resolve(), sinkError = null;
    const timer = Number.isFinite(timeout) && timeout > 0
      ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout) : null;
    if (timer) timer.unref?.();
    // a download's bytes land in order, one write after another: a second write to the same file before the first is done is not safe
    // (Node, filehandle.write), and bytes out of order are not this asset. The pipe waits while a write is under way.
    child.stdout.on('data', chunk => {
      if (!sink) { out.push(chunk); return; }
      child.stdout.pause();
      writing = writing.then(() => (sinkError ? undefined : sink(chunk))).catch(error => { sinkError ??= error; })
        .then(() => child.stdout.resume());
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4096); });
    const settle = (status, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // the answer waits for the last write: the caller counts the bytes held and closes the file right after; a write that failed is a failure
      writing.then(() => {
        const bytes = Buffer.concat(out);
        const failed = error ?? sinkError;
        resolve(done({ status: sinkError ? null : status, stdout: bytes.toString('utf8'), stdoutBytes: bytes,
          stderr: String(timedOut ? COMMAND_TIMED_OUT : failed ? failed.message : stderr).trim().slice(-300), timedOut }));
      });
    };
    child.on('error', error => settle(null, error));
    child.on('close', code => settle(code, null));
  });
}

// One gh or git call, retried while the failure is one that may pass (PLAN §3.1). `reconcile` reads a write back before it is sent
// again: true means it already took effect. `progressed` (a download) returns the bytes on disk; new bytes clear both the failing
// streak and the accumulated waiting. `remaining` is the caller's own deadline (seal's budget, preflight's window). Every failed
// attempt writes one JSON line to stderr so a log says what happened without a rerun.
export async function runRetried({ command = null, args = [], run = null, env = null, timeout, step = null,
  sleep = null, random = Math.random, remaining = null, attempts = Infinity, reconcile = null, sink = null, progressed = null,
  ready = true }) {
  const pause = sleep ?? (ms => sleepFor(ms));
  let waited = 0, attempt = 0, result = null, verdict = null;
  const note = wait => console.error(JSON.stringify({ step: step ?? null,
    command: (typeof args === 'function' ? args() : args).slice(0, 2).join(' ') || command?.join(' ') || null,
    attempt, seconds: result.seconds, kind: verdict.kind, status: verdict.status ?? null,
    stderr: String(result.stderr ?? '').slice(-300), waitMs: wait }));
  for (;;) {
    attempt += 1;
    if (attempt > attempts) break;
    const left = remaining === null ? Infinity : remaining();
    if (left !== null && left !== undefined && left < 1) {
      result ??= { status: null, stdout: '', stdoutBytes: Buffer.alloc(0), stderr: COMMAND_TIMED_OUT, timedOut: true, seconds: 0 };
      verdict ??= { kind: 'transient', status: null, why: 'the caller ran out of time' };
      break;
    }
    const before = progressed ? progressed() : null;
    result = await attemptOnce({ command, args, run, env, sink,
      timeout: Number.isFinite(left) && left < (timeout ?? Infinity) ? Math.max(1, left) : timeout });
    result.attempt = attempt;
    if (result.status === 0) return { ...result, attempts: attempt, classification: { kind: 'ok' } };
    verdict = classifyFailure(result.stderr, { ready, timedOut: result.timedOut });
    // 下载每有新字节：连续失败计数与累计等待清零（§3.1）
    if (before !== null && progressed() > before) { waited = 0; attempt = 0; }
    // 停下的这次失败也留一行（任务 9a53e7c8）：不重试的拒绝同样要在日志里看得到，waitMs 为 null
    if (verdict.kind === 'refusal' || verdict.kind === 'unknown') { note(null); break; }
    if (reconcile && await reconcile()) {
      return { status: 0, stdout: '', stdoutBytes: Buffer.alloc(0), stderr: '', attempts: attempt, reconciled: true, classification: verdict };
    }
    // the caller's own count of attempts is used up: no wait after the last one, the failure goes back as it is to the caller, whose own
    // retries or codes take it from there
    if (attempt >= attempts) break;
    if (waited >= RETRY_MAX_CUMULATIVE_MS) break;
    const cap = Math.min(RETRY_MAX_SLEEP_MS, RETRY_INITIAL_MS * RETRY_MULTIPLIER ** Math.min(attempt - 1, 16));
    // 限流：GitHub 给了 Retry-After 就照它等（不再套 60 s 下限，也不抖动）；没给才 max(cap, 60 s) 起抖（§3.1）
    const told = verdict.kind === 'throttle' ? retryAfterSeconds(result.stderr, result.stdout) : null;
    const base = verdict.kind === 'throttle' ? Math.max(cap, THROTTLE_MIN_MS) : cap;
    let wait = told === null ? Math.floor((Number(random()) || 0) * base) : told * 1000;
    if (wait < 1) wait = 1;
    if (waited + wait > RETRY_MAX_CUMULATIVE_MS) wait = RETRY_MAX_CUMULATIVE_MS - waited;
    if (wait < 1) break;
    // 调用方的截止先到就不睡过它（§3.1 “先到者为准”）：最后一次失败原样交回调用方，由调用方判码；否则会先睡过截止再抛。
    if (remaining !== null) {
      const leftNow = remaining();
      if (leftNow !== null && leftNow !== undefined && leftNow <= wait) break;
    }
    note(wait);
    await pause(wait);
    waited += wait;
  }
  return { ...(result ?? { status: null, stdout: '', stdoutBytes: Buffer.alloc(0), stderr: COMMAND_TIMED_OUT }), attempts: attempt,
    ...(verdict ? { classification: verdict } : {}) };
}

// One refusal code carrying what the next reader needs (§4.4): the step, the exit code, the stderr tail gh already
// truncated to 300 characters, how many attempts were made, the run key and the run id when one is known.
export function workflowUnavailable({ step, stderr = '', exit = null, attempts = 1, key = null, runId = null }) {
  return Object.assign(new Error('FLEET_DELIVERY_WORKFLOW_UNAVAILABLE'), { detail: {
    step, exit, stderr: String(stderr ?? '').slice(-300), attempts,
    ...(key ? { key } : {}), ...(runId ? { runId } : {}) } });
}

// The run a dispatch with this key created, if GitHub lists it: the earliest one first (the concurrency group ran it
// first). A list that cannot be read after the retry budget is "not found"; the caller decides what that means.
export async function findRunByKey({ runGh, repository, workflow, key, sleep = null, random = null }) {
  const listed = await runRetried({ args: ['api', `repos/${repository}/actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&per_page=100`,
    '--hostname', 'github.com'], run: runGh, step: 'find-run', ...(sleep ? { sleep } : {}), ...(random ? { random } : {}) });
  if (listed?.status !== 0) return null;
  let body;
  try { body = JSON.parse(listed.stdout); } catch { return null; }
  const title = `fleet-accept-${key}`;
  const found = (Array.isArray(body?.workflow_runs) ? body.workflow_runs : [])
    .filter(run => run?.display_title === title && isRunId(String(run?.id ?? '')))
    .sort((a, b) => Number(a.id) - Number(b.id));
  return found.length ? String(found[0].id) : null;
}

// Dispatch one release run with a key in its run-name (§4.2). A zero exit with this repository's run URL is the
// answer; a non-zero exit or a reply without a usable URL is "unknown", so the run is looked up by key for readyMs
// before the same key dispatches again (PLAN-9a53e7c8 §3.2: the lookup is this write's read-back). An explicit
// refusal, or an exit this file cannot place (V9), is thrown at once, never looked up or re-dispatched. The waits are
// runRetried's budget, not an attempt count. Returns { runId, key, attempts, at }.
export async function dispatchReleaseRun({ runGh, sleep, random = null, signal, now = Date.now, repository, workflow, key, fields,
  readyMs = DISPATCH_READY_MS, pollMs = DISPATCH_POLL_MS, requireUrl = true }) {
  if (!isDispatchKey(key)) throw new Error('FLEET_DELIVERY_WORKFLOW_RUN_UNKNOWN');
  let last = null, waited = 0, attempt = 0;
  for (;;) {
    signal?.throwIfAborted();
    attempt += 1;
    const at = now();
    const result = await runRetried({ args: ['workflow', 'run', workflow, '--repo', repository, '--ref', 'main', ...fields,
      '-f', 'fleet_dispatch_key=' + key], run: runGh, step: 'dispatch', attempts: 1,
      ...(sleep ? { sleep } : {}), ...(random ? { random } : {}) });
    if (result?.status === 0) {
      const match = /https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/([1-9][0-9]*)\s*$/.exec(result.stdout ?? '');
      if (match?.[1] === repository) return { runId: match[2], key, attempts: attempt, at };
      // gh exited 0: the run was queued and gh printed no run URL. The door path reads the door anyway (nothing there needs the
      // id), so it keeps the old "queued, id unknown" answer instead of looking a run up that this call cannot even name.
      if (!requireUrl) return { runId: null, key, attempts: attempt, at };
    } else if (result?.classification?.kind === 'refusal' || result?.classification?.kind === 'unknown') {
      throw workflowUnavailable({ step: 'dispatch', stderr: result?.stderr, exit: result?.status ?? null, attempts: attempt, key });
    }
    last = result;
    // 结果不明：按键查回。查到就认领这个运行，不重派；查不到才判定没建。
    for (let waitedFor = 0; ; waitedFor += pollMs) {
      signal?.throwIfAborted();
      const runId = await findRunByKey({ runGh, repository, workflow, key, ...(sleep ? { sleep } : {}), ...(random ? { random } : {}) });
      if (runId) return { runId, key, attempts: attempt, at };
      if (waitedFor + pollMs > readyMs) break;
      await sleep(pollMs);
    }
    const cap = Math.min(RETRY_MAX_SLEEP_MS, RETRY_INITIAL_MS * RETRY_MULTIPLIER ** Math.min(attempt - 1, 16));
    let wait = Math.floor((Number((random ?? Math.random)()) || 0) * cap);
    if (wait < 1) wait = 1;
    if (waited >= RETRY_MAX_CUMULATIVE_MS || waited + wait > RETRY_MAX_CUMULATIVE_MS) break;
    await sleep(wait);
    waited += wait;
  }
  throw workflowUnavailable({ step: 'dispatch', stderr: last?.stderr, exit: last?.status ?? null, attempts: attempt, key });
}
