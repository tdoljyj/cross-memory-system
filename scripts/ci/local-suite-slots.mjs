import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { QUEUE_REPORT_MS, YIELD_TIMEOUT_MS, describeCapacityGap, suiteCapacityGaps } from './local-suite-capacity.mjs';
import { groupExists } from './local-suite-slot-guard.mjs';
import { deferTestSignalExit } from './test-env.mjs';

const SLOT_LIMIT = 2;
const WAIT_MS = 20 * 60_000;
const HOLD_MS = 20 * 60_000;
const POLL_MS = 1_000;
const PROBE_MS = 5_000;
const PROBE_TIMEOUT_MS = 5_000;
const WINDOWS_GUARD_TIMEOUT_MS = 30_000; // Windows service startup default.
const REQUEST = /^(?:clued|whimwren)-local-suite-v1-(\d+)-([a-f\d]+)-[a-f\d-]{36}$/;
// A targeted run's ticket name ends in -targeted (no suite id does: local-suite-slots.test.mjs); an older ticket has no suffix and is a whole-suite one.
const TICKET = /^ticket-(\d+)-([a-z][a-z\d-]*?)(-targeted)?$/;
const NEED = /^need-(\d+)$/;
const GROUP = /^group-([1-9]\d{0,9})$/;
const WINDOWS = process.platform === 'win32';
const WORKER = fileURLToPath(new URL('./local-suite-slot-guard.mjs', import.meta.url));
const JOB_SCRIPT = fileURLToPath(new URL('./local-suite-slot-job.ps1', import.meta.url));
const HOST_PS = ['-NoProfile', '-NonInteractive'];
const JOB_ARGS = [...HOST_PS, '-ExecutionPolicy', 'Bypass', '-File', JOB_SCRIPT];
export const LOCAL_INTERRUPTED_EXIT = 130;
// queueSuite's result when its guard stopped the suite for exceeding its need
// while host memory was short; withLocalSuiteSlot queues it again.
const PREEMPTED = Symbol('preempted');

// The suite's whole output goes to one log file, named by the unique request (the directory is the one the entry's other logs
// use: RUNNER_TEMP, else the temp directory). The terminal gets only the failing lines and the file's path: the summary is the
// display for a human at a local terminal. A CI job (GITHUB_ACTIONS) pipes the output through as it was before — the job's log
// IS the output — and so does any programmatic caller that explicitly asks for the whole output
// (WHIMWREN_LOCAL_SUITE_FULL_OUTPUT=1, old name CLUED_LOCAL_SUITE_FULL_OUTPUT as fallback; e.g. the fleet's nested replay,
// which reads the ℹ summaries and the failing block).
const FAILURE_LINE = /^\s*(?:not ok\b|✖|LOCAL_SUITE_|local suite guard:)/;
// A line starting with `::` is an Actions annotation (the entry prints ::error/::notice/::group with it): even on the local
// path, where only the failing lines are shown, it is passed through.
const ACTION_LINE = /^\s*::/;
// Whimwren 改名 B4: the guard's context under both names; local-suite-slot-guard.mjs and local-suite-slot-job.ps1 read
// WHIMWREN_LOCAL_SUITE_GUARD first and the old CLUED_LOCAL_SUITE_GUARD as fallback.
export const guardEnv = (context) => {
  const value = JSON.stringify(context);
  return { WHIMWREN_LOCAL_SUITE_GUARD: value, CLUED_LOCAL_SUITE_GUARD: value };
};
function teeSuiteOutput(child, suite, requestPath, env) {
  if (process.env.GITHUB_ACTIONS === 'true'
    || (process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT || process.env.CLUED_LOCAL_SUITE_FULL_OUTPUT) === '1') {
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    return () => {};
  }
  const file = path.join(env?.RUNNER_TEMP || os.tmpdir(), `${suite}-local-${path.basename(requestPath)}.log`);
  let fd;
  try {
    fd = openSync(file, 'a');
  } catch {
    // A log the disk will not open must not stand between the suite and its verdict: forward as before.
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    return () => {};
  }
  const decoder = new StringDecoder('utf8');
  let text = '';
  let pending = '';
  let writable = true;
  let reported = false;
  const keep = (chunk) => {
    if (writable) {
      try {
        writeSync(fd, chunk);
      } catch {
        writable = false; // A failed write stops the file only; the output still goes on below.
      }
    }
    const decoded = pending + decoder.write(chunk);
    const lines = decoded.split('\n');
    pending = lines.pop();
    for (const line of lines) if (ACTION_LINE.test(line)) process.stdout.write(line + '\n');
    text += decoded;
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  // Idempotent: every path that ends the run calls it, so the fd is closed exactly once.
  return (code) => {
    if (reported) return;
    reported = true;
    const tail = pending + decoder.end();
    if (ACTION_LINE.test(tail)) process.stdout.write(tail + '\n');
    text += tail;
    try { closeSync(fd); } catch { /* the fd is already gone */ }
    const failed = code !== 0 ? text.split(/\r?\n/).filter((line) => FAILURE_LINE.test(line)) : [];
    for (const line of failed) console.log(line);
    console.log(`local suite ${suite}: full log ${file}`);
  };
}

function sharedDirectory() {
  // Independent of the checkout, suite name and user-specific temp settings.
  return process.platform === 'win32' ? path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Documents') : '/tmp';
}

// A null identity proves the PID is gone. An unavailable identity never
// proves that a live owner is stale, for example across Windows accounts.
function unixProcessExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function processStarts(pids, timeout) {
  if (pids.length === 0) return new Map();
  if (WINDOWS) {
    const command = `foreach ($id in ${pids.join(',')}) {
      try {
        $p = [System.Diagnostics.Process]::GetProcessById($id)
        if ($p.HasExited) { "$id gone" } else { "$id $($p.StartTime.ToUniversalTime().ToFileTimeUtc())" }
      } catch [System.ArgumentException] { "$id gone" }
        catch { "$id unknown" }
    }`;
    const output = execFileSync('powershell.exe', [...HOST_PS, '-Command', command],
      { encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    return new Map(output.trim().split(/\r?\n/).filter(Boolean).map((line) => {
      const [pid, start] = line.split(' ');
      return [Number(pid), start === 'gone' ? null : /^\d+$/.test(start) ? start : undefined];
    }));
  }
  if (process.platform === 'linux') {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim().replaceAll('-', '');
    return new Map(pids.map((pid) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return [pid, fields[0] === 'Z' ? null : `${boot}${fields[19]}`];
      } catch (error) {
        if (error.code === 'ENOENT') return [pid, unixProcessExists(pid) ? undefined : null];
        if (error.code === 'EACCES' || error.code === 'EPERM') return [pid, undefined];
        throw error;
      }
    }));
  }
  return new Map(pids.map((pid) => {
    if (!unixProcessExists(pid)) return [pid, null];
    try {
      const start = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='],
        { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout }).trim();
      const instant = Date.parse(`${start} UTC`);
      return [pid, Number.isFinite(instant) ? String(instant) : undefined];
    } catch {
      return [pid, undefined];
    }
  }));
}

function requestEntries(directory, self) {
  const requests = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const match = entry.isDirectory() && REQUEST.exec(entry.name);
    const pid = Number(match?.[1]);
    if (pid > 0 && pid <= 0x7fffffff && entry.name !== self) requests.push({ name: entry.name, pid, start: match[2] });
  }
  return requests;
}

function probeBudget(deadline) {
  return Math.max(1, Math.min(PROBE_TIMEOUT_MS, Math.ceil(deadline - performance.now())));
}

function probeFailure(error) {
  return error.message.replace(/\s+/g, ' ').slice(0, 300);
}

function probeWindowsJobs(requests, deadline) {
  if (requests.length === 0 || performance.now() >= deadline) return new Map();
  // This is only needed when a guarded owner died without a drain receipt. Whimwren 改名 B4: the requests under both names;
  // the job script reads the new one first.
  const probe = JSON.stringify(requests);
  const output = execFileSync('powershell.exe', [...JOB_ARGS, '-Probe'], {
    env: { ...process.env, WHIMWREN_LOCAL_SUITE_JOB_PROBE: probe, CLUED_LOCAL_SUITE_JOB_PROBE: probe },
    encoding: 'utf8', timeout: probeBudget(deadline), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Map(output.trim().split(/\r?\n/).filter(Boolean).map((line) => line.split(' ')));
}

function reap(requestPath) {
  // Requests have unique names. A sticky /tmp may deny cross-user cleanup
  // even after the owner and its tree have exited.
  try { rmSync(requestPath, { recursive: true, force: true }); } catch (error) {
    if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
  }
}

export function parseTicket(name) {
  const match = TICKET.exec(name);
  return match && { ticket: Number(match[1]), suite: match[2], targeted: Boolean(match[3]) };
}

export function requestTickets(directory, requests, stale, jobsGone) {
  const live = [];
  for (const request of requests) {
    const requestPath = path.join(directory, request.name);
    let names;
    try { names = readdirSync(requestPath); } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (error.code === 'EACCES' || error.code === 'EPERM') {
        // Another user may still be between mkdir and chmod.
        live.push({ ...request, ticket: null });
        continue;
      }
      throw error;
    }
    if (stale.has(request.name)) {
      const group = names.map((entry) => GROUP.exec(entry)).find(Boolean);
      // Read these markers after proving the entry stale. If it gave the
      // guard permission, the tree's lifetime needs independent proof.
      const treeGone = !names.includes('granted') || names.includes('drained')
        || (WINDOWS ? jobsGone.has(request.name) : group && !groupExists(Number(group[1])));
      if (treeGone) {
        reap(requestPath);
        continue;
      }
    }
    const ticket = names.map(parseTicket).find(Boolean);
    const granted = names.includes('granted');
    const need = names.map((name) => NEED.exec(name)).find(Boolean);
    live.push({ ...request, ticket: ticket?.ticket ?? null, suite: ticket?.suite, targeted: ticket?.targeted ?? false,
      holding: names.includes('holding'), granted, drained: names.includes('drained'), need: need ? Number(need[1]) : null });
  }
  return live;
}

async function runGuard(suite, { root, env, timeoutExit, work }, requestPath, holdMs) {
  const context = { suite, root, work, requestPath, holdMs, timeoutExit, deadlineAt: Date.now() + holdMs,
    owner: process.pid, worker: WORKER, node: process.execPath };
  const deadline = performance.now() + holdMs;
  const child = spawn(process.execPath, [WORKER, 'guard'], {
    detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, ...guardEnv(context) },
  });
  child.stdin.on('error', () => {}); // A guard that failed to start can close its pipe first.
  const report = teeSuiteOutput(child, suite, requestPath, env);
  try {
    await once(child, 'spawn');
    const exited = once(child, 'close');
    for (;;) {
      const ready = readdirSync(requestPath).some((name) => GROUP.test(name));
      if (performance.now() >= deadline) {
        child.kill('SIGKILL');
        console.error(`LOCAL_SUITE_HOLD_TIMEOUT: ${suite} (PID ${process.pid}) held a slot before the process guard became ready`);
        const [code] = await exited;
        report(code ?? 1);
        return timeoutExit;
      }
      if (ready) break;
      const exit = await Promise.race([exited, delay(50)]);
      if (exit) {
        report(exit[0] ?? 1);
        throw new Error(`process guard for ${suite} exited (${exit[0] ?? exit[1]}) before it was ready`);
      }
    }
    // The guard publishes its lifetime witness before any test can start.
    writeFileSync(path.join(requestPath, 'granted'), '');
    child.stdin.write(Buffer.of(1));
    const [code, signal] = await exited;
    child.stdin.end();
    report(code ?? 1);
    if (!existsSync(path.join(requestPath, 'drained'))) {
      throw new Error(`process guard for ${suite} exited (${code ?? signal}) without confirming its process tree stopped`);
    }
    return code ?? 1;
  } finally {
    report(1); // Idempotent: every early return and every throw closes the log fd.
  }
}

async function runWindowsGuard(suite, { root, env, timeoutExit, work, beforeStart }, requestPath, recheck, signal, guardTimeoutMs,
  { suspendBytes }) {
  const context = { suite, root, work, requestPath, timeoutExit, worker: WORKER, node: process.execPath, suspendBytes };
  const readyDeadline = performance.now() + guardTimeoutMs;
  const child = spawn('powershell.exe', JOB_ARGS, {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...env, ...guardEnv(context) },
  });
  child.stdin.on('error', () => {});
  const report = teeSuiteOutput(child, suite, requestPath, env);
  await once(child, 'spawn');
  const exited = once(child, 'close').catch((error) => [null, probeFailure(error)]);
  const { promise: cancelled, resolve: notifyCancelled } = Promise.withResolvers();
  const cancel = () => {
    child.stdin.end();
    notifyCancelled();
  };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();

  let granted = false;
  let forced = false;
  const waitForExit = async (timeoutMs) => {
    const timer = new AbortController();
    try { return await Promise.race([exited, delay(timeoutMs, null, { signal: timer.signal })]); }
    finally { timer.abort(); }
  };
  const terminateGuard = async () => {
    forced = true;
    // This is the PowerShell child we started. Its Job owns the suite tree.
    child.kill();
    for (const stream of child.stdio) stream.destroy();
    child.unref();
    await waitForExit(PROBE_TIMEOUT_MS);
  };
  const finishGuard = async () => {
    child.stdin.end();
    const result = await waitForExit(guardTimeoutMs);
    if (result) return result;
    await terminateGuard();
    throw new Error(`process guard for ${suite} drain timed out after ${guardTimeoutMs} ms`);
  };
  try {
    while (!signal.aborted) {
      const remaining = readyDeadline - performance.now();
      if (remaining <= 0) {
        await terminateGuard();
        throw new Error(`process guard for ${suite} ready timed out after ${guardTimeoutMs} ms`);
      }
      if (existsSync(path.join(requestPath, 'ready'))) break;
      const exit = await Promise.race([exited, cancelled, delay(Math.min(50, remaining))]);
      if (exit && !signal.aborted) throw new Error(`process guard for ${suite} exited (${exit[0] ?? exit[1]}) before it was ready`);
    }
    if (signal.aborted) return LOCAL_INTERRUPTED_EXIT;
    await beforeStart?.();
    const blocked = await recheck();
    if (signal.aborted) return LOCAL_INTERRUPTED_EXIT;
    if (blocked) return blocked; // Keep the ticket, release only the pending reservation.
    writeFileSync(path.join(requestPath, 'granted'), '');
    granted = true;
    child.stdin.write(Buffer.of(1));
    const [code, termination] = await Promise.race([exited, cancelled]) ?? await finishGuard();
    report(code ?? 2);
    if (!existsSync(path.join(requestPath, 'drained'))) {
      throw new Error(`process guard for ${suite} exited (${code ?? termination}) without confirming its process tree stopped`);
    }
    return signal.aborted ? LOCAL_INTERRUPTED_EXIT : code ?? 2;
  } finally {
    signal.removeEventListener('abort', cancel);
    try {
      if (granted) child.stdin.end();
      else if (!forced) {
        if (signal.aborted) await terminateGuard();
        else await finishGuard();
      }
    } finally {
      report(1); // Idempotent: interrupted, blocked, timed out and thrown paths all close the log fd.
    }
  }
}

// Whether a ticket was taken before the one named: by ticket number, then by request name. One that is still being chosen
// (ticket === null) is earlier than none.
function isEarlier(request, { ticket, name }) {
  return request.ticket !== null && (request.ticket < ticket || (request.ticket === ticket && request.name < name));
}

// Where one ticket stands. A Windows ticket queues only behind un-granted tickets of its own mode (a targeted run is small and
// sampled on its own; a whole suite is not held up by it, nor it by a whole suite): the host's resources, sampled when it
// is first of its mode, are the only gate between the modes. Elsewhere the one global line applies. A ticket still being
// chosen (ticket === null) holds every later ticket back, in either mode.
export function queueState(live, { ticket, name, mode, windows = WINDOWS }) {
  const earlier = (request) => isEarlier(request, { ticket, name });
  const ofMode = (request) => !windows || (request.targeted ? 'targeted' : 'full') === mode;
  const waiting = live.filter((request) => earlier(request) && ofMode(request) && (!windows || !request.granted))
    .sort((a, b) => a.ticket - b.ticket || (a.name < b.name ? -1 : 1));
  const ahead = waiting.length;
  const choosing = live.some((request) => request.ticket === null);
  return { ahead, choosing, waiting, position: windows ? ahead + 1 : Math.max(1, ahead - SLOT_LIMIT + 1),
    maySample: windows && ahead === 0 && !choosing };
}

// What the first waiting ticket lacks: its published memory need against the sample, after the running holders' unused
// needs. Its CPU and commit needs are not published, so only memory is judged; no need or no reading says nothing.
export function headGaps(head, sample, reservations) {
  if (!Number.isFinite(head?.need)) return [];
  return suiteCapacityGaps({ physical: head.need, commit: 0, cpu: 0 }, sample, reservations)
    .filter(({ key, free }) => key === 'physical' && free !== null).map(describeCapacityGap);
}

export function queueLine({ position, holders, waiting, mode, gaps, probeReason }) {
  const behind = waiting.length
    ? `; waiting behind ${mode} tickets: ${waiting.map(({ suite, pid }) => `${suite} (PID ${pid})`).join(', ')}`
      + (gaps.length ? `; first of them lacks ${gaps.join(', ')}` : '')
    : '';
  return `queue position ${position}; holders: ${holders.join(', ') || 'none'}${behind}`
    + (probeReason ? `; process probe: ${probeReason}` : '');
}

function waitTimeout(suite, waitMs, reason, timeoutExit) {
  console.error(`LOCAL_SUITE_SLOT_TIMEOUT: ${suite} waited ${(waitMs / 60_000).toFixed(2)} minutes; ${reason}; suite did not start, retry later`);
  return timeoutExit;
}

// Whether the host has room for this ticket now: null if so, else the line saying what it lacks.
//
// The holders are read here, at each check, never taken from the loop-top snapshot: two tickets of different modes can sample
// at the same moment with empty snapshots and each publish its reservation after. Only a ticket earlier than this one, or one
// already granted, counts against it, so of two such tickets the earlier passes and the later sees it and waits.
export async function resourceCheck({ directory, name, ticket, need, capacity, shortfalls, signal, announce, proven }) {
  try {
    const { stale, jobsGone } = proven();
    const live = requestTickets(directory, requestEntries(directory, name), stale, jobsGone);
    const reservations = live.filter((request) => request.holding && !request.drained && (request.granted || isEarlier(request, { ticket, name })));
    // Read holder usage before the sample, so growth in between is
    // deducted twice rather than not at all.
    const usage = reservations.length && capacity.usage
      ? await capacity.usage(reservations.map(({ name: request }) => request), signal) : new Map();
    const sample = await capacity.sample(signal);
    const lacks = shortfalls(need, sample, reservations.map((request) =>
      ({ need: request.need, used: usage.get(request.name) ?? null })));
    return lacks.length ? `resources: ${lacks.join(', ')}` : null;
  } catch (error) {
    // A failed sample is no evidence of a shortage: say so and let the suite run.
    announce(`resource sample unavailable (${probeFailure(error)}); not blocking`);
    return null;
  }
}

export async function withLocalSuiteSlot(suite, command, options = {}) {
  if (!WINDOWS) return queueSuite(suite, command, options);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const signals = ['SIGINT', 'SIGBREAK', 'SIGTERM', 'SIGHUP'];
  for (const name of signals) process.on(name, cancel);
  const restoreSignalExit = deferTestSignalExit();
  const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
  try {
    for (;;) {
      const result = await queueSuite(suite, command, { ...options, signal });
      if (result?.[PREEMPTED] === undefined) return result;
      // It enters again only once memory is back above the resume line.
      console.log(`LOCAL_SUITE_PREEMPTED: ${suite} exited ${result[PREEMPTED]} with host memory below the suspend line, requeued`);
    }
  } finally {
    restoreSignalExit();
    for (const name of signals) process.off(name, cancel);
  }
}

// Windows waits at most YIELD_TIMEOUT_MS for its slot: a production job yields within it, so a ticket still out at the end
// is held by something else (a resident non-CI process) and the entry reports the shortfall and exits instead of hanging.
async function queueSuite(suite, command, { directory = sharedDirectory(), waitMs = WINDOWS ? YIELD_TIMEOUT_MS : WAIT_MS,
  holdMs = HOLD_MS, probeMs = PROBE_MS, reportMs = QUEUE_REPORT_MS, guardTimeoutMs = WINDOWS_GUARD_TIMEOUT_MS, capacity, signal,
  onBlocked } = {}) {
  const queuedAt = performance.now();
  const deadline = queuedAt + waitMs;
  const wait = async (ms) => {
    try { await delay(ms, undefined, { signal }); } catch (error) { if (!signal?.aborted) throw error; }
  };
  let shortfalls;
  let recordPeak;
  let need;
  // Peaks are kept per suite and mode: a targeted run uses far less than the whole suite.
  const mode = command.work?.files?.length ? 'targeted' : 'full';
  if (WINDOWS) {
    const { windowsSuiteCapacity, suiteCapacityGaps, describeCapacityGap, recordSuitePeak } = await import('./local-suite-capacity.mjs');
    capacity ??= windowsSuiteCapacity({ timeout: PROBE_TIMEOUT_MS, directory });
    shortfalls = (...args) => suiteCapacityGaps(...args).map(describeCapacityGap);
    recordPeak = recordSuitePeak;
    need = capacity.needsFor(suite, mode);
  }
  let start;
  // A line when the message changes or reportMs after the last one, so a long wait is never silent.
  let last = { message: undefined, at: -Infinity };
  const span = (ms) => ms >= 60_000 ? `${Math.floor(ms / 60_000)} min` : `${(ms / 1000).toFixed(1)} s`;
  const announce = (message) => {
    const now = performance.now();
    if (message === last.message && now - last.at < reportMs) return;
    last = { message, at: now };
    console.log(`local suite ${suite}: ${message}; waited ${span(now - queuedAt)} of ${span(waitMs)}`);
  };
  while (!start) {
    if (signal?.aborted) return LOCAL_INTERRUPTED_EXIT;
    let reason = `cannot determine start time for local suite PID ${process.pid}`;
    try {
      start = processStarts([process.pid], probeBudget(deadline)).get(process.pid);
    } catch (error) {
      reason += ` (${probeFailure(error)})`;
    }
    if (start && /^[a-f\d]+$/.test(start)) break;
    start = null;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return waitTimeout(suite, waitMs, reason, command.timeoutExit);
    announce(reason);
    await wait(Math.min(probeMs, remaining));
  }
  const name = `whimwren-local-suite-v1-${process.pid}-${start}-${randomUUID()}`;
  const requestPath = path.join(directory, name);
  let jobGone = false;
  // Open the bakery algorithm's choosing phase with an atomic mkdir. A
  // contender checks all published tickets before choosing its own, and
  // cannot enter while another contender is still choosing. The unique
  // request name breaks ties between tickets chosen concurrently.
  mkdirSync(requestPath, { mode: 0o755 });
  try {
    if (!WINDOWS) chmodSync(requestPath, 0o755);
    let requests = requestEntries(directory, name);
    let stale = new Set();
    let jobsGone = new Set();
    const ticket = 1 + Math.max(0, ...requestTickets(directory, requests, stale, jobsGone).map((request) => request.ticket ?? 0));
    writeFileSync(path.join(requestPath, `ticket-${ticket}-${suite}${mode === 'targeted' ? '-targeted' : ''}`), '');
    // Published before any holding marker: later tickets deduct this need while it runs.
    if (WINDOWS) writeFileSync(path.join(requestPath, `need-${need.physical}`), '');
    let nextProbe = 0;
    let probeReason;
    let nextGap = 0;
    let gaps = [];
    for (;;) {
      if (signal?.aborted) return LOCAL_INTERRUPTED_EXIT;
      requests = requestEntries(directory, name);
      if (requests.length > 0 && performance.now() >= nextProbe && performance.now() < deadline) {
        try {
          const starts = processStarts([...new Set(requests.map(({ pid }) => pid))], probeBudget(deadline));
          stale = new Set(requests.filter(({ pid, start: previous }) =>
            starts.get(pid) !== undefined && starts.get(pid) !== previous).map(({ name: request }) => request));
          probeReason = requests.some(({ pid }) => starts.get(pid) === undefined) ? 'some process identities are unknown' : undefined;
          if (WINDOWS) {
            const pending = [...stale].filter((request) => {
              const location = path.join(directory, request);
              return existsSync(path.join(location, 'granted')) && !existsSync(path.join(location, 'drained'));
            });
            const jobs = probeWindowsJobs(pending, deadline);
            jobsGone = new Set(pending.filter((request) => jobs.get(request) === 'gone'));
            const unknown = pending.find((request) => !['gone', 'live'].includes(jobs.get(request)));
            if (unknown) {
              const code = jobs.get(unknown)?.replace('unknown-', '');
              const reason = code ? `Windows job status unknown (error ${code})` : 'Windows job status unavailable';
              probeReason = [probeReason, reason].filter(Boolean).join('; ');
            }
          }
        } catch (error) {
          probeReason = probeFailure(error);
        }
        nextProbe = performance.now() + probeMs;
      }
      const live = requestTickets(directory, requests, stale, jobsGone);
      const { ahead, choosing, waiting, position, maySample } = queueState(live, { ticket, name, mode });
      const remaining = deadline - performance.now();
      const holding = path.join(requestPath, 'holding');
      if (!WINDOWS && ahead < SLOT_LIMIT && !choosing && remaining > 0) {
        writeFileSync(holding, '');
        return await runGuard(suite, command, requestPath, holdMs);
      }
      const holders = live.filter(({ holding }) => holding).map(({ suite, pid }) => `${suite} (PID ${pid})`);
      const reservations = live.filter((request) => request.holding && !request.drained);
      // The first ticket ahead, if any, is the one the host's resources are judged for: say what it lacks. One sample per
      // probeMs, kept between lines; a failed sample only leaves the line without it.
      if (WINDOWS && waiting.length > 0 && performance.now() >= nextGap) {
        nextGap = performance.now() + probeMs;
        try {
          const head = waiting[0];
          gaps = headGaps(head, await capacity.sample(signal), reservations.filter(({ name: request }) => request !== head.name));
        } catch {
          gaps = [];
        }
      } else if (waiting.length === 0) gaps = [];
      const message = queueLine({ position, holders, waiting, mode, gaps, probeReason });
      if (maySample) {
        // A later ticket of this mode cannot become a holder before this one is granted.
        const checkResources = () => resourceCheck({ directory, name, ticket, need, capacity, shortfalls, signal, announce,
          proven: () => ({ stale, jobsGone }) });
        let blocked = await checkResources();
        if (signal.aborted) return LOCAL_INTERRUPTED_EXIT;
        if (!blocked) {
          // Only the first unreserved ticket can decide. Publish the reservation
          // before a later ticket can sample and use the same headroom.
          writeFileSync(holding, '');
          // A fresh sample after readiness, closest to permission.
          const result = await runWindowsGuard(suite, command, requestPath, checkResources, signal, guardTimeoutMs,
            { suspendBytes: capacity.suspend ?? 0 });
          if (typeof result === 'number') {
            return !signal.aborted && existsSync(path.join(requestPath, 'preempted')) ? { [PREEMPTED]: result } : result;
          }
          rmSync(path.join(requestPath, 'ready'), { force: true });
          rmSync(holding);
          blocked = result;
        }
        const left = deadline - performance.now();
        if (left <= 0) return waitTimeout(suite, waitMs, `${message}; ${blocked}`, command.timeoutExit);
        announce(`${message}; ${blocked}`);
        onBlocked?.(`${message}; ${blocked}`);
        await wait(Math.min(probeMs, left));
        continue;
      }
      if (remaining <= 0) return waitTimeout(suite, waitMs, message, command.timeoutExit);
      announce(message);
      onBlocked?.(message);
      await wait(Math.min(POLL_MS, remaining));
    }
  } catch (error) {
    if (WINDOWS && existsSync(path.join(requestPath, 'granted')) && !existsSync(path.join(requestPath, 'drained'))) {
      try {
        jobGone = probeWindowsJobs([name], performance.now() + PROBE_TIMEOUT_MS).get(name) === 'gone';
      } catch {
        // Keep the reservation for stale-owner recovery if the Job is unknown.
      }
      error.unconfirmedSuiteTree = !jobGone;
    }
    if (WINDOWS && signal.aborted) error.exitCode = LOCAL_INTERRUPTED_EXIT;
    throw error;
  } finally {
    if (WINDOWS) {
      // The guard writes its Job's peak committed bytes into the drain receipt.
      try {
        const peak = readFileSync(path.join(requestPath, 'drained'), 'utf8').trim();
        // A preempted or interrupted run saw only part of its peak.
        const partial = Boolean(signal?.aborted) || existsSync(path.join(requestPath, 'preempted'));
        if (/^[1-9]\d*$/.test(peak)) recordPeak(directory, suite, mode, Number(peak), { partial });
      } catch (error) {
        if (error.code !== 'ENOENT') console.error(`local suite ${suite}: could not record its memory peak (${probeFailure(error)})`);
      }
    }
    if (jobGone || !existsSync(path.join(requestPath, 'granted')) || existsSync(path.join(requestPath, 'drained'))) {
      if (WINDOWS) {
        try { await rm(requestPath, { recursive: true, force: true, maxRetries: 5 }); } catch (error) {
          if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
          console.error(`local suite ${suite}: could not remove its finished ticket (${probeFailure(error)})`);
        }
      } else reap(requestPath);
    }
  }
}
