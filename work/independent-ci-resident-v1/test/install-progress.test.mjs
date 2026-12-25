// The local install progress record of rollout/fleet/bootstrap.ps1 (PLAN-install-progress-visible-20261204, task b25a55f5): one file,
// C:\ProgramData\WhimwrenInstallProgress\current.jsonl, written by the elevated install stage that holds the install lock, read by anyone on
// the machine without elevation. These checks run the script's real functions under Windows PowerShell 5.1 against a temporary root
// (the functions take the root; nothing under C:\ProgramData is touched) and answer the three questions from the file alone: which step
// and since when, has it ended, and how. Windows only (skipped by name elsewhere).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { POWERSHELL, RES, childEnv, skip, tail } from './fleet-node-fixtures.mjs';
import { removeTestDirectory } from '../../../scripts/ci/test-temp-cleanup.mjs';

const BOOT = path.join(RES, 'rollout', 'fleet', 'bootstrap.ps1');
const psLiteral = value => `'${String(value).replaceAll("'", "''")}'`;
const encoded = command => Buffer.from(`$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n. ${psLiteral(BOOT)}\n${command}`, 'utf16le').toString('base64');

function ps(command) {
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(command)],
    { cwd: RES, env: childEnv(), encoding: 'utf8', maxBuffer: 1 << 24, windowsHide: true });
  assert.ifError(r.error);
  const lines = String(r.stdout ?? '').split(/\r?\n/).filter(l => l.trim());
  const out = `${tail(r.stdout)}\n${tail(r.stderr, 3000)}`;
  assert.equal(r.status, 0, out);
  let value = null;
  try { value = JSON.parse(lines.at(-1)); } catch { assert.fail(`no JSON answer: ${out}`); }
  return { value, out };
}

// `children`: processes a test starts that hold files under the root; they are ended and waited for before it is removed.
function tempRoot(t, children = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-progress-'));
  t.after(() => {
    for (const child of children) if (child.exitCode === null) child.kill();
    return removeTestDirectory(root, { children });
  });
  return root;
}
const records = root => fs.readFileSync(path.join(root, 'current.jsonl'), 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
const LINE_KEYS = ['stage', 'event', 'item', 'step', 'bytes', 'startedAt', 'endedAt', 'result', 'code'];
const ISO = /^\d{4}-\d\d-\d\dT[\d:.]+\+00:00$/;
const readState = root => `Get-InstallProgressState (Read-InstallProgressLines (Join-Path ${psLiteral(root)} 'current.jsonl')) (Test-InstallProgressRunning ${psLiteral(root)})`;

// T1: one run from its first line to its terminal, every line's fields, and the state answered from the file; a second run keeps the first.
test('install progress: a run writes its first line, stage and launcher lines and one terminal, and the state answers from the file', { skip }, t => {
  const root = tempRoot(t);
  const { value, out } = ps(`
$root = ${psLiteral(root)}
$opened = Open-InstallProgress $root 'g000037' 'stale-reinstall'
Write-InstallProgress 'inputs' 'start'
Write-InstallProgress 'inputs' 'end'
Write-InstallProgress 'install' 'start'
Write-InstallProgress 'launcher' 'start'
$s = ConvertFrom-ChildStepLine 'launcher' '{"started":"Step-LinuxRoot","at":"2026-12-04T14:41:07.0000000+00:00","ms":5}'
Write-InstallProgress $s.stage $s.event $s.step $s.result $s.code $s.at
$mid = Get-InstallProgressState (Read-InstallProgressLines (Join-Path $root 'current.jsonl')) $true ([DateTimeOffset]'2026-12-04T14:43:07+00:00')
$e = ConvertFrom-ChildStepLine 'launcher' '{"name":"Step-LinuxRoot","result":"failed","rejectCode":"LINUX_OUTPUT_UNREADABLE:private detail","detail":{"stdout":"secret-output"},"at":"2026-12-04T15:40:02.0000000+00:00","ms":9}'
Write-InstallProgress $e.stage $e.event $e.step $e.result $e.code $e.at
Close-InstallProgress ([ordered]@{ status = 'BOOTSTRAP_STAGE_FAILED'; code = 'FLEET_LOCAL_INSTALL_NOT_VERIFIED:LINUX_OUTPUT_UNREADABLE'; message = 'secret-message' })
$end = ${readState(root)}
$second = Open-InstallProgress $root 'g000038' 'bootstrap'
Close-InstallProgress @{ status = 'FLEET_LIFECYCLE_COMPLETE'; mode = 'Reinstall' }
$after = ${readState(root)}
ConvertTo-JsonLine ([ordered]@{ opened = $opened; second = $second; mid = $mid; end = $end; after = $after }) -Progress`);
  assert.equal(value.opened, true, out);
  assert.equal(value.second, true, out);
  // the second run rotated the first one's file away, whole
  const rotated = fs.readdirSync(root).filter(n => /^run-.+\.jsonl$/.test(n));
  assert.equal(rotated.length, 1, fs.readdirSync(root).join(','));
  const first = fs.readFileSync(path.join(root, rotated[0]), 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
  assert.ok(!fs.readFileSync(path.join(root, rotated[0]), 'utf8').includes('secret'), 'no detail, message or raw output is written');
  const [start, ...rest] = first;
  assert.equal(start.stage, 'run'); assert.equal(start.event, 'start'); assert.equal(start.result, 'running');
  assert.equal(start.version, 'g000037'); assert.equal(start.lane, 'stale-reinstall'); assert.equal(typeof start.pid, 'number');
  assert.match(start.startedAt, ISO);
  const body = rest.slice(0, -1);
  for (const l of body) assert.deepEqual(Object.keys(l), LINE_KEYS, JSON.stringify(l));
  assert.deepEqual(body.map(l => [l.stage, l.event, l.step, l.result]), [
    ['inputs', 'start', null, 'running'], ['inputs', 'end', null, 'ok'], ['install', 'start', null, 'running'], ['launcher', 'start', null, 'running'],
    ['launcher', 'step-start', 'Step-LinuxRoot', 'running'], ['launcher', 'step-end', 'Step-LinuxRoot', 'failed']]);
  assert.ok(body.filter(l => l.event.endsWith('start')).every(l => ISO.test(l.startedAt) && l.endedAt === null), JSON.stringify(body));
  assert.equal(body[1].startedAt, body[0].startedAt, 'an end carries its start');
  assert.match(body[1].endedAt, ISO);
  assert.equal(body[4].startedAt, '2026-12-04T14:41:07.0000000+00:00', 'a launcher line keeps the launcher\'s own time');
  assert.equal(body[5].startedAt, '2026-12-04T14:41:07.0000000+00:00');
  assert.equal(body[5].endedAt, '2026-12-04T15:40:02.0000000+00:00');
  assert.equal(body[5].code, 'LINUX_OUTPUT_UNREADABLE', 'only the classified code, never its detail');
  const terminal = first.at(-1);
  assert.deepEqual([terminal.stage, terminal.event, terminal.result, terminal.code, terminal.failedStage, terminal.failedStep, terminal.status],
    ['run', 'end', 'failed', 'FLEET_LOCAL_INSTALL_NOT_VERIFIED', 'launcher', 'Step-LinuxRoot', 'BOOTSTRAP_STAGE_FAILED'], JSON.stringify(terminal));
  assert.equal(terminal.startedAt, start.startedAt); assert.match(terminal.endedAt, ISO);
  // while it ran: the step, since when, how long
  assert.deepEqual([value.mid.state, value.mid.stage, value.mid.step, value.mid.startedAt, value.mid.seconds],
    ['running', 'launcher', 'Step-LinuxRoot', '2026-12-04T14:41:07.0000000+00:00', 120], out);
  // after it: ended, how, with which code (read before the second run, from the same file)
  assert.deepEqual([value.end.state, value.end.result, value.end.code, value.end.failedStage, value.end.failedStep, value.end.version],
    ['ended', 'failed', 'FLEET_LOCAL_INSTALL_NOT_VERIFIED', 'launcher', 'Step-LinuxRoot', 'g000037'], out);
  // the second run is the current file: ok, no failed step
  const now = records(root);
  assert.deepEqual([now[0].version, now[0].lane, now.at(-1).result, now.at(-1).code, now.at(-1).failedStage], ['g000038', 'bootstrap', 'ok', null, null]);
  assert.deepEqual([value.after.state, value.after.result, value.after.version], ['ended', 'ok', 'g000038'], out);
});

// T2: running or cut off, told by the lock alone: a stage process holds running.lock; ended by its PID (never by name), the file has no
// terminal and the lock is free: interrupted, at the step it was in.
test('install progress: the lock tells a running stage from one cut off, and where it stopped', { skip }, async t => {
  const held = [];
  const root = tempRoot(t, held);
  const holder = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(`
if (-not (Open-InstallProgress ${psLiteral(root)} 'g000037' 'bootstrap')) { throw 'NOT_OPENED' }
Write-InstallProgress 'install' 'start'
Write-InstallProgress 'launcher' 'start'
Write-InstallProgress 'launcher' 'step-start' 'Step-LinuxRoot'
[Console]::Out.WriteLine('READY')
[void][Console]::In.ReadLine()`)], { cwd: RES, env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  held.push(holder);
  let said = '';
  await new Promise((resolve, reject) => {
    holder.stdout.on('data', d => { said += d; if (said.includes('READY')) resolve(); });
    holder.stderr.on('data', d => { said += d; });
    holder.on('exit', code => reject(new Error(`holder ended early (${code}): ${said}`)));
  });
  holder.removeAllListeners('exit');
  const running = ps(`ConvertTo-JsonLine (${readState(root)}) -Progress`);
  assert.deepEqual([running.value.state, running.value.stage, running.value.step], ['running', 'launcher', 'Step-LinuxRoot'], running.out);
  const ended = new Promise(resolve => holder.on('exit', resolve));
  assert.ok(process.kill(holder.pid), 'ended by its own PID');
  await ended;
  const cut = ps(`ConvertTo-JsonLine (${readState(root)}) -Progress`);
  assert.deepEqual([cut.value.state, cut.value.result, cut.value.stage, cut.value.step], ['interrupted', 'interrupted', 'launcher', 'Step-LinuxRoot'], cut.out);
  assert.match(cut.value.startedAt, ISO, cut.out);
  assert.ok(!records(root).some(l => l.stage === 'run' && l.event === 'end'), 'no terminal was written');
});

// T3: the launcher's step lines are copied into the record as the stage reads them; the verdict the stage takes is the same as before.
test('install progress: Invoke-StageChild -ProgressStage copies a child\'s start and step lines and keeps its verdict', { skip }, t => {
  const root = tempRoot(t);
  const child = path.join(root, 'fake-launcher.ps1');
  fs.writeFileSync(child, [
    "[Console]::Out.WriteLine('{\"started\":\"Step-LinuxRoot\",\"at\":\"2026-12-04T14:41:07.0000000+00:00\",\"ms\":1}')",
    "[Console]::Out.WriteLine('free text a tool printed')",
    "[Console]::Out.WriteLine('{\"name\":\"Step-LinuxRoot\",\"result\":\"ok\",\"rejectCode\":null,\"detail\":null,\"at\":\"2026-12-04T14:50:07.0000000+00:00\",\"ms\":2}')",
    "[Console]::Out.WriteLine('{\"status\":\"R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED\",\"role\":\"held\",\"started\":\"not-a-step\"}')",
  ].join('\r\n'));
  const { value, out } = ps(`
$null = Open-InstallProgress ${psLiteral(root)} 'g000037' 'bootstrap'
$run = Invoke-StageChild $PowerShellExe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ${psLiteral(child)}) 0 $null @{} -ProgressStage 'launcher'
Close-InstallProgress @{ status = 'FLEET_LIFECYCLE_COMPLETE' }
ConvertTo-JsonLine ([ordered]@{ exit = $run.exit; last = $run.last; stdout = $run.stdout }) -Progress`);
  assert.equal(value.exit, 0, out);
  assert.equal(value.last.status, 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED', out);
  assert.equal(value.stdout.split('\n').filter(Boolean).length, 4, 'every line still reaches the stage');
  const steps = records(root).filter(l => l.stage === 'launcher');
  assert.deepEqual(steps.map(l => [l.event, l.step, l.result, l.startedAt, l.endedAt]), [
    ['step-start', 'Step-LinuxRoot', 'running', '2026-12-04T14:41:07.0000000+00:00', null],
    ['step-end', 'Step-LinuxRoot', 'ok', '2026-12-04T14:41:07.0000000+00:00', '2026-12-04T14:50:07.0000000+00:00']], JSON.stringify(steps));
});

// T5: the terminal's result comes from the stage's own verdict, through the same judgement the outer run prints.
test('install progress: Get-InstallOutcome maps the stage verdict to ok, failed or restart', { skip }, () => {
  const { value, out } = ps(`
$cases = @(
  @{ status = 'FLEET_LIFECYCLE_COMPLETE'; mode = 'Reinstall' },
  @{ status = 'BOOTSTRAP_STAGE_FAILED'; code = 'FLEET_HOST_PREPARATION_FAILED:STAGE_CHILD_FAILED'; message = 'x' },
  @{ status = 'RESTART_THEN_RUN_THE_SAME_COMMAND'; code = 'RESTART_THEN_RUN_THE_SAME_COMMAND' },
  @{ status = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED'; bootstrapPhase = 'launcher'; companionHeadless = @{ status = 'COMPANION_HEADLESS_QUALIFIED' } },
  @{ status = 'FLEET_NODE_UPGRADE_REQUESTED' },
  $null)
ConvertTo-JsonLine @($cases | ForEach-Object { $o = Get-InstallOutcome $_; [ordered]@{ result = $o.result; code = $o.code } }) -Progress`);
  assert.deepEqual(value.map(o => [o.result, o.code]), [
    ['ok', null], ['failed', 'FLEET_HOST_PREPARATION_FAILED'], ['restart', 'RESTART_THEN_RUN_THE_SAME_COMMAND'],
    ['ok', null], ['ok', null], ['failed', null]], out);
});

// T6: the directory every local user may read and only SYSTEM and the Administrators may write; the install stage hands the same file to
// the host preparation (its existing -StepProgress).
test('install progress: the directory is SYSTEM and Administrators full control, local users read only; P1 gets -StepProgress', { skip }, () => {
  const { value, out } = ps(`
$sd = New-Object Security.AccessControl.DirectorySecurity
$sd.SetSecurityDescriptorSddlForm((Get-InstallProgressSddl))
$sid = [Security.Principal.SecurityIdentifier]
ConvertTo-JsonLine ([ordered]@{ owner = $sd.GetOwner($sid).Value; protected = $sd.AreAccessRulesProtected
  rules = @($sd.GetAccessRules($true, $true, $sid) | ForEach-Object { [ordered]@{ sid = $_.IdentityReference.Value; allow = [string]$_.AccessControlType; rights = [int]$_.FileSystemRights; inherit = [string]$_.InheritanceFlags } }) }) -Progress`);
  assert.equal(value.owner, 'S-1-5-32-544', out);
  assert.equal(value.protected, true, out);
  const bySid = Object.fromEntries(value.rules.map(r => [r.sid, r]));
  assert.deepEqual(Object.keys(bySid).sort(), ['S-1-5-18', 'S-1-5-32-544', 'S-1-5-32-545'], out);
  assert.ok(value.rules.every(r => r.allow === 'Allow' && /ContainerInherit/.test(r.inherit) && /ObjectInherit/.test(r.inherit)), out);
  assert.equal(bySid['S-1-5-18'].rights & 0x1f01ff, 0x1f01ff, out);
  assert.equal(bySid['S-1-5-32-544'].rights & 0x1f01ff, 0x1f01ff, out);
  assert.equal(bySid['S-1-5-32-545'].rights & 0x89, 0x89, 'users read data, attributes and permissions');
  assert.equal(bySid['S-1-5-32-545'].rights & 0x500d0156, 0, 'users have no write, append, delete or permission change');
  const text = fs.readFileSync(BOOT, 'utf8');
  const stage = text.slice(text.indexOf('function Invoke-Stage {'), text.indexOf('function Invoke-Bootstrap('));
  assert.match(stage, /\$p1Args \+= @\('-StepProgress', /, 'the install stage passes -StepProgress to P1');
  assert.match(stage, /if \(-not \$locked\) \{ throw 'FLEET_INSTALL_ALREADY_RUNNING' \}[\s\S]{0,600}Initialize-InstallProgressRoot[\s\S]{0,300}Open-InstallProgress/, 'the record is opened under the install lock');
  assert.match(stage, /Close-InstallProgress \$verdict/, 'the stage writes its terminal');
});

// README 5.2 liveness one-liner, run as written against a temporary root: no directory, no lock file and a released lock answer
// "没在跑"; a held lock answers "在跑" (the same order as Test-InstallProgressRunning: the lock file must exist first).
test('install progress: the README liveness line says not running when the directory or the lock file is missing', { skip }, t => {
  const readme = fs.readFileSync(path.join(RES, 'rollout', 'fleet', 'README.md'), 'utf8');
  const PROD = String.raw`C:\ProgramData\WhimwrenInstallProgress\running.lock`;
  const line = readme.match(/```powershell\r?\n\s*(.*running\.lock.*)\r?\n\s*```/)?.[1];
  assert.ok(line?.includes(`'${PROD}'`), 'README 5.2 has the liveness line on the production lock');
  const root = tempRoot(t);
  const at = lock => `& { ${line.replaceAll(`'${PROD}'`, psLiteral(lock))} }`;
  const missingDir = path.join(root, 'absent', 'running.lock');
  const lock = path.join(root, 'running.lock');
  const { value, out } = ps(`
$noDir = ${at(missingDir)}
$noFile = ${at(lock)}
[IO.File]::WriteAllText(${psLiteral(lock)}, '')
$released = ${at(lock)}
$h = [IO.File]::Open(${psLiteral(lock)}, 'Open', 'ReadWrite', 'None')
try { $held = ${at(lock)} } finally { $h.Dispose() }
ConvertTo-JsonLine ([ordered]@{ noDir = ($noDir -ceq '没在跑'); noFile = ($noFile -ceq '没在跑'); released = ($released -ceq '没在跑'); held = ($held -ceq '在跑') }) -Progress`);
  assert.deepEqual(value, { noDir: true, noFile: true, released: true, held: true }, out);
});

// T7 (task 9caf64ae): every launcher step that writes its start line also writes an end line of the same name, on the way out of the
// step whether it passed or failed, so the record says when each step ended and how. The template's own functions, its progress
// handler on $Done and its own top-level Register-LaunchSteps line, run as a launcher child of the real Invoke-StageChild -ProgressStage
// 'launcher', the record read back from current.jsonl. Steps: Step-Identity (refused: not the operator), Step-HostHygiene (passed;
// refused: an injection variable), Step-CarryCompanionWslRecord (a first install: nothing to carry), Step-Output (passed; refused: the
// launch directory is there; -ForBaselineRefusal through the wrapper). Stand-in steps registered by the same line: Step-Outer calling
// Step-Inner (nested pairs; the state between them still says Step-Outer), Step-Probe (reads a script variable and its caller's local
// through the wrapper's frames), Step-Args (positional, array and switch arguments), Step-StopInside (Stop-Launch inside a step: no line
// of its own); and Stop-Launch outside any step (one Stop-Launch pair with its code). Windows PowerShell 5.1.
const TPL = path.join(RES, 'reinstall', 'launcher', 'template.ps1');
test('install progress: every launcher step that writes its start writes an end of the same name, passed or failed', { skip }, t => {
  const root = tempRoot(t);
  const ci = path.join(root, 'ci');
  const child = path.join(root, 'launcher-steps.ps1');
  fs.writeFileSync(child, `$ErrorActionPreference = 'Stop'; Set-StrictMode -Version 2.0; $ProgressPreference = 'SilentlyContinue'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(TPL)}, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'PARSE_ERRORS' }
foreach ($f in @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Parent -is [Management.Automation.Language.NamedBlockAst] }, $false))) { . ([scriptblock]::Create($f.Extent.Text)) }
foreach ($x in @($ast.EndBlock.Statements)) {
  $top = $x -is [Management.Automation.Language.AssignmentStatementAst] -and $x.Left.Extent.Text -cin @('$U8', '$LaunchClock', '$Progress', '$Done', '$CarriedTokens')
  if ($top -or ($x -is [Management.Automation.Language.PipelineAst] -and $x.Extent.Text.StartsWith('$Done.add_CollectionChanged('))) { . ([scriptblock]::Create($x.Extent.Text)) }
}
$InstalledCiRoot = ${psLiteral(ci)}; $TargetCiRoot = $InstalledCiRoot; $Out = Join-Path $InstalledCiRoot 'launch'
$OperatorSid = 'S-1-5-21-0-0-0-1'; $NodeHostname = $env:COMPUTERNAME; $FleetFirstInstall = $true; $FleetFirstInstallDirectory = $null; $InstalledRoot = Join-Path $InstalledCiRoot 'resident'; $TargetRoot = $InstalledRoot
$CiSweepParents = @($InstalledCiRoot); $InstalledSpool = Join-Path $InstalledCiRoot 'formal-spool'; $Spool = Join-Path $TargetCiRoot 'formal-spool'
$SourceSha = 'a' * 40; $PackageHead = 'b' * 40; $PackageManifestSha256 = 'c' * 64; $PlanSha256 = 'd' * 64; $FleetPlanSha256 = 'e' * 64; $InstalledReceiptSha256 = $null
$StageParent = Join-Path $InstalledCiRoot 'stage'; $ArchiveReason = 'test'
Get-ChildItem Env: | Where-Object { $_.Name -match '^(COR_ENABLE_PROFILING|COR_PROFILER|COR_PROFILER_PATH(_32|_64)?|CORECLR_.*|COMPlus_.*|DOTNET_.*|NODE_OPTIONS)$' } | ForEach-Object { Remove-Item -LiteralPath ('Env:' + $_.Name) }
$ProbeValue = 'script-scope'
$checks = [ordered]@{}
function Step-Inner { 'inner' }
function Step-Outer { $i = Step-Inner; 'outer+' + $i }
function Step-Probe { [ordered]@{ value = $ProbeValue; caller = $CallerValue } }
function Step-Args($list, [string]$text, [switch]$flag) { [ordered]@{ count = @($list).Count; text = $text; flag = [bool]$flag } }
function Step-StopInside { Stop-Launch 'INSIDE_STEP_STOPPED' $null }
$direct = @{ output = \${function:Step-Output}; args = \${function:Step-Args} }
# the template's own registration line, as its top level runs it (after every function, before #region main)
$register = @($ast.EndBlock.Statements | Where-Object { $_.Extent.Text -ceq 'Register-LaunchSteps' })
if ($register.Count -gt 1) { throw ('REGISTER_NOT_ONE:' + $register.Count) }
foreach ($x in $register) { . ([scriptblock]::Create($x.Extent.Text)) }
$checks['wrapped'] = [string](Get-Command Step-Probe -CommandType Function).ScriptBlock -cmatch 'Invoke-LaunchStep'
$calls = @(
  { Step-Identity },
  { Step-HostHygiene },
  { $env:NODE_OPTIONS = '--inspect'; try { Step-HostHygiene } finally { Remove-Item Env:NODE_OPTIONS } },
  { $null = Step-CarryCompanionWslRecord $null },
  { Step-Output },
  { Step-Output },
  { $checks['outer'] = Step-Outer },
  { $CallerValue = 'caller-scope'; $checks['probe'] = Step-Probe },
  { $checks['switch'] = [ordered]@{ wrapped = (Step-Output -ForBaselineRefusal); direct = (& $direct.output -ForBaselineRefusal) } },
  { $checks['args'] = [ordered]@{ wrapped = (Step-Args @(1, 2, 3) 'x' -flag); direct = (& $direct.args @(1, 2, 3) 'x' -flag) } },
  { Stop-Launch 'OUTSIDE_STEP_STOPPED' $null },
  { [IO.File]::Delete((Join-Path $Out 'terminal.json')); Step-StopInside })
foreach ($c in $calls) { try { & $c } catch { [Console]::Out.WriteLine('thrown: ' + $_.Exception.Message) } }
[Console]::Out.WriteLine((ConvertTo-Json -Depth 5 -Compress -InputObject ([ordered]@{ status = 'STEPS_RAN'; checks = $checks })))
`);
  const { value, out } = ps(`
$null = Open-InstallProgress ${psLiteral(root)} 'g000037' 'bootstrap'
Write-InstallProgress 'launcher' 'start'
$run = Invoke-StageChild $PowerShellExe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ${psLiteral(child)}) 0 $null @{} -ProgressStage 'launcher'
$all = @(Read-InstallProgressLines (Join-Path ${psLiteral(root)} 'current.jsonl'))
$k = -1; for ($i = 0; $i -lt $all.Count; $i++) { $o = Read-InstallProgressJson $all[$i]; if ($k -lt 0 -and (Get-Key $o 'event') -ceq 'step-end' -and (Get-Key $o 'step') -ceq 'Step-Inner') { $k = $i } }
$afterInner = $(if ($k -ge 0) { Get-InstallProgressState @($all[0..$k]) $true } else { $null })
Close-InstallProgress @{ status = 'FLEET_LIFECYCLE_COMPLETE' }
ConvertTo-JsonLine ([ordered]@{ exit = $run.exit; last = $run.last; stdout = $run.stdout; stderr = $run.stderr; afterInner = $afterInner }) -Progress`);
  assert.equal(value.exit, 0, out);
  assert.equal(value.last?.status, 'STEPS_RAN', out);
  const steps = records(root).filter(l => l.stage === 'launcher' && l.event.startsWith('step-'));
  // each start has an end of its own name, matched as a stack (an inner step ends before its outer one), the end carrying its start's time
  const ended = [];
  const stack = [];
  steps.forEach((l, i) => {
    if (l.event === 'step-start') { stack.push({ l, i, end: null }); ended.push(stack.at(-1)); return; }
    if (stack.length && stack.at(-1).l.step === l.step) stack.pop().end = l;
  });
  for (const { l, i, end } of ended) {
    assert.ok(end, `${l.step} (line ${i}) has no step-end of its own name: ${JSON.stringify(steps)}`);
    assert.equal(end.startedAt, l.startedAt, `${l.step} (line ${i}): its end carries its own start: ${JSON.stringify(steps)}`);
    assert.match(String(end.endedAt), ISO, JSON.stringify(end));
  }
  const thrown = value.stdout.split('\n').filter(l => l.startsWith('thrown: ')).map(l => l.slice(8).split(':')[0].trim());
  assert.deepEqual(thrown, ['OWNER_ACCOUNT_REQUIRED', 'ENVIRONMENT_INJECTION_REFUSED', 'EXISTING_EXECUTION_PRESERVED', 'OUTSIDE_STEP_STOPPED', 'INSIDE_STEP_STOPPED'], value.stdout);
  assert.deepEqual(ended.map(({ l }) => l.step), ['Step-Identity', 'Step-HostHygiene', 'Step-HostHygiene', 'Step-CarryCompanionWslRecord', 'Step-Output', 'Step-Output',
    'Step-Outer', 'Step-Inner', 'Step-Probe', 'Step-Output', 'Step-Args', 'Stop-Launch', 'Step-StopInside'], JSON.stringify(steps));
  // refused steps end failed with their code; a Stop-Launch inside a step is that step's failed end, outside any step a pair of its own
  assert.deepEqual(ended.map(({ end }) => [end.step, end.result, end.code]), [
    ['Step-Identity', 'failed', 'OWNER_ACCOUNT_REQUIRED'], ['Step-HostHygiene', 'ok', null], ['Step-HostHygiene', 'failed', 'ENVIRONMENT_INJECTION_REFUSED'],
    ['Step-CarryCompanionWslRecord', 'ok', null], ['Step-Output', 'ok', null], ['Step-Output', 'failed', 'EXISTING_EXECUTION_PRESERVED'],
    ['Step-Outer', 'ok', null], ['Step-Inner', 'ok', null], ['Step-Probe', 'ok', null], ['Step-Output', 'ok', null], ['Step-Args', 'ok', null],
    ['Stop-Launch', 'failed', 'OUTSIDE_STEP_STOPPED'], ['Step-StopInside', 'failed', 'INSIDE_STEP_STOPPED']], JSON.stringify(steps));
  // nested: Outer start, Inner start, Inner end, Outer end, paired by name; between them the current step is still Step-Outer
  const o = steps.findIndex(l => l.event === 'step-start' && l.step === 'Step-Outer');
  assert.deepEqual(steps.slice(o, o + 4).map(l => `${l.event}:${l.step}`), ['step-start:Step-Outer', 'step-start:Step-Inner', 'step-end:Step-Inner', 'step-end:Step-Outer']);
  assert.deepEqual([value.afterInner?.state, value.afterInner?.stage, value.afterInner?.step, value.afterInner?.startedAt], ['running', 'launcher', 'Step-Outer', steps[o].startedAt], out);
  // through the wrapper: the step's return value, a script variable and the caller's local, positional, array and switch arguments
  const { checks } = value.last;
  assert.equal(checks.wrapped, true, 'Step-Probe in the script scope is the registered wrapper');
  assert.equal(checks.outer, 'outer+inner');
  assert.deepEqual(checks.probe, { value: 'script-scope', caller: 'caller-scope' });
  assert.deepEqual(checks.switch, { wrapped: false, direct: false }, '-ForBaselineRefusal reaches Step-Output through the wrapper');
  assert.deepEqual(checks.args, { wrapped: { count: 3, text: 'x', flag: true }, direct: { count: 3, text: 'x', flag: true } });
});
