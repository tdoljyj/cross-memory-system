import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// Run-level estimates used by local-verify.
export const RUN_NEEDS = { memGb: 6, cores: 4, dataGb: 3, systemGb: 3 };
export const HOST_KEEPS = { memGb: 10, cores: 4, dataGb: 10 };
// Fallback until a same-host peak of the suite is recorded: GitHub's standard
// Windows runner for private repositories has 8 GB RAM and 2 vCPUs.
const SUITE_NEEDS = { memGiB: 8, cores: 2 };
// A recorded peak is used with the safety margin of the Kubernetes VPA
// recommender (--recommendation-margin-fraction default 0.15).
const PEAK_MARGIN = 0.15;
const PEAK_DIRECTORY = 'whimwren-local-suite-peak-v1';
export const CPU_SAMPLE_MS = 500;
export const RESIDENT_STATUS_WINDOWS = 'C:\\ProgramData\\WhimwrenIndependentCI\\resident\\state\\status.json';
// A node installed before the rename keeps its old directory until it is reinstalled.
export const RESIDENT_STATUS_WINDOWS_BEFORE_RENAME = 'C:\\ProgramData\\CluedIndependentCI\\resident\\state\\status.json';
export const RESIDENT_STALE_MS = 5 * 60_000; // the service publishes every 15 seconds
// How long local work gives way to production: the production Windows job's own limit
// (clued-required-tests-windows.yml timeout-minutes). A Windows suite ticket waits at most this long for its slot, so one
// production job holding the memory always ends first; only a host held by something else runs it out (task 661670e1).
// local-verify's waits for the resident CI share it, all the waits of one side of a run together.
export const YIELD_TIMEOUT_MS = 90 * 60_000;
// A queue line is printed again when it changes or this long after the last one.
export const QUEUE_REPORT_MS = 60_000;

export function cpuTimeDeltas(before, after) {
  const total = (list) => list.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0);
  const idle = (list) => list.reduce((sum, cpu) => sum + cpu.times.idle, 0);
  return { span: total(after) - total(before), idleSpan: idle(after) - idle(before) };
}

const exec = promisify(execFile);
const GIB = 1024 ** 3;
const DEFAULT_SUITE_BYTES = SUITE_NEEDS.memGiB * GIB;
const peakFile = (directory, suite, mode) => path.join(directory, PEAK_DIRECTORY, `${mode}-${suite}`);

function readPeak(file) {
  const text = readFileSync(file, 'utf8').trim();
  const peak = /^\d+$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(peak) && peak > 0 ? peak : null;
}

// mode: 'full' or 'targeted'. The memory a suite of this mode needs is its last
// recorded Job peak plus the margin. A suite without its own record takes the
// largest peak recorded for any suite, and only an empty record falls back to
// 8 GiB: at rollout every suite lacks history, and one finished run is enough.
export function suiteNeeds(suite, mode, directory) {
  const fallback = { memory: DEFAULT_SUITE_BYTES, peak: null };
  if (!directory) return fallback;
  const warn = (error) => console.error(`local suite ${suite}: memory peaks unreadable (${error.code ?? error.message})`);
  let peak = null;
  try { peak = readPeak(peakFile(directory, suite, mode)); } catch (error) {
    if (error.code !== 'ENOENT') warn(error);
  }
  if (peak === null) {
    const recorded = path.join(directory, PEAK_DIRECTORY);
    let names = [];
    try { names = readdirSync(recorded).filter((name) => !name.endsWith('.tmp')); } catch (error) {
      if (error.code !== 'ENOENT') warn(error);
    }
    for (const name of names) {
      try {
        const other = readPeak(path.join(recorded, name));
        if (other !== null && (peak === null || other > peak)) peak = other;
      } catch (error) {
        if (error.code !== 'ENOENT') warn(error);
      }
    }
  }
  return peak === null ? fallback : { memory: Math.ceil(peak * (1 + PEAK_MARGIN)), peak };
}

// Keeps the last peak of a run that ended on its own. A preempted or interrupted
// run saw only part of its peak, so it may raise the record but never lower it.
// A failure leaves the need at its previous value.
export function recordSuitePeak(directory, suite, mode, bytes, { partial = false } = {}) {
  const file = peakFile(directory, suite, mode);
  if (partial) {
    let previous = null;
    try { previous = readPeak(file); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (previous !== null && previous >= bytes) return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}-${randomUUID()}.tmp`;
  writeFileSync(temp, String(bytes));
  try { renameSync(temp, file); } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
const profiles = new URL('./self-hosted/node-profiles.json', import.meta.url);
const jobScript = fileURLToPath(new URL('./local-suite-slot-job.ps1', import.meta.url));
const ps = (command, signal, timeout) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(command, 'utf16le').toString('base64')],
  { windowsHide: true, signal, timeout });

export function windowsSuiteCapacity({ timeout, directory }) {
  const { hosts, capacity_profiles: capacities } = JSON.parse(readFileSync(profiles, 'utf8'));
  const host = hosts.find(({ hostname, state }) => hostname.toLowerCase() === os.hostname().toLowerCase() && state !== 'retired');
  const logical = os.availableParallelism();
  const hostCores = host ? HOST_KEEPS.cores : 0;
  // Scale the two reservations together with room for ordinary CPU activity,
  // including on hosts with one logical processor.
  const cpuScale = Math.min(1, logical / (SUITE_NEEDS.cores + hostCores + 1));
  const keepMem = host ? capacities[host.capacity_profile].resume_free_memory_gb * GIB : 0;
  const keepCpu = hostCores * cpuScale;
  return {
    needsFor(suite, mode) {
      const { memory } = suiteNeeds(suite, mode, directory);
      return { physical: memory, commit: memory, cpu: SUITE_NEEDS.cores * cpuScale };
    },
    // Production yields by memory, not by presence: a suite enters above the
    // resume line (keepMem in the sample) and every running suite stops and
    // requeues when the host falls below the line at which the same profile
    // suspends production WSL.
    suspend: host ? capacities[host.capacity_profile].suspend_free_memory_gb * GIB : 0,
    async usage(requests, signal) {
      // Committed bytes per holder Job. Any holder without a reading keeps its
      // full reservation, so a failed probe only withholds the refinement.
      try {
        const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', jobScript, '-Usage'], { windowsHide: true, signal, timeout,
          // Whimwren 改名 B4: both names; the job script reads the new one first.
          env: { ...process.env, WHIMWREN_LOCAL_SUITE_JOB_PROBE: JSON.stringify(requests),
            CLUED_LOCAL_SUITE_JOB_PROBE: JSON.stringify(requests) } });
        return new Map(String(stdout).trim().split(/\r?\n/).map((line) => line.trim().split(' '))
          .filter(([request, bytes]) => requests.includes(request) && /^\d+$/.test(bytes ?? ''))
          .map(([request, bytes]) => [request, Number(bytes)]));
      } catch (error) {
        if (signal?.aborted) throw error;
        return new Map();
      }
    },
    async sample(signal) {
      const before = os.cpus();
      await delay(CPU_SAMPLE_MS, undefined, { signal });
      const after = os.cpus();
      const { span, idleSpan } = cpuTimeDeltas(before, after);
      // Win32_OperatingSystem is GlobalMemoryStatusEx in kilobytes (available physical, available commit, commit limit),
      // the figures the slot Job's suspend line reads. Not a Win32_Perf* class: WMI unloads its idle performance provider
      // (WmiPerfInst) and loading it again loads every performance library, which took about 8 s on DESK-W-591 (661670e1),
      // so the first sample after a quiet spell outran the timeout.
      let memory;
      try {
        memory = await ps(`$ErrorActionPreference = 'Stop'; $os = Get-CimInstance Win32_OperatingSystem;
          "$($os.FreePhysicalMemory) $($os.FreeVirtualMemory) $($os.TotalVirtualMemorySize)"`, signal, timeout);
      } catch (error) {
        if (signal?.aborted) throw error;
        // The reason, not the encoded command line, so a failure says what went wrong.
        const stderr = String(error.stderr ?? '').replace(/#< CLIXML[\s\S]*?(<\/Objs>|$)/g, '').replace(/\s+/g, ' ').trim();
        throw new Error(`memory query ${error.killed ? `killed after ${timeout} ms (${error.signal})` : `exited ${error.code}`}`
          + (stderr ? `: ${stderr}` : ''), { cause: error });
      }
      const [physical, available, limit] = memory.stdout.trim().split(/\s+/).map((kib) => /^\d+$/.test(kib) ? Number(kib) * 1024 : NaN);
      const validCpu = before.length === after.length && Number.isFinite(span) && span > 0 && idleSpan >= 0 && idleSpan <= span;
      if (![physical, available, limit].every(Number.isSafeInteger) || limit <= 0 || available > limit || !validCpu) {
        throw new Error('invalid host resource counters');
      }
      return { physical: physical - keepMem, commit: available - keepMem, cpu: logical * idleSpan / span - keepCpu };
    },
  };
}

// need: what the new suite needs. holders: { need, used } of each live holder,
// its own published memory need and its Job's committed bytes (null if unknown).
export function suiteCapacityGaps(need, sample, holders) {
  // The sample already contains what each holder has committed, so only the
  // part of its own need it has not used yet is taken from the headroom. A
  // holder without a reading (Job not ready, denied probe) keeps its whole
  // need, one without a published need (legacy ticket) the 8 GiB fallback.
  // Live suites take no CPU here: their load is in the idle sample already and
  // they run below normal priority, so oversubscription only slows them.
  // With no live holder the memory need is capped at the 8 GiB default: a
  // record above what the host can give (a leak, or a suite near the whole
  // host) would otherwise keep this suite, and every suite that takes the
  // largest record, out for good. Its run rewrites the record, and the suspend
  // line still stops it if the host runs short.
  const wanted = (key) => key === 'cpu' || holders.length > 0 ? need[key] : Math.min(need[key], DEFAULT_SUITE_BYTES);
  const labels = { physical: 'physical memory', commit: 'commit headroom', cpu: 'CPU' };
  const reserved = (key) => key === 'cpu' ? 0 : holders.reduce((sum, holder) => {
    const own = Number.isFinite(holder.need) ? holder.need : DEFAULT_SUITE_BYTES;
    return sum + (Number.isFinite(holder.used) ? Math.max(0, own - holder.used) : own);
  }, 0);
  // Each resource short: what the suite wants and what is free for it (net of the host's reserve and of the
  // holders' unused needs; null when the sample has no reading).
  return Object.keys(labels).map((key) => ({ key, label: labels[key], wanted: wanted(key),
    free: Number.isFinite(sample[key]) ? sample[key] - reserved(key) : null }))
    .filter(({ wanted: want, free }) => free === null || free < want);
}

export function suiteCapacityShortfalls(need, sample, holders) {
  return suiteCapacityGaps(need, sample, holders).map(({ label }) => label);
}

// One gap as a queue line shows it, e.g. "physical memory (need 3.0 GiB, have 1.0 GiB)".
export function describeCapacityGap({ key, label, wanted, free }) {
  const amount = (value) => value === null ? 'unknown'
    : key === 'cpu' ? `${value.toFixed(1)} cores` : `${(value / GIB).toFixed(1)} GiB`;
  return `${label} (need ${amount(wanted)}, have ${amount(free)})`;
}
