// A first install goes from the verified, confirmed pause straight to the companion account switch (Fable ruling 11-19 renew-key,
// "补：对路八处" 3). The install registers the companion's first task with the companion account's interactive token, which an account
// that never logs on cannot run: Step-StartCompanion reports not started, and the switch (which replaces that task and qualifies the
// companion in session 0 itself) never ran: BOOTSTRAP_FIRST_INSTALL_COMPANION_SWITCH_NOT_DONE. A reinstall is unchanged. The launcher
// template's own assignments, run under Windows PowerShell 5.1 with the two steps replaced by counters.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { StatusBoard } from '../src/status.mjs';
import { removeTestDirectory } from '../../../scripts/ci/test-temp-cleanup.mjs';

const RES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TPL = path.join(RES, 'reinstall', 'launcher', 'template.ps1');
const CONT = path.join(RES, 'reinstall', 'launcher', 'continue-install.ps1');
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const skip = process.platform === 'win32' ? false : 'Windows PowerShell 5.1 runs on Windows only';
const psLiteral = value => `'${String(value).replaceAll("'", "''")}'`;

function run({ firstInstall, verified = true, paused = true, maintenance = false, afterInstall = false }) {
  const command = `$ErrorActionPreference = 'Stop'; Set-StrictMode -Version 2
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(TPL)}, [ref]$tokens, [ref]$errors)
$FleetFirstInstall = ${firstInstall ? '$true' : '$null'}; $CompanionMaintenance = ${maintenance ? '$true' : '$false'}
$verify = @{ status = ${verified ? "'RESIDENT_VERIFIED'" : "'R4_WINDOWS_REINSTALLED_VERIFY_NOT_PASSED_RESIDENT_STOPPED'"} }; $pause = @{ confirmed = ${paused ? '$true' : '$false'} }
$afterInstall = ${afterInstall ? '$true' : '$false'}
$script:starts = 0; $script:switches = 0
$script:steps = @()
$fn = { param($name) @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $true))[0] }
. ([scriptblock]::Create((& $fn 'Get-Key').Extent.Text))
# the real Step-StartCompanion's first statement (a first install steps aside there, as every old-resident step does), then a counter
# for the interactive start it would make
$first = (& $fn 'Step-StartCompanion').Body.EndBlock.Statements[0].Extent.Text
. ([scriptblock]::Create('function Step-StartCompanion { ' + $first + "\`n" + '$script:starts++; $script:steps += ''start''; @{ started = $afterInstall } }'))
function Step-CompanionHeadless { $script:switches++; $script:steps += 'switch'; @{ ran = $true } }
$statements = @()
if ($afterInstall) {
  $cont = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(CONT)}, [ref]$tokens, [ref]$errors)
  $helper = @($cont.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq 'Step-ContinueAfterInstall' }, $true))
  if ($helper.Count -ne 1) { throw 'CONTINUATION_NOT_UNIQUE' }
  $early = $helper[0].Find({ param($n) $n -is [Management.Automation.Language.CommandAst] -and
    $n.GetCommandName() -cin @('Step-StartCompanion', 'Start-CompanionTask', 'Step-CompanionHeadless') }, $true)
  if ($early) { throw 'CONTINUATION_TOUCHES_COMPANION_BEFORE_CONNECTION_CHECK' }
  $gate = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.CommandAst] -and
    $n.GetCommandName() -ceq 'Confirm-FleetCiAfterInstall' }, $true))
  if ($gate.Count -ne 1) { throw 'CONNECTION_CHECK_NOT_UNIQUE' }
  $statement = $gate[0].Parent.Parent.Parent
  if ($statement -isnot [Management.Automation.Language.IfStatementAst]) { throw 'CONNECTION_CHECK_NOT_GUARDED' }
  $statements += $statement
  $install = @{ receiptSha256 = 'receipt-digest' }
  $pause.requestSha256 = 'pause-digest'
}
function Confirm-FleetCiAfterInstall($receipt, $pauseDigest) {
  if ($receipt -cne 'receipt-digest' -or $pauseDigest -cne 'pause-digest') { throw 'CONNECTION_CHECK_INPUTS_CHANGED' }
  $script:steps += 'connection'
}
foreach ($name in @('maintenanceDeferred', 'companion', 'companionHeadless')) {
  $nodes = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq ('$' + $name) }, $true))
  if ($nodes.Count -ne 1) { throw ('ASSIGNMENT_NOT_UNIQUE:' + $name + ':' + $nodes.Count) }
  $statements += $nodes[0]
}
foreach ($statement in ($statements | Sort-Object { $_.Extent.StartOffset })) {
  . ([scriptblock]::Create($statement.Extent.Text))
}
$result = @{ starts = $script:starts; switches = $script:switches }
if ($afterInstall) { $result.steps = $script:steps }
ConvertTo-Json -InputObject $result -Compress`;
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { cwd: RES, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return JSON.parse(String(r.stdout).trim().split(/\r?\n/).at(-1));
}

test('a first install: verified and paused, the switch runs without the interactive companion start', { skip, timeout: 300_000 }, () => {
  assert.deepEqual(run({ firstInstall: true }), { starts: 0, switches: 1 });
});
test('a first install not verified or not paused: neither the start nor the switch', { skip, timeout: 300_000 }, () => {
  assert.deepEqual(run({ firstInstall: true, paused: false }), { starts: 0, switches: 0 });
  assert.deepEqual(run({ firstInstall: true, verified: false }), { starts: 0, switches: 0 });
});
test('a reinstall is unchanged: the companion is started first, and a start that failed keeps the switch from running', { skip, timeout: 300_000 }, () => {
  assert.deepEqual(run({ firstInstall: false }), { starts: 1, switches: 0 });
  assert.deepEqual(run({ firstInstall: false, paused: false }), { starts: 0, switches: 0 });
});

// continue.py keeps the connection gate and companion steps in the generated launcher's main flow.
test('the continuation after the install: a first install does not start the companion first; a reinstall does', { skip, timeout: 300_000 }, () => {
  assert.deepEqual(run({ firstInstall: true, afterInstall: true }), { starts: 0, switches: 1, steps: ['connection', 'switch'] });
  assert.deepEqual(run({ firstInstall: false, afterInstall: true }), { starts: 1, switches: 1, steps: ['connection', 'start', 'switch'] });
});

// PR-1, the place that decides FIRST_INSTALL_DONE (rollout/fleet/bootstrap.ps1 Get-LauncherVerdict, which the drill's entry turns into
// FIRST_INSTALL_DONE or its stop code): a first install is done when it ended verified and paused and the companion switch passed; one whose
// switch did not pass stops with the switch's status. d81efffe: there is no role to judge, the resident has none. A reinstall is unchanged.
const BOOTSTRAP = path.join(RES, 'rollout', 'fleet', 'bootstrap.ps1');
const ENTRY = path.join(RES, 'drill', 'first-install-entry.ps1');
test('a first install is done only with the companion switch passed; a switch that did not pass stops with its status', { skip, timeout: 300_000 }, () => {
  const command = `$ErrorActionPreference = 'Stop'; Set-StrictMode -Version 2
$load = { param($file, [string[]]$names)
  $tokens = $null; $errors = $null; $a = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
  foreach ($name in $names) { . ([scriptblock]::Create(@($a.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $true))[0].Extent.Text)) }
  foreach ($name in $names) { Set-Item -Path ('function:global:' + $name) -Value (Get-Item -LiteralPath ('function:' + $name)).ScriptBlock } }
& $load ${psLiteral(BOOTSTRAP)} @('Get-Key', 'Get-LauncherVerdict')
& $load ${psLiteral(ENTRY)} @('Get-EntryProperty', 'ConvertTo-FirstInstallEntryResult')
$out = @()
$Q = 'COMPANION_HEADLESS_QUALIFIED'; $F = 'COMPANION_HEADLESS_FELL_BACK'
foreach ($c in @(@($true, $Q), @($true, $F), @($false, $Q), @($false, $F))) {
  $term = [ordered]@{ status = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED'; companionHeadless = [ordered]@{ ran = $true; status = $c[1] } }
  $v = Get-LauncherVerdict $c[0] $term
  $e = ConvertTo-FirstInstallEntryResult $v $(if ($v.status -ceq 'BOOTSTRAP_DONE') { 0 } else { 1 }) 'C:\t' 'C:\n.exe'
  $out += ,([ordered]@{ first = $c[0]; sw = $c[1]; status = $v.status; code = (Get-Key $v 'code'); entry = $e.status; stopCode = $e.stopCode; companionSwitch = $v.companionSwitch })
}
ConvertTo-Json -InputObject $out -Compress`;
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { cwd: RES, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const got = JSON.parse(String(r.stdout).trim().split(/\r?\n/).at(-1)).map(x => [x.first, x.sw, x.status, x.code, x.entry, x.stopCode, x.companionSwitch]);
  const Q = 'COMPANION_HEADLESS_QUALIFIED', F = 'COMPANION_HEADLESS_FELL_BACK';
  assert.deepEqual(got, [
    [true, Q, 'BOOTSTRAP_DONE', null, 'FIRST_INSTALL_DONE', null, Q],
    // the switch did not pass: the stop code is the switch's status, as before (the role is no longer judged before it)
    [true, F, 'BOOTSTRAP_FIRST_INSTALL_COMPANION_SWITCH_NOT_DONE', F, 'FIRST_INSTALL_STOPPED', F, F],
    // a reinstall's verdict is as before, whatever the switch did
    [false, Q, 'BOOTSTRAP_DONE', null, 'FIRST_INSTALL_DONE', null, Q],
    [false, F, 'BOOTSTRAP_DONE', null, 'FIRST_INSTALL_DONE', null, F],
  ], r.stdout);
});

// d81efffe: PR-A's resident has no role at all, so the launcher's post-install wait is the runner-quiet wait and nothing else. The status
// the template reads is the real producer's (StatusBoard, IDLE, snapshot()); a first install's verdict over that terminal is BOOTSTRAP_DONE.
test("a first install against the slimmed resident's real status ends done without a first-train wait", { skip, timeout: 300_000 }, (t) => {
  // the real producer's own shape, at a fixed time: no clock of the test's is read
  const board = new StatusBoard({ clock: () => 1796656720026 });
  board.setState('IDLE');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-quiet-')); t.after(() => removeTestDirectory(root));
  fs.mkdirSync(path.join(root, 'state'));
  fs.writeFileSync(path.join(root, 'state', 'status.json'), JSON.stringify(board.snapshot()));
  const command = `$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(TPL)}, [ref]$tokens, [ref]$errors)
foreach ($f in @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
    ($n.Name -cin @('Read-StatusBytes', 'Get-Key', 'Parse-Json', 'Step-WaitRunnerQuiet')) }, $false))) {
  . ([scriptblock]::Create($f.Extent.Text))
}
$null = [Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$Js = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$InstalledRoot = ${psLiteral(root)}; $RunnerQuietWaitSeconds = 900; $NodeName = 'node'; $CiSourceManifestSha256 = ('a' * 64)
function Get-RunnerState { [ordered]@{ flags = [ordered]@{ originalBinary = $true; stoppedPid0 = $true } } }
function Start-Sleep { param([int]$Seconds) }
$script:waits = @()
function Wait-Until($condition, [int]$seconds) { $script:waits = @($script:waits) + $seconds; return [bool](& $condition) }
function Write-Json([string]$name, $obj) { }
$Progress = @{ out = $null; elevated = $null; count = 0; pins = $null }
$Done = New-Object Collections.ObjectModel.ObservableCollection[string]
$quiet = Step-WaitRunnerQuiet
$verify = [ordered]@{ status = 'RESIDENT_VERIFIED' }; $pause = [ordered]@{ confirmed = $true }
$nodes = @($ast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.AssignmentStatementAst] -and $_.Left.Extent.Text -ceq '$terminal' })
if ($nodes.Count -ne 1) { throw ('TERMINAL_ASSIGNMENT_NOT_ONE:' + $nodes.Count) }
. ([scriptblock]::Create($nodes[0].Extent.Text))
$terminal['companionHeadless'] = [ordered]@{ ran = $true; status = 'COMPANION_HEADLESS_QUALIFIED' }
$btokens = $null; $berrors = $null
$bast = [Management.Automation.Language.Parser]::ParseFile(${psLiteral(BOOTSTRAP)}, [ref]$btokens, [ref]$berrors)
foreach ($f in @($bast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -cin @('Get-Key', 'Get-LauncherVerdict') }, $false))) {
  . ([scriptblock]::Create($f.Extent.Text))
}
$v = Get-LauncherVerdict $true $terminal
ConvertTo-Json -InputObject ([ordered]@{ waits = @($script:waits); hasRole = ($terminal.Keys -contains 'role'); terminalStatus = $terminal.status
  runnerQuiet = $terminal['runnerQuiet']; verdict = $v.status; stepDone = @($Done) }) -Compress`;
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { cwd: RES, env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const got = JSON.parse(String(r.stdout).trim().split(/\r?\n/).at(-1));
  assert.deepEqual(got.waits, [900], `only the runner-quiet wait runs: ${r.stdout}`);
  assert.equal(got.hasRole, false, `the terminal carries no role: ${r.stdout}`);
  assert.equal(got.runnerQuiet.runnerQuiet, true, r.stdout);
  assert.equal(got.runnerQuiet.seconds, 0, `the wait passed on its first poll, not after the whole budget: ${r.stdout}`);
  assert.deepEqual(got.stepDone, ['runner-quiet'], r.stdout);
  assert.equal(got.verdict, 'BOOTSTRAP_DONE', r.stdout);
});
