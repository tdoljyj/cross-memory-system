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
const PEAK_DIRECTORY = 'clued-local-suite-peak-v1';
export const CPU_SAMPLE_MS = 500;
export const RESIDENT_STATUS_WINDOWS = 'C:\\ProgramData\\CluedIndependentCI\\resident\\state\\status.json';
export const RESIDENT_STALE_MS = 5 * 60_000; // the service publishes every 15 seconds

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

// Keeps only the last peak. A failure leaves the need at its previous value.
export function recordSuitePeak(directory, suite, mode, bytes) {
  const file = peakFile(directory, suite, mode);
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
const wsl = (args, signal, timeout) => exec('wsl.exe', args, { windowsHide: true, signal, timeout, encoding: 'buffer' });

function residentStatus(file, required) {
  try {
    const status = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const age = Date.now() - Date.parse(status?.writtenAt);
    if (!(age >= 0 && age <= RESIDENT_STALE_MS) || !Object.hasOwn(status, 'current')) return 'resident CI status is stale or invalid';
    if (status.current === null || status.current?.phase === 'relay-wait') return null;
    return typeof status.current?.phase === 'string' ? 'resident CI is running a local batch' : 'resident CI status is invalid';
  } catch (error) {
    return error.code === 'ENOENT' && !required ? null : 'resident CI status is unavailable';
  }
}

async function linuxStatus(distros, residentDistro, signal, timeout) {
  if (!distros.size && !residentDistro) return null;
  try {
    const list = async (options) => {
      const { stdout } = await wsl(['--list', ...options, '--quiet'], signal, timeout);
      const text = stdout.toString(stdout.includes(0) ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
      return new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
    };
    const registered = await list([]);
    const running = await list(['--running']);
    const hidden = [...distros].find((distro) => !registered.has(distro));
    // The service's distro may belong to a different Windows account. Its
    // resident status page is the signal for that path when WSL cannot list it.
    const configured = [...new Set([...distros, residentDistro])].filter((distro) => running.has(distro));
    const results = [];
    for (const distro of configured) {
      try {
        await wsl(['-d', distro, '--exec', 'pgrep', '-x', 'Runner.Worker'], signal, timeout);
        results.push(`${distro} Runner.Worker is running`);
      } catch (error) {
        if (error.code === 1 && error.stderr?.length === 0 && error.stdout?.length === 0) continue;
        results.push(`${distro} Runner.Worker status is unavailable`);
      }
    }
    if (hidden) results.push(`${hidden} registration is not visible`);
    return results.join('; ') || null;
  } catch {
    return 'production WSL status is unavailable';
  }
}

export function windowsSuiteCapacity({ timeout, directory }) {
  const { hosts, capacity_profiles: capacities } = JSON.parse(readFileSync(profiles, 'utf8'));
  const host = hosts.find(({ hostname, state }) => hostname.toLowerCase() === os.hostname().toLowerCase() && state !== 'retired');
  const residentDistro = host?.governance?.resident_distro;
  const distros = new Set([host?.linux_runner, ...(host?.additional_linux_runners ?? [])]
    .filter((runner) => runner?.distro && runner.state !== 'retired').map(({ distro }) => distro));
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
    // A running suite above its need stops when the host falls below the line
    // at which the same profile suspends production WSL.
    suspend: host ? capacities[host.capacity_profile].suspend_free_memory_gb * GIB : 0,
    async production(signal) {
      // Finish the slower WSL checks before sampling the Windows worker.
      const linux = await linuxStatus(distros, residentDistro, signal, timeout);
      const resident = residentStatus(RESIDENT_STATUS_WINDOWS, Boolean(residentDistro));
      const windows = await ps("[Diagnostics.Process]::GetProcessesByName('Runner.Worker').Length", signal, timeout)
        .then(({ stdout }) => /^0\s*$/.test(stdout) ? null : /^\d+\s*$/.test(stdout)
          ? 'Windows Runner.Worker is running' : 'Windows Runner.Worker status is unavailable',
        () => 'Windows Runner.Worker status is unavailable');
      return [windows, linux, resident].filter(Boolean).join('; ') || null;
    },
    async usage(requests, signal) {
      // Committed bytes per holder Job. Any holder without a reading keeps its
      // full reservation, so a failed probe only withholds the refinement.
      try {
        const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', jobScript, '-Usage'], { windowsHide: true, signal, timeout,
          env: { ...process.env, CLUED_LOCAL_SUITE_JOB_PROBE: JSON.stringify(requests) } });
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
      const memory = await ps(`$ErrorActionPreference = 'Stop'; $mem = Get-CimInstance Win32_PerfRawData_PerfOS_Memory;
        "$($mem.AvailableBytes) $($mem.CommittedBytes) $($mem.CommitLimit)"`, signal, timeout);
      const [physical, committed, limit] = memory.stdout.trim().split(/\s+/).map(Number);
      const validCpu = before.length === after.length && Number.isFinite(span) && span > 0 && idleSpan >= 0 && idleSpan <= span;
      if (![physical, committed, limit].every(Number.isSafeInteger) || physical < 0 || committed <= 0 || limit < committed || !validCpu) {
        throw new Error('invalid host resource counters');
      }
      return { physical: physical - keepMem, commit: limit - committed - keepMem, cpu: logical * idleSpan / span - keepCpu };
    },
  };
}

// need: what the new suite needs. holders: { need, used } of each live holder,
// its own published memory need and its Job's committed bytes (null if unknown).
export function suiteCapacityShortfalls(need, sample, holders) {
  // The sample already contains what each holder has committed, so only the
  // part of its own need it has not used yet is taken from the headroom. A
  // holder without a reading (Job not ready, denied probe) keeps its whole
  // need, one without a published need (legacy ticket) the 8 GiB fallback.
  // Live suites take no CPU here: their load is in the idle sample already and
  // they run below normal priority, so oversubscription only slows them.
  const labels = { physical: 'physical memory', commit: 'commit headroom', cpu: 'CPU' };
  const reserved = (key) => key === 'cpu' ? 0 : holders.reduce((sum, holder) => {
    const own = Number.isFinite(holder.need) ? holder.need : DEFAULT_SUITE_BYTES;
    return sum + (Number.isFinite(holder.used) ? Math.max(0, own - holder.used) : own);
  }, 0);
  return Object.keys(labels).filter((key) => !Number.isFinite(sample[key]) || sample[key] - reserved(key) < need[key])
    .map((key) => labels[key]);
}
