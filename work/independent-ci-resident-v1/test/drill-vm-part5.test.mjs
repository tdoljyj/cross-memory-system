// drill/drill-vm.ps1, offline, part 5. Tests moved unchanged and in their order from parts 2 and 4 (task 09841669, PR-D): only ones that
// reach none of the fixtures' real-clock uses, so this file needs no line in config/test-clock-debt.txt; the fixtures are drill-vm-fixtures.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as drillKit from '../drill/make-drill-kit.mjs';
import { drillKitManifest, prepareFrom, makeDrillKit } from '../drill/make-drill-kit.mjs';
import { DRILL_PASS_CONCLUSIONS, prepare, seal } from '../rollout/fleet/publish.mjs';
import { script, tmp, sha, q, PACKAGE_CREDENTIALS, ps, psCode, opts, firstInstallAssets, at, m5DrillReceipt, sealWorld, shOpts, preBootWorld, kitDir, guestWorkDir, evidence, verdictOf, pass, windows, T0, entryPs, STEP_LOGS, DONE_ENTRY_OUT, decisionsOf, planOf, WSL_COLD_START, startedAt, EARLY_ENTRY_LOG, earlyHostLine, earlyStopRun, LADDER_VERSION, LADDER_KIT, ladderStubs, ladderReceipt, foregroundStop, ladderMain, entryAccepted, timelineOf, stoppedResult, rows } from './drill-vm-fixtures.mjs';

// Integration of branch one (seal's main-ancestor gate) and branch two (the PASS conclusions, two since FABLE-drill-r13-a8-m5 1.3): each
// PASS receipt is still stopped by the gate while the candidate's commit is not on main -- the index untouched -- and seals with its value
// as it is once the commit is on main.
test('each of the two PASS drill receipts is refused off main and seals on main (merged gate and conclusions)', opts, async t => {
  assert.deepEqual(DRILL_PASS_CONCLUSIONS, ['PASS_A_FULL', 'PASS_A_PER_NODE_STEPS_REMAIN']);
  for (const conclusion of DRILL_PASS_CONCLUSIONS) {
    const w = await sealWorld(t);
    const setCompare = c => { const f = process.env.FAKE_GH_STATE; const st = JSON.parse(fs.readFileSync(f, 'utf8')); st.compare = c; fs.writeFileSync(f, JSON.stringify(st)); };
    const receiptFile = path.join(w.d, `receipt-${conclusion}.json`);
    const bytes = Buffer.from(JSON.stringify({ contract: 'clued.independent-ci.drill-receipt/1', version: w.version, candidate: true, conclusion,
      tarSha256: w.request.archive_sha256, ciSourceManifestSha256: w.request.ciSourceManifestSha256, firstInstallKitSha256: w.request.firstInstallKitSha256, kitSha256: 'd'.repeat(64) }));
    fs.writeFileSync(receiptFile, bytes);
    const before = fs.readFileSync(w.index);
    for (const compare of ['ahead', 'diverged']) {
      setCompare(compare);
      await assert.rejects(w.sealIt(receiptFile), { code: 'SEAL_COMMIT_NOT_ON_MAIN' }, `${conclusion} ${compare}`);
      assert.deepEqual(fs.readFileSync(w.index), before, `${conclusion} ${compare}: nothing written`);
    }
    setCompare('behind');
    const r = await w.sealIt(receiptFile);
    assert.equal(r.status, 'FLEET_ACCEPTANCE_SEALED', conclusion);
    assert.equal(r.drill, `${conclusion} receipt ${sha(bytes)}`);
    assert.ok(fs.readFileSync(w.index, 'utf8').includes(r.drill), conclusion);
  }
});

// Fable ruling 0e418483 supplement "three questions after the implementation" 1 (independent review of a643c4b42, block 2): the boot gate's
// sample carries wslMemory, of the abort's shape and from the abort's reader (Get-DrillWslMemory), read right before the gate. No
// wslWorkingSetGB. Since Fable plan 87d330d0 the gate counts its MemFree as taken, so one not read leaves the key out and refuses the
// boot (DRILL_HOST_RESOURCE_UNREADABLE), at ample memory as at short.
test('the boot gate sample carries wslMemory like the abort; one not read leaves the key out and refuses the boot', shOpts, () => {
  const run = (fails, world = {}) => ps(`${preBootWorld(world)}
    $script:wslMemoryFails = $${fails}
    Invoke-Entry`);
  const verdict = x => { const g = x.out.hostPreBoot.bootGate; return [x.out.status, x.out.code ?? null, g.ok, g.code, g.freeGB, g.requiredFreeGB, x.events.includes('boot')]; };
  const read = run(false);
  assert.deepEqual(read.out.hostPreBoot.bootGate.wslMemory, [{ ...WSL_MEMORY, runnerWorkers: 0 }], JSON.stringify(read.out.hostPreBoot.bootGate));
  assert.equal(Object.hasOwn(read.out.hostPreBoot.bootGate, 'wslWorkingSetGB'), false);
  const unread = run(true);
  assert.ok(unread.events.includes('wsl-meminfo'), unread.events.join(','));
  assert.equal(Object.hasOwn(unread.out.hostPreBoot.bootGate, 'wslMemory'), false, 'not read: no key');
  assert.deepEqual(verdict(read), ['DRILL_PREREQ_READY', null, true, null, 64, 21.5, true]);
  assert.deepEqual(verdict(unread), ['DRILL_PREREQ_FAILED', 'DRILL_HOST_RESOURCE_UNREADABLE', false, 'DRILL_HOST_RESOURCE_UNREADABLE', 64, 15, false]);
  assert.equal(unread.out.hostPreBoot.bootGate.requiredBasis.wslHeadroomGB, null, 'not read: no headroom figure');
  const refused = run(false, { freeAfterRelease: 10 }), refusedUnread = run(true, { freeAfterRelease: 10 });
  assert.deepEqual(refused.out.hostPreBoot.bootGate.wslMemory, [{ ...WSL_MEMORY, runnerWorkers: 0 }], 'a refusal carries it too');
  assert.equal(Object.hasOwn(refusedUnread.out.hostPreBoot.bootGate, 'wslMemory'), false);
  assert.deepEqual(verdict(refused), ['DRILL_PREREQ_FAILED', 'DRILL_HOST_MEMORY_SHORT', false, 'DRILL_HOST_MEMORY_SHORT', 10, 21.5, false]);
  assert.deepEqual(verdict(refusedUnread), ['DRILL_PREREQ_FAILED', 'DRILL_HOST_RESOURCE_UNREADABLE', false, 'DRILL_HOST_RESOURCE_UNREADABLE', 10, 15, false]);
});

// Independent review of 29ed7255c, medium A: the runner distribution's reading in the wait for memory (three wsl.exe calls every
// BootWaitPollSeconds, under production load) failing once is that sample not passing, not the end of the wait: the wait goes on, counts
// it (wslUnreadSamples, the last code in wslUnreadable), and refuses for it only when BootWaitMinutes runs out with it still unread
// (DRILL_HOST_RESOURCE_UNREADABLE, as the boot gate would). The host's own reading failing still ends the wait (unreadable), as before.
const failFirstMeminfo = n => `
    $script:innerWsl = $script:DrillWslRunner; $script:meminfoFailsLeft = ${n}
    $script:DrillWslRunner = { param($a)
      if (($a -join ' ') -ceq '--distribution Fixture-CI --exec cat /proc/meminfo' -and $script:meminfoFailsLeft -gt 0) {
        $script:meminfoFailsLeft--; $script:events.Add('wsl-meminfo'); return @{ exit = 1; stdout = ''; stderr = 'cat: /proc/meminfo: Input/output error' } }
      & $script:innerWsl $a }`;

test('the first-install kit: every file pinned, only fixed placeholders, the per-node steps declared', opts, () => {
  const r = ps(`$k = Read-DrillKit ${q(kitDir('kit-good'))}; [ordered]@{ entry = $k.entryFile; per = $k.perNodeSteps; prereq = $k.prereqSha256;
    args = @(Resolve-DrillKitArguments $k.arguments @{ from = 'C:\\drill\\from'; fake = 'C:\\drill\\fake'; version = '1.2.3' }) }`);
  assert.deepEqual(r, { entry: 'entry.ps1', per: ['reinstall/README.md 8c step 2 (root, WSL)'], prereq: 'e'.repeat(64), args:['-From', 'C:\\drill\\from', '-Fake', 'C:\\drill\\fake', '-Version', '1.2.3'] });
  const changed = kitDir('kit-changed'); fs.writeFileSync(path.join(changed, 'tools', 'a.bin'), 'b');
  assert.equal(psCode(`Read-DrillKit ${q(changed)}`), 'DRILL_KIT_FILE_CHANGED');
  assert.equal(psCode(`Read-DrillKit ${q(kitDir('kit-nodearg', (k) => ({ ...k, entry: { ...k.entry, arguments: ['-Node', 'desk-w-591'] } })))}`), 'DRILL_KIT_ARGUMENT_REFUSED');
  // Ubuntu package names carry + and ~ (containerd_2.2.1-0ubuntu1~24.04.4_amd64.deb): the kit reader accepts what the prereq reader accepts
  const debKit = kitDir('kit-deb', (k) => ({ ...k, files: [...k.files, { path: 'tools\\c_2.2.1-0ubuntu1~24.04.4+x.deb', sha256: sha('d') }] }));
  fs.writeFileSync(path.join(debKit, 'tools', 'c_2.2.1-0ubuntu1~24.04.4+x.deb'), 'd');
  assert.equal(ps(`(Read-DrillKit ${q(debKit)}).entryFile`), 'entry.ps1');
  assert.equal(psCode(`Read-DrillKit ${q(kitDir('kit-escape', (k) => ({ ...k, files: [...k.files, { path: '..\\x', sha256: 'a'.repeat(64) }] })))}`), 'DRILL_KIT_REFUSED');
  assert.equal(psCode(`Read-DrillKit ${q(kitDir('kit-noper', (k) => { const { perNodeSteps, ...rest } = k; return rest; }))}`), 'DRILL_KIT_REFUSED');
  assert.equal(psCode(`Read-DrillKit ${q(path.join(tmp, 'nowhere'))}`), 'DRILL_FIRST_INSTALL_KIT_MISSING');
  assert.equal(psCode(`Read-DrillKit ${q(kitDir('kit-noprereq', (k) => ({ ...k, prereqSha256: null })))}`), 'DRILL_KIT_REFUSED');
});

// Integration of branch one (evidence taken in the finally, the entry log) and this branch (the stage files read one by one, the step record
// parsed first, A1 and A6 judged on it): what the merged collection brings back is what A1 and A6 are judged on. Complete stage logs pass
// both; a stage log the guest no longer has leaves the record incomplete and A1 failed; the launcher result as collected binds A6's pause.
test('the merged collection feeds A1 and A6: complete logs pass, a missing stage log fails A1, the collected launcher result binds A6', opts, () => {
  const e = JSON.parse(evidence());
  const files = { 'first-install.stdout.log': STEP_LOGS['first-install.log'], 'host.stdout.log': STEP_LOGS['host.stdout.log'],
    'prepare.stdout.log': STEP_LOGS['prepare.stdout.log'], 'launcher.stdout.log': STEP_LOGS['launcher.stdout.log'],
    'host-result.json': JSON.stringify({ exit: 0, terminal: { status: 'FIRST_INSTALL_HOST_READY' } }),
    'launcher-result.json': JSON.stringify({ exit: 0, terminal: e.launcher }), 'wsl-cold-start.json': WSL_COLD_START, 'stage-timings.json': '{"host":1,"prepare":2,"launcher":3}' };
  const collect = (name, change = {}) => {
    const all = { ...files, ...change };
    const guest = guestWorkDir(`merged-${name}-guest`, Object.fromEntries(Object.entries(all).filter(([, t]) => t !== null)));
    const runDir = path.join(tmp, `merged-${name}`); fs.mkdirSync(runDir, { recursive: true });
    return ps(`
      function Invoke-DrillGuest { param($Credential, $Script, $ArgumentList, $TimeoutMinutes, $Code, $Step, [switch]$Restartable) & $Script ${q(guest)} $ArgumentList[1] }
      $c = Save-DrillGuestEvidence ${q(runDir)} $null ${DONE_ENTRY_OUT}
      @{ record = $c.record; launcher = $c.launcher; steps = (Read-DrillFirstInstallSteps ${q(runDir)}) }`);
  };
  const judged = c => { const r = verdictOf(evidence({ firstInstallSteps: c.steps, launcher: c.launcher })); return { ...pass(r), detail: Object.fromEntries(r.items.map(i => [i.id, i.detail])) }; };
  const full = collect('full');
  assert.equal(full.record.ok, true);
  assert.deepEqual(full.record.missing, []);
  assert.equal(full.steps.missing, false);
  assert.equal(full.steps.incomplete, false);
  assert.deepEqual(full.launcher, e.launcher);
  assert.equal(judged(full).A1, true, judged(full).detail.A1);
  assert.equal(judged(full).A6, true, judged(full).detail.A6);
  // the guest has no prepare log any more: named missing by the collection, the record incomplete, A1 failed
  const noPrepare = collect('no-prepare', { 'prepare.stdout.log': null });
  assert.ok(noPrepare.record.missing.includes('prepare.stdout.log'));
  assert.equal(noPrepare.record.ok, false);
  assert.equal(noPrepare.record.stageFiles['prepare.stdout.log'].state, 'absent');
  assert.deepEqual(noPrepare.steps.incompleteStages, ['prepare']);
  assert.equal(judged(noPrepare).A1, false);
  assert.match(judged(noPrepare).detail.A1, /steps=incomplete:prepare/);
  // the launcher result cut mid-write, or naming another pause: A6 does not pass on what was collected
  const cut = collect('cut-launcher', { 'launcher-result.json': '{"exit":0,"terminal":{"status":' });
  assert.equal(cut.record.stageFiles['launcher-result.json'].state, 'unreadable-json');
  assert.equal(cut.launcher, null);
  assert.equal(judged(cut).A6, false);
  const other = collect('other-pause', { 'launcher-result.json': JSON.stringify({ exit: 0, terminal: { ...e.launcher, pause: { ...e.launcher.pause, requestSha256: '8'.repeat(64) } } }) });
  assert.equal(judged(other).A6, false);
});

// Codex review of f33fc33e5, medium 2: guest-evidence.json's ok is judged after the per-file states are summed: anything absent, unreadable
// or not saved makes it false. A6 takes the launcher's verdict only from what was saved in the run directory and read back from there.
test('guest-evidence ok is false on any missing file, and A6 reads the launcher verdict only as saved and read back', opts, () => {
  const e = JSON.parse(evidence());
  const files = { 'first-install.stdout.log': STEP_LOGS['first-install.log'], 'host.stdout.log': STEP_LOGS['host.stdout.log'],
    'prepare.stdout.log': STEP_LOGS['prepare.stdout.log'], 'launcher.stdout.log': STEP_LOGS['launcher.stdout.log'],
    'host-result.json': JSON.stringify({ exit: 0, terminal: { status: 'FIRST_INSTALL_HOST_READY' } }),
    'launcher-result.json': JSON.stringify({ exit: 0, terminal: e.launcher }), 'wsl-cold-start.json': WSL_COLD_START, 'stage-timings.json': '{"host":1}' };
  const collect = (name, change = {}, failWrite = null) => {
    const guest = guestWorkDir(`r5-ok-${name}-guest`, Object.fromEntries(Object.entries({ ...files, ...change }).filter(([, t]) => t !== null)));
    const runDir = path.join(tmp, `r5-ok-${name}`); fs.mkdirSync(runDir, { recursive: true });
    const override = failWrite === null ? '' :
      `$orig = \${function:Write-DrillJson}; function Write-DrillJson([string]$Path, $Value) { if ($Path -like ${q('*' + failWrite)}) { throw 'disk full' }; & $orig $Path $Value }`;
    return ps(`
      ${override}
      function Invoke-DrillGuest { param($Credential, $Script, $ArgumentList, $TimeoutMinutes, $Code, $Step, [switch]$Restartable) & $Script ${q(guest)} $ArgumentList[1] }
      $c = Save-DrillGuestEvidence ${q(runDir)} $null ${DONE_ENTRY_OUT}
      @{ record = (Read-DrillJson (Join-Path ${q(runDir)} 'guest-evidence.json')); launcher = $c.launcher }`);
  };
  const full = collect('full');
  assert.equal(full.record.ok, true);
  assert.deepEqual(full.launcher, e.launcher);
  for (const [name, change, state] of [['absent', { 'prepare.stdout.log': null }, 'absent'], ['cut', { 'host-result.json': '{"exit":0,"term' }, 'unreadable-json']]) {
    const r = collect(name, change);
    assert.equal(r.record.ok, false, name);
    assert.ok(Object.values(r.record.stageFiles).some(f => f.state === state), name);
  }
  // the launcher result read, but stage-evidence.json never written: not saved, ok false, and no launcher verdict for A6
  const unsaved = collect('unsaved', {}, 'stage-evidence.json');
  assert.equal(unsaved.record.stageFiles['launcher-result.json'].state, 'not-saved');
  assert.equal(unsaved.record.ok, false);
  assert.equal(unsaved.launcher, null);
  assert.equal(pass(verdictOf(evidence({ launcher: unsaved.launcher }))).A6, false);
  // the run takes the launcher verdict from the collection's read-back, not from the collected object
  assert.match(fs.readFileSync(script, 'utf8'), /\$launcher = \$collected\.launcher/);
});

// Codex review of f33fc33e5, medium 3: gh and Git for Windows are prerequisites the package's bootstrap requires; the package's prerequisite
// manifest lacking either is refused by the builder and by the gate before boot -- a missing entry is never "nothing to check".
test('gh or Git for Windows missing from the package prerequisite manifest: no kit, no boot', opts, async () => {
  const f = firstInstallAssets('r5-tools-undeclared', { dropManifest: ['gh'] });
  const p = JSON.parse(fs.readFileSync(f.prereq, 'utf8'));
  fs.writeFileSync(f.prereq, JSON.stringify({ ...p, tools: p.tools.filter(t => t.path !== 'gh.msi') }));
  prepareFrom({ ...f, out: f.from });
  await assert.rejects(() => makeDrillKit(f), /DRILL_PREREQ_TOOL_NOT_DECLARED:gh/);
  assert.ok(!fs.existsSync(f.out));
  // the gate: a kit built on the full manifest, checked against a manifest without Git for Windows
  const g = firstInstallAssets('r5-tools-gate');
  prepareFrom({ ...g, out: g.from });
  await makeDrillKit(g);
  const fullFile = path.join(g.from, `fleet-node-${g.version}.prereq-manifest.json`);
  const full = JSON.parse(fs.readFileSync(fullFile, 'utf8'));
  const short = path.join(g.root, 'manifest-without-git.json');
  fs.writeFileSync(short, JSON.stringify({ ...full, items: full.items.filter(i => i.name !== 'git-for-windows') }));
  const gate = m => ps(`try { Assert-DrillKitToolsBound (Read-DrillKit ${q(g.out)}) ${q(m)}; 'bound' } catch { $c = Get-DrillCode $_; "$($c.code) $($c.detail)" }`);
  assert.equal(gate(fullFile), 'bound');
  assert.equal(gate(short), 'DRILL_PACKAGE_TOOL_NOT_DECLARED git-for-windows');
  // declared twice is no single declaration either
  const twice = path.join(g.root, 'manifest-gh-twice.json');
  fs.writeFileSync(twice, JSON.stringify({ ...full, items: [...full.items, full.items.find(i => i.name === 'gh')] }));
  assert.equal(gate(twice), 'DRILL_PACKAGE_TOOL_NOT_DECLARED gh');
});

// Codex review of f33fc33e5, medium 4: the kit's per-node steps register the stand-ins the drill actually makes and hands over -- every
// name of the required group and every optional name decided "give" -- from the one decision table both read.
test('the kit registers a stand-in step for every name the drill makes, required or optional, from the one decision table', opts, () => {
  const inputs = { payloads: { 'release-pins.json': Buffer.from('{}'), 'first-install-entry.ps1': Buffer.from('entry') },
    prereqBytes: Buffer.from('{"contract":"clued.drill.prereq/1"}\r\n') };
  const { companionToken, ...noCompanion } = PACKAGE_CREDENTIALS.required;
  const optionalCompanion = { required: noCompanion, optional: { ...PACKAGE_CREDENTIALS.optional, companionToken: 'companion-github.token' } };
  const steps = c => drillKitManifest({ ...inputs, credentials: c }).perNodeSteps;
  assert.equal(steps(optionalCompanion).length, 5, 'made and handed over as an optional name: registered');
  assert.match(steps(optionalCompanion)[3], /^陪伴 GitHub 经典令牌替身/);
  assert.equal(steps({ required: noCompanion, optional: PACKAGE_CREDENTIALS.optional }).length, 4);
  // the run makes the same names (its plan) from the same table: the table the run holds is the file the builder reads
  assert.ok(planOf(optionalCompanion).fake.includes('companion-github.token'));
  const table = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../drill/credential-decisions.json', import.meta.url)), 'utf8'));
  const held = decisionsOf();
  assert.deepEqual(Object.keys(held), Object.keys(table.decisions));
  for (const [name, d] of Object.entries(table.decisions)) {
    assert.equal(held[name].give, d.give, name);
    if (d.give) assert.equal(held[name].fake, d.fake, name); else assert.equal(held[name].reason, d.reason, name);
  }
  // a stand-in step is registered for exactly the names the plan makes that carry one (the last step is the host-injected prerequisites')
  for (const c of [PACKAGE_CREDENTIALS, optionalCompanion, { required: noCompanion, optional: PACKAGE_CREDENTIALS.optional }]) {
    const made = planOf(c).given.filter(n => table.decisions[n].perNodeStep);
    assert.deepEqual(steps(c).slice(3, -1), made.map(n => table.decisions[n].perNodeStep));
    assert.equal(steps(c).at(-1), drillKit.PREREQ_STAND_IN_STEP);
  }
});

// 6th round, low 1: the decision table is looked up the same way at both ends, the way the package's names are bound: by file name,
// ordinal and case-sensitive. A name the table spells otherwise is no decision at either end: the run refuses it, the kit registers nothing.
test('the decision table is looked up ordinally and case-sensitively at both ends', opts, () => {
  const inputs = { payloads: { 'release-pins.json': Buffer.from('{}'), 'first-install-entry.ps1': Buffer.from('entry') },
    prereqBytes: Buffer.from('{"contract":"clued.drill.prereq/1"}\r\n') };
  const respelt = { ...PACKAGE_CREDENTIALS, required: { ...PACKAGE_CREDENTIALS.required, companionToken: 'Companion-GitHub.token' } };
  assert.deepEqual(planOf(respelt), { code: 'DRILL_CREDENTIAL_REQUIRED_NOT_MADE', detail: 'Companion-GitHub.token' });
  assert.equal(drillKitManifest({ ...inputs, credentials: respelt }).perNodeSteps.length, 4);
  const optional = { ...PACKAGE_CREDENTIALS, optional: { heartbeatToken: 'CI-Node-Heartbeat.token' } };
  assert.deepEqual(planOf(optional), { code: 'DRILL_CREDENTIAL_OPTIONAL_UNDECIDED', detail: 'CI-Node-Heartbeat.token' });
  assert.equal(ps(`$script:DrillCredentialDecisions.Contains('Companion-GitHub.token')`), false);
  assert.equal(ps(`$script:DrillCredentialDecisions.Contains('companion-github.token')`), true);
});

// 7th review round, low 2: a launcher result read back without its terminal field is no successful read-back (the entry writes terminal:
// null itself when the stage gave no verdict, which is read back as it is).
test('a launcher result read back without its terminal field is recorded as a failed read-back', opts, () => {
  const e = JSON.parse(evidence());
  const files = { 'first-install.stdout.log': STEP_LOGS['first-install.log'], 'host.stdout.log': STEP_LOGS['host.stdout.log'],
    'prepare.stdout.log': STEP_LOGS['prepare.stdout.log'], 'launcher.stdout.log': STEP_LOGS['launcher.stdout.log'],
    'host-result.json': JSON.stringify({ exit: 0, terminal: { status: 'FIRST_INSTALL_HOST_READY' } }), 'wsl-cold-start.json': WSL_COLD_START, 'stage-timings.json': '{"host":1}' };
  const collect = (name, launcher) => {
    const guest = guestWorkDir(`r7-readback-${name}-guest`, { ...files, 'launcher-result.json': launcher });
    const runDir = path.join(tmp, `r7-readback-${name}`); fs.mkdirSync(runDir, { recursive: true });
    return ps(`
      function Invoke-DrillGuest { param($Credential, $Script, $ArgumentList, $TimeoutMinutes, $Code, $Step, [switch]$Restartable) & $Script ${q(guest)} $ArgumentList[1] }
      $c = Save-DrillGuestEvidence ${q(runDir)} $null ${DONE_ENTRY_OUT}
      @{ record = (Get-Content -Raw -LiteralPath (Join-Path ${q(runDir)} 'guest-evidence.json') | ConvertFrom-Json); launcher = $c.launcher }`);
  };
  const missing = collect('missing', JSON.stringify({ exit: 0 }));
  assert.equal(missing.record.launcherReadback.ok, false);
  assert.match(missing.record.launcherReadback.error, /terminal/);
  assert.equal(missing.record.ok, false);
  const none = collect('none', JSON.stringify({ exit: 1, terminal: null, stageGaveNoVerdict: true }));
  assert.equal(none.record.launcherReadback.ok, true);
  assert.equal(none.launcher, null);
  assert.equal(none.record.ok, true);
  const given = collect('given', JSON.stringify({ exit: 0, terminal: e.launcher }));
  assert.deepEqual(given.launcher, e.launcher);
  assert.equal(given.record.launcherReadback.ok, true);
});

// Block A test 1: the entry never returns and its logs stop growing. Before: the run waited for the guard's deadline (70 minutes) and every
// stage file was not-collected. Now: the no-progress gate of the stage it is in (host: no growth for 10 minutes) stops it with
// DRILL_GUEST_NO_PROGRESS, the evidence is taken, and only then the checkpoint is restored.
test('block A 1: an entry that never returns with logs that stop growing ends at the stage gate, DRILL_GUEST_NO_PROGRESS, stage files taken', opts, () => {
  const host = [earlyHostLine(1), earlyHostLine(2)].join('\r\n') + '\r\n';
  const { r, runDir } = earlyStopRun('stall', { guest: { 'first-install.stdout.log': EARLY_ENTRY_LOG, 'host.stdout.log': host },
    fireAt: 4200 + 15, fireCode: 'DRILL_RUN_TIMEOUT', deadlineSeconds: 4200 });
  assert.equal(r.failure?.code, 'DRILL_GUEST_NO_PROGRESS', `stopped at ${r.now}s: ${JSON.stringify(r.failure)}; stage files ${JSON.stringify(r.stageFiles?.files)}`);
  assert.equal(r.failure.detail.stage, 'host');
  assert.equal(r.failure.detail.reason, 'stalled');
  const gate = ps('$script:Drill.ProgressGates.host.stallMinutes');
  assert.ok(r.now <= gate * 60 + 2 * 30, `stopped within one tick of the gate: ${r.now}s`);
  assert.equal(r.guard, null, 'no emergency restore');
  assert.ok(!r.events.includes('guard-restore'));
  assert.equal(r.stageFiles.files['host.stdout.log'].state, 'saved');
  assert.equal(fs.readFileSync(path.join(runDir, 'host.stdout.log'), 'utf8'), host);
  assert.equal(r.guestEvidence.code, null);
  assert.equal(r.events.at(-1), 'restore:True', 'restored after the evidence');
  const progress = JSON.parse(fs.readFileSync(path.join(runDir, 'guest-progress.json'), 'utf8'));
  assert.equal(progress.stop.reason, 'stalled');
  assert.equal(progress.stage, 'host');
});

// Block A test 5 (the coordinator's 10-minute verification run, Owner 11-23): -RunTimeoutMinutes 10. The evidence window shrinks with the
// run (never zero or negative, never the whole run), the no-progress gates cannot stop the run before its own deadline does (a stalled
// host log: its 10-minute gate lies past the foreground's stop), and the deadline path takes the evidence first, then restores.
test('block A 5: a 10-minute run ends on the foreground deadline, evidence first, then restore; no gate fires before it', opts, () => {
  const host = earlyHostLine(1) + '\r\n';
  const { r, runDir } = earlyStopRun('ten', { guest: { 'first-install.stdout.log': EARLY_ENTRY_LOG, 'host.stdout.log': host },
    fireAt: 600 + 15, fireCode: 'DRILL_RUN_TIMEOUT', deadlineSeconds: 600 });
  assert.equal(r.guard, null, 'emergency restore: ' + JSON.stringify(r.guard));
  assert.equal(r.failure.code, 'DRILL_RUN_TIMEOUT', JSON.stringify(r.failure));
  assert.equal(r.failure.detail.by, 'foreground');
  const w = r.failure.detail.evidenceWindowMinutes;
  assert.ok(w > 0 && w < 10, `window ${w} min`);
  assert.equal(w, 3, '30% of 10 minutes');
  assert.ok(r.now <= 600 - w * 60 && r.now > 0, `stopped at ${r.now}s`);
  assert.ok(!r.events.includes('guard-restore'));
  assert.equal(r.guestEvidence.code, null);
  assert.equal(r.guestEvidence.entryLog, 'guest-log');
  assert.equal(r.stageFiles.files['host.stdout.log'].state, 'saved');
  assert.equal(fs.readFileSync(path.join(runDir, 'host.stdout.log'), 'utf8'), host);
  assert.equal(r.events.at(-1), 'restore:True');
  // the window over the whole -RunTimeoutMinutes range: 5..240
  const windows = ps('@(5, 6, 10, 16, 17, 70, 110, 240 | ForEach-Object { Get-DrillEvidenceWindowMinutes $_ })');
  assert.deepEqual(windows, [1.5, 1.8, 3, 4.8, 5, 5, 5, 5]);
});

// Block A test 6 (glass box, coordinator, Owner 11-23): a stage cut off half-way. The entry's own stage record -- written by the real
// first-install-entry.ps1 functions, one line as each stage starts and one as it ends -- holds four stages ended ok and the host stage
// started; the guard aborts on short memory while the host stage runs. The receipt's stage timeline (Get-DrillStageTimeline over the run
// directory, from the record pulled on the last tick before the abort) gives every finished stage its conclusion and marks the host stage
// as cut off in progress. A stage that ends on a stop keeps its code.
test('block A 6: a stage aborted half-way: the timeline has a conclusion for every finished stage and marks the current one cut off in progress', opts, () => {
  const entryOut = fs.mkdtempSync(path.join(tmp, 'stage-progress-entry-'));
  fs.writeFileSync(path.join(entryOut, 'host.stdout.log'), earlyHostLine(1) + '\r\n');
  entryPs(`$script:EntryStageOutput = ${q(entryOut)}
    foreach ($n in @('assets', 'prereq', 'unpack', 'check', 'host-inputs')) { Start-EntryStage $n }
    Start-EntryStage 'host' (Join-Path ${q(entryOut)} 'host.stdout.log'); $true`);
  const record = fs.readFileSync(path.join(entryOut, 'stage-progress.jsonl'), 'utf8');
  const lines = record.trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => `${l.stage}:${l.event}:${l.result}`), ['assets:start:running', 'assets:end:ok', 'prereq:start:running', 'prereq:end:ok',
    'unpack:start:running', 'unpack:end:ok', 'check:start:running', 'check:end:ok', 'host-inputs:start:running', 'host-inputs:end:ok', 'host:start:running']);
  for (const l of lines) for (const k of ['stage', 'startedAt', 'endedAt', 'result', 'code', 'tail']) assert.ok(k in l, `${k} in ${JSON.stringify(l)}`);

  const grow = Array.from({ length: 10 }, (_, i) => [(i + 1) * 60, 'host.stdout.log', earlyHostLine(100 + (i + 1) * 60)]);
  const { r } = earlyStopRun('cut', { guest: { 'first-install.stdout.log': EARLY_ENTRY_LOG, 'host.stdout.log': earlyHostLine(1) + '\r\n', 'stage-progress.jsonl': record },
    grow, fireAt: 300, fireCode: 'DRILL_HOST_MEMORY_SHORT', deadlineSeconds: 4200 });
  assert.equal(r.failure.code, 'DRILL_HOST_MEMORY_SHORT');
  assert.equal(r.timeline.source, 'stage-progress');
  assert.equal(r.timeline.abortedIn, 'host');
  // the host's own stage before the entry (copy-in) comes first; the entry's stages follow
  assert.deepEqual(r.timeline.stages.map(s => `${s.n}:${s.stage}:${s.result}`), ['1:copy-in:ok', '2:assets:ok', '3:prereq:ok', '4:unpack:ok', '5:check:ok', '6:host-inputs:ok', '7:host:aborted-in-progress']);
  assert.equal(r.timeline.stages[6].label, '进行中被中止');
  for (const s of r.timeline.stages.slice(0, 6)) assert.ok(s.startedAt && s.endedAt, JSON.stringify(s));

  // a stage that ended on a stop: its conclusion and code, then A1's own result
  entryPs(`$script:EntryStageOutput = ${q(entryOut)}; $script:EntryStageOpen = @{ stage = 'host'; startedAt = '2026-11-21T03:00:00Z'; log = (Join-Path ${q(entryOut)} 'host.stdout.log') }
    Stop-EntryStage 'failed' 'HOST_PREPARATION_NOT_DONE'; $true`);
  const runDir = fs.mkdtempSync(path.join(tmp, 'stage-timeline-stopped-'));
  fs.copyFileSync(path.join(entryOut, 'stage-progress.jsonl'), path.join(runDir, 'stage-progress.jsonl'));
  fs.writeFileSync(path.join(runDir, 'entry-result.json'), JSON.stringify({ exitCode: 1, status: 'FIRST_INSTALL_STOPPED', stopCode: 'HOST_PREPARATION_NOT_DONE', tree: '', node: '', parsed: true }));
  const t = ps(`Get-DrillStageTimeline ${q(runDir)}`);
  assert.equal(t.abortedIn, null);
  assert.deepEqual(t.stages.map(s => `${s.stage}:${s.result}:${s.code ?? ''}`), ['assets:ok:', 'prereq:ok:', 'unpack:ok:', 'check:ok:', 'host-inputs:ok:',
    'host:failed:HOST_PREPARATION_NOT_DONE', 'A1-entry-result:failed:HOST_PREPARATION_NOT_DONE']);
  assert.deepEqual(t.stages[5].tail, [earlyHostLine(1)]);
});

test('ladder 3: stopped on the foreground deadline with the last stage cut off and every earlier one ok: twice the limit, at most the run ceiling; written into the receipt', opts, () => {
  const order = ['assets', 'prereq', 'unpack', 'check', 'host', 'prepare', 'launcher'];
  const cut = (minutes, upTo) => ladderReceipt({ minutes, failure: foregroundStop(minutes),
    stages: [...order.slice(0, upTo).map(s => [s, 'ok']), [order[upTo], 'aborted-in-progress']] });
  // the newest decides: an older failed run of the same package is behind it
  const older = ladderReceipt({ minutes: 10, failure: { code: 'X', detail: null }, stages: [['assets', 'failed', 'ASSET_HASH_MISMATCH']] });
  const { root, out } = ladderMain('double', [['20261123T010000Z-1.2.3-dddddddd', older], ['20261123T020000Z-1.2.3-eeeeeeee', cut(10, 1)]]);
  assert.equal(out.holdMinutes, 20, JSON.stringify(out));
  assert.equal(out.runTimeoutMinutes, 20);
  assert.equal(out.ladder.rule, 'doubled');
  assert.equal(out.ladder.previousMinutes, 10);
  assert.equal(out.ladder.basis, path.join(root, '20261123T020000Z-1.2.3-eeeeeeee', 'receipt.json'));
  assert.deepEqual(out.ladder.reached, { n: 2, stage: 'prereq', result: 'aborted-in-progress' });
  assert.equal(ladderMain('double-40', [['20261123T020000Z-1.2.3-ffffffff', cut(20, 4)]]).out.holdMinutes, 40);
  // 80 would be past the host hold's budget (Invoke-DrillWithHostHold refuses it): the ceiling
  const top = ladderMain('double-cap', [['20261123T020000Z-1.2.3-gggggggg', cut(40, 6)]]).out;
  assert.equal(top.holdMinutes, 70, JSON.stringify(top));
  assert.equal(top.ladder.rule, 'doubled-at-ceiling');
  assert.equal(top.ladder.ceiling, 70);
  // a stage in a state no timeline is written with ('running' is always closed as cut off): not lengthened
  const unclean = ladderReceipt({ minutes: 20, failure: foregroundStop(20), stages: [['assets', 'ok'], ['prereq', 'running'], ['unpack', 'aborted-in-progress']] });
  assert.equal(ladderMain('double-unclean', [['20261123T020000Z-1.2.3-hhhhhhhh', unclean]]).out.holdMinutes, 20);
  // this run's receipt carries its limit and the step it came from
  const receipt = m5DrillReceipt('ladder-receipt', [], { pre: `$script:DrillLadder = Get-DrillLadderStep ${q(root)} ${q(LADDER_VERSION)} ${q(LADDER_KIT)}; $RunTimeoutMinutes = $script:DrillLadder.minutes` });
  assert.equal(receipt.runTimeoutMinutes, 20);
  assert.equal(receipt.ladder.minutes, 20);
  assert.equal(receipt.ladder.basis, path.join(root, '20261123T020000Z-1.2.3-eeeeeeee', 'receipt.json'));
  assert.equal(receipt.ladder.reached.stage, 'prereq');
});

// Review medium 2: the check stage was ended ok before its own verdict (and the second extraction before its own), and the time between
// check and host belonged to no stage, so a stop there (ELEVATED_INPUT_NOT_LOCAL, DRILL_CREDENTIAL_INPUT_ACL_REFUSED, ...) reached no
// stage at all. Now a stage ends after its verdict, the next stage's start is the only other end, and the inputs for the host stage are
// a stage of their own (host-inputs): the entry's stop code is on exactly the stage it stopped in.
test('fix1 medium 2: a check that fails ends the check stage failed with its code; a stop between check and host is on host-inputs', opts, () => {
  const check = entryAccepted('check-fails', { checkExit: 1 });
  assert.equal(check.thrown, 'FIRST_INSTALL_INPUTS_NOT_ACCEPTED');
  const t = timelineOf('check-fails', check.record, stoppedResult(check.thrown));
  const entryStages = t.stages.filter(s => s.stage !== 'A1-entry-result');
  assert.deepEqual(entryStages.filter(s => s.result === 'failed').map(s => `${s.stage}:${s.code}`), ['check:FIRST_INSTALL_INPUTS_NOT_ACCEPTED'], JSON.stringify(rows(t)));
  assert.ok(!rows(t).includes('check:ok'), 'check is not ok: ' + JSON.stringify(rows(t)));

  const gap = entryAccepted('gap-stop', { underDir: false });
  assert.equal(gap.thrown, 'ELEVATED_INPUT_NOT_LOCAL');
  const g = timelineOf('gap-stop', gap.record, stoppedResult(gap.thrown));
  assert.deepEqual(g.stages.filter(s => s.stage !== 'A1-entry-result' && s.result === 'failed').map(s => `${s.stage}:${s.code}`), ['host-inputs:ELEVATED_INPUT_NOT_LOCAL'], JSON.stringify(rows(g)));
  assert.ok(rows(g).includes('check:ok'), 'the check passed: ' + JSON.stringify(rows(g)));
  // every stage the entry entered was ended, in order, each start right after the end before it (no time between stages)
  const lines = gap.record.trim().split('\n').map(l => JSON.parse(l)).filter(l => l.event === 'start' || l.event === 'end');
  assert.deepEqual(lines.map(l => l.event), lines.map((_, i) => i % 2 ? 'end' : 'start'), 'start, end, start, end ...: ' + JSON.stringify(lines.map(l => `${l.stage}:${l.event}`)));
  for (let i = 1; i < lines.length; i += 2) assert.equal(lines[i].stage, lines[i - 1].stage);
});

test('fix1 high 1 (a): the time runs out between check and host (the entry preparing the host inputs): doubled', opts, () => {
  const e = entryAccepted('gap-snapshot', { snapAt: 'gap', snapStop: true });
  assert.equal(e.thrown, 'FIXTURE_STOPPED_AFTER_SNAPSHOT');
  const { r } = earlyStopRun('ladder-gap', { guest: { 'first-install.stdout.log': '', 'stage-progress.jsonl': e.snapshot },
    fireAt: 600 + 15, fireCode: 'DRILL_RUN_TIMEOUT', deadlineSeconds: 600, receipt: true });
  assert.equal(r.failure.code, 'DRILL_RUN_TIMEOUT', JSON.stringify(r.failure));
  assert.equal(r.ladder.rule, 'doubled', `timeline ${JSON.stringify(rows(r.timeline))}; step ${JSON.stringify(r.ladder)}`);
  assert.equal(r.ladder.minutes, 20);
  assert.equal(r.timeline.abortedIn, 'host-inputs', JSON.stringify(rows(r.timeline)));
});

test('fix1 high 1 (b): the first install ended done and the time runs out in A7 (the guest not back from its reboot): doubled', opts, () => {
  const record = fs.mkdtempSync(path.join(tmp, 'done-record-'));
  entryPs(`$script:EntryStageOutput = ${q(record)}
    foreach ($n in @('assets', 'prereq', 'unpack', 'check', 'host-inputs', 'host', 'prepare', 'wsl-cold-start', 'launcher')) { Start-EntryStage $n }
    Stop-EntryStage 'ok'; $true`);
  const read = { status: { writtenAt: T0, node: { mode: 'ACTIVE' } }, current: { version: '1.2.3' }, facts: null, pause: null, verify: { status: 'PASSED' }, readAt: T0 };
  const { r } = earlyStopRun('ladder-a7', { guest: { 'first-install.stdout.log': '', 'stage-progress.jsonl': fs.readFileSync(path.join(record, 'stage-progress.jsonl'), 'utf8') },
    entryDoneAt: 120, read, rebootNeverBack: 430, fireAt: 600 + 15, fireCode: 'DRILL_RUN_TIMEOUT', deadlineSeconds: 600, receipt: true });
  assert.equal(r.failure.code, 'DRILL_RUN_TIMEOUT', JSON.stringify(r.failure));
  assert.ok(r.events.includes('reboot-not-back'), JSON.stringify(r.events));
  assert.ok(rows(r.timeline).includes('A1-entry-result:ok:FIRST_INSTALL_DONE'), JSON.stringify(rows(r.timeline)));
  assert.equal(r.ladder.rule, 'doubled', `timeline ${JSON.stringify(rows(r.timeline))}; step ${JSON.stringify(r.ladder)}`);
  assert.equal(r.ladder.minutes, 20);
  assert.equal(r.timeline.abortedIn, 'A7-reboot', JSON.stringify(rows(r.timeline)));
});

test('fix1 medium 3: pulls that stop answering in the host stage do not count as a stall; a pull that answers again judges it', opts, () => {
  const guest = { 'first-install.stdout.log': EARLY_ENTRY_LOG, 'host.stdout.log': earlyHostLine(1) + '\r\n' };
  const lost = earlyStopRun('pull-lost', { guest, pullFail: '$script:now -ge 120', fireAt: 4200 + 15, fireCode: 'DRILL_RUN_TIMEOUT', deadlineSeconds: 4200 });
  assert.equal(lost.r.failure?.code, 'DRILL_RUN_TIMEOUT', JSON.stringify(lost.r.failure));
  // the pulls come back at 900 s and the host log has not grown since the start: a real stall, judged on that tick
  const back = earlyStopRun('pull-back', { guest, pullFail: '$script:now -ge 120 -and $script:now -lt 900', fireAt: 4200 + 15, fireCode: 'DRILL_RUN_TIMEOUT', deadlineSeconds: 4200 });
  assert.equal(back.r.failure?.code, 'DRILL_GUEST_NO_PROGRESS', JSON.stringify(back.r.failure));
  assert.equal(back.r.failure.detail.reason, 'stalled');
  assert.ok(back.r.now >= 900, `judged only once a pull answered: ${back.r.now}s`);
  assert.ok(back.r.failure.detail.failedPulls > 0, JSON.stringify(back.r.failure.detail));
});

// Review medium 4: the newest receipt of this version could not be read and an older one was used (doubled instead of refused). Now the
// newest run directory of this version (its name carries the version) decides: a receipt.json there that cannot be read, or that has no
// version or kit, refuses with its path. A directory without receipt.json (a run that stopped before it had one) is passed over.
test('fix1 medium 4: the newest receipt of this version unreadable or without its kit: refused with its path, never an older one', opts, () => {
  const clean = ladderReceipt({ minutes: 10, failure: foregroundStop(10), stages: [['assets', 'ok'], ['prereq', 'aborted-in-progress']] });
  const root = fs.mkdtempSync(path.join(tmp, 'ladder-unreadable-'));
  const put = (dir, text) => { fs.mkdirSync(path.join(root, dir)); if (text !== null) fs.writeFileSync(path.join(root, dir, 'receipt.json'), text); };
  put('20261123T010000Z-1.2.3-aaaaaaaa', JSON.stringify(clean));
  put('20261123T020000Z-1.2.3-bbbbbbbb', '{"contract":"clued.independent-ci.drill-receipt/fixture","version":"1.2.3","kitSha256":"kit-la');
  put('20261123T030000Z-1.2.3-cccccccc', null);                     // no receipt: passed over
  put('20261123T040000Z-9.9.9-dddddddd', '{ broken');                // another version: not this package's
  const step = () => ps(`${ladderStubs}
    $script:Drill.Runs = ${q(root)}
    try { Invoke-DrillMain } catch { Get-DrillCode $_ }`);
  const out = step();
  assert.equal(out.code, 'DRILL_LADDER_PREVIOUS_RECEIPT_UNREADABLE', JSON.stringify(out));
  assert.equal(out.detail.receipt, path.join(root, '20261123T020000Z-1.2.3-bbbbbbbb', 'receipt.json'));
  fs.writeFileSync(path.join(root, '20261123T020000Z-1.2.3-bbbbbbbb', 'receipt.json'), JSON.stringify({ ...clean, kitSha256: undefined }));
  const noKit = step();
  assert.equal(noKit.code, 'DRILL_LADDER_PREVIOUS_RECEIPT_UNREADABLE', JSON.stringify(noKit));
  // readable and of another kit: passed over, the older one of this kit decides
  fs.writeFileSync(path.join(root, '20261123T020000Z-1.2.3-bbbbbbbb', 'receipt.json'), JSON.stringify({ ...clean, kitSha256: 'another-kit' }));
  assert.equal(step().holdMinutes, 20);
});

// Item 6 (coordinator, the first ladder round: prereq ran over 5 minutes with nothing finer): the prereq stage writes a line as each item
// step starts and ends -- item, step (sha, copy, get, expand; the tools found last), bytes, start, end -- and the timeline shows the step
// a cut-off prereq stage was in.
test('fix1 item 6: the prereq stage records each item and step; a cut-off prereq says which item and which step', opts, () => {
  const e = entryAccepted('prereq-steps', { checkExit: 1, snapAt: 'python' });
  assert.equal(e.thrown, 'FIRST_INSTALL_INPUTS_NOT_ACCEPTED');
  const full = timelineOf('prereq-full', e.record);
  const prereq = full.stages.find(s => s.stage === 'prereq');
  assert.equal(prereq.result, 'ok');
  assert.deepEqual(prereq.steps.map(s => `${s.item}:${s.step}:${s.result}`), ['wsl:sha:ok', 'wsl:copy:ok', 'node:sha:ok', 'node:copy:ok', 'node:expand:ok',
    'python:sha:ok', 'python:copy:ok', 'python:expand:ok', 'git:sha:ok', 'git:copy:ok', 'git:expand:ok', 'a.deb:sha:ok', 'a.deb:copy:ok', 'tools:find:ok']);
  const bytes = Object.fromEntries([...e.items, ...e.debs].map(i => [i.fileName === 'a.deb' ? 'a.deb' : i.name, i.bytes]));
  for (const s of prereq.steps) {
    assert.ok(s.startedAt && s.endedAt, JSON.stringify(s));
    if (s.item !== 'tools') assert.equal(s.bytes, bytes[s.item], JSON.stringify(s));
  }
  const cut = timelineOf('prereq-cut', e.snapshot);
  assert.equal(cut.abortedIn, 'prereq');
  const p = cut.stages.find(s => s.stage === 'prereq');
  assert.equal(p.result, 'aborted-in-progress');
  assert.deepEqual({ item: p.inProgressStep.item, step: p.inProgressStep.step, bytes: p.inProgressStep.bytes }, { item: 'python', step: 'expand', bytes: bytes.python });
  assert.ok(p.inProgressStep.startedAt);
  assert.deepEqual(p.steps.at(-1).result, 'aborted-in-progress');
});

test('PR-2 ceiling: refused before the host hold; below the ceiling the same end still doubles; a pass at the ceiling runs again', opts, () => {
  const order = ['assets', 'prereq', 'unpack', 'check', 'host-inputs', 'host', 'prepare', 'wsl-cold-start', 'launcher'];
  const cut = (minutes, failure = foregroundStop(minutes)) => ladderReceipt({ minutes, failure, stages: [...order.slice(0, 8).map(s => [s, 'ok']), ['launcher', 'aborted-in-progress']] });
  const { root, out } = ladderMain('ceiling-exhausted', [['20261123T201433Z-1.2.3-kkkkkkkk', cut(70)]]);
  assert.equal(out.code, 'DRILL_LADDER_CEILING_EXHAUSTED', JSON.stringify(out));
  assert.equal(out.holdMinutes, undefined, 'no hold asked for');
  assert.equal(out.detail.stage, 'launcher');
  assert.equal(out.detail.receipt, path.join(root, '20261123T201433Z-1.2.3-kkkkkkkk', 'receipt.json'));
  // the guard's own report of the deadline is the same end; a stage in a state no timeline is written with does not run it again either
  const guard = { code: 'DRILL_RUN_TIMEOUT', detail: { deadline: '2026-11-23T03:00:00Z' } };
  assert.equal(ladderMain('ceiling-guard', [['20261123T201433Z-1.2.3-llllllll', cut(70, guard)]]).out.code, 'DRILL_LADDER_CEILING_EXHAUSTED');
  const unclean = ladderReceipt({ minutes: 70, failure: foregroundStop(70), stages: [['assets', 'ok'], ['prereq', 'running']] });
  assert.equal(ladderMain('ceiling-unclean', [['20261123T201433Z-1.2.3-mmmmmmmm', unclean]]).out.code, 'DRILL_LADDER_CEILING_EXHAUSTED');
  // below the ceiling: 40 -> 70, as before
  const below = ladderMain('ceiling-below', [['20261123T201433Z-1.2.3-nnnnnnnn', cut(40)]]).out;
  assert.equal(below.holdMinutes, 70, JSON.stringify(below));
  assert.equal(below.ladder.rule, 'doubled-at-ceiling');
  // a run at the ceiling that passed, or ended another way, runs again at the ceiling
  const passed = ladderReceipt({ minutes: 70, conclusion: 'PASS_A_FULL', stages: order.map(s => [s, 'ok']) });
  assert.equal(ladderMain('ceiling-passed', [['20261123T201433Z-1.2.3-oooooooo', passed]]).out.holdMinutes, 70);
  const aborted = cut(70, { code: 'DRILL_HOST_MEMORY_SHORT', detail: null });
  assert.equal(ladderMain('ceiling-other', [['20261123T201433Z-1.2.3-pppppppp', aborted]]).out.holdMinutes, 70);
});
