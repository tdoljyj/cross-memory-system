// The Windows runner slot loop (cbe653ca step 3; PLAN-cbe653ca-jit-runner-20261211 §2.2 Windows, §2.5). WhimwrenRunnerSlots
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
// The Linux slots (cbe653ca step 4, §2.2 Linux; PLAN-cbe653ca-s4-blockers): the same loop per Linux slot of this host in
// node-profiles.json, its verbs those of linux/bin/whimwren-runner-slots run as root in the slot's own distribution through
// WhimwrenRunnerSlots.exe --operator-wsl, the tool and its input (the launch spec with the JIT config) on stdin, never in the arguments;
// the JIT request is the same SwapBroker verb.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DEADLINE_MS, DEFAULT_REPO, fetchFleetReleaseAsset } from '../rollout/fleet/fetch.mjs';
import { PREREQ_STORE_TAG, prereqStoreName } from '../rollout/fleet/delivery-assets.mjs';
import { brandOfRoot, nodeName } from './node-names.mjs';

export const JIT_VARIABLE = 'ACTIONS_RUNNER_INPUT_JITCONFIG';
export const LAUNCH_CONTRACT = 'whimwren.independent-ci.runner-slot-launch/1';
export const JIT_REQUEST_CONTRACT = 'whimwren.independent-ci.runner-jit-request/1';
// Whimwren rename B4: the hook's settings under their new WHIMWREN_RUNNER_HOOK_ names pass too (the pre-rename names still do).
const HOOK = /^(?:ACTIONS_RUNNER_HOOK_|CLUED_RUNNER_HOOK_|WHIMWREN_RUNNER_HOOK_)[A-Z0-9_]+$/;
// the issuer says the slot is not (or no longer) to be served by a JIT runner
const OFF = ['SLOT_DISABLED', 'SLOT_UNKNOWN', 'RUNNER_JIT_ISSUER_NOT_CONFIGURED'];
const IDLE_SECONDS = 60;
const WAIT_SECONDS = 30;
export const WSL_EXE = 'C:\\Program Files\\WSL\\wsl.exe';
export const LINUX_SLOTS_ROOT = '/var/lib/whimwren-runner-slots';
export const LINUX_SLOT = /^whimwren-ci-[a-z0-9]+(?:-[a-z0-9]+)*-linux-[0-9]{2}$/;

const fail = (code, detail) => { throw Object.assign(new Error(detail ? `${code} ${detail}` : code), { code }); };
// B7-4b: the slot helper's executable is named by the node's brand, read off the resident root the caller passes.
const slotsExeOf = root => path.win32.join(root, 'bin', nodeName('WhimwrenRunnerSlots.exe', brandOfRoot(root)));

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

// The same shape in WhimwrenCI-Linux (whimwren-runner-slots' job_layout: the paths --launch checks the environment against).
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

// An upgrade moved the node to another resident build (upgradecurrent.json names it; this file lives in resident<residentSha>src):
// this loop ends between jobs and the service starts the new resident build's file. Unreadable: not moved (the service checks it).
export function residentMoved(currentText, entryFile) {
  let residentSha = null;
  try { residentSha = JSON.parse(currentText)?.residentManifestSha256; } catch { residentSha = null; }
  const mine = path.win32.basename(path.win32.dirname(path.win32.dirname(entryFile)));
  return typeof residentSha === 'string' && /^[0-9a-f]{64}$/.test(residentSha) && residentSha !== mine;
}

// ---- the service's child: the ports are the installed binaries' verbs, JSON on stdin and the last stdout line
// head: bytes sent before the JSON input (the Linux tool and its .debs, length-framed)
function verb(exe, args, input, head) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, args, { windowsHide: true, maxBuffer: 1 << 20 }, (error, stdout) => {
      const line = String(stdout).trim().split(/\r?\n/).at(-1) ?? '';
      let value = null;
      try { value = JSON.parse(line); } catch { value = null; }
      if (value && typeof value === 'object') return resolve(value);
      reject(Object.assign(new Error(`${path.win32.basename(exe)} ${args[0]}: no answer`), { code: 'RUNNER_SLOT_VERB_UNANSWERED', cause: error }));
    });
    child.stdin.end(Buffer.concat([head ?? Buffer.alloc(0), Buffer.from(input === undefined ? '' : JSON.stringify(input))]));
  });
}

export function servicePorts({ root, slotsRoot }) {
  const slots = slotsExeOf(root);
  const broker = path.win32.join(root, 'bin', 'SwapBroker.exe');
  const must = (answer, code) => { if (answer?.ok !== true) fail(answer?.code ?? code); return answer; };
  return {
    stopped: () => {
      try { return residentMoved(readFileSync(path.win32.join(root, 'upgrade', 'current.json'), 'utf8'), fileURLToPath(import.meta.url)); } catch { return false; }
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

// One Linux slot's ports: the tool's verbs as root in the slot's own distribution. A distribution is the Owner's (WSL keeps them per
// user), so the spawn is WhimwrenRunnerSlots.exe --operator-wsl, which starts wsl.exe --exec (no shell between) with the Owner's session
// token. The tool goes first on stdin (8-byte big-endian length, then its bytes) with its sha256 in the arguments; LINUX_LOADER checks
// it, keeps it as <state>/tool-<sha256> and runs it with the verb and the rest of stdin (the pinned .debs for --prepare-host, then the
// JSON input). No installed tool path: the generation in use is the one whose bytes are sent.
export const LINUX_LOADER = `import hashlib,json,os,runpy,sys;d=sys.argv[1];i=sys.stdin.buffer;n=int.from_bytes(i.read(8),'big');b=i.read(n);ok=len(b)==n and hashlib.sha256(b).hexdigest()==d;ok or (sys.stdout.write(json.dumps({'ok':False,'code':'RUNNER_SLOT_TOOL_DIGEST'})),sys.exit(1));s='/var/lib/whimwren-runner-slots';os.makedirs(s,0o755,exist_ok=True);p=s+'/tool-'+d;t=p+'.'+str(os.getpid());x=os.path.exists(p) and open(p,'rb').read()==b;x or (o:=os.fdopen(os.open(t,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,0o555),'wb'),o.write(b),o.close(),os.chmod(t,0o555),os.replace(t,p));sys.argv=[p]+sys.argv[2:];runpy.run_path(p,run_name='__main__')`;
const DISTRO = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const framed = bytes => { const h = Buffer.alloc(8); h.writeBigUInt64BE(BigInt(bytes.length)); return Buffer.concat([h, bytes]); };
const sha256Of = bytes => createHash('sha256').update(bytes).digest('hex');

export const linuxArgs = (distro, sha, verbName, ...rest) =>
  ['--operator-wsl', WSL_EXE, '--distribution', distro, '--user', 'root', '--exec', '/usr/bin/python3.12', '-I', '-c', LINUX_LOADER, sha, verbName, ...rest];

// fetchDeb(pin) -> the .deb's bytes ({ fileName, sha256, bytes } as the tool names it); each is held to its pin before it is sent.
export function linuxPorts({ root, slot, tool, exec = verb, fetchDeb = null, stopped = () => false, sleep = sleepSeconds, log = logLine }) {
  if (!LINUX_SLOT.test(slot?.name ?? '') || !DISTRO.test(slot?.distro ?? '')) fail('RUNNER_SLOT_NO_SLOT', JSON.stringify(slot ?? null));
  if (!Buffer.isBuffer(tool) || tool.length === 0) fail('RUNNER_SLOT_TOOL_MISSING');
  const { name, distro } = slot;
  const exe = slotsExeOf(root);
  const broker = path.win32.join(root, 'bin', 'SwapBroker.exe');
  const sha = sha256Of(tool);
  const head = framed(tool);
  const run = (verbName, rest, input, extra = null) => exec(exe, linuxArgs(distro, sha, verbName, ...rest), input, extra ? Buffer.concat([head, extra]) : head);
  const must = (answer, code) => { if (answer?.ok !== true) fail(answer?.code ?? code); return answer; };
  const prepareHost = async () => {
    const first = await run('--prepare-host', []);
    if (first?.ok === true) return;
    if (first?.code !== 'RUNNER_SLOT_HOST_PACKAGES_MISSING' || !Array.isArray(first.debs) || first.debs.length === 0) fail(first?.code ?? 'RUNNER_SLOT_HOST_FAILED');
    if (typeof fetchDeb !== 'function') fail('RUNNER_SLOT_HOST_DEB_UNAVAILABLE');
    const frames = [];
    for (const pin of first.debs) {
      const bytes = await fetchDeb(pin);
      if (!Buffer.isBuffer(bytes) || bytes.length !== pin.bytes || sha256Of(bytes) !== pin.sha256) fail('RUNNER_SLOT_HOST_DEB_PIN', String(pin?.fileName));
      frames.push(framed(bytes));
    }
    must(await run('--prepare-host', [], undefined, Buffer.concat(frames)), 'RUNNER_SLOT_HOST_FAILED');
  };
  return {
    stopped,
    oldService: () => run('--old-service', [name]),
    requestJit: slotName => exec(broker, ['--runner-jit'], { contract: JIT_REQUEST_CONTRACT, slot: slotName }),
    prepareBody: async () => { await prepareHost(); return must(await run('--prepare-body', [name]), 'RUNNER_SLOT_BODY_FAILED').body; },
    disableOld: async old => must(await run('--old-service-disable', [], { service: old.service }), 'RUNNER_SLOT_DISABLE_FAILED'),
    restoreOld: async old => must(await run('--old-service-restore', [], { service: old.service }), 'RUNNER_SLOT_RESTORE_FAILED'),
    launch: spec => run('--launch', [], spec),
    sleep,
    log: entry => log({ slot: name, ...entry }),
  };
}

// This node's Linux slots and their distributions (scripts/ci/self-hosted/node-profiles.json: the host's linux_runner and
// additional_linux_runners); no profile or no such host: none.
export function linuxSlotsOf(profiles, hostname) {
  const hosts = Array.isArray(profiles?.hosts) ? profiles.hosts : [];
  const want = String(hostname ?? '').toLowerCase();
  const host = hosts.find(h => typeof h?.hostname === 'string' && h.hostname.toLowerCase() === want);
  if (!host) return [];
  return [host.linux_runner, ...(Array.isArray(host.additional_linux_runners) ? host.additional_linux_runners : [])]
    .filter(r => r && typeof r.name === 'string' && typeof r.distro === 'string').map(r => ({ name: r.name, distro: r.distro }));
}

// The slots the profile names that the distribution has (the tool's --slots: its old runner services), asked once per distribution;
// no tool, no slot or no wsl.exe: none. An unanswered question (the Owner not logged on, the distribution not up) is asked again
// after the back-off.
export async function runLinuxSlots({ root, slots, tool, exec = verb, fetchDeb = null, stopped = () => false, sleep = sleepSeconds, log = logLine }) {
  const wanted = (Array.isArray(slots) ? slots : []).filter(s => LINUX_SLOT.test(s?.name ?? '') && DISTRO.test(s?.distro ?? ''));
  if (!Buffer.isBuffer(tool) || tool.length === 0 || wanted.length === 0) return [];
  const sha = sha256Of(tool);
  const head = framed(tool);
  const exe = slotsExeOf(root);
  const found = [];
  for (const distro of [...new Set(wanted.map(s => s.distro))]) {
    let present = null;
    for (let failures = 1; present === null && !stopped(); failures += 1) {
      let answer = null;
      try { answer = await exec(exe, linuxArgs(distro, sha, '--slots'), undefined, head); } catch (error) {
        if (error?.cause?.code === 'ENOENT') return [];
        answer = { ok: false, code: error?.code ?? null };
      }
      if (answer?.ok === true) { present = Array.isArray(answer.slots) ? answer.slots : []; break; }
      log({ event: 'linux-slots-unanswered', distro, code: answer?.code ?? null, failures });
      await sleep(backoffSeconds(failures));
    }
    for (const s of wanted) if (s.distro === distro && (present ?? []).includes(s.name)) found.push(s);
  }
  await Promise.all(found.map(slot => runSlot(linuxPorts({ root, slot, tool, exec, fetchDeb, stopped, sleep, log }), { slotsRoot: LINUX_SLOTS_ROOT, layout: linuxSlotLayout })));
  return found;
}

// The pinned .debs come from the fleet's shared prerequisite store (rollout/fleet/delivery-assets.mjs PREREQ_STORE_TAG), by sha256.
function storeDebs(slotsRoot) {
  return async pin => {
    if (!/^[0-9a-f]{64}$/.test(pin?.sha256 ?? '') || !Number.isSafeInteger(pin?.bytes)) fail('RUNNER_SLOT_HOST_DEB_PIN', String(pin?.fileName));
    const dir = path.win32.join(slotsRoot, 'cache', 'debs');
    await mkdir(dir, { recursive: true });
    const file = path.win32.join(dir, prereqStoreName(pin.sha256));
    const there = await fetchFleetReleaseAsset({ repository: DEFAULT_REPO, version: PREREQ_STORE_TAG, tag: PREREQ_STORE_TAG, name: prereqStoreName(pin.sha256),
      file, maxBytes: pin.bytes, deadline: Date.now() + DEFAULT_DEADLINE_MS });
    if (!there) fail('RUNNER_SLOT_HOST_DEB_UNAVAILABLE', String(pin.fileName));
    const bytes = await readFile(file);
    await rm(file, { force: true });
    return bytes;
  };
}

export async function main(argv) {
  const at = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const root = at('--root');
  const slotsRoot = at('--slots');
  if (!root || !slotsRoot || !path.win32.isAbsolute(root) || !path.win32.isAbsolute(slotsRoot)) fail('USAGE', 'runner-slot.mjs --root <resident root> --slots <slots root>');
  const windows = servicePorts({ root, slotsRoot });
  // the Linux tool and the slot profile are this generation's own files; either missing: no Linux slot runs (logged)
  const own = (relative, code) => { try { return readFileSync(new URL(relative, import.meta.url)); } catch { logLine({ event: 'linux-slots-off', code }); return null; } };
  const tool = own('../linux/bin/whimwren-runner-slots', 'RUNNER_SLOT_TOOL_MISSING');
  const profileBytes = own('../scripts/ci/self-hosted/node-profiles.json', 'RUNNER_SLOT_PROFILES_MISSING');
  let profiles = null;
  try { profiles = profileBytes && JSON.parse(profileBytes.toString('utf8')); } catch { logLine({ event: 'linux-slots-off', code: 'RUNNER_SLOT_PROFILES_UNREADABLE' }); }
  const slots = linuxSlotsOf(profiles, os.hostname());
  await Promise.all([runSlot(windows, { slotsRoot }),
    runLinuxSlots({ root, slots, tool, fetchDeb: storeDebs(slotsRoot), stopped: windows.stopped })]);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => { process.stdout.write(JSON.stringify({ event: 'exit', code: error?.code ?? 'RUNNER_SLOT_FAILED' }) + '\n'); process.exitCode = 1; });
}
