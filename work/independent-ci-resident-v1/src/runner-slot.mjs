// The Windows runner slot loop (cbe653ca step 3; PLAN-cbe653ca-jit-runner-20261211 §2.2 Windows, §2.5). CluedRunnerSlots
// (windows/RunnerSlotSupervisor.cs, LocalSystem) starts it with the package's runtime\node.exe, after checking this file against the
// generation's installed manifest:
//
//   node runner-slot.mjs --root <resident root> --slots <slots root>
//
// One job per turn: SwapBroker signs the slot's runner-jit request with the node key and returns the issuer's answer (verb --runner-jit,
// the key never leaves SwapBroker); the supervisor's own verbs read and switch this slot's old runner service and run one JIT runner
// in a fresh job root, a fresh profile and a job object of its own (verb --launch). This file only decides:
//   - the slot is off at the issuer (enabled=false) and this supervisor never switched the old service: nothing at all;
//   - the slot is on: the old service is stopped and disabled when it is idle (its state is kept by the supervisor), then one JIT
//     runner per job;
//   - the slot is off again after this supervisor disabled the old service: the old service comes back (§2.5 item 3, the rollback).
// The runner's environment is the hook variables read from the old service (V7), TEMP/TMP in its work root, the read-only tool
// cache, a per-job npm cache and the JIT config; the config goes on stdin to --launch and into the runner's environment, never on a
// command line (待查 8).
// The Linux slots (cbe653ca step 4, §2.2 Linux): the same loop per slot of CluedCI-Linux, its verbs those of linux/bin/clued-runner-slots
// run as root in that distribution through wsl.exe, their input (the launch spec with the JIT config) on wsl.exe's stdin, never in its
// arguments; the JIT request is the same SwapBroker verb.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const JIT_VARIABLE = 'ACTIONS_RUNNER_INPUT_JITCONFIG';
export const LAUNCH_CONTRACT = 'clued.independent-ci.runner-slot-launch/1';
export const JIT_REQUEST_CONTRACT = 'clued.independent-ci.runner-jit-request/1';
const HOOK = /^(?:ACTIONS_RUNNER_HOOK_|CLUED_RUNNER_HOOK_)[A-Z0-9_]+$/;
// the issuer says the slot is not (or no longer) to be served by a JIT runner
const OFF = ['SLOT_DISABLED', 'SLOT_UNKNOWN', 'RUNNER_JIT_ISSUER_NOT_CONFIGURED'];
const IDLE_SECONDS = 60;
const WAIT_SECONDS = 30;
export const LINUX_DISTRIBUTION = 'CluedCI-Linux';
export const WSL_EXE = 'C:\\Program Files\\WSL\\wsl.exe';
export const LINUX_SLOTS_ROOT = '/var/lib/clued-runner-slots';
export const LINUX_TOOL = '/opt/clued-independent-ci/resident-v1/bin/clued-runner-slots';
export const LINUX_SLOT = /^clued-ci-[a-z0-9]+(?:-[a-z0-9]+)*-linux-[0-9]{2}$/;

const fail = (code, detail) => { throw Object.assign(new Error(detail ? `${code} ${detail}` : code), { code }); };

// Back-off after the n-th failure in a row: 5, 10, 20, 40, then 60 seconds (CompanionSupervisor's).
export const backoffSeconds = n => (n <= 0 ? 0 : n >= 5 ? 60 : 5 * 2 ** (n - 1));

// { reply: SwapBroker's --runner-jit answer or null, old: the supervisor's --old-service answer } -> { action, code }
export function decide({ reply, old }) {
  if (!old || !old.slot) return { action: 'idle', code: old?.code ?? 'RUNNER_SLOT_NO_SLOT' };
  if (!reply || typeof reply !== 'object') return { action: 'retry', code: 'RUNNER_SLOT_NO_REPLY' };
  const codes = Array.isArray(reply.codes) ? reply.codes : [];
  if (reply.ok !== true && codes.some(c => OFF.includes(c))) {
    return old.disabledBySupervisor ? { action: 'restore-old', code: codes.find(c => OFF.includes(c)) } : { action: 'idle', code: codes.find(c => OFF.includes(c)) };
  }
  // the old service is in the way until it is stopped and disabled (a stopped one with an automatic start would come back at boot)
  const inTheWay = old.state !== 'stopped' || old.startType !== 'disabled';
  if (reply.ok === true || codes.includes('RUNNER_ONLINE')) {
    if (inTheWay) return old.busy ? { action: 'wait', code: 'RUNNER_SLOT_OLD_SERVICE_BUSY' } : { action: 'disable-old', code: null };
    if (reply.ok === true) return { action: 'run', code: null };
  }
  return { action: 'retry', code: codes[0] ?? 'RUNNER_SLOT_REPLY_REFUSED' };
}

// The old service's Environment lines (HKLM\...\Services\<service>\Environment) -> its hook variables only.
export function hookEnvironment(lines) {
  const out = {};
  for (const line of Array.isArray(lines) ? lines : []) {
    if (typeof line !== 'string') continue;
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const key = line.slice(0, at);
    if (HOOK.test(key)) out[key] = line.slice(at + 1);
  }
  return out;
}

export function slotLayout(slotsRoot, slot, sequence) {
  const slotDir = path.win32.join(slotsRoot, slot);
  const jobRoot = path.win32.join(slotDir, String(sequence));
  const work = path.win32.join(jobRoot, '_work');
  return { slotsRoot, slot, sequence, slotDir, jobRoot, work, tmp: path.win32.join(work, '_tmp'), npmCache: path.win32.join(work, '_npm-cache'),
    toolCache: path.win32.join(slotsRoot, 'cache', 'tool') };
}

// The same shape in CluedCI-Linux (clued-runner-slots' job_layout: the paths --launch checks the environment against).
export function linuxSlotLayout(slotsRoot, slot, sequence) {
  const slotDir = path.posix.join(slotsRoot, slot);
  const jobRoot = path.posix.join(slotDir, String(sequence));
  const work = path.posix.join(jobRoot, '_work');
  return { slotsRoot, slot, sequence, slotDir, jobRoot, work, tmp: path.posix.join(work, '_tmp'), npmCache: path.posix.join(work, '_npm-cache'),
    toolCache: path.posix.join(slotsRoot, 'cache', 'tool') };
}

// The runner's environment on top of the slot account's own (CreateEnvironmentBlock): nothing else is passed.
export function runnerEnvironment({ hooks, layout, jitConfig }) {
  for (const key of Object.keys(hooks ?? {})) if (!HOOK.test(key)) fail('RUNNER_SLOT_ENVIRONMENT_REFUSED', key);
  if (typeof jitConfig !== 'string' || jitConfig.length === 0) fail('RUNNER_SLOT_JIT_CONFIG_MISSING');
  return { ...hooks, TEMP: layout.tmp, TMP: layout.tmp, RUNNER_TOOL_CACHE: layout.toolCache, npm_config_cache: layout.npmCache, [JIT_VARIABLE]: jitConfig };
}

export const launchSpec = ({ slot, sequence, body, environment }) => ({ contract: LAUNCH_CONTRACT, slot, sequence, body, environment });

// ports: { stopped(), oldService(), requestJit(slot), prepareBody(), disableOld(old), restoreOld(old), launch(spec), sleep(seconds), log(entry) }
export async function runSlot(ports, { slotsRoot, layout: layoutOf = slotLayout }) {
  let failures = 0;
  let sequence = 0;
  const backOff = async (code, detail) => { failures += 1; ports.log({ event: 'retry', code, detail, failures }); await ports.sleep(backoffSeconds(failures)); };
  const body = async () => {
    try { return await ports.prepareBody(); } catch (error) { await backOff(error?.code ?? 'RUNNER_SLOT_BODY_FAILED', error?.message); return null; }
  };
  while (!ports.stopped()) {
    let old;
    try { old = await ports.oldService(); } catch (error) { await backOff(error?.code ?? 'RUNNER_SLOT_OLD_SERVICE_UNREADABLE', error?.message); continue; }
    let reply = null;
    if (old?.slot) {
      try { reply = await ports.requestJit(old.slot); } catch (error) { reply = null; ports.log({ event: 'jit-request-failed', code: error?.code ?? null }); }
    }
    const { action, code } = decide({ reply, old });
    if (action === 'idle') { failures = 0; await ports.sleep(IDLE_SECONDS); continue; }
    if (action === 'retry') { await backOff(code); continue; }
    if (action === 'wait') { ports.log({ event: 'wait', code }); await ports.sleep(WAIT_SECONDS); continue; }
    if (action === 'restore-old') {
      try { await ports.restoreOld(old); ports.log({ event: 'old-service-restored', service: old.service, code }); failures = 0; } catch (error) { await backOff(error?.code ?? 'RUNNER_SLOT_RESTORE_FAILED', error?.message); }
      continue;
    }
    if (action === 'disable-old') {
      // the body first: a node that cannot run a JIT runner keeps its old runner
      if (await body() === null) continue;
      try { await ports.disableOld(old); ports.log({ event: 'old-service-disabled', service: old.service }); } catch (error) { await backOff(error?.code ?? 'RUNNER_SLOT_DISABLE_FAILED', error?.message); }
      continue;
    }
    // run
    const hooks = hookEnvironment(old.environment);
    if (!hooks.ACTIONS_RUNNER_HOOK_JOB_STARTED) { await backOff('RUNNER_SLOT_HOOKS_MISSING'); continue; }
    const bodyDir = await body();
    if (bodyDir === null) continue;
    sequence += 1;
    const layout = layoutOf(slotsRoot, old.slot, sequence);
    let report;
    try {
      report = await ports.launch(launchSpec({ slot: old.slot, sequence, body: bodyDir, environment: runnerEnvironment({ hooks, layout, jitConfig: reply.encoded_jit_config }) }));
    } catch (error) { report = { ok: false, code: error?.code ?? 'RUNNER_SLOT_LAUNCH_FAILED' }; }
    ports.log({ event: 'job', sequence, runnerId: reply.runner_id ?? null, ok: report?.ok === true, code: report?.code ?? null, treeZero: report?.treeZero ?? null,
      rootRemoved: report?.rootRemoved ?? null, profileRemoved: report?.profileRemoved ?? null, exitCode: report?.exitCode ?? null });
    if (report?.ok === true) failures = 0; else await backOff(report?.code ?? 'RUNNER_SLOT_LAUNCH_FAILED');
  }
}

// An upgrade moved the node to another generation (upgradecurrent.json names it; this file lives in resident<generation>src):
// this loop ends between jobs and the service starts the new generation's file. Unreadable: not moved (the service checks it).
export function generationMoved(currentText, entryFile) {
  let generation = null;
  try { generation = JSON.parse(currentText)?.residentManifestSha256; } catch { generation = null; }
  const mine = path.win32.basename(path.win32.dirname(path.win32.dirname(entryFile)));
  return typeof generation === 'string' && /^[0-9a-f]{64}$/.test(generation) && generation !== mine;
}

// ---- the service's child: the ports are the installed binaries' verbs, JSON on stdin and the last stdout line
function verb(exe, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { windowsHide: true, maxBuffer: 1 << 20 }, (error, stdout) => {
      const line = String(stdout).trim().split(/\r?\n/).at(-1) ?? '';
      let value = null;
      try { value = JSON.parse(line); } catch { value = null; }
      if (value && typeof value === 'object') return resolve(value);
      reject(Object.assign(new Error(`${path.win32.basename(exe)} ${args[0]}: no answer`), { code: 'RUNNER_SLOT_VERB_UNANSWERED', cause: error }));
    });
    child.stdin.end(input === undefined ? '' : JSON.stringify(input));
  });
}

export function servicePorts({ root, slotsRoot }) {
  const slots = path.win32.join(root, 'bin', 'CluedRunnerSlots.exe');
  const broker = path.win32.join(root, 'bin', 'SwapBroker.exe');
  const must = (answer, code) => { if (answer?.ok !== true) fail(answer?.code ?? code); return answer; };
  return {
    stopped: () => {
      try { return generationMoved(readFileSync(path.win32.join(root, 'upgrade', 'current.json'), 'utf8'), fileURLToPath(import.meta.url)); } catch { return false; }
    },
    oldService: () => verb(slots, ['--old-service', slotsRoot]),
    requestJit: slot => verb(broker, ['--runner-jit'], { contract: JIT_REQUEST_CONTRACT, slot }),
    prepareBody: async () => must(await verb(slots, ['--prepare-body', slotsRoot]), 'RUNNER_SLOT_BODY_FAILED').body,
    disableOld: async old => must(await verb(slots, ['--old-service-disable', slotsRoot], { service: old.service }), 'RUNNER_SLOT_DISABLE_FAILED'),
    restoreOld: async old => must(await verb(slots, ['--old-service-restore', slotsRoot], { service: old.service }), 'RUNNER_SLOT_RESTORE_FAILED'),
    launch: spec => verb(slots, ['--launch', slotsRoot], spec),
    sleep: sleepSeconds,
    log: logLine,
  };
}

const sleepSeconds = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));
const logLine = entry => process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');

// One Linux slot's ports: the tool's verbs as root in CluedCI-Linux (wsl.exe --exec: no shell between), the input on stdin.
export const linuxArgs = (verbName, ...rest) => ['--distribution', LINUX_DISTRIBUTION, '--user', 'root', '--exec', '/usr/bin/python3.12', '-I', LINUX_TOOL, verbName, ...rest];

export function linuxPorts({ root, slot, exec = verb, stopped = () => false, sleep = sleepSeconds, log = logLine }) {
  if (!LINUX_SLOT.test(slot ?? '')) fail('RUNNER_SLOT_NO_SLOT', String(slot));
  const broker = path.win32.join(root, 'bin', 'SwapBroker.exe');
  const must = (answer, code) => { if (answer?.ok !== true) fail(answer?.code ?? code); return answer; };
  return {
    stopped,
    oldService: () => exec(WSL_EXE, linuxArgs('--old-service', slot)),
    requestJit: name => exec(broker, ['--runner-jit'], { contract: JIT_REQUEST_CONTRACT, slot: name }),
    prepareBody: async () => must(await exec(WSL_EXE, linuxArgs('--prepare-body', slot)), 'RUNNER_SLOT_BODY_FAILED').body,
    disableOld: async old => must(await exec(WSL_EXE, linuxArgs('--old-service-disable'), { service: old.service }), 'RUNNER_SLOT_DISABLE_FAILED'),
    restoreOld: async old => must(await exec(WSL_EXE, linuxArgs('--old-service-restore'), { service: old.service }), 'RUNNER_SLOT_RESTORE_FAILED'),
    launch: spec => exec(WSL_EXE, linuxArgs('--launch'), spec),
    sleep,
    log: entry => log({ slot, ...entry }),
  };
}

// The Linux slots of this node, found once (the tool's --slots: the distribution's old runner services); none, or no wsl.exe: none.
// An unanswered question is asked again after the back-off (the distribution may not be up yet).
export async function runLinuxSlots({ root, exec = verb, stopped = () => false, sleep = sleepSeconds, log = logLine }) {
  let slots = null;
  for (let failures = 1; slots === null && !stopped(); failures += 1) {
    try { slots = (await exec(WSL_EXE, linuxArgs('--slots')))?.slots ?? []; } catch (error) {
      if (error?.cause?.code === 'ENOENT') return [];
      log({ event: 'linux-slots-unanswered', code: error?.code ?? null, failures });
      await sleep(backoffSeconds(failures));
    }
  }
  const mine = (Array.isArray(slots) ? slots : []).filter(slot => LINUX_SLOT.test(slot));
  await Promise.all(mine.map(slot => runSlot(linuxPorts({ root, slot, exec, stopped, sleep, log }), { slotsRoot: LINUX_SLOTS_ROOT, layout: linuxSlotLayout })));
  return mine;
}

export async function main(argv) {
  const at = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const root = at('--root');
  const slotsRoot = at('--slots');
  if (!root || !slotsRoot || !path.win32.isAbsolute(root) || !path.win32.isAbsolute(slotsRoot)) fail('USAGE', 'runner-slot.mjs --root <resident root> --slots <slots root>');
  const windows = servicePorts({ root, slotsRoot });
  await Promise.all([runSlot(windows, { slotsRoot }), runLinuxSlots({ root, stopped: windows.stopped })]);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => { process.stdout.write(JSON.stringify({ event: 'exit', code: error?.code ?? 'RUNNER_SLOT_FAILED' }) + '\n'); process.exitCode = 1; });
}
