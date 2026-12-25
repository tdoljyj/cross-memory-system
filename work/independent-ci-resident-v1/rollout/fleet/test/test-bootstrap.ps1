<#
  Offline check of rollout/fleet/bootstrap.ps1's pure functions (the asset set and its sums files, the prerequisite manifest, the
  elevated command and the UAC refusal). Nothing on the host is read or changed; the functions are taken from the real script by AST.
  The fleet-node-powershell.test.mjs wrapper builds the first-install kit fixture and passes its path here.
#>
param([Parameter(Mandatory = $true)][string]$ReinstallKit,
  [Parameter(Mandatory = $true)][ValidatePattern('^http://127\.0\.0\.1:[0-9]+$')][string]$RpcFixtureUrl)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web.Extensions   # JavaScriptSerializer (Windows PowerShell 5.1 does not load it by itself)
$here = $PSScriptRoot
$DebugBase = ''
$DebugRound = $false
$recoveryRecord = $null
$approval = $null
$script:n = 0
# Every failed check is named (a failure does not hide the checks after it); the run fails at the end when any did.
$script:failures = New-Object Collections.Generic.List[string]
function Yes([bool]$ok, [string]$what) { if (-not $ok) { $script:failures.Add($what) } else { $script:n++ } }
function Throws([scriptblock]$b, [string]$like, [string]$what) { $m = $null; try { & $b } catch { $m = $_.Exception.Message }; Yes ($null -ne $m -and $m -like $like) ($what + ' (got: ' + $m + ')') }
# A group of checks whose code may not exist yet: an exception fails the group by name, the run goes on.
function Case([string]$what, [scriptblock]$b) { try { & $b } catch { $script:failures.Add($what + ' (threw: ' + $_.Exception.Message + ')') } }
# Invoke-Stage's fragments run below without a progress record: the record's calls in them do nothing here (a case that tests the
# record loads the real functions in its own scope).
function Write-InstallProgress { }
function Close-InstallProgress { }

$file = Join-Path (Split-Path -Parent $here) 'bootstrap.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
Yes ($errors.Count -eq 0) 'parse:bootstrap.ps1'
$functions = @{}
foreach ($f in $ast.FindAll({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)) { $functions[$f.Name] = $f.Extent.Text }
# The host stage's elevation functions live in package-lifecycle.ps1 (bootstrap.ps1 has a size limit); they are taken from it by AST too.
$lifecycleAst = [Management.Automation.Language.Parser]::ParseFile((Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1'), [ref]$null, [ref]$null)
# 1942c168: the "does not elevate" assertions below read the moved functions' text too (they only read bootstrap.ps1's, and passed whatever the lifecycle held).
$lifecycleText = [IO.File]::ReadAllText((Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1'))
foreach ($f in $lifecycleAst.FindAll({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] }, $true)) { if ($f.Name -cin @('Start-ShellRunAs','Get-BootstrapRerunArguments','Restart-Bootstrap','Get-BootstrapOwnerNow','Wait-BootstrapOwnerBeat','Invoke-HostElevation','Invoke-Elevated')) { $functions[$f.Name] = $f.Extent.Text } }
Yes ($functions.ContainsKey('Get-Key')) 'present:Get-Key'
if ($functions.ContainsKey('Get-Key')) { . ([scriptblock]::Create($functions['Get-Key'])) }
Case 'first-install:one-UAC' {
  $bootstrap = $functions['Invoke-Bootstrap']
  Yes ($bootstrap -match 'Invoke-HostElevation \$entryScript' -and $functions['Invoke-HostElevation'] -match "Invoke-Elevated 'install'" -and
    $bootstrap -notmatch "Invoke-Elevated 'host'" -and $lifecycleText -notmatch "Invoke-Elevated 'host'") 'first-install:host-and-launcher-use-one-elevation'
  Yes ($functions['Invoke-Stage'] -match "(?s)FIRST_INSTALL_HOST_READY.*Invoke-FirstInstallLauncher") 'first-install:launcher-starts-only-after-host-ready'
}
Case 'lifecycle:OS facts instead of the prior install receipt' {
  $bootstrap = $functions['Invoke-Bootstrap']
  Yes ($bootstrap -notmatch '\$ReceiptFile' -and $bootstrap -match 'Get-FleetLifecycleMode') 'lifecycle:single-entry-without-receipt-gate'
  Yes ($bootstrap -match 'upgrade\.mjs' -and $bootstrap -match 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL') 'lifecycle:upgrade-and-same-package-reinstall'
  Yes ($bootstrap -match "'Retire'" -and $bootstrap -match "'Rollback'") 'lifecycle:explicit-actions'
}
Case 'lifecycle:protected destructive stage' {
  $stage = $functions['Invoke-Stage']
  Yes ($stage -match 'Invoke-FleetLifecycle' -and $stage -match 'ExpectedOperatorSid') 'lifecycle:one-protected-operation'
  $module = Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1'
  if (-not [IO.File]::Exists($module)) { throw 'lifecycle module missing' }
  . $module
  $empty = @{ complete = $true; residue = @() }
  $dirty = @{ complete = $true; residue = @('directory:resident') }
  Yes ((Get-FleetLifecycleMode 'Install' $empty $null) -ceq 'Fresh') 'lifecycle:truly-empty'
  Yes ((Get-FleetLifecycleMode 'Install' $dirty $null) -ceq 'InspectUpgrade') 'lifecycle:residual-machine'
  Yes ((Get-FleetLifecycleMode 'Install' $empty @{ mode = 'Reinstall' }) -ceq 'Resume') 'lifecycle:resume-before-empty'
  Yes ((Get-FleetLifecycleMode 'Rollback' $dirty $null) -ceq 'Rollback') 'lifecycle:only-explicit-rollback'
  Yes ((Get-FleetLifecycleMode 'Retire' $dirty $null) -ceq 'Retire') 'lifecycle:only-explicit-retirement'
  $block = Invoke-FleetMaintenance -Phase 'preview' -Context @{}
  Yes ($block.code -ceq 'FLEET_MAINTENANCE_ACTION_REFUSED') 'lifecycle:service-unavailable-before-delete'
}
# d81efffe (1009): the inventory is a read the mode decision takes only when it needs it. A journal to resume
# answers before any fact is read; the bootstrap call site passes the read as a scriptblock, never the read itself.
Case 'lifecycle:the-inventory-is-taken-only-when-the-decision-needs-it' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  Yes ((Get-FleetLifecycleMode 'Install' { @{ residue = @('service:x'); complete = $true } } $null) -ceq 'InspectUpgrade') 'lifecycle:scriptblock-facts-read-when-needed'
  Yes ((Get-FleetLifecycleMode 'Install' { throw 'FACTS_READ' } @{ mode = 'Reinstall' }) -ceq 'Resume') 'lifecycle:resume-never-reads-the-inventory'
  Yes ((Get-FleetLifecycleMode 'Install' { @{ residue = @(); complete = $true } } $null) -ceq 'Fresh') 'lifecycle:scriptblock-empty-is-fresh'
  Yes (-not [IO.File]::ReadAllText($file).Contains('(Get-FleetInventory) $progress')) 'lifecycle:bootstrap-passes-the-read-not-the-result'
}
# 12-07 两轮交付在 cleanup 之前就把 operation.json 写成了 operatorSid:''（Invoke-Stage 的 $ExpectedOperatorSid 被入口的 param 块
# 清空，New-FleetProgress 照抄）。修好后 context 是真 SID，读到这份旧记录会撞 2124 行的比较：空 SID 不代表任何身份，只有本缺陷
# 写得出来，所以 RetargetReinstall 接管时按过时处理；换成另一个真 SID 的不一致仍然抛 FLEET_PROGRESS_DIFFERS:operatorSid。
Case 'lifecycle:an empty operator SID journal is taken over, another operator still refused' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $directory = Join-Path $env:TEMP ('whimwren-lifecycle-sid-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($directory)
  $journal = Join-Path $directory 'operation.json'
  $record = [ordered]@{ contract = 'whimwren.fleet.lifecycle-progress/1'; operationId = ('a' * 32); mode = 'Reinstall'; step = 'cleanup'
    machine = 'FIXTURE'; operatorSid = ''; action = 'Install'; archiveSha256 = ('e' * 64); acceptanceSha256 = ('f' * 64) }
  $context = @{ machine = 'FIXTURE'; operatorSid = 'S-1-5-21-1-2-3-1000'; archiveSha256 = ('a' * 64); acceptanceSha256 = ('b' * 64)
    action = 'Install'; reinstallOperation = '71000000-0000-4000-8000-000000000016' }
  try {
    [IO.File]::WriteAllText($journal, (ConvertTo-Json -InputObject $record -Compress))
    $taken = Read-FleetProgress $journal $context -RetargetReinstall
    Yes ($null -ne $taken -and $taken.operationId -ceq ('a' * 32) -and $taken.operatorSid -ceq 'S-1-5-21-1-2-3-1000' -and
      $taken.maintenanceOperationId -ceq '71000000-0000-4000-8000-000000000016' -and $taken.step -ceq 'intent' -and
      $taken.archiveSha256 -ceq ('a' * 64)) ('lifecycle:empty-sid-journal-taken-over got=' + (ConvertTo-Json $taken -Compress))
    $record.operatorSid = 'S-1-5-21-1-2-3-2000'
    [IO.File]::WriteAllText($journal, (ConvertTo-Json -InputObject $record -Compress))
    Throws { Read-FleetProgress $journal $context -RetargetReinstall } 'FLEET_PROGRESS_DIFFERS:operatorSid' 'lifecycle:another-operator-refused'
  } finally {
    [IO.File]::Delete($journal)
    [IO.Directory]::Delete($directory)
  }
}
Case 'lifecycle:durable cleanup and install readback' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $directory = Join-Path $env:TEMP ('whimwren-lifecycle-test-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($directory)
  $file = Join-Path $directory 'operation.json'
  # The return step reads the post-install pause under the product root; keep it in the fixture, never the host's.
  $FleetResources.ciRoot = Join-Path $directory 'product'
  $context = @{ machine = 'FIXTURE'; operatorSid = 'S-1-5-21-1-2-3-1001'; archiveSha256 = 'a' * 64; acceptanceSha256 = 'b' * 64; action = 'Install' }
  $context.grantId = '71000000-0000-4000-8000-000000000013'
  $context.sourceSha256 = 'e' * 64
  $context.nodeConnection = @{nodeId='71000000-0000-4000-8000-000000000014'}
  function Invoke-FleetCleanupPreflight { }
  $machine = @{ cleanup = $false; install = $false; verify = $false; return = $false; revoked = $false; operations = @(); phases = @() }
  function Invoke-FleetMaintenance([string]$Phase, $Context) {
    $machine.phases += $Phase
    if ($Phase -ceq 'before-return' -and $machine.revoked) { return @{ ok = $false; code = 'FLEET_TARGET_REVOKED' } }
    if ($Phase -ceq 'before-return') { $machine['return'] = $true }
    @{ ok = $true; sealed = $true; archiveSha256 = $Context.archiveSha256; acceptanceSha256 = $Context.acceptanceSha256
      operationId = $Context.operationId; ownerUac = $true; drained = $true; hasDuty = $false; returnReceiptId = '71000000-0000-4000-8000-000000000015' }
  }
  $observe = {
    param($step, $context)
    if ($machine[$step]) {
      if ($step -ceq 'verify') { $context.installed = @{receiptSha256='d'*64} }
      'complete'
    } else { 'pending' }
  }
  $apply = {
    param($step, $context)
    $machine.operations += $step
    $machine[$step] = $true
    if ($step -ceq 'cleanup') { throw 'TEST_AFTER_DELETE' }
    if ($step -ceq 'install') { throw 'TEST_AFTER_WINDOWS_SWITCH' }
  }
  try {
    Throws { Invoke-FleetLifecycle $context 'Reinstall' $file $observe $apply } 'TEST_AFTER_DELETE' 'lifecycle:interruption-after-delete'
    $saved = Read-FleetProgress $file $context
    Yes ($saved.step -ceq 'cleanup') 'lifecycle:cleanup-intent-persisted'
    Throws { Invoke-FleetLifecycle $context 'Resume' $file $observe $apply } 'TEST_AFTER_WINDOWS_SWITCH' 'lifecycle:interruption-after-switch'
    $machine.revoked = $true
    Throws { Invoke-FleetLifecycle $context 'Resume' $file $observe $apply } 'FLEET_TARGET_REVOKED' 'lifecycle:revocation-before-standby'
    Yes (($machine.operations -join ',') -ceq 'cleanup,install,verify' -and -not $machine['return']) 'lifecycle:no-repeat-cleanup-or-install'
    $machine.revoked = $false
    $done = Invoke-FleetLifecycle $context 'Resume' $file $observe $apply
    $last = Read-FleetProgress $file $context
    Yes ($done.status -ceq 'FLEET_LIFECYCLE_COMPLETE' -and $last.operationId -ceq $saved.operationId -and $last.step -ceq 'complete') 'lifecycle:same-operation-finishes'
    $other = $context.Clone(); $other.archiveSha256 = 'c' * 64
    Throws { Read-FleetProgress $file $other } 'FLEET_PROGRESS_DIFFERS:archiveSha256' 'lifecycle:another-package-refused'
    foreach ($action in @('Retire','Rollback')) {
      [IO.File]::Delete($file)
      $context.action = $action
      $machine.operations = @()
      Throws { Invoke-FleetLifecycle $context $action $file $observe $apply } 'FLEET_MAINTENANCE_NOT_SAFE_TO_REMOVE' ('lifecycle:' + $action + ':authorization-required')
      Yes ($machine.operations.Count -eq 0) ('lifecycle:' + $action + ':no-cleanup-before-authorization')
    }
  } finally {
    foreach ($name in @('operation.json','operation.json.pending')) { [IO.File]::Delete((Join-Path $directory $name)) }
    [IO.Directory]::Delete($directory)
  }
}
# PLAN-install-progress-visible-20261204 T4: the formal lifecycle (no debug base) writes each step's start and end, and the two server
# gates (drain before cleanup, return-wait before return) as steps of their own, into the install progress record. Before, only the debug
# lane wrote its steps (Set-FleetDebugLifecycleStep), so a formal run that waited 45 minutes at the return gate showed only "verify".
Case 'progress:formal lifecycle writes every step and both server gates' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  foreach ($name in @('ConvertTo-PlainData', 'ConvertTo-JsonLine', 'Get-InstallProgressCode', 'Read-InstallProgressJson', 'Add-InstallProgressLine', 'Open-InstallProgress',
      'Write-InstallProgress', 'Read-InstallProgressLines', 'Get-InstallProgressState', 'Get-LauncherVerdict',
      'Get-InstallStageVerdict', 'Get-InstallOutcome', 'Close-InstallProgress', 'Sha256File')) {
    if (-not $functions.ContainsKey($name)) { throw ('missing ' + $name) }
    . ([scriptblock]::Create($functions[$name]))
  }
  $directory = Join-Path $env:TEMP ('whimwren-progress-test-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($directory)
  $file = Join-Path $directory 'operation.json'
  $context = @{ machine = 'FIXTURE'; operatorSid = 'S-1-5-21-1-2-3-1001'; archiveSha256 = 'a' * 64; acceptanceSha256 = 'b' * 64; action = 'Install' }
  $context.grantId = '71000000-0000-4000-8000-000000000013'
  $context.sourceSha256 = 'e' * 64
  $context.nodeConnection = @{nodeId='71000000-0000-4000-8000-000000000014'}
  function Invoke-FleetCleanupPreflight { }
  function Resume-FleetInstallPause($proof, [string]$rearmSha, [string]$out) { }
  function Invoke-FleetMaintenance([string]$Phase, $Context) {
    @{ ok = $true; sealed = $true; archiveSha256 = $Context.archiveSha256; acceptanceSha256 = $Context.acceptanceSha256
      operationId = $Context.operationId; ownerUac = $true; drained = $true; hasDuty = $false; returnReceiptId = '71000000-0000-4000-8000-000000000015' }
  }
  $done = @{}
  $observe = { param($step, $context) if ($done[$step] -or $step -ceq 'verify') { if ($step -cin @('install','verify')) { $context.installed = @{receiptSha256='d'*64} }; 'complete' } else { 'pending' } }
  $apply = { param($step, $context) $done[$step] = $true }
  try {
    Yes (Open-InstallProgress $directory 'g000037' 'bootstrap') 'progress:lifecycle:opened'
    $verdict = Invoke-FleetLifecycle $context 'Reinstall' $file $observe $apply
    Close-InstallProgress $verdict
    $js = New-Object Web.Script.Serialization.JavaScriptSerializer
    $lines = @(Read-InstallProgressLines (Join-Path $directory 'current.jsonl') | ForEach-Object { $js.DeserializeObject($_) })
    $seen = @($lines | Where-Object { $_['stage'] -cne 'run' } | ForEach-Object { [string]$_['stage'] + '/' + [string]$_['step'] + '/' + [string]$_['event'] + '/' + [string]$_['result'] })
    $expected = @('cleanup//start/running', 'cleanup/drain/step-start/running', 'cleanup/drain/step-end/ok', 'cleanup//end/ok',
      'install//start/running', 'install//end/ok', 'verify//start/running', 'verify//end/ok',
      'return//start/running', 'return/return-wait/step-start/running', 'return/return-wait/step-end/ok', 'return//end/ok')
    Yes (($seen -join ',') -ceq ($expected -join ',')) ('progress:lifecycle:every-step-and-gate (got: ' + ($seen -join ',') + ')')
    $terminal = $lines[$lines.Count - 1]
    Yes ($terminal['stage'] -ceq 'run' -and $terminal['event'] -ceq 'end' -and $terminal['result'] -ceq 'ok') 'progress:lifecycle:terminal-ok'
  } finally {
    if (Get-Variable -Name InstallProgress -Scope Script -ErrorAction SilentlyContinue) { Close-InstallProgress $null }
    Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction SilentlyContinue
  }
}
# Task 0756e88d test 5, the bootstrap's side: the run that waited the whole pass limit at the return gate (no server terminal yet) ends
# as pending, not failed, and says so on the screen; a real failure stays failed; the same command again resumes at the return
# gate without installing again.
Case 'progress:return-wait with no server terminal ends the run as pending, a rerun resumes at return' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  foreach ($name in @('ConvertTo-PlainData', 'ConvertTo-JsonLine', 'Get-InstallProgressCode', 'Read-InstallProgressJson', 'Add-InstallProgressLine', 'Open-InstallProgress',
      'Write-InstallProgress', 'Read-InstallProgressLines', 'Get-InstallProgressState', 'Get-LauncherVerdict',
      'Get-InstallStageVerdict', 'Get-InstallOutcome', 'Close-InstallProgress', 'Show-InstallProgress', 'Sha256File')) {
    if (-not $functions.ContainsKey($name)) { throw ('missing ' + $name) }
    . ([scriptblock]::Create($functions[$name]))
  }
  $directory = Join-Path $env:TEMP ('whimwren-pending-test-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($directory)
  $InstallProgressRoot = $directory
  $file = Join-Path $directory 'operation.json'
  $context = @{ machine = 'FIXTURE'; operatorSid = 'S-1-5-21-1-2-3-1001'; archiveSha256 = 'a' * 64; acceptanceSha256 = 'b' * 64; action = 'Install' }
  $context.grantId = '71000000-0000-4000-8000-000000000023'
  $context.sourceSha256 = 'e' * 64
  $context.nodeConnection = @{nodeId='71000000-0000-4000-8000-000000000024'}
  function Invoke-FleetCleanupPreflight { }
  function Resume-FleetInstallPause($proof, [string]$rearmSha, [string]$out) { }
  $server = @{ terminal = $false }
  function Invoke-FleetMaintenance([string]$Phase, $Context) {
    if ($Phase -ceq 'before-return' -and -not $server.terminal) {
      return @{ ok = $false; code = 'FLEET_MAINTENANCE_VERIFY_PENDING'
        checks = @(New-FleetRefusalCheck 'FLEET_MAINTENANCE_EVIDENCE_TIME' 'verify_started_at' '2026-12-13T05:34:19.0000000+00:00' $null) }
    }
    @{ ok = $true; sealed = $true; archiveSha256 = $Context.archiveSha256; acceptanceSha256 = $Context.acceptanceSha256
      operationId = $Context.operationId; ownerUac = $true; drained = $true; hasDuty = $false; returnReceiptId = '71000000-0000-4000-8000-000000000025' }
  }
  $done = @{}; $applied = New-Object Collections.Generic.List[string]
  $observe = { param($step, $context) if ($done[$step] -or $step -ceq 'verify') { if ($step -cin @('install','verify')) { $context.installed = @{receiptSha256='d'*64} }; 'complete' } else { 'pending' } }
  $apply = { param($step, $context) $done[$step] = $true; $applied.Add($step) }
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer
  $lastLine = { @(Read-InstallProgressLines (Join-Path $directory 'current.jsonl') | ForEach-Object { $js.DeserializeObject($_) })[-1] }
  $console = [Console]::Out
  try {
    Yes (Open-InstallProgress $directory 'g000037' 'bootstrap') 'progress:pending:opened'
    $message = $null
    try { $null = Invoke-FleetLifecycle $context 'Reinstall' $file $observe $apply } catch { $message = $_.Exception.Message }
    Yes ($message -ceq 'FLEET_MAINTENANCE_VERIFY_PENDING') ('progress:pending:the-gate-answer-stops-the-lifecycle-with-its-code (got: ' + $message + ')')
    $verdict = @{ status = 'BOOTSTRAP_STAGE_FAILED'; stage = 'install'; code = $message }
    Close-InstallProgress $verdict
    $end = & $lastLine
    Yes ($end['event'] -ceq 'end' -and $end['result'] -ceq 'pending' -and $end['code'] -ceq 'FLEET_MAINTENANCE_VERIFY_PENDING' -and
      $end['failedStep'] -ceq 'return-wait') ('progress:pending:run-ends-pending-not-failed (got: ' + $end['result'] + '/' + $end['code'] + '/' + $end['failedStep'] + ')')
    $text = New-Object IO.StringWriter
    try { [Console]::SetOut($text); Show-InstallProgress @{ pid = 0; n = 0; follow = $true; skip = ''; run = '' } } finally { [Console]::SetOut($console) }
    Yes ($text.ToString() -clike '*RUN PENDING*' -and $text.ToString() -cnotlike '*FAILED*') ('progress:pending:screen-has-no-RUN-FAILED (got: ' + $text.ToString().Trim() + ')')
    foreach ($other in @('FLEET_MAINTENANCE_NOT_RESTORED', 'FLEET_MAINTENANCE_DRAIN_TIMEOUT', 'FLEET_STEP_NOT_CONFIRMED')) {
      $o = Get-InstallOutcome @{ status = 'BOOTSTRAP_STAGE_FAILED'; code = $other }
      Yes ($o.result -ceq 'failed' -and $o.code -ceq $other) ('progress:pending:other-codes-stay-failed ' + $other + ' (got: ' + $o.result + ')')
    }
    Yes ((Get-InstallOutcome @{ status = 'FLEET_LIFECYCLE_COMPLETE' }).result -ceq 'ok') 'progress:pending:complete-stays-ok'
    # the same command again: the journal's cursor is the verify step, nothing is cleaned or installed twice
    $server.terminal = $true
    Yes (Open-InstallProgress $directory 'g000037' 'bootstrap') 'progress:pending:reopened'
    $verdict = Invoke-FleetLifecycle $context 'Reinstall' $file $observe $apply
    Close-InstallProgress $verdict
    $end = & $lastLine
    Yes ($verdict.status -ceq 'FLEET_LIFECYCLE_COMPLETE' -and $end['result'] -ceq 'ok') 'progress:pending:rerun-completes-and-ends-ok'
    Yes (($applied -join ',') -ceq 'cleanup,install,return') ('progress:pending:rerun-does-not-reinstall (cleanup and install once, the return step is the rerun) (applied: ' + ($applied -join ',') + ')')
  } finally {
    [Console]::SetOut($console)
    if (Get-Variable -Name InstallProgress -Scope Script -ErrorAction SilentlyContinue) { Close-InstallProgress $null }
    Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction SilentlyContinue
  }
}
# Task 0756e88d test 4: a delivery directory (deliver-<version>, from rollout/fleet/deliver.mjs) is taken only with its ready.json
# { version, assets: [ { name, sha256, size } ] } and every asset as listed; the assets step of the real Invoke-Bootstrap refuses
# (FLEET_DELIVERY_NOT_READY) a half directory. Other -From directories (the fixtures, a first-install kit) do not need a ready.json.
Case 'delivery:the assets step takes a deliver-<version> directory only with a ready.json that holds' {
  foreach ($name in @('Sha256File', 'Get-DeliveryReadyProblems')) {
    if (-not $functions.ContainsKey($name)) { throw ('missing ' + $name) }
    . ([scriptblock]::Create($functions[$name]))
  }
  $root = Join-Path $env:TEMP ('whimwren-delivery-ready-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory((Join-Path $root 'work'))
  $version = 'g20261213102036'; $tar = "fleet-node-$version.tar"
  $make = {
    param([string]$leaf, $ready)   # a directory with the archive; $ready: $null (no ready.json) or a scriptblock giving its text
    $dir = Join-Path $root $leaf
    [void][IO.Directory]::CreateDirectory($dir)
    [IO.File]::WriteAllText((Join-Path $dir $tar), 'archive bytes')
    [IO.File]::WriteAllText((Join-Path $dir 'SHA256SUMS'), ((Sha256File (Join-Path $dir $tar)) + "  $tar`n"))
    if ($ready) { [IO.File]::WriteAllText((Join-Path $dir 'ready.json'), (& $ready $dir)) }
    $dir
  }
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer
  $readyOf = { param($v, $sha, $size) $js.Serialize(@{ version = $v; assets = @(@{ name = $tar; sha256 = $sha; size = $size }) }) }
  try {
    $good = & $make 'deliver-ok' { param($d) & $readyOf $version (Sha256File (Join-Path $d $tar)) ([IO.FileInfo](Join-Path $d $tar)).Length }
    $hashes = @{}
    Yes (@(Get-DeliveryReadyProblems $good $version $hashes).Count -eq 0 -and $hashes[$tar] -ceq (Sha256File (Join-Path $good $tar))) 'delivery:whole-directory-has-no-problem'
    $none = & $make 'deliver-none' $null
    Yes (((Get-DeliveryReadyProblems $none $version @{}) -join ',') -clike 'READY*') ('delivery:no-ready-json-is-a-problem (got: ' + ((Get-DeliveryReadyProblems $none $version @{}) -join ',') + ')')
    $other = & $make 'deliver-other' { param($d) & $readyOf 'g20260101000000' (Sha256File (Join-Path $d $tar)) ([IO.FileInfo](Join-Path $d $tar)).Length }
    Yes (@(Get-DeliveryReadyProblems $other $version @{}).Count -ge 1) 'delivery:ready-json-of-another-version-is-a-problem'
    $junk = & $make 'deliver-junk' { param($d) '{ not json' }
    Yes (@(Get-DeliveryReadyProblems $junk $version @{}).Count -ge 1) 'delivery:unreadable-ready-json-is-a-problem'
    $wrongSize = & $make 'deliver-size' { param($d) & $readyOf $version (Sha256File (Join-Path $d $tar)) 3 }
    Yes (((Get-DeliveryReadyProblems $wrongSize $version @{}) -join ',') -ceq "SIZE:$tar") 'delivery:other-size-is-named'
    $wrongSha = & $make 'deliver-sha' { param($d) & $readyOf $version ('0' * 64) ([IO.FileInfo](Join-Path $d $tar)).Length }
    Yes (((Get-DeliveryReadyProblems $wrongSha $version @{}) -join ',') -ceq "SHA256:$tar") 'delivery:other-digest-is-named'
    $gone = & $make 'deliver-gone' { param($d) & $readyOf $version ('0' * 64) 13 }
    [IO.File]::Delete((Join-Path $gone 'SHA256SUMS')); [IO.File]::Delete((Join-Path $gone $tar))
    Yes (((Get-DeliveryReadyProblems $gone $version @{}) -join ',') -ceq "ASSET_MISSING:$tar") 'delivery:listed-asset-missing-is-named'

    # the real Invoke-Bootstrap, as test-debug-install.ps1 -DeliveryNotReady runs it (its Stop-Bootstrap prints the refusal and exits 1)
    $fixture = Join-Path $here 'test-debug-install.ps1'
    $run = {
      param([string]$dir)
      $out = & (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $fixture -Work (Join-Path $root 'work') -DeliveryNotReady $dir 2>&1
      $line = @($out | ForEach-Object { [string]$_ } | Where-Object { $_ -like '{*' })[-1]
      @{ exit = $LASTEXITCODE; result = $(try { $js.DeserializeObject($line) } catch { $null }); text = ($out -join "`n") }
    }
    $r = & $run $none
    Yes ($r.exit -eq 1 -and (Get-Key $r.result 'code') -ceq 'FLEET_DELIVERY_NOT_READY') ('delivery:assets-step-refuses-a-directory-without-ready-json (got: ' + $r.exit + ' ' + (Get-Key $r.result 'code') + ' ' + $r.text + ')')
    $r = & $run $wrongSha
    Yes ($r.exit -eq 1 -and (Get-Key $r.result 'code') -ceq 'FLEET_DELIVERY_NOT_READY' -and (@(Get-Key $r.result 'detail') -join ',') -ceq "SHA256:$tar") ('delivery:assets-step-refuses-a-digest-that-does-not-match (got: ' + $r.exit + ' ' + (Get-Key $r.result 'code') + ' ' + $r.text + ')')
    # past the ready check the fixture has no other asset: the next refusal is a different one, so the check let these through
    $r = & $run $good
    Yes ((Get-Key $r.result 'code') -cne 'FLEET_DELIVERY_NOT_READY') ('delivery:assets-step-lets-a-ready-directory-on (got: ' + (Get-Key $r.result 'code') + ' ' + $r.text + ')')
    $plain = & $make 'staged-assets' $null
    $r = & $run $plain
    Yes ((Get-Key $r.result 'code') -cne 'FLEET_DELIVERY_NOT_READY') ('delivery:a-directory-not-named-deliver-needs-no-ready-json (got: ' + (Get-Key $r.result 'code') + ' ' + $r.text + ')')
  } finally { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
}
Case 'lifecycle:paths and native credential carriers' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $directory = Join-Path $env:TEMP ('whimwren-lifecycle-paths-' + [Guid]::NewGuid().ToString('N'))
  $FleetResources.ciRoot = Join-Path $directory 'product'
  $FleetResources.controlRoot = Join-Path $directory 'control'
  $FleetResources.journalRoot = $directory
  function Assert-FleetJournalRoot([string]$root) { [void][IO.Directory]::CreateDirectory($root) }
  $ctx = @{ operationId = 'a'*32; maintenance = @{ connection = @{ heartbeatToken = @{} } } }
  $carry = Get-FleetCarryDirectory $ctx
  $paths = @('resident\upgrade\current.json','resident\state\ledger\old.json','Resident-Uninstalled-fixture\old',
    'wsl\WhimwrenResident-Linux\fixture','secrets\ci-admission.token','secrets\ci-admission.connection.json','another-product\fixture') + @($FleetResources.stagedTokens.Keys)
  try {
    [void][IO.Directory]::CreateDirectory($carry)
    foreach ($relative in $paths) {
      $file = Join-Path $FleetResources.ciRoot $relative
      [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
      [IO.File]::WriteAllText($file, 'offline-fixture')
    }
    $app = Join-Path $FleetResources.controlRoot $FleetResources.controlKey
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($app))
    [IO.File]::WriteAllText($app, 'offline-fixture')
    # The pointer and ledger are arbitrary bytes and the receipt is absent.
    # Only the exact per-resident token filenames are carried across removal.
    $null = Save-FleetConnectionCarriers $ctx
    $renewed = Join-Path $FleetResources.ciRoot 'resident\secrets\resident-upgrade.token'
    [IO.File]::WriteAllText($renewed, ('x' * 65537))
    Throws { Save-FleetConnectionCarriers $ctx } 'FLEET_CONNECTION_CARRIER_REFUSED' 'lifecycle:oversized-upgrade-token-refused'
    [IO.File]::WriteAllText($renewed, 'rotated-offline-fixture')
    $null = Save-FleetConnectionCarriers $ctx
    Yes (@(Get-FleetProductPaths) -contains (Join-Path $FleetResources.ciRoot 'Resident-Uninstalled-fixture')) 'lifecycle:p1-kept-root-case-also-cleaned'
    Yes ([IO.File]::ReadAllText((Join-Path $carry 'resident-upgrade.token')) -ceq 'rotated-offline-fixture') 'lifecycle:current-token-replaces-old-carry'
    Remove-FleetProductPaths
    Yes (@(Get-FleetProductPaths).Count -eq 0) 'lifecycle:malformed-old-product-paths-removed'
    foreach ($name in $FleetResources.stagedTokens.Values) {
      Yes ([IO.File]::Exists((Join-Path $carry $name))) ('lifecycle:carrier-preserved:' + $name)
    }
    foreach ($name in @($FleetResources.admissionAssets + @('another-product\fixture'))) {
      Yes ([IO.File]::Exists((Join-Path $FleetResources.ciRoot $name))) ('lifecycle:unrelated-or-connection-left-in-place:' + $name)
    }
  } finally {
    if ([IO.Directory]::Exists($directory)) { [IO.Directory]::Delete($directory, $true) }
  }
}
Case 'lifecycle:long paths in a kept resident root' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $directory = Join-Path $env:TEMP ('whimwren-long-paths-' + [Guid]::NewGuid().ToString('N'))
  $FleetResources.ciRoot = Join-Path $directory 'product'
  $FleetResources.controlRoot = Join-Path $directory 'control'
  $kept = Join-Path $FleetResources.ciRoot 'resident-uninstalled-fixture'
  $leaf = $kept + '\upgrade\staged\' + ('a' * 100) + '\' + ('b' * 100) + '\' + ('c' * 100)
  $file = '\\?\' + $leaf + '\[retained].json'
  $unrelated = Join-Path $FleetResources.ciRoot 'another-product.txt'
  $junction = Join-Path $kept 'junction'
  # The real fixture is long even on hosts that opt in to long paths. Model
  # the legacy provider's MAX_PATH failure here without changing host settings.
  function Get-ChildItem {
    [CmdletBinding()] param([string]$LiteralPath, [switch]$Force)
    if ($LiteralPath.Length -ge 260 -and -not $LiteralPath.StartsWith('\\?\')) {
      throw [Management.Automation.ItemNotFoundException]::new('MAX_PATH fixture: ' + $LiteralPath)
    }
    Microsoft.PowerShell.Management\Get-ChildItem @PSBoundParameters
  }
  function Remove-Item {
    [CmdletBinding()] param([string]$LiteralPath, [switch]$Recurse, [switch]$Force)
    if ($Recurse -and $LiteralPath -ceq $kept) {
      throw [Management.Automation.ItemNotFoundException]::new('MAX_PATH fixture: ' + $leaf)
    }
    Microsoft.PowerShell.Management\Remove-Item @PSBoundParameters
  }
  try {
    Yes ($leaf.Length -gt 260) 'lifecycle:kept-fixture-exceeds-max-path'
    [void][IO.Directory]::CreateDirectory(('\\?\' + $leaf))
    [IO.File]::WriteAllText($file, 'retained fixture')
    [IO.File]::SetAttributes($file, ([IO.FileAttributes]::Hidden -bor [IO.FileAttributes]::ReadOnly))
    [IO.File]::WriteAllText($unrelated, 'keep this')

    Case 'lifecycle:inventory walks the full kept tree' {
      $paths = @(Get-FleetProductPaths)
      Yes ($paths.Count -eq 1 -and $paths[0] -ceq $kept) 'lifecycle:inventory-returns-unprefixed-kept-root'
    }
    Case 'lifecycle:cleanup refuses a linked directory before deleting' {
      $target = Join-Path $directory 'junction-target'
      [void][IO.Directory]::CreateDirectory($target)
      $null = New-Item -Path $junction -ItemType Junction -Target $target
      try {
        Throws { Remove-FleetProductPaths } 'FLEET_RESOURCE_REPARSE_POINT:*' 'lifecycle:kept-junction-refused'
        Yes ([IO.File]::Exists($file) -and [IO.Directory]::Exists($target)) 'lifecycle:kept-junction-stops-cleanup'
      } finally { [IO.Directory]::Delete(('\\?\' + $junction)) }
    }
    Case 'lifecycle:cleanup removes the full kept tree' {
      Remove-FleetProductPaths
      Yes (-not [IO.Directory]::Exists(('\\?\' + $kept))) 'lifecycle:kept-root-gone'
      Yes ([IO.File]::ReadAllText($unrelated) -ceq 'keep this') 'lifecycle:unrelated-file-preserved'
    }
  } finally {
    if ([IO.File]::Exists($file)) { [IO.File]::SetAttributes($file, [IO.FileAttributes]::Normal) }
    if ([IO.Directory]::Exists($directory)) { [IO.Directory]::Delete(('\\?\' + $directory), $true) }
  }
}
Case 'lifecycle:preserved connection reads a large install receipt' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $directory = Join-Path $env:TEMP ('whimwren-lifecycle-receipt-' + [Guid]::NewGuid().ToString('N'))
  $FleetResources.ciRoot = $directory
  $carry = Join-Path $directory 'carry'
  $ctx = @{ bindingId = 'fixture-binding' }
  function Get-FleetCarrierFingerprint { 'a' * 64 }
  try {
    foreach ($folder in @('resident\record', 'resident\install', 'carry')) {
      [void][IO.Directory]::CreateDirectory((Join-Path $directory $folder))
    }
    [IO.File]::WriteAllText((Join-Path $directory 'resident\record\installation.json'),
      (@{ ciPrincipalBindingId = $ctx.bindingId; ciTokenPinSha256 = 'a' * 64 } | ConvertTo-Json -Compress))
    [IO.File]::WriteAllText((Join-Path $directory 'resident\install\install-receipt.json'),
      (@{ contract = 'whimwren.independent-ci.resident-install-receipt/7'; heartbeatToken = @{ bindingId = 'fixture-heartbeat' };
          runnerSddlUnchanged = 'D:' + ('(A;;CC;;;S-1-5-21-1-2-3-1001)' * 2500) } | ConvertTo-Json -Compress))
    [IO.File]::WriteAllText((Join-Path $carry 'ci-node-heartbeat.token'), 'fixture-only')
    $connection = Get-FleetPreservedConnection $ctx $carry 'fixture-node' 'fixture-fingerprint-tool'
    Yes ($connection.heartbeatToken.bindingId -ceq 'fixture-heartbeat') 'lifecycle:heartbeat-read-from-large-install-receipt'
  } finally {
    if ([IO.Directory]::Exists($directory)) { [IO.Directory]::Delete($directory, $true) }
  }
}
Case 'lifecycle:retry cannot use a previously drained result to delete' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $ctx = @{ archiveSha256='a'*64; acceptanceSha256='b'*64; sourceSha256='c'*64; operationId='d'*32
    mode='Reinstall'; retryingInstall=$true; install={ throw 'FIXTURE_INSTALL_REACHED' }; effects=[Collections.Generic.List[string]]::new() }
  function Invoke-FleetMaintenance {
    @{ok=$true; sealed=$true; archiveSha256=$ctx.archiveSha256; acceptanceSha256=$ctx.acceptanceSha256
      operationId=$ctx.operationId; ownerUac=$true; drained=$true; hasDuty=$false}
  }
  function Get-FleetStepState { if ($ctx.effects.Count) { 'complete' } else { 'pending' } }
  function Invoke-FleetCleanupPreflight { }
  function Invoke-FleetCleanup { $ctx.effects.Add('delete') }
  Throws { Invoke-FleetStep 'install' $ctx } 'FLEET_MAINTENANCE_STALE_DRAIN' 'lifecycle:old-removal-receipt-refused-at-cleanup'
  Yes ($ctx.effects.Count -eq 0) 'lifecycle:replayed-drain-cannot-delete'
}
Case 'lifecycle:another package cannot use an earlier preview' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $file = Join-Path $env:TEMP ('fleet-other-package-' + [Guid]::NewGuid().ToString('N') + '.json')
  $a = @{machine='FIXTURE';operatorSid='S-1-5-21-1-2-3-1001';action='Install';archiveSha256='a'*64;acceptanceSha256='b'*64}
  try {
    $progress = New-FleetProgress $a 'Reinstall'; $progress.step = 'install'
    Write-FleetProgress $file $progress
    $packageB = $a.Clone(); $packageB.archiveSha256 = 'c'*64; $packageB.acceptanceSha256='d'*64; $packageB.grantId='73f65562-5419-4ca8-bff0-8783ebb1b0d2'
    Throws { Invoke-FleetLifecycle $packageB 'Resume' $file { 'pending' } { throw 'FIXTURE_EFFECT_REACHED' } } 'FLEET_REINSTALL_REQUIRES_PREVIEW' 'lifecycle:new-package-requires-preview-instead-of-digest-deadlock'
  } finally { [IO.File]::Delete($file); [IO.File]::Delete($file + '.pending') }
}
Case 'lifecycle:upgrader operation heartbeat belongs to the live service child' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  . ([scriptblock]::Create($functions['Get-Key']))
  $current = [DateTimeOffset]::Parse('2026-11-27T12:00:00Z')
  $clock = { $current }
  $at = $current.AddMinutes(-11)
  $service = @{Name='WhimwrenCIUpgrader';State='Running';ProcessId=42}
  $pulse = @{at=$current.ToUnixTimeMilliseconds();token='fixture'}
  function Get-FleetServices { $service }
  function Read-FleetConnectionJson([string]$file) {
    if ([IO.Path]::GetFileName($file) -ceq 'holder.json') { return @{pid=84;token='fixture'} }
    $pulse
  }
  $child = @{ProcessId=84;ParentProcessId=42;CreationDate=$at.UtcDateTime.AddMinutes(-1)}
  function Get-CimInstance { $child }
  $answer = @{statusAt=$at.ToString('o');upgraderPid=84;op=@{opId='93f65562-5419-4ca8-bff0-8783ebb1b0d2'}}
  Yes (Test-FleetUpgradeInProgress $answer -Now $clock) 'lifecycle:long-live-upgrader-is-not-abandoned'
  $pulse.at = $at.ToUnixTimeMilliseconds()
  Yes (Test-FleetUpgradeInProgress $answer -Now $clock) 'lifecycle:frozen-upgrader-pulse-between-ticks'
  $pulse.token = 'another-holder'
  Throws { Test-FleetUpgradeInProgress $answer -Now $clock } 'FLEET_UPGRADER_HEARTBEAT_UNKNOWN' 'lifecycle:heartbeat-from-another-holder'
  $pulse.token = 'fixture'
  $child.ParentProcessId = 43
  Throws { Test-FleetUpgradeInProgress $answer -Now $clock } 'FLEET_UPGRADER_HEARTBEAT_UNKNOWN' 'lifecycle:child-belongs-to-another-service'
  $child.ParentProcessId = 42
  $child.CreationDate = $at.UtcDateTime.AddMinutes(1)
  Throws { Test-FleetUpgradeInProgress $answer -Now $clock } 'FLEET_UPGRADER_HEARTBEAT_UNKNOWN' 'lifecycle:reused-pid-postdates-the-pulse'
  $service.State = 'Stopped'; $service.ProcessId = 0
  Yes (-not (Test-FleetUpgradeInProgress $answer -Now $clock)) 'lifecycle:stopped-upgrader-can-be-abandoned'
}
Case 'lifecycle:reinstall cleanup stops only for a live in-place swap (task 9b1d1e9d)' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  . ([scriptblock]::Create($functions['Get-Key']))
  . ([scriptblock]::Create($functions['Stop-StageWithCause']))
  $kept = $FleetResources.ciRoot
  $root = Join-Path $env:TEMP ('fleet-upgrade-in-flight-' + [Guid]::NewGuid().ToString('N'))
  $FleetResources.ciRoot = $root
  try {
    $dir = Join-Path $root 'resident\upgrade'
    $null = [IO.Directory]::CreateDirectory($dir)
    $statusFile = Join-Path $dir 'status.json'
    $opId = '93f65562-5419-4ca8-bff0-8783ebb1b0d2'
    # A fixed past beat, never the real clock (the debt list only sheds): the guard's own Test-FleetUpgradeInProgress
    # reads the real clock, and every check below only needs the beat to sit in the past.
    $beat = [DateTimeOffset]::Parse('2026-12-09T00:00:00Z')
    $service = @{Name='WhimwrenCIUpgrader';State='Running';ProcessId=42}
    $pulse = @{at=$beat.ToUnixTimeMilliseconds();token='fixture'}
    function Get-FleetServices { $service }
    function Read-FleetConnectionJson([string]$file) {
      if ([IO.Path]::GetFileName($file) -ceq 'holder.json') { return @{pid=84;token='fixture'} }
      $pulse
    }
    function Get-CimInstance { @{ProcessId=84;ParentProcessId=42;CreationDate=$beat.UtcDateTime.AddMinutes(-1)} }
    # Past the guard the real preflight reads the host; the fixture stops it there.
    function Get-FleetInventory { throw 'FIXTURE_INVENTORY_REACHED' }
    function Put-Status([string]$text) { [IO.File]::WriteAllText($statusFile, $text) }
    function Put-Op([string]$state) {
      Put-Status ('{"contract":"whimwren.independent-ci.resident-upgrade-status/2","op":{"opId":"' + $opId + '","state":"' + $state + '"}}')
    }
    foreach ($state in @('RUNNING','ROLLING_BACK')) {
      Put-Op $state
      Throws { Invoke-FleetCleanupPreflight @{} } ('FLEET_REINSTALL_UPGRADE_IN_PROGRESS:' + $opId + '/' + $state) ('lifecycle:live-' + $state + '-is-not-stopped-halfway')
    }
    foreach ($state in @('WAITING_GRANT','WAITING_DRAIN','DEFERRED','SUCCEEDED','ROLLED_BACK_PAUSED')) {
      Put-Op $state
      Throws { Invoke-FleetCleanupPreflight @{} } 'FIXTURE_INVENTORY_REACHED' ('lifecycle:' + $state + '-is-superseded-by-the-reinstall')
    }
    Put-Status '{"contract":"whimwren.independent-ci.resident-upgrade-status/2","op":null}'
    Throws { Invoke-FleetCleanupPreflight @{} } 'FIXTURE_INVENTORY_REACHED' 'lifecycle:idle-upgrader-is-no-obstacle'
    Put-Status '{"op":'
    Throws { Invoke-FleetCleanupPreflight @{} } ('FLEET_REINSTALL_UPGRADE_IN_PROGRESS:' + [guid]::Empty.ToString('D') + '/UNREADABLE') 'lifecycle:unreadable-status-with-live-upgrader-refused'
    Put-Op 'RUNNING'
    $pulse.token = 'another-holder'
    Throws { Invoke-FleetCleanupPreflight @{} } ('FLEET_UPGRADER_HEARTBEAT_UNKNOWN:' + $opId + '/RUNNING') 'lifecycle:unproven-upgrader-during-swap-refused'
    $pulse.token = 'fixture'
    $service.State = 'Stopped'; $service.ProcessId = 0
    Throws { Invoke-FleetCleanupPreflight @{} } 'FIXTURE_INVENTORY_REACHED' 'lifecycle:stopped-upgrader-swap-is-stale'
    Put-Status '{"op":'
    Throws { Invoke-FleetCleanupPreflight @{} } 'FIXTURE_INVENTORY_REACHED' 'lifecycle:unreadable-status-with-stopped-upgrader-is-stale'
    [IO.File]::Delete($statusFile)
    $service.State = 'Running'; $service.ProcessId = 42
    Throws { Invoke-FleetCleanupPreflight @{} } 'FIXTURE_INVENTORY_REACHED' 'lifecycle:no-status-file-is-no-obstacle'
  } finally {
    $FleetResources.ciRoot = $kept
    if ([IO.Directory]::Exists($root)) { [IO.Directory]::Delete($root, $true) }
  }
}
Case 'lifecycle:Windows registration identifies WSL ownership before cleanup' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $operator = 'S-1-5-21-1-2-3-1001'
  $companion = 'S-1-5-21-1-2-3-1002'
  $opProfile = 'C:\Users\FixtureOperator'
  $coProfile = 'C:\Users\FixtureCompanion'
  $ownedBase = Join-Path $FleetResources.ciRoot $FleetResources.distributionDirectories[0]
  function Get-FleetWslRegistryRows([string]$sid) {
    if ($sid -ceq $operator) {
      @{ id = '{11111111-1111-4111-8111-111111111111}'; name = 'WhimwrenResident-Linux'; basePath = ($opProfile + '\WSL\WhimwrenResident-Linux') }
      @{ id = '{22222222-2222-4222-8222-222222222222}'; name = 'Ubuntu-24.04'; basePath = ($opProfile + '\AppData\Local\wsl\fixture') }
      @{ id = '{33333333-3333-4333-8333-333333333333}'; name = 'Unrelated'; basePath = 'D:\AnotherProduct' }
    } else {
      @{ id = '{44444444-4444-4444-8444-444444444444}'; name = 'WhimwrenResident-Linux'; basePath = $ownedBase }
    }
  }
  $first = @(Get-FleetWslInventory $operator $opProfile)
  $second = @(Get-FleetWslInventory $companion $coProfile)
  Yes ($first.Count -eq 2 -and $first[0].kind -ceq 'dedicated' -and $first[0].ownerSid -ceq $operator) 'lifecycle:dedicated-operator-vhd-identified'
  Yes ($first[1].kind -ceq 'shared-candidate' -and $first[1].ownerSid -ceq $operator) 'lifecycle:shared-distro-is-only-a-candidate'
  Yes ($second.Count -eq 1 -and $second[0].kind -ceq 'dedicated' -and $second[0].ownerSid -ceq $companion -and $second[0].basePath -ceq $ownedBase) 'lifecycle:dedicated-companion-vhd-bound-to-sid'
  $ownedBase = 'D:\UnrelatedVhd'
  Throws { Get-FleetWslInventory $companion $coProfile } 'FLEET_WSL_REGISTRATION_PATH_REFUSED' 'lifecycle:dedicated-name-alone-cannot-authorize-cleanup'
}
Case 'lifecycle:cleanup readback excludes preserved connection carriers' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $fixture = @{ complete = $true; residue = @(); wsl = @() }
  $kept = @('directory:ci-root', 'directory:app-key', 'account:whimwren-control', 'account:whimwren-companion')
  $paths = @('resident\upgrade\current.json')
  $residentAce = $true
  function Get-FleetInventory { $fixture }
  function Get-FleetProductPaths { $paths }
  function Test-FleetResidentRootAce { $residentAce }
  function Test-FleetOldConnectionSidecar { $false }
  function Invoke-FleetOwnedWsl { throw 'FIXTURE_WSL_READBACK_UNKNOWN' }
  $fixture.residue = $kept + @('service:WhimwrenCIResident','task:WhimwrenCIResidentCompanion','firewall:WhimwrenCIResident-BlockOutbound',
    'wsl:S-1-5-21-1-2-3-1002:WhimwrenResident-Linux')
  Yes ((Get-FleetStepState 'cleanup' @{}) -ceq 'pending') 'lifecycle:Windows-effects-remain'
  $fixture.residue = $kept
  Yes ((Get-FleetStepState 'cleanup' @{}) -ceq 'pending') 'lifecycle:malformed-pointer-still-counts-as-residue'
  $paths = @()
  Yes ((Get-FleetStepState 'cleanup' @{}) -ceq 'pending') 'lifecycle:resident-ACE-still-counts-as-residue'
  $residentAce = $false
  $fixture.wsl = @(@{kind = 'shared-candidate'})
  Yes ((Get-FleetStepState 'cleanup' @{}) -ceq 'unknown') 'lifecycle:shared-Linux-needs-its-own-proof'
  $fixture.wsl = @()
  Yes ((Get-FleetStepState 'cleanup' @{}) -ceq 'complete') 'lifecycle:preserved-resources-do-not-block-readback'
}
Case 'lifecycle:clean reinstall chain through native boundaries' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  . ([scriptblock]::Create($functions['Get-Key']))
  . (Join-Path $here 'test-clean-reinstall.ps1')
}
Case 'lifecycle:maintenance RPC status, consent and replay' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  . ([scriptblock]::Create($functions['Get-Key']))
  $node = @{scope='global';nodeId='03f65562-5419-4ca8-bff0-8783ebb1b0d2';bindingId='83f65562-5419-4ca8-bff0-8783ebb1b0d2';generation=3}
  $ctx = @{ repository='fixture/repo'; machine='FIXTURE'; action='Install'; archiveSha256='a'*64
    acceptanceSha256='b'*64; sourceSha256='c'*64; operationId='d'*32; zeroNodeConsent=$false; ownerUac=$true
    nodeConnection=$node; grantId='73f65562-5419-4ca8-bff0-8783ebb1b0d2'; installed=@{status='verified'} }
  $start = [DateTimeOffset]::Parse('2026-11-27T00:00:00Z')
  $wire = @{mode='missing';clock=$start;writes=0;commands=@()}
  $clock = { $wire.clock }
  $wait = { $wire.clock = $wire.clock.AddMinutes(15) }
  $send = {
    param($request)
    $wire.commands += $request.command
    if ($wire.mode -ceq 'missing') { throw 'FLEET_MAINTENANCE_REQUEST_FAILED' }
    if ($wire.mode -ceq 'refuse-write' -and $request.command -ceq 'verify_started') { throw 'FLEET_MAINTENANCE_REQUEST_FAILED' }
    if ($request.command -cne 'status') {
      $wire.writes++
      Yes ($request.operation_id -ceq ([Guid]$ctx.operationId).ToString('D') -and $request.grant_id -ceq $ctx.grantId) 'lifecycle:write-binds-grant-operation'
      if ($request.command -ceq 'delist') {
        Yes ($request.method -ceq 'reinstall' -and $request['sole_node_agreed'] -eq $true) 'lifecycle:sole-consent-on-reinstall-only'
      }
    }
    $r = @{status='ok'; state='delisted'; has_other_healthy=$false; install_ready=$true; node_id=$node.nodeId
      grant_id=$ctx.grantId; binding_generation=$node.generation; operation_id=([Guid]$ctx.operationId).ToString('D')
      receipt_id='63f65562-5419-4ca8-bff0-8783ebb1b0d2'; drain_confirmed_at=$wire.clock.ToString('o')}
    switch ($wire.mode) {
      'draining' { $r.install_ready = $false }
      'stale' { $r.drain_confirmed_at = $wire.clock.AddMinutes(-10).ToString('o') }
      'verify' { $r.install_ready = $false; $r.verify_started_at = $start.ToString('o') }
      'returned' { $r.install_ready = $false; $r.state = 'returned' }
      # Task 0756e88d: the server alerts at verify_started_at + 45 minutes and still returns the node later (the 12-13 TURING run: 53 minutes).
      'verify-late' { $r.install_ready = $false; $r.verify_started_at = $start.ToString('o'); $r.verify_alerted_at = $start.AddMinutes(45).ToString('o')
        if ($wire.clock -ge $start.AddMinutes(80)) { $r.state = 'returned' } }
      'wrong-node' { $r.node_id = $r.receipt_id }
    }
    if ($wire.mode -ceq 'ready' -and $wire.writes -eq 0) {
      $r.state = 'available'; $r.install_ready = $false; $r.operation_id = $null; $r.receipt_id = $null
    }
    $r
  }
  $answer = Invoke-FleetMaintenance 'preview' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.code -ceq 'FLEET_MAINTENANCE_REQUEST_FAILED') 'lifecycle:missing-interface-fails-closed'
  $wire.mode = 'ready'
  $answer = Invoke-FleetMaintenance 'preview' $ctx -Send $send -Wait $wait -Now $clock
  Assert-FleetPreview $answer $ctx
  Yes ($answer.healthyPeers -eq 0 -and $wire.writes -eq 0) 'lifecycle:authorized-zero-node-preview'
  $answer = Invoke-FleetMaintenance 'before-remove' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.code -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' -and $wire.writes -eq 0) 'lifecycle:zero-node-refused-without-consent'
  $ctx.zeroNodeConsent = $true
  $wire.commands = @()
  $answer = Invoke-FleetMaintenance 'before-remove' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.ok -and ($wire.commands -join ',') -ceq 'status,delist,status') 'lifecycle:delist-readback-after-write'
  $wire.mode = 'draining'
  $answer = Invoke-FleetMaintenance 'before-remove' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.code -ceq 'FLEET_MAINTENANCE_DRAIN_TIMEOUT') 'lifecycle:drain-wait-bounded'
  $wire.mode = 'stale'; $ctx.requireFreshDrain = $true
  $answer = Invoke-FleetMaintenance 'before-remove' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.code -ceq 'FLEET_MAINTENANCE_STALE_DRAIN') 'lifecycle:old-delisted-ready-is-refused'
  $wire.mode = 'verify'; $wire.clock = $start.AddMinutes(30)
  # Task d9f98014: a fake resident tree; after verify_started is accepted the responses directory must carry the one-shot
  # selfcheck-due marker (src/selfcheck.mjs#SELFCHECK_DUE_FILE), a refused verify_started must not leave one.
  $fakeCi = Join-Path $env:TEMP ('whimwren-selfcheck-due-' + [Guid]::NewGuid().ToString('N'))
  $FleetResources.ciRoot = $fakeCi
  $responses = Join-Path $fakeCi 'resident\upgrade\mailbox\responses'
  [void][IO.Directory]::CreateDirectory($responses)
  # Task 0756e88d test 5: the local wait has no 45-minute deadline of its own. The server alerts at 45 minutes and returns the node
  # later: the clock passes 45 minutes of this call and the node is returned at 50, the answer is ok, never VERIFY_TIMEOUT.
  $wire.mode = 'verify-late'
  $answer = Invoke-FleetMaintenance 'before-return' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.ok -eq $true -and $answer.restored -eq $true -and $wire.clock -eq $start.AddMinutes(90)) (
    'lifecycle:return-wait-passes-45-minutes-and-ends-at-the-server-return (got: ' + (Get-Key $answer 'code') + ' at ' + $wire.clock.ToString('HH:mm') + ')')
  Yes ([IO.File]::Exists((Join-Path $responses 'selfcheck-due'))) 'lifecycle:accepted-verify-started-arms-the-selfcheck-marker'
  [IO.File]::Delete((Join-Path $responses 'selfcheck-due'))
  # No server terminal inside the whole pass limit (120 minutes of this call): pending, not failed, with the evidence times it last read.
  $wire.mode = 'verify'; $wire.clock = $start.AddMinutes(30)
  $answer = Invoke-FleetMaintenance 'before-return' $ctx -Send $send -Wait $wait -Now $clock
  $evidence = @(Get-Key $answer 'checks' | ForEach-Object { [string](Get-Key $_ 'field') + '=' + [string](Get-Key $_ 'actual') })
  Yes ($answer.ok -eq $false -and $answer.code -ceq 'FLEET_MAINTENANCE_VERIFY_PENDING' -and $wire.clock -eq $start.AddMinutes(150)) (
    'lifecycle:return-wait-without-server-terminal-is-pending-not-timeout (got: ' + (Get-Key $answer 'code') + ' at ' + $wire.clock.ToString('HH:mm') + ')')
  Yes (($evidence -join ',') -clike '*verify_started_at=*') ('lifecycle:pending-carries-the-last-evidence-times (got: ' + ($evidence -join ',') + ')')
  Yes ($answer.code -cne 'FLEET_MAINTENANCE_VERIFY_TIMEOUT') 'lifecycle:no-local-verify-timeout-code'
  Remove-Item -LiteralPath (Join-Path $responses 'selfcheck-due') -Force -ErrorAction SilentlyContinue   # the pending call's accepted verify_started armed it again
  $wire.mode = 'refuse-write'
  $answer = Invoke-FleetMaintenance 'before-return' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.code -ceq 'FLEET_MAINTENANCE_REQUEST_FAILED' -and -not [IO.File]::Exists((Join-Path $responses 'selfcheck-due'))) 'lifecycle:refused-verify-started-leaves-no-marker'
  $wire.mode = 'returned'
  $answer = Invoke-FleetMaintenance 'before-return' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.ok) 'lifecycle:server-returns-node-after-verification'
  $wire.mode = 'wrong-node'
  $answer = Invoke-FleetMaintenance 'before-return' $ctx -Send $send -Wait $wait -Now $clock
  Yes ($answer.code -ceq 'FLEET_MAINTENANCE_SUBJECT_REFUSED') 'lifecycle:other-node-reply-refused'
}

foreach ($name in @('Read-Sha256Sums', 'Get-ReleaseVersion', 'Get-RequiredAssets', 'Get-AssetSetNames', 'Test-AssetSet', 'Test-PrereqManifest', 'Get-LastJsonLine', 'Get-ElevatedArguments', 'Test-UacDeclined',
    'Test-SafePath', 'Test-SafeArgument', 'Get-ExtractState', 'Get-StageFailure', 'Stop-StageWithCause', 'Test-StageOperator',
    'Sha256File', 'Invoke-StageChild', 'Get-FleetEntryFunctions', 'ConvertTo-FleetCommandLine', 'Clear-CredentialDirectory', 'Test-FirstInstallCheck', 'Copy-ToWork', 'Test-UnderDirectory', 'Get-LauncherVerdict',
    'Get-NeededPrereqs', 'Expand-Cached', 'Invoke-PrereqTar', 'Get-BootstrapUpgradeRoute', 'ConvertTo-PlainData', 'ConvertTo-JsonLine', 'Out-Result', 'Out-Step', 'Add-ResultLine', 'Get-StageVerdict', 'Read-StageResult',
    'Assert-FleetCompletedReinstallCanRetarget', 'Write-FleetDeliveryResult', 'Assert-FleetDeliveryResult',
    'Invoke-FleetHostChild', 'Add-FleetConnectionPreflight', 'Add-StageChildFailure', 'Invoke-FirstInstallLauncher', 'Complete-InstallStageVerdict', 'Get-InstallStageVerdict', 'Copy-BootstrapEvidence')) {
  Yes ($functions.ContainsKey($name)) ('present:' + $name); if ($functions.ContainsKey($name)) { . ([scriptblock]::Create($functions[$name])) }
}
foreach ($name in @('Set-FleetChildEnvironment', 'Get-StageChildCode', 'Protect-FleetDebugText', 'ConvertTo-FleetDebugDiagnostic', 'Get-FleetDebugLogTail')) {
  if ($functions.ContainsKey($name)) { . ([scriptblock]::Create($functions[$name])) }
}
Case 'lifecycle:protected journal routing' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $directory = Join-Path $env:TEMP ('whimwren-lifecycle-routing-' + [Guid]::NewGuid().ToString('N'))
  $FleetResources.journalRoot = Join-Path $directory 'journal'
  $root = $FleetResources.journalRoot
  $file = Join-Path $root 'operation.json'
  $FleetDeliveryRoot = Join-Path $directory 'delivery'
  $carry = $null
  $context = @{ grantId = '71000000-0000-4000-8000-000000000019'; machine = 'FIXTURE'; operatorSid = 'S-1-5-21-1-2-3-1001'
    archiveSha256 = 'a' * 64; acceptanceSha256 = 'b' * 64; action = 'Install'; ownerUac = $true }
  $nodeId = '71000000-0000-4000-8000-000000000021'
  $bindingId = '71000000-0000-4000-8000-000000000020'
  $fixture = @{}
  $lifecycle = ${function:Invoke-FleetLifecycle}
  $maintenance = ${function:Invoke-FleetMaintenance}
  $pathItem = ${function:Get-FleetPathItem}
  function Get-FleetPathItem([string]$path) {
    if ($path -like 'C:\ProgramData\WhimwrenFleetDelivery*') { return }
    & $pathItem $path
  }
  function Assert-FleetDeliveryTrust([string]$path) {
    if ($path -cne $FleetDeliveryRoot -and -not (Test-UnderDirectory $path $FleetDeliveryRoot)) { throw 'UNEXPECTED_DELIVERY_PATH' }
  }
  function Get-FleetManualReinstallRecovery {}
  function Get-FleetInventory { @{ complete = $true; residue = @('directory:resident') } }
  function Get-FleetNewInstall { $fixture['newInstall'] }
  function Invoke-FleetCleanupPreflight($context) { $fixture.intent = Read-FleetProgress $file $context }
  function Invoke-FleetLifecycle($context, $mode, $file, $Observe, $Apply, $LockedProgress) {
    $fixture.lifecycleMode = $mode
    $fixture.consentPassed = $context.zeroNodeConsent
    if ($fixture['serverOperation']) {
      $fixture.routedOperation = Get-FleetProgressMaintenanceId $progress
      $PSBoundParameters['Observe'] = { throw 'FIXTURE_BEFORE_CLEANUP' }
      $PSBoundParameters['Apply'] = { throw 'FIXTURE_CLEANUP_FORBIDDEN' }
      return & $lifecycle @PSBoundParameters
    }
    $context.mode = 'Fixture'
    @{ status = 'FLEET_LIFECYCLE_COMPLETE' }
  }
  function Confirm-BootstrapZeroNode { $fixture.confirmations++; $fixture.consent }
  function Add-ProtectedInstallTools($inputs) { $inputs.runner = 'fixture-runner' }
  function Invoke-StageChild($exe, $arguments) {
    if ($fixture['pauseFile'] -and $arguments -ccontains 'Resume') {
      # The installed Resume door: record what the cursor said when it was asked, then let the executor lift the pause.
      $fixture.resumes = 1 + [int]$fixture['resumes']
      $fixture.resumeArgs = $arguments
      $fixture.cursorAtResume = if ([IO.File]::Exists($file)) { ([IO.File]::ReadAllText($file) | ConvertFrom-Json).step }
      [IO.File]::Delete($fixture.pauseFile)
      return @{ exit = 0; last = @{ status = 'RESUME_REQUESTED_SERVICE_WILL_VERIFY' } }
    }
    if ($arguments[0] -notlike '*\upgrade.mjs') { throw 'UNEXPECTED_CHILD' }
    $fixture.upgrades++
    @{ exit = 0; last = @{ status = $fixture.upgradeStatus } }
  }

  function Connect-FleetMaintenance($record) {
    $fixture.connected = $record
    @{ bindingId = $bindingId; generation = 1; nodeId = $nodeId; scope = 'global' }
  }
  function Invoke-FleetMaintenance($Phase, $Context) {
    if ($Phase -ceq 'before-remove' -and $fixture['serverOperation']) {
      $send = {
        param($request)
        if ($request.command -ceq 'delist') {
          $fixture.delist = $request
          $fixture.serverOperation = $request.operation_id
        } elseif ($request.command -cne 'status') { throw 'FIXTURE_UNEXPECTED_REQUEST' }
        @{ status='ok'; node_id=$nodeId; binding_generation=1; grant_id=$Context.grantId
          has_other_healthy=$false; state='delisted'; install_ready=($null -ne $fixture['delist'])
          operation_id=$fixture.serverOperation; receipt_id='71000000-0000-4000-8000-000000000023' }
      }
      return & $maintenance $Phase $Context -Send $send -Now { $fixture.clock } -Wait { $fixture.clock = $fixture.clock.AddMinutes(45) }
    }
    if ($Phase -cne 'preview' -or $Context.bindingId -cne $bindingId) { throw 'UNEXPECTED_MAINTENANCE' }
    @{
      ok = $true; sealed = $true; healthyPeers = 0; archiveSha256 = $Context.archiveSha256
      acceptanceSha256 = $Context.acceptanceSha256; previewReceipt = $Context.grantId + '.' + $Context.acceptanceSha256
    }
  }
  function Get-Acl([string]$LiteralPath) {
    if ($LiteralPath -cnotin @($root, (Join-Path $directory 'tools'), $carry)) { throw 'UNEXPECTED_ACL_PATH' }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $sddl = if ($fixture['aclRefused']) { 'O:BAG:BAD:P(A;OICI;FA;;;WD)' } else { 'O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)' }
    $acl.SetSecurityDescriptorSddlForm($sddl)
    $acl
  }
  $assertJournal = ${function:Assert-FleetJournalRoot}
  function Assert-FleetJournalRoot([string]$path) {
    if ($path -cnotin @($root, (Join-Path $directory 'tools'), $carry)) { throw 'UNEXPECTED_JOURNAL_PATH' }
    [void][IO.Directory]::CreateDirectory($path)
    & $assertJournal $path
  }
  $body = $functions['Invoke-Stage']
  $start = $body.IndexOf('$journalRoot = ')
  $end = $body.IndexOf('$clearCredentials = $true', $start)
  $route = [scriptblock]::Create($body.Substring($start, $end - $start))
  function Invoke-FixtureRouting([bool]$Reset, [string]$LifecycleMode = 'Probe', [string]$PreviewReceipt = '', [switch]$ZeroNodeConsent) {
    $Action = 'Install'
    $RecoveryOperation = ''
    $DebugBase = ''
    $out = $null; $verdict = $null; $copy = 'fixture.tar'; $ArchiveSha256 = $context.archiveSha256; $stageDir = $directory; $p1Args = @()
    $ProtectedToolCache = Join-Path $directory 'tools'
    $fixture.upgrades = $fixture.confirmations = 0
    $progress = $null; $delivery = $fixture['delivery']; $deliveryResult = $null; $resultDelivery = $delivery
    if ($delivery) {
      $context = $context.Clone()
      $context.reinstallOperation = $delivery.operationId
      $deliveryResult = $fixture.newResult
    }
    try { . $route } catch { $fixture.error = $_.Exception.Message }
    finally { $fixture.verdict = $verdict; $fixture.progress = $progress }
  }
  try {
    $Kit = $ReinstallKit
    $residentTree = $directory
    # Every package tree carries the Resume door the return step and a first install use.
    [void][IO.Directory]::CreateDirectory((Join-Path $residentTree 'windows'))
    [IO.File]::WriteAllText((Join-Path $residentTree 'windows\rearm-resident.ps1'), 'fixture Resume door')
    $assets = Join-Path $directory 'assets'
    $protected = @{
      kit = (Copy-ToWork $Kit $assets (Sha256File $Kit)); node = 'fixture-node'
      acceptance = 'fixture.json'; environment = @{}
    }

    [void][IO.Directory]::CreateDirectory($root)
    $fixture.upgradeStatus = 'FLEET_NODE_UPGRADE_REQUESTED'
    Invoke-FixtureRouting $false
    Yes ($null -eq $fixture['error'] -and $fixture.upgrades -eq 1 -and (Get-Key $fixture.verdict 'status') -ceq 'FLEET_NODE_UPGRADE_REQUESTED' -and
      -not [IO.Directory]::Exists($root)) ('lifecycle:cleared-journal-requests-upgrade-in-stage (got: ' + $fixture['error'] + ')')

    [void][IO.Directory]::CreateDirectory($root)
    $fixture.Clear(); $fixture.upgradeStatus = 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL'; $fixture.consent = $true
    Invoke-FixtureRouting $false 'Probe' ($context.grantId + '.' + $context.acceptanceSha256) -ZeroNodeConsent
    Yes ($null -eq $fixture['error'] -and $fixture.upgrades -eq 1 -and $fixture.confirmations -eq 0 -and
      $fixture['lifecycleMode'] -ceq 'Reinstall' -and $fixture['consentPassed'] -eq $true -and
      (Get-Key $fixture.verdict 'status') -ceq 'FLEET_LIFECYCLE_COMPLETE') ('lifecycle:protected-reselect-and-preview-continue-together (got: ' + $fixture['error'] + ')')

    [void][IO.Directory]::CreateDirectory($root)
    $fixture.Clear(); $fixture.aclRefused = $true
    Invoke-FixtureRouting $false
    Yes ($fixture['error'] -like ('FLEET_JOURNAL_ACL_REFUSED:*' + $root + '*') -and [IO.Directory]::Exists($root)) ('lifecycle:untrusted-journal-refusal-identifies-path (got: ' + $fixture['error'] + ')')

    $fixture.Clear()
    $hidden = Join-Path $root 'keep.txt'
    [IO.File]::WriteAllText($hidden, 'fixture')
    [IO.File]::SetAttributes($hidden, [IO.FileAttributes]::Hidden)
    Invoke-FixtureRouting $false
    Yes ($fixture['error'] -ceq 'FLEET_REINSTALL_REQUIRES_PREVIEW' -and [IO.File]::Exists($hidden)) ('lifecycle:nonempty-journal-is-not-removed (got: ' + $fixture['error'] + ')')

    $newReceipt = $context.grantId + '.' + $context.acceptanceSha256
    $fixture.Clear()
    Invoke-FixtureRouting $false 'Probe' ($context.grantId + '.' + ('c' * 64)) -ZeroNodeConsent
    Yes ($fixture['error'] -ceq 'FLEET_REINSTALL_REQUIRES_PREVIEW' -and -not [IO.File]::Exists($file)) 'lifecycle:orphaned-journal-needs-current-preview'
    $fixture.Clear()
    Invoke-FixtureRouting $false 'Probe' $newReceipt -ZeroNodeConsent
    Yes ($null -eq $fixture['error'] -and $fixture.lifecycleMode -ceq 'Reinstall' -and $fixture.consentPassed -eq $true -and
      $fixture.upgrades -eq 0 -and [IO.File]::Exists($hidden)) ('lifecycle:consented-probe-without-journal-can-reinstall (got: ' + $fixture['error'] + ')')

    # A zero-peer result without consent bound before UAC never reaches lifecycle writes.
    $fixture.Clear(); $fixture.consent = $false
    Invoke-FixtureRouting $false 'Reinstall'
    $kitBytes = [IO.FileInfo]::new($Kit).Length
    Yes ($fixture['error'] -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' -and $fixture.confirmations -eq 0 -and
      $null -eq $fixture['lifecycleMode'] -and
      (Get-Key $fixture['connected'] 'supabaseUrl') -ceq 'https://fixtureproject.supabase.co' -and
      (Get-Key $fixture['connected'] 'publishableKey') -ceq 'sb_publishable_0000000000') (
      'lifecycle:reinstall-reads-protected-kit (' + $kitBytes + ' bytes; got: ' + $fixture['error'] + ')')
    [IO.File]::Delete($hidden)

    $prior = $context.Clone()
    $prior.archiveSha256 = 'c' * 64; $prior.acceptanceSha256 = 'd' * 64
    $prior.grantId = '71000000-0000-4000-8000-000000000018'
    $oldReinstall = New-FleetProgress $prior 'Reinstall'
    $oldReinstall.step = 'cleanup'
    Write-FleetProgress $file $oldReinstall
    $carry = Get-FleetCarryDirectory $oldReinstall
    [void][IO.Directory]::CreateDirectory($carry)
    $fixture.Clear()
    $fixture.serverOperation = Get-FleetProgressMaintenanceId $oldReinstall
    $fixture.clock = [DateTimeOffset]::Parse('2026-11-27T00:00:00Z')
    Invoke-FixtureRouting $false 'Probe' $newReceipt -ZeroNodeConsent
    $delist = $fixture['delist']
    $back = if ($delist) { Read-FleetProgress $file $context }
    Yes ($fixture['error'] -ceq 'FIXTURE_BEFORE_CLEANUP' -and
      (Get-Key $delist 'grant_id') -ceq $context.grantId -and (Get-Key $delist 'sole_node_agreed') -eq $true -and
      (Get-Key $delist 'operation_id') -cne (Get-FleetProgressMaintenanceId $oldReinstall) -and
      (Get-Key $delist 'operation_id') -ceq (Get-FleetProgressMaintenanceId $back) -and
      (Get-FleetCarryDirectory $back) -ceq $carry) ('lifecycle:zero-peer-retarget-delists-the-new-grant (got: ' + $fixture['error'] + ')')
    Yes ($delist -and $fixture['routedOperation'] -ceq (Get-Key $delist 'operation_id')) (
      "lifecycle:retarget-uses-one-maintenance-id (stage: $($fixture['routedOperation']); delist: $(Get-Key $delist 'operation_id'))")

    # g000029 wrote the terminal cursor after return, before the completion object was added.
    $oldReinstall.step = 'complete'
    $oldReinstall.bindingId = $bindingId; $oldReinstall.bindingGeneration = 2
    $oldReinstall.previewReceipt = $prior.grantId + '.' + $prior.acceptanceSha256
    Write-FleetProgress $file $oldReinstall
    $foreignBytes = [IO.File]::ReadAllText($file)
    $fixture.Clear()
    Invoke-FixtureRouting $false 'Probe' $newReceipt -ZeroNodeConsent
    Yes ($fixture['error'] -ceq 'FLEET_REINSTALL_FINISH_PREVIOUS_TARGET' -and [IO.File]::ReadAllText($file) -ceq $foreignBytes) 'lifecycle:previous-complete-with-other-binding-is-kept'

    $oldReinstall.bindingGeneration = 1
    Write-FleetProgress $file $oldReinstall
    $fixture.Clear()
    $fixture.serverOperation = Get-FleetProgressMaintenanceId $oldReinstall
    $fixture.clock = [DateTimeOffset]::Parse('2026-11-27T00:00:00Z')
    Invoke-FixtureRouting $false 'Probe' $newReceipt -ZeroNodeConsent
    $delist = $fixture['delist']
    $back = if ($delist) { Read-FleetProgress $file $context }
    Yes ($fixture['error'] -ceq 'FIXTURE_BEFORE_CLEANUP' -and (Get-Key $delist 'grant_id') -ceq $context.grantId -and
      (Get-Key $delist 'operation_id') -cne (Get-FleetProgressMaintenanceId $oldReinstall) -and
      (Get-Key $delist 'operation_id') -ceq (Get-FleetProgressMaintenanceId $back) -and
      (Get-FleetCarryDirectory $back) -ceq $carry -and [IO.Directory]::Exists($carry)) (
      'lifecycle:previous-g000029-complete-can-start-new-reinstall (got: ' + $fixture['error'] + ')')
    [IO.File]::Delete($file)

    $oldOperation = Get-FleetProgressMaintenanceId $oldReinstall
    $oldReinstall.completion = @{
      grantId = $prior.grantId; nodeId = $nodeId; sourceSha256 = 'e' * 64; receiptSha256 = 'f' * 64
      returnReceiptId = '71000000-0000-4000-8000-000000000024'
      localVerification = 'RESIDENT_VERIFIED_AND_COMPANION_QUALIFIED'
    }
    $newDelivery = @{
      operationId = '71000000-0000-4000-8000-000000000025'; grantId = $context.grantId; nodeId = $nodeId
      bindingId = $bindingId; bindingGeneration = 1; hasPeer = $false; sourceSha256 = '9' * 64
      installReceiptSha256 = $oldReinstall.completion.receiptSha256; requestSha256 = '8' * 64
    }
    $requestSha = '7' * 64
    $oldResult = Join-Path $FleetDeliveryRoot "$requestSha\$oldOperation\result.json"
    $newResult = Join-Path $FleetDeliveryRoot ($newDelivery.requestSha256 + '\' + $newDelivery.operationId + '\result.json')
    foreach ($path in @($oldResult, $newResult)) { [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path)) }
    $oldDelivery = @{
      operationId = $oldOperation; requestSha256 = $requestSha; bindingGeneration = 1
      grantId = $prior.grantId; sourceSha256 = $oldReinstall.completion.sourceSha256; nodeId = $nodeId
    }
    foreach ($scenario in @('confirmed','missing','other-node')) {
      Write-FleetProgress $file $oldReinstall
      $journalBytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($file))
      [IO.File]::Delete($oldResult)
      [IO.File]::Delete($newResult)
      if ($scenario -cne 'missing') {
        $resultSubject = $oldDelivery.Clone()
        if ($scenario -ceq 'other-node') { $resultSubject.nodeId = $newDelivery.operationId }
        Write-FleetDeliveryResult $oldResult $resultSubject 'COMPLETE' '' $oldReinstall.completion.receiptSha256 $oldReinstall.completion.returnReceiptId
        $resultBytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($oldResult))
      }
      $fixture.Clear()
      $fixture.delivery = $newDelivery; $fixture.newResult = $newResult
      $fixture.serverOperation = $oldOperation
      $fixture.clock = [DateTimeOffset]::Parse('2026-11-27T00:00:00Z')
      Invoke-FixtureRouting $false 'Reinstall' $newReceipt -ZeroNodeConsent
      if ($scenario -ceq 'confirmed') {
        $back = if ($fixture['delist']) { Read-FleetProgress $file $context }
        Yes ($fixture['error'] -ceq 'FIXTURE_BEFORE_CLEANUP' -and
          (Get-Key $fixture['delist'] 'grant_id') -ceq $newDelivery.grantId -and
          (Get-Key $fixture['delist'] 'operation_id') -ceq $newDelivery.operationId -and
          (Get-FleetProgressMaintenanceId $fixture['intent']) -ceq $newDelivery.operationId -and
          $fixture.intent.step -ceq 'intent' -and
          (Get-FleetProgressMaintenanceId $back) -ceq $newDelivery.operationId -and
          [Convert]::ToBase64String([IO.File]::ReadAllBytes($oldResult)) -ceq $resultBytes) (
          'lifecycle:previous-broker-result-confirmed-new-permit-can-retarget (got: ' + $fixture['error'] + ')')
      } else {
        Yes ($fixture['error'] -ceq 'FLEET_REINSTALL_PREVIOUS_RESULT_UNCONFIRMED' -and
          [Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) -ceq $journalBytes -and
          $null -eq $fixture['lifecycleMode'] -and $null -eq $fixture['delist'] -and -not [IO.File]::Exists($newResult) -and
          $(if ($scenario -ceq 'missing') { -not [IO.File]::Exists($oldResult) }
            else { [Convert]::ToBase64String([IO.File]::ReadAllBytes($oldResult)) -ceq $resultBytes })) (
          'lifecycle:previous-broker-result-' + $scenario + '-keeps-journal (got: ' + $fixture['error'] + ')')
      }
    }
    [IO.File]::Delete($file)

    # PR-bing (PLAN-cicd-endstate-s6-s8-20261130 section 11): G1-G5 again in the Broker's launch. Whatever journal another
    # package left, of any lane or mode, the delivery takes over: its own operation, the local cursor kept; none refuses.
    $staleOperation = '71000000-0000-4000-8000-000000000031'
    $debugJournal = { param([string]$mode, [string]$step, [string]$grant)
      $j = New-FleetProgress $prior $mode; $j.step = $step; $j.debugBaseSha256 = 'e' * 64; $j.debugGrantId = $grant
      $j.maintenanceOperationId = $staleOperation; $j.bindingId = $bindingId; $j.bindingGeneration = 1; $j }
    $otherAction = { param([string]$action) $subject = $prior.Clone(); $subject.action = $action
      $j = New-FleetProgress $subject $action; $j.step = 'cleanup'; $j }
    $brokerCases = [ordered]@{
      'G1_DEBUG_REINSTALL' = (& $debugJournal 'Reinstall' 'install' $prior.grantId)
      'G1_DEBUG_FRESH' = (& $debugJournal 'Fresh' 'launcher' $prior.grantId)
      'G2_NONE' = $null
      'G3_LEGACY_FRESH' = (& { $j = New-FleetProgress $prior 'Fresh'; $j.step = 'launcher'; $j })
      'G4_REINSTALL' = (& { $j = New-FleetProgress $prior 'Reinstall'; $j.step = 'install'; $j.bindingId = $bindingId; $j.bindingGeneration = 1; $j })
      'G5_SAME_GRANT_DEBUG' = (& $debugJournal 'Reinstall' 'install' $context.grantId)
      'ROLLBACK' = (& $otherAction 'Rollback')
      'RETIRE' = (& $otherAction 'Retire')
    }
    $brokerFailures = [Collections.Generic.List[string]]::new()
    $deliveryJournal = ([Guid]$newDelivery.operationId).ToString('N')
    # A Broker launch starts from a fresh context: drop the maintenance state earlier cases left on the shared one.
    $outerContext = $context
    $context = $context.Clone()
    foreach ($key in @('maintenanceOperationId','requireFreshDrain')) { $context.Remove($key) }
    foreach ($name in $brokerCases.Keys) {
      $journalValue = $brokerCases[$name]
      try {
        if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }
        if ([IO.File]::Exists($newResult)) { [IO.File]::Delete($newResult) }
        [void][IO.Directory]::CreateDirectory($root)
        if ($journalValue) { Write-FleetProgress $file $journalValue }
        # A formal Fresh journal of another package is archived; its round starts over under the delivery's operation.
        $archives = $null -eq $journalValue -or ($journalValue.mode -ceq 'Fresh' -and -not (Get-Key $journalValue 'debugBaseSha256'))
        $expectedJournal = if ($archives) { $deliveryJournal } else { $journalValue.operationId }
        $carry = Get-FleetCarryDirectory @{operationId=$expectedJournal}
        $fixture.Clear()
        $fixture.delivery = $newDelivery; $fixture.newResult = $newResult
        $fixture.serverOperation = $staleOperation
        $fixture.clock = [DateTimeOffset]::Parse('2026-11-27T00:00:00Z')
        Invoke-FixtureRouting $false 'Reinstall' $newReceipt -ZeroNodeConsent
        $delist = $fixture['delist']
        $intent = $fixture['intent']
        if (-not ($fixture['error'] -ceq 'FIXTURE_BEFORE_CLEANUP' -and (Get-Key $delist 'operation_id') -ceq $newDelivery.operationId -and
            (Get-Key $delist 'grant_id') -ceq $newDelivery.grantId -and (Get-FleetProgressMaintenanceId $intent) -ceq $newDelivery.operationId -and
            (Get-Key $intent 'operationId') -ceq $expectedJournal -and (Get-Key $intent 'mode') -ceq 'Reinstall')) {
          $brokerFailures.Add($name + ' error=' + $fixture['error'] + ' delist=' + (Get-Key $delist 'operation_id') +
            ' intent=' + (Get-Key $intent 'operationId') + '/' + (Get-FleetProgressMaintenanceId $intent))
        }
      } catch { $brokerFailures.Add($name + ' threw ' + $_.Exception.Message) }
    }
    foreach ($archived in @(Get-ChildItem -LiteralPath $directory -Directory -Force | Where-Object { $_.Name -clike 'journal.archived-*' })) {
      [IO.Directory]::Delete($archived.FullName, $true)
    }
    if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }
    [void][IO.Directory]::CreateDirectory($root)
    $carry = $null
    $context = $outerContext
    Yes ($brokerFailures.Count -eq 0) ('lifecycle:broker-launch-takes-over-any-journal (' + ($brokerFailures -join ' | ') + ')')

    $fixture.Clear()
    $fresh = New-FleetProgress $context 'Fresh'; $fresh.step = 'launcher'
    Write-FleetProgress $file $fresh
    $output = Join-Path $root ('launcher-' + $fresh.operationId + '.jsonl')
    $fixture.consent = $false
    Invoke-FixtureRouting $false
    Yes ($fixture['error'] -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' -and (Read-FleetProgress $file $context).step -ceq 'launcher') ('lifecycle:unknown-launcher-result-does-not-retry (got: ' + $fixture['error'] + ')')
    Add-ResultLine $output '{"contract":"whimwren.independent-ci.source-v2-windows-launch-terminal/1","status":"STOPPED","code":"FIXTURE_STOP"}'
    foreach ($resetRequested in @($false, $true)) {
      $fixture.Clear()
      Write-FleetProgress $file $fresh
      Invoke-FixtureRouting $resetRequested
      Yes ($null -eq $fixture['error'] -and $fixture.progress.step -ceq 'install' -and (Read-FleetProgress $file $context).step -ceq 'install') ('lifecycle:terminal-failure-reopens-install:reset=' + $resetRequested + ' (got: ' + $fixture['error'] + ')')
    }

    # A first install whose launcher ended in its designed post-install pause lifts that pause through the
    # installed Resume door before the cursor says complete; the server admits the node only once it reports NORMAL.
    $savedCiRoot = $FleetResources.ciRoot
    try {
      [IO.Directory]::Delete($root, $true)
      [void][IO.Directory]::CreateDirectory($root)
      $FleetResources.ciRoot = Join-Path $directory 'product'
      $installedManifest = '3' * 64
      $packageDoor = Join-Path $residentTree 'windows\rearm-resident.ps1'
      $installedDoor = Join-Path $FleetResources.ciRoot "resident\resident\$installedManifest\windows\rearm-resident.ps1"
      $receiptFile = Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json'
      $pauseFile = Join-Path $FleetResources.ciRoot 'resident\state\PAUSED.json'
      foreach ($path in @($packageDoor, $installedDoor, $receiptFile, $pauseFile)) { [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path)) }
      foreach ($path in @($packageDoor, $installedDoor)) { [IO.File]::WriteAllText($path, 'fixture Resume door') }
      [IO.File]::WriteAllText($receiptFile, (ConvertTo-Json -InputObject @{ residentManifestSha256 = $installedManifest } -Compress))
      $pauseRequest = '4' * 64
      [IO.File]::WriteAllText($pauseFile, ('{"source":{"requestSha256":"' + $pauseRequest + '"}}'))
      $pauseSha = Sha256File $pauseFile
      $receiptSha = Sha256File $receiptFile
      $paused = New-FleetProgress $context 'Fresh'; $paused.step = 'launcher'
      Write-FleetProgress $file $paused
      $pausedOutput = Join-Path $root ('launcher-' + $paused.operationId + '.jsonl')
      Add-ResultLine $pausedOutput (ConvertTo-Json -Compress -Depth 5 -InputObject ([ordered]@{
        contract = 'whimwren.independent-ci.source-v2-windows-launch-terminal/1'; status = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED'
        companionHeadless = @{ status = 'COMPANION_HEADLESS_QUALIFIED' }; install = @{ receiptSha256 = $receiptSha }
        pause = @{ confirmed = $true; requestSha256 = $pauseRequest; paused = @{ sha256 = $pauseSha } } }))
      $fixture.Clear()
      $fixture.pauseFile = $pauseFile
      $PowerShellExe = 'fixture-powershell.exe'
      $fixture.newInstall = @{ receiptSha256 = $receiptSha; pauseRequestSha256 = $pauseRequest; pauseSha256 = $pauseSha }
      Invoke-FixtureRouting $false
      $resumeArgs = @($fixture['resumeArgs'])
      Yes ($null -eq $fixture['error'] -and $fixture['resumes'] -eq 1 -and $fixture['cursorAtResume'] -ceq 'launcher' -and
        $resumeArgs.Count -ge 5 -and $resumeArgs[-5] -ceq $installedDoor -and $resumeArgs[-1] -ceq $pauseSha -and
        -not [IO.File]::Exists($pauseFile) -and -not [IO.File]::Exists($file) -and
        (Get-Key $fixture.verdict 'status') -ceq 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED') ('lifecycle:fresh-install-resumes-post-install-pause-before-complete (got: ' +
          $fixture['error'] + '; resumes=' + $fixture['resumes'] + '; paused=' + [IO.File]::Exists($pauseFile) + '; cursor=' + [IO.File]::Exists($file) + ')')
    } finally {
      $FleetResources.ciRoot = $savedCiRoot
      if (-not [IO.Directory]::Exists($root)) { [void][IO.Directory]::CreateDirectory($root) }
    }

    $fixture.Clear()
    $other = $context.Clone(); $other.archiveSha256 = 'c' * 64; $other.acceptanceSha256 = 'd' * 64
    $old = New-FleetProgress $other 'Fresh'; $old.step = 'install'
    Write-FleetProgress $file $old
    $oldBytes = [IO.File]::ReadAllText($file)
    $fixture.upgradeStatus = 'FLEET_NODE_UPGRADE_REQUESTED'
    Invoke-FixtureRouting $false
    $archived = @(Get-ChildItem -LiteralPath $directory -Recurse -Filter 'operation.json' -File -Force)
    Yes ($null -eq $fixture['error'] -and $null -eq $fixture.progress -and -not [IO.File]::Exists($file) -and $archived.Count -eq 1 -and
      [IO.File]::ReadAllText($archived[0].FullName) -ceq $oldBytes) ('lifecycle:new-package-archives-stale-fresh-progress (got: ' + $fixture['error'] + ')')
  } finally {
    if ([IO.Directory]::Exists($directory)) { [IO.Directory]::Delete($directory, $true) }
  }
}
Case 'lifecycle:one RunAs after protected reselect or preview' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  $body = $functions['Invoke-Bootstrap']
  $start = $body.IndexOf('  $hostArgs = ')
  $route = [scriptblock]::Create($body.Substring($start, $body.LastIndexOf('}') - $start))
  . ([scriptblock]::Create($functions['Invoke-HostElevation']))   # the host stage's call, as Invoke-Bootstrap makes it
  function Invoke-ReselectFixture([string]$status, [bool]$declined = $false, [scriptblock]$ProtectedStage,
      [switch]$SelfPull, [switch]$ManualReinstall) {
    $fixture = @{ elevated = 0; upgrades = 0; warnings = @() }
    $Action = 'Install'; $Reset = $false; $hostInputs = @('-Tar', 'fixture.tar')
    $recovery = $null; $x = $env:TEMP; $Resident = 'tree/work/independent-ci-resident-v1'   # the unpacked tree (no entry script there)
    $mode = 'Probe'; $acceptLocal = 'fixture.json'; $archiveSha = 'a' * 64; $operator = 'fixture-operator'
    $HostLimitSeconds = $LauncherLimitSeconds = 1
    $ReinstallOperation = '70000000-0000-4000-8000-000000000005'
    $target = @{ archive_sha256 = $archiveSha; acceptance_sha256 = 'b' * 64; version = 'g000028' }
    $grant = '70000000-0000-4000-8000-000000000006'
    $delivery = if ($SelfPull) { @{ targetFingerprint = $target; hasPeer = $true; grantId = $grant } } else { $null }
    if ($delivery) { $mode = 'Reinstall' }
    if ($ManualReinstall) { $mode = 'Reinstall'; $grant = $protectedContext.grantId }
    function New-FleetContext { @{ archiveSha256 = $archiveSha; acceptanceSha256 = 'b' * 64; grantId = $grant; action='Install'; version='g000028'; machine='FIXTURE' } }
    function Get-FleetDeliverySubject { $delivery }   # 7ff9b7b6: the bootstrap's own delivery check
    function Test-FleetInteractiveDesktop { $true }
    function Invoke-FleetMaintenance($Phase, $Context) {
      if ($ManualReinstall) { return & $maintenance -Phase $Phase -Context $Context -Now { $probe.at } }
      @{ ok = $false; code = 'FIXTURE_PREVIEW_UNAVAILABLE' }
    }
    function Invoke-NonElevated { $fixture.upgrades++; throw 'UNEXPECTED_SECOND_ROUTE' }
    function Write-Host([string]$message) { $fixture.warnings += $message }
    function Invoke-Elevated($step, $named, $limitSeconds, $switches) {
      $fixture.elevated++
      $receiptIndex = [array]::IndexOf($named, '-PreviewReceipt')
      $fixture.receipt = if ($receiptIndex -ge 0) { $named[$receiptIndex + 1] } else { '' }
      $fixture.consent = $switches -ccontains '-ZeroNodeConsent'
      $fixture.uacWarning = [bool]($fixture.warnings -cmatch 'UAC')
      if ($ProtectedStage) {
        try { $status = & $ProtectedStage $fixture.receipt $fixture.consent }
        catch { return @{ declined = $false; exit = 1; last = (Get-StageFailure 'install' $_.Exception); output = 'fixture.out' } }
      }
      @{ declined = $declined; exit = 0; last = @{ status = $status }; output = 'fixture.out' }
    }
    function Out-InstallStageResult($stage, $verdict) { throw $verdict.code }
    function Out-Step { }
    function Out-Result([string]$status) { $fixture.result = $status }
    function Stop-Bootstrap([string]$step, [string]$code) { throw $code }
    $saved = Get-Variable -Name Work -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    try { $script:Work = $env:TEMP; $script:ReinstallPreflight = $null; & $route }   # no Broker preflight here, as in a normal window
    catch { $fixture['error'] = $_.Exception.Message }
    finally { $script:Work = $saved; $script:ReinstallClaimed = $false }
    $fixture
  }
  $routed = Invoke-ReselectFixture 'FLEET_LIFECYCLE_RESELECT'
  Yes ($routed.elevated -eq 1 -and $routed.error -ceq 'FLEET_LIFECYCLE_RESELECT') ('lifecycle:reselect-then-preview-one-runas (got: ' + $routed.elevated + ')')
  $preview = Invoke-ReselectFixture 'FLEET_LIFECYCLE_PREVIEW_REQUIRED'
  Yes ($preview.elevated -eq 1 -and $preview.error -ceq 'FLEET_LIFECYCLE_PREVIEW_REQUIRED') ('lifecycle:protected-preview-one-runas (got: ' + $preview.elevated + ')')
  $refused = Invoke-ReselectFixture '' $true
  Yes ($refused.elevated -eq 1 -and $refused.error -ceq 'UAC_DECLINED') 'lifecycle:uac-declined-stops-once'
  $completed = Invoke-ReselectFixture 'FLEET_NODE_UPGRADE_REQUESTED'
  Yes ($completed.elevated -eq 1 -and $completed.result -ceq 'FLEET_NODE_UPGRADE_REQUESTED') 'lifecycle:protected-upgrade-verdict-reaches-caller'

  foreach ($status in @('FLEET_LIFECYCLE_RESELECT','FLEET_LIFECYCLE_PREVIEW_REQUIRED')) {
    $single = Invoke-ReselectFixture $status -SelfPull
    Yes ($single.elevated -eq 1 -and $single.upgrades -eq 0 -and $single['error'] -ceq 'FLEET_REINSTALL_STAGE_UNCONFIRMED') (
      'lifecycle:self-pull-refuses-second-uac:' + $status + ' (got: ' + (ConvertTo-Json -InputObject $single -Compress) + ')')
  }

  $node = @{supabaseUrl='https://fixtureproject.supabase.co';publishableKey='sb_publishable_fixture';authHash='a'*64
    scope='global';nodeId='03f65562-5419-4ca8-bff0-8783ebb1b0d2';bindingId='83f65562-5419-4ca8-bff0-8783ebb1b0d2';generation=3}
  $protectedContext = @{action='Install';nodeConnection=$node;grantId='73f65562-5419-4ca8-bff0-8783ebb1b0d2'
    archiveSha256='a'*64;acceptanceSha256='b'*64}
  $wire = @{scenario='';attempts=0;delays=@();bodies=@()}
  function Invoke-WebRequest {
    [CmdletBinding()] param([switch]$UseBasicParsing, $Method, $Uri, $ContentType, $Body, $TimeoutSec, $MaximumRedirection, $Headers)
    $wire.attempts++
    $wire.bodies += $Body
    if ($wire.scenario -ceq 'timeout' -and $wire.attempts -eq 1) {
      throw [Net.WebException]::new('fixture timeout', [Net.WebExceptionStatus]::Timeout)
    }
    $PSBoundParameters['Uri'] = "${RpcFixtureUrl}/?scenario=$($wire.scenario)&attempt=$($wire.attempts)"
    Microsoft.PowerShell.Utility\Invoke-WebRequest @PSBoundParameters
  }
  function Wait-FleetNodeRpcRetry([int]$Milliseconds) { $wire.delays += $Milliseconds }
  $maintenance = ${function:Invoke-FleetMaintenance}
  $previewStage = {
    $preview = & $maintenance -Phase 'preview' -Context $protectedContext
    if (-not $preview.ok) { throw $preview.code }
    Assert-FleetPreview $preview $protectedContext
    'FLEET_LIFECYCLE_COMPLETE'
  }
  $wire.scenario = 'recover'
  $recovered = Invoke-ReselectFixture '' -ProtectedStage $previewStage
  Yes ($recovered.elevated -eq 1 -and $wire.attempts -eq 2 -and $recovered['result'] -ceq 'FLEET_LIFECYCLE_COMPLETE') (
    'lifecycle:500-57014-recovers-with-one-runas (attempts: ' + $wire.attempts + '; got: ' + $recovered['error'] + ')')
  $wire.scenario = 'persistent'; $wire.attempts = 0; $wire.delays = @()
  $failed = Invoke-ReselectFixture '' -ProtectedStage $previewStage
  Yes ($failed.elevated -eq 1 -and $wire.attempts -eq 3 -and $failed['error'] -ceq 'FLEET_MAINTENANCE_REQUEST_FAILED_HTTP_500_POSTGREST_57014') (
    'lifecycle:persistent-57014-reports-http-and-sqlstate (attempts: ' + $wire.attempts + '; got: ' + $failed['error'] + ')')
  Yes ($wire.delays.Count -eq 2 -and $wire.delays[0] -in (0..50) -and $wire.delays[1] -in (0..100)) 'lifecycle:rpc-full-jitter-bounds'

  foreach ($scenario in @('408','429','503','body-code','timeout')) {
    $wire.scenario = $scenario; $wire.attempts = 0
    $self = Invoke-FleetNodeRpc $node 'whimwren_ci_connection_self_v1' @{scope=$node.scope}
    Yes ($wire.attempts -eq 2 -and (Get-Key $self 'status') -ceq 'ok') ('lifecycle:connection-self-retries-' + $scenario)
  }
  $wire.scenario = 'denied'; $wire.attempts = 0
  Throws { Invoke-FleetNodeRpc $node 'whimwren_ci_connection_self_v1' @{scope=$node.scope} } 'FLEET_MAINTENANCE_REQUEST_FAILED_HTTP_401_POSTGREST_PGRST301' 'lifecycle:permanent-rpc-error-reports-codes'
  Yes ($wire.attempts -eq 1) 'lifecycle:permanent-rpc-error-sends-once'

  $write = @{action='fleet_maintenance';command='verify_started';operation_id='63f65562-5419-4ca8-bff0-8783ebb1b0d2'
    node_id=$node.nodeId;binding_generation=$node.generation;grant_id=$protectedContext.grantId;scope=$node.scope}
  $wire.scenario = 'recover'; $wire.attempts = 0; $wire.bodies = @()
  $verified = Invoke-FleetNodeRpc $node 'whimwren_work_verify_v1' $write
  Yes ($wire.attempts -eq 2 -and (Get-Key $verified 'status') -ceq 'ok' -and $wire.bodies[0] -ceq $wire.bodies[1]) 'lifecycle:verify-started-retries-same-operation'
  $write.command = 'delist'; $write.method = 'reinstall'
  $wire.scenario = 'persistent'; $wire.attempts = 0
  Throws { Invoke-FleetNodeRpc $node 'whimwren_work_verify_v1' $write } 'FLEET_MAINTENANCE_REQUEST_FAILED_HTTP_500_POSTGREST_57014' 'lifecycle:delist-rpc-error-reports-codes'
  Yes ($wire.attempts -eq 1) 'lifecycle:delist-sends-once'
  # Replies past the former 32768-character caps (task 61927c56): a grown fleet target is read, a long error keeps its code.
  $statusRead = @{action='fleet_maintenance';command='status';scope=$node.scope;node_id=$node.nodeId;binding_generation=$node.generation}
  $wire.scenario = 'large'; $wire.attempts = 0
  $large = Invoke-FleetNodeRpc $node 'whimwren_work_verify_v1' $statusRead
  Yes ($wire.attempts -eq 1 -and (Get-Key $large 'status') -ceq 'ok' -and
    @(Get-Key (Get-Key $large 'fleet_target') 'assets').Count -eq 400) 'lifecycle:rpc-reply-over-32k-accepted'
  $wire.scenario = 'large-error'; $wire.attempts = 0
  Throws { Invoke-FleetNodeRpc $node 'whimwren_ci_connection_self_v1' @{scope=$node.scope} } 'FLEET_MAINTENANCE_REQUEST_FAILED_HTTP_401_POSTGREST_42501' 'lifecycle:rpc-error-body-over-32k-keeps-code'

  # A dead installed connection (task 98440358): one exchange through the node's own renewal, one more self read, never a loop.
  Case 'lifecycle:dead-connection-exchange' {
    $siteFixture = @{ scope = 'global'; supabaseUrl = 'https://fixture.supabase.co'; publishableKey = 'sb_publishable_fixture' }
    $dead401 = 'FLEET_MAINTENANCE_REQUEST_FAILED_HTTP_401_POSTGREST_42501'
    $dead403 = 'FLEET_MAINTENANCE_REQUEST_FAILED_HTTP_403_POSTGREST_42501'
    $attempt = {
      param([string[]]$selfAnswers, $exchangeAnswer, [string]$aclRefusal = '', $installedSite = $siteFixture)
      $seen = @{ self = 0; exchange = 0; fingerprints = 0 }
      function Read-FleetConnectionJson([string]$file) { $installedSite }
      function Get-FleetConnectionCarrier([string]$path) { @{} }
      function Get-Acl([string]$LiteralPath, $ErrorAction) { 'acl' }
      function Get-LocalUser([string]$Name, $ErrorAction) { @{ SID = @{ Value = 'S-1-5-21-1-2-3-1001' } } }
      function Assert-FleetMaintenanceCarrierAcl($acl, [string]$controller) { if ($aclRefusal) { throw $aclRefusal } }
      function Get-FleetCarrierFingerprint([string]$node, [string]$tool, [string]$kind, [string]$file) {
        $seen.fingerprints++; ([string]$seen.fingerprints) * 64
      }
      function Invoke-FleetNodeRpc($Connection, $Rpc, $InputData) {
        $answer = $selfAnswers[[Math]::Min($seen.self, $selfAnswers.Count - 1)]; $seen.self++
        if ($answer -cne 'ok') { throw $answer }
        @{ status = 'ok'; contract = 'clued.ci.connection-self/1'; binding_id = 'binding-' + $Connection.authHash.Substring(0, 1)
           node = @{ node_id = 'node-fixture'; binding_generation = 2 } }
      }
      function Invoke-FleetConnectionExchange([string]$controller) { $seen.exchange++; $exchangeAnswer }
      $outcome = @{ result = $null; thrown = $null; seen = $seen }
      try { $outcome.result = Connect-FleetMaintenance $siteFixture $null 'node.exe' 'tool.mjs' } catch { $outcome.thrown = [string]$_.Exception.Message }
      $outcome
    }
    $healed = & $attempt @($dead401, 'ok') $null
    Yes ($null -eq $healed.thrown -and $healed.seen.exchange -eq 1 -and $healed.seen.self -eq 2 -and
      (Get-Key $healed.result 'authHash') -ceq ('2' * 64) -and (Get-Key $healed.result 'bindingId') -ceq 'binding-2') (
      'lifecycle:dead-connection-exchanges-once-then-reconnects (got: ' + $healed.thrown + ')')
    $still = & $attempt @($dead401) $null
    Yes ($still.thrown -ceq $dead401 -and $still.seen.exchange -eq 1 -and $still.seen.self -eq 2) (
      'lifecycle:dead-connection-still-dead-reports-original-code (exchange: ' + $still.seen.exchange + '; self: ' + $still.seen.self + '; got: ' + $still.thrown + ')')
    $waiting = & $attempt @($dead401) 'RENEW_PENDING_APPROVAL'
    Yes ($waiting.thrown -ceq 'RENEW_PENDING_APPROVAL' -and $waiting.seen.exchange -eq 1 -and $waiting.seen.self -eq 2) (
      'lifecycle:dead-connection-reports-the-exchange-code (got: ' + $waiting.thrown + ')')
    $raced = & $attempt @($dead401, 'ok') 'RENEW_INTENT_CHANGED'
    Yes ($null -eq $raced.thrown -and $raced.seen.exchange -eq 1 -and $raced.seen.self -eq 2) (
      'lifecycle:dead-connection-reconnects-even-when-exchange-refused (got: ' + $raced.thrown + ')')
    $forbidden = & $attempt @($dead403, 'ok') $null
    Yes ($null -eq $forbidden.thrown -and $forbidden.seen.exchange -eq 1) ('lifecycle:dead-connection-403-exchanges-too (got: ' + $forbidden.thrown + ')')
    foreach ($other in @('FLEET_MAINTENANCE_REQUEST_FAILED_HTTP_401_POSTGREST_PGRST301', 'FLEET_MAINTENANCE_REQUEST_FAILED_HTTP_500_POSTGREST_57014',
        'FLEET_MAINTENANCE_REQUEST_FAILED')) {
      $kept = & $attempt @($other) $null
      Yes ($kept.thrown -ceq $other -and $kept.seen.exchange -eq 0 -and $kept.seen.self -eq 1) ('lifecycle:other-failure-never-exchanges-' + $other)
    }
    $aclCase = & $attempt @('ok') $null 'FLEET_MAINTENANCE_CARRIER_ACL_REFUSED'
    Yes ($aclCase.thrown -ceq 'FLEET_MAINTENANCE_CARRIER_ACL_REFUSED' -and $aclCase.seen.exchange -eq 0 -and $aclCase.seen.self -eq 0) 'lifecycle:acl-refusal-never-exchanges'
    $endpoint = & $attempt @('ok') $null '' @{ scope = 'global'; supabaseUrl = 'https://other.supabase.co'; publishableKey = 'sb_publishable_fixture' }
    Yes ($endpoint.thrown -ceq 'FLEET_MAINTENANCE_ENDPOINT_REFUSED' -and $endpoint.seen.exchange -eq 0 -and $endpoint.seen.self -eq 0) 'lifecycle:endpoint-refusal-never-exchanges'
  }

  # While the Owner's approval is pending (task 5639a11b) the wait asks again at the server's own interval, holds the wait in the install
  # progress as one step that carries the request's confirm link (DESK reads where the install stands and what to confirm from the
  # progress alone), and prints the link once. The sleep and the progress record are recorded here, never taken.
  Case 'lifecycle:exchange-pending-follows-server-interval-and-records-owner-approval' {
    . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
    if (-not (Get-Command -Name Wait-FleetConnectionExchange -CommandType Function -ErrorAction SilentlyContinue)) {
      throw 'Wait-FleetConnectionExchange is missing'
    }
    $sleeps = New-Object Collections.Generic.List[int]
    $steps = New-Object Collections.Generic.List[string]
    $printed = New-Object Collections.Generic.List[string]
    function Wait-FleetConnectionExchangeRetry([int]$Seconds) { $sleeps.Add($Seconds) }
    function Write-InstallProgress([string]$stage, [string]$event, [string]$step) { $steps.Add($stage + '/' + $event + '/' + $step) }
    function Write-Host([Parameter(ValueFromRemainingArguments = $true)]$Text) { $printed.Add([string]($Text -join ' ')) }
    $answers = New-Object Collections.Generic.Queue[string]
    foreach ($answer in @(
        '{"contract":"whimwren.independent-ci.reinstall-renew/1","code":"RENEW_PENDING_APPROVAL","grantRequestId":"A","retryAfterSeconds":120}',
        '{"contract":"whimwren.independent-ci.reinstall-renew/1","code":"RENEW_PENDING_APPROVAL","grantRequestId":"A","retryAfterSeconds":120}',
        '{"contract":"whimwren.independent-ci.reinstall-renew/1","code":null,"grantRequestId":null,"retryAfterSeconds":0}')) { $answers.Enqueue($answer) }
    $ask = { @{ stdout = $answers.Dequeue() } }
    $result = Wait-FleetConnectionExchange $ask 'https://whimwren.com'
    Yes ($null -eq $result) ('lifecycle:exchange-pending-returns-null-once-approved (got: ' + $result + ')')
    Yes (($sleeps -join ',') -ceq '120,120') ('lifecycle:exchange-pending-sleeps-the-server-interval (got: ' + ($sleeps -join ',') + ')')
    $step = 'owner-approval-A confirm=https://whimwren.com/confirm/A'
    $starts = @($steps | Where-Object { $_ -ceq ('connect/step-start/' + $step) })
    $ends = @($steps | Where-Object { $_ -ceq ('connect/step-end/' + $step) })
    Yes ($steps.Count -eq 2 -and $starts.Count -eq 1 -and $ends.Count -eq 1) (
      'lifecycle:exchange-pending-records-owner-approval (got: ' + ($steps -join '|') + ')')
    Yes ($printed.Count -eq 1 -and $printed[0] -like '*request=A*retry_seconds=120*confirm=https://whimwren.com/confirm/A*') (
      'lifecycle:exchange-pending-prints-the-confirm-link (got: ' + ($printed -join '|') + ')')
  }

  # A different request id means this wait is over (the request expired and the server opened a new one): the code returns at once and the
  # step is closed. This pins the judgement the wait was moved out of Invoke-FleetConnectionExchange with.
  Case 'lifecycle:exchange-pending-new-request-ends-the-wait' {
    . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
    if (-not (Get-Command -Name Wait-FleetConnectionExchange -CommandType Function -ErrorAction SilentlyContinue)) {
      throw 'Wait-FleetConnectionExchange is missing'
    }
    $sleeps = New-Object Collections.Generic.List[int]
    $steps = New-Object Collections.Generic.List[string]
    $printed = New-Object Collections.Generic.List[string]
    function Wait-FleetConnectionExchangeRetry([int]$Seconds) { $sleeps.Add($Seconds) }
    function Write-InstallProgress([string]$stage, [string]$event, [string]$step) { $steps.Add($stage + '/' + $event + '/' + $step) }
    function Write-Host([Parameter(ValueFromRemainingArguments = $true)]$Text) { $printed.Add([string]($Text -join ' ')) }
    $answers = New-Object Collections.Generic.Queue[string]
    foreach ($answer in @(
        '{"contract":"whimwren.independent-ci.reinstall-renew/1","code":"RENEW_PENDING_APPROVAL","grantRequestId":"A","retryAfterSeconds":120}',
        '{"contract":"whimwren.independent-ci.reinstall-renew/1","code":"RENEW_PENDING_APPROVAL","grantRequestId":"B","retryAfterSeconds":120}')) { $answers.Enqueue($answer) }
    $ask = { @{ stdout = $answers.Dequeue() } }
    $result = Wait-FleetConnectionExchange $ask 'https://whimwren.com'
    Yes ($result -ceq 'RENEW_PENDING_APPROVAL') ('lifecycle:exchange-new-request-reports-the-code (got: ' + $result + ')')
    Yes (($sleeps -join ',') -ceq '120') ('lifecycle:exchange-new-request-sleeps-once (got: ' + ($sleeps -join ',') + ')')
    Yes ($steps.Count -eq 2 -and @($steps | Where-Object { $_ -ceq 'connect/step-end/owner-approval-A confirm=https://whimwren.com/confirm/A' }).Count -eq 1) (
      'lifecycle:exchange-new-request-closes-the-step (got: ' + ($steps -join '|') + ')')
  }

  # Ring 5: a leftover companion supervisor is ended by its exact image path before the writers are checked.
  Case 'lifecycle:residual-supervisor' {
    if (-not (Get-Command Stop-FleetResidualProcesses -ErrorAction SilentlyContinue)) { throw 'Stop-FleetResidualProcesses is missing' }
    $supervisor = Join-Path $FleetResources.ciRoot 'resident\bin\WhimwrenCompanionSupervisor.exe'
    $ended = New-Object Collections.Generic.List[int]
    $running = @(
      @{ ProcessId = 11; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $supervisor },
      @{ ProcessId = 12; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $supervisor.ToUpperInvariant() },
      @{ ProcessId = 13; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = 'D:\elsewhere\WhimwrenCompanionSupervisor.exe' },
      @{ ProcessId = 14; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $null }
    )
    function Get-CimInstance($ClassName, $ErrorAction) { $running }
    function Stop-Process($Id, [switch]$Force, $ErrorAction) { $ended.Add([int]$Id) }
    function Test-FleetProcessAlive([int]$Id) { $true }
    function Get-FleetProcessImage([int]$Id) { $null }
    function Get-FleetServices { @() }
    function Get-FleetTasks { @() }
    function Assert-FleetWindowsWritersStopped { }
    Stop-FleetWindowsWriters
    Yes (($ended -join ',') -ceq '11,12') ('lifecycle:residual-supervisor-ends-exact-image-only (got: ' + ($ended -join ',') + ')')

    # A process that exits between the listing and Stop-Process is already gone:
    # the cleanup does not fail on it, and the rest are still ended.
    $ended.Clear()
    $running = @(@{ ProcessId = 21; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $supervisor }, @{ ProcessId = 22; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $supervisor })
    function Stop-Process($Id, [switch]$Force, $ErrorAction) {
      if ([int]$Id -eq 21) { throw 'No process is associated with this object.' }
      $ended.Add([int]$Id)
    }
    function Test-FleetProcessAlive([int]$Id) { [int]$Id -ne 21 }
    Stop-FleetWindowsWriters
    Yes (($ended -join ',') -ceq '22') ('lifecycle:residual-supervisor-gone-process-not-a-failure (got: ' + ($ended -join ',') + ')')

    # An instance that starts after the first listing is ended in the wait loop
    # instead of letting the 120 second assertion time out.
    $ended.Clear()
    $script:supervisorScans = 0
    function Get-CimInstance($ClassName, $ErrorAction) {
      $script:supervisorScans++
      if ($script:supervisorScans -eq 1) { @(@{ ProcessId = 31; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $supervisor }) }
      else { @(@{ ProcessId = 32; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $supervisor }) }
    }
    function Test-FleetProcessAlive([int]$Id) { $false }
    function Stop-Process($Id, [switch]$Force, $ErrorAction) { $ended.Add([int]$Id) }
    function Assert-FleetWindowsWritersStopped {
      if ($script:supervisorScans -lt 2 -or -not ($ended -contains 32)) { throw 'FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT' }
    }
    Stop-FleetWindowsWriters
    Yes (($ended -join ',') -ceq '31,32' -and $script:supervisorScans -ge 2) (
      'lifecycle:residual-supervisor-started-later-is-ended (got: ' + ($ended -join ',') + '; scans: ' + $script:supervisorScans + ')')
  }

  # Ring 5: what outlives the stopped services is ended by its real image path and its parentage, never by name or command line.
  Case 'lifecycle:residual-product-processes' {
    if (-not (Get-Command Stop-FleetResidualProcesses -ErrorAction SilentlyContinue)) { throw 'Stop-FleetResidualProcesses is missing' }
    $node = Join-Path $FleetResources.ciRoot 'resident\runtime\node.exe'
    $t0 = [DateTime]::new(2026, 12, 1, 0, 0, 0)
    $ended = New-Object Collections.Generic.List[int]
    $running = @(
      @{ ProcessId = 41; ParentProcessId = 1; ExecutablePath = $node; CommandLine = 'service-main.mjs'; CreationDate = $t0 },
      @{ ProcessId = 42; ParentProcessId = 41; ExecutablePath = 'C:\Windows\System32\cmd.exe'; CommandLine = 'cmd'; CreationDate = $t0.AddMinutes(1) },
      @{ ProcessId = 43; ParentProcessId = 9999; ExecutablePath = $null; CommandLine = ('"' + $node + '" companion-main.mjs'); CreationDate = $t0 },
      @{ ProcessId = 44; ParentProcessId = 9999; ExecutablePath = 'D:\elsewhere\node.exe'; CommandLine = ('node ' + $node); CreationDate = $t0 },
      @{ ProcessId = 45; ParentProcessId = 41; ExecutablePath = 'D:\elsewhere\old.exe'; CommandLine = 'old'; CreationDate = $t0.AddMinutes(-1) },
      @{ ProcessId = 46; ParentProcessId = 9999; ExecutablePath = $null; CommandLine = ('"' + $node + '" unreadable'); CreationDate = $t0 }
    )
    function Get-CimInstance($ClassName, $ErrorAction) { $running }
    function Get-FleetProcessImage([int]$Id) { if ($Id -eq 43) { $node } }
    function Stop-Process($Id, [switch]$Force, $ErrorAction) { $ended.Add([int]$Id) }
    function Get-FleetServices { @() }
    function Get-FleetTasks { @() }
    Stop-FleetResidualProcesses
    Yes (($ended -join ',') -ceq '41,42,43') ('lifecycle:residual-ends-real-image-and-descendants-only (got: ' + ($ended -join ',') + ')')

    # The assertion names every process that is still in the way, not the first one.
    $failure = $null
    try { Assert-FleetWindowsWritersStopped } catch { $failure = $_.Exception }
    $left = if ($failure) { $failure.Data['FleetResidualWriters'] }
    $ids = if ($left) { @($left.processes | ForEach-Object { $_.pid }) -join ',' }
    Yes ($failure -and $failure.Message -ceq 'FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT' -and $ids -ceq '41,42,43') (
      'lifecycle:writers-assert-reports-every-process (got: ' + $ids + ')')

    # Services and tasks that are still active are reported together with the processes.
    function Get-FleetServices { @(@{ Name = 'WhimwrenCIResident'; State = 'Running'; ProcessId = 7 }) }
    function Get-FleetTasks { @(@{ TaskName = 'Companion'; State = 'Ready' }) }
    $failure = $null
    try { Assert-FleetWindowsWritersStopped } catch { $failure = $_.Exception }
    $left = if ($failure) { $failure.Data['FleetResidualWriters'] }
    Yes ($failure -and $failure.Message -ceq 'FLEET_WINDOWS_WRITERS_NOT_STOPPED' -and @($left.services).Count -eq 1 -and
      @($left.tasks).Count -eq 1 -and @($left.processes).Count -eq 3) 'lifecycle:writers-assert-reports-services-tasks-and-processes'
  }

  # Task 11c4f590: the probe before the elevation and the clearance after it are ONE judgment. A process that only mentions the
  # product's path on its command line (its image is elsewhere) is information, never a reason to refuse: the probe lets it pass,
  # so the cleanup must not refuse it either (before the fix the probe passed and Assert-FleetWindowsWritersStopped refused).
  Case 'lifecycle:probe-and-clearance-agree-on-command-line-only' {
    $node = Join-Path $FleetResources.ciRoot 'resident\runtime\node.exe'
    $runnerExe = Join-Path $FleetResources.controlRoot 'runner\bin\RunnerService.exe'
    $t0 = [DateTime]::new(2026, 12, 1, 0, 0, 0)
    $running = @(
      @{ ProcessId = 51; ParentProcessId = 9999; ExecutablePath = 'D:\elsewhere\editor.exe'; CommandLine = ('editor ' + $node); CreationDate = $t0 },
      @{ ProcessId = 52; ParentProcessId = 9999; ExecutablePath = 'D:\elsewhere\git.exe'; CommandLine = ('git -C ' + (Join-Path $FleetResources.controlRoot 'runner\_work')); CreationDate = $t0 })
    function Get-CimInstance($ClassName, $ErrorAction) { $running }
    function Get-FleetProcessImage([int]$Id) { $null }
    function Get-FleetServices { @() }
    function Get-FleetTasks { @() }
    $allowed = $true; $why = ''
    try { Assert-FleetWindowsWritersStopped } catch { $allowed = $false; $why = $_.Exception.Message }
    Yes $allowed ('lifecycle:clearance-allows-command-line-only (got: ' + $why + ')')
    $locks = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'reinstall\tools\file-locks.ps1'
    $probeRows = @(& {
      . $locks -LibraryOnly
      if (-not (Get-Command Get-FleetProbeClearance -ErrorAction SilentlyContinue)) { throw 'Get-FleetProbeClearance is missing from file-locks.ps1' }
      $rows = @($running | ForEach-Object { @{ pid = [int]$_.ProcessId; parent = [int]$_.ParentProcessId; image = [string]$_.ExecutablePath; command = [string]$_.CommandLine; created = $_.CreationDate } })
      Get-FleetProbeClearance -Snapshot $rows -Root (Join-Path $FleetResources.ciRoot 'resident') -RunnerRoot (Join-Path $FleetResources.controlRoot 'runner')
    })
    Yes ($probeRows.Count -eq 2 -and @($probeRows | Where-Object { $_.blocks }).Count -eq 0 -and @($probeRows | Where-Object { $_.reason -ceq 'command-line' }).Count -eq 2) (
      'lifecycle:probe-allows-command-line-only-and-lists-it (got: ' + (($probeRows | ForEach-Object { [string]$_.pid + '/' + $_.reason + '/' + $_.blocks }) -join ',') + ')')
  }

  Case 'failure:residual writers are listed in the stage failure' {
    $e = [Exception]::new('FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT')
    $e.Data['FleetResidualWriters'] = @{ services = @(); tasks = @(); processes = @(
      @{ pid = 41; parent = 1; image = 'C:\x\node.exe'; command = 'node a'; started = ''; reason = 'image'; end = $true },
      @{ pid = 44; parent = 2; image = 'D:\y\node.exe'; command = 'node b'; started = ''; reason = 'command-line'; end = $false }) }
    $f = Get-StageFailure 'install' $e
    Yes ($f.code -ceq 'FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT' -and $f.detail.processCount -eq 2 -and
      $f.detail.processes[0].pid -eq 41 -and $f.detail.processes[1].reason -ceq 'command-line') 'failure:residual-writers-detail'
  }

  # Task 9caf64ae: the debug session shows the progress of a run that a process two levels below it writes.
  Case 'progress:session follows a run it did not start' {
    foreach ($name in @('Read-InstallProgressJson', 'Read-InstallProgressLines', 'Get-InstallProgressRun', 'Show-InstallProgress')) { . ([scriptblock]::Create($functions[$name])) }
    $InstallProgressRoot = Join-Path ([IO.Path]::GetTempPath()) ('whimwren-progress-' + [Guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($InstallProgressRoot)
    $file = Join-Path $InstallProgressRoot 'current.jsonl'
    $old = '{"stage":"run","event":"start","startedAt":"2026-12-06T01:00:00.0000000+00:00","version":"v","lane":"debug","pid":999}'
    $new = '{"stage":"run","event":"start","startedAt":"2026-12-06T03:00:00.0000000+00:00","version":"v","lane":"debug","pid":999}'
    $next = '{"stage":"run","event":"start","startedAt":"2026-12-06T04:00:00.0000000+00:00","version":"v","lane":"debug","pid":999}'
    $step = '{"stage":"cleanup","event":"step-start","step":"stop-writers","startedAt":"2026-12-06T03:00:01.0000000+00:00"}'
    $console = [Console]::Out
    $text = New-Object IO.StringWriter
    try {
      [Console]::SetOut($text)
      [IO.File]::WriteAllText($file, $old + "`n")
      $w = @{ pid = 1; n = 0; follow = $true; skip = (Get-InstallProgressRun); run = '' }
      Show-InstallProgress $w
      $first = $text.ToString()
      [IO.File]::WriteAllText($file, $new + "`n" + $step + "`n")
      Show-InstallProgress $w
      Show-InstallProgress $w
      $second = $text.ToString()
      [IO.File]::WriteAllText($file, $next + "`n")
      Show-InstallProgress $w
      $third = $text.ToString()
      $plain = @{ pid = 1; n = 0 }
      Show-InstallProgress $plain
      $fourth = $text.ToString()
    } finally {
      [Console]::SetOut($console)
      [IO.Directory]::Delete($InstallProgressRoot, $true)
    }
    $starts = { param($s) ([regex]::Matches($s, 'RUN STARTED')).Count }
    Yes ($first -ceq '') 'progress:follow-does-not-replay-the-record-that-was-there'
    Yes ((& $starts $second) -eq 1 -and $second -clike '*stop-writers*') ('progress:follow-shows-a-run-of-another-process (got: ' + $second + ')')
    Yes ((& $starts $third) -eq 2) 'progress:follow-starts-a-new-run-at-its-first-line'
    Yes ($fourth -ceq $third) 'progress:without-follow-the-pid-still-decides'
    Yes ((Get-Command Invoke-StageChild).Parameters.ContainsKey('FollowProgress')) 'progress:stage-child-has-follow-switch'
  }

  # The exchange compiles and runs only files of this package; each must exist in the tree, and the one-shot runner is found once.
  Case 'lifecycle:connection-exchange-inputs' {
    if (-not (Get-Command Get-FleetConnectionExchangeInputs -ErrorAction SilentlyContinue)) { throw 'Get-FleetConnectionExchangeInputs is missing' }
    $exchangeInputs = Get-FleetConnectionExchangeInputs
    foreach ($name in @('broker', 'scm', 'handshake', 'profile', 'contract', 'installer')) {
      Yes (Test-Path -LiteralPath $exchangeInputs[$name] -PathType Leaf) ('lifecycle:connection-exchange-input-present-' + $name)
    }
    $runnerTokens = $null; $runnerErrors = $null
    $installerAst = [Management.Automation.Language.Parser]::ParseFile($exchangeInputs['installer'], [ref]$runnerTokens, [ref]$runnerErrors)
    Yes (@($installerAst.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
      $n.Name -ceq 'Invoke-AsSystemOnce' }, $true)).Count -eq 1) 'lifecycle:connection-exchange-runner-found-once'
  }

  $probe = @{ denied = $true; at = [DateTimeOffset]::Parse('2026-11-29T00:00:00Z') }
  function Read-FleetConnectionJson {
    if ($probe.denied) { throw [UnauthorizedAccessException]::new('fixture probe is unreadable') }
    @{ at = $probe.at.ToString('o'); fleetTarget = @{
        archive_sha256 = $protectedContext.archiveSha256; grant_id = $protectedContext.grantId; has_other_healthy = $true
      } }
  }
  $sent = @{ delist = $null }
  $send = {
    param($request)
    if ($request.command -ceq 'delist') { $sent.delist = $request }
    $ready = $null -ne $sent.delist
    @{
      status = 'ok'; node_id = $node.nodeId; binding_generation = $node.generation; grant_id = $protectedContext.grantId
      has_other_healthy = $false; install_ready = $ready
      state = $(if ($ready) { 'delisted' } else { 'available' })
      operation_id = $(if ($ready) { $sent.delist.operation_id })
      receipt_id = '63f65562-5419-4ca8-bff0-8783ebb1b0d2'
    }
  }
  $confirmAndDrain = {
    param([string]$receipt, [bool]$consent)
    $ctx = $protectedContext.Clone()
    $ctx.ownerUac = $true
    $ctx.operationId = 'd' * 32
    $preview = & $maintenance -Phase 'preview' -Context $ctx -Send $send -Now { $probe.at }
    if (-not $preview.ok) { throw $preview.code }
    Confirm-FleetStagePreview $preview $ctx $receipt $consent $null
    $drain = & $maintenance -Phase 'before-remove' -Context $ctx -Send $send -Now { $probe.at } -Wait { throw 'UNEXPECTED_DRAIN_WAIT' }
    if (-not $drain.ok) { throw $drain.code }
    'FLEET_LIFECYCLE_COMPLETE'
  }
  $receipt = $protectedContext.grantId + '.' + $protectedContext.acceptanceSha256
  $unknown = Invoke-ReselectFixture '' -ManualReinstall -ProtectedStage $confirmAndDrain
  Yes ($unknown.elevated -eq 1 -and $unknown.uacWarning -and $unknown.receipt -ceq $receipt -and $unknown.consent -and
    $unknown['result'] -ceq 'FLEET_LIFECYCLE_COMPLETE' -and $null -ne $sent.delist -and
    $sent.delist['sole_node_agreed'] -is [bool] -and $sent.delist['sole_node_agreed']) (
    'lifecycle:manual-reinstall-unreadable-preview-collects-uac-consent (protected error: ' + $unknown['error'] + ')')

  $probe.denied = $false
  $peer = Invoke-ReselectFixture 'FLEET_LIFECYCLE_COMPLETE' -ManualReinstall
  Yes ($peer.elevated -eq 1 -and $peer.receipt -ceq $receipt -and -not $peer.consent -and -not $peer.uacWarning) (
    'lifecycle:manual-reinstall-healthy-peer-does-not-collect-zero-node-consent')
}

# Use the loaded function body with the clock supplied by the calling fixture.
function New-FleetClockFixture([string]$name) {
  $body = (Get-Command -Name $name -CommandType Function).ScriptBlock
  $reads = @($body.Ast.FindAll({ param($a)
    $a -is [Management.Automation.Language.MemberExpressionAst] -and $a.Static -and
      $a.Expression -is [Management.Automation.Language.TypeExpressionAst] -and
      $a.Expression.TypeName.FullName -ceq 'DateTimeOffset' -and
      $a.Member -is [Management.Automation.Language.StringConstantExpressionAst] -and $a.Member.Value -ceq 'UtcNow'
  }, $true))
  if ($reads.Count -ne 1) { throw "Expected one UTC clock read in $name" }
  [scriptblock]::Create($body.ToString().Replace($reads[0].Extent.Text, '$fixtureNow'))
}
Case 'self-pull: the Owner entry binds the pending decision and claims the operation once' {
  . (Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1')
  $fixtureNow = [DateTimeOffset]::Parse('2026-11-27T12:00:00Z')
  Set-Item -LiteralPath Function:Get-FleetReinstallDelivery -Value (New-FleetClockFixture 'Get-FleetReinstallDelivery')
  Set-Item -LiteralPath Function:Write-FleetReinstallClaim -Value (New-FleetClockFixture 'Write-FleetReinstallClaim')
  $FleetDeliveryRoot = Join-Path $env:TEMP ('whimwren-self-pull-' + [Guid]::NewGuid().ToString('N'))
  $FleetResidentRoot = Join-Path $FleetDeliveryRoot 'resident'
  $operator = 'S-1-5-21-1-2-3-1001'
  $operation = 'a1000000-0000-4000-8000-000000000001'
  function Put-DeliveryFixture([string]$file, $record) {
    [IO.File]::WriteAllText($file, ($record | ConvertTo-Json -Depth 8 -Compress))
  }
  try {
    [void][IO.Directory]::CreateDirectory((Join-Path $FleetResidentRoot 'upgrade'))
    [void][IO.Directory]::CreateDirectory((Join-Path $FleetDeliveryRoot 'claims'))
    $fp = @{ repository='fixture/repo'; version='g000028'; grant_id='g'; receipt_id='r'; accepted_at=$fixtureNow.ToString('o')
      request_sha256='a'*64; archive_sha256='b'*64; acceptance_sha256='c'*64 }
    $pending = @{ contract='whimwren.independent-ci.fleet-reinstall/1'; nodeId='n'; bindingId='b'; bindingGeneration=3
      upgradeOrdinal=5; installReceiptSha256='d'*64; operationId=$operation; operatorSid=$operator; targetFingerprint=$fp
      requestSha256=$fp.request_sha256; expiresAt=$fixtureNow.AddMinutes(5).ToString('o'); onDuty=$false; hasPeer=$true }
    $probe = @{ nodeId='n'; bindingId='b'; bindingGeneration=3; code=$null; at=$fixtureNow.ToString('o'); onDuty=$false; fleetTarget=$fp.Clone() }
    $probe.fleetTarget.holder_package = @{ maintenance='available' }; $probe.fleetTarget.has_other_healthy = $true
    $probe.fleetTarget.reinstall_eligible = $true
    Put-DeliveryFixture (Join-Path $FleetDeliveryRoot 'pending.json') $pending
    Put-DeliveryFixture (Join-Path $FleetDeliveryRoot 'probe.json') $probe
    Put-DeliveryFixture (Join-Path $FleetResidentRoot 'upgrade\current.json') @{ upgradeOrdinal=5; installReceiptSha256='d'*64 }
    Put-DeliveryFixture (Join-Path $FleetResidentRoot 'upgrade\status.json') @{ op=$null }
    Yes ((Get-FleetReinstallDelivery $operator $operation).operationId -ceq $operation) 'self-pull:one-bound-owner'
    Throws { Get-FleetReinstallDelivery 'S-1-5-21-1-2-3-1002' $operation } 'FLEET_REINSTALL_SUBJECT_CHANGED' 'self-pull:companion-cannot-consume-owner-handoff'
    Write-FleetReinstallClaim $operation 'PENDING_UAC' '' -Create
    $again = try { Write-FleetReinstallClaim $operation 'PENDING_UAC' '' -Create; $true } catch { $false }
    Yes (-not $again) 'self-pull:duplicate-interactive-claim-refused'
    # R5: the Broker's probe.json is not the delivery's subject: eleven minutes old, or another seal, or gone, the pending
    # delivery is what is returned; the protected stage rechecks the server as it is then.
    $probe.at = $fixtureNow.AddMinutes(-11).ToString('o')
    Put-DeliveryFixture (Join-Path $FleetDeliveryRoot 'probe.json') $probe
    Yes ((Get-FleetReinstallDelivery $operator $operation).operationId -ceq $operation) 'self-pull:broker-probe-age-is-no-refusal'
    $probe.fleetTarget.archive_sha256 = 'e'*64
    Put-DeliveryFixture (Join-Path $FleetDeliveryRoot 'probe.json') $probe
    Yes ((Get-FleetReinstallDelivery $operator $operation).operationId -ceq $operation) 'self-pull:broker-probe-target-is-no-refusal'
    [IO.File]::Delete((Join-Path $FleetDeliveryRoot 'probe.json'))
    Yes ((Get-FleetReinstallDelivery $operator $operation).operationId -ceq $operation) 'self-pull:no-broker-probe-needed'
    $probe.at = $fixtureNow.ToString('o')
    $probe.fleetTarget.archive_sha256 = $fp.archive_sha256
    $probe.fleetTarget.holder_package.maintenance = 'delisted'
    $probe.fleetTarget.reinstall_eligible = $true
    Put-DeliveryFixture (Join-Path $FleetDeliveryRoot 'probe.json') $probe
    Case 'self-pull: released handover reaches the interactive launcher' {
      Yes ((Get-FleetReinstallDelivery $operator $operation).operationId -ceq $operation) 'self-pull:released-handover-allowed'
    }
  } finally {
    [IO.Directory]::Delete($FleetDeliveryRoot, $true)
  }
}
# efe16194 T7: a hold-after-install the node's last install left (the reason of its current receipt's installed version) is stale:
# the Owner entry returns the delivery; any other pause (the Owner's, an older version's hold, an own-version hold whose receipt is not
# the current one: current.json and pending name another receipt hash) is still FLEET_REINSTALL_PAUSED.
Case 'self-pull: the Owner entry passes the node''s own hold-after-install and refuses any other pause' {
  . (Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1')
  $fixtureNow = [DateTimeOffset]::Parse('2026-12-05T01:00:00Z')
  Set-Item -LiteralPath Function:Get-FleetReinstallDelivery -Value (New-FleetClockFixture 'Get-FleetReinstallDelivery')
  $FleetDeliveryRoot = Join-Path $env:TEMP ('whimwren-install-hold-' + [Guid]::NewGuid().ToString('N'))
  $FleetResidentRoot = Join-Path $FleetDeliveryRoot 'resident'
  $operator = 'S-1-5-21-1-2-3-1001'
  $operation = 'a1000000-0000-4000-8000-000000000002'
  try {
    foreach ($d in @('upgrade', 'install', 'state')) { [void][IO.Directory]::CreateDirectory((Join-Path $FleetResidentRoot $d)) }
    $receipt = [Text.Encoding]::UTF8.GetBytes('{"installedPackage":{"version":"g000036"}}')
    [IO.File]::WriteAllBytes((Join-Path $FleetResidentRoot 'install\install-receipt.json'), $receipt)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $receiptSha = ([BitConverter]::ToString($sha.ComputeHash($receipt))).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
    $fp = @{ repository='fixture/repo'; version='g000037'; grant_id='g'; receipt_id='r'; accepted_at=$fixtureNow.ToString('o')
      request_sha256='a'*64; archive_sha256='b'*64; acceptance_sha256='c'*64 }
    $pending = @{ contract='whimwren.independent-ci.fleet-reinstall/1'; nodeId='n'; bindingId='b'; bindingGeneration=3
      upgradeOrdinal=5; installReceiptSha256=$receiptSha; operationId=$operation; operatorSid=$operator; targetFingerprint=$fp
      requestSha256=$fp.request_sha256; expiresAt=$fixtureNow.AddMinutes(5).ToString('o'); onDuty=$false; hasPeer=$false }
    $pointTo = { param([string]$hash)
      $pending.installReceiptSha256 = $hash
      [IO.File]::WriteAllText((Join-Path $FleetDeliveryRoot 'pending.json'), ($pending | ConvertTo-Json -Depth 8 -Compress))
      [IO.File]::WriteAllText((Join-Path $FleetResidentRoot 'upgrade\current.json'), ('{"upgradeOrdinal":5,"installReceiptSha256":"' + $hash + '"}')) }
    & $pointTo $receiptSha
    [IO.File]::WriteAllText((Join-Path $FleetResidentRoot 'upgrade\status.json'), '{"op":null}')
    $pausedFile = Join-Path $FleetResidentRoot 'state\PAUSED.json'
    $hold = { param([string]$reason)
      [IO.File]::WriteAllText($pausedFile, ('{"source":{"reason":"' + $reason + '","requestSha256":"' + ('f' * 64) + '"},"at":"2026-12-04T14:34:00.000Z"}')) }
    & $hold 'owner-maintenance'
    Throws { Get-FleetReinstallDelivery $operator $operation } 'FLEET_REINSTALL_PAUSED' 'install-hold:owner-pause-refused'
    & $hold 'fleet-node-reinstall-g000035-hold-after-install'
    Throws { Get-FleetReinstallDelivery $operator $operation } 'FLEET_REINSTALL_PAUSED' 'install-hold:older-hold-refused'
    & $hold 'fleet-node-reinstall-g000036-hold-after-install'
    & $pointTo ('d' * 64)
    Throws { Get-FleetReinstallDelivery $operator $operation } 'FLEET_REINSTALL_PAUSED' 'install-hold:stale-receipt-refused'
    & $pointTo $receiptSha
    $delivery = try { Get-FleetReinstallDelivery $operator $operation } catch { $_.Exception.Message }
    Yes ($null -ne $delivery -and $delivery -isnot [string] -and $delivery.operationId -ceq $operation) ('install-hold:own-hold-returns-pending (got: ' + $delivery + ')')
  } finally {
    [IO.Directory]::Delete($FleetDeliveryRoot, $true)
  }
}
# 7ff9b7b6 T1/T2 (PLAN-7ff9b7b6 2.2, 4): an expired pending.json is stale, not tampered. The Owner answers the UAC 37 minutes after
# the delivery was published (expiresAt +15 minutes): this machine's clock is T0+37, the checks before the spent record run at the
# fixture clock. The installed entry the stages dot-source is either the entry nodes run now (its Get-FleetReinstallDelivery frozen
# below, the text before 7ff9b7b6) or this tree's entry: the delivered bootstrap must not depend on which one a node has. Both run on
# the fixture clock: after each stage dot-sources the installed entry, its one clock read is the fixture's (New-FleetClockFixture); the
# frozen text names its read NOW_READ below, the entry's own spelling restored when it is written out.
$FleetFrozenEntryDelivery = @'
function Get-FleetReinstallDelivery([string]$operatorSid, [string]$operationId) {
  $pending = Read-FleetDeliveryJson (Join-Path $FleetDeliveryRoot 'pending.json') 16384
  $current = Read-FleetDeliveryJson (Join-Path $FleetResidentRoot 'upgrade\current.json')
  $now = NOW_READ
  if ($pending.contract -cne 'whimwren.independent-ci.fleet-reinstall/1' -or $pending.operatorSid -cne $operatorSid -or
      $pending.operationId -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or
      ($operationId -and $pending.operationId -cne $operationId) -or $pending.requestSha256 -cnotmatch '^[0-9a-f]{64}$' -or
      $pending.targetFingerprint.version -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._+-]*$' -or
      ([DateTimeOffset]$pending.expiresAt) -le $now -or
      $current.upgradeOrdinal -ne $pending.upgradeOrdinal -or $current.installReceiptSha256 -cne $pending.installReceiptSha256) {
    throw 'FLEET_REINSTALL_SUBJECT_CHANGED'
  }
  if ([IO.File]::Exists((Join-Path $FleetResidentRoot 'state\PAUSED.json')) -and -not (Test-FleetOwnInstallHold $FleetResidentRoot)) { throw 'FLEET_REINSTALL_PAUSED' }
  $upgrade = Read-FleetDeliveryJson (Join-Path $FleetResidentRoot 'upgrade\status.json')
  if ($upgrade.op -and $upgrade.op.state -cnotin @('SUCCEEDED','SUCCEEDED_STILL_PAUSED','REFUSED','GRANT_REJECTED',
      'GRANT_EXPIRED','CANCELLED','STALE','ROLLED_BACK_PAUSED')) { throw 'FLEET_REINSTALL_UPGRADE_IN_PROGRESS' }
  $pending
}
'@.Replace('NOW_READ', '[DateTimeOffset]::' + 'UtcNow')
# An installed entry with functions only (the real one also sets the production roots): this tree's, or with the frozen check.
function New-FleetEntryFixture([string]$path, [string]$delivery) {
  $entryFile = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1'
  $entryAst = [Management.Automation.Language.Parser]::ParseFile($entryFile, [ref]$null, [ref]$null)
  $parts = @(foreach ($s in @($entryAst.EndBlock.Statements)) {
    if ($s -is [Management.Automation.Language.FunctionDefinitionAst]) {
      if ($delivery -and $s.Name -ceq 'Get-FleetReinstallDelivery') { $delivery } else { $s.Extent.Text }
    }
  })
  [IO.File]::WriteAllText($path, ($parts -join [Environment]::NewLine))
}
Case 'delivery: a UAC answered 37 minutes after publication still installs this delivery; mismatches are named together' {
  . (Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1')
  . ([scriptblock]::Create($functions['Invoke-Elevated']))
  . ([scriptblock]::Create(($functions['Stop-Bootstrap'] -creplace '^function Stop-Bootstrap', 'function Stop-BootstrapAsShipped')))
  if ($functions.ContainsKey('Get-FleetDeliverySubject')) { . ([scriptblock]::Create($functions['Get-FleetDeliverySubject'])) }
  $t0 = [DateTimeOffset]::Parse('2026-12-11T06:00:00Z')
  $fixtureNow = $t0.AddMinutes(1)
  foreach ($name in @('Get-FleetReinstallDelivery', 'Get-FleetDeliverySubject', 'Assert-FleetReinstallLaunchPermit', 'Write-FleetReinstallClaim')) {
    if (Test-Path -LiteralPath ('Function:' + $name)) { Set-Item -LiteralPath ('Function:' + $name) -Value (New-FleetClockFixture $name) }
  }
  $FleetDeliveryRoot = Join-Path $env:TEMP ('whimwren-expiry-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($FleetDeliveryRoot)
  $FleetResidentRoot = Join-Path $FleetDeliveryRoot 'resident'
  $FleetDeliveryEntry = Join-Path $FleetDeliveryRoot 'installed-entry.ps1'
  $me = [Security.Principal.WindowsIdentity]::GetCurrent()
  $operator = $me.User.Value
  $ReinstallOperation = 'a1000000-0000-4000-8000-000000000037'
  $ArchiveSha256 = 'b' * 64; $AcceptanceSha256 = 'c' * 64
  $assets = Join-Path $FleetDeliveryRoot (('a' * 64) + '\' + $ReinstallOperation + '\assets')
  $fixtureCommandPath = Join-Path $assets 'fleet-node-g000040.bootstrap.ps1'
  $fixturePermit = Join-Path (Split-Path -Parent $assets) 'launch-permit.json'   # by name: the permit request has its own $assets
  $saved = @{ Work = (Get-Variable -Name Work -Scope Script -ValueOnly -ErrorAction SilentlyContinue)
    Self = (Get-Variable -Name Self -Scope Script -ValueOnly -ErrorAction SilentlyContinue)
    From = (Get-Variable -Name From -Scope Script -ValueOnly -ErrorAction SilentlyContinue) }
  $script:Work = $FleetDeliveryRoot; $script:Self = $fixtureCommandPath; $script:From = $assets
  $PowerShellExe = 'fixture-powershell.exe'
  $fixture = @{ stage = $null; stop = $null; runAs = 0 }
  $put = { param([string]$file, $record) [IO.File]::WriteAllText($file, ($record | ConvertTo-Json -Depth 8 -Compress)) }
  # One published delivery: expiresAt, the node's current upgrade ordinal, and whether its bootstrap changed after publication.
  $publish = { param([DateTimeOffset]$expires, [int]$upgradeOrdinal, [bool]$changedBootstrap)
    foreach ($d in @('claims', 'resident\upgrade')) { [void][IO.Directory]::CreateDirectory((Join-Path $FleetDeliveryRoot $d)) }
    foreach ($f in @([IO.Directory]::GetFiles((Join-Path $FleetDeliveryRoot 'claims')))) { [IO.File]::Delete($f) }
    [void][IO.Directory]::CreateDirectory($assets)
    foreach ($f in @('launch-permit.json', 'launch-response.json')) { [IO.File]::Delete((Join-Path (Split-Path -Parent $assets) $f)) }
    [IO.File]::WriteAllText($fixtureCommandPath, '# the delivered bootstrap')
    $fp = @{ repository='fixture/repo'; version='g000040'; grant_id='g'; receipt_id='r'; accepted_at=$t0.ToString('o')
      request_sha256=('a' * 64); archive_sha256=$ArchiveSha256; acceptance_sha256=$AcceptanceSha256 }
    & $put (Join-Path $FleetDeliveryRoot 'pending.json') @{ contract='whimwren.independent-ci.fleet-reinstall/1'; nodeId='n'; bindingId='b'
      bindingGeneration=3; upgradeOrdinal=5; installReceiptSha256=('d' * 64); operationId=$ReinstallOperation; operatorSid=$operator
      targetFingerprint=$fp; requestSha256=$fp.request_sha256; expiresAt=$expires.ToString('o'); onDuty=$false; hasPeer=$true; grantId='g'
      bootstrapSha256=(Sha256File $fixtureCommandPath) }
    if ($changedBootstrap) { [IO.File]::WriteAllText($fixtureCommandPath, '# changed after publication') }
    & $put (Join-Path $FleetResidentRoot 'upgrade\current.json') @{ upgradeOrdinal=$upgradeOrdinal; installReceiptSha256=('d' * 64) }
    & $put (Join-Path $FleetResidentRoot 'upgrade\status.json') @{ op=$null }
    Read-FleetDeliveryJson (Join-Path $FleetDeliveryRoot 'pending.json') 16384
  }
  $write = ${function:Write-FleetOperatorRecord}
  # The Broker answers the launch request at once with a permit for this delivery.
  function Write-FleetOperatorRecord([string]$file, $value, [switch]$Create) {
    & $write $file $value -Create:$Create
    if ($file.EndsWith('.launch.json')) {
      $d = $script:ReinstallPreflight
      & $write $fixturePermit @{ contract='whimwren.independent-ci.fleet-reinstall-launch/1'
        operationId=$d.operationId; nonce=$value.nonce; requestSha256=$d.requestSha256; bindingId=$d.bindingId
        bindingGeneration=$d.bindingGeneration; installReceiptSha256=$d.installReceiptSha256; hasPeer=$d.hasPeer
        expiresAt=$fixtureNow.AddSeconds(30).ToString('o') }
    }
  }
  function Test-FleetInteractiveDesktop { $true }
  function Start-Process { throw 'FIXTURE_START_PROCESS_CALLED' }
  function Read-StageResult { @{ lines=@(); last=@{ status='FLEET_LIFECYCLE_COMPLETE' } } }
  function Out-Step { }
  function Out-Result { }
  # The shipped Stop-Bootstrap writes the claim (as the debug lane does, it throws instead of exit).
  function Stop-Bootstrap($step, $code, $detail) {
    $fixture.stop = @{ step=$step; code=$code; detail=$detail }
    $hadStage = Test-Path -LiteralPath 'variable:script:Stage'
    $savedStage = $(if ($hadStage) { $script:Stage } else { $null })
    $script:Stage = 'debug-round'
    try { $null = Stop-BootstrapAsShipped $step $code $detail } catch { }
    finally { if ($hadStage) { $script:Stage = $savedStage } else { Remove-Variable -Name Stage -Scope Script } }
    throw $code
  }
  # The protected stage's delivery check (Invoke-Stage, as it ships), and the preflight's (Invoke-Bootstrap).
  $body = $functions['Invoke-Stage']
  $from = $body.IndexOf('      . (Get-FleetEntryFunctions $FleetDeliveryEntry)')
  $onFixtureClock = '. (Get-FleetEntryFunctions $FleetDeliveryEntry); Set-Item -LiteralPath Function:Get-FleetReinstallDelivery -Value (New-FleetClockFixture Get-FleetReinstallDelivery)'
  $stageCheck = [scriptblock]::Create($body.Substring($from, $body.IndexOf('      $deliveryResult = ', $from) - $from).Replace('$PSCommandPath', '$fixtureCommandPath').Replace(
    '. (Get-FleetEntryFunctions $FleetDeliveryEntry)', $onFixtureClock) + "`n" + '$delivery')
  $body = $functions['Invoke-Bootstrap']
  $from = $body.IndexOf('    . (Get-FleetEntryFunctions $FleetDeliveryEntry)')
  $preflightCheck = [scriptblock]::Create($body.Substring($from, $body.IndexOf('    $lockFile = ', $from) - $from).Replace(
    '. (Get-FleetEntryFunctions $FleetDeliveryEntry)', $onFixtureClock) + "`n" + '$delivery')
  # The Owner answers the UAC 37 minutes after publication: the protected stage starts with its delivery check at T0+37.
  function Start-ShellRunAs {
    $fixture.runAs++
    $fixtureNow = $t0.AddMinutes(37)
    $fixture.stage = try { (& $stageCheck).operationId } catch { 'threw:' + $_.Exception.Message }
    $fake = [pscustomobject]@{ ExitCode=0; Id=0 }
    $fake | Add-Member ScriptMethod WaitForExit { $true }
    $fake
  }
  # The problems a refusal carries: on the exception, or in the detail the stop wrote.
  function Get-FixtureProblems($record) {
    $named = @()
    if ($record -is [Management.Automation.ErrorRecord] -and $record.Exception.Data.Contains('problems')) { $named += @($record.Exception.Data['problems']) }
    if ($fixture.stop -and $fixture.stop.detail -is [Collections.IDictionary] -and $fixture.stop.detail.Contains('problems')) { $named += @($fixture.stop.detail['problems']) }
    $named
  }
  try {
    foreach ($entry in @('entry-nodes-run-now', 'entry-of-this-tree')) {
      New-FleetEntryFixture $FleetDeliveryEntry $(if ($entry -ceq 'entry-nodes-run-now') { $FleetFrozenEntryDelivery } else { '' })
      # T1: published at T0, permit and spent at T0+1 minute, the UAC answered at T0+37: the protected stage installs this delivery.
      $fixtureNow = $t0.AddMinutes(1)
      $script:ReinstallPreflight = & $publish $t0.AddMinutes(15) 5 $false
      $script:ReinstallClaimed = $false; $script:ReinstallFinished = $false
      $fixture.stage = $null; $fixture.stop = $null; $fixture.runAs = 0
      $answer = $null; $err = ''
      try { $answer = Invoke-Elevated 'install' @() 1 } catch { $err = $_.Exception.Message }
      Yes ($fixture.runAs -eq 1 -and $fixture.stage -ceq $ReinstallOperation -and $answer -and -not $answer.declined) (
        "delivery:${entry}: uac-answered-after-37-minutes-installs (stage: $($fixture.stage); error: $err)")
      # T2, after the spent record: expiry is no check, a changed upgrade ordinal and a changed bootstrap are both named.
      $null = & $publish $t0.AddMinutes(15) 6 $true
      $caught = $null
      try { $null = & $stageCheck } catch { $caught = $_ }
      $named = @(Get-FixtureProblems $caught)
      Yes ($null -ne $caught -and $caught.Exception.Message -ceq 'FLEET_REINSTALL_SUBJECT_CHANGED' -and $named -ccontains 'upgradeOrdinal' -and
        $named -ccontains 'bootstrapSha256' -and $named -cnotcontains 'expiresAt') (
        "delivery:${entry}: after-spent-names-every-subject-change (got: $(if ($caught) { $caught.Exception.Message }) [$($named -join ',')])")
      # T2, before the spent record (the preflight): expired, another upgrade ordinal and a changed bootstrap together: all three named.
      $fixtureNow = $t0.AddMinutes(16)
      $null = & $publish $t0.AddMinutes(15) 6 $true
      $fixture.stop = $null; $caught = $null
      try { $null = & $preflightCheck } catch { $caught = $_ }
      $named = @(Get-FixtureProblems $caught)
      Yes ($null -ne $caught -and $caught.Exception.Message -ceq 'FLEET_REINSTALL_SUBJECT_CHANGED' -and $named -ccontains 'expiresAt' -and
        $named -ccontains 'upgradeOrdinal' -and $named -ccontains 'bootstrapSha256') (
        "delivery:${entry}: preflight-names-all-three (got: $(if ($caught) { $caught.Exception.Message }) [$($named -join ',')])")
      # T2, before the spent record (the recheck before RunAs): expiry alone is DELIVERY_EXPIRED, retried, and no RunAs.
      $fixtureNow = $t0.AddMinutes(16)
      $script:ReinstallPreflight = & $publish $t0.AddMinutes(15) 5 $false
      $script:ReinstallClaimed = $false
      $fixture.stage = $null; $fixture.stop = $null; $fixture.runAs = 0
      $err = ''
      try { $null = Invoke-Elevated 'install' @() 1 } catch { $err = $_.Exception.Message }
      $state = $null
      try { $state = Read-FleetDeliveryJson (Join-Path $FleetDeliveryRoot ('claims\' + $ReinstallOperation + '.json')) 4096 } catch { }
      Yes ($fixture.runAs -eq 0 -and $err -ceq 'FLEET_REINSTALL_DELIVERY_EXPIRED' -and $null -ne $state -and $state.phase -ceq 'RETRY_PREFLIGHT' -and
        $state.code -ceq 'FLEET_REINSTALL_DELIVERY_EXPIRED') (
        "delivery:${entry}: expiry-before-runas-is-retried (got: $err; claim $(if ($state) { $state.phase + '/' + $state.code }); RunAs $($fixture.runAs))")
    }
    # T2 (2.2 B), this tree's entry: expiry alone has its own code; expired and another upgrade ordinal are named together.
    $fixtureNow = $t0.AddMinutes(16)
    $null = & $publish $t0.AddMinutes(15) 5 $false
    Throws { Get-FleetReinstallDelivery $operator $ReinstallOperation } 'FLEET_REINSTALL_DELIVERY_EXPIRED' 'delivery:entry-expiry-has-its-own-code'
    $null = & $publish $t0.AddMinutes(15) 6 $false
    $caught = $null
    try { $null = Get-FleetReinstallDelivery $operator $ReinstallOperation } catch { $caught = $_ }
    $named = @(if ($caught -and $caught.Exception.Data.Contains('problems')) { $caught.Exception.Data['problems'] })
    Yes ($null -ne $caught -and $caught.Exception.Message -ceq 'FLEET_REINSTALL_SUBJECT_CHANGED' -and $named -ccontains 'expiresAt' -and $named -ccontains 'upgradeOrdinal') (
      "delivery:entry-names-every-mismatch (got: $(if ($caught) { $caught.Exception.Message }) [$($named -join ',')])")
    $fixtureNow = $t0.AddMinutes(1)
    $null = & $publish $t0.AddMinutes(15) 5 $false
    Yes ((Get-FleetReinstallDelivery $operator $ReinstallOperation).operationId -ceq $ReinstallOperation) 'delivery:entry-live-delivery-passes'
    # A record that still has the old keys (current.json 'generation', pending.json 'installGeneration') and no upgradeOrdinal is no longer read: the entry names 'upgradeOrdinal'.
    $pendingFile = Join-Path $FleetDeliveryRoot 'pending.json'; $currentFile = Join-Path $FleetResidentRoot 'upgrade\current.json'
    $p0 = [IO.File]::ReadAllText($pendingFile) | ConvertFrom-Json; $c0 = [IO.File]::ReadAllText($currentFile) | ConvertFrom-Json
    $p0.PSObject.Properties.Remove('upgradeOrdinal'); $p0 | Add-Member -NotePropertyName installGeneration -NotePropertyValue 5
    $c0.PSObject.Properties.Remove('upgradeOrdinal'); $c0 | Add-Member -NotePropertyName generation -NotePropertyValue 5
    & $put $pendingFile $p0; & $put $currentFile $c0
    $caught = $null
    try { $null = Get-FleetReinstallDelivery $operator $ReinstallOperation } catch { $caught = $_ }
    $named = @(if ($caught -and $caught.Exception.Data.Contains('problems')) { $caught.Exception.Data['problems'] })
    Yes ($null -ne $caught -and $caught.Exception.Message -ceq 'FLEET_REINSTALL_SUBJECT_CHANGED' -and $named -ccontains 'upgradeOrdinal') (
      "delivery:entry-refuses-old-install-keys (got: $(if ($caught) { $caught.Exception.Message }) [$($named -join ',')])")
  } finally {
    $script:Work = $saved.Work; $script:Self = $saved.Self; $script:From = $saved.From
    $script:ReinstallPreflight = $null; $script:ReinstallClaimed = $false; $script:ReinstallFinished = $false
    if ([IO.Directory]::Exists($FleetDeliveryRoot)) { [IO.Directory]::Delete($FleetDeliveryRoot, $true) }
  }
}
# 1942c168: the preview recheck's own delivery read (the `$latest =` before the maintenance preview) stops like the first read: a refusal
# of Get-FleetDeliverySubject (its code, the problems it names) reaches Stop-Bootstrap instead of escaping as a bare exception.
Case 'preview-recheck: a refused delivery recheck stops with the code and the problems it names' {
  $recheckAst = [Management.Automation.Language.Parser]::ParseInput($functions['Invoke-Bootstrap'], [ref]$null, [ref]$null)
  $recheck = $recheckAst.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$latest' -and
    $n.Right.Extent.Text -match 'Get-FleetDeliverySubject' }, $true)
  Yes ($null -ne $recheck) 'preview-recheck:assignment-found'
  if ($recheck) {
    $seen = @{ stops = 0; stage = $null; code = $null; problems = $null }
    function Get-FleetDeliverySubject { $e = [InvalidOperationException]::new('FLEET_REINSTALL_DELIVERY_EXPIRED'); $e.Data['problems'] = @('expiresAt'); throw $e }
    function Stop-Bootstrap($stage, $code, $detail) { $seen.stops++; $seen.stage = $stage; $seen.code = $code; $seen.problems = $detail.problems }
    $operator = 'S-1-5-21-1-2-3-1001'; $ReinstallOperation = '00000000-0000-4000-8000-000000000001'
    $thrown = ''
    try { & ([scriptblock]::Create($recheck.Extent.Text)) } catch { $thrown = $_.Exception.Message }
    Yes ($thrown -ceq '' -and $seen.stops -eq 1 -and $seen.code -ceq 'FLEET_REINSTALL_DELIVERY_EXPIRED' -and @($seen.problems) -ccontains 'expiresAt') (
      "preview-recheck:stops-with-code-and-problems (threw: $thrown; stops $($seen.stops); code $($seen.code))")
  }
}
Case 'self-pull: stale reinstall resume excuses the task its own stop-writers disabled' {
  $body = $functions['Invoke-Stage']
  $at = $body.IndexOf('$entryEvidence = Get-FleetReinstallEntryEvidence')
  Yes ($at -ge 0 -and $body.IndexOf('Assert-FleetReinstallEntry $entryEvidence.operatorSid $entryEvidence.entrySha256 -AllowDisabledTask', $at) -gt $at) 'self-pull:stale-resume-allows-disabled-task'
}
Case 'self-pull: live one-shot launch gate' {
  $launch = $functions['Invoke-Elevated']
  $gate = $launch.IndexOf('Assert-FleetReinstallLaunchPermit')
  $start = $launch.IndexOf('Start-ShellRunAs $PowerShellExe')
  Yes ($gate -ge 0 -and $gate -lt $start) 'self-pull:runas-requires-live-broker-permit'
}
Case 'self-pull: manual reinstall of an enrolled node stops before UAC' {
  $body = $functions['Invoke-Bootstrap']
  $start = $body.IndexOf('  $facts = Get-FleetInventory')
  $end = $body.IndexOf('  # The protected stage can use', $start)
  $routeBody = [scriptblock]::Create($body.Substring($start, $end - $start))
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  . ([scriptblock]::Create($functions['Get-FleetManualReinstallRecovery']))
  $fixture = @{ enrolled = $true; present = $true; checked = 0 }
  function Get-FleetInventory { @{ complete = $true; residue = @(if ($fixture.present) { 'directory:resident' }) } }
  function Test-FleetProgressHint { $false }
  function Invoke-NonElevated { @{ exit = 0; last = @{ status = 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL' } } }
  function Get-FleetReinstallEntryEvidence { if ($fixture.enrolled) { @{ entrySha256 = 'a' * 64; operatorSid = $operator } } }
  function Assert-FleetLocalPath { throw 'NO_HOST_PROBE' }
  function Assert-FleetDeliveryTrust {}
  function New-FleetContext { $context }
  function Out-Step {}
  function Stop-Bootstrap($step, $code) { throw $code }
  $Action = 'Install'; $DebugRound = $false; $Reset = $false; $delivery = $null
  $operator = 'S-1-5-21-1-2-3-1001'
  $nodeExe = @('fixture-node.exe'); $install = $file; $tar = $file
  $acceptance = $file; $archiveSha = 'b' * 64; $childEnv = @{}
  $context = @{ machine = 'FIXTURE'; operatorSid = $operator; action = $Action; archiveSha256 = $archiveSha; acceptanceSha256 = 'c' * 64 }
  $x = Join-Path $env:TEMP ('whimwren-manual-route-' + [Guid]::NewGuid().ToString('N'))
  $FleetResources.journalRoot = $x
  $Resident = 'fixture'
  $entry = Join-Path $x 'fixture\windows\fleet-reinstall-interactive.ps1'
  $saved = Get-Variable -Name Work -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  try {
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $entry))
    [IO.File]::WriteAllText($entry, 'function Assert-FleetReinstallEntry { $fixture.checked++ }')
    $script:Work = $x
    Throws { . $routeBody } 'FLEET_REINSTALL_BROKER_REQUIRED' 'self-pull:enrolled-manual-reinstall-does-not-reach-elevation-or-delist'
    Yes ($fixture.checked -eq 1) 'self-pull:manual-routing-uses-entry-readback'
    $fixture.enrolled = $false
    . $routeBody
    Yes ($mode -ceq 'Reinstall' -and -not $recovery) 'self-pull:legacy-first-enrollment'
    $fixture.present = $false
    . $routeBody
    Yes ($mode -ceq 'Fresh' -and -not $recovery) 'self-pull:fresh-still-enters-install'

    $fixture.enrolled = $true
    function Assert-FleetLocalPath([string]$path) { if ($path -cne (Join-Path $x 'operation.json')) { throw 'NO_HOST_PROBE' } }
    $progress = New-FleetProgress $context 'Reinstall'
    [IO.File]::WriteAllText((Join-Path $x 'operation.json'), ($progress | ConvertTo-Json -Compress))
    # The real journal parser must see the same package and operator. The
    # stage's mutex is deliberately not sampled by this isolated fixture.
    Yes ((Get-FleetManualReinstallRecovery $context $entry) -ceq $progress.operationId) 'self-pull:exact-journal-allows-recovery'
    # d81efffe: a different seal's journal of this machine's and operator's reinstall is stale, not tampering (the DESK shape:
    # the previous package's journal, the new package's -From), so it is taken over before UAC like any other unfinished step.
    $context.acceptanceSha256 = 'd' * 64
    $taken = try { Get-FleetManualReinstallRecovery $context $entry } catch { 'threw: ' + $_.Exception.Message }
    Yes ($taken -ceq $progress.operationId) ('self-pull:another-seal-intent-journal-is-taken-over (got: ' + $taken + ')')
    $context.acceptanceSha256 = 'c' * 64

    # d81efffe: a delisted node's manual -From with a new package, over the journal the previous package's reinstall left past
    # cleanup (the 12-07 field shapes of DESK and TURING), is stale, not tampering: it is taken over before UAC, as the elevated
    # stage takes it over, instead of FLEET_REINSTALL_BROKER_REQUIRED.
    $oldContext = @{ machine = 'FIXTURE'; operatorSid = $operator; action = 'Install'; archiveSha256 = 'e' * 64; acceptanceSha256 = 'f' * 64 }
    $writeStale = { param([string]$maintenance, [int]$generation, [Collections.IDictionary]$change)
      $old = New-FleetProgress $oldContext 'Reinstall'
      $old.step = 'install'
      $old.maintenanceOperationId = $maintenance
      $old.previewReceipt = '4871549a-8596-4b4c-b6d7-0988c9d0139e.' + ('f' * 64)
      $old.bindingId = '7a3b41b3-ce59-401a-9ddd-82d675859197'
      $old.bindingGeneration = $generation
      $old.drainReceiptId = 'ac1bcc7c-db59-40b1-9b78-42f826c3da65'
      if ($change) { foreach ($k in @($change.Keys)) { $old[$k] = $change[$k] } }
      [IO.File]::WriteAllText((Join-Path $x 'operation.json'), ($old | ConvertTo-Json -Compress))
      $old
    }
    $tryRecovery = { try { Get-FleetManualReinstallRecovery $context $entry } catch { 'threw: ' + $_.Exception.Message } }
    foreach ($shape in @(@{ node = 'DESK'; maintenance = '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7'; generation = 2 },
        @{ node = 'TURING'; maintenance = 'ce15a361-1941-4dd5-aea3-310e626c364d'; generation = 3 })) {
      $stale = & $writeStale $shape.maintenance $shape.generation $null
      $taken = & $tryRecovery
      Yes ($taken -ceq $stale.operationId) ('self-pull:stale-reinstall-past-cleanup-is-taken-over ' + $shape.node + ' (got: ' + $taken + ')')

      function Test-FleetProgressHint { $true }
      $fixture.present = $true
      $mode = $null; $recovery = $null
      $routed = try { . $routeBody; 'ok' } catch { 'threw: ' + $_.Exception.Message }
      Yes ($routed -ceq 'ok' -and $mode -ceq 'Probe' -and $recovery -ceq $stale.operationId) (
        'self-pull:manual-route-reaches-uac-with-stale-journal ' + $shape.node + ' (got: ' + $routed + ', ' + $mode + ', ' + $recovery + ')')
      function Test-FleetProgressHint { $false }

      $next = try { Read-FleetProgress (Join-Path $x 'operation.json') $context -ArchiveStaleFresh -RetargetReinstall } catch { $null }
      Yes ($null -ne $next -and $next.operationId -ceq $stale.operationId -and $next.step -ceq 'intent' -and
        $next.maintenanceOperationId -cmatch '^[0-9a-f-]{36}$' -and $next.maintenanceOperationId -cne $shape.maintenance -and
        -not (Get-Key $next 'drainReceiptId') -and -not (Get-Key $next 'bindingId')) ('self-pull:elevated-takeover-agrees-with-route ' + $shape.node)
    }
    foreach ($step in @('intent','cleanup','verify','return')) {
      $stale = & $writeStale '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7' 2 @{ step = $step }
      $taken = & $tryRecovery
      Yes ($taken -ceq $stale.operationId) ('self-pull:stale-reinstall-journal-is-taken-over step=' + $step + ' (got: ' + $taken + ')')
    }
    # d81efffe: the same intent journal, routed: with the hint on and the node present, the manual -From route takes it over and
    # reaches UAC instead of FLEET_REINSTALL_BROKER_REQUIRED, as the elevated stage takes it over.
    function Test-FleetProgressHint { $true }
    $fixture.present = $true
    $stale = & $writeStale '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7' 2 @{ step = 'intent' }
    $mode = $null; $recovery = $null
    $routed = try { . $routeBody; 'ok' } catch { 'threw: ' + $_.Exception.Message }
    Yes ($routed -ceq 'ok' -and $mode -ceq 'Probe' -and $recovery -ceq $stale.operationId) (
      'self-pull:stale-intent-journal-route-reaches-uac (got: ' + $routed + ', ' + $mode + ', ' + $recovery + ')')
    function Test-FleetProgressHint { $false }
    # Still refused: a finished one, another machine's or another real operator's, and an unfinished stale-reinstall lane's
    # (that lane finishes it).
    $null = & $writeStale '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7' 2 @{ step = 'complete' }
    Throws { Get-FleetManualReinstallRecovery $context $entry } 'FLEET_REINSTALL_BROKER_REQUIRED' 'self-pull:stale-complete-still-needs-broker'
    $null = & $writeStale '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7' 2 @{ recoveryApprovalSha256 = 'a' * 64 }
    Throws { Get-FleetManualReinstallRecovery $context $entry } 'FLEET_STALE_REINSTALL_APPROVAL_REQUIRED' 'self-pull:stale-lane-journal-needs-its-approval'
    $null = & $writeStale '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7' 2 @{ operatorSid = 'S-1-5-21-1-2-3-1002' }
    Throws { Get-FleetManualReinstallRecovery $context $entry } 'FLEET_REINSTALL_BROKER_REQUIRED' 'self-pull:stale-other-operator-still-needs-broker'
    $null = & $writeStale '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7' 2 @{ machine = 'OTHER' }
    Throws { Get-FleetManualReinstallRecovery $context $entry } 'FLEET_REINSTALL_BROKER_REQUIRED' 'self-pull:stale-other-machine-still-needs-broker'
    $null = & $writeStale '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7' 2 @{ debugBaseSha256 = 'd' * 64 }
    Throws { Get-FleetManualReinstallRecovery $context $entry } 'FLEET_REINSTALL_BROKER_REQUIRED' 'self-pull:stale-debug-journal-still-needs-broker'
    # A top-level array around a takeover-eligible journal is refused, not unrolled into that journal.
    $null = & $writeStale '7be68a2a-cb7e-46bd-8b22-15bdb0f732a7' 2 $null
    $journalFile = Join-Path $x 'operation.json'
    [IO.File]::WriteAllText($journalFile, '[' + [IO.File]::ReadAllText($journalFile) + ']')
    Throws { Read-FleetProgressRecord $journalFile } 'FLEET_PROGRESS_REFUSED' 'self-pull:top-level-array-journal-refused'
    Throws { Get-FleetManualReinstallRecovery $context $entry } 'FLEET_REINSTALL_BROKER_REQUIRED' 'self-pull:top-level-array-journal-still-needs-broker'
  } finally {
    $script:Work = $saved
    [IO.Directory]::Delete($x, $true)
  }
}

Case 'self-pull: the installed entry readback rejects task and script drift' {
  . (Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1')
  $operator = 'S-1-5-21-1-2-3-1001'
  $FleetDeliveryRoot = Join-Path $env:TEMP ('whimwren-task-readback-' + [Guid]::NewGuid().ToString('N'))
  function New-TaskCollection($values) {
    $collection = [pscustomobject]@{ Count = $values.Count; Values = $values }
    $collection | Add-Member ScriptMethod Item { param($index) $this.Values[$index - 1] } -PassThru
  }
  $principal = [pscustomobject]@{ UserId = $operator; RunLevel = 0; LogonType = 3 }
  $action = [pscustomobject]@{ Path = $FleetReinstallExecutable; Arguments = $FleetReinstallArguments }
  $task = [pscustomobject]@{ Enabled = $true; Sddl = Get-FleetReinstallTaskSddl $operator; Definition = @{
    Principal = $principal; Settings = @{ MultipleInstances = 2 }; Actions = New-TaskCollection @($action)
    Triggers = New-TaskCollection @(@{ Type=9; Enabled=$true }, @{ Type=11; StateChange=8; Enabled=$true },
      @{ Type=1; Enabled=$true; Repetition=@{Interval='PT1M'} })
  } }
  $task | Add-Member ScriptMethod GetSecurityDescriptor { $this.Sddl }
  function Get-FleetReinstallScheduledTask { $task }
  function Get-Acl([string]$LiteralPath) {
    if ($LiteralPath -ceq $entryFixturePath) {
      $acl = [Security.AccessControl.FileSecurity]::new()
      $acl.SetSecurityDescriptorSddlForm("O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;$operator)")
    } else {
      $acl = [Security.AccessControl.DirectorySecurity]::new()
      $acl.SetSecurityDescriptorSddlForm((Get-FleetDeliveryAcl $operator ($LiteralPath -ceq (Join-Path $FleetDeliveryRoot 'claims'))))
    }
    $acl
  }
  try {
    [void][IO.Directory]::CreateDirectory((Join-Path $FleetDeliveryRoot 'claims'))
    $entryFixturePath = Join-Path $FleetDeliveryRoot 'interactive.ps1'
    [IO.File]::WriteAllText($entryFixturePath, '# fixture')
    $expected = Sha256File $entryFixturePath
    Assert-FleetReinstallEntry $operator $expected
    $saved = $task; $task = $null
    Throws { Assert-FleetReinstallEntry $operator $expected } 'FLEET_REINSTALL_TASK_READBACK_MISMATCH' 'self-pull:missing-task'
    $task = $saved
    $task.Enabled = $false
    Throws { Assert-FleetReinstallEntry $operator $expected } 'FLEET_REINSTALL_TASK_READBACK_MISMATCH' 'self-pull:disabled-task'
    # A stale reinstall resumes after its own stop-writers step disabled this task: that is old state, not tampering. Only the
    # disabled flag is excused, every other field is still read back.
    Assert-FleetReinstallEntry $operator $expected -AllowDisabledTask
    $principal.UserId = 'S-1-5-21-1-2-3-1002'
    Throws { Assert-FleetReinstallEntry $operator $expected -AllowDisabledTask } 'FLEET_REINSTALL_TASK_READBACK_MISMATCH' 'self-pull:disabled-excused-still-checks-sid'
    $principal.UserId = $operator
    $task.Enabled = $true
    $principal.UserId = 'S-1-5-21-1-2-3-1002'
    Throws { Assert-FleetReinstallEntry $operator $expected } 'FLEET_REINSTALL_TASK_READBACK_MISMATCH' 'self-pull:wrong-task-sid'
    $principal.UserId = $operator
    $principal.RunLevel = 1
    Throws { Assert-FleetReinstallEntry $operator $expected } 'FLEET_REINSTALL_TASK_READBACK_MISMATCH' 'self-pull:elevated-task'
    $principal.RunLevel = 0
    $action.Arguments += ' -Other'
    Throws { Assert-FleetReinstallEntry $operator $expected } 'FLEET_REINSTALL_TASK_READBACK_MISMATCH' 'self-pull:changed-task-action'
    $action.Arguments = $FleetReinstallArguments
    $task.Sddl = 'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)'
    Throws { Assert-FleetReinstallEntry $operator $expected } 'FLEET_REINSTALL_TASK_READBACK_MISMATCH' 'self-pull:changed-task-acl'
    $task.Sddl = Get-FleetReinstallTaskSddl $operator
    [IO.File]::WriteAllText($entryFixturePath, '# changed')
    Throws { Assert-FleetReinstallEntry $operator $expected } 'FLEET_REINSTALL_ENTRY_CHANGED' 'self-pull:changed-entry-bytes'
  } finally { [IO.Directory]::Delete($FleetDeliveryRoot, $true) }
}
# T2 (PLAN-6570f9a0 2.3): the stand-in is Start-ShellRunAs and a decline is the Win32Exception it really throws (T1); a decline
# ends as UAC_DECLINED through the shipped Stop-Bootstrap, so the claim is FAILED/UAC_DECLINED, never left at PENDING_UAC.
Case 'self-pull: only attempts that reached RunAs consume the launch' {
  . (Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1')
  . ([scriptblock]::Create($functions['Invoke-Elevated']))
  # Missing (before the fix), each call below names it in its failure.
  if ($functions.ContainsKey('Invoke-HostElevation')) { . ([scriptblock]::Create($functions['Invoke-HostElevation'])) }
  . ([scriptblock]::Create(($functions['Stop-Bootstrap'] -creplace '^function Stop-Bootstrap', 'function Stop-BootstrapAsShipped')))
  Set-Item -LiteralPath Function:Assert-FleetReinstallLaunchPermit -Value (New-FleetClockFixture 'Assert-FleetReinstallLaunchPermit')
  Set-Item -LiteralPath Function:Test-FleetPreflightDue -Value (New-FleetClockFixture 'Test-FleetPreflightDue')
  $write = ${function:Write-FleetOperatorRecord}
  $savedWork = Get-Variable -Name Work -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  $savedSelf = Get-Variable -Name Self -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  $FleetDeliveryRoot = Join-Path $env:TEMP ('launch-retry-' + [Guid]::NewGuid().ToString('N'))
  $script:Work = $FleetDeliveryRoot; $script:Self = Join-Path $FleetDeliveryRoot 'bootstrap.ps1'
  $PowerShellExe = 'fixture-powershell.exe'
  function Write-FleetOperatorRecord([string]$file, $value, [switch]$Create) {
    & $write $file $value -Create:$Create
    if ($file.EndsWith('.launch.json')) {
      $fixture.issued++
      & $write $permit @{ contract='whimwren.independent-ci.fleet-reinstall-launch/1'; operationId=$ReinstallOperation; nonce=$value.nonce
        requestSha256=$delivery.requestSha256; bindingId=$delivery.bindingId; bindingGeneration=$delivery.bindingGeneration
        installReceiptSha256=$delivery.installReceiptSha256; hasPeer=$delivery.hasPeer; expiresAt=$fixture.now.AddSeconds(5).ToString('o') }
    }
    if ($file -ceq $spent -and $fixture.fault -ceq 'expired') { $fixture.now = $fixture.now.AddSeconds(6) }
  }
  function Test-FleetInteractiveDesktop { $fixture.fault -cne 'locked' }
  function Get-FleetDeliverySubject { $fixture.rechecks++; $delivery }   # 7ff9b7b6: the bootstrap's own delivery check
  function Start-ShellRunAs {
    $fixture.runAs++
    if ($fixture.fault -ceq 'cancelled') { throw [ComponentModel.Win32Exception]::new(1223) }
    if ($fixture.fault -ceq 'unknown') { throw 'FIXTURE_RUNAS_RESULT_UNKNOWN' }
    $fixture.delist++
    $fake = [pscustomobject]@{ ExitCode=0 }
    $fake | Add-Member ScriptMethod WaitForExit { $true }
    $fake
  }
  # Never a real elevation from this test.
  function Start-Process { throw 'FIXTURE_START_PROCESS_CALLED' }
  function Read-StageResult { @{ lines=@(); last=@{ status='FLEET_LIFECYCLE_COMPLETE' } } }
  # A decline runs the shipped Stop-Bootstrap (as the debug lane does, it throws instead of exit) so its claim write is the real one.
  function Stop-Bootstrap($step, $code, $detail) {
    if ($fixture.fault -ceq 'cancelled') {
      $hadStage = Test-Path -LiteralPath 'variable:script:Stage'
      $savedStage = $(if ($hadStage) { $script:Stage } else { $null })
      $script:Stage = 'debug-round'
      try { $null = Stop-BootstrapAsShipped $step $code $detail } catch { }
      finally { if ($hadStage) { $script:Stage = $savedStage } else { Remove-Variable -Name Stage -Scope Script } }
    }
    throw $code
  }
  try {
    [void][IO.Directory]::CreateDirectory((Join-Path $FleetDeliveryRoot 'claims'))
    foreach ($fault in @('locked','expired','cancelled','unknown')) {
      $ReinstallOperation = [Guid]::NewGuid().ToString('D')
      $delivery = @{ operationId=$ReinstallOperation; operatorSid='fixture'; requestSha256=('a'*64); bindingId='fixture-binding'
        bindingGeneration=3; installReceiptSha256=('b'*64); hasPeer=$true }
      $assets = Get-FleetReinstallAssetDirectory $delivery
      [void][IO.Directory]::CreateDirectory($assets)
      $permit = Join-Path (Split-Path -Parent $assets) 'launch-permit.json'
      $claim = Join-Path $FleetDeliveryRoot ('claims\' + $ReinstallOperation + '.json')
      $spent = Join-Path $FleetDeliveryRoot ('claims\' + $ReinstallOperation + '.spent.json')
      $script:ReinstallPreflight = $delivery; $script:ReinstallClaimed = $false; $script:ReinstallFinished = $false
      $fixture = @{ fault=$fault; now=[DateTimeOffset]::Parse('2026-11-27T12:00:00Z'); runAs=0; delist=0; issued=0; rechecks=0 }
      # Pass the frozen clock at the real gate, including after the spent write.
      $assert = ${function:Assert-FleetReinstallLaunchPermit}
      function Assert-FleetReinstallLaunchPermit($d, $r) { & $assert $d $r $fixture.now }
      $first = ''; $answer = $null
      # A decline goes through the host stage's call (Invoke-HostElevation), as Invoke-Bootstrap makes it.
      try { $answer = $(if ($fault -ceq 'cancelled') { Invoke-HostElevation '' @() 1 @() } else { Invoke-Elevated 'install' @() 1 }) } catch { $first = $_.Exception.Message }
      if ($fault -cin @('locked','expired')) {
        Yes ($fixture.runAs -eq 0 -and $fixture.delist -eq 0) ("self-pull:${fault}: first attempt RunAs=$($fixture.runAs) delist=$($fixture.delist) error=$first")
        & $write $claim (Get-FleetPreflightState $ReinstallOperation $first $fixture.now)
        $fixture.now = $fixture.now.AddMinutes(1)
        $fixtureNow = $fixture.now
        $fixture.fault = ''; $retry = ''; $retryAnswer = $null
        if (Test-FleetPreflightDue $ReinstallOperation) {
          try { $retryAnswer = Invoke-Elevated 'install' @() 1 } catch { $retry = $_.Exception.Message }
        } else { $retry = 'PREFLIGHT_NOT_DUE' }
        Yes ($retryAnswer -and $fixture.issued -eq 2 -and $fixture.runAs -eq 1 -and $fixture.delist -eq 1 -and $fixture.rechecks -ge 1) (
          "self-pull:${fault}: retry permits=$($fixture.issued) RunAs=$($fixture.runAs) delist=$($fixture.delist) error=$retry")
      } else {
        $fixtureNow = $fixture.now.AddMinutes(1)
        Yes ($fixture.runAs -eq 1 -and $fixture.delist -eq 0 -and -not (Test-FleetPreflightDue $ReinstallOperation) -and
          $(if ($fault -ceq 'cancelled') { $first -ceq 'UAC_DECLINED' } else { $first -ceq 'FIXTURE_RUNAS_RESULT_UNKNOWN' })) ("self-pull:${fault}: launch remains consumed (got: $first)")
        $claimBase = Join-Path $FleetDeliveryRoot ('claims\' + $ReinstallOperation)
        if ($fault -ceq 'cancelled') {
          $state = $null
          try { $state = Read-FleetDeliveryJson ($claimBase + '.json') 4096 } catch { }
          Yes ($null -ne $state -and $state.phase -ceq 'FAILED' -and $state.code -ceq 'UAC_DECLINED') (
            "self-pull:${fault}: the claim ends FAILED/UAC_DECLINED (got: $(if ($state) { $state.phase + '/' + $state.code }))")
          $declined = $null
          try { $declined = Read-FleetDeliveryJson ($claimBase + '.declined.json') 4096 } catch { }
          $spent = Read-FleetDeliveryJson ($claimBase + '.spent.json') 4096
          Yes ($null -ne $declined -and $declined.operationId -ceq $ReinstallOperation -and $declined.nonce -ceq $spent.nonce -and
            [int]$declined.sessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId) ("self-pull:${fault}: declined marker names this launch")
          Yes ([IO.File]::Exists($claimBase + '.launched.json')) ("self-pull:${fault}: declined launch still records launched")
        } else {
          Yes (-not [IO.File]::Exists($claimBase + '.declined.json')) ("self-pull:${fault}: unknown interruption is no decline")
        }
      }
      Set-Item -LiteralPath Function:Assert-FleetReinstallLaunchPermit -Value $assert
    }
  } finally {
    $script:Work = $savedWork; $script:Self = $savedSelf
    $script:ReinstallPreflight = $null; $script:ReinstallClaimed = $false; $script:ReinstallFinished = $false
    [IO.Directory]::Delete($FleetDeliveryRoot, $true)
  }
}
# T3 (PLAN-6570f9a0 2.2 change two, 2.3): entry B, a normal window (no Broker operation). A declined or expired prompt (Win32 1223
# either way) prints a waiting line and waits in this window for the owner to leave and come back, by the rule Update-FleetOwnerReturn
# uses (Get-FleetOwnerReturnState, taken from the entry script as the package ships it and loaded the way bootstrap loads it), then runs
# the same command once more. An owner who stays (input all along, never locked) is not asked again; a desktop locked before the first
# prompt counts as away, so nothing is asked before the owner is back.
Case 'uac: a normal window waits for the owner to leave and come back, then runs the same command again' {
  foreach ($name in @('Invoke-Elevated', 'Invoke-HostElevation', 'Get-BootstrapRerunArguments')) {
    if (-not $functions.ContainsKey($name)) { throw ($name + ' missing') }
    . ([scriptblock]::Create($functions[$name]))
  }
  $entryFile = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1'
  $entryAst = [Management.Automation.Language.Parser]::ParseFile($entryFile, [ref]$null, [ref]$null)
  $rule = $entryAst.Find({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -ceq 'Get-FleetOwnerReturnState' }, $true)
  if ($null -eq $rule) { throw 'Get-FleetOwnerReturnState missing from the entry script' }
  $update = $entryAst.Find({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -ceq 'Update-FleetOwnerReturn' }, $true)
  Yes ($update.Extent.Text -cmatch 'Get-FleetOwnerReturnState' -and $update.Extent.Text -cnotmatch '-le \[DateTimeOffset\]') 'uac:entry-a-uses-the-one-rule'
  $tmpEntry = Join-Path $env:TEMP ('owner-return-entry-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($tmpEntry)
  $entry = Join-Path $tmpEntry 'fleet-reinstall-interactive.ps1'
  # The shipped rule; the desktop and the last input are this fixture's.
  [IO.File]::WriteAllText($entry, $rule.Extent.Text + "`r`nfunction Test-FleetInteractiveDesktop { `$fixture.interactive }`r`n" +
    "function Get-FleetLastInputAt { & `$fixture.input }`r`n")
  $savedWork = Get-Variable -Name Work -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  $savedSelf = Get-Variable -Name Self -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  $script:Work = $tmpEntry; $script:Self = Join-Path $tmpEntry 'bootstrap.ps1'
  $script:BootstrapBound = @{}   # a run from the command line (no parameters)
  $script:ReinstallPreflight = $null; $script:ReinstallClaimed = $false
  $PowerShellExe = 'fixture-powershell.exe'
  function Start-ShellRunAs {
    $fixture.runAs++
    if ($fixture.runAs -eq 1 -and $fixture.declineFirst) { throw [ComponentModel.Win32Exception]::new(1223) }
    $fake = [pscustomobject]@{ ExitCode = 0; Id = 0 }
    $fake | Add-Member ScriptMethod WaitForExit { $true }
    $fake
  }
  function Start-Process { throw 'FIXTURE_START_PROCESS_CALLED' }
  function Read-StageResult { @{ lines = @(); last = @{ status = 'FLEET_LIFECYCLE_COMPLETE' } } }
  function Stop-Bootstrap($step, $code) { throw $code }
  function Out-Step($name, $result, $code) { $fixture.steps += ($name + '/' + $result + '/' + $code); '' }
  function Write-Host($text) { $fixture.said += [string]$text }
  function Get-BootstrapOwnerNow { $t0 }
  function Wait-BootstrapOwnerBeat { $fixture.ticks++; if ($fixture.ticks -gt 20) { throw 'FIXTURE_NEVER_ENDED' }; & $fixture.tick }
  # The child this run starts (the same command again), here in process: it ends this run either way.
  function Restart-Bootstrap {
    $fixture.runAsBeforeRestart = $fixture.runAs; $fixture.restarts++
    $fixture.rerun = Invoke-HostElevation $entry @() 1 @()
    throw 'FIXTURE_RESTARTED'
  }
  $t0 = [DateTimeOffset]::Parse('2026-12-11T08:00:00Z')   # this fixture's clock: the prompt, the decline and the away mark
  $before = { $t0.AddMinutes(-5) }   # the last input was before the prompt: nobody there
  $after = { $t0.AddMinutes(5) }     # input after the away mark: back
  $scenes = @(
    @{ name = 'away-then-back'; declineFirst = $true; interactive = $true; input = $before
       tick = { if ($fixture.ticks -ge 2) { $fixture.input = $after } } }   # the first beat sees nobody there: away
    @{ name = 'owner-stays'; declineFirst = $true; interactive = $true; input = { $t0.AddSeconds(1) }
       tick = { if ($fixture.ticks -ge 5) { throw 'FIXTURE_STILL_WAITING' } } }
    @{ name = 'locked-before-the-first-prompt'; declineFirst = $false; interactive = $false; input = $before
       tick = { if ($fixture.ticks -ge 3) { $fixture.interactive = $true; $fixture.input = $after } } }
  )
  try {
    foreach ($scene in $scenes) {
      $fixture = @{ runAs = 0; runAsBeforeRestart = -1; restarts = 0; ticks = 0; steps = @(); said = @(); rerun = $null }
      foreach ($k in @($scene.Keys)) { $fixture[$k] = $scene[$k] }
      $end = ''
      try { $null = Invoke-HostElevation $entry @() 1 @() } catch { $end = $_.Exception.Message }
      $n = $scene.name
      $got = "end=$end runAs=$($fixture.runAs) beforeRestart=$($fixture.runAsBeforeRestart) restarts=$($fixture.restarts) ticks=$($fixture.ticks) steps=$($fixture.steps -join ',')"
      if ($n -ceq 'away-then-back') {
        Yes ($fixture.steps -ccontains 'host/waiting/UAC_DECLINED' -and $fixture.steps -cnotcontains 'host/failed/UAC_DECLINED') ("uac:${n}: declined prints waiting, not a refusal ($got)")
        Yes (@($fixture.said | Where-Object { $_ }).Count -ge 1) ("uac:${n}: the owner is told how it goes on")
        Yes ($end -ceq 'FIXTURE_RESTARTED' -and $fixture.restarts -eq 1 -and $fixture.runAsBeforeRestart -eq 1 -and $fixture.runAs -eq 2 -and
          $fixture.rerun -and -not $fixture.rerun.declined) ("uac:${n}: asked exactly once more, by the same command again ($got)")
      } elseif ($n -ceq 'owner-stays') {
        Yes ($end -ceq 'FIXTURE_STILL_WAITING' -and $fixture.runAs -eq 1 -and $fixture.restarts -eq 0 -and
          $fixture.steps -ccontains 'host/waiting/UAC_DECLINED') ("uac:${n}: never asked again ($got)")
      } else {
        Yes ($end -ceq 'FIXTURE_RESTARTED' -and $fixture.runAsBeforeRestart -eq 0 -and $fixture.ticks -ge 3 -and $fixture.runAs -eq 1 -and
          $fixture.steps -ccontains 'host/waiting/FLEET_WAITING_FOR_OWNER_SESSION') ("uac:${n}: nothing asked before the owner is back ($got)")
      }
    }
    # The same command: this run's bound parameters, every value to the elevated whitelist.
    $bound = [ordered]@{ From = 'D:\assets\g1'; Action = 'Install'; Reset = [Management.Automation.SwitchParameter]$true; ZeroNodeConsent = [Management.Automation.SwitchParameter]$false }
    $again = Get-BootstrapRerunArguments 'D:\assets\g1\fleet-node-g1.bootstrap.ps1' $bound
    Yes ((($again -join ' ') -ceq '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File D:\assets\g1\fleet-node-g1.bootstrap.ps1 -From D:\assets\g1 -Action Install -Reset')) (
      'uac:rerun-is-the-same-command (got: ' + ($again -join ' ') + ')')
    Throws { Get-BootstrapRerunArguments 'D:\assets\g1\b.ps1' ([ordered]@{ From = 'D:\a b' }) } 'BOOTSTRAP_ELEVATED_ARGUMENT_REFUSED:*' 'uac:rerun-refuses-an-unsafe-value'
  } finally {
    $script:Work = $savedWork; $script:Self = $savedSelf; Remove-Variable -Name BootstrapBound -Scope Script
    [IO.Directory]::Delete($tmpEntry, $true)
  }
}
Case 'self-pull: a declined launch asks again only after the owner leaves and returns' {
  . (Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1')
  $FleetDeliveryRoot = Join-Path $env:TEMP ('owner-return-' + [Guid]::NewGuid().ToString('N'))
  $operation = 'a1000000-0000-4000-8000-00000000000b'
  $claimBase = Join-Path $FleetDeliveryRoot ('claims\' + $operation)
  $declinedAt = [DateTimeOffset]::Parse('2026-12-07T08:00:00Z')
  $desk = @{ interactive = $true; input = [DateTimeOffset]::Parse('2026-12-07T09:00:00Z') }
  function Test-FleetInteractiveDesktop { $desk.interactive }
  function Get-FleetLastInputAt { $desk.input }
  try {
    [void][IO.Directory]::CreateDirectory((Join-Path $FleetDeliveryRoot 'claims'))
    [IO.File]::WriteAllText((Join-Path $FleetDeliveryRoot 'pending.json'),
      '{"contract":"whimwren.independent-ci.fleet-reinstall/1","operationId":"' + $operation + '","requestSha256":"' + ('a' * 64) + '"}')
    # 没有 declined 的操作：两个标记都不写，也不拦后续启动。
    Yes (-not (Update-FleetOwnerReturn)) 'self-pull:owner-return-without-decline-is-inert'
    Yes (-not [IO.File]::Exists($claimBase + '.away.json') -and -not [IO.File]::Exists($claimBase + '.return.json')) 'self-pull:no-markers-without-decline'
    $nonce = '2f6a1f4e-0000-4000-8000-00000000000c'
    Write-FleetOperatorRecord ($claimBase + '.spent.json') @{ operationId = $operation; nonce = $nonce } -Create
    Write-FleetOperatorRecord ($claimBase + '.declined.json') @{ operationId = $operation; nonce = $nonce
      sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId; at = $declinedAt.ToString('o') } -Create
    # 可交互、declined 之后有输入：Owner 在场主动点“否”后继续用机器，不再问。
    Yes ((Update-FleetOwnerReturn)) 'self-pull:declined-operation-holds-the-launch'
    Yes (-not [IO.File]::Exists($claimBase + '.away.json')) 'self-pull:owner-present-writes-no-away'
    # 锁屏（桌面不可交互）：写 away。
    $desk.interactive = $false
    Yes ((Update-FleetOwnerReturn)) 'self-pull:locked-desktop-still-holds'
    Yes ((Read-FleetDeliveryJson ($claimBase + '.away.json') 4096).operationId -ceq $operation) 'self-pull:away-names-the-operation'
    Yes (-not [IO.File]::Exists($claimBase + '.return.json')) 'self-pull:no-return-while-away'
    # 解锁，且 away 之后出现输入：写 return。
    $desk.interactive = $true
    $desk.input = [DateTimeOffset]::Parse('2099-01-01T00:00:00Z')
    Update-FleetOwnerReturn | Out-Null
    Yes ((Read-FleetDeliveryJson ($claimBase + '.return.json') 4096).operationId -ceq $operation) 'self-pull:return-names-the-operation'
    # 再运行一次：两个标记一字不变（都只许新建）。
    $awaySha = Sha256File ($claimBase + '.away.json'); $returnSha = Sha256File ($claimBase + '.return.json')
    $desk.input = [DateTimeOffset]::Parse('2100-01-01T00:00:00Z')
    Update-FleetOwnerReturn | Out-Null
    Yes ((Sha256File ($claimBase + '.away.json')) -ceq $awaySha -and (Sha256File ($claimBase + '.return.json')) -ceq $returnSha) 'self-pull:owner-marks-are-written-once'
  } finally { [IO.Directory]::Delete($FleetDeliveryRoot, $true) }
}
Case 'self-pull: pin the elevated toolchain before starting it' {
  $stage = $functions['Invoke-Stage']
  $pins = $stage.IndexOf('Get-FleetSealedInstallPins')
  $tools = $stage.IndexOf('Get-ProtectedInstallInputs')
  $first = $stage.IndexOf('Invoke-StageChild $protected.node')
  Yes ($pins -ge 0 -and $pins -lt $tools -and $tools -lt $first) 'self-pull:sealed-pins-before-tool-start'
  if ($pins -lt 0) { return }
  . ([scriptblock]::Create($functions['Get-ProtectedInstallInputs']))
  $tmp = Join-Path $env:TEMP ('sealed-inputs-' + [guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($tmp)
  try {
    $AcceptanceFile = Join-Path $tmp 'accepted.json'
    $FirstInstallSums = Join-Path $tmp 'first.SHA256SUMS'
    $PrereqManifest = Join-Path $tmp 'prereqs.json'
    $Kit = Join-Path $tmp 'kit.json'
    [IO.File]::WriteAllText($AcceptanceFile, '{}')
    [IO.File]::WriteAllText($Kit, '{}')
    $KitSha256 = Sha256File $Kit
    [IO.File]::WriteAllText($FirstInstallSums, "$KitSha256  kit.json")
    [IO.File]::WriteAllText($PrereqManifest, '{"items":[]}')
    $AcceptanceSha256 = Sha256File $AcceptanceFile
    $FirstInstallSumsSha256 = Sha256File $FirstInstallSums
    $PrereqManifestSha256 = Sha256File $PrereqManifest
    $sealed = @{ firstSumsSha = ('0' * 64); kitSha = $KitSha256; manifestSha = ('1' * 64) }
    Throws { Get-ProtectedInstallInputs (Join-Path $tmp 'bad-sums') $sealed } 'LOCAL_COPY_NOT_THE_PINNED:first.SHA256SUMS' 'self-pull:caller-cannot-pin-a-different-checklist'
    $sealed.firstSumsSha = $FirstInstallSumsSha256
    Throws { Get-ProtectedInstallInputs (Join-Path $tmp 'bad-manifest') $sealed } 'LOCAL_COPY_NOT_THE_PINNED:prereqs.json' 'self-pull:caller-cannot-pin-a-different-manifest'
  } finally { [IO.Directory]::Delete($tmp, $true) }
}
Case 'self-pull: real finish and resume with metadata and a protected cursor' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  foreach ($name in @('Complete-FleetReinstall','Confirm-FleetDeliveryComplete','Assert-FleetDeliveryResult','Write-FleetDeliveryResult','Test-FleetInstalledReceipt')) {
    . ([scriptblock]::Create($functions[$name]))
  }
  $root = Join-Path $env:TEMP ('fleet-finish-' + [Guid]::NewGuid().ToString('N'))
  $FleetResources.ciRoot = Join-Path $root 'product'
  $FleetResources.journalRoot = Join-Path $root 'journal'
  function Assert-FleetJournalRoot([string]$p) { [void][IO.Directory]::CreateDirectory($p) }
  function Get-FleetServices { foreach ($name in $FleetResources.services) { @{Name=$name;State='Running';ProcessId=17} } }
  $ctx = @{ machine='FIXTURE'; operatorSid='S-1-5-21-1-2-3-1001'; action='Install'; archiveSha256='a'*64
    acceptanceSha256='b'*64; sourceSha256='c'*64; grantId='71000000-0000-4000-8000-000000000019'
    bindingId='71000000-0000-4000-8000-000000000020'; bindingGeneration=4
    nodeConnection=@{nodeId='71000000-0000-4000-8000-000000000021'}; reinstallOperation='71000000-0000-4000-8000-000000000022' }
  $receipt = Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json'
  $progressFile = Join-Path $FleetResources.journalRoot 'operation.json'
  $deliveryPath = Join-Path $root 'delivery'
  $result = Join-Path $deliveryPath 'result.json'
  try {
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $receipt))
    [IO.File]::WriteAllText($receipt, '{"fixture":true}')
    $journal = New-FleetProgress $ctx 'Reinstall'
    $ctx.operationId = $journal.operationId
    $launcher = Join-Path $FleetResources.journalRoot ('launcher-' + $ctx.operationId + '.jsonl')
    $journal.step = 'complete'
    $journal.bindingId = $ctx.bindingId
    $journal.bindingGeneration = $ctx.bindingGeneration
    $journal.completion = @{ grantId=$ctx.grantId; nodeId=$ctx.nodeConnection.nodeId; sourceSha256=$ctx.sourceSha256
      receiptSha256=(Sha256File $receipt); returnReceiptId='71000000-0000-4000-8000-000000000023'; localVerification='RESIDENT_VERIFIED_AND_COMPANION_QUALIFIED' }
    $delivery = @{operationId=$ctx.reinstallOperation; grantId=$ctx.grantId; sourceSha256=$ctx.sourceSha256; requestSha256='d'*64
      nodeId=$ctx.nodeConnection.nodeId; bindingId=$ctx.bindingId; bindingGeneration=$ctx.bindingGeneration}
    $carry = Get-FleetCarryDirectory $ctx
    Assert-FleetJournalRoot $carry
    foreach ($name in @('metadata.json','metadata.json.pending','resident-upgrade.token','ci-node-heartbeat.token','ci-node-heartbeat.token.pending','unknown.txt')) {
      [IO.File]::WriteAllText((Join-Path $carry $name), 'fixture')
    }
    Write-FleetProgress $progressFile $journal
    $finish = { Complete-FleetReinstall $progressFile $ctx $delivery $result }
    Throws $finish 'FLEET_REINSTALL_CARRY_CONTENT_REFUSED' 'finish:unknown-file-refuses-before-any-deletion'
    Yes ([IO.File]::Exists((Join-Path $carry 'metadata.json')) -and [IO.File]::Exists((Join-Path $carry 'resident-upgrade.token'))) 'finish:failed-sweep-keeps-known-carriers'
    [IO.File]::Delete((Join-Path $carry 'unknown.txt'))
    # A missing result parent forces the real publish to fail after the sweep.
    Throws $finish '*' 'finish:interrupted-before-result-publication'
    Yes (-not [IO.Directory]::Exists($carry) -and [IO.File]::Exists($progressFile) -and -not [IO.File]::Exists($result)) 'finish:metadata-removed-and-complete-cursor-kept'
    [void][IO.Directory]::CreateDirectory($deliveryPath)
    # A directory where the launcher receipt normally is interrupts journal
    # cleanup after COMPLETE is durably written.
    [void][IO.Directory]::CreateDirectory($launcher)
    Throws $finish '*' 'finish:interrupted-after-result-publication'
    $resultSha = Sha256File $result
    $back = Read-FleetConnectionJson $result
    Yes ($back.phase -ceq 'COMPLETE' -and $back.operationId -ceq $delivery.operationId -and [IO.File]::Exists($progressFile)) 'finish:result-binds-original-operation'
    [IO.Directory]::Delete($launcher)
    & $finish
    Yes (-not [IO.Directory]::Exists($FleetResources.journalRoot) -and (Sha256File $result) -ceq $resultSha) 'finish:resumes-without-republishing'
    Assert-FleetDeliveryResult (Read-FleetConnectionJson $result) $delivery $journal.completion.receiptSha256 $journal.completion.returnReceiptId
  } finally { [IO.Directory]::Delete($root,$true) }
}

Case 'self-pull: stop on deterministic failure and resume transient preflight' {
  . (Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\fleet-reinstall-interactive.ps1')
  $fixtureNow = [DateTimeOffset]::Parse('2026-11-27T12:00:00Z')
  Set-Item -LiteralPath Function:Test-FleetPreflightDue -Value (New-FleetClockFixture 'Test-FleetPreflightDue')
  $work = Join-Path $env:TEMP ('whimwren-preflight-' + [guid]::NewGuid().ToString('N'))
  $FleetDeliveryRoot = Join-Path $work 'delivery'
  $operation = 'a1000000-0000-4000-8000-000000000007'
  try {
    [void][IO.Directory]::CreateDirectory((Join-Path $FleetDeliveryRoot 'claims'))
    $retry = Get-FleetPreflightState $operation 'PREREQ_DOWNLOAD_RETRY_EXHAUSTED' $fixtureNow
    $stop = Get-FleetPreflightState $operation 'FIRST_INSTALL_INPUTS_NOT_ACCEPTED' $fixtureNow
    Yes ($retry.phase -ceq 'RETRY_PREFLIGHT' -and ([DateTimeOffset]$retry.retryAt) -gt $fixtureNow) 'self-pull:preflight-transient-backs-off'
    Yes ($stop.phase -ceq 'FAILED') 'self-pull:preflight-definitive-failure-stops'
    $stateFile = Join-Path $FleetDeliveryRoot ('claims\' + $operation + '.json')
    Write-FleetOperatorRecord $stateFile $retry
    Yes (-not (Test-FleetPreflightDue $operation)) 'self-pull:preflight-not-due-during-backoff'
    $retry.retryAt = $fixtureNow.AddMinutes(-1).ToString('o')
    Write-FleetOperatorRecord $stateFile $retry
    Yes (Test-FleetPreflightDue $operation) 'self-pull:retry-is-due-again-after-the-backoff'
    Write-FleetOperatorRecord $stateFile $stop
    Yes (-not (Test-FleetPreflightDue $operation)) 'self-pull:durably-stopped-preflight-is-never-due-again'
  } finally { [IO.Directory]::Delete(('\\?\' + $work), $true) }
}

Case 'first-install: manual manifest must match the accepted archive' {
  . (Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1')
  foreach ($name in @('Get-ProtectedInstallInputs','Confirm-ProtectedInstallInputs','Get-ProtectedHostPins')) {
    . ([scriptblock]::Create($functions[$name]))
  }
  $body = $functions['Invoke-Stage']
  $start = $body.IndexOf('$sealed = if ($delivery)')
  $end = $body.IndexOf('. (Join-Path $residentTree', $start)
  $checkInputs = [scriptblock]::Create($body.Substring($start, $end - $start))
  $root = Join-Path $env:TEMP ('manual-inputs-' + [Guid]::NewGuid().ToString('N'))
  $archiveSource = Join-Path $root 'source'
  $relativeManifest = 'rollout\fleet\prereq-manifest.json'
  $sourceManifest = Join-Path $archiveSource ('tree\' + $relativeManifest)
  [void][IO.Directory]::CreateDirectory((Split-Path -Parent $sourceManifest))
  try {
    [IO.File]::WriteAllText($sourceManifest, '{"items":[{"name":"git","fixture":"accepted"}]}')
    $copy = Join-Path $root 'archive.tar'
    $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
    & $tarExe -c -f $copy -C $archiveSource tree
    if ($LASTEXITCODE -ne 0) { throw 'FIXTURE_ARCHIVE_CREATE_FAILED' }
    & $tarExe -x -f $copy -C $root tree
    if ($LASTEXITCODE -ne 0) { throw 'FIXTURE_ARCHIVE_EXTRACT_FAILED' }
    $residentTree = Join-Path $root 'tree'
    $archiveManifest = Join-Path $residentTree $relativeManifest
    $ArchiveSha256 = Sha256File $copy
    $AcceptanceFile = Join-Path $root 'acceptance.json'
    [IO.File]::WriteAllText($AcceptanceFile, ('{"archive_sha256":"' + $ArchiveSha256 + '"}'))
    $AcceptanceSha256 = Sha256File $AcceptanceFile
    $ControllerNode = Join-Path $root 'node.exe'; [IO.File]::WriteAllText($ControllerNode, 'fixture-node')
    $pin = Sha256File $ControllerNode
    $ToolchainNodeSha256 = 'b' * 64; $RegistrarSha256 = 'a' * 64
    $Kit = Join-Path $root 'kit.json'
    [IO.File]::WriteAllText($Kit, ('{"record":{"controllerNodeSha256":"' + $pin + '"}}')); $KitSha256 = Sha256File $Kit
    $FirstInstallSums = Join-Path $root 'first.SHA256SUMS'
    [IO.File]::WriteAllText($FirstInstallSums, "$KitSha256  kit.json`n"); $FirstInstallSumsSha256 = Sha256File $FirstInstallSums
    $PrereqManifest = Join-Path $root 'prereqs.json'
    $sums = Join-Path $root 'SHA256SUMS'
    $context = @{ machine='FIXTURE'; operatorSid='S-1-5-21-1-2-3-1001'; action='Install'
      archiveSha256=$ArchiveSha256; acceptanceSha256=$AcceptanceSha256 }
    $log = Join-Path $root 'operation.json'
    $entry = Join-Path $residentTree 'rollout\fleet\install.mjs'; $out = $null; $delivery = $null
    function Invoke-StageChild {
      @{ exit=0; last=@{ status='FIRST_INSTALL_INPUTS_ACCEPTED'; archiveSha256=$ArchiveSha256; kitSha256=$KitSha256
        controllerNodeSha256=$pin; toolchainNodeSha256=$ToolchainNodeSha256; registrarSha256=$RegistrarSha256 } }
    }
    function Add-ProtectedInstallTools { $calls.tools++; $calls.cache++ }
    function Invoke-FleetMaintenance { $calls.maintenance++ }
    foreach ($mode in @('Fresh','Reinstall')) {
      if ($mode -ceq 'Reinstall') { Write-FleetProgress $log (New-FleetProgress $context $mode) }
      foreach ($same in @($true,$false)) {
        $stageDir = Join-Path $root ($mode + '-' + $same)
        $content = if ($same) { [IO.File]::ReadAllText($archiveManifest) } else { '{"items":[{"name":"git","fixture":"external"}]}' }
        [IO.File]::WriteAllText($PrereqManifest, $content)
        [IO.File]::WriteAllText($sums, ((Sha256File $PrereqManifest) + '  prereqs.json'))
        $PrereqManifestSha256 = (Read-Sha256Sums ([IO.File]::ReadAllText($sums)))['prereqs.json']
        $calls = @{ tools=0; cache=0; maintenance=0 }; $failure = ''
        try {
          . $checkInputs
          Add-ProtectedInstallTools $protected $stageDir
          $progress = Read-FleetProgress $log $context
          if ($mode -ceq 'Reinstall' -and $progress.step -cne 'intent') { throw 'FIXTURE_JOURNAL_MISSING' }
          Invoke-FleetMaintenance
        } catch { $failure = $_.Exception.Message }
        $expected = if ($same) { 1 } else { 0 }
        $correctVerdict = if ($same) { -not $failure } else { $failure -ceq 'LOCAL_COPY_NOT_THE_PINNED:prereqs.json' }
        Yes ($correctVerdict -and $calls.tools -eq $expected -and $calls.cache -eq $expected -and $calls.maintenance -eq $expected) (
          "manual-manifest:${mode}:match=$same tools=$($calls.tools) cache=$($calls.cache) maintenance=$($calls.maintenance) error=$failure")
      }
    }
  } finally { [IO.Directory]::Delete($root, $true) }
}

Case 'cache:protected-prereq-same-digest-expands-once' {
  . ([scriptblock]::Create($functions['Get-ProtectedInstallInputs']))
  . ([scriptblock]::Create($functions['Add-ProtectedInstallTools']))
  . ([scriptblock]::Create($functions['Test-ProtectedToolTree']))
  $root = Join-Path $env:TEMP ('pc-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
  $PrereqDirectory = Join-Path $root 'prereq'; [void][IO.Directory]::CreateDirectory($PrereqDirectory)
  try {
    $AcceptanceFile = Join-Path $root 'acceptance.json'; [IO.File]::WriteAllText($AcceptanceFile, '{}'); $AcceptanceSha256 = Sha256File $AcceptanceFile
    $ControllerNode = Join-Path $root 'node.exe'; [IO.File]::WriteAllText($ControllerNode, 'fixture-node')
    $pin = Sha256File $ControllerNode
    $ToolchainNodeSha256 = 'b' * 64; $RegistrarSha256 = 'a' * 64
    $Kit = Join-Path $root 'kit.json'
    [IO.File]::WriteAllText($Kit, ('{"record":{"controllerNodeSha256":"' + $pin + '"}}')); $KitSha256 = Sha256File $Kit
    $FirstInstallSums = Join-Path $root 'sums.txt'; [IO.File]::WriteAllText($FirstInstallSums, "$KitSha256  kit.json`n"); $FirstInstallSumsSha256 = Sha256File $FirstInstallSums
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $fixture = @{ expansions = 0; maintenance = 0; tools = 0 }
    $ProtectedToolCache = Join-Path $root 'cache'
    function Assert-FleetJournalRoot { }
    function Invoke-PrereqTar([string]$LiteralPath, [string]$DestinationPath) {
      $fixture.expansions++
      [IO.Compression.ZipFile]::ExtractToDirectory($LiteralPath, $DestinationPath)
    }
    $items = @(foreach ($name in @('node','git','python','actions-runner')) {
      $zip = Join-Path $PrereqDirectory ($name + '.zip')
      $source = Join-Path $root ('source-' + $name)
      $bin = if ($name -ceq 'git') { Join-Path $source 'cmd' } else { $source }
      [void][IO.Directory]::CreateDirectory($bin)
      [IO.File]::WriteAllText((Join-Path $bin ($name + '.exe')), $name)
      [IO.File]::WriteAllText((Join-Path $source 'dependency.dat'), 'pinned data')
      [IO.Compression.ZipFile]::CreateFromDirectory($source, $zip)
      @{ name = $name; fileName = ($name + '.zip'); sha256 = (Sha256File $zip); maxEntryPathLength = 20 }
    })
    $PrereqManifest = Join-Path $root 'manifest.json'; [IO.File]::WriteAllText($PrereqManifest, (ConvertTo-Json @{ items = $items } -Depth 4)); $PrereqManifestSha256 = Sha256File $PrereqManifest
    $stage = Join-Path $root 'stage-1'
    $first = Get-ProtectedInstallInputs $stage
    Add-ProtectedInstallTools $first $stage
    $cold = $fixture.expansions
    $stage = Join-Path $root 'stage-2'
    $second = Get-ProtectedInstallInputs $stage
    Add-ProtectedInstallTools $second $stage
    Yes ((Sha256File $second.node) -ceq $pin -and $second.runner -ceq $first.runner -and $cold -eq 3 -and $fixture.expansions -eq $cold) ('cache:protected-prereq-same-digest-expands-once (got: ' + $cold + ' then ' + $fixture.expansions + ')')
    function Invoke-ToolFixture { $fixture.tools++ }
    function Invoke-MaintenanceFixture { $fixture.maintenance++ }
    foreach ($item in ($items | Where-Object name -ne 'node')) {
      $name = $item.name
      $dir = Join-Path $ProtectedToolCache ($name + '-' + $item.sha256)
      $data = Join-Path $dir 'dependency.dat'
      [IO.File]::Delete($data)
      $stage = Join-Path $root ('damaged-' + $name)
      $before = $fixture.expansions; $fixture.maintenance = $fixture.tools = 0; $failure = ''
      try {
        $input = Get-ProtectedInstallInputs $stage
        Add-ProtectedInstallTools $input $stage
        Invoke-ToolFixture
        Invoke-MaintenanceFixture
      } catch { $failure = $_.Exception.Message }
      $repaired = [IO.File]::Exists($data) -and [IO.File]::ReadAllText($data) -ceq 'pinned data' -and $fixture.expansions -eq ($before + 1)
      $blocked = $failure -like ('PROTECTED_TOOL_CACHE_INVALID:' + $name + '*') -and $fixture.maintenance -eq 0 -and $fixture.tools -eq 0
      Yes ($repaired -or $blocked) ("cache:damaged-${name}: expansions=$($fixture.expansions - $before) tools=$($fixture.tools) maintenance=$($fixture.maintenance) error=$failure")
      if (-not [IO.File]::Exists($data)) { [IO.File]::WriteAllText($data, 'pinned data') }
    }
    [IO.File]::WriteAllText($ControllerNode, 'changed-node')
    Throws { Get-ProtectedInstallInputs (Join-Path $root 'stage-3') } 'LOCAL_COPY_NOT_THE_PINNED:node.exe' 'cache:controller-node-is-rechecked-before-elevated-execution'
  } finally { [IO.Directory]::Delete($root, $true) }
}
Case 'first-install:launcher failure keeps evidence after staging cleanup' {
  $fixture = Join-Path $env:TEMP ('whimwren-bootstrap-evidence-' + [guid]::NewGuid().ToString('N'))
  $stage = Join-Path $fixture 'staging'
  $work = Join-Path $stage 'prepare'
  $launch = Join-Path $work 'launch-fixture'
  function New-BootstrapFailureDirectory {
    $saved = Join-Path $fixture 'saved'
    [void][IO.Directory]::CreateDirectory($saved)
    $saved
  }
  try {
    [void][IO.Directory]::CreateDirectory($launch)
    foreach ($name in @('runner-quiet-report.json', 'companion-headless-report.json')) { [IO.File]::WriteAllText((Join-Path $launch $name), '{}') }
    [IO.File]::WriteAllText((Join-Path $work 'install-plan.json'), '{}')
    $failed = Complete-InstallStageVerdict @{ status = 'STOPPED'; code = 'FIXTURE_LAUNCHER_REFUSED'; bootstrapPhase = 'launcher' } $stage
    [IO.Directory]::Delete($stage, $true)
    $v = Get-InstallStageVerdict $failed
    Yes ($v.status -ceq 'BOOTSTRAP_LAUNCHER_ENDED' -and $v.code -ceq 'FIXTURE_LAUNCHER_REFUSED') 'first-install:retains-launcher-refusal'
    foreach ($name in @('install-plan.json','launch-fixture\runner-quiet-report.json','launch-fixture\companion-headless-report.json')) {
      Yes ([IO.File]::Exists((Join-Path $v.evidenceDirectory $name))) ('first-install:retains:' + $name)
    }
  } finally {
    [IO.Directory]::Delete($fixture, $true)
  }
}
Case 'first-install:stage failure keeps the original refusal' {
  $failed = Get-StageFailure 'install' ([InvalidOperationException]::new('PROTECTED_INSTALL_INPUTS_REFUSED'))
  $v = Get-InstallStageVerdict $failed
  Yes ($v.status -ceq 'HOST_PREPARATION_NOT_DONE' -and $v.code -ceq 'PROTECTED_INSTALL_INPUTS_REFUSED' -and $v.message -ceq $failed.message) 'first-install:stage-refusal-code'
  $hostFailure = Get-InstallStageVerdict @{ status = 'FIRST_INSTALL_HOST_REFUSED'; code = 'WSL_UNAVAILABLE'; message = 'Host refused' }
  Yes ($hostFailure.status -ceq 'HOST_PREPARATION_NOT_DONE' -and $hostFailure.code -ceq 'WSL_UNAVAILABLE' -and $hostFailure.message -ceq 'Host refused') 'first-install:host-refusal-code'
}
# the constants the functions read, from the script itself
foreach ($a in $ast.FindAll({ param($x) $x -is [Management.Automation.Language.AssignmentStatementAst] -and $x.Parent -is [Management.Automation.Language.NamedBlockAst] }, $false)) {
  if ($a.Left.Extent.Text -cin @('$PrereqContract', '$PrereqLegacyContract', '$PrereqNames', '$PowerShellExe', '$WorkParent')) { . ([scriptblock]::Create($a.Extent.Text)) }
}
Yes ($PrereqContract -ceq 'whimwren.independent-ci.fleet-node-prereq-manifest/1' -and $PrereqLegacyContract -ceq 'clued.independent-ci.fleet-node-prereq-manifest/1' -and $PrereqNames.Count -eq 10 -and $PrereqNames -ccontains 'wsl' -and $PrereqNames -ccontains 'gh' -and $PrereqNames -ccontains 'git-for-windows' -and $PrereqNames -ccontains 'pwsh') 'constants'
$text = [IO.File]::ReadAllText($file)
$js = New-Object Web.Script.Serialization.JavaScriptSerializer; $js.MaxJsonLength = [int]::MaxValue   # reads lines longer than the default 2,097,152
$h1 = 'a' * 64; $h2 = 'b' * 64; $h3 = 'c' * 64; $img = 'd' * 64
$v = '2026.11.16-1'; $t = 'fleet-node-' + $v

# ---- sums files
$s = Read-Sha256Sums ("$h1  $t.tar`r`n$h2  $t.release.json`n")
Yes ($s.Count -eq 2 -and $s["$t.tar"] -ceq $h1 -and $s["$t.release.json"] -ceq $h2) 'sums:crlf-and-lf'
Throws { Read-Sha256Sums "$h1  a`n$h2  a`n" } 'BOOTSTRAP_SUMS_DUPLICATE:*' 'sums:duplicate'
Throws { Read-Sha256Sums "$h1  sub/a`n" } 'BOOTSTRAP_SUMS_REFUSED:*' 'sums:path-refused'
Throws { Read-Sha256Sums (('A' * 64) + "  a`n") } 'BOOTSTRAP_SUMS_REFUSED:*' 'sums:upper-hex-refused'
Throws { Read-Sha256Sums "$h1 a`n" } 'BOOTSTRAP_SUMS_REFUSED:*' 'sums:one-blank-refused'

# ---- the version, the asset set
Yes ((Get-ReleaseVersion @("$t.tar", "$t.release.json", 'SHA256SUMS')) -ceq $v) 'version'
Throws { Get-ReleaseVersion @('SHA256SUMS') } 'BOOTSTRAP_NOT_ONE_ARCHIVE:0' 'version:none'
Throws { Get-ReleaseVersion @("$t.tar", 'fleet-node-2026.11.16-2.tar') } 'BOOTSTRAP_NOT_ONE_ARCHIVE:2' 'version:two'
$release = [ordered]@{ "$t.tar" = $h1; "$t.release.json" = $h2; "$t.bootstrap.ps1" = $h3; "$t.prereq-manifest.json" = $h1 }
$reinstall = @("$t.tar", "$t.release.json", 'SHA256SUMS', "$t.bootstrap.ps1", "$t.prereq-manifest.json", "$t.acceptance.json")
Yes ((Test-AssetSet $reinstall $release $null $v $false @()).Count -eq 0) 'assets:reinstall-complete'
$c = Test-AssetSet ($reinstall + @("$t.acceptance-request.json", "$t.candidate.SHA256SUMS", "$t.tar.gz", "$t.transport-gzip.json", 'notes.txt')) $release $null $v $false @()
Yes ($c.Count -eq 0) 'assets:whole-release-download-accepted'
$c = Test-AssetSet (@($reinstall | Where-Object { $_ -cne "$t.bootstrap.ps1" }) + 'notes.txt') $release $null $v $false @()
Yes ($c -ccontains "ASSET_LISTED_NOT_PRESENT:$t.bootstrap.ps1" -and $c -ccontains "ASSET_REQUIRED_MISSING:$t.bootstrap.ps1" -and -not @($c | Where-Object { $_ -clike 'ASSET_NOT_LISTED:*' }).Count) 'assets:extra-files-do-not-hide-a-missing-one'
Yes (((Get-AssetSetNames ($reinstall + @('notes.txt', "$t.tar.gz")) $release $null $v @()) -join '|') -ceq ($reinstall -join '|')) 'assets:names-are-the-asset-set'
Yes ((Get-ReleaseVersion @("$t.tar", "$t.tar.gz", "$t.tar.delta.gz")) -ceq $v) 'version:transport-assets-beside'
$c = Test-AssetSet ($reinstall | Where-Object { $_ -cne "$t.bootstrap.ps1" }) $release $null $v $false @()
Yes ($c -ccontains "ASSET_LISTED_NOT_PRESENT:$t.bootstrap.ps1" -and $c -ccontains "ASSET_REQUIRED_MISSING:$t.bootstrap.ps1") 'assets:listed-missing-refused'
$c = Test-AssetSet ($reinstall | Where-Object { $_ -cne "$t.acceptance.json" }) $release $null $v $false @()
Yes ($c.Count -eq 1 -and $c[0] -ceq "ASSET_REQUIRED_MISSING:$t.acceptance.json") 'assets:acceptance-required'
Yes ((Test-AssetSet ($reinstall + 'node-v24.21.0-win-x64.zip') $release $null $v $false @('node-v24.21.0-win-x64.zip')).Count -eq 0) 'assets:a-prerequisite-may-lie-there'
$c = Test-AssetSet $reinstall $release $null $v $true @()
Yes ($c -ccontains "ASSET_REQUIRED_MISSING:$t.first-install-kit.json" -and $c -ccontains "ASSET_REQUIRED_MISSING:$t.first-install.SHA256SUMS") 'assets:first-install-needs-the-kit'
$first = [ordered]@{ "$t.first-install-kit.json" = $h2; "role-image-$img.tar.gz" = $h3 }
$all = $reinstall + @("$t.first-install-kit.json", "role-image-$img.tar.gz", "$t.first-install.SHA256SUMS")
Yes ((Test-AssetSet $all $release $first $v $true @()).Count -eq 0) 'assets:first-install-complete'
$c = Test-AssetSet ($all | Where-Object { $_ -cne "role-image-$img.tar.gz" }) $release $first $v $true @()
Yes ($c.Count -eq 1 -and $c[0] -ceq "ASSET_LISTED_NOT_PRESENT:role-image-$img.tar.gz") 'assets:image-missing-refused'
$bad = [ordered]@{ "$t.first-install-kit.json" = $h2; "role-image-$img.tar.gz" = $h3; "$t.tar" = $h1 }
$c = Test-AssetSet $all $release $bad $v $true @()
Yes ($c -ccontains "ASSET_IN_BOTH_SUMS:$t.tar" -and $c -ccontains "FIRST_INSTALL_SUMS_NAMES_OTHER:$t.tar") 'assets:first-sums-names-only-kit-and-images'
$rel2 = [ordered]@{}; foreach ($k in @($release.Keys)) { $rel2[$k] = $release[$k] }; $rel2["role-image-$img.tar.gz"] = $h3
$c = Test-AssetSet $all $rel2 $null $v $true @()
Yes ($c -ccontains "RELEASE_SUMS_NAMES_FIRST_INSTALL_ASSET:role-image-$img.tar.gz") 'assets:release-sums-never-names-an-image'

# ---- C3: a role image the first-install sums list but the delivery directory lacks is taken, by its digest, from the shared store
#      (fleet-role-images) into the prerequisite cache and copied into -From under its listed name; the asset set then sees what it
#      always did. Wrong bytes are refused and leave nothing; a store without it (404) leaves the directory as it was; a delivery, a
#      debug round and an approved lane never fetch; the step's cache clean-up keeps the version's image digests.
Case 'assets:role image from the shared store' {
  foreach ($name in @('Add-StoredRoleImages', 'Get-RoleImageCacheFile', 'Get-ImageStoreUrl', 'Get-Prereq', 'Get-PrereqCacheRoot', 'Test-BootstrapElevatedLane', 'Remove-UnlistedPrereqCache')) {
    if (-not $functions.ContainsKey($name)) { throw ('missing:' + $name) }
    . ([scriptblock]::Create($functions[$name]))
  }
  $tagAssignment = $ast.Find({ param($a) $a -is [Management.Automation.Language.AssignmentStatementAst] -and $a.Left.Extent.Text -ceq '$ImageStoreTag' }, $true)
  if (-not $tagAssignment) { throw 'missing:$ImageStoreTag' }
  . ([scriptblock]::Create($tagAssignment.Extent.Text))
  # A root as deep as a runner's temp directory, and more (a hosted runner's was 93 characters): every path the step writes under it
  # has to stay inside MAX_PATH (259 characters), which a machine without long paths enforces and one with them does not.
  $storeTest = Join-Path $env:TEMP ('whimwren-image-store-' + [Guid]::NewGuid().ToString('N'))
  if ($storeTest.Length -lt 120) { $storeTest += '-' + ('d' * (119 - $storeTest.Length)) }
  $WorkParent = Join-Path $storeTest 'bootstrap'
  $keptFrom = Get-Variable -Name From -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  $script:From = Join-Path $storeTest 'from'
  [void][IO.Directory]::CreateDirectory($script:From)
  $Stage = ''; $StaleReinstall = $false; $DebugRound = $false; $approval = $null; $delivery = $null
  $imageBytes = [Text.Encoding]::ASCII.GetBytes('role image kept once in the shared store')
  $hasher = [Security.Cryptography.SHA256]::Create()
  $digest = -join ($hasher.ComputeHash($imageBytes) | ForEach-Object { $_.ToString('x2') })
  $hasher.Dispose()
  $imageName = 'role-image-' + ('e' * 64) + '.tar.gz'
  $listed = [ordered]@{ "$t.first-install-kit.json" = $h2; $imageName = $digest }
  $without = @($reinstall + @("$t.first-install-kit.json", "$t.first-install.SHA256SUMS"))
  $acceptance = Join-Path $script:From "$t.acceptance.json"
  [IO.File]::WriteAllText($acceptance, '{"repository":"tdoljyj/cross-memory-system","version":"' + $v + '"}')
  $wire = @{ probes = @(); gets = @(); paths = @(); status = 200; body = $imageBytes }
  function Get-ImageStoreLength([string]$url) { $wire.probes += $url; if ($wire.status -eq 404) { $null } else { [long]$wire.body.Length } }
  function Receive-Prereq($item, [string]$partial) { $wire.gets += [string]$item['url']; $wire.paths += $partial; [IO.File]::WriteAllBytes($partial, $wire.body); @{ state = 'complete' } }
  function Stop-Bootstrap($step, $code, $detail) { throw $code }
  $placed = Join-Path $script:From $imageName
  # The cache paths come from the bootstrap's own function, never a file name written here.
  $cached = Get-RoleImageCacheFile (Join-Path $WorkParent 'prereq') $digest
  $url = 'https://github.com/tdoljyj/cross-memory-system/releases/download/fleet-role-images/sha256-' + $digest + '.tar.gz'
  try {
    $out = Add-StoredRoleImages $listed $without $acceptance
    $long = @(@($wire.paths) + @(Get-ChildItem -LiteralPath $storeTest -Recurse -Force | ForEach-Object { $_.FullName }) | Where-Object { $_.Length -gt 259 })
    Yes ($wire.paths.Count -eq 1 -and $long.Count -eq 0) ('store:paths-within-MAX_PATH ' + (($long | ForEach-Object { [string]$_.Length + ':' + $_ }) -join ','))
    Yes ($out -ccontains $imageName -and (Test-AssetSet $out $release $listed $v $true @()).Count -eq 0) ('store:image-joins-the-asset-set ' + ($out -join ','))
    Yes ([IO.File]::Exists($placed) -and (Sha256File $placed) -ceq $digest) 'store:image-placed-under-its-listed-name'
    Yes ([IO.File]::Exists($cached) -and (Sha256File $cached) -ceq $digest) 'store:image-kept-in-the-prerequisite-cache'
    Yes ($wire.probes.Count -eq 1 -and $wire.probes[0] -ceq $url -and $wire.gets.Count -eq 1 -and $wire.gets[0] -ceq $url) ('store:fetched-by-digest ' + ($wire.gets -join ','))
    # The next run takes the cached copy without the network.
    [IO.File]::Delete($placed); $wire.probes = @(); $wire.gets = @()
    $out = Add-StoredRoleImages $listed $without $acceptance
    Yes ($out -ccontains $imageName -and [IO.File]::Exists($placed) -and $wire.probes.Count -eq 0 -and $wire.gets.Count -eq 0) 'store:cache-hit-needs-no-network'
    # An image already in the directory is not fetched.
    $wire.probes = @()
    $out = Add-StoredRoleImages $listed ($without + $imageName) $acceptance
    Yes (@($out | Where-Object { $_ -ceq $imageName }).Count -eq 1 -and $wire.probes.Count -eq 0) 'store:present-image-untouched'
    # A copy killed half way left a cut image (and its temporary file) in the directory, and the cache is gone too: the next run takes
    # it again from the store, by itself, and the asset set passes; no temporary file stays behind.
    [IO.File]::WriteAllBytes($placed, $imageBytes[0..9]); [IO.File]::WriteAllBytes($placed + '.part', $imageBytes[0..4])
    [IO.File]::Delete($cached); $wire.probes = @(); $wire.gets = @()
    $out = Add-StoredRoleImages $listed ($without + $imageName) $acceptance
    $c = Test-AssetSet $out $release $listed $v $true @()
    Yes (@($out | Where-Object { $_ -ceq $imageName }).Count -eq 1 -and $c.Count -eq 0 -and (Sha256File $placed) -ceq $digest -and $wire.gets.Count -eq 1 -and -not [IO.File]::Exists($placed + '.part')) ('store:cut-copy-taken-again ' + ($c -join ','))
    $wire.probes = @(); $wire.gets = @()
    # The store has none (404): the directory stays as it was and the asset set refuses as before.
    [IO.File]::Delete($placed); [IO.File]::Delete($cached); $wire.status = 404
    $out = Add-StoredRoleImages $listed $without $acceptance
    $c = Test-AssetSet $out $release $listed $v $true @()
    Yes ($out -cnotcontains $imageName -and $c.Count -eq 1 -and $c[0] -ceq "ASSET_LISTED_NOT_PRESENT:$imageName" -and $wire.gets.Count -eq 0) ('store:absent-as-before ' + ($c -join ','))
    # Wrong bytes of the same length: refused, nothing placed or cached.
    $other = [byte[]]$imageBytes.Clone(); $other[0] = $other[0] -bxor 1
    $wire.status = 200; $wire.body = $other
    Throws { Add-StoredRoleImages $listed $without $acceptance } 'PREREQ_HASH_MISMATCH' 'store:wrong-bytes-refused'
    Yes (-not [IO.File]::Exists($placed) -and -not [IO.File]::Exists($cached) -and -not [IO.File]::Exists($cached + '.part')) 'store:wrong-bytes-leave-nothing'
    # A delivery, a debug round, an approved lane: no fetch.
    $wire.body = $imageBytes
    foreach ($lane in @('delivery', 'debug', 'approval')) {
      $wire.probes = @()
      if ($lane -ceq 'delivery') { $delivery = @{ fixture = $true } } elseif ($lane -ceq 'debug') { $DebugRound = $true } else { $approval = @{ contract = 'fixture' } }
      $out = Add-StoredRoleImages $listed $without $acceptance
      Yes ($out -cnotcontains $imageName -and $wire.probes.Count -eq 0 -and -not [IO.File]::Exists($placed)) ('store:no-fetch-in-' + $lane)
      $delivery = $null; $DebugRound = $false; $approval = $null
    }
    # G6 (PR-丙 重装不分代): the image only in the shared store, the elevated -StaleReinstall entry: taken by its digest as the
    # window takes it, into the elevated lanes' cache, before the entry copies -From into its assets.
    $FleetDebugRoot = Join-Path $storeTest 'debug'
    function New-FleetDebugDirectory([string]$path) { [void][IO.Directory]::CreateDirectory($path) }
    $StaleReinstall = $true; $wire.probes = @(); $wire.gets = @()
    try { $out = Add-StoredRoleImages $listed $without $acceptance } finally { $StaleReinstall = $false }
    $staleCached = Get-RoleImageCacheFile (Join-Path $FleetDebugRoot 'work\prereq') $digest
    Yes ($out -ccontains $imageName -and [IO.File]::Exists($placed) -and (Sha256File $placed) -ceq $digest -and
      [IO.File]::Exists($staleCached) -and $wire.gets.Count -eq 1 -and $wire.gets[0] -ceq $url) ('store:G6-stale-reinstall-fetches ' + ($wire.gets -join ','))
    [IO.File]::Delete($placed)
    # No repository in the acceptance file: nothing to fetch from.
    [IO.File]::WriteAllText($acceptance, '{}'); $wire.probes = @()
    $out = Add-StoredRoleImages $listed $without $acceptance
    Yes ($out -cnotcontains $imageName -and $wire.probes.Count -eq 0) 'store:no-repository-no-fetch'
    # N5: the clean-up after the prerequisite step keeps the version's image digests.
    $root = Join-Path $WorkParent 'prereq'
    $kept = Join-Path $root $digest
    $unlisted = Join-Path $root ('0' * 64)
    foreach ($dir in @($kept, $unlisted)) { [void][IO.Directory]::CreateDirectory($dir) }
    Remove-UnlistedPrereqCache @{ items = @(); debs = @() } @($digest)
    Yes ([IO.Directory]::Exists($kept) -and -not [IO.Directory]::Exists($unlisted)) 'store:cache-clean-up-keeps-listed-images'
    $boot = $functions['Invoke-Bootstrap']
    Yes ($boot -match '(?s)Add-StoredRoleImages \$firstSums \$present.*Test-AssetSet \$present \$sums \$firstSums \$version \$false') 'store:the-bootstrap-fetches-before-the-asset-set'
    Yes ($boot -match 'Remove-UnlistedPrereqCache \$m @\(') 'store:the-bootstrap-keeps-image-digests'
  } finally {
    $script:From = $keptFrom
    try { [IO.Directory]::Delete($storeTest, $true) } catch { }
  }
}

# ---- the prerequisite manifest: the committed one pins what the drill VM proved (WSL MSI, rootfs, the 16 docker .debs and the five
#      python3.12 .debs whose /usr/bin/python3.12 is the fleet's pin, and the four user-namespace .debs of rootless docker for the Linux
#      runner slots, cbe653ca step 4: uidmap, libsubid4, slirp4netns, libslirp0) and refuses the rest until
#      the coordinator pins it (M6, M7)
$committed = $js.DeserializeObject([IO.File]::ReadAllText((Join-Path (Split-Path -Parent $here) 'prereq-manifest.json')))
$c = Test-PrereqManifest $committed
$unpinned = @($c | Where-Object { $_ -like 'PREREQ_NOT_PINNED:*' } | ForEach-Object { $_.Substring(18) } | Sort-Object)
Yes ($c.Count -eq 0 -and @($committed['items'] | Where-Object { [string]$_['sha256'] -cnotmatch '^[0-9a-f]{64}$' -or -not ($_['bytes'] -gt 0) -or [string]::IsNullOrEmpty([string]$_['url']) }).Count -eq 0) ('prereq:committed-pins-every-item ' + ($c -join ','))
$wslItem = @($committed['items'] | Where-Object { $_['name'] -ceq 'wsl' })[0]
Yes ($wslItem['sha256'] -ceq 'a3505a50f4cc585551d11d9de824ba4375448d7a68f2e71d3fb315fa986fc754' -and $wslItem['version'] -ceq '2.7.13.0' -and $wslItem['kind'] -ceq 'msi') 'prereq:wsl-msi-pinned'
Yes (@($committed['debs']).Count -eq 26 -and @($committed['debs'] | Where-Object { [string]$_['sha256'] -cnotmatch '^[0-9a-f]{64}$' }).Count -eq 0 -and @($committed['debs'] | Where-Object { $_['package'] -ceq 'docker.io' }).Count -eq 1 -and @($committed['debs'] | Where-Object { [string]$_['package'] -cmatch '^(lib)?python3\.12' -and [string]$_['version'] -ceq '3.12.3-1ubuntu0.17' }).Count -eq 5) 'prereq:26-debs-pinned'
Yes ($null -eq (Get-Key $committed 'aptPins')) 'prereq:no-apt-resolution'
# cbe653ca step 4 rework (PLAN-cbe653ca-s4-blockers item 3): the rootless docker packages (and Ubuntu's rootlesskit) are the Linux runner
#   slots' distribution's, target runner-host: whimwren-runner-slots --prepare-host installs them there; first-host-prep.sh (the resident
#   distribution's) leaves exactly those out of its dpkg -i
$runnerHost = @($committed['debs'] | Where-Object { [string](Get-Key $_ 'target') -ceq 'runner-host' } | ForEach-Object { [string]$_['package'] } | Sort-Object)
$prepText = [IO.File]::ReadAllText((Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'linux\first-host-prep.sh'))
$prepSkip = if ($prepText -cmatch '(?m)^RUNNER_HOST_PACKAGES=\(([a-z0-9 .+-]+)\)$') { @($Matches[1] -split ' ' | Where-Object { $_ } | Sort-Object) } else { @() }
Yes (($runnerHost -join ',') -ceq 'libslirp0,libsubid4,rootlesskit,slirp4netns,uidmap' -and ($prepSkip -join ',') -ceq ($runnerHost -join ',') -and
  @($committed['debs'] | Where-Object { $null -ne (Get-Key $_ 'target') -and [string](Get-Key $_ 'target') -cne 'runner-host' }).Count -eq 0) ('prereq:runner-host-debs-not-in-first-host-prep ' + ($runnerHost -join ',') + ' / ' + ($prepSkip -join ','))
# 4d2db214: PowerShell 7's MSI is one more pinned item, installed in the host preparation's one UAC (first-install-host.ps1, tools step)
$pwshItems = @($committed['items'] | Where-Object { $_['name'] -ceq 'pwsh' })
$pwshCodes = Test-PrereqManifest $committed $PrereqNames $true
Yes ($pwshCodes.Count -eq 0 -and $pwshItems.Count -eq 1 -and $pwshItems[0]['kind'] -ceq 'msi' -and $pwshItems[0]['version'] -ceq '7.6.11' -and
  $pwshItems[0]['sha256'] -ceq '630c66f5d33cc658b30a3d1df597da9a02324a8704f4a912d20a99a09ab9db87' -and $pwshItems[0]['bytes'] -eq 118083584 -and
  $pwshItems[0]['fileName'] -ceq 'PowerShell-7.6.11-win-x64.msi' -and
  $pwshItems[0]['url'] -ceq 'https://github.com/PowerShell/PowerShell/releases/download/v7.6.11/PowerShell-7.6.11-win-x64.msi') ('prereq:pwsh-msi-pinned ' + ($pwshCodes -join ',') + ' items=' + $pwshItems.Count)
# Measured from the pinned ZIPs, including directory entries and the archive's top-level directory (DESK, 2026-11-17).
# Use the bootstrap's default root and stop after the path budget check, before touching the cache on disk.
Case 'cache:default-Windows-path-budget' {
  $measured = @{ node = 125; python = 20; git = 64; 'actions-runner' = 61 }
  $rootAssignment = $ast.EndBlock.Statements | Where-Object {
    $_ -is [Management.Automation.Language.AssignmentStatementAst] -and $_.Left.Extent.Text -ceq '$WorkParent'
  }
  $WorkParent = $rootAssignment.Right.Expression.SafeGetValue()
  function Get-ExtractState([string]$dir, [string]$sourceSha256) { $script:cacheDestination = $dir; throw 'CACHE_PATH_CAPTURED' }
  foreach ($i in @($committed['items'] | Where-Object { $_['kind'] -ceq 'zip' })) {
    $name = [string]$i['name']; $max = Get-Key $i 'maxEntryPathLength'
    Yes ($measured.ContainsKey($name) -and $max -eq $measured[$name]) ('cache:measured-max-entry:' + $name)
    $script:cacheDestination = $null
    Throws { Expand-Cached 'not-read.zip' $name ([string]$i['sha256']) $measured[$name] } 'CACHE_PATH_CAPTURED' ('cache:capture:' + $name)
    $dest = [string]$script:cacheDestination
    $longest = $dest.Length + '.p-00000000'.Length + 1 + $measured[$name]
    Yes ($dest.Length -gt 0 -and $longest -le 259) ('cache:default-path-at-most-259:' + $name + ':' + $longest)
    $expected = Join-Path (Join-Path $WorkParent 'tools') ($name + '-' + [string]$i['sha256'])
    Yes ($dest -ceq $expected) ('cache:short-destination:' + $name)
  }
}
function New-Pinned {
  $m = $js.DeserializeObject([IO.File]::ReadAllText((Join-Path (Split-Path -Parent $here) 'prereq-manifest.json')))
  foreach ($i in @($m['items'])) { if ($null -eq $i['sha256']) { $i['sha256'] = 'e' * 64; $i['bytes'] = 12345 }; if ($null -eq $i['url']) { $i['url'] = 'https://example.invalid/' + $i['fileName'] } }
  $m
}
$m = New-Pinned
Yes ((Test-PrereqManifest $m).Count -eq 0) ('prereq:pinned-passes ' + ((Test-PrereqManifest $m) -join ','))
foreach ($bad in @($null, 0, -1, 1.5, '125', $true, 2147483648L)) {
  $m = New-Pinned; $m['items'][0]['maxEntryPathLength'] = $bad
  Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_ZIP_MAX_ENTRY_PATH_LENGTH:node') ('prereq:invalid-zip-max-entry:' + $bad)
}
$m = New-Pinned; [void]$m['items'][0].Remove('maxEntryPathLength')
Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_ZIP_MAX_ENTRY_PATH_LENGTH:node') 'prereq:missing-zip-max-entry'
$m = New-Pinned; $m['items'][0]['sha256'] = $null
Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_NOT_PINNED:node') 'prereq:null-sha-refused'
$m = New-Pinned; $m['items'][1]['bytes'] = $null
Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_NOT_PINNED:python') 'prereq:null-bytes-refused'
$m = New-Pinned; $m['items'][2]['url'] = 'http://insecure.example/x.zip'
Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_URL:git') 'prereq:https-only'
$m = New-Pinned; $m['items'] = @($m['items'] | Select-Object -Skip 1)
Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_ITEM_NOT_ONCE:node') 'prereq:every-item'
$m = New-Pinned; $m['debs'][3]['sha256'] = $null
Yes ((Test-PrereqManifest $m) -ccontains ('PREREQ_NOT_PINNED:deb:' + $m['debs'][3]['package'])) 'prereq:a-deb-unpinned'
$m = New-Pinned; $m['debs'] = @()
Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_DEBS_SHAPE') 'prereq:debs-required'
$m = New-Pinned; $m['debs'][0]['fileName'] = '../x.deb'
Yes ((Test-PrereqManifest $m) -ccontains ('PREREQ_DEB_FILE_NAME:' + $m['debs'][0]['package'])) 'prereq:deb-file-name'
$m = New-Pinned; @($m['items'] | Where-Object { $_['name'] -ceq 'wsl' })[0]['version'] = 'latest'
Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_WSL_VERSION') 'prereq:wsl-version-exact'
Yes ((Test-PrereqManifest @{ contract = 'x' }) -ccontains 'PREREQ_MANIFEST_SHAPE') 'prereq:contract'

# ---- the last JSON line, the elevated command, the declined UAC
Yes ((Get-LastJsonLine "noise`r`n{`"status`":`"A`"}`r`n`r`n")['status'] -ceq 'A') 'last-json'
Yes ($null -eq (Get-LastJsonLine "{`"status`":`"A`"}`nnot json")) 'last-json:not-json'
Yes ($null -eq (Get-LastJsonLine '')) 'last-json:empty'
# M3: an elevated run is -File with its arguments one by one, each inside the whitelist: no value ever becomes code
$self = 'C:\ProgramData\WhimwrenBootstrap\abc\fleet-node-1.bootstrap.ps1'
$ea = Get-ElevatedArguments $self @('-Stage', 'install', '-Tar', 'C:\x\fleet-node-1.tar', '-ArchiveSha256', ('a' * 64), '-ExpectedOperatorSid', 'S-1-5-21-1-2-3-1000')
Yes ((@($ea) -join ' ') -ceq ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + $self + ' -Stage install -Tar C:\x\fleet-node-1.tar -ArchiveSha256 ' + ('a' * 64) + ' -ExpectedOperatorSid S-1-5-21-1-2-3-1000')) 'elevated:file-and-arguments'
foreach ($bad in @("C:\x';calc;'", 'C:\a b\x.tar', 'C:\x\..\y', '\\server\share\x', 'C:\x\', '$(calc)', 'C:\x"y', '-Stage host')) {
  Throws { Get-ElevatedArguments $self @('-Tar', $bad) } 'BOOTSTRAP_ELEVATED_ARGUMENT_REFUSED:*' ('elevated:refused ' + $bad)
}
Throws { Get-ElevatedArguments 'C:\a b\x.ps1' @() } 'BOOTSTRAP_ELEVATED_ARGUMENT_REFUSED:*' 'elevated:script-path-refused'
Yes ((Test-SafePath 'C:\ProgramData\WhimwrenBootstrap\x.y_z-1') -and -not (Test-SafePath 'C:\a b') -and -not (Test-SafePath 'C:\x\..\y') -and -not (Test-SafePath 'C:\x\') -and -not (Test-SafePath 'x\y')) 'safe-path'
Yes ((Test-SafeArgument ('a' * 64)) -and (Test-SafeArgument 'S-1-5-21-1-2-3-1000') -and (Test-SafeArgument 'host') -and -not (Test-SafeArgument '') -and -not (Test-SafeArgument 'a;b')) 'safe-argument'
# Get-FleetEntryFunctions 是唯一把文件文本变成脚本块的地方（它只接收入口脚本的路径：脚本级常量与解包树里的
# windows\fleet-reinstall-interactive.ps1；test/preserved-install-diagnostics.test.mjs 的点源静态守卫盯着这一点）。除它之外，
# 提权阶段仍然不得从值构造代码。
$entryLoader = [regex]::Match($text, '(?s)function Get-FleetEntryFunctions\([^\r\n]*\r?\n.*?\r?\n\}\r?\n')
$withoutEntryLoader = if ($entryLoader.Success) { $text.Replace($entryLoader.Value, '') } else { $text }
Yes ($entryLoader.Success -and $withoutEntryLoader -notmatch '\[scriptblock\]::Create\(' -and $withoutEntryLoader -notmatch 'EncodedCommand') 'elevated:no-code-built-from-values'
# M2: the accepted inputs are checked non-elevated (install.mjs first-install-check) before the first UAC; P1 gets their pins from it
$main = $text.Substring($text.IndexOf('function Invoke-Bootstrap'))
Yes ($main.IndexOf('first-install-check') -gt 0 -and $main.IndexOf('first-install-check') -lt $main.IndexOf('Invoke-HostElevation $entryScript')) 'm2:check-before-uac-1'
foreach ($p in @("'-KitSha256', [string]`$chk['kitSha256']", "'-ToolchainNodeSha256', [string]`$chk['toolchainNodeSha256']", "'-RegistrarSha256', [string]`$chk['registrarSha256']", "'-ExpectedOperatorSid', `$operator")) { Yes ($main.Contains($p)) ('m2/m4:host-argument ' + $p) }
Yes ($text -notmatch 'CompanionTaskRegistrar\.cs') 'l2:registrar-pin-not-computed-here'
# M4: the elevated stage refuses another account than the one that started the bootstrap
Yes ($null -eq (Test-StageOperator 'S-1-5-21-1-2-3-1000' 'S-1-5-21-1-2-3-1000')) 'm4:same-operator'
Yes ((Test-StageOperator 'S-1-5-21-1-2-3-1009' 'S-1-5-21-1-2-3-1000') -ceq 'ELEVATED_ACCOUNT_IS_NOT_THE_OPERATOR') 'm4:uac-switched-account'
# L1: an extraction is complete only with its marker naming the source's sha256; anything else is set aside and done again
$tmpx = Join-Path ([IO.Path]::GetTempPath()) ('bootstrap-x-' + [Guid]::NewGuid().ToString('N'))
try {
  Yes ((Get-ExtractState $tmpx ('a' * 64)) -ceq 'absent') 'l1:absent'
  [void][IO.Directory]::CreateDirectory($tmpx); [IO.File]::WriteAllText((Join-Path $tmpx 'half.txt'), 'x')
  Yes ((Get-ExtractState $tmpx ('a' * 64)) -ceq 'incomplete') 'l1:no-marker'
  [IO.File]::WriteAllText((Join-Path $tmpx '.bootstrap-complete'), ('b' * 64))
  Yes ((Get-ExtractState $tmpx ('a' * 64)) -ceq 'incomplete') 'l1:other-source'
  [IO.File]::WriteAllText((Join-Path $tmpx '.bootstrap-complete'), ('a' * 64))
  Yes ((Get-ExtractState $tmpx ('a' * 64)) -ceq 'complete') 'l1:complete'
} finally { Remove-Item -LiteralPath $tmpx -Recurse -Force -ErrorAction SilentlyContinue }
Case 'cache:expansion-budget-and-full-hash-integrity' {
  $tempParent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  $WorkParent = [IO.Path]::GetFullPath((Join-Path $tempParent ('cache-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))))
  $script:cacheExpansions = 0
  function Invoke-PrereqTar([string]$LiteralPath, [string]$DestinationPath) {
    $script:cacheExpansions++; $script:cacheDestination = $DestinationPath
    [void][IO.Directory]::CreateDirectory($DestinationPath)
    [IO.File]::WriteAllText((Join-Path $DestinationPath 'payload.txt'), 'extracted')
  }
  try {
    $expected = Join-Path (Join-Path $WorkParent 'tools') ('node-' + $h1)
    $budget = 259 - ($expected.Length + '.p-12345678'.Length + 1)
    $dir = Expand-Cached 'not-read.zip' 'node' $h1 $budget
    Yes ($script:cacheDestination -cmatch ('^' + [regex]::Escape($expected) + '\.p-[0-9a-f]{8}$')) 'cache:partial-destination'
    Yes ($dir -ceq $expected -and $script:cacheDestination.Length + 1 + $budget -eq 259) 'cache:259-accepted'
    Yes (([IO.File]::ReadAllText((Join-Path $dir '.bootstrap-complete'))) -ceq $h1) 'cache:marker-is-full-sha256'
    Yes ((Expand-Cached 'not-read.zip' 'node' $h1 $budget) -ceq $dir -and $script:cacheExpansions -eq 1) 'cache:complete-reused'
    Throws { Expand-Cached 'not-read.zip' 'node' $h1 ($budget + 1) } 'TOOL_CACHE_PATH_TOO_LONG:*' 'cache:260-refused-before-reuse-or-extraction'
    Yes ($script:cacheExpansions -eq 1 -and (Get-ExtractState $dir $h1) -ceq 'complete') 'cache:overlong-has-no-side-effects'
    $collision = $h1.Substring(0, 16) + ('b' * 48)
    Yes ((Get-ExtractState $dir $collision) -ceq 'incomplete') 'cache:same-prefix-different-full-sha-incomplete'
    $again = Expand-Cached 'not-read.zip' 'node' $collision $budget
    Yes ($again -cne $dir -and $script:cacheExpansions -eq 2 -and (Get-ExtractState $again $collision) -ceq 'complete') 'cache:full-sha-path-separates-collision'
    Yes ((Get-ExtractState $dir $h1) -ceq 'complete') 'cache:previous-extraction-preserved'
    [IO.File]::Delete((Join-Path $dir '.bootstrap-complete'))
    Yes ((Expand-Cached 'not-read.zip' 'node' $h1 $budget) -ceq $dir -and $script:cacheExpansions -eq 3 -and
      (Get-ExtractState $dir $h1) -ceq 'complete') 'cache:interrupted-expansion-rebuilt'
    Throws { Expand-Cached 'not-read.zip' 'python' $h2 } 'PREREQ_ZIP_MAX_ENTRY_PATH_LENGTH:python' 'cache:missing-bound-refused'
  } finally {
    if (-not $WorkParent.StartsWith($tempParent, [StringComparison]::OrdinalIgnoreCase) -or $WorkParent -ceq $tempParent) { throw 'CACHE_TEST_CLEANUP_OUTSIDE_TEMP' }
    Remove-Item -LiteralPath $WorkParent -Recurse -Force -ErrorAction SilentlyContinue
  }
}
# L4: a terminating exception of a stage keeps its message in the result
$sf = Get-StageFailure 'host' (New-Object InvalidOperationException('ARCHIVE_CHANGED_BEFORE_ELEVATION'))
Yes ($sf['status'] -ceq 'BOOTSTRAP_STAGE_FAILED' -and $sf['stage'] -ceq 'host' -and $sf['message'] -ceq 'ARCHIVE_CHANGED_BEFORE_ELEVATION' -and $sf['type'] -ceq 'System.InvalidOperationException') 'l4:message-kept'
$stageBody = $text.Substring($text.IndexOf('function Invoke-Stage '))
$stageBody = $stageBody.Substring(0, $stageBody.IndexOf("`nfunction "))
Yes ($stageBody -match 'finally' -and $stageBody -match 'Get-StageFailure' -and $stageBody -match 'Remove-Item -LiteralPath \$stageDir') 'l4:stage-cleans-its-copies'
Yes ($stageBody -match '(?s)finally.+if \(\$clearCredentials\).+Clear-CredentialDirectory' -and
  $main -notmatch "Invoke-Elevated 'cleanup'" -and $lifecycleText -notmatch "Invoke-Elevated 'cleanup'") 'l3:single-stage-clears-credential-staging'
# The formal path reports which inventory items failed, exactly as the debug round does:
# the assignment may not sit under any $DebugBase condition (task 98440358).
$stageAst = [Management.Automation.Language.Parser]::ParseInput($stageBody, [ref]$null, [ref]$null)
$inventoryReport = $stageAst.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and
  $n.Left.Extent.Text -ceq '$f.inventoryFailures' }, $true)
$inventoryGuarded = $false
if ($null -ne $inventoryReport) {
  for ($parent = $inventoryReport.Parent; $null -ne $parent; $parent = $parent.Parent) {
    if ($parent -is [Management.Automation.Language.IfStatementAst] -and
        @($parent.Clauses | Where-Object { $_.Item1.Extent.Text -match 'DebugBase' }).Count) { $inventoryGuarded = $true }
  }
}
Yes ($null -ne $inventoryReport -and -not $inventoryGuarded -and
  $stageBody -match "Get-Key \`$context 'debugInventoryFailures'") 'l4:formal-failure-carries-inventory-failures'
# The failure report carries the inventory items as they are, one item or several, and never throws (task fa6c69d0):
# Get-Key unrolls a List, so the report may not call List methods on what it returns.
$inventoryLines = @($stageBody -split "`n" | Where-Object { $_ -match '^\s*(\$inventoryFailures = |if \(\$inventoryFailures)' })
Yes ($inventoryLines.Count -eq 2) 'l4:inventory-report-lines-found'
$inventoryReportBlock = [scriptblock]::Create(($inventoryLines -join "`n"))
foreach ($items in @(@(), @('python: missing'), @('python: missing', 'node: version'))) {
  $got = & {
    $context = @{ debugInventoryFailures = New-Object 'Collections.Generic.List[object]' }
    foreach ($i in $items) { $context.debugInventoryFailures.Add($i) }
    $f = @{}
    try { . $inventoryReportBlock; if ($f.Contains('inventoryFailures')) { 'set:' + (@($f['inventoryFailures']) -join '|') } else { 'unset' } }
    catch { 'threw:' + $_.Exception.Message }
  }
  $want = if ($items.Count) { 'set:' + ($items -join '|') } else { 'unset' }
  Yes ($got -ceq $want) ('l4:inventory-report-' + $items.Count + '-items (got: ' + $got + ')')
}
Yes (-not (Test-UacDeclined (New-Object ComponentModel.Win32Exception(2)))) 'uac:other-error'
# T1 (PLAN-6570f9a0 1.2, 2.3): a real ShellExecuteEx failure that comes before any UAC prompt (an existing file, a verb no file type
# has), once through Start-Process -Verb and once through bootstrap's Start-ShellRunAs. Windows PowerShell 5.1's Start-Process turns the
# Win32 error into an InvalidOperationException with the system's text and no inner exception, so Test-UacDeclined never saw the
# 12-11 field declines; Start-ShellRunAs keeps the Win32Exception with the system's own code (1155 here, 1223 for a declined prompt).
Case 'uac: a real ShellExecuteEx failure keeps its Win32 code' {
  $probe = Join-Path ([IO.Path]::GetTempPath()) ('shell-verb-' + [Guid]::NewGuid().ToString('N') + '.txt')
  [IO.File]::WriteAllText($probe, 'x')
  $chain = { param($e) while ($null -ne $e) { $e; $e = $e.InnerException } }   # the exception and its inner ones, outermost first
  try {
    $old = $null
    try { $null = Start-Process -FilePath $probe -Verb 'WhimwrenNoSuchVerb' -PassThru } catch { $old = $_.Exception }
    $oldChain = @(& $chain $old)
    [Console]::Out.WriteLine('uac:start-process-chain ' + (@($oldChain | ForEach-Object { $_.GetType().FullName }) -join ' > '))
    Yes ($null -ne $old -and @($oldChain | Where-Object { $_ -is [ComponentModel.Win32Exception] }).Count -eq 0) 'uac:start-process-drops-the-win32-error'
    if (-not $functions.ContainsKey('Start-ShellRunAs')) { throw 'Start-ShellRunAs missing' }
    . ([scriptblock]::Create($functions['Start-ShellRunAs']))
    $new = $null
    try { $null = Start-ShellRunAs $probe @() 'WhimwrenNoSuchVerb' } catch { $new = $_.Exception }
    $win32 = @(@(& $chain $new) | Where-Object { $_ -is [ComponentModel.Win32Exception] })
    [Console]::Out.WriteLine('uac:start-shell-runas-chain ' + (@(& $chain $new | ForEach-Object { $_.GetType().FullName }) -join ' > '))
    # The same system error both ways: the code's own text is what Start-Process printed.
    Yes ($win32.Count -eq 1 -and $win32[0].NativeErrorCode -eq 1155 -and $null -ne $old -and
      $old.Message.Contains((New-Object ComponentModel.Win32Exception($win32[0].NativeErrorCode)).Message)) 'uac:start-shell-runas-keeps-the-win32-code'
    Yes (-not (Test-UacDeclined $new)) 'uac:another-win32-code-is-no-decline'
  } finally { [IO.File]::Delete($probe) }
}

# 7ff9b7b6 T4 (PLAN-7ff9b7b6 3, 4; 048768df): the elevated stage's console is started by Start-ShellRunAs. A visible console that the
# Owner clicks into a selection (here: the mark command, WM_SYSCOMMAND 0xFFF2, sent to it) blocks every write to it, and the install
# with it (12-11: frozen 17 minutes after INSTALLING). The stage is started here with the 'open' verb (never a UAC prompt), as a probe
# that writes one console line per beat the test asks for; the mark command goes to its console window when the Owner could see it,
# and the beats must go on. Precondition, first: a visible console window does freeze on that command on this host; where it does
# not, T4 is not counted. No clock and no sleep: the beats are named events, a beat not answered within its wait is a frozen console.
Case 'window: the elevated stage has no console the Owner can click into a freeze' {
  if (-not ('WhimwrenT4.Window' -as [type])) {
    Add-Type -Namespace WhimwrenT4 -Name Window -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);
[DllImport("user32.dll")] public static extern System.IntPtr SendMessageTimeout(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l, uint flags, uint wait, out System.IntPtr result);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
'@
  }
  . ([scriptblock]::Create($functions['Start-ShellRunAs']))
  $dir = Join-Path ([IO.Path]::GetTempPath()) ('window-freeze-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($dir)
  $probe = Join-Path $dir 'probe.ps1'
  # The probe: its console window and whether it is visible, then one console line (and one byte in a file) for each beat asked;
  # it ends by itself (exit 0) on the stop event, or when no beat is asked for a minute.
  [IO.File]::WriteAllText($probe, @'
param([string]$Out, [string]$Tag)
Add-Type -Namespace WhimwrenT4 -Name Probe -MemberDefinition @"
[DllImport("kernel32.dll")] public static extern System.IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
"@
$open = { param([string]$name) [Threading.EventWaitHandle]::OpenExisting($Tag + '-' + $name) }
$ready = & $open 'ready'; $ask = & $open 'ask'; $done = & $open 'done'; $stop = & $open 'stop'
$h = [WhimwrenT4.Probe]::GetConsoleWindow()
[IO.File]::WriteAllText($Out + '.info', ('{0} {1}' -f [long]$h, [WhimwrenT4.Probe]::IsWindowVisible($h)))
[void]$ready.Set()
$i = 0
while ([Threading.WaitHandle]::WaitAny([Threading.WaitHandle[]]@($stop, $ask), 60000) -eq 1) {
  $i++; [Console]::Out.WriteLine('beat ' + $i); [IO.File]::AppendAllText($Out, '.'); [void]$done.Set()
}
exit 0
'@)
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $probeArguments = { param([string]$out, [string]$tag) @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $probe + '"'), '-Out', ('"' + $out + '"'), '-Tag', $tag) }
  $watch = { param([string]$name, [scriptblock]$start)
    $out = Join-Path $dir $name
    $tag = 'Local\whimwren-t4-' + [Guid]::NewGuid().ToString('N')
    $ev = @{}
    foreach ($k in @('ready', 'ask', 'done')) { $ev[$k] = New-Object Threading.EventWaitHandle($false, [Threading.EventResetMode]::AutoReset, ($tag + '-' + $k)) }
    $ev.stop = New-Object Threading.EventWaitHandle($false, [Threading.EventResetMode]::ManualReset, ($tag + '-stop'))
    # One beat: asked, and answered within 3 seconds (a console line blocked by a selection is not).
    $beat = { [void]$ev.ask.Set(); $ev.done.WaitOne(3000) }
    $r = @{ started = $false; visible = $null; hwnd = 0L; posted = $false; before = 0; after = 0; advanced = $false; exited = $false }
    $p = & $start $out $tag
    try {
      if ($ev.ready.WaitOne(20000)) {
        $info = ([IO.File]::ReadAllText($out + '.info')) -split ' '
        $r.started = $true; $r.hwnd = [long]$info[0]; $r.visible = $info[1] -ceq 'True'
        if (& $beat) { $r.before = 1 }
        $h = [IntPtr]$r.hwnd
        # The Owner's click: only a window the Owner can see. Sent, not posted: the beats after it run with the selection on.
        if ($h -ne [IntPtr]::Zero -and [WhimwrenT4.Window]::IsWindowVisible($h)) {
          $answer = [IntPtr]::Zero
          [void][WhimwrenT4.Window]::SendMessageTimeout($h, 0x0112, [IntPtr]0xFFF2, [IntPtr]::Zero, 2, 5000, [ref]$answer)
          $r.posted = $true
        }
        for ($k = 0; $k -lt 3; $k++) { if (& $beat) { $r.after++ } else { break } }
        $r.advanced = $r.before -eq 1 -and $r.after -eq 3
        # Esc ends a selection; the probe then sees the stop event and ends by itself.
        if ($r.posted) { [void][WhimwrenT4.Window]::PostMessage($h, 0x0100, [IntPtr]0x1B, [IntPtr]::Zero) }
      }
    } finally {
      [void]$ev.stop.Set()
      $r.exited = $p.WaitForExit(10000)
      if (-not $r.exited) {
        # Still frozen: this run's own processes, by id (its console host's children first).
        $ids = @(@(Get-CimInstance Win32_Process -Filter ("ParentProcessId=" + $p.Id) | ForEach-Object { [int]$_.ProcessId }) + $p.Id)
        foreach ($id in $ids) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
      }
      foreach ($k in @($ev.Keys)) { $ev[$k].Dispose() }
    }
    $r
  }
  try {
    $pre = & $watch 'precondition' { param($out, $tag)
      $si = New-Object Diagnostics.ProcessStartInfo
      $si.FileName = Join-Path $env:SystemRoot 'System32\conhost.exe'
      $si.Arguments = ('"' + $ps + '" ' + ((& $probeArguments $out $tag) -join ' '))
      $si.UseShellExecute = $true; $si.Verb = 'open'; $si.WindowStyle = [Diagnostics.ProcessWindowStyle]::Minimized
      [Diagnostics.Process]::Start($si)
    }
    $run = & $watch 'elevated-stage' { param($out, $tag) Start-ShellRunAs $ps (& $probeArguments $out $tag) 'open' }
    $evidenceLine = "precondition: started=$($pre.started) visible=$($pre.visible) posted=$($pre.posted) beats=$($pre.before)+$($pre.after); " +
      "stage: started=$($run.started) visible=$($run.visible) posted=$($run.posted) beats=$($run.before)+$($run.after) exited=$($run.exited)"
    [Console]::Out.WriteLine('window:T4 ' + $evidenceLine)
    Yes ($run.started -and $run.visible -eq $false) ('window:elevated-stage-console-is-not-visible (' + $evidenceLine + ')')
    if ($pre.started -and $pre.posted -and $pre.before -eq 1 -and -not $pre.advanced) {
      Yes ($run.started -and $run.advanced) ('window:elevated-stage-keeps-running-after-the-owner-clicks (' + $evidenceLine + ')')
    } else {
      [Console]::Out.WriteLine('window:T4-precondition-not-reproduced: a visible console kept running after the mark command, so the click check is not counted on this host')
    }
  } finally { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
}
# 7ff9b7b6 T5 (PLAN-7ff9b7b6 3): the Owner's own window (the non-elevated bootstrap) turns quick edit off as its first step: a child in a
# console of its own sets quick edit on, loads Disable-FleetConsoleQuickEdit from bootstrap.ps1 by AST, calls it and reads the mode back.
Case 'window: the non-elevated entry turns quick edit off first' {
  $bootstrapFile = Join-Path (Split-Path -Parent $here) 'bootstrap.ps1'
  Yes ([IO.File]::ReadAllText($bootstrapFile) -match '(?s)else \{\s*Disable-FleetConsoleQuickEdit\s*\r?\n\s*\$script:BootstrapBound = \$PSBoundParameters') 'window:quick-edit-off-is-the-entry''s-first-step'
  $dir = Join-Path ([IO.Path]::GetTempPath()) ('quick-edit-' + [Guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($dir)
  $child = Join-Path $dir 'child.ps1'
  $out = Join-Path $dir 'mode.txt'
  [IO.File]::WriteAllText($child, @'
param([string]$Bootstrap, [string]$Out)
Add-Type -Namespace WhimwrenT5 -Name Console -MemberDefinition @"
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern System.IntPtr CreateFileW(string n, uint a, uint s, System.IntPtr sa, uint d, uint f, System.IntPtr t);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(System.IntPtr h, out uint m);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(System.IntPtr h, uint m);
[DllImport("kernel32.dll")] public static extern bool CloseHandle(System.IntPtr h);
"@
$mode = { $h = [WhimwrenT5.Console]::CreateFileW('CONIN$', [uint32]3221225472, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)
  try { $m = [uint32]0; [void][WhimwrenT5.Console]::GetConsoleMode($h, [ref]$m); $m } finally { [void][WhimwrenT5.Console]::CloseHandle($h) } }
$h = [WhimwrenT5.Console]::CreateFileW('CONIN$', [uint32]3221225472, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero)
$m = [uint32]0; [void][WhimwrenT5.Console]::GetConsoleMode($h, [ref]$m); [void][WhimwrenT5.Console]::SetConsoleMode($h, ($m -bor 0xC0)); [void][WhimwrenT5.Console]::CloseHandle($h)
$set = & $mode
$f = [Management.Automation.Language.Parser]::ParseFile($Bootstrap, [ref]$null, [ref]$null).FindAll({ param($a)
  $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -ceq 'Disable-FleetConsoleQuickEdit' }, $true) | Select-Object -First 1
$called = 'missing'
if ($f) { . ([scriptblock]::Create($f.Extent.Text)); try { Disable-FleetConsoleQuickEdit; $called = 'called' } catch { $called = 'threw' } }
[IO.File]::WriteAllText($Out, ('{0} {1} {2}' -f $set, (& $mode), $called))
exit 0
'@)
  try {
    $si = New-Object Diagnostics.ProcessStartInfo
    $si.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $si.Arguments = ('-NoProfile -ExecutionPolicy Bypass -File "' + $child + '" -Bootstrap "' + $bootstrapFile + '" -Out "' + $out + '"')
    $si.UseShellExecute = $true; $si.Verb = 'open'; $si.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $p = [Diagnostics.Process]::Start($si)
    if (-not $p.WaitForExit(60000)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    $got = $(if ([IO.File]::Exists($out)) { [IO.File]::ReadAllText($out) -split ' ' } else { @('0', '0', 'no-result') })
    $set = [uint32]$got[0]; $after = [uint32]$got[1]
    Yes ($got[2] -ceq 'called' -and ($set -band 0xC0) -eq 0xC0 -and ($after -band 0x40) -eq 0 -and ($after -band 0x80) -ne 0) (
      'window:quick-edit-cleared-and-extended-flags-set (got: ' + ($got -join ' ') + ')')
    # No console of its own (this test's host may have none): nothing is done and nothing is thrown.
    if ($functions.ContainsKey('Disable-FleetConsoleQuickEdit')) {
      . ([scriptblock]::Create($functions['Disable-FleetConsoleQuickEdit']))
      $threw = try { Disable-FleetConsoleQuickEdit; $false } catch { $true }
      Yes (-not $threw) 'window:quick-edit-off-never-throws'
    } else { Yes $false 'present:Disable-FleetConsoleQuickEdit' }
  } finally { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
}

# ---- independent review of 29c53c38c (REPORT-api-review-first-install.md)
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('bootstrap-review-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($tmp)
$evidence = [ordered]@{}
try {
  # H1: the elevated stage reads its child (P1, the launcher) with stdout and stderr apart. Under $ErrorActionPreference = 'Stop' a line
  # on stderr must neither end the stage nor lose the child's verdict: the launcher prints its terminal and then throws (Stop-Launch).
  $child = Join-Path $tmp 'child.ps1'
  [IO.File]::WriteAllText($child, "param([switch]`$RunApprovedInstall, [switch]`$Grandchild)`r`n`$ErrorActionPreference = 'Stop'`r`n" +
    "[Console]::Error.WriteLine('noise on stderr')`r`n" +
    "if (`$Grandchild) { `$null = cmd.exe /c 'echo grandchild-stderr 1>&2'; '{`"status`":`"FIRST_INSTALL_HOST_READY`"}'; exit 0 }`r`n" +
    "'{`"status`":`"STOPPED`",`"code`":`"LINUX_PHASE_B_NOT_COMPLETED`"}'`r`nthrow 'Stop-Launch: LINUX_PHASE_B_NOT_COMPLETED'`r`n", (New-Object Text.UTF8Encoding($false)))
  $childArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $child)
  Case 'debug-stage:an empty or null override removes the inherited variable' {
    . ([scriptblock]::Create($functions['Invoke-NonElevated']))
    $probe = Join-Path $tmp 'environment.ps1'
    [IO.File]::WriteAllText($probe, @'
$names = @(Get-ChildItem Env: | ForEach-Object Name)
[pscustomobject]@{ status = 'ENVIRONMENT_OBSERVED'; nodeOptions = ($names -contains 'NODE_OPTIONS'); nodePath = ($names -contains 'NODE_PATH'); value = $env:WHIMWREN_STAGE_TEST_VALUE } | ConvertTo-Json -Compress
'@)
    $names = @('NODE_OPTIONS', 'NODE_PATH')
    $old = @{}
    foreach ($name in $names) { $old[$name] = [Environment]::GetEnvironmentVariable($name) }
    try {
      foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, 'inherited-fixture') }
      $probeArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $probe)
      $overrides = @{ NODE_OPTIONS = ''; NODE_PATH = $null; WHIMWREN_STAGE_TEST_VALUE = 'forwarded-fixture' }
      foreach ($run in @((Invoke-StageChild $PowerShellExe $probeArgs 20 $null $overrides), (Invoke-NonElevated $PowerShellExe $probeArgs $overrides))) {
        Yes ($run.exit -eq 0 -and (Get-Key $run.last 'status') -ceq 'ENVIRONMENT_OBSERVED') 'debug-stage:child-observed-environment'
        Yes ((Get-Key $run.last 'nodeOptions') -eq $false) 'debug-stage:NODE_OPTIONS-is-absent'
        Yes ((Get-Key $run.last 'nodePath') -eq $false) 'debug-stage:NODE_PATH-is-absent'
        Yes ((Get-Key $run.last 'value') -ceq 'forwarded-fixture') 'debug-stage:nonempty-override-is-preserved'
      }
      Yes ($env:NODE_OPTIONS -ceq 'inherited-fixture' -and $env:NODE_PATH -ceq 'inherited-fixture') 'debug-stage:parent-environment-is-preserved'
    } finally { foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $old[$name]) } }
  }
  # 12-07 的 preflight：Invoke-StageChild 自己拼命令行，空值成了空 token（-ExpectedOperatorSid 后没有值，powershell.exe -File 报
  # MissingArgument），结尾反斜杠和引号也会错。值现在一律走 ConvertTo-FleetCommandLine（CommandLineToArgvW/MSVCRT 规则）：
  # 每个值必须原样到达子进程；不能编码的值在启动子进程之前按名拒绝（用一个不存在的子进程证明拒绝先发生）。
  Case 'stage-child:argument-values-round-trip-and-refusals-are-named' {
    $argvScript = Join-Path $tmp 'argv.js'
    [IO.File]::WriteAllText($argvScript, "console.log(JSON.stringify(process.argv.slice(2)))`r`n")
    $node = (Get-Command node.exe).Source
    $values = @('', 'a b', 'x"y', 'C:\a b\', 'a\"b', 'C:\dir\')
    $run = Invoke-StageChild $node (@($argvScript) + $values) 20
    $got = @()
    if ([string]$run.stdout) {
      try { $got = @((New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject(([string]$run.stdout).Trim())) } catch { $got = @() }
    }
    Yes ($run.exit -eq 0 -and $got.Count -eq $values.Count -and ($got -join '|') -ceq ($values -join '|')) ('stage-child:values-round-trip got=' + ($got -join '|'))
    $never = Join-Path $tmp 'never-started-child.exe'
    $cases = New-Object Collections.Generic.List[object]
    $cases.Add(@('a', [object[]]@('b', 'c')))
    $cases.Add(@('a', $null))
    $cases.Add(@('-Kit', '1', '-Kit', '2'))
    foreach ($case in $cases) {
      $failed = $null
      try { $null = Invoke-StageChild $never (@($argvScript) + @($case)) 20 } catch { $failed = $_.Exception.Message }
      Yes ($failed -like 'STAGE_CHILD_ARGUMENT_REFUSED:*') ('stage-child:refused-before-the-child-starts got=' + $failed)
    }
  }
  # 绑定阶段的失败要在安装记录里说清是哪种、哪个参数（12-07 只有 STAGE_CHILD_FAILED）。errorId 只收白名单里的值；parameter
  # 只记和我们传入的 -Name 完全相同的名字，不留 stderr 原文。
  Case 'stage-child:binding-failures-name-their-error-and-parameter' {
    $bound = Join-Path $tmp 'bound.ps1'
    [IO.File]::WriteAllText($bound, "param([switch]`$VerifyInstalledEntry, [string]`$ExpectedOperatorSid, [string]`$ExpectedEntrySha256)`r`n'{`"status`":`"BOUND`"}'`r`n", (New-Object Text.UTF8Encoding($false)))
    $log = Join-Path $tmp 'binding.jsonl'
    $base = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $bound)
    $missing = Invoke-StageChild $PowerShellExe ($base + @('-ExpectedOperatorSid')) 20
    $null = Add-StageChildFailure $missing 'first-install-host.ps1' $log
    $note = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($log))
    Yes ([string](Get-Key $missing 'stderrErrorId') -ceq 'MissingArgument' -and [string](Get-Key $missing 'stderrParameter') -ceq 'ExpectedOperatorSid') ('stage-child:missing-argument got=' + (Get-Key $missing 'stderrErrorId') + '/' + (Get-Key $missing 'stderrParameter'))
    Yes ([string](Get-Key $note 'errorId') -ceq 'MissingArgument' -and [string](Get-Key $note 'parameter') -ceq 'ExpectedOperatorSid') ('stage-child:note-names-the-binding-failure got=' + (ConvertTo-Json $note -Compress))
    # 参数重复：ConvertTo-FleetCommandLine 自己会先拒（(b) 的重复检测），这里换成按引号原样拼接的替身，让子进程自己去撞绑定错误。
    $original = $null
    try { $original = ${function:ConvertTo-FleetCommandLine} } catch { $original = $null }
    Set-Item -Path function:script:ConvertTo-FleetCommandLine -Value { param([object[]]$arguments) (@($arguments | ForEach-Object { '"' + [string]$_ + '"' }) -join ' ') }
    try {
      $twice = Invoke-StageChild $PowerShellExe ($base + @('-ExpectedOperatorSid', 'a', '-ExpectedOperatorSid', 'b')) 20
    } finally {
      if ($original) { Set-Item -Path function:script:ConvertTo-FleetCommandLine -Value $original }
      else { Remove-Item -Path function:script:ConvertTo-FleetCommandLine -ErrorAction SilentlyContinue }
    }
    Yes ([string](Get-Key $twice 'stderrErrorId') -ceq 'ParameterAlreadyBound') ('stage-child:parameter-already-bound got=' + (Get-Key $twice 'stderrErrorId'))
    $positional = Join-Path $tmp 'positional.ps1'
    [IO.File]::WriteAllText($positional, "[CmdletBinding(PositionalBinding = `$false)]`r`nparam([string]`$X)`r`n'{`"status`":`"BOUND`"}'`r`n", (New-Object Text.UTF8Encoding($false)))
    $extra = Invoke-StageChild $PowerShellExe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $positional, 'a') 20
    Yes ([string](Get-Key $extra 'stderrErrorId') -ceq 'PositionalParameterNotFound') ('stage-child:positional-parameter-not-found got=' + (Get-Key $extra 'stderrErrorId'))
  }
  Case 'debug-stage:stable failures survive without raw stderr or credential suffixes' {
    $DebugBase = 'fixture'
    $probe = Join-Path $tmp 'refusal.ps1'
    [IO.File]::WriteAllText($probe, @'
param([string]$Code)
[Console]::Error.WriteLine('unstructured warning containing FLEET_UNRELATED_CODE')
throw $Code
'@)
    $log = Join-Path $tmp 'refusal.jsonl'
    foreach ($item in @(
        @('ENVIRONMENT_INJECTION_REFUSED:NODE_OPTIONS,DOTNET_StartupHooks', 'ENVIRONMENT_INJECTION_REFUSED:NODE_OPTIONS,DOTNET_StartupHooks', 'ENVIRONMENT_INJECTION_REFUSED'),
        @('ELEVATED_HOST_LOADED_USER_MODULE:FixtureTools@C:\Private\fixture', 'ELEVATED_HOST_LOADED_USER_MODULE:FixtureTools', 'ELEVATED_HOST_LOADED_USER_MODULE'),
        @('OWNER_ACCOUNT_REQUIRED', 'OWNER_ACCOUNT_REQUIRED', 'OWNER_ACCOUNT_REQUIRED'),
        @('FLEET_CARRIER_MISSING:ciToken', 'FLEET_CARRIER_MISSING:ciToken', 'FLEET_CARRIER_MISSING:ciToken'),
        @('CREDENTIAL_REFUSED:PRIVATE_FIXTURE_VALUE', 'CREDENTIAL_REFUSED', 'CREDENTIAL_REFUSED'))) {
      $run = Invoke-StageChild $PowerShellExe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $probe, $item[0]) 20
      Yes ($run.exit -ne 0 -and $run.stderrCode -ceq $item[1]) ('debug-stage:stderr-code-' + $item[2] + ' got=' + $run.stderrCode)
      Yes ((Add-StageChildFailure $run 'launcher' $log) -ceq $item[2]) ('debug-stage:summary-code-' + $item[2])
      $lines = @([IO.File]::ReadAllLines($log, [Text.Encoding]::UTF8))
      $published = @(Get-FleetDebugLogTail $lines)
      Yes ((Get-Key $published[-1] 'stderrCode') -ceq $item[1]) ('debug-stage:published-code-' + $item[2])
    }
    Yes ([IO.File]::ReadAllText($log) -cnotmatch 'PRIVATE_FIXTURE_VALUE|C:\\Private|FLEET_UNRELATED_CODE') 'debug-stage:no-raw-stderr-in-log'
  }
  Case 'h1:a-launcher-that-stops-keeps-its-terminal' {
    $r = Invoke-StageChild $PowerShellExe ($childArgs + '-RunApprovedInstall') 300
    Yes ($r.exit -eq 1 -and [string](Get-Key $r.last 'status') -ceq 'STOPPED' -and [string](Get-Key $r.last 'code') -ceq 'LINUX_PHASE_B_NOT_COMPLETED') ('h1:terminal-kept exit=' + $r.exit + ' last=' + (ConvertTo-Json $r.last -Compress))
    Yes (-not $r.stderr -and -not $r.stderrCode) 'h1:unclassified-stderr-is-not-carried-forward'
    Yes ([string]$r.stdout -notmatch 'noise on stderr') 'h1:stdout-is-only-stdout'
  }
  Case 'h1:a-grandchild-on-stderr-does-not-end-the-host-stage' {
    $r = Invoke-StageChild $PowerShellExe ($childArgs + '-Grandchild') 300
    Yes ($r.exit -eq 0 -and [string](Get-Key $r.last 'status') -ceq 'FIRST_INSTALL_HOST_READY') ('h1:grandchild exit=' + $r.exit + ' stdout=' + $r.stdout + ' stderr=' + $r.stderr)
  }
  # Defect 0e004509 (Fable ruling 11-19 renew-key, "branch two, two points" 1): a stage child's lines reach the stage's output file as it
  # prints them (appended and flushed line by line), the verdict last; a child still running at the limit, or one that printed no verdict,
  # gives the lines it printed, never nothing. Before: ReadToEndAsync held them all until the child ended, and the file was written once.
  $slow = Join-Path $tmp 'slow-child.ps1'
  [IO.File]::WriteAllText($slow, "'{`"name`":`"stage`",`"result`":`"ok`",`"rejectCode`":null,`"detail`":null}'`r`n'{`"name`":`"v1-base`",`"result`":`"ok`",`"rejectCode`":null,`"detail`":null}'`r`nStart-Sleep -Seconds 25`r`n'{`"status`":`"FIRST_INSTALL_HOST_READY`"}'`r`n", (New-Object Text.UTF8Encoding($false)))
  Case 'stage-lines:a-child-at-the-limit-gives-the-lines-it-printed' {
    $out = Join-Path $tmp 'stage-result.txt'
    $r = Invoke-StageChild $PowerShellExe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $slow) 6 $out
    Yes ($r.timedOut -eq $true) 'stage-lines:timed-out'
    Yes ([string]$r.stdout -match '"name":"stage"' -and [string]$r.stdout -match '"name":"v1-base"') ('stage-lines:stdout-so-far ' + $r.stdout)
    $file = if ([IO.File]::Exists($out)) { [IO.File]::ReadAllText($out) } else { '' }
    Yes ($file -match '"name":"stage"' -and $file -match '"name":"v1-base"' -and $file -notmatch 'FIRST_INSTALL_HOST_READY') ('stage-lines:on-disk-while-the-child-runs ' + $file)
    $read = Read-StageResult $out
    Yes ($read.lines.Count -eq 2 -and $null -eq $read.last) ('stage-lines:read-back-no-verdict ' + $read.lines.Count)
  }
  Case 'stage-lines:no-verdict-is-said-by-name' {
    $step = [ordered]@{ exit = 1; timedOut = $false; last = [ordered]@{ name = 'linux'; result = 'failed'; rejectCode = $null; detail = $null } }
    $v = Get-StageVerdict $step 'first-install-host.ps1'
    Yes ([string]$v.status -ceq 'STAGE_CHILD_PRINTED_NO_VERDICT' -and $v.child -ceq 'first-install-host.ps1' -and $v.exit -eq 1) ('stage-lines:a-step-line-is-no-verdict ' + (ConvertTo-Json $v -Compress))
    $ready = [ordered]@{ exit = 0; timedOut = $false; last = [ordered]@{ status = 'FIRST_INSTALL_HOST_READY' } }
    Yes ([string](Get-StageVerdict $ready 'first-install-host.ps1').status -ceq 'FIRST_INSTALL_HOST_READY') 'stage-lines:a-verdict-is-kept'
    Yes ($stageBody -notmatch 'WriteAllLines' -and $stageBody -match 'Add-ResultLine') 'stage-lines:the-stage-appends-never-writes-once'
    $elevated = $functions['Invoke-Elevated']   # 7ff9b7b6: in package-lifecycle.ps1 (bootstrap's size limit)
    Yes ($elevated -match 'Stop-Bootstrap \$step ''STAGE_GAVE_NO_VERDICT''' -and $elevated -match 'Read-StageResult \$result') 'stage-lines:the-entry-names-a-stage-without-a-verdict'
  }
  Case 'h1:the-stages-never-merge-stderr-into-the-verdict' {
    Yes ($stageBody -notmatch '2>&1') 'h1:no-2>&1-in-Invoke-Stage'
    Yes ($stageBody -match 'Invoke-FleetHostChild' -and $functions['Invoke-FirstInstallLauncher'] -match 'Invoke-StageChild \$PowerShellExe' -and
      $functions['Invoke-FirstInstallLauncher'] -notmatch '2>&1') 'h1:host-and-launcher-through-Invoke-StageChild'
    $hostFixture = Join-Path $tmp 'host-ready.ps1'
    [IO.File]::WriteAllText($hostFixture, @'
param([switch]$CheckPreservedConnection)
if (-not $CheckPreservedConnection) { exit 7 }
[Console]::Error.WriteLine('first-install-host.ps1:42 fixture host diagnostic')
[Console]::WriteLine('{"status":"PRESERVED_CONNECTION_CARRIERS_VERIFIED"}')
'@)
    $run = Invoke-FleetHostChild @('-File', $hostFixture, '-CheckPreservedConnection') $null @{}
    Yes ($run.exit -eq 0 -and $run.last.status -ceq 'PRESERVED_CONNECTION_CARRIERS_VERIFIED' -and
      $run.stderr -ceq 'first-install-host.ps1:42' -and $run.stdout -cnotmatch 'fixture host diagnostic') 'h1:host-child-keeps-arguments-verdict-and-safe-stderr'
  }
  # what the pattern H1 replaced does on this host (recorded for the report, not a check): `& powershell -File <child> 2>&1` under Stop
  $old = $null
  try { $ErrorActionPreference = 'Stop'; $o = & $PowerShellExe @($childArgs + '-RunApprovedInstall') 2>&1 | ForEach-Object { [string]$_ }; $old = 'no exception; lines=' + @($o).Count }
  catch { $old = 'threw ' + $_.Exception.GetType().FullName + ': ' + $_.Exception.Message }
  $evidence['oldPatternLauncherStop'] = $old

  Case 'h2:a-left-directory-is-swept' {
    $cd = Join-Path $tmp 'credentials'
    $longSubtree = '\\?\' + $cd + '\' + ('a' * 100) + '\' + ('b' * 100)
    [void][IO.Directory]::CreateDirectory($longSubtree)
    [IO.File]::WriteAllText(($longSubtree + '\resident-upgrade.token'), 'x')
    $c = Clear-CredentialDirectory $cd
    Yes ($c.existed -eq $true -and $c.cleared -eq $true -and -not [IO.Directory]::Exists($cd)) 'h2:swept'
    $c = Clear-CredentialDirectory $cd
    Yes ($c.existed -eq $false -and $c.cleared -eq $true) 'h2:nothing-there'
  }
  Case 'first-install:protected-inputs-verified-before-preparing-host' {
    Yes ($stageBody.IndexOf('Get-ProtectedInstallInputs') -gt 0 -and
      $stageBody.IndexOf('Get-ProtectedInstallInputs') -lt $stageBody.IndexOf('Clear-CredentialDirectory') -and
      $stageBody.IndexOf('Clear-CredentialDirectory') -lt $stageBody.IndexOf('if ($Reset) { $p1Args')) 'first-install:precheck-then-staging-cleanup-then-host'
  }
  Case 'first-install:protected-stage-runs-only-the-verified-launcher' {
    Yes ($stageBody -match 'Invoke-FirstInstallLauncher[^\r\n]+-BeforeLaunch') 'first-install:stage-checkpoints-at-launch-boundary'
    $stage = Join-Path $tmp 'first-install-stage'
    $fixtureLauncher = Join-Path (Join-Path $stage 'prepare') 'launcher.ps1'
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $fixtureLauncher))
    [IO.File]::WriteAllText($fixtureLauncher, '# fixture only')
    $ArchiveSha256 = $h1
    $inputFiles = @{ node = 'fixture-node'; acceptance = (Join-Path $stage 'acceptance.json'); assets = $stage; environment = @{} }
    $calls = New-Object Collections.Generic.List[string]
    $checkpoint = Join-Path $stage 'launcher-checkpoint.fixture'
    $mode = 'refuse'
    function Invoke-StageChild([string]$exe, [string[]]$arguments) {
      $calls.Add($exe)
      if ($exe -ceq 'fixture-node') {
        Yes ($arguments -ccontains '--from' -and $arguments -ccontains $inputFiles.acceptance) 'first-install:prepare-only-protected-inputs'
        if ($mode -ceq 'refuse') { return @{ exit = 1; last = @{ status = 'FLEET_NODE_INSTALL_REFUSED' } } }
        $digest = if ($mode -ceq 'bad-hash') { '0' * 64 } else { Sha256File $fixtureLauncher }
        return @{ exit = 0; last = @{ status = 'FLEET_NODE_FIRST_INSTALL_PREPARED'; launcher = @{ path = $fixtureLauncher; sha256 = $digest } } }
      }
      Yes ([IO.File]::Exists($checkpoint)) 'first-install:launch-checkpoint-precedes-child'
      Yes ($arguments -ccontains $fixtureLauncher -and $arguments -ccontains '-RunApprovedInstall') 'first-install:executes-verified-stage-launcher'
      return @{ exit = 0; last = @{ status = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED' } }
    }
    $run = {
      Invoke-FirstInstallLauncher $stage (Join-Path $stage 'a.tar') (Join-Path $stage 'install.mjs') $inputFiles $null -BeforeLaunch {
        [IO.File]::WriteAllText($checkpoint, 'launcher')
      }
    }
    Yes ((& $run).status -ceq 'FLEET_NODE_INSTALL_REFUSED' -and $calls.Count -eq 1) 'first-install:prepare-refused-stops-before-launcher'
    Yes (-not [IO.File]::Exists($checkpoint)) 'first-install:prepare-refused-keeps-install-checkpoint'
    $calls.Clear(); $mode = 'bad-hash'
    Throws $run 'LAUNCHER_CHANGED' 'first-install:refuses-altered-launcher'
    Yes ($calls.Count -eq 1) 'first-install:altered-launcher-never-runs'
    Yes (-not [IO.File]::Exists($checkpoint)) 'first-install:altered-launcher-keeps-install-checkpoint'
    $calls.Clear(); $mode = 'valid'
    Yes ((& $run).status -ceq 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED' -and $calls.Count -eq 2) 'first-install:same-stage-prepare-and-launch'
  }

  # M2: the toolchain's node.exe is the fleet's controller runtime before the first UAC (the check P1 can no longer undo)
  $good = [ordered]@{ status = 'FIRST_INSTALL_INPUTS_ACCEPTED'; archiveSha256 = $h1; kitSha256 = $h2; controllerNodeSha256 = $h3; toolchainNodeSha256 = $img; registrarSha256 = $h1 }
  Case 'm2:the-controller-node-before-uac-1' {
    # (the function returns its codes as one array, as Test-AssetSet: used as it is, never wrapped in @() again)
    Yes ((Test-FirstInstallCheck $good $h1 $h2 $h3).Count -eq 0) 'm2:accepted'
    Yes ((Test-FirstInstallCheck $good $h1 $h2 ('9' * 64)) -ccontains 'CONTROLLER_NODE_NOT_THE_FLEETS') 'm2:node-differs'
    Yes ((Test-FirstInstallCheck $good ('9' * 64) $h2 $h3) -ccontains 'ARCHIVE_NOT_THE_CHECKED') 'm2:archive-differs'
    Yes ((Test-FirstInstallCheck $good $h1 $null $h3) -ccontains 'KIT_NOT_THE_LISTED') 'm2:no-kit'
    $bad = [ordered]@{}; foreach ($k in @($good.Keys)) { $bad[$k] = $good[$k] }; $bad['registrarSha256'] = 'x'
    Yes ((Test-FirstInstallCheck $bad $h1 $h2 $h3) -ccontains 'PIN_SHAPE:registrarSha256') 'm2:pin-shape'
    $hostAt = $main.IndexOf('Invoke-HostElevation $entryScript')
    Yes ($main.IndexOf('Test-FirstInstallCheck') -gt 0 -and $main.IndexOf('Test-FirstInstallCheck') -lt $hostAt -and $main.IndexOf('Sha256File $nodeExe[0]') -lt $hostAt -and $main.IndexOf('Sha256File $nodeExe[0]') -gt 0) 'm2:checked-before-uac-1'
  }

  # M3: what the elevated stage reads is a local copy in the work directory (an elevated token does not see the user's mapped drives)
  Case 'm3:local-copies-for-the-elevated-stage' {
    $src = Join-Path $tmp 'from'; $wd = Join-Path $tmp 'work'; [void][IO.Directory]::CreateDirectory($src); [void][IO.Directory]::CreateDirectory($wd)
    $a = Join-Path $src 'fleet-node-1.tar'; [IO.File]::WriteAllText($a, 'archive bytes')
    $want = Sha256File $a
    $copy = Copy-ToWork $a $wd $want
    Yes ($copy -ceq (Join-Path $wd 'fleet-node-1.tar') -and (Sha256File $copy) -ceq $want) 'm3:copied-and-held-to-its-hash'
    Throws { Copy-ToWork $a (Join-Path $tmp 'work2') ('0' * 64) } 'LOCAL_COPY_NOT_THE_PINNED:*' 'm3:another-hash-refused'
    Yes ((Test-UnderDirectory $copy $wd) -and -not (Test-UnderDirectory $a $wd) -and -not (Test-UnderDirectory ($wd + 'x\y') $wd)) 'm3:under-the-work-directory'
    $hostArgsAt = $main.IndexOf('$hostInputs = @(')
    $hostArgsText = $main.Substring($hostArgsAt, $main.IndexOf("`n", $main.IndexOf("`n", $hostArgsAt) + 1) - $hostArgsAt)
    Yes ($hostArgsText -notmatch "'-Tar', \`$tar\b" -and $hostArgsText -notmatch "'-PrereqManifest', \`$prereqFile\b") ('m3:host-arguments-are-the-copies ' + $hostArgsText)
    Yes ($main -match 'Copy-ToWork \$tar ' -and $main -match 'Copy-ToWork \$prereqFile ') 'm3:tar-and-manifest-copied'
  }

  # M4: a first install is done only when the M5-b switch moved the distribution to the companion (COMPANION_HEADLESS_QUALIFIED)
  Case 'm4:the-companion-switch-counts-for-a-first-install' {
    $term = { param($s, $c) [ordered]@{ status = $s; companionHeadless = [ordered]@{ ran = $true; status = $c } } }
    Yes ((Get-LauncherVerdict $true (& $term 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED' 'COMPANION_HEADLESS_QUALIFIED')).status -ceq 'BOOTSTRAP_DONE') 'm4:first-install-done'
    Yes ((Get-LauncherVerdict $true (& $term 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED' 'COMPANION_HEADLESS_FELL_BACK')).status -ceq 'BOOTSTRAP_FIRST_INSTALL_COMPANION_SWITCH_NOT_DONE') 'm4:switch-fell-back'
    Yes ((Get-LauncherVerdict $true ([ordered]@{ status = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED' })).status -ceq 'BOOTSTRAP_FIRST_INSTALL_COMPANION_SWITCH_NOT_DONE') 'm4:switch-not-reported'
    Yes ((Get-LauncherVerdict $true (& $term 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED' 'COMPANION_HEADLESS_QUALIFIED')).status -ceq 'BOOTSTRAP_DONE') 'm4:a-verified-paused-first-install-ends-done'
    Yes ((Get-LauncherVerdict $false (& $term 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED' 'COMPANION_HEADLESS_FELL_BACK')).status -ceq 'BOOTSTRAP_DONE') 'm4:a-reinstall-as-before'
    Yes ((Get-LauncherVerdict $true (& $term 'PAUSE_NOT_CONFIRMED' 'COMPANION_HEADLESS_QUALIFIED')).status -ceq 'BOOTSTRAP_LAUNCHER_ENDED') 'm4:not-verified'
    # the launcher prints its terminal with ConvertTo-Json: the switch's status is read from it
    $printed = "x`r`n" + ((& $term 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED' 'COMPANION_HEADLESS_FAILED') | ConvertTo-Json -Depth 6)
    Yes ((Get-LauncherVerdict $true (Get-LastJsonLine $printed)).status -ceq 'BOOTSTRAP_FIRST_INSTALL_COMPANION_SWITCH_NOT_DONE') 'm4:read-from-the-printed-terminal'
    Yes ($main -match 'Get-InstallStageVerdict \$h\.last' -and $functions['Get-InstallStageVerdict'] -match 'Get-LauncherVerdict') 'm4:the-bootstrap-uses-it'
  }

  # M6: a node with a resident (the reinstall) fetches and needs pinned only what its path runs: node, python, git; never the rootfs,
  # the WSL package, the runner, the Linux toolchain node or the .debs
  Case 'm6:the-reinstall-takes-only-what-it-needs' {
    Yes (((Get-NeededPrereqs $false) -join ',') -ceq 'node,python,git') 'm6:reinstall-needs'
    Yes (((Get-NeededPrereqs $true) -join ',') -ceq ($PrereqNames -join ',')) 'm6:first-install-needs-all'
    $c = Test-PrereqManifest $committed (Get-NeededPrereqs $false) $false
    $u = @($c | Where-Object { $_ -like 'PREREQ_NOT_PINNED:*' } | ForEach-Object { $_.Substring(18) } | Sort-Object)
    Yes ($c.Count -eq 0) ('m6:reinstall-committed-pins-pass ' + ($c -join ','))
    $m = New-Pinned; $m['debs'][0]['sha256'] = $null; foreach ($i in @($m['items'])) { if ($i['name'] -ceq 'wsl') { $i['sha256'] = $null } }
    Yes ((Test-PrereqManifest $m (Get-NeededPrereqs $false) $false).Count -eq 0) 'm6:reinstall-ignores-first-install-pins'
    Yes ((Test-PrereqManifest $m) -ccontains 'PREREQ_NOT_PINNED:wsl') 'm6:first-install-still-refuses'
    Yes ($main -match '(?s)Get-NeededPrereqs \$false.*Get-InstallPrereq \$nodeItem.*Get-BootstrapUpgradeRoute.*return.*Get-NeededPrereqs \$true.*\$debDir') 'm6:the-bootstrap-fetches-by-need'
  }

  # R8/R9 (f39cdbc7 D, E): every lane fetches a pinned prerequisite once, into its lane's cache root under its sha256, and takes
  # it from there in each later run; a cached file that is not the pin is fetched again, never used; after the step only the
  # manifest's digests stay. A download has no total deadline.
  Case 'prereq:the cache spans runs in every lane' {
    foreach ($name in @('Get-Prereq', 'Get-InstallPrereq', 'Test-BootstrapElevatedLane', 'Get-PrereqCacheRoot', 'Remove-UnlistedPrereqCache')) {
      if ($functions.ContainsKey($name)) { . ([scriptblock]::Create($functions[$name])) }
    }
    $cacheTest = Join-Path $tmp 'prereq-cache'
    $FleetDebugRoot = Join-Path $cacheTest 'debug'
    $WorkParent = Join-Path $cacheTest 'bootstrap'
    $keptFrom = Get-Variable -Name From -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    $keptPreflight = Get-Variable -Name ReinstallPreflight -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    $script:From = Join-Path $cacheTest 'from'
    [void][IO.Directory]::CreateDirectory($script:From)
    $script:ReinstallPreflight = $null
    $Stage = ''; $StaleReinstall = $false; $DebugRound = $false
    $pinned = [Text.Encoding]::ASCII.GetBytes('pinned prerequisite bytes')
    $digest = [Security.Cryptography.SHA256]::Create()
    $sha = -join ($digest.ComputeHash($pinned) | ForEach-Object { $_.ToString('x2') })
    $digest.Dispose()
    $item = @{ name = 'git'; fileName = 'fixture.zip'; url = 'http://127.0.0.1:9/fixture.zip'; sha256 = $sha; bytes = $pinned.Length }
    $script:downloads = 0
    function Receive-Prereq($item, [string]$partial) { $script:downloads++; [IO.File]::WriteAllBytes($partial, $pinned); @{ state = 'complete' } }
    function New-FleetDebugDirectory([string]$path) { [void][IO.Directory]::CreateDirectory($path) }
    function Stop-Bootstrap($step, $code, $detail) { throw $code }
    try {
      foreach ($lane in @(@{ name = 'formal'; approval = @{ contract = 'fixture' }; root = (Join-Path $FleetDebugRoot 'work\prereq') },
          @{ name = 'window'; approval = $null; root = (Join-Path $WorkParent 'prereq') })) {
        $approval = $lane.approval
        $script:downloads = 0
        $fetch = { param($run)
          $dest = Join-Path $cacheTest ($lane.name + '-run' + $run + '\prereq')
          [void][IO.Directory]::CreateDirectory($dest)
          Get-InstallPrereq $item $dest
        }
        $files = @(foreach ($run in 1..2) { & $fetch $run })
        Yes ($script:downloads -eq 1) ('prereq:' + $lane.name + '-second-run-fetched-again (downloads ' + $script:downloads + ')')
        Yes (@($files | Where-Object { [IO.File]::Exists($_) -and (Sha256File $_) -ceq $sha }).Count -eq 2) ('prereq:' + $lane.name + '-each-run-has-the-file')
        $cached = Join-Path $lane.root ($sha + '\fixture.zip')
        Yes ([IO.File]::Exists($cached)) ('prereq:' + $lane.name + '-cache-root ' + $lane.root)
        if (-not [IO.File]::Exists($cached)) { continue }
        # R9: another length, then the same length with other bytes: fetched again and replaced, never handed on.
        $other = [byte[]]$pinned.Clone(); $other[0] = $other[0] -bxor 1
        foreach ($wrong in @(([Text.Encoding]::ASCII.GetBytes('not the pin')), $other)) {
          $before = $script:downloads
          [IO.File]::Delete($cached)
          [IO.File]::WriteAllBytes($cached, $wrong)
          $file = & $fetch ('wrong' + $before)
          Yes ($script:downloads -eq $before + 1 -and (Sha256File $file) -ceq $sha -and (Sha256File $cached) -ceq $sha) (
            'prereq:' + $lane.name + '-changed-cache-used-or-kept ' + $wrong.Length)
        }
      }
      $approval = @{ contract = 'fixture' }
      $root = Join-Path $FleetDebugRoot 'work\prereq'
      $unlisted = Join-Path $root ('0' * 64)
      $foreign = Join-Path $root 'not-a-digest'
      foreach ($dir in @($unlisted, $foreign)) { [void][IO.Directory]::CreateDirectory($dir) }
      [IO.File]::WriteAllText((Join-Path $unlisted 'old.zip'), 'an earlier manifest')
      Remove-UnlistedPrereqCache @{ items = @($item); debs = @() }
      Yes (-not [IO.Directory]::Exists($unlisted) -and [IO.File]::Exists((Join-Path $root ($sha + '\fixture.zip'))) -and
        [IO.Directory]::Exists($foreign)) 'prereq:unlisted-digests-removed-after-the-step'
      # A digest directory that cannot be removed (a file in it held open) is skipped: the others go, the install goes on.
      $held = Join-Path $root ('1' * 64)
      $other = Join-Path $root ('2' * 64)
      foreach ($dir in @($held, $other)) { [void][IO.Directory]::CreateDirectory($dir); [IO.File]::WriteAllText((Join-Path $dir 'old.zip'), 'old') }
      $lock = [IO.File]::Open((Join-Path $held 'old.zip'), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
      try {
        $went = try { Remove-UnlistedPrereqCache @{ items = @($item); debs = @() }; 'on' } catch { 'threw: ' + $_.Exception.Message }
      } finally { $lock.Dispose() }
      Yes ($went -ceq 'on' -and -not [IO.Directory]::Exists($other) -and [IO.File]::Exists((Join-Path $root ($sha + '\fixture.zip')))) (
        'prereq:a-failed-prune-stops-the-install ' + $went)
      Yes ($main -match '(?s)Get-InstallPrereq \$d \$debDir.*Remove-UnlistedPrereqCache \$m') 'prereq:the-bootstrap-prunes-after-the-step'
      Yes ($functions['Get-Prereq'] -notmatch '\.Elapsed|limitMs' -and $functions['Receive-Prereq'] -notmatch 'limitMs') 'prereq:no-total-download-deadline'
    } finally { $script:From = $keptFrom; $script:ReinstallPreflight = $keptPreflight }
  }

  # Task 4808b116: the plain Install lane made a new 32-hex run directory under C:\ProgramData\WhimwrenBootstrap every run and removed it
  # never (one node held 33.7 GB of them). Before it makes its own, a run removes the earlier runs' directories; when the install is
  # done it removes its own. Only 32-hex names directly under the parent; a link (the directory or anything below it) or a directory
  # a live run holds (.run.lock) is left alone; whatever cannot be removed is skipped and never stops the install.
  Case 'cleanup:earlier-run-directories' {
    foreach ($name in @('Remove-BootstrapWork', 'Remove-BootstrapRunDirectories', 'Remove-BootstrapRunWork')) {
      if (-not $functions.ContainsKey($name)) { throw ($name + ' does not exist') }
      . ([scriptblock]::Create($functions[$name]))
    }
    $base = Join-Path ([IO.Path]::GetTempPath()) ('cb-cleanup-' + [Guid]::NewGuid().ToString('N'))
    $parent = Join-Path $base 'WhimwrenBootstrap'
    $outside = Join-Path $base 'outside-canary'
    try {
      foreach ($d in @($parent, $outside)) { [void][IO.Directory]::CreateDirectory($d) }
      [IO.File]::WriteAllText((Join-Path $outside 'keep.txt'), 'canary')
      $old1 = Join-Path $parent ('a' * 32); $old2 = Join-Path $parent ('0123456789abcdef' * 2)
      $legacy = Join-Path $parent 'reinstall-00000000-0000-4000-8000-000000000001'
      foreach ($d in @($old1, $old2, $legacy)) { [void][IO.Directory]::CreateDirectory((Join-Path $d 'x\tree')); [IO.File]::WriteAllBytes((Join-Path $d 'x\tree\big.bin'), (New-Object byte[] 65536)) }
      $keepers = @((Join-Path $parent ('1' * 64)), (Join-Path $parent 'tools'), (Join-Path $parent 'prereq'),
        (Join-Path $parent 'not-a-run'), (Join-Path $parent ('B' * 32)), (Join-Path $parent ('c' * 31)))
      foreach ($d in $keepers) { [void][IO.Directory]::CreateDirectory($d); [IO.File]::WriteAllText((Join-Path $d 'f.txt'), 'x') }
      $link = Join-Path $parent ('d' * 32)
      $made = New-Item -ItemType Junction -Path $link -Target $outside
      $inner = Join-Path $parent ('e' * 32)
      [void][IO.Directory]::CreateDirectory($inner)
      $made = New-Item -ItemType Junction -Path (Join-Path $inner 'inside-link') -Target $outside
      $held = Join-Path $parent ('f' * 32)
      [void][IO.Directory]::CreateDirectory($held)
      $lock = [IO.File]::Open((Join-Path $held '.run.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
      try { $went = try { $null = @(Remove-BootstrapRunDirectories $parent $null); 'on' } catch { 'threw: ' + $_.Exception.Message } } finally { $lock.Dispose() }
      Yes ($went -ceq 'on') ('cleanup:does-not-throw ' + $went)
      Yes (-not [IO.Directory]::Exists($old1) -and -not [IO.Directory]::Exists($old2) -and -not [IO.Directory]::Exists($legacy)) 'cleanup:earlier-run-and-legacy-reinstall-directories-removed'
      Yes (@($keepers | Where-Object { -not [IO.Directory]::Exists($_) }).Count -eq 0) 'cleanup:other-directories-kept (shared caches, other names)'
      Yes ([IO.Directory]::Exists($link) -and [IO.Directory]::Exists($inner) -and [IO.File]::Exists((Join-Path $outside 'keep.txt')) -and
        [IO.File]::ReadAllText((Join-Path $outside 'keep.txt')) -ceq 'canary') 'cleanup:a-link-is-never-followed-or-removed'
      Yes ([IO.Directory]::Exists($held)) 'cleanup:a-directory-a-live-run-holds-is-kept'
      # the work directory of this run goes only when the install is done, and only when the run holds its lock (not the delivery lane's)
      $mine = Join-Path $parent ('9' * 32)
      [void][IO.Directory]::CreateDirectory($mine); [IO.File]::WriteAllText((Join-Path $mine 'f.txt'), 'x')
      $script:Work = $mine
      $script:RunLock = [IO.File]::Open((Join-Path $mine '.run.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
      Yes (-not (Remove-BootstrapWork $mine $true)) 'cleanup:held-by-this-run-while-it-holds-the-lock'
      Remove-BootstrapRunWork
      Yes (-not [IO.Directory]::Exists($mine)) 'cleanup:own-work-directory-removed-when-done'
      $script:Work = $held; $script:RunLock = $null
      Remove-BootstrapRunWork
      Yes ([IO.Directory]::Exists($held)) 'cleanup:a-directory-this-run-does-not-hold-is-not-removed-by-the-exit'
    } finally {
      $script:Work = $null; $script:RunLock = $null
      foreach ($j in @((Join-Path $parent ('d' * 32)), (Join-Path (Join-Path $parent ('e' * 32)) 'inside-link'))) { if ([IO.Directory]::Exists($j)) { [IO.Directory]::Delete($j) } }
      if ([IO.Directory]::Exists($base)) { [IO.Directory]::Delete($base, $true) }
    }
    $bootstrap = $functions['Invoke-Bootstrap']
    Yes ($bootstrap -match '(?s)Remove-BootstrapRunDirectories \$WorkParent\)\s*\r?\n\s*\$script:Work = Join-Path \$WorkParent \(\[Guid\]::NewGuid\(\)\.ToString\(''N''\)\)') 'cleanup:earlier-runs-removed-before-this-run-makes-its-directory'
    Yes ($bootstrap -match '(?s)CreateDirectory\(\$script:Work\).*?\.run\.lock') 'cleanup:this-run-holds-its-lock-from-the-start'
    Yes ($bootstrap -match '(?s)Out-InstallStageResult \$h \$v.*?Remove-BootstrapRunWork') 'cleanup:removed-when-BOOTSTRAP_DONE'
    Yes ($bootstrap -match "(?s)Out-Result \`$st 'host' \`$h\.last; Remove-BootstrapRunWork") 'cleanup:removed-when-FLEET_LIFECYCLE_COMPLETE'
    Yes ($bootstrap -match "(?s)Out-Result \`$last\.status 'host' \`$last; Remove-BootstrapRunWork") 'cleanup:removed-when-the-approved-lane-completes'
    Yes ($bootstrap -notmatch 'Remove-BootstrapRunWork[^\r\n]*exit 1') 'cleanup:a-failed-run-keeps-its-directory'
  }

  # Task 2a2297d1 (PLAN-2a2297d1 §二): the reinstall delivery channel named its work directory after the operation and kept it by
  # operation state; every channel now makes a fresh 32-hex directory per run and holds its .run.lock (read access, others may read),
  # and the one sweep before a run makes its directory removes every earlier directory no live run holds — the legacy reinstall-<guid>
  # names included. A directory that cannot be removed is reported in the result (leftoverWorkDirectories), never thrown, and never
  # changes the install's verdict. The elevated stage holds the result directory's lock for its whole run, so a directory stays "in
  # use" while the elevated child runs even after its parent has exited.
  Case 'cleanup:sweeps-legacy-reinstall-dirs' {
    foreach ($name in @('Remove-BootstrapWork', 'Remove-BootstrapRunDirectories', 'Remove-BootstrapRunWork')) {
      if (-not $functions.ContainsKey($name)) { throw ($name + ' does not exist') }
      . ([scriptblock]::Create($functions[$name]))
    }
    $base = Join-Path ([IO.Path]::GetTempPath()) ('cb-legacy-' + [Guid]::NewGuid().ToString('N'))
    $parent = Join-Path $base 'WhimwrenBootstrap'
    $claims = Join-Path $base 'claims'
    try {
      foreach ($d in @($parent, $claims)) { [void][IO.Directory]::CreateDirectory($d) }
      # three legacy reinstall directories (spent without declined, phase FAILED, no claim record at all) and one unheld 32-hex run directory
      $hex = 'abcdef0123456789abcdef0123456789'
      $dirs = @(@('71000000-0000-4000-8000-000000000031', '71000000-0000-4000-8000-000000000032', '71000000-0000-4000-8000-000000000033') |
          ForEach-Object { Join-Path $parent ('reinstall-' + $_) }) + (Join-Path $parent $hex)
      foreach ($d in $dirs) { [void][IO.Directory]::CreateDirectory((Join-Path $d 'prereq')); [IO.File]::WriteAllText((Join-Path $d 'elevated-install-1.txt'), 'x') }
      [IO.File]::WriteAllText((Join-Path $claims '71000000-0000-4000-8000-000000000031.spent.json'), '{"operationId":"71000000-0000-4000-8000-000000000031"}')
      [IO.File]::WriteAllText((Join-Path $claims '71000000-0000-4000-8000-000000000032.json'), '{"operationId":"71000000-0000-4000-8000-000000000032","phase":"FAILED"}')
      $rep = @(); $went = try { $rep = @(Remove-BootstrapRunDirectories $parent $null); 'on' } catch { 'threw: ' + $_.Exception.Message }
      $dump = (@($rep) | ForEach-Object { if ($_ -is [string]) { 'str:' + $_ } else { 'path=' + $_.path + ' removed=' + $_.removed + ' err=' + $_.error } }) -join ' | '
      Yes ($went -ceq 'on') ('cleanup:legacy-sweep-does-not-throw ' + $went + ' report=[' + $dump + ']')
      foreach ($d in $dirs) { Yes (-not [IO.Directory]::Exists($d)) ('cleanup:legacy-sweep-removed ' + [IO.Path]::GetFileName($d)) }
    } finally { if ([IO.Directory]::Exists($base)) { [IO.Directory]::Delete($base, $true) } }
  }
  Case 'cleanup:keeps-dir-held-by-live-lock' {
    foreach ($name in @('Remove-BootstrapWork', 'Remove-BootstrapRunDirectories', 'Remove-BootstrapRunWork')) {
      if (-not $functions.ContainsKey($name)) { throw ($name + ' does not exist') }
      . ([scriptblock]::Create($functions[$name]))
    }
    $base = Join-Path ([IO.Path]::GetTempPath()) ('cb-held-' + [Guid]::NewGuid().ToString('N'))
    $parent = Join-Path $base 'WhimwrenBootstrap'
    try {
      [void][IO.Directory]::CreateDirectory($parent)
      $held = Join-Path $parent ('7' * 32)
      [void][IO.Directory]::CreateDirectory($held)
      # a live run holds its lock with read access, others may read: the sweep's exclusive open fails, the directory stays
      $lock = [IO.File]::Open((Join-Path $held '.run.lock'), 'OpenOrCreate', 'Read', 'ReadWrite')
      try { $null = @(Remove-BootstrapRunDirectories $parent $null) } finally { $lock.Dispose() }
      Yes ([IO.Directory]::Exists($held)) 'cleanup:held-directory-survives-the-sweep'
      $rep2 = @(Remove-BootstrapRunDirectories $parent $null)
      $dump2 = (@($rep2) | ForEach-Object { if ($_ -is [string]) { 'str:' + $_ } else { 'path=' + $_.path + ' removed=' + $_.removed + ' err=' + $_.error } }) -join ' | '
      Yes (-not [IO.Directory]::Exists($held)) ('cleanup:held-directory-goes-once-the-lock-is-released report=[' + $dump2 + ']')
    } finally { if ([IO.Directory]::Exists($base)) { [IO.Directory]::Delete($base, $true) } }
  }
  Case 'cleanup:reports-undeletable' {
    foreach ($name in @('Remove-BootstrapWork', 'Remove-BootstrapRunDirectories', 'Remove-BootstrapRunWork', 'Out-Result', 'ConvertTo-JsonLine', 'ConvertTo-PlainData')) {
      if (-not $functions.ContainsKey($name)) { throw ($name + ' does not exist') }
      . ([scriptblock]::Create($functions[$name]))
    }
    $base = Join-Path ([IO.Path]::GetTempPath()) ('cb-undeletable-' + [Guid]::NewGuid().ToString('N'))
    $parent = Join-Path $base 'WhimwrenBootstrap'
    try {
      [void][IO.Directory]::CreateDirectory($parent)
      $bad = Join-Path $parent ('8' * 32)
      $good = Join-Path $parent ('9' * 32)
      foreach ($d in @($bad, $good)) { [void][IO.Directory]::CreateDirectory($d) }
      [IO.File]::WriteAllText((Join-Path $bad 'blocked.txt'), 'x')
      # a file inside the directory is held exclusively: the directory cannot be removed, the sweep reports it and keeps going
      $hold = [IO.File]::Open((Join-Path $bad 'blocked.txt'), 'Open', 'ReadWrite', 'None')
      try {
        $script:Cleaned = @(Remove-BootstrapRunDirectories $parent $null)
        $script:Work = $good
        $left = @($script:Cleaned | Where-Object { -not $_.removed })
        Yes ($left.Count -eq 1 -and $left[0].path -ceq $bad -and [string]$left[0].error) ('cleanup:the-undeletable-directory-is-reported-with-path-and-error ' + (@($script:Cleaned) -join '|'))
        Yes ([IO.Directory]::Exists($bad) -and -not [IO.Directory]::Exists($good)) 'cleanup:the-rest-is-removed-and-the-sweep-does-not-stop'
        $line = Out-Result 'BOOTSTRAP_DONE' 'host' $null
        $o = $js.DeserializeObject($line)
        Yes ($o['status'] -ceq 'BOOTSTRAP_DONE' -and $null -ne $o['leftoverWorkDirectories'] -and
            (@($o['leftoverWorkDirectories']).Count -eq 1) -and ([string]$o['leftoverWorkDirectories'][0].path) -ceq $bad -and
            [string]$o['leftoverWorkDirectories'][0].error) ('cleanup:the-result-carries-the-leftovers ' + $line)
      } finally { $hold.Dispose() }
    } finally {
      $script:Cleaned = $null; $script:Work = $null
      if ([IO.Directory]::Exists($base)) { [IO.Directory]::Delete($base, $true) }
    }
  }
  Case 'delivery:per-run-directory' {
    $bootstrap = $functions['Invoke-Bootstrap']
    Yes ($bootstrap -notmatch 'Get-FleetPreflightDirectory' -and $bootstrap -notmatch 'Remove-FleetPreflightWork') 'delivery:no-operation-named-work-directory-left'
    Yes ($bootstrap -notmatch '\(-not \$delivery\)') 'delivery:every-channel-sweeps-and-locks-the-same-way'
    Yes ($bootstrap -match '(?s)Remove-BootstrapRunDirectories \$WorkParent\)\s*\r?\n\s*\$script:Work = Join-Path \$WorkParent \(\[Guid\]::NewGuid\(\)\.ToString\(''N''\)\)') 'delivery:a-fresh-32hex-directory-per-run-after-the-sweep'
    Yes ($bootstrap -match '(?s)CreateDirectory\(\$script:Work\)\s*\r?\n\s*try \{ \$script:RunLock = \[IO\.File\]::Open\(\(Join-Path \$script:Work ''\.run\.lock''\)') 'delivery:every-run-holds-its-lock-with-read-access'
  }
  Case 'stage:holds-result-dir-lock' {
    if (-not $functions.ContainsKey('Hold-BootstrapResultDirectoryLock')) { throw 'Hold-BootstrapResultDirectoryLock does not exist' }
    . ([scriptblock]::Create($functions['Hold-BootstrapResultDirectoryLock']))
    Yes ($functions['Invoke-Stage'] -match 'Hold-BootstrapResultDirectoryLock \$out') 'stage:the-elevated-stage-holds-the-result-directory-lock'
    $base = Join-Path ([IO.Path]::GetTempPath()) ('cb-stage-lock-' + [Guid]::NewGuid().ToString('N'))
    $resultDir = Join-Path $base 'result'
    try {
      [void][IO.Directory]::CreateDirectory($resultDir)
      $script:ResultDirLock = $null
      Hold-BootstrapResultDirectoryLock (Join-Path $resultDir 'result.json')
      Yes ([IO.File]::Exists((Join-Path $resultDir '.run.lock'))) 'stage:the-lock-file-is-created'
      $opened = $true; $exclusive = $null
      try { $exclusive = [IO.File]::Open((Join-Path $resultDir '.run.lock'), 'OpenOrCreate', 'ReadWrite', 'None') } catch { $opened = $false }
      Yes (-not $opened) 'stage:an-external-exclusive-open-fails-while-the-stage-runs'
      if ($exclusive) { $exclusive.Dispose() }
      if ($script:ResultDirLock) { $script:ResultDirLock.Dispose(); $script:ResultDirLock = $null }
      $exclusive = $null
      try { $exclusive = [IO.File]::Open((Join-Path $resultDir '.run.lock'), 'OpenOrCreate', 'ReadWrite', 'None') } catch { }
      Yes ($null -ne $exclusive) 'stage:the-directory-is-free-again-when-the-stage-is-over'
      if ($exclusive) { $exclusive.Dispose() }
    } finally {
      if ($script:ResultDirLock) { $script:ResultDirLock.Dispose(); $script:ResultDirLock = $null }
      if ([IO.Directory]::Exists($base)) { [IO.Directory]::Delete($base, $true) }
    }
  }

  # The one JSON writer (Fable ruling 11-19 renew-key section 4.4a; the same defect as first-install-host.ps1, drill 3bc571a6 A1): under
  # Windows PowerShell 5.1 the Work directory (Join-Path, :459) is a string in a PSObject shell, and every Out-Result after it (each
  # refusal, the reset result, RESTART_THEN_RUN_THE_SAME_COMMAND, the final verdict) threw a PSParameterizedProperty circular reference
  # instead of printing its line. Every bootstrap output is progress-grade: never an exception, never a change of control flow (the
  # credential clean-up order stays); a value that is not plain data is printed as its type name.
  Case 'json:out-result-prints-the-work-directory' {
    $saved = Get-Variable -Name Work -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    try {
      $script:Work = Join-Path 'C:\ProgramData\WhimwrenBootstrap' 'abc'
      $line = Out-Result 'BOOTSTRAP_DONE' 'launcher' ([ordered]@{ firstInstall = $true; codes = (@('A', 'B') | Where-Object { $_ }); dir = (Split-Path -Parent 'C:\a\b') })
      $o = $js.DeserializeObject($line)
      Yes ($o['status'] -ceq 'BOOTSTRAP_DONE' -and $o['workDir'] -ceq 'C:\ProgramData\WhimwrenBootstrap\abc' -and (@($o['codes']) -join ',') -ceq 'A,B' -and $o['dir'] -ceq 'C:\a') ('json:done ' + $line)
      $odd = Out-Result 'BOOTSTRAP_REFUSED' 'assets' ([ordered]@{ code = 'X'; detail = (Get-Item -LiteralPath $env:SystemRoot) })
      $o = $js.DeserializeObject($odd)
      Yes ($o['code'] -ceq 'X' -and [string]$o['detail'] -clike '*DirectoryInfo*') ('json:not-plain-is-printed-by-type ' + $odd)
      # Codex review of PR-甲 (blocking 2): a verdict of plain data longer than the serializer's default 2,097,152 characters (the
      # stage child's result is read up to 16,777,216) threw instead of printing; the writer's limit is at least the reader's
      $big = 'x' * 2500000
      $long = Out-Result 'BOOTSTRAP_REFUSED' 'host' ([ordered]@{ code = 'LONG'; detail = $big })
      $o = $js.DeserializeObject($long)
      Yes ($null -ne $o -and $o['code'] -ceq 'LONG' -and ([string]$o['detail']).Length -eq 2500000) ('json:longer-than-2M ' + $(if ($long) { $long.Length } else { 'none' }))
    } finally { $script:Work = $saved }
    $inWriter = [regex]::Matches($functions['ConvertTo-JsonLine'], '\.Serialize\(').Count
    Yes ($inWriter -ge 1 -and ([regex]::Matches($text, '\.Serialize\(')).Count -eq $inWriter) 'json:every-serialize-is-in-the-writer'
    # every output of the bootstrap is the progress grade (it never throws)
    $calls = @([regex]::Matches($text, '(?m)^(?!\s*#).*?ConvertTo-JsonLine [^\r\n]*'))
    Yes (@($calls | Where-Object { $_.Value -notmatch '-Progress\b' }).Count -eq 0) ('json:every-call-is-progress ' + (@($calls | Where-Object { $_.Value -notmatch '-Progress\b' } | ForEach-Object { $_.Value }) -join ' | '))
  }
  # bootstrap.ps1 is downloaded on its own (the first hop) and cannot load a file of the package: the writer is a copy of
  # windows/first-install-host.ps1's, held to it character for character.
  Case 'json:the-same-writer-as-first-install-host' {
    $hostFile = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\first-install-host.ps1'
    $hostAst = [Management.Automation.Language.Parser]::ParseFile($hostFile, [ref]$tokens, [ref]$errors)
    foreach ($name in @('ConvertTo-PlainData', 'ConvertTo-JsonLine')) {
      $theirs = @($hostAst.FindAll({ param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -ceq $name }, $true))
      Yes ($theirs.Count -eq 1 -and $functions.ContainsKey($name) -and $theirs[0].Extent.Text -ceq $functions[$name]) ('json:same-text:' + $name)
    }
  }
} finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }

# d81efffe: package-lifecycle.ps1's companion profile rebuild (Invoke-FleetCompanionProfileRebuild) calls two seams on the
# lifecycle context; without them its preflight refuses REBUILD_SEAM_MISSING and a node whose companion hive no longer loads
# never gets past the cleanup. Invoke-Stage wires both next to terminateCompanionDistribution: rebuildCompanionProfile runs the
# package's registrar rebuild-profile verb and answers its real exit code and its own code; checkCompanionGhOffline runs
# companion-gh-login.ps1 -Check -Offline for the companion account with the kit's ghExe and answers its exit and status.
# Stand-ins only: a compiled stand-in registrar and a stand-in login script; nothing on the host is touched.
Case 'd81efffe: the companion profile rebuild seams on the lifecycle context' {
  # The three seam helpers live in package-lifecycle.ps1 (bootstrap.ps1 is the node entry asset, kept small);
  # Invoke-Stage dot-sources that file, so the context wiring below sees them.
  $moduleFile = Join-Path (Split-Path -Parent $here) 'package-lifecycle.ps1'
  $moduleTokens = $null; $moduleErrors = $null
  $moduleAst = [Management.Automation.Language.Parser]::ParseFile($moduleFile, [ref]$moduleTokens, [ref]$moduleErrors)
  Yes ($moduleErrors.Count -eq 0) 'rebuild-seam:parse:package-lifecycle.ps1'
  $seams = @{}
  foreach ($name in @('Invoke-FleetCompanionRebuildVerb', 'Invoke-FleetCompanionGhOfflineCheck', 'Get-KitGhExe', 'Set-FleetCompanionLifecycleSeams')) {
    $found = @($moduleAst.FindAll({ param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -ceq $name }, $true))
    Yes ($found.Count -eq 1) ('rebuild-seam:present-in-package-lifecycle:' + $name)
    Yes (-not $functions.ContainsKey($name)) ('rebuild-seam:out-of-bootstrap:' + $name)
    if ($found.Count -eq 1) { $seams[$name] = $found[0].Extent.Text }
  }
  # The verb literal the bootstrap sends is the registrar's own Main branch literal.
  $registrarSource = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\CompanionTaskRegistrar.cs'
  $verbBootstrap = [regex]::Match([string]$seams['Invoke-FleetCompanionRebuildVerb'], "ConvertTo-FleetCommandLine @\('([a-z-]+)'")
  $verbRegistrar = [regex]::Match([IO.File]::ReadAllText($registrarSource), 'args\.Length == 3 && args\[0\] == "([a-z-]+)"[^
]*RebuildProfile\(')
  Yes ($verbBootstrap.Success -and $verbRegistrar.Success -and $verbBootstrap.Groups[1].Value -ceq $verbRegistrar.Groups[1].Value -and $verbBootstrap.Groups[1].Value -ceq 'rebuild-profile') 'rebuild-seam:verb-literal-matches-registrar-main'
  # gh's path has one source, the kit's companion configuration: the bootstrap's reader is the host's, character for character.
  $hostFile = Join-Path (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $here))) 'windows\first-install-host.ps1'
  $hostTokens = $null; $hostErrors = $null
  $hostAst = [Management.Automation.Language.Parser]::ParseFile($hostFile, [ref]$hostTokens, [ref]$hostErrors)
  $hostKit = @($hostAst.FindAll({ param($x) $x -is [Management.Automation.Language.FunctionDefinitionAst] -and $x.Name -ceq 'Get-KitGhExe' }, $true))
  Yes ($hostKit.Count -eq 1 -and $seams.ContainsKey('Get-KitGhExe') -and $hostKit[0].Extent.Text -ceq $seams['Get-KitGhExe']) 'rebuild-seam:same-text:Get-KitGhExe'
  $stage = $functions['Invoke-Stage']
  $start = $stage.IndexOf('$context = New-FleetContext')
  $end = if ($start -ge 0) { $stage.IndexOf('if ($DebugBase) {', $start) } else { -1 }
  Yes ($start -ge 0 -and $end -gt $start) 'rebuild-seam:context-fragment'
  if ($start -lt 0 -or $end -le $start) { return }
  $fragment = [scriptblock]::Create($stage.Substring($start, $end - $start))
  foreach ($name in @('Invoke-StageChild',
      'ConvertTo-FleetCommandLine', 'Set-FleetChildEnvironment', 'Add-ResultLine', 'Get-StageChildCode', 'Get-LastJsonLine')) {
    if ($functions.ContainsKey($name)) { . ([scriptblock]::Create($functions[$name])) }
  }
  foreach ($name in @('Invoke-FleetCompanionRebuildVerb', 'Invoke-FleetCompanionGhOfflineCheck', 'Get-KitGhExe', 'Set-FleetCompanionLifecycleSeams')) {
    if ($seams.ContainsKey($name)) { . ([scriptblock]::Create($seams[$name])) }
  }
  $expectedGhExe = $null
  if ($hostKit.Count -eq 1) {
    . ([scriptblock]::Create($hostKit[0].Extent.Text))
    $expectedGhExe = Get-KitGhExe ([IO.File]::ReadAllText($ReinstallKit))
  }
  $work = Join-Path ([IO.Path]::GetTempPath()) ('rebuild-seams-' + [Guid]::NewGuid().ToString('N'))
  $standIn = Join-Path $work 'standin'
  $residentTree = Join-Path $work 'tree'
  $stageDir = Join-Path $work 'stage'
  foreach ($d in @($standIn, (Join-Path $residentTree 'windows'), $stageDir)) { [void][IO.Directory]::CreateDirectory($d) }
  $savedLeak = $env:WHIMWREN_SEAM_FIXTURE
  try {
    # The stand-in registrar: records its arguments and the one variable the caller's environment must not pass on, then
    # prints the answer file's second line and exits with its first.
    $registrar = Join-Path $standIn 'WhimwrenCompanionTaskRegistrar.exe'
    Add-Type -OutputAssembly $registrar -OutputType ConsoleApplication -TypeDefinition @'
using System; using System.IO;
public static class RebuildVerbStandIn {
  public static int Main(string[] args) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string[] seen = new string[args.Length + 1];
    Array.Copy(args, seen, args.Length);
    seen[args.Length] = "leak=" + (Environment.GetEnvironmentVariable("WHIMWREN_SEAM_FIXTURE") ?? "");
    File.WriteAllLines(Path.Combine(dir, "args.txt"), seen);
    string[] answer = File.ReadAllLines(Path.Combine(dir, "answer.txt"));
    Console.Out.WriteLine(answer[1]);
    return int.Parse(answer[0]);
  }
}
'@
    $calls = Join-Path $work 'build-calls.txt'
    [IO.File]::WriteAllText((Join-Path $residentTree 'windows\companion-headless.ps1'), (@(
      '$CompanionBuildPrograms = [ordered]@{ registrar = @(''windows\CompanionTaskRegistrar.cs'', ''WhimwrenCompanionTaskRegistrar.exe'') }'
      'function New-CompanionBuildFromPackage([string]$root, [string]$sourceFile, [string]$sourceSha256, [string]$generation) {'
      ('  [IO.File]::AppendAllText(''' + $calls + ''', (''build|'' + $root + ''|'' + $sourceFile + ''|'' + $sourceSha256 + ''|'' + $generation + "`n"))')
      ('  @{ directory = ''' + (Join-Path $work 'build') + '''; registrar = @{ exe = ''' + $registrar + ''' } }')
      '}'
      ('function Remove-CompanionBuild([string]$dir) { [IO.File]::AppendAllText(''' + $calls + ''', (''remove|'' + $dir + "`n")) }')
    ) -join "`n"))
    [IO.File]::WriteAllText((Join-Path $residentTree 'windows\companion-gh-login.ps1'), (@(
      'param([switch]$Check, [switch]$Offline, [string]$ProfileDirectory, [string]$AccountSid, [string]$GhExe)'
      '$dir = Split-Path -Parent $MyInvocation.MyCommand.Path'
      '[IO.File]::WriteAllLines((Join-Path $dir ''gh-args.txt''), [string[]]@(([string]$Check.IsPresent), ([string]$Offline.IsPresent), $ProfileDirectory, $AccountSid, $GhExe))'
      '$answer = [IO.File]::ReadAllLines((Join-Path $dir ''gh-answer.txt''))'
      '[ordered]@{ status = $answer[1]; offline = $Offline.IsPresent } | ConvertTo-Json'
      'exit ([int]$answer[0])'
    ) -join "`n"))
    function New-FleetContext { @{} }
    $protected = @{ acceptance = 'fixture-acceptance.json'; kit = $ReinstallKit; node = 'fixture-node' }
    $ArchiveSha256 = 'a' * 64; $RegistrarSha256 = 'c' * 64; $operatorSid = 'S-1-5-21-1-2-3-1001'; $Action = 'Install'
    $PowerShellExe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    . $fragment
    Yes ($context['terminateCompanionDistribution'] -is [scriptblock]) 'rebuild-seam:terminate-still-wired'
    Yes ($context['rebuildCompanionProfile'] -is [scriptblock]) 'rebuild-seam:on-context:rebuildCompanionProfile'
    Yes ($context['checkCompanionGhOffline'] -is [scriptblock]) 'rebuild-seam:on-context:checkCompanionGhOffline'
    $profileDirectory = 'C:\Users\whimwren-companion'
    $env:WHIMWREN_SEAM_FIXTURE = 'leak'
    if ($context['rebuildCompanionProfile'] -is [scriptblock]) {
      # 0 rebuilt, 1 the path changed (or the delete or create failed), 2 a guard refused, and an answer that is no JSON line.
      foreach ($c in @(@(0, 'PROFILE_REBUILT'), @(1, 'COMPANION_PROFILE_REBUILD_PATH_CHANGED'), @(1, 'PROFILE_NOT_CREATED'), @(2, 'ACCOUNT_NOT_MADE_BY_PREPARE'), @(1, $null))) {
        $line = if ($c[1]) { '{"contract":"whimwren.independent-ci.companion-task-registrar/1","code":"' + $c[1] + '"}' } else { 'not json' }
        [IO.File]::WriteAllLines((Join-Path $standIn 'answer.txt'), [string[]]@([string]$c[0], $line))
        if ([IO.File]::Exists($calls)) { [IO.File]::Delete($calls) }
        $answer = & $context.rebuildCompanionProfile 'whimwren-companion' $profileDirectory
        $label = 'rebuild-seam:verb:' + $c[0] + ':' + $c[1]
        Yes ((Get-Key $answer 'exit') -eq $c[0] -and (Get-Key $answer 'exit') -is [int]) ($label + ':exit (got: ' + (Get-Key $answer 'exit') + ')')
        Yes ([string](Get-Key $answer 'code') -ceq [string]$c[1]) ($label + ':code (got: ' + (Get-Key $answer 'code') + ')')
        $seen = @([IO.File]::ReadAllLines((Join-Path $standIn 'args.txt')))
        Yes (($seen -join '|') -ceq ('rebuild-profile|whimwren-companion|' + $profileDirectory + '|leak=')) ($label + ':arguments-and-cleared-environment (got: ' + ($seen -join '|') + ')')
        $made = @(if ([IO.File]::Exists($calls)) { [IO.File]::ReadAllLines($calls) })
        Yes (($made -join '#') -ceq ('build|' + $stageDir + '|' + (Join-Path $residentTree 'windows\CompanionTaskRegistrar.cs') + '|' + $RegistrarSha256 + '|' + $ArchiveSha256 + '#remove|' + (Join-Path $work 'build'))) ($label + ':built-from-the-package-and-removed (got: ' + ($made -join '#') + ')')
      }
    }
    if ($context['checkCompanionGhOffline'] -is [scriptblock]) {
      foreach ($c in @(@(0, 'COMPANION_GH_LOGIN_READY'), @(1, 'COMPANION_GH_LOGIN_NOT_READY:token,gitconfig'))) {
        [IO.File]::WriteAllLines((Join-Path $residentTree 'windows\gh-answer.txt'), [string[]]@([string]$c[0], $c[1]))
        $check = & $context.checkCompanionGhOffline $profileDirectory 'S-1-5-21-1-2-3-2000'
        $label = 'rebuild-seam:gh-check:' + $c[1]
        Yes ((Get-Key $check 'exit') -eq $c[0]) ($label + ':exit (got: ' + (Get-Key $check 'exit') + ')')
        Yes ([string](Get-Key $check 'status') -ceq $c[1]) ($label + ':status (got: ' + (Get-Key $check 'status') + ')')
        $seen = @([IO.File]::ReadAllLines((Join-Path $residentTree 'windows\gh-args.txt')))
        Yes (($seen -join '|') -ceq ('True|True|' + $profileDirectory + '|S-1-5-21-1-2-3-2000|' + $expectedGhExe) -and $expectedGhExe) ($label + ':check-offline-for-the-account-with-the-kits-gh (got: ' + ($seen -join '|') + ')')
      }
    }
  } finally {
    $env:WHIMWREN_SEAM_FIXTURE = $savedLeak
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if ($script:failures.Count) {
  (New-Object Web.Script.Serialization.JavaScriptSerializer).Serialize([ordered]@{ status = 'BOOTSTRAP_PURE_TESTS_FAILED'; checks = $script:n; failures = @($script:failures); evidence = $evidence })
  exit 1
}
(New-Object Web.Script.Serialization.JavaScriptSerializer).Serialize([ordered]@{ status = 'BOOTSTRAP_PURE_TESTS_PASSED'; checks = $script:n; evidence = $evidence })
