// The Windows slot supervisor (cbe653ca step 3; PLAN-cbe653ca-jit-runner-20261211 §2.2 Windows, §三 row 3): WhimwrenRunnerSlots runs
// src/runner-slot.mjs, which asks SwapBroker for one JIT config per job (verb --runner-jit) and has the supervisor run the runner in a
// fresh job root, profile and job object (verb --launch). Here, offline and not elevated:
//   - the decisions of runner-slot.mjs (slot off: nothing; slot on: old service off, JIT; slot off again: old service back);
//   - two jobs in a row through runSlot and the supervisor's own job code (RunnerSlotSupervisor.cs with CompanionJobHost.cs, compiled
//     into RunnerSlotPureTests.exe --job): a fake runner leaves markers in the work root, USERPROFILE and TEMP and a detached process;
//     the second job sees none of it, the process is gone, the runner's environment holds the hook variables and the JIT config, and
//     its command line does not hold the config;
//   - the supervisor's pure checks (RunnerSlotPureTests.cs) and SwapBroker's runner-jit request, signed as the renewal is and verified
//     by the issuing Worker's own verifier (scripts/ci/runner-jit/worker.ts);
//   - the generic upgrade routes a node without the supervisor to the reinstall that installs it (rollout/fleet/upgrade.mjs);
//   - CompanionJobHost.cs, which the supervisor compiles in, still builds alone with the frozen recipe and behaves as before.
// What needs LocalSystem, LogonUser and a real slot account (the profile and its credential store, password rotation, ACLs, deny ACEs,
// the old service) runs only on a node: the fake runner itself stores and looks for a cmdkey credential when it runs as whimwren-runner.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { JIT_VARIABLE, LAUNCH_CONTRACT, LINUX_LOADER, LINUX_SLOTS_ROOT, WSL_EXE, backoffSeconds, decide, residentMoved, hookEnvironment, launchSpec,
  linuxPorts, linuxSlotLayout, linuxSlotsOf, runLinuxSlots, runSlot, runnerEnvironment, slotLayout } from '../src/runner-slot.mjs';
import { sourceHashOf } from '../rollout/fleet/install.mjs';
import { buildUniversal } from '../rollout/fleet/universal.mjs';
import { upgradeNode } from '../rollout/fleet/upgrade.mjs';
import { brokerFixture, fixtureRepo, fleetFacts, nodeSite, sha, tempDir } from '../rollout/fleet/test/fleet-fixtures.mjs';
import { removeTestDirectory } from '../../../scripts/ci/test-temp-cleanup.mjs';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const here = path.dirname(fileURLToPath(import.meta.url));
const windowsDir = path.join(here, '..', 'windows');
const framework = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const SLOT = 'whimwren-ci-test-win-01';
const SERVICE = `actions.runner.tdoljyj-cross-memory-system.${SLOT}`;
const HOOKS = { ACTIONS_RUNNER_HOOK_JOB_STARTED: 'C:\\whimwren-ci\\hooks\\clued-runner-job-started.ps1', CLUED_RUNNER_HOOK_REPOSITORY: 'tdoljyj/cross-memory-system',
  CLUED_RUNNER_HOOK_ENFORCE: '1' };

async function scratch(t, name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `whimwren-${name}-`));
  t.after(() => removeTestDirectory(dir));
  return dir;
}

const old = (over = {}) => ({ slot: SLOT, service: SERVICE, state: 'stopped', startType: 'disabled', busy: false, disabledBySupervisor: true,
  environment: Object.entries(HOOKS).map(([k, v]) => `${k}=${v}`), ...over });
const issued = config => ({ ok: true, codes: [], encoded_jit_config: config, runner_id: 7 });
const refused = (...codes) => ({ ok: false, codes, encoded_jit_config: null, runner_id: null });

test('decide: a slot that is off does nothing; on, the idle old service is stopped first; off again, the old service comes back', () => {
  // off (enabled=false) and never switched by this supervisor: nothing at all, the old runner keeps working
  assert.equal(decide({ reply: refused('SLOT_DISABLED'), old: old({ state: 'running', startType: 'auto', disabledBySupervisor: false }) }).action, 'idle');
  assert.equal(decide({ reply: refused('SLOT_UNKNOWN'), old: old({ state: 'running', disabledBySupervisor: false }) }).action, 'idle');
  assert.equal(decide({ reply: refused('RUNNER_JIT_ISSUER_NOT_CONFIGURED'), old: old({ state: 'running', disabledBySupervisor: false }) }).action, 'idle');
  // on: the old registration is online (409) while the old service runs; idle -> it is stopped and disabled; busy -> wait for its job
  assert.equal(decide({ reply: refused('RUNNER_ONLINE'), old: old({ state: 'running', disabledBySupervisor: false }) }).action, 'disable-old');
  assert.equal(decide({ reply: refused('RUNNER_ONLINE'), old: old({ state: 'running', busy: true, disabledBySupervisor: false }) }).action, 'wait');
  // a config issued while the old service still runs is not used (it heals as an offline leftover on the next request)
  assert.equal(decide({ reply: issued('x'), old: old({ state: 'running', disabledBySupervisor: false }) }).action, 'disable-old');
  // on, old service stopped: run the job
  assert.equal(decide({ reply: issued('x'), old: old() }).action, 'run');
  // switched off again after this supervisor disabled the old service: restore it (§2.5 item 3, the rollback)
  assert.equal(decide({ reply: refused('SLOT_DISABLED'), old: old() }).action, 'restore-old');
  assert.equal(decide({ reply: refused('SLOT_DISABLED', 'TIME_INVALID'), old: old() }).action, 'restore-old');
  // anything else is retried with back-off, the old service untouched
  for (const codes of [['TIME_INVALID'], ['SIGNATURE_INVALID'], ['GITHUB_UNAVAILABLE'], ['RUNNER_JIT_ISSUER_UNAVAILABLE']]) {
    assert.equal(decide({ reply: refused(...codes), old: old({ state: 'running', disabledBySupervisor: false }) }).action, 'retry', codes.join());
  }
  // no slot service on this node: nothing
  assert.equal(decide({ reply: null, old: { slot: null } }).action, 'idle');
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(backoffSeconds), [5, 10, 20, 40, 60, 60]);
  // an upgrade moved the node to another resident build: the loop ends between jobs, the service starts the new build's file
  const entry = path.win32.join('C:', 'ProgramData', 'WhimwrenIndependentCI', 'resident', 'resident', 'a'.repeat(64), 'src', 'runner-slot.mjs');
  assert.equal(residentMoved(JSON.stringify({ residentManifestSha256: 'a'.repeat(64) }), entry), false);
  assert.equal(residentMoved(JSON.stringify({ residentManifestSha256: 'b'.repeat(64) }), entry), true);
  assert.equal(residentMoved('not json', entry), false);
  assert.equal(residentMoved('{}', entry), false);
});

test('environment: only the hook variables, TEMP/TMP in the work root, the tool cache, the npm cache and the JIT config', () => {
  const hooks = hookEnvironment(['ACTIONS_RUNNER_HOOK_JOB_STARTED=C:\\h.ps1', 'CLUED_RUNNER_HOOK_TOKEN_FILE=C:\\t', 'PATH=C:\\evil',
    'GITHUB_TOKEN=nope', 'ACTIONS_RUNNER_INPUT_JITCONFIG=smuggled', 'RUNNER_ALLOW_RUNASROOT=1', 'broken']);
  assert.deepEqual(hooks, { ACTIONS_RUNNER_HOOK_JOB_STARTED: 'C:\\h.ps1', CLUED_RUNNER_HOOK_TOKEN_FILE: 'C:\\t' });
  const layout = slotLayout('C:\\whimwren-ci\\slots', SLOT, 3);
  assert.equal(layout.jobRoot, `C:\\whimwren-ci\\slots\\${SLOT}\\3`);
  assert.equal(layout.tmp, `C:\\whimwren-ci\\slots\\${SLOT}\\3\\_work\\_tmp`);
  const env = runnerEnvironment({ hooks, layout, jitConfig: 'Y29uZmln' });
  assert.deepEqual(Object.keys(env).sort(), ['ACTIONS_RUNNER_HOOK_JOB_STARTED', 'ACTIONS_RUNNER_INPUT_JITCONFIG', 'CLUED_RUNNER_HOOK_TOKEN_FILE',
    'RUNNER_TOOL_CACHE', 'TEMP', 'TMP', 'npm_config_cache']);
  assert.equal(env.TEMP, layout.tmp); assert.equal(env.TMP, layout.tmp);
  assert.equal(env.RUNNER_TOOL_CACHE, 'C:\\whimwren-ci\\slots\\cache\\tool');
  assert.equal(env.npm_config_cache, `C:\\whimwren-ci\\slots\\${SLOT}\\3\\_work\\_npm-cache`);
  const spec = launchSpec({ slot: SLOT, sequence: 3, body: 'C:\\whimwren-ci\\slots\\runner-bin\\' + 'a'.repeat(64), environment: env });
  assert.equal(spec.contract, LAUNCH_CONTRACT);
  assert.deepEqual(Object.keys(spec).sort(), ['body', 'contract', 'environment', 'sequence', 'slot']);
  assert.equal(spec.environment[JIT_VARIABLE], 'Y29uZmln');
  assert.throws(() => runnerEnvironment({ hooks: { PATH: 'x' }, layout, jitConfig: 'Y29uZmln' }), /RUNNER_SLOT_ENVIRONMENT_REFUSED/);
  assert.throws(() => runnerEnvironment({ hooks, layout, jitConfig: '' }), /RUNNER_SLOT_JIT_CONFIG_MISSING/);
});

test('environment: Whimwren rename B4: the hook settings under their new WHIMWREN_RUNNER_HOOK_ names pass with the old ones', () => {
  const hooks = hookEnvironment(['ACTIONS_RUNNER_HOOK_JOB_STARTED=C:\\h.ps1', 'WHIMWREN_RUNNER_HOOK_APP_ID=5231716',
    'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE=C:\\k.pem', 'CLUED_RUNNER_HOOK_APP_ID=5231716', 'CLUED_RUNNER_HOOK_APP_KEY_FILE=C:\\k.pem',
    'WHIMWREN_RUNNER_HOOK_=empty-suffix', 'whimwren_runner_hook_app_id=lower', 'WHIMWREN_OTHER=x']);
  assert.deepEqual(hooks, { ACTIONS_RUNNER_HOOK_JOB_STARTED: 'C:\\h.ps1', WHIMWREN_RUNNER_HOOK_APP_ID: '5231716',
    WHIMWREN_RUNNER_HOOK_APP_KEY_FILE: 'C:\\k.pem', CLUED_RUNNER_HOOK_APP_ID: '5231716', CLUED_RUNNER_HOOK_APP_KEY_FILE: 'C:\\k.pem' });
  const env = runnerEnvironment({ hooks, layout: slotLayout('C:\\whimwren-ci\\slots', SLOT, 1), jitConfig: 'Y29uZmln' });
  assert.equal(env.WHIMWREN_RUNNER_HOOK_APP_ID, '5231716');
  assert.equal(env.WHIMWREN_RUNNER_HOOK_APP_KEY_FILE, 'C:\\k.pem');
  assert.throws(() => runnerEnvironment({ hooks: { WHIMWREN_OTHER: 'x' }, layout: slotLayout('C:\\whimwren-ci\\slots', SLOT, 1), jitConfig: 'Y29uZmln' }),
    /RUNNER_SLOT_ENVIRONMENT_REFUSED/);
});

test('runSlot: off -> nothing touched; on -> the old service is disabled before the first job, after the body is ready; off -> restored', async () => {
  const calls = [];
  let state = old({ state: 'running', startType: 'auto', disabledBySupervisor: false });
  const replies = [refused('SLOT_DISABLED'), refused('RUNNER_ONLINE'), issued('YQ=='), refused('SLOT_DISABLED')];
  let turn = 0;
  const ports = {
    stopped: () => turn >= replies.length,
    oldService: async () => state,
    requestJit: async slot => { calls.push(`jit:${slot}`); return replies[turn++]; },
    prepareBody: async () => { calls.push('body'); return 'C:\\whimwren-ci\\slots\\runner-bin\\' + 'b'.repeat(64); },
    disableOld: async o => { calls.push(`disable:${o.service}`); state = old(); },
    restoreOld: async o => { calls.push(`restore:${o.service}`); state = old({ state: 'running', startType: 'auto', disabledBySupervisor: false }); },
    launch: async spec => { calls.push(`launch:${spec.sequence}:${Object.keys(spec.environment).includes(JIT_VARIABLE)}`); return { ok: true }; },
    sleep: async () => {}, log: () => {},
  };
  await runSlot(ports, { slotsRoot: 'C:\\whimwren-ci\\slots' });
  assert.deepEqual(calls, [`jit:${SLOT}`, `jit:${SLOT}`, 'body', `disable:${SERVICE}`, `jit:${SLOT}`, 'body', 'launch:1:true', `jit:${SLOT}`, `restore:${SERVICE}`]);
});

test('runSlot: a carrier body that cannot be prepared leaves the old service running', async () => {
  const calls = [];
  let turn = 0;
  await runSlot({
    stopped: () => turn >= 2, oldService: async () => old({ state: 'running', disabledBySupervisor: false }),
    requestJit: async () => { turn++; return refused('RUNNER_ONLINE'); },
    prepareBody: async () => { calls.push('body'); throw Object.assign(new Error('carrier missing'), { code: 'RUNNER_SLOT_CARRIER_MISSING' }); },
    disableOld: async () => calls.push('disable'), restoreOld: async () => calls.push('restore'), launch: async () => calls.push('launch'),
    sleep: async () => {}, log: () => {},
  }, { slotsRoot: 'C:\\whimwren-ci\\slots' });
  assert.deepEqual(calls, ['body', 'body']);
});

// ---- the Linux slots (cbe653ca step 4): the same loop, the verbs of linux/bin/whimwren-runner-slots as root in the slot's distribution,
// through WhimwrenRunnerSlots.exe --operator-wsl (wsl.exe with the Owner's session token: LocalSystem sees no per-user distribution);
// the tool itself goes first on stdin, its sha256 in the arguments, a fixed loader checks it (PLAN-cbe653ca-s4-blockers §3)
const LINUX_SLOT = 'whimwren-ci-company-linux-01';
const LINUX_SERVICE = `actions.runner.tdoljyj-cross-memory-system.${LINUX_SLOT}.service`;
const LINUX_HOOKS = ['ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/clued-runner-hook/clued-runner-job-started.sh', 'CLUED_RUNNER_HOOK_ENFORCE=1'];
const TOOL_BYTES = await fs.readFile(new URL('../linux/bin/whimwren-runner-slots', import.meta.url));
const TOOL_SHA = createHash('sha256').update(TOOL_BYTES).digest('hex');
const verbOf = args => args[args.indexOf('-c') + 3];
const framed = bytes => { const h = Buffer.alloc(8); h.writeBigUInt64BE(BigInt(bytes.length)); return Buffer.concat([h, bytes]); };

test('Linux slot: through WhimwrenRunnerSlots --operator-wsl into the slot\'s own distribution, the tool on stdin, the JIT config never in arguments', async () => {
  const seen = [];
  let state = { ok: true, slot: LINUX_SLOT, service: LINUX_SERVICE, state: 'running', startType: 'auto', busy: false, disabledBySupervisor: false, environment: LINUX_HOOKS };
  const replies = [refused('RUNNER_ONLINE'), issued('c2VjcmV0LWppdA=='), refused('SLOT_DISABLED')];
  let turn = 0;
  const exec = async (exe, args, input, head) => {
    seen.push({ exe, args, input, head });
    if (exe.endsWith('SwapBroker.exe')) return replies[turn++];
    const verbName = verbOf(args);
    if (verbName === '--old-service') return state;
    if (verbName === '--prepare-host') return { ok: true, code: null };
    if (verbName === '--prepare-body') return { ok: true, body: `${LINUX_SLOTS_ROOT}/runner-bin/${'c'.repeat(64)}` };
    if (verbName === '--old-service-disable') { state = { ...state, state: 'stopped', startType: 'disabled', disabledBySupervisor: true }; return { ok: true }; }
    if (verbName === '--old-service-restore') { state = { ...state, state: 'running', startType: 'auto', disabledBySupervisor: false }; return { ok: true }; }
    if (verbName === '--launch') return { ok: true, treeZero: true, rootRemoved: true, profileRemoved: true, exitCode: 0 };
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const ports = linuxPorts({ root: 'C:\\r', slot: { name: LINUX_SLOT, distro: 'X-Linux' }, tool: TOOL_BYTES, exec, stopped: () => turn >= replies.length,
    sleep: async () => {}, log: () => {} });
  await runSlot(ports, { slotsRoot: LINUX_SLOTS_ROOT, layout: linuxSlotLayout });
  const linux = seen.filter(s => !s.exe.endsWith('SwapBroker.exe'));
  // (b) the spawn is the supervisor's --operator-wsl, never wsl.exe itself
  for (const s of linux) {
    assert.equal(s.exe, 'C:\\r\\bin\\WhimwrenRunnerSlots.exe');
    assert.deepEqual(s.args.slice(0, 2), ['--operator-wsl', WSL_EXE]);
  }
  assert.ok(!seen.some(s => s.exe === WSL_EXE));
  // (a) the distribution is the slot's own
  for (const s of linux) assert.deepEqual(s.args.slice(2, 12), ['--distribution', 'X-Linux', '--user', 'root', '--exec', '/usr/bin/python3.12', '-I', '-c', LINUX_LOADER, TOOL_SHA]);
  // (c) stdin starts with the tool's bytes (length-framed), their sha256 in the arguments; no installed tool path anywhere
  for (const s of linux) {
    assert.ok(Buffer.isBuffer(s.head) && s.head.subarray(0, 8 + TOOL_BYTES.length).equals(framed(TOOL_BYTES)));
    assert.ok(!s.args.some(a => a.includes('/opt/whimwren-independent-ci')), s.args.join(' '));
  }
  assert.ok(!LINUX_LOADER.includes('"') && !LINUX_LOADER.includes('\n') && !LINUX_LOADER.includes('\\'));
  assert.deepEqual(linux.map(s => verbOf(s.args)), ['--old-service', '--prepare-host', '--prepare-body', '--old-service-disable', '--old-service',
    '--prepare-host', '--prepare-body', '--launch', '--old-service', '--old-service-restore']);
  for (const s of seen) assert.ok(!s.args.some(a => a.includes('c2VjcmV0LWppdA')), s.args.join(' '));
  const launched = linux.find(s => verbOf(s.args) === '--launch').input;
  assert.equal(launched.environment[JIT_VARIABLE], 'c2VjcmV0LWppdA==');
  assert.equal(launched.environment.TEMP, `${LINUX_SLOTS_ROOT}/${LINUX_SLOT}/1/_work/_tmp`);
  assert.equal(launched.environment.npm_config_cache, `${LINUX_SLOTS_ROOT}/${LINUX_SLOT}/1/_work/_npm-cache`);
  assert.equal(launched.environment.RUNNER_TOOL_CACHE, `${LINUX_SLOTS_ROOT}/cache/tool`);
  assert.equal(launched.environment.ACTIONS_RUNNER_HOOK_JOB_STARTED, '/opt/clued-runner-hook/clued-runner-job-started.sh');
  // the JIT request is SwapBroker's, for this slot
  assert.deepEqual(seen.filter(s => s.exe.endsWith('SwapBroker.exe')).map(s => s.input.slot), [LINUX_SLOT, LINUX_SLOT, LINUX_SLOT]);
  assert.throws(() => linuxPorts({ root: 'C:\\r', slot: { name: 'whimwren-ci-company-win-01', distro: 'X-Linux' }, tool: TOOL_BYTES, exec }), /RUNNER_SLOT_NO_SLOT/);
  assert.throws(() => linuxPorts({ root: 'C:\\r', slot: { name: LINUX_SLOT, distro: 'a b' }, tool: TOOL_BYTES, exec }), /RUNNER_SLOT_NO_SLOT/);
});

test('Linux slot: host packages missing in the distribution: the pinned .debs the tool names are fetched and sent framed after the tool', async () => {
  const deb = Buffer.from('a deb');
  const pin = { fileName: 'uidmap_1_amd64.deb', sha256: createHash('sha256').update(deb).digest('hex'), bytes: deb.length };
  const heads = [];
  const fetched = [];
  const exec = async (exe, args, input, head) => {
    if (verbOf(args) === '--prepare-host') { heads.push(head); return heads.length === 1 ? { ok: false, code: 'RUNNER_SLOT_HOST_PACKAGES_MISSING', debs: [pin] } : { ok: true, code: null }; }
    if (verbOf(args) === '--prepare-body') return { ok: true, body: `${LINUX_SLOTS_ROOT}/runner-bin/${'c'.repeat(64)}` };
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  const ports = linuxPorts({ root: 'C:\\r', slot: { name: LINUX_SLOT, distro: 'WhimwrenCI-Linux' }, tool: TOOL_BYTES, exec,
    fetchDeb: async p => { fetched.push(p); return deb; } });
  assert.equal(await ports.prepareBody(), `${LINUX_SLOTS_ROOT}/runner-bin/${'c'.repeat(64)}`);
  assert.deepEqual(fetched, [pin]);
  assert.ok(heads[0].equals(framed(TOOL_BYTES)));
  assert.ok(heads[1].equals(Buffer.concat([framed(TOOL_BYTES), framed(deb)])));
  // a fetched file that is not the pin is never sent
  const bad = linuxPorts({ root: 'C:\\r', slot: { name: LINUX_SLOT, distro: 'WhimwrenCI-Linux' }, tool: TOOL_BYTES, exec: async (exe, args) => ({ ok: false, code: 'RUNNER_SLOT_HOST_PACKAGES_MISSING', debs: [pin] }),
    fetchDeb: async () => Buffer.from('other') });
  await assert.rejects(bad.prepareBody(), /RUNNER_SLOT_HOST_DEB_PIN/);
});

test('Linux slots: the node\'s slots and their distribution from node-profiles.json; found by the tool --slots per distribution; none: nothing runs', async () => {
  const profiles = JSON.parse(await fs.readFile(new URL('../../../scripts/ci/self-hosted/node-profiles.json', import.meta.url), 'utf8'));
  const host = profiles.hosts.find(h => h.linux_runner);
  const mine = linuxSlotsOf(profiles, host.hostname.toLowerCase());
  assert.deepEqual(mine, [host.linux_runner, ...(host.additional_linux_runners ?? [])].map(r => ({ name: r.name, distro: r.distro })));
  assert.deepEqual(linuxSlotsOf(profiles, 'NO-SUCH-HOST'), []);
  assert.deepEqual(linuxSlotsOf(null, host.hostname), []);
  const slots = [{ name: LINUX_SLOT, distro: 'WhimwrenCI-Linux' }, { name: 'whimwren-ci-company-linux-02', distro: 'WhimwrenCI-Linux' }];
  // no tool or no slot: nothing is asked
  const asked = [];
  const ask = async (exe, args) => { asked.push(args); return { ok: true, slots: [] }; };
  assert.deepEqual(await runLinuxSlots({ root: 'C:\\r', slots, tool: null, exec: ask, sleep: async () => {}, log: () => {} }), []);
  assert.deepEqual(await runLinuxSlots({ root: 'C:\\r', slots: [], tool: TOOL_BYTES, exec: ask, sleep: async () => {}, log: () => {} }), []);
  assert.deepEqual(asked, []);
  // the Owner not logged on (the supervisor's refusal) or no answer: asked again after the back-off; a slot the distribution lacks
  // or one not in the profile is never run
  let n = 0;
  const found = await runLinuxSlots({ root: 'C:\\r', slots, tool: TOOL_BYTES, stopped: () => n > 2, sleep: async () => {}, log: () => {},
    exec: async (exe, args) => {
      n += 1;
      assert.equal(verbOf(args), '--slots'); assert.equal(args[3], 'WhimwrenCI-Linux');
      if (n === 1) return { ok: false, code: 'RUNNER_SLOT_OPERATOR_NOT_LOGGED_ON' };
      if (n === 2) throw Object.assign(new Error('no answer'), { code: 'RUNNER_SLOT_VERB_UNANSWERED' });
      return { ok: true, slots: [LINUX_SLOT, 'whimwren-ci-company-linux-07', 'whimwren-ci-company-win-01'] };
    } });
  assert.deepEqual(found, [{ name: LINUX_SLOT, distro: 'WhimwrenCI-Linux' }]);
});

// ---- the supervisor's own code, compiled ----
let compiled = null;
after(() => compiled && removeTestDirectory(compiled.dir));
async function harness(t) {
  if (compiled) return compiled;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-runner-slot-cs-'));
  const out = path.join(dir, 'runner-slot-pure.exe');
  const refs = ['System.dll', 'System.Core.dll', 'System.ServiceProcess.dll', 'System.Web.Extensions.dll'].map(n => `/reference:${path.join(framework, n)}`);
  const files = ['RunnerSlotSupervisor.cs', 'CompanionJobHost.cs', 'RunnerSlotPureTests.cs'].map(n => path.join(windowsDir, n));
  try {
    await exec(path.join(framework, 'csc.exe'), ['/nologo', '/noconfig', '/target:exe', '/platform:x64', '/main:RunnerSlotPureTests', ...refs, `/out:${out}`, ...files],
      { windowsHide: true });
  } catch (error) { throw new Error(`csc: ${error.stdout}${error.stderr}`); }
  compiled = { dir, exe: out };
  return compiled;
}

test('RunnerSlotPureTests.cs: the supervisor\'s pure checks pass', { skip: !windows }, async t => {
  const { exe } = await harness(t);
  const { stdout } = await exec(exe, [], { windowsHide: true });
  assert.match(stdout, /"status":"RUNNER_SLOT_PURE_PASS"/, stdout);
  t.diagnostic(stdout.trim());
});

function run(exe, args, input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

test('two jobs in a row: job 2 sees nothing job 1 left (work root, USERPROFILE, TEMP), its detached process is gone; hooks reach the runner',
  { skip: !windows }, async t => {
    const { exe } = await harness(t);
    const slotsRoot = await scratch(t, 'runner-slots');
    // the fake body: node.exe as bin\Runner.Listener.exe and the fake runner as run.js ("Runner.Listener.exe run", node resolves run to run.js)
    const body = path.join(slotsRoot, 'runner-bin', 'c'.repeat(64));
    await fs.mkdir(path.join(body, 'bin'), { recursive: true });
    await fs.copyFile(process.execPath, path.join(body, 'bin', 'Runner.Listener.exe'));
    await fs.copyFile(path.join(here, 'fixtures', 'runner-slot-fake-runner.mjs'), path.join(body, 'run.js'));
    await fs.writeFile(path.join(body, 'package.json'), '{"type":"module"}');
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^NODE_/i.test(k)));
    const reports = [], logs = [];
    let job = 0, look = [], childPid = null;
    await runSlot({
      stopped: () => job >= 2,
      oldService: async () => old(),
      requestJit: async () => {
        job += 1;
        return issued(Buffer.from(JSON.stringify(job === 1 ? { job } : { job, look, childPid })).toString('base64'));
      },
      prepareBody: async () => body,
      disableOld: async () => assert.fail('the old service is already disabled'), restoreOld: async () => assert.fail('no restore'),
      launch: async spec => {
        const r = await run(exe, ['--job', slotsRoot], JSON.stringify(spec), env);
        assert.equal(r.code, 0, r.stdout + r.stderr);
        const report = JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1));
        reports.push(report);
        const line = (await fs.readFile(path.join(slotsRoot, SLOT, 'job.log'), 'utf8')).trim().split(/\r?\n/).at(-1);
        logs.push(JSON.parse(line));
        if (job === 1) { look = logs[0].markers; childPid = logs[0].childPid; }
        return report;
      },
      sleep: async () => {}, log: () => {},
    }, { slotsRoot });
    assert.equal(reports.length, 2);
    for (const report of reports) {
      assert.equal(report.ok, true, JSON.stringify(report));
      assert.equal(report.treeZero, true, JSON.stringify(report));
      assert.equal(report.rootRemoved, true, JSON.stringify(report));
      assert.equal(report.profileRemoved, true, JSON.stringify(report));
    }
    const [one, two] = logs;
    assert.equal(one.job, 1); assert.equal(two.job, 2);
    // job 1 left its markers where a job can write, and a detached process; after job 1 none of them exists
    assert.equal(one.markers.length, 3);
    assert.ok(one.markers[0].startsWith(path.join(slotsRoot, SLOT, '1') + path.sep), one.markers[0]);
    assert.ok(Number.isInteger(one.childPid));
    for (const file of one.markers) assert.equal(existsSync(file), false, file);
    assert.equal(alive(one.childPid), false, 'the detached process of job 1 outlived its job');
    // job 2 sees none of it
    assert.deepEqual(two.seen, []);
    assert.equal(two.childAlive, false);
    // the runner's environment: the hook variables and the JIT config; TEMP/TMP in its work root; the config is not on its command line
    for (const log of logs) {
      assert.deepEqual(log.hooks, HOOKS);
      assert.equal(log.jitInEnvironment, true);
      assert.equal(log.temp, path.join(slotsRoot, SLOT, String(log.job), '_work', '_tmp'));
      assert.equal(log.tmp, log.temp);
      assert.equal(log.script, 'run'); assert.deepEqual(log.args, []);   // node resolves "run" to run.js; argv keeps what was given
      assert.equal(log.cwd, path.join(slotsRoot, SLOT, String(log.job)));
    }
    for (const [i, report] of reports.entries()) {
      assert.equal(report.commandLine, '"' + path.join(slotsRoot, SLOT, String(i + 1), 'bin', 'Runner.Listener.exe') + '" run');
    }
    assert.ok(!JSON.stringify(reports).includes(Buffer.from('{"job":1}').toString('base64')), 'the report repeats the JIT config');
    assert.deepEqual((await fs.readdir(path.join(slotsRoot, SLOT))).filter(n => /^\d+$/.test(n)), []);
  });

test('the launch refuses what the supervisor did not set: an extra variable, a job root outside the slots root, a config on argv', { skip: !windows }, async t => {
  const { exe } = await harness(t);
  const slotsRoot = await scratch(t, 'runner-slots-refuse');
  const layout = slotLayout(slotsRoot, SLOT, 1);
  const good = launchSpec({ slot: SLOT, sequence: 1, body: path.join(slotsRoot, 'runner-bin', 'd'.repeat(64)),
    environment: runnerEnvironment({ hooks: HOOKS, layout, jitConfig: 'eA==' }) });
  const cases = [
    [{ ...good, environment: { ...good.environment, PATH: 'C:\\evil' } }, 'RUNNER_SLOT_LAUNCH_ENVIRONMENT'],
    [{ ...good, environment: { ...good.environment, TEMP: 'C:\\Windows\\Temp' } }, 'RUNNER_SLOT_LAUNCH_ENVIRONMENT'],
    [{ ...good, slot: '..\\..\\x' }, 'RUNNER_SLOT_LAUNCH_SLOT'],
    [{ ...good, body: 'C:\\Windows' }, 'RUNNER_SLOT_LAUNCH_BODY'],
    [{ ...good, extra: 1 }, 'RUNNER_SLOT_LAUNCH_KEYS'],
  ];
  for (const [spec, code] of cases) {
    const r = await run(exe, ['--job', slotsRoot], JSON.stringify(spec), process.env);
    assert.notEqual(r.code, 0);
    assert.equal(JSON.parse(r.stdout.trim().split(/\r?\n/).at(-1)).code, code, r.stdout);
  }
});

// ---- SwapBroker runner-jit ----
const workerTs = path.join(here, '..', '..', '..', 'scripts', 'ci', 'runner-jit', 'worker.ts');

test('SwapBroker runner-jit: the request is signed as the renewal is, and the issuing Worker\'s own verifier accepts it', { skip: !windows || !existsSync(workerTs) }, async t => {
  const broker = await brokerFixture(t);
  const { stdout } = await exec(broker, ['--runner-jit-sample', SLOT], { windowsHide: true });
  const body = JSON.parse(stdout.trim());
  const worker = await import(pathToFileURL(workerTs).href);
  assert.deepEqual(Object.keys(body).sort(), ['contract', 'identity_fingerprint', 'identity_public_jwk', 'issued_at', 'signature', 'slot']);
  assert.equal(body.contract, 'clued.ci-runner-jit/1');
  assert.equal(body.slot, SLOT);
  assert.equal(await worker.identityFingerprint(body.identity_public_jwk), body.identity_fingerprint);
  const { signature, ...unsigned } = body;
  const bytes = new TextEncoder().encode(worker.canonicalJson(unsigned));
  assert.equal(await worker.verifyIdentitySignature(body.identity_public_jwk, body.identity_fingerprint, signature, bytes), true);
  // the fingerprint is the renewal's (sha256 of the canonical public JWK)
  const { crv, kty, x, y } = body.identity_public_jwk;
  assert.equal(createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('hex'), body.identity_fingerprint);
  // a changed slot no longer verifies
  const moved = new TextEncoder().encode(worker.canonicalJson({ ...unsigned, slot: 'whimwren-ci-test-win-02' }));
  assert.equal(await worker.verifyIdentitySignature(body.identity_public_jwk, body.identity_fingerprint, signature, moved), false);
});

// ---- the generic upgrade: the supervisor arrives by reinstall ----
// A package that carries windows/RunnerSlotSupervisor.cs: a node whose receipt pins this supervisor (exe and source) upgrades in place;
// a node without the pins (every node installed before it) is routed to the reinstall that installs the service, nothing requested;
// a pinned exe that changed is refused like the companion supervisor's.
test('upgrade.mjs: the supervisor arrives by the reinstall; a node that has it upgrades in place', async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const d = await tempDir(t, 'slotupg');
  const built = await buildUniversal({ repo, commit, version: 'g000024', out: path.join(d, 'out') });
  const release = JSON.parse(await fs.readFile(built.release, 'utf8'));
  const decision = randomUUID(), receiptRef = randomUUID();
  const draft = { contract: 'whimwren.independent-ci.fleet-node-acceptance/1', version: release.source.version, archive_sha256: release.source.archive_sha256,
    commit, repository: 'tdoljyj/cross-memory-system', cluedDecision: decision.slice(0, 8), acceptedAt: '2026-11-13T00:00:00Z', firstInstallKitSha256: 'd'.repeat(64),
    fleetRefs: { sourceAcceptanceRef: fleet.sourceAcceptanceRef, hostQualificationRef: fleet.hostQualificationRef, ownerAuthorizationRef: decision,
      publisherQualificationRef: decision, ownerPackageAcceptanceRef: decision, installationReceiptRef: receiptRef, ownerDecisionRef: decision, ownerReceiptRef: receiptRef,
      formalRoles: fleet.formalRoles } };
  const acceptance = { ...draft, ciSourceManifestSha256: (await sourceHashOf({ artifactPath: built.tar, artifactSha256: release.source.archive_sha256, acceptance: draft })).ciSourceManifestSha256 };
  let seq = 0;
  const attempt = async (letter, change) => {
    const n = await nodeSite(t, letter, fleet, { now: Date.parse('2026-11-27T00:00:00Z') });
    const receiptFile = path.join(n.root, 'install', 'install-receipt.json');
    const receipt = JSON.parse(await fs.readFile(receiptFile, 'utf8'));
    await change(n, receipt);
    const bytes = JSON.stringify(receipt);
    await fs.writeFile(receiptFile, bytes);
    const curFile = path.join(n.root, 'upgrade', 'current.json');
    await fs.writeFile(curFile, JSON.stringify({ ...JSON.parse(await fs.readFile(curFile, 'utf8')), installReceiptSha256: sha(bytes) }));
    const calls = [];
    const r = await upgradeNode({ artifactPath: built.tar, artifactSha256: release.source.archive_sha256, acceptance, root: n.root, workDir: path.join(n.dir, `upgrade-${seq += 1}`),
      now: Date.parse('2026-11-27T00:01:00Z'),
      request: async a => { calls.push(a); return { status: 'UPGRADE_REQUESTED', requestId: randomUUID(), requestFile: 'inbox\\fixture.json' }; } });
    return { r, calls };
  };
  const pinned = await attempt('a', () => {});
  assert.equal(pinned.r.capabilities.runnerSlots, 'SATISFIED', JSON.stringify(pinned.r).slice(0, 1500));
  assert.equal(pinned.r.capabilities.complete, true);
  assert.equal(pinned.r.status, 'FLEET_NODE_UPGRADE_REQUESTED', JSON.stringify(pinned.r).slice(0, 1500));
  assert.equal(pinned.calls.length, 1);
  const before = await attempt('b', (n, receipt) => { delete receipt.runnerSlotSupervisorSha256; delete receipt.runnerSlotSupervisorSourceSha256; });
  assert.deepEqual([before.r.status, before.r.code, before.r.capabilities.runnerSlots, before.r.capabilities.complete, before.calls.length],
    ['FLEET_NODE_UPGRADE_NEEDS_REINSTALL', 'RUNNER_SLOT_SUPERVISOR_NEEDS_REINSTALL', 'UNPROVEN', false, 0]);
  assert.ok(before.r.reinstall);
  const changed = await attempt('c', n => fs.writeFile(path.join(n.root, 'bin', 'WhimwrenRunnerSlots.exe'), 'fixture changed'));
  assert.deepEqual([changed.r.status, changed.r.code, changed.calls.length], ['FLEET_NODE_UPGRADE_NEEDS_REINSTALL', 'RUNNER_SLOT_SUPERVISOR_EXE_CHANGED', 0]);
  const stale = await attempt('d', (n, receipt) => { receipt.runnerSlotSupervisorSourceSha256 = '1'.repeat(64); });
  assert.deepEqual([stale.r.code, stale.r.capabilities.runnerSlots, stale.calls.length], ['RUNNER_SLOT_SUPERVISOR_NEEDS_REINSTALL', 'NEEDS_REPLACEMENT', 0]);
});

// ---- CompanionJobHost.cs: the supervisor compiles it in; its own frozen compile (upgrade-apply.ps1, install-resident.ps1) still builds
// the same host from it alone, which behaves as before
test('CompanionJobHost.cs alone, with the frozen recipe: refuses bad arguments, passes output and exit code, drains its job', { skip: !windows }, async t => {
  const dir = await scratch(t, 'job-host');
  const out = path.join(dir, 'WhimwrenCompanionJobHost.exe');
  await exec(path.join(framework, 'csc.exe'), ['/nologo', '/noconfig', '/target:winexe', '/platform:x64', '/optimize+', `/reference:${path.join(framework, 'System.dll')}`,
    `/out:${out}`, path.join(windowsDir, 'CompanionJobHost.cs')], { windowsHide: true });
  const nonce = 'a'.repeat(32);
  const reportOf = stderr => JSON.parse(stderr.trim().split(/\r?\n/).at(-1).replace(/^whimwren-job-host \S+ /, ''));
  const refused = await run(out, [nonce, '10', process.execPath], '', process.env);
  assert.equal(refused.code, 120);
  assert.equal(reportOf(refused.stderr).failure, 'JOB_HOST_ARGUMENTS_REFUSED');
  const ok = await run(out, [nonce, '60000', process.execPath, '-e', 'process.stdout.write("from the child"); process.exit(7)'], '', process.env);
  assert.equal(ok.code, 7, ok.stderr);
  assert.match(ok.stdout, /from the child/);
  const report = reportOf(ok.stderr);
  assert.deepEqual([report.contract, report.started, report.failure, report.exitCode, report.treeZero, report.timedOut],
    ['whimwren.independent-ci.companion-job-host-report/1', true, null, 7, true, false]);
});
