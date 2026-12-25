// Child-process runner shared by the service and the companion: fixed argv, no shell, a minimal
// fixed environment, bounded output. A child that outlives its timeout is never killed (the
// existing CI's rule: never kill an unknown process tree); the caller is told it timed out and the
// runner stays "busy" until the child exits, so no new work starts on top of it.
//
// The companion's runners take a job host instead (DESIGN §24, Task 8e1f07d3): every child is started by
// bin\WhimwrenCompanionJobHost.exe (windows/CompanionJobHost.cs), which creates it suspended inside a job object of its own
// and, once the child has exited or outlived its time limit, terminates and drains exactly that job. The tree it ends is
// therefore never unknown, and a timed-out child no longer keeps the companion busy. The service's runner keeps the rule
// above unchanged: its Windows proofs (windowsTreeZero) rest on it.
import { pinnedNodeProfile } from './node-profile.mjs';
import { brandOfRoot, nodeName } from './node-names.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

export const FIXED_ENV = Object.freeze({ SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32;C:\\Windows', OS: 'Windows_NT' });
// The service passes its own temp directory on top of FIXED_ENV (see service-main.mjs): without TEMP/TMP a
// child of a profile-less service account resolves the temp path to C:\Windows (GetTempPath), where Windows
// PowerShell's Add-Type (archive-windows-spool.ps1) cannot write.
export function serviceEnv(tempDir, node, nodeProfileSha256) {
  if (typeof tempDir !== 'string' || !/^[A-Za-z]:\\/.test(tempDir) || /[\0;"]/.test(tempDir)) throw new Error('SERVICE_TEMP_DIR_REFUSED');
  return Object.freeze({ ...FIXED_ENV, COMPUTERNAME: pinnedNodeProfile(node, nodeProfileSha256).hostname, TEMP: tempDir, TMP: tempDir });
}
// USERPROFILE / LOCALAPPDATA, which run-batch.ps1:12 sets to the Owner's profile today, are left out
// on purpose: the service account must not resolve anything from a user profile (Source v2 review).
const MAX_OUTPUT = 4 * 1024 * 1024;

// The job host: its own limit bounds the child (CompanionJobHost.cs MinTimeout/MaxTimeout); the runner waits that long
// plus JOB_HOST_GRACE_MS (the host's drain takes at most 30 s) before it ends the host itself. Ending the host closes its
// job object, and the kernel ends every process still in it (KILL_ON_JOB_CLOSE): still only the tree that host started.
// B7-4b: the job host's file name in the resident root's bin directory follows the node's brand, read off the root; the
// default root is the old one until PR-delta, so JOB_HOST_EXE keeps that spelling for callers without a root.
export const jobHostExeOf = (root = 'C:\\ProgramData\\WhimwrenIndependentCI\\resident') => nodeName('WhimwrenCompanionJobHost.exe', brandOfRoot(root));
export const JOB_HOST_EXE = jobHostExeOf(); // compiled at install
export const JOB_HOST_REPORT_CONTRACT = 'whimwren.independent-ci.companion-job-host-report/1';
export const JOB_HOST_GRACE_MS = 60_000;
// PR 查询窗口较短，仍为 Job Host 保留 30 秒清树和 5 秒余量。
export const PR_HEAD_JOB_HOST_GRACE_MS = 35_000;
export const JOB_HOST_MIN_TIMEOUT_MS = 1000;
export const JOB_HOST_MAX_TIMEOUT_MS = 3_600_000;
export const RUNNER_BUSY_WITH_UNFINISHED_CHILD = 'RUNNER_BUSY_WITH_UNFINISHED_CHILD';
const BUSY_REFUSAL = { code: null, stdout: '', stderr: '', refused: RUNNER_BUSY_WITH_UNFINISHED_CHILD };
const REPORT_TAIL = 4096;
const REPORT_KEYS = ['contract', 'started', 'failure', 'childPid', 'timedOut', 'exitCode', 'leftover', 'activeProcesses', 'totalProcesses', 'treeZero'];
const count = v => v === null || (Number.isSafeInteger(v) && v >= 0 && v <= 0xffffffff);

// The host's report: the last line on its stderr, for exactly this nonce, in exactly the host's shape. null otherwise.
export function parseJobHostReport(stderrTail, nonce) {
  const lines = String(stderrTail).replace(/\r?\n$/, '').split(/\r?\n/);
  const m = /^whimwren-job-host ([0-9a-f]{32}) (\{.*\})$/.exec(lines[lines.length - 1] ?? '');
  if (!m || m[1] !== nonce) return null;
  let v;
  try { v = JSON.parse(m[2]); } catch { return null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const measured = Object.hasOwn(v, 'hostElapsedMs');
  if (measured && (!Number.isSafeInteger(v.hostElapsedMs) || v.hostElapsedMs < 0)) return null;
  const keys = measured ? [...REPORT_KEYS, 'hostElapsedMs'] : [...REPORT_KEYS];
  if (Object.keys(v).sort().join('|') !== keys.sort().join('|')) return null;
  if (v.contract !== JOB_HOST_REPORT_CONTRACT || typeof v.started !== 'boolean' || typeof v.timedOut !== 'boolean' || typeof v.treeZero !== 'boolean') return null;
  if (!(v.failure === null || (typeof v.failure === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(v.failure)))) return null;
  if (!['childPid', 'exitCode', 'leftover', 'activeProcesses', 'totalProcesses'].every(k => count(v[k]))) return null;
  return v;
}
// The report line is the host's, not the child's: it is taken off the stderr the caller sees.
const withoutReport = (stderr, nonce) => stderr.replace(new RegExp(`\\r?\\n?whimwren-job-host ${nonce} \\{[^\\n]*\\}\\r?\\n?$`), '');

export class Runner {
  // jobHost: the absolute path of the installed job host (companion only), or null for the service's direct children.
  constructor({ env = FIXED_ENV, spawnImpl = spawn, jobHost = null, nonce = () => randomBytes(16).toString('hex'),
    graceMs = JOB_HOST_GRACE_MS } = {}) {
    if (jobHost !== null && (typeof jobHost !== 'string' || !/^[A-Za-z]:\\/.test(jobHost) || /[\0"]/.test(jobHost))) throw new Error('RUNNER_JOB_HOST_REFUSED');
    this.env = { ...env };
    this.spawnImpl = spawnImpl;
    this.jobHost = jobHost;
    this.nonce = nonce;
    this.graceMs = graceMs;
    this.outstanding = new Set();
    this.overdue = new Set();
    this.probeRunners = new Map();
  }

  get busy() { return this.outstanding.size > 0; }

  run(argv, { timeoutMs, measureHost = false, mailboxProbe } = {}) {
    if (mailboxProbe !== undefined) {
      // PR-A (plan S8 癸′-2 2.1): the quiescence probe is the only mailbox probe left (the live PR read went with the old road).
      if (mailboxProbe !== 'linux-quiescence') {
        return Promise.resolve({ code: null, stdout: '', stderr: '', refused: 'RUNNER_MAILBOX_PROBE_REFUSED' });
      }
      // 已过 guard 的主通道子树仍可能向 Linux 发出操作，静止证明要等它退出。
      const quiescence = true;
      if (quiescence && this.overdue.size) return Promise.resolve({ ...BUSY_REFUSAL, tree: 'unconfirmed' });
      if (!this.probeRunners.has(mailboxProbe)) {
        const graceMs = JOB_HOST_GRACE_MS;
        this.probeRunners.set(mailboxProbe, new Runner({ env: this.env, spawnImpl: this.spawnImpl,
          jobHost: this.jobHost, nonce: this.nonce, graceMs }));
      }
      const pending = this.probeRunners.get(mailboxProbe).run(argv, { timeoutMs, measureHost });
      return quiescence ? pending.then(result => this.overdue.size
        ? { ...BUSY_REFUSAL, tree: 'unconfirmed', hostElapsedMs: result.hostElapsedMs } : result) : pending;
    }
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every(a => typeof a === 'string' && !a.includes('\0'))) {
      return Promise.resolve({ code: null, stdout: '', stderr: '', refused: 'RUNNER_ARGV_REFUSED' });
    }
    if (this.busy) return Promise.resolve({ ...BUSY_REFUSAL });
    if (this.jobHost !== null) return this.hosted(argv, timeoutMs, measureHost);
    return new Promise(resolve => {
      const child = this.spawnImpl(argv[0], argv.slice(1), { shell: false, windowsHide: true, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.outstanding.add(child);
      let stdout = '';
      let stderr = '';
      let settled = false;
      const take = (which, chunk) => {
        if (which === 'out' && stdout.length < MAX_OUTPUT) stdout += chunk;
        if (which === 'err' && stderr.length < MAX_OUTPUT) stderr += chunk;
      };
      child.stdout?.setEncoding('utf8').on('data', c => take('out', c));
      child.stderr?.setEncoding('utf8').on('data', c => take('err', c));
      const timer = setTimeout(() => { if (!settled) { settled = true; resolve({ code: null, stdout, stderr, timedOut: true }); } }, timeoutMs);
      child.on('error', () => { this.outstanding.delete(child); clearTimeout(timer); if (!settled) { settled = true; resolve({ code: null, stdout, stderr, refused: 'RUNNER_SPAWN_FAILED' }); } });
      child.on('close', code => { this.outstanding.delete(child); clearTimeout(timer); if (!settled) { settled = true; resolve({ code, stdout, stderr }); } });
    });
  }

  // One child under the job host. The answer adds `tree` when the child did not simply end on its own: 'zero' = the host
  // terminated its job and saw no process of it left; 'unconfirmed' = it could not show that (the job still closed with
  // the host). The runner is busy exactly while the host runs.
  hosted(argv, timeoutMs, measureHost) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < JOB_HOST_MIN_TIMEOUT_MS || timeoutMs > JOB_HOST_MAX_TIMEOUT_MS) {
      return Promise.resolve({ code: null, stdout: '', stderr: '', refused: 'RUNNER_TIMEOUT_REFUSED' });
    }
    const nonce = this.nonce();
    return new Promise(resolve => {
      const env = measureHost ? { ...this.env, WHIMWREN_QUIESCENCE_TIMING: '1' } : this.env;
      const child = this.spawnImpl(this.jobHost, [nonce, String(timeoutMs), ...argv], { shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.outstanding.add(child);
      let stdout = '';
      let stderr = '';
      let tail = '';
      let settled = false;
      const take = (which, chunk) => {
        if (which === 'out' && stdout.length < MAX_OUTPUT) stdout += chunk;
        if (which === 'err') { if (stderr.length < MAX_OUTPUT) stderr += chunk; tail = (tail + chunk).slice(-REPORT_TAIL); }
      };
      child.stdout?.setEncoding('utf8').on('data', c => take('out', c));
      child.stderr?.setEncoding('utf8').on('data', c => take('err', c));
      let hostElapsedMs;
      const settle = v => {
        if (!settled) {
          settled = true;
          resolve(hostElapsedMs === undefined ? v : { ...v, hostElapsedMs });
        }
      };
      // The host outstayed its own limit and drain: end the host (only it; its job goes with it) and stay busy until it is gone.
      const guard = setTimeout(() => {
        this.overdue.add(child);
        settle({ code: null, stdout, stderr, timedOut: true, tree: 'unconfirmed' });
        try { child.kill(); } catch { /* the close event still ends the busy state */ }
      }, timeoutMs + this.graceMs);
      // 'error' without a pid: the host never started. With a pid (for example a refused kill) the host may still run: the
      // runner stays busy until its close event.
      child.on('error', () => {
        if (child.pid !== undefined) return;
        this.outstanding.delete(child); clearTimeout(guard); settle({ code: null, stdout, stderr, refused: 'RUNNER_SPAWN_FAILED' });
      });
      child.on('close', code => {
        this.outstanding.delete(child);
        this.overdue.delete(child);
        clearTimeout(guard);
        const report = parseJobHostReport(tail, nonce);
        if (measureHost) hostElapsedMs = report?.hostElapsedMs;
        const err = withoutReport(stderr, nonce);
        // No report: whether a child ran is unknown (its job closed with the host). A report without a started child: none
        // ran, unless the host created one it then could not show ended (never resumed, but not seen gone either).
        if (!report) return settle({ code: null, stdout, stderr: err, refused: 'JOB_HOST_UNCONFIRMED', tree: 'unconfirmed' });
        if (report.started !== true) return settle({ code: null, stdout, stderr: err, refused: 'JOB_HOST_UNCONFIRMED', ...(report.treeZero ? {} : { tree: 'unconfirmed' }) });
        const tree = report.treeZero ? 'zero' : 'unconfirmed';
        if (report.timedOut) return settle({ code: null, stdout, stderr: err, timedOut: true, tree });
        // Ended on its own: its exit code, as the host saw it and passed it on. A leftover the host could not drain is said.
        if (report.failure !== null || report.exitCode === null || report.exitCode !== code) return settle({ code: null, stdout, stderr: err, refused: 'JOB_HOST_UNCONFIRMED', tree });
        settle({ code: report.exitCode, stdout, stderr: err, ...(report.treeZero ? {} : { tree }) });
      });
    });
  }
}
