param([Parameter(Mandatory)][string]$Work, [string]$Incoming, [switch]$HostTarget, [switch]$FailureDetails, [switch]$CarryShape, [switch]$HostAcl,
  [switch]$ZeroNodeConsentRound, [switch]$ConsentResume, [switch]$CompanionCleanup, [switch]$CleanupCompleteResume,
  [switch]$CompanionResume, [ValidateSet('classify','refuse','handoff','generate')][string]$StaleResume, [switch]$ChildExit, [switch]$ImportedReinstall, [string]$TamperedAssets,
  [switch]$SharedReturn, [switch]$SharedStepsAst, [string]$DeliveryNotReady)
$ErrorActionPreference = 'Stop'
trap { [Console]::Error.WriteLine($_.ScriptStackTrace); break }
$fixtureRoot = $Work
. (Join-Path $PSScriptRoot '..\bootstrap.ps1')
. (Join-Path $PSScriptRoot '..\package-lifecycle.ps1')
$Work = $fixtureRoot

function Assert-Test($ok, [string]$code) { if (-not $ok) { throw $code } }
function Get-FixtureResumeOutcome([scriptblock]$run) {
  try { $found = & $run } catch { return ('THREW ' + $_.Exception.Message) }
  if ($null -eq $found) { 'NO_RESUME' } else { 'RESUMED ' + (Get-Key $found 'classification') }
}

if ($SharedStepsAst) {
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile(
    (Join-Path $PSScriptRoot '..\package-lifecycle.ps1'), [ref]$tokens, [ref]$errors)
  Assert-Test ($errors.Count -eq 0) 'LIFECYCLE_PARSE'
  $lifecycle = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $n.Name -ceq 'Invoke-FleetLifecycle' }, $true)
  $steps = $lifecycle.Body.Find({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and
    $n.Left.Extent.Text -ceq '$steps' }, $false)
  Assert-Test ($null -ne $steps) 'LIFECYCLE_STEPS_MISSING'
  $sourceVariable = $steps.Right.Find({ param($n) $n -is [Management.Automation.Language.VariableExpressionAst] -and
    $n.VariablePath.UserPath -cne 'mode' }, $true)
  $sourceKey = $steps.Right.Find({ param($n) $n -is [Management.Automation.Language.StringConstantExpressionAst] -and
    $n.Value -ieq 'debugBaseSha256' }, $true)
  Assert-Test ($null -eq $sourceVariable -and $null -eq $sourceKey) 'DEBUG_HAS_SEPARATE_LIFECYCLE_STEPS'
  return
}

if ($SharedReturn) {
  $grant = '71000000-0000-4000-8000-000000000003'
  $fixtureNode = '71000000-0000-4000-8000-000000000004'
  $binding = '71000000-0000-4000-8000-000000000005'
  $fixtureDrainReceipt = '71000000-0000-4000-8000-000000000006'
  $oldOperation = '71000000-0000-4000-8000-000000000007'
  $returnReceipt = '71000000-0000-4000-8000-000000000008'
  function Invoke-FleetCleanupPreflight($context) {}
  function Assert-FleetDebugAttemptIdle($progress) {}
  $maintenance = ${function:Invoke-FleetMaintenance}
  function Invoke-FleetMaintenance($Phase, $Context) {
    & $maintenance $Phase $Context -Now { $wire.clock } -Wait { $wire.clock = $wire.clock.AddMinutes(15) }
  }
  function Invoke-FleetNodeRpc($connection, $rpc, $data) {
    Assert-Test ($rpc -ceq 'whimwren_work_verify_v1' -and $data.node_id -ceq $fixtureNode -and $data.binding_generation -eq 1) 'WRONG_RPC_SUBJECT'
    $wire.trace.Add($data.command)
    if ($data.command -cne 'status') {
      $cursor = Read-FleetProgress $journal $context
      Assert-Test ($data.grant_id -ceq $grant -and
        $data.operation_id -ceq (Get-FleetProgressMaintenanceId $cursor)) 'RPC_WITHOUT_DURABLE_OPERATION'
      if ($data.command -ceq 'delist') {
        $wire.operation = $data.operation_id
        $wire.state = 'delisted'
      } elseif ($data.command -ceq 'verify_started') {
        Assert-Test ($wire.installed -and -not $wire.paused -and $data.operation_id -ceq $wire.operation) 'VERIFY_WITHOUT_CURRENT_INSTALL'
        $wire.verifying = $true
        if ($scenario -ceq 'returned') { $wire.state = 'returned' }
      } else { throw 'UNKNOWN_MAINTENANCE_COMMAND' }
    }
    $operation = if ($scenario -ceq 'old-receipt' -and $wire.verifying) { $oldOperation } else { $wire.operation }
    $ready = $wire.state -ceq 'delisted' -and -not $wire.verifying -and $scenario -cne 'drain-timeout'
    @{status='ok'; node_id=$fixtureNode; binding_generation=1; grant_id=$grant; has_other_healthy=$true;
      install_ready=$ready; state=$wire.state; operation_id=$operation;
      receipt_id=$(if ($wire.state -ceq 'returned') { $returnReceipt } else { $fixtureDrainReceipt })}
  }
  $observe = {
    param($step, $ctx)
    if ($step -ceq 'return') { return (& ${function:Get-FleetStepState} $step $ctx) }
    if ($step -cin @('install','verify') -and $wire.installed) { return 'complete' }
    if ($step -ceq 'cleanup' -and $wire.cleaned) { return 'complete' }
    'pending'
  }
  $apply = {
    param($step, $ctx)
    $wire.trace.Add($step)
    if ($step -ceq 'cleanup') { $wire.cleaned = $true }
    if ($step -ceq 'install') {
      Assert-Test $wire.cleaned 'INSTALL_WITHOUT_CLEANUP'
      if ($scenario -ceq 'install-interrupted') { throw 'FIXTURE_INSTALL_INTERRUPTED' }
      $wire.installed = $true
      # The launcher's terminal binds the post-install pause it wrote (request and file digest).
      $ctx.installed = @{receiptSha256=(Sha256File $receiptFile); sourceSha256=$ctx.sourceSha256
        pauseSha256=$wire.pauseSha; pauseRequestSha256=$pauseRequest}
    }
  }
  # The installed Resume door is the only stub; PAUSED.json, the receipt and the door bytes are real files.
  function Invoke-StageChild($exe, $arguments, $limitSeconds, $appendTo) {
    Assert-Test ($exe -ceq $PowerShellExe -and $arguments[-5] -ceq $door -and $arguments[-4] -ceq '-Request' -and
      $arguments[-3] -ceq 'Resume' -and $arguments[-2] -ceq '-ExpectedPausedSha256' -and $arguments[-1] -ceq $wire.pauseSha) 'RESUME_CAS_ARGUMENTS'
    $wire.trace.Add('resume')
    $wire.resumes++
    [IO.File]::Delete($pauseFile)
    $wire.paused = $false
    @{exit=0; last=@{status='RESUME_REQUESTED_SERVICE_WILL_VERIFY'}}
  }
  $pauseRequest = '4' * 64
  $installedManifest = '3' * 64
  # Report every refused check of this fixture at once.
  $sharedFailures = [Collections.Generic.List[string]]::new()
  try {
  foreach ($case in @(
    @{name='returned'; failure=$null; cursor='complete'; resumes=1},
    @{name='drain-timeout'; failure='FLEET_MAINTENANCE_DRAIN_TIMEOUT'; cursor='intent'; resumes=0},
    @{name='install-interrupted'; failure='FIXTURE_INSTALL_INTERRUPTED'; cursor='install'; resumes=0},
    @{name='old-receipt'; failure='FLEET_MAINTENANCE_SUBJECT_REFUSED'; cursor='verify'; resumes=1},
    @{name='verify-pending'; failure='FLEET_MAINTENANCE_VERIFY_PENDING'; cursor='verify'; resumes=1}
  )) {
    $scenario = $case.name
    $traces = @{}
    $outcomes = @{}
    foreach ($source in @('formal','debug')) {
      # Both lanes end the launcher in its designed post-install pause.
      $FleetResources.ciRoot = Join-Path $Work ('ci-' + $scenario + '-' + $source)
      $residentRoot = Join-Path $FleetResources.ciRoot 'resident'
      $door = Join-Path $residentRoot "resident\$installedManifest\windows\rearm-resident.ps1"
      $receiptFile = Join-Path $residentRoot 'install\install-receipt.json'
      $pauseFile = Join-Path $residentRoot 'state\PAUSED.json'
      foreach ($path in @($door, $receiptFile, $pauseFile)) { [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path)) }
      [IO.File]::WriteAllText($door, 'fixture Resume door')
      [IO.File]::WriteAllText($receiptFile, (ConvertTo-Json -InputObject @{residentManifestSha256=$installedManifest} -Compress))
      [IO.File]::WriteAllText($pauseFile, ('{"source":{"requestSha256":"' + $pauseRequest + '"}}'))
      $context = @{machine='FIXTURE'; action='Install'; operatorSid='S-1-5-21-1-2-3-1001'; ownerUac=$true
        archiveSha256=('a'*64); acceptanceSha256=('b'*64); sourceSha256=('c'*64); grantId=$grant
        nodeConnection=@{scope='global'; nodeId=$fixtureNode; bindingId=$binding; generation=1}
        rearmSha256=(Sha256File $door)}
      if ($source -ceq 'debug') {
        $context.debugBaseSha256 = 'e'*64
        $context.debugGrantId = $grant
      }
      $wire = @{state='available'; operation=$null; verifying=$false; installed=$false; cleaned=$false; resumes=0
        paused=$true; pauseSha=(Sha256File $pauseFile); clock=[DateTimeOffset]::Parse('2026-11-29T00:00:00Z'); trace=[Collections.Generic.List[string]]::new()}
      $journal = Join-Path $Work ($scenario + '-' + $source + '.json')
      $preview = Invoke-FleetMaintenance 'preview' $context
      Assert-Test $preview.ok ('FIXTURE_PREVIEW_FAILED:' + (Get-Key $preview 'code'))
      $context.previewReceipt = $preview.previewReceipt
      $failure = $null; $done = $null
      try { $done = Invoke-FleetLifecycle $context 'Reinstall' $journal $observe $apply }
      catch { $failure = $_.Exception.Message }
      $cursor = Read-FleetProgress $journal $context
      $traces[$source] = $wire.trace -join ','
      $outcomes[$source] = @{failure=$failure; cursor=(Get-Key $cursor 'step'); status=(Get-Key $done 'status'); verifying=$wire.verifying
        resumes=$wire.resumes; paused=[IO.File]::Exists($pauseFile)}
    }
    Assert-Test ($traces.formal -ceq $traces.debug) ('REINSTALL_SOURCE_CHANGED_MAINTENANCE:' + $scenario + ':' + $traces.debug)
    foreach ($source in @('formal','debug')) {
      $outcome = $outcomes[$source]
      Assert-Test ($outcome.failure -ceq $case.failure -and $outcome.cursor -ceq $case.cursor) ('WRONG_LIFECYCLE_OUTCOME:' + $scenario + ':' + $source + ':' + $outcome.failure)
      Assert-Test ($outcome.resumes -eq $case.resumes -and $outcome.paused -eq ($case.resumes -eq 0)) ('INSTALL_PAUSE_NOT_RESUMED_BEFORE_RETURN:' + $scenario + ':' + $source + ':' + $outcome.resumes)
      if ($case.failure) { Assert-Test (-not $outcome.status) 'UNRETURNED_REINSTALL_REPORTED_SUCCESS' }
      else { Assert-Test ($outcome.verifying -and $outcome.status -ceq 'FLEET_LIFECYCLE_COMPLETE') 'REINSTALL_COMPLETED_WITHOUT_RETURN' }
    }
  }
  } catch { $sharedFailures.Add($_.Exception.Message) }

  # A rerun after the server's verification alert is stale, not refused: the
  # server still returns the node once it reports NORMAL, without a time limit.
  $late = @{clock=[DateTimeOffset]::Parse('2026-11-29T02:00:00Z'); written=$false; polls=0}
  $lateContext = @{machine='FIXTURE'; action='Install'; ownerUac=$true; operationId=('9'*32); grantId=$grant
    archiveSha256=('a'*64); acceptanceSha256=('b'*64); sourceSha256=('c'*64); installed=@{receiptSha256=('d'*64)}
    nodeConnection=@{scope='global'; nodeId=$fixtureNode; bindingId=$binding; generation=1}}
  $lateSend = {
    param($request)
    if ($request.command -ceq 'verify_started') { $late.written = $true }
    elseif ($late.written) { $late.polls++ }
    $state = if ($late.polls -ge 2) { 'returned' } else { 'delisted' }
    @{status='ok'; node_id=$fixtureNode; binding_generation=1; grant_id=$grant; has_other_healthy=$true; install_ready=$false
      state=$state; operation_id=([Guid]$lateContext.operationId).ToString('D'); verify_started_at=$late.clock.AddMinutes(-50).ToString('o')
      receipt_id=$(if ($state -ceq 'returned') { $returnReceipt } else { $fixtureDrainReceipt })}
  }
  $lateGate = & $maintenance 'before-return' $lateContext -Send $lateSend -Now { $late.clock } -Wait { $late.clock = $late.clock.AddMinutes(1) }
  if (-not ($lateGate.ok -eq $true -and $lateGate.restored -eq $true -and $late.polls -eq 2)) {
    $sharedFailures.Add('RERUN_RETURN_CUT_BY_SERVER_VERIFY_START:' + (Get-Key $lateGate 'code'))
  }
  Assert-Test ($sharedFailures.Count -eq 0) ($sharedFailures -join ' | ')
  return
}

if ($TamperedAssets -or $DeliveryNotReady) {
  $From = if ($DeliveryNotReady) { $DeliveryNotReady } else { $TamperedAssets }   # 0756e88d: -DeliveryNotReady runs the same entry on a deliver-<version> directory
  # Supply a standard-user role to exercise the formal hash gate on either type of runner.
  function New-Object {
    param([string]$TypeName, [object[]]$ArgumentList)
    if ($TypeName -ceq 'Security.Principal.WindowsPrincipal') {
      $principal = [pscustomobject]@{}
      $principal | Add-Member ScriptMethod IsInRole { param($role) $false }
      return $principal
    }
    Microsoft.PowerShell.Utility\New-Object @PSBoundParameters
  }
  function Get-NeededPrereqs { throw 'TAMPERED_FIXTURE_PASSED_ASSET_GATE' }
  Invoke-Bootstrap
  throw 'TAMPERED_FIXTURE_WAS_NOT_REFUSED'
}

if ($ChildExit) {
  $source = Join-Path $PSScriptRoot '..\bootstrap.ps1'
  $entry = Join-Path $Work 'bootstrap.ps1'
  $results = Join-Path $Work 'results'
  $null = [IO.Directory]::CreateDirectory($results)
  $inherited = Join-Path $results ('failure-' + ('a'*32) + '.detail')
  $null = [IO.Directory]::CreateDirectory($inherited)
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($source, [ref]$tokens, [ref]$errors)
  Assert-Test ($errors.Count -eq 0) 'BOOTSTRAP_PARSE'
  # Substitute the host-affecting body and trust check. The entry point, child
  # process boundary, stream parsing and evidence writer are the shipped code.
  $text = $ast.Extent.Text
  $bodies = @{
    'Invoke-Bootstrap' = @'
param([switch]$DebugRound)
$script:FleetDebugStep = 'cleanup'
Out-Step 'host' 'ok' $null @{password='fixture-raw-password'}
Out-Step 'cleanup' 'failed' 'FIXTURE_REINSTALL_STEP_REFUSED' $null
if ($env:FLEET_FIXTURE_EXIT -ceq 'shadow') {
  $stage = @{exit=1}
  Stop-Bootstrap 'cleanup' 'FIXTURE_REINSTALL_STEP_REFUSED' @{why='fixture-stage-shadow'}
}
if ($env:FLEET_FIXTURE_EXIT -ceq 'native') { throw [IO.IOException]::new('Bearer fixture-raw-native') }
if ($env:FLEET_FIXTURE_EXIT -ceq 'restart') {
  Out-Result 'RESTART_THEN_RUN_THE_SAME_COMMAND' 'host' @{why='fixture-restart'}
  return
}
if ($env:FLEET_FIXTURE_EXIT -ceq 'cleanup') {
  # Removing a file with Directory.Delete raises a real cleanup exception.
  $script:Work = Join-Path $FleetDebugRoot 'not-a-directory'
  [IO.File]::WriteAllText($script:Work, 'fixture')
  throw 'FIXTURE_REINSTALL_STEP_REFUSED'
}
ConvertTo-JsonLine @{evidenceDirectory=(Join-Path $FleetDebugRoot ('results\failure-' + ('a'*32) + '.detail'))}
Write-Error 'FIXTURE_REINSTALL_EXIT:Bearer fixture-raw-stderr' -ErrorAction Continue
exit 23
'@
    'Assert-FleetDeliveryTrust' = 'param([string]$path) if (-not [IO.Directory]::Exists($path)) { throw "FIXTURE_DIRECTORY_MISSING" }'
  }
  $definitions = $ast.FindAll({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $bodies.ContainsKey($node.Name)
  }, $true)
  foreach ($definition in ($definitions | Sort-Object { $_.Extent.StartOffset } -Descending)) {
    $start = $definition.Extent.StartOffset
    $text = $text.Substring(0, $start) + 'function ' + $definition.Name + " {`n" + $bodies[$definition.Name] +
      "`n}`n" + $text.Substring($definition.Extent.EndOffset)
  }
  $text = $text.Replace("'C:\ProgramData\WhimwrenFleetDebug'", "'" + $Work + "'")
  [IO.File]::WriteAllText($entry, $text)
  $args = Get-ElevatedArguments $entry @('-Stage','debug-round','-From',$Work)
  $run = Invoke-StageChild $PowerShellExe $args 0 $null @{FLEET_FIXTURE_EXIT='abrupt'}
  $last = $run.last
  Assert-Test ((Get-Key $last 'step') -ceq 'cleanup' -and (Get-Key $last 'code') -ceq 'FIXTURE_REINSTALL_EXIT' -and
    (Get-Key $last 'evidenceDirectory')) ('OLD_SESSION_LOST_ABRUPT_REINSTALL_EXIT: ' + (ConvertTo-JsonLine @{
      exit=$run.exit; stderrCode=$run.stderrCode; sourcePosition=$run.stderr; type=$run.stderrType; last=$last
    }))
  $raw = [IO.File]::ReadAllText((Join-Path $last.evidenceDirectory 'verdict.json'))
  $child = (Get-LastJsonLine $raw).verdict.child
  Assert-Test ($child.exit -eq 23 -and $child.timedOut -eq $false -and $child.stderrCode -ceq 'FIXTURE_REINSTALL_EXIT' -and
    $child.sourcePosition -cmatch '^bootstrap\.ps1:[0-9]+$' -and $child.type -and
    $child.stepTail[-1].name -ceq 'cleanup' -and $child.stepTail[-1].result -ceq 'failed' -and
    $child.stepTail[-1].code -ceq 'FIXTURE_REINSTALL_STEP_REFUSED' -and $child.evidenceDirectory -ieq $inherited -and
    $raw -cnotmatch 'fixture-raw') 'ABRUPT_REINSTALL_EXIT_DIAGNOSTICS_LOST_OR_UNSAFE'
  $run = Invoke-StageChild $PowerShellExe $args 0 $null @{FLEET_FIXTURE_EXIT='native'}
  $last = $run.last
  $detail = Get-LastJsonLine ([IO.File]::ReadAllText((Join-Path $last.evidenceDirectory 'verdict.json')))
  Assert-Test ($last.step -ceq 'cleanup' -and $last.code -ceq 'BOOTSTRAP_STAGE_FAILED' -and
    $detail.verdict.error.exceptionChain[0].type -ceq 'System.IO.IOException' -and
    $detail.verdict.error.exceptionChain[0].message -ceq '[redacted]') 'NATIVE_REINSTALL_FAILURE_LOST'
  $run = Invoke-StageChild $PowerShellExe $args 0 $null @{FLEET_FIXTURE_EXIT='shadow'}
  $last = $run.last
  $detail = Get-LastJsonLine ([IO.File]::ReadAllText((Join-Path $last.evidenceDirectory 'verdict.json')))
  Assert-Test ($last.step -ceq 'cleanup' -and $last.code -ceq 'FIXTURE_REINSTALL_STEP_REFUSED' -and
    $detail.verdict.detail.why -ceq 'fixture-stage-shadow') 'LOCAL_STAGE_SHADOWED_DEBUG_ENTRY_MODE'
  $run = Invoke-StageChild $PowerShellExe $args 0 $null @{FLEET_FIXTURE_EXIT='restart'}
  Assert-Test ($run.last.step -ceq 'host' -and $run.last.code -ceq 'RESTART_THEN_RUN_THE_SAME_COMMAND') 'RESTART_VERDICT_LOST'
  $run = Invoke-StageChild $PowerShellExe $args 0 $null @{FLEET_FIXTURE_EXIT='cleanup'}
  $last = $run.last
  $detail = Get-LastJsonLine ([IO.File]::ReadAllText((Join-Path $last.evidenceDirectory 'verdict.json')))
  Assert-Test ($last.step -ceq 'cleanup' -and $last.code -ceq 'FIXTURE_REINSTALL_STEP_REFUSED' -and
    $detail.verdict.cleanupError.exceptionChain[0].type) 'CLEANUP_EXCEPTION_MASKED_REINSTALL_FAILURE'
  return
}

if ($ImportedReinstall) {
  $FleetResources.ciRoot = Join-Path $Work 'ci'
  $FleetResources.journalRoot = Join-Path $Work 'journal'
  $FleetResources.controlRoot = Join-Path $Work 'control'
  $operator = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $fixtureCompanionSid = 'S-1-5-21-1-2-3-1002'
  $target = Join-Path $Work 'WhimwrenResident-Linux'
  $disk = Join-Path $target 'ext4.vhdx'
  $recordFile = Join-Path $FleetResources.ciRoot 'resident\install\companion-wsl.json'
  foreach ($directory in @($target, (Split-Path -Parent $recordFile), $FleetResources.journalRoot)) {
    $null = [IO.Directory]::CreateDirectory($directory)
  }
  [IO.File]::WriteAllText($disk, 'fixture-disk')
  $record = @{contract='whimwren.independent-ci.companion-wsl/1'; stage='imported'; imported=$true; archiveSha256=('a'*64);
    target=$disk; companionSid=$fixtureCompanionSid; distro=$FleetResources.distribution}
  [IO.File]::WriteAllText($recordFile, (ConvertTo-JsonLine $record))
  $registration = @{id='{71000000-0000-4000-8000-000000000008}'; name=$record.distro; basePath=$target}
  function Get-LocalUser { @{Name=$FleetResources.account; SID=@{Value=$fixtureCompanionSid}} }
  function Get-FleetProfileDirectory { $Work }
  function Get-FleetWslRegistryRows([string]$owner) { if ($owner -ceq $fixtureCompanionSid) { $registration } }
  function Assert-FleetDeliveryTrust([string]$path) { Assert-Test ($path -ieq $recordFile) 'WRONG_IMPORTED_RECORD_TRUST_CHECK' }
  function Get-FleetServices {
    foreach ($name in $FleetResources.services) {
      @{Name=$name; State='Running'; ProcessId=42; PathName=(Join-Path $FleetResources.ciRoot 'resident\bin\service.exe')}
    }
  }
  function Get-FleetTasks { @{TaskName='WhimwrenCIResidentCompanion'; State='Ready'} }
  function Get-FleetFirewallRules {}
  function Save-FleetConnectionCarriers($context) { $Work }
  function Get-FleetProductPaths {}
  $context = @{machine='FIXTURE'; action='Install'; operatorSid=$operator; debugBaseSha256=('b'*64)
    archiveSha256=('c'*64); acceptanceSha256=('d'*64)}
  $journal = Join-Path $FleetResources.journalRoot 'operation.json'
  $previous = New-FleetProgress $context 'Reinstall'
  $previous.step = 'install'
  $previous.debugCleanupComplete = $true
  $previous.debugLaunchStarted = $true
  $previous.drainReceiptId = '71000000-0000-4000-8000-000000000004'
  Write-FleetProgress $journal $previous
  $context.archiveSha256 = 'e'*64
  $context.acceptanceSha256 = 'f'*64
  $progress = Read-FleetProgress $journal $context -RetargetReinstall
  $context.operationId = $progress.operationId
  Assert-Test ($progress.step -ceq 'intent' -and (Get-Key $progress 'debugLaunchStarted') -ne $true -and
    $progress.debugPreviousStep -ceq 'install' -and $progress.debugPreviousArchiveSha256 -ceq $previous.archiveSha256 -and
    $progress.operationId -ceq $previous.operationId -and $progress.drainReceiptId -ceq $previous.drainReceiptId) 'NEW_ARCHIVE_REUSED_PREVIOUS_INSTALL_CURSOR'
  $progress.step = 'cleanup'
  Write-FleetProgress $journal $progress
  $context.archiveSha256 = '1'*64
  $context.acceptanceSha256 = '2'*64
  $retry = Read-FleetProgress $journal $context -RetargetReinstall
  Assert-Test ($retry.step -ceq 'cleanup' -and $retry.debugPreviousArchiveSha256 -ceq $previous.archiveSha256 -and
    $retry.drainReceiptId -ceq $previous.drainReceiptId) 'RETARGET_LOST_PREVIOUS_LAUNCH_OR_REOPENED_COMPANION_RESUME'
  # The formal path reads an imported record exactly as the debug round does: a
  # location hint for cleanup, never runtime qualification (task 98440358).
  $formal = Get-FleetInventory
  Assert-Test ($formal.complete -and @($formal.unknown).Count -eq 0 -and $null -ne $formal.companionWsl -and
    $formal.companionWsl.stage -ceq 'imported' -and @($formal.wsl | Where-Object { $_.kind -ceq 'dedicated' }).Count -eq 1) (
    'FORMAL_INVENTORY_REFUSED_UNQUALIFIED_WSL: complete=' + $formal.complete + '; unknown=' + (@($formal.unknown) -join ',') +
    '; failure=' + $formal.companionWslFailure + '; record=' + [bool]$formal.companionWsl + '; stage=' + (Get-Key $formal.companionWsl 'stage') +
    '; kinds=' + (@($formal.wsl | ForEach-Object { $_.kind }) -join ','))
  $facts = Invoke-FleetCleanupPreflight $context
  Assert-Test ($facts.complete -and @($facts.wsl).Count -eq 1 -and @($facts.wsl)[0].kind -ceq 'dedicated' -and
    @($facts.wsl)[0].basePath -ieq $target -and $context.companionWsl.stage -ceq 'imported' -and
    $context.companionWsl.imported -eq $true -and [IO.File]::Exists($disk)) 'DEBUG_PREFLIGHT_LOST_IMPORTED_TARGET'
  Assert-Test ((Get-FleetStepState 'cleanup' $context) -ceq 'pending') 'CLEANUP_OBSERVER_DID_NOT_RECOGNIZE_IMPORTED_TARGET'
  $registration.basePath = Join-Path $Work 'different'
  $refusal = try { $null = Invoke-FleetCleanupPreflight $context; 'ACCEPTED' } catch { $_.Exception.Message }
  Assert-Test ($refusal -ceq 'FLEET_LOCAL_INVENTORY_INCOMPLETE:FLEET_WSL_REGISTRATION_PATH_REFUSED' -and
    [IO.File]::Exists($disk)) 'DEBUG_PREFLIGHT_ACCEPTED_CHANGED_IMPORTED_TARGET'
  return
}

if ($CompanionResume -or $StaleResume) {
  $FleetResources.ciRoot = Join-Path $Work 'ci'
  $FleetDebugRoot = Join-Path $Work 'debug'
  $archive = 'a' * 64
  $source = 'b' * 64
  $package = 'c' * 64
  $nodeName = 'desk-fixture'
  $head = '89060217f1e4a50f17088f61b4b89819e1d39a23'
  $acceptance = 'e' * 64
  $sid = 'S-1-5-21-1-2-3-1001'
  $operation = '1' * 32
  $prepare = Join-Path $FleetDebugRoot ('work\p-' + $archive.Substring(0,16) + '\prepare')
  $root = Join-Path $FleetResources.ciRoot 'resident'
  foreach ($dir in @($prepare, (Join-Path $root 'upgrade'), (Join-Path $root 'state'), (Join-Path $root 'install'))) {
    [void][IO.Directory]::CreateDirectory($dir)
  }
  function Assert-FleetDeliveryTrust([string]$path) { Assert-Test (Test-Path -LiteralPath $path) 'EXPECTED_PROTECTED_PATH' }
  function Read-FleetConnectionJson([string]$file) {
    (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($file))
  }
  function Save-FixtureJson([string]$file, $value) { [IO.File]::WriteAllText($file, (ConvertTo-JsonLine $value)) }
  function Get-FleetServices { foreach ($name in $FleetResources.services) { @{Name=$name; State='Running'; ProcessId=42} } }
  $receipt = Join-Path $root 'install\install-receipt.json'
  $pause = Join-Path $root 'state\PAUSED.json'
  $request = 'f' * 64
  $roundTree = Join-Path $Work 'round-tree'
  [void][IO.Directory]::CreateDirectory((Join-Path $roundTree 'src'))
  $priorTree = Join-Path $prepare ('tree-' + $head.Substring(0,8) + '\work\independent-ci-resident-v1')
  foreach ($tree in @($roundTree,$priorTree)) {
    $linuxTools = Join-Path $tree 'reinstall\linux'
    [void][IO.Directory]::CreateDirectory($linuxTools)
    foreach ($name in @('first-install.py','finish-archive-import.py')) {
      [IO.File]::WriteAllText((Join-Path $linuxTools $name), '# fixture')
    }
  }
  [void][IO.Directory]::CreateDirectory((Join-Path $root 'config'))
  $candidateSource = Join-Path $roundTree 'src\train-recovery.mjs'
  $priorSource = "import { appJwt } from '../../../scripts/runner/clued-runner-job-started.mjs';"
  [IO.File]::WriteAllText($candidateSource, $priorSource)
  $residentManifest = Join-Path $root 'config\resident-installed-manifest.json'
  Save-FixtureJson $residentManifest @{files=@(@{path='src/train-recovery.mjs'; sha256=(Sha256File $candidateSource)})}
  Save-FixtureJson $receipt @{packageManifestSha256=$package; residentManifestSha256=(Sha256File $residentManifest)}
  Save-FixtureJson $pause @{source=@{requestSha256=$request}}
  $linuxManifest = '3' * 64
  $current = @{upgradeOrdinal=1; packageManifestSha256=$package; linux=@{upgradeOrdinal=1; manifestSha256=$linuxManifest; ciSourceManifestSha256=$source};
    ciSourceManifestSha256=$source; installReceiptSha256=(Sha256File $receipt)}
  $factsFile = Join-Path $root 'upgrade\mailbox\responses\version-facts.json'
  [void][IO.Directory]::CreateDirectory((Split-Path -Parent $factsFile))
  $facts = @{contract='whimwren.independent-ci.linux-version-facts/2'; upgradeOrdinal=1; staged=$null; pinsOk=$true
    ciSourceManifestSha256=$source; sourceCommit=$head; manifestSha256=$linuxManifest; liveMatchesCurrent=$true}
  Save-FixtureJson $factsFile $facts
  $plan = [ordered]@{archive_sha256=$archive; commit=$head; ciSourceManifestSha256=$source; packageManifestSha256=$package;
    node=$nodeName; firstInstall=@{operatorSid=$sid; wslVhdxDirectory='D:\whimwren-resident\wsl\WhimwrenResident-Linux'}; launcher=$null}
  $currentFile = Join-Path $root 'upgrade\current.json'
  $planFile = Join-Path $prepare 'install-plan.json'
  Save-FixtureJson $currentFile $current
  function Save-LauncherPlan($plan, [string]$dryPin) {
    $plan.launcher = $null
    $raw = (ConvertTo-Json -InputObject $plan -Depth 8 -Compress) -creplace ',"launcher":null\}$', ",`n  `"launcher`": null`n}`n"
    [IO.File]::WriteAllText($planFile, $raw)
    $launcher = Join-Path $prepare 'launcher.ps1'
    $lines = @(
      ('$FleetPlanSha256 = ''{0}''   # fixture' -f (Sha256File $planFile)),
      ('$PlanSha256 = ''{0}''   # fixture' -f $dryPin))
    [IO.File]::WriteAllLines($launcher, $lines)
    $pathJson = ConvertTo-Json -InputObject $launcher -Compress
    $ending = "  `"launcher`": {`n    `"path`": $pathJson,`n    `"sha256`": `"$(Sha256File $launcher)`"`n  }"
    [IO.File]::WriteAllText($planFile, $raw.Replace('  "launcher": null', $ending))
  }
  $dryPlanSha = '4' * 64
  Save-LauncherPlan $plan $dryPlanSha
  # Successful Windows/WSL install with a failed companion switch, in the
  # terminal format emitted by the round-12 launcher at 89060217f.
  $terminal = [ordered]@{contract='whimwren.independent-ci.source-v2-windows-launch-terminal/1'
    status='R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED'; role='held'; sourceSha=$head; packageHead=$head
    planSha256=$dryPlanSha; uninstall=@{}; archive=@{}
    install=@{status='RESIDENT_INSTALLED'; receiptSha256=(Sha256File $receipt); started=$true; installedPackage=$null}
    parentAcl=@{}; train=@{runnerQuiet=$true; role='held'}; verify=@{status='RESIDENT_VERIFIED'; installedPackage=$null}
    pause=@{verified=$true; confirmed=$true; requestSha256=$request; paused=@{sha256=(Sha256File $pause); text=[IO.File]::ReadAllText($pause)}}
    companion=@{started=$false; firstInstallSwitch=$true}; rearm=@{requested=$false; cleared=$false}
    companionHeadless=@{ran=$true; status='COMPANION_HEADLESS_FELL_BACK'; result=@{fellBack=$true}}
    fileLocks=@{}; linux=@{}; carriedTokens=@{}; installedPackage=$null
    completed=@('install','verify'); at='2026-11-28T16:21:51.0000000+00:00'}
  $log = Join-Path $Work 'launcher.jsonl'
  Add-ResultLine $log (ConvertTo-Json -InputObject $terminal -Depth 6)
  $ctx = @{archiveSha256=('8'*64); acceptanceSha256=('9'*64); commit=('7'*40); sourceSha256=('6'*64);
    debugBaseSha256=('5'*64); operatorSid=$sid; machine='fixture'; action='Install'}
  $oldContext = $ctx.Clone()
  $oldContext.archiveSha256 = $archive
  $oldContext.acceptanceSha256 = $acceptance
  $oldContext.commit = $head
  $oldContext.sourceSha256 = $source
  $journal = Join-Path $Work 'operation.json'
  $oldProgress = New-FleetProgress $oldContext 'Reinstall'
  $oldProgress.operationId = $operation
  $oldProgress.step = 'install'
  $oldProgress.debugCleanupComplete = $true
  $oldProgress.debugLaunchStarted = $true
  Write-FleetProgress $journal $oldProgress
  if ($StaleResume) {
    $historicalLaunch = Join-Path $prepare ('launch-debug-' + ('6' * 32))
    [void][IO.Directory]::CreateDirectory($historicalLaunch)
    Save-FixtureJson (Join-Path $historicalLaunch 'terminal.json') $terminal
    $oldReceipt = Sha256File $receipt
    $replacement = 'a6fc3ffe-2508-4b42-b834-57b256aa536a'
    $sealedGrant = '44e3032d-8288-402c-b7de-1050ea6f7745'
    $upgradeGrant = '965edfb9-588e-44ec-bdf4-0c4178b51ba4'
    $newSource = 'd' * 64
    $newHead = 'd' * 40
    $ops = Join-Path $root 'upgrade\ops'
    $op = Join-Path $ops $replacement
    [void][IO.Directory]::CreateDirectory($op)
    $trustFile = Join-Path $root 'record\acceptance.json'
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $trustFile))
    Save-FixtureJson $trustFile @{ownerDecisionRef=$sealedGrant}
    $newPackage = 'f' * 64
    $newReceipt = @{contract='whimwren.independent-ci.resident-install-receipt/7'; upgradeOrdinal=2; inheritedFrom=$oldReceipt;
      writtenBy='WhimwrenCIUpgrader'; node=@{nodeName=$nodeName}; packageManifestSha256=$newPackage;
      acceptanceSha256=(Sha256File $trustFile); ciSourceManifestSha256=$newSource;
      residentManifestSha256=(Sha256File $residentManifest); upgrade=@{opId=$replacement;requestId=$replacement;
        grantId=$upgradeGrant; decisionRef=$sealedGrant; fromUpgradeOrdinal=1}; linux=@{upgradeOrdinal=2;
        ciSourceManifestSha256=$newSource; manifestSha256=$linuxManifest}}
    $requestFile = Join-Path $op '000-request.json'
    Save-FixtureJson $requestFile @{contract='whimwren.independent-ci.resident-upgrade-request/1';requestId=$replacement;
      node=$nodeName; packageManifestSha256=$newPackage; acceptanceDecisionRef=$sealedGrant}
    $upgradePlan = @{contract='whimwren.independent-ci.resident-upgrade-plan/2';opId=$replacement;node=$nodeName;
      requestSha256=(Sha256File $requestFile);fromUpgradeOrdinal=1;toUpgradeOrdinal=2;acceptanceDecisionRef=$sealedGrant;
      packageManifestSha256=$newPackage; current=@{installReceiptSha256=$oldReceipt;packageManifestSha256=$package;
        ciSourceManifestSha256=$source}; target=@{ciSourceManifestSha256=$newSource;
        residentManifestSha256=(Sha256File $residentManifest);linux=@{manifestSha256=$linuxManifest;sourceCommit=$newHead}}}
    $upgradePlanFile = Join-Path $op '010-accept.plan.json'
    Save-FixtureJson $upgradePlanFile $upgradePlan
    Save-FixtureJson $receipt $newReceipt
    $current = @{contract='whimwren.independent-ci.resident-upgrade-ordinal/1';upgradeOrdinal=2;opId=$replacement;
      installReceiptSha256=(Sha256File $receipt);residentManifestSha256=(Sha256File $residentManifest);
      packageManifestSha256=$newPackage;ciSourceManifestSha256=$newSource;linux=$newReceipt.linux}
    Save-FixtureJson $currentFile $current
    $facts.upgradeOrdinal = 2
    $facts.ciSourceManifestSha256 = $newSource
    $facts.sourceCommit = $newHead
    Save-FixtureJson $factsFile $facts
    $contract = 'whimwren.independent-ci.resident-upgrade-journal/1'
    $terminalFile = Join-Path $op '900-terminal.json'
    Save-FixtureJson $terminalFile @{contract=$contract;opId=$replacement;seq=900;step='terminal';kind='terminal';
      outcome='SUCCEEDED';upgradeOrdinal=2;grantId=$upgradeGrant}
    foreach ($step in @(@{name='accept';seq=10;detail=@{planSha256=(Sha256File $upgradePlanFile)}},
                       @{name='switch-windows';seq=85;detail=@{upgradeOrdinal=2}},
                       @{name='verify';seq=100;detail=@{upgradeOrdinal=2}},
                       @{name='resume';seq=110;detail=@{pausedBy='upgrade';resumed=$true}})) {
      $name = '{0:d3}-{1}.result.json' -f $step.seq,$step.name
      Save-FixtureJson (Join-Path $op $name) @{contract=$contract;opId=$replacement;seq=$step.seq;
        step=$step.name;kind='result';ok=$true;detail=$step.detail;
        after=@{plan=@{sha256=(Sha256File $upgradePlanFile)}; current=@{sha256=(Sha256File $currentFile)};
          'live:install\install-receipt.json'=@{sha256=(Sha256File $receipt)}}}
    }
    Save-FixtureJson (Join-Path $root 'upgrade\status.json') @{contract='whimwren.independent-ci.resident-upgrade-status/2';op=$null}
    [IO.File]::Delete($pause)
    function Assert-FleetDebugAttemptIdle($subject) {
      Assert-Test ($subject.operationId -ceq $operation -and $subject.archiveSha256 -ceq $archive) 'STALE_LAUNCH_IDLE_SUBJECT'
    }
    $progress = Read-FleetProgress $journal $ctx -RetargetReinstall
    if ($StaleResume -ceq 'refuse') {
      $goodCurrent = [IO.File]::ReadAllText($currentFile)
      $goodTerminal = [IO.File]::ReadAllText($log)
      $goodUpgrade = [IO.File]::ReadAllText($terminalFile)
      $goodReceipt = [IO.File]::ReadAllText($receipt)
      $goodFacts = [IO.File]::ReadAllText($factsFile)
      [IO.File]::Delete($terminalFile)
      $current.upgradeOrdinal = 3
      Save-FixtureJson $currentFile $current
      $terminal.planSha256 = '0' * 64
      $terminal.pause.confirmed = $false
      Save-FixtureJson $log $terminal
      try { $null = Get-FleetDebugCompanionResume $ctx $progress $log $roundTree; throw 'TAMPER_ACCEPTED' }
      catch {
        $checks = $_.Exception.Data['FleetDebugResumeChecks']
        $codes = @($checks | ForEach-Object { Get-Key $_ 'code' })
        foreach ($code in @('PLAN_SHA256','TERMINAL_PAUSE_CONFIRMED')) {
          Assert-Test (@($codes | Where-Object { $_ -like ("*:" + $code) }).Count -eq 1) ('MISSING_REFUSAL_' + $code + ' ' + $_.Exception.Message)
        }
        # The upgrade count is stale, not tampered: a third generation gives up the resume, it is no refusal of its own,
        # and neither is the chain of upgrades since the launch (one or several, finished or not).
        Assert-Test (@($codes | Where-Object { $_ -like '*:CURRENT_GENERATION' -or $_ -clike 'FLEET_DEBUG_REPLACEMENT_UNCONFIRMED:*' }).Count -eq 0) (
          'UPGRADE_COUNT_REFUSED ' + ($codes -join ','))
      }
      [IO.File]::WriteAllText($log, $goodTerminal)
      [IO.File]::WriteAllText($terminalFile, $goodUpgrade)
      # Upgraded twice or more since the launch (DESK runs the 33rd package, upgraded many times): the one-step chain the
      # resume knew does not lead to this generation. Stale: no resume, a whole reinstall.
      Save-FixtureJson $currentFile $current
      $giveUp = Get-FixtureResumeOutcome { Get-FleetDebugCompanionResume $ctx $progress $log $roundTree }
      Assert-Test ($giveUp -ceq 'NO_RESUME') ('UPGRADED_TWICE_NOT_GIVEN_UP ' + $giveUp)
      [IO.File]::WriteAllText($currentFile, $goodCurrent)
      $facts.sourceCommit = '1' * 40
      Save-FixtureJson $factsFile $facts
      $newReceipt.inheritedFrom = '1' * 64
      Save-FixtureJson $receipt $newReceipt
      # A chain that does not lead back to the launch's receipt is another line of upgrades: stale the same way.
      $giveUp = Get-FixtureResumeOutcome { Get-FleetDebugCompanionResume $ctx $progress $log $roundTree }
      Assert-Test ($giveUp -ceq 'NO_RESUME') ('OTHER_UPGRADE_CHAIN_NOT_GIVEN_UP ' + $giveUp)
      [IO.File]::WriteAllText($receipt, $goodReceipt)
      [IO.File]::WriteAllText($factsFile, $goodFacts)
      $stopped = Get-LastJsonLine $goodTerminal
      $stopped.status = 'STOPPED'
      Save-FixtureJson $log $stopped
      # A later generation over an old launch that never paused, or whose log is gone, is stale: no resume, a whole reinstall.
      $giveUp = Get-FixtureResumeOutcome { Get-FleetDebugCompanionResume $ctx $progress $log $roundTree }
      Assert-Test ($giveUp -ceq 'NO_RESUME') ('STOPPED_TERMINAL_NOT_GIVEN_UP ' + $giveUp)
      [IO.File]::Delete($log)
      $giveUp = Get-FixtureResumeOutcome { Get-FleetDebugCompanionResume $ctx $progress $log $roundTree }
      Assert-Test ($giveUp -ceq 'NO_RESUME') ('MISSING_LAUNCH_LOG_NOT_GIVEN_UP ' + $giveUp)
      [IO.File]::WriteAllText($log, $goodTerminal)
      $hashFile = (Get-Command Sha256File -CommandType Function).ScriptBlock
      function Sha256File([string]$p) {
        if ($p -ceq $currentFile) { return ('1'*64) }
        & $hashFile $p
      }
      try { $null = Get-FleetDebugCompanionResume $ctx $progress $log $roundTree; throw 'LIVE_READBACK_RACE_ACCEPTED' }
      catch { Assert-Test ($_.Exception.Message -ceq 'FLEET_DEBUG_REPLACEMENT_UNCONFIRMED:LIVE_READBACK_CHANGED') $_.Exception.Message }
      return
    }
    # A formal upgrade since the debug launch makes its resume stale: same archive or new, the round gives the resume up
    # and the retargeted cursor reinstalls as a whole (PLAN-cicd-endstate-s6-s8-20261130 section 11, table row 9).
    $same = Get-FixtureResumeOutcome { Get-FleetDebugCompanionResume $oldContext (Read-FleetProgress $journal $oldContext -RetargetReinstall) $log $roundTree }
    $stale = Get-FixtureResumeOutcome { Get-FleetDebugCompanionResume $ctx $progress $log $roundTree }
    Assert-Test ($same -ceq 'NO_RESUME' -and $stale -ceq 'NO_RESUME') ('FORMAL_REPLACEMENT_NOT_GIVEN_UP same=' + $same + ' stale=' + $stale)
    if ($StaleResume -cin @('handoff','generate')) {
      $nodeId = 'f1000000-0000-4000-8000-000000000001'
      $binding = 'f1000000-0000-4000-8000-000000000002'
      $nextGrant = 'f1000000-0000-4000-8000-000000000003'
      $previousOp = 'f1000000-0000-4000-8000-000000000004'
      $previousDrain = 'f1000000-0000-4000-8000-000000000005'
      $newOp = 'f1000000-0000-4000-8000-000000000006'
      $newDrain = 'f1000000-0000-4000-8000-000000000007'
      $returned = 'f1000000-0000-4000-8000-000000000008'
      if ($StaleResume -ceq 'handoff') {
      $targetDir = Join-Path $FleetDebugRoot ('recovery\' + $newOp)
      $assets = Join-Path $targetDir 'assets'
      [void][IO.Directory]::CreateDirectory($assets)
      $approvalFile = Join-Path $targetDir 'approval.json'
      $bootstrapFile = Join-Path $assets 'fleet-node-g000034.bootstrap.ps1'
      $archiveFile = Join-Path $assets 'fleet-node-g000034.tar'
      $acceptFile = Join-Path $assets 'fleet-node-g000034.acceptance.json'
      $sumsFile = Join-Path $assets 'fleet-node-g000034.first-install.SHA256SUMS'
      $mainSums = Join-Path $assets 'SHA256SUMS'
      foreach ($file in @($bootstrapFile,$archiveFile,$acceptFile,$sumsFile,$mainSums)) { [IO.File]::WriteAllText($file, $file) }
      $target = @{repository='fixture/repo';version='g000034'; grant_id=$nextGrant; receipt_id=$returned;
        accepted_at='2026-11-29T14:00:00Z'; request_sha256=('2'*64); archive_sha256=(Sha256File $archiveFile);
        acceptance_sha256=(Sha256File $acceptFile)}
      $approval = @{contract='whimwren.independent-ci.stale-reinstall-approval/1';operatorSid=$sid; journalId=$operation;
        maintenanceOperationId=$newOp; bindingGeneration=1; zeroNodeConsent=$true; nodeId=$nodeId;bindingId=$binding;
        replacementOperationId=$replacement;previousGrantId=$sealedGrant;previousOperationId=$previousOp;previousDrainReceiptId=$previousDrain;
        debugBaseSha256=$oldContext.debugBaseSha256;replacedReceiptSha256=$oldReceipt;replacementCurrentSha256=(Sha256File $currentFile);
        replacementReceiptSha256=(Sha256File $receipt);replacementSourceSha256=$newSource;sourceSha256=('3'*64);bootstrapSha256=(Sha256File $bootstrapFile);
        sumsSha256=(Sha256File $mainSums);firstInstallSumsSha256=(Sha256File $sumsFile);targetFingerprint=$target}
      Save-FixtureJson $approvalFile $approval
      } else {
        # -StaleReinstall writes what the handoff fixture above writes by hand: the fields copied from the node, the assets
        # copied beside them. G1-G9 of PLAN-stale-reinstall-approval-20261129.
        function New-FleetDebugDirectory([string]$path, [string]$reader = '', [string]$writer = '') { [void][IO.Directory]::CreateDirectory($path) }
        $oldProgress.debugGrantId = $sealedGrant
        $oldProgress.maintenanceOperationId = $previousOp
        $oldProgress.drainReceiptId = $previousDrain
        $oldProgress.bindingId = $binding
        $oldProgress.bindingGeneration = 1
        Write-FleetProgress $journal $oldProgress
        foreach ($dir in @('upgrade\inbox','broker')) { [void][IO.Directory]::CreateDirectory((Join-Path $root $dir)) }
        $from = Join-Path $Work 'from'
        [void][IO.Directory]::CreateDirectory($from)
        $tag = 'fleet-node-g000034'
        $mainNames = @("$tag.tar","$tag.bootstrap.ps1","$tag.release.json","$tag.prereq-manifest.json")
        foreach ($name in $mainNames) { [IO.File]::WriteAllText((Join-Path $from $name), ('fixture ' + $name)) }
        [IO.File]::WriteAllText((Join-Path $from "$tag.first-install-kit.json"), '{"record":{"scope":"global"}}')
        $fromAccept = Join-Path $from "$tag.acceptance.json"
        Save-FixtureJson $fromAccept @{repository='fixture/repo';version='g000034';commit=('7'*40);cluedDecision=$nextGrant;
          archive_sha256=(Sha256File (Join-Path $from "$tag.tar"));ciSourceManifestSha256=('3'*64)}
        [IO.File]::WriteAllText((Join-Path $from 'SHA256SUMS'),
          (@($mainNames | ForEach-Object { (Sha256File (Join-Path $from $_)) + '  ' + $_ }) -join "`n") + "`n")
        [IO.File]::WriteAllText((Join-Path $from "$tag.first-install.SHA256SUMS"),
          ((Sha256File (Join-Path $from "$tag.first-install-kit.json")) + "  $tag.first-install-kit.json`n"))
        $listed = Read-Sha256Sums ([IO.File]::ReadAllText((Join-Path $from 'SHA256SUMS')))
        $listed["$tag.first-install-kit.json"] = Sha256File (Join-Path $from "$tag.first-install-kit.json")
        $fromFiles = @(Get-ChildItem -LiteralPath $from -File -Force).Count
        $assetNames = @(Get-ChildItem -LiteralPath $from -File -Force | ForEach-Object { $_.Name })
        [IO.File]::WriteAllText((Join-Path $from 'notes.txt'), 'not an asset')
        $probeFile = Join-Path $root 'broker\renew-ci.json'
        $recoveryRoot = Join-Path $FleetDebugRoot 'recovery'
        # The server's view as a healthy sole node shows it (connection self and fleet_maintenance status, read when asked);
        # $change edits one copy. The Broker's cached file beside it is the view from before the package was sealed, half an
        # hour old, unless -CacheAgrees: it is never what decides. The probe is judged at the fixture's time, not the machine's.
        $fixtureNow = [DateTimeOffset]::Parse('2026-11-29T14:30:00Z')
        function Get-FleetStaleReinstallNow { $fixtureNow }
        function New-FixtureView {
          @{at=$fixtureNow.AddSeconds(-5).ToString('o'); expiresAt=$fixtureNow.AddMinutes(10).ToString('o'); code=$null; onDuty=$false
            nodeId=$nodeId; bindingId=$binding; bindingGeneration=1
            fleetTarget=@{repository='fixture/repo'; version='g000034'; grant_id=$nextGrant; receipt_id=$returned
              accepted_at='2026-11-29T14:00:00Z'; request_sha256=('2'*64); archive_sha256=$listed["$tag.tar"]
              acceptance_sha256=(Sha256File $fromAccept); reinstall_eligible=$true; reinstall_busy=$false; has_other_healthy=$false
              operation_id=$previousOp
              holder_package=@{maintenance='delisted'; grantId=$sealedGrant; classification='previous'; source=$newSource}}
            maintenance=@{state='delisted'; operation_id=$previousOp; receipt_id=$previousDrain}}
        }
        function Save-FixtureProbe([scriptblock]$change = {}, [switch]$CacheAgrees) {
          $view = New-FixtureView
          & $change $view $fixtureNow
          $script:live = $view
          $cache = New-FixtureView
          if (-not $CacheAgrees) {
            $cache.at = $fixtureNow.AddMinutes(-30).ToString('o')
            $cache.fleetTarget.version = 'g000033'; $cache.fleetTarget.grant_id = $sealedGrant
            $cache.fleetTarget.archive_sha256 = '5'*64; $cache.fleetTarget.acceptance_sha256 = '6'*64
            $cache.fleetTarget.holder_package.classification = 'current'
          }
          Save-FixtureJson $probeFile $cache
        }
        $script:live = $null
        $script:liveDrop = @()
        $script:connectFailure = $null
        $fixtureConnection = @{scope='global'; nodeId=$nodeId; bindingId=$binding; generation=1}
        function Connect-FleetMaintenance($kitRecord, $carriedSite, [string]$nodeExe, [string]$tool) {
          Assert-Test ((Get-Key $kitRecord 'scope') -ceq 'global' -and $null -eq $carriedSite -and $nodeExe -ceq 'fixture-node.exe' -and
            $tool -ceq 'fixture-tool.mjs') 'LIVE_CONNECT_INPUTS'
          if ($script:connectFailure) { throw $script:connectFailure }
          $fixtureConnection
        }
        # Both replies reach the reader as the real RPC's JavaScriptSerializer gives them, not as hashtables.
        $replyJson = New-Object Web.Script.Serialization.JavaScriptSerializer
        function Invoke-FleetNodeRpc($connection, $rpc, $data) {
          $view = $script:live
          Assert-Test ($connection.nodeId -ceq $nodeId -and $connection.scope -ceq 'global') 'LIVE_READ_CONNECTION'
          if ($rpc -ceq 'whimwren_ci_connection_self_v1') {
            Assert-Test ($data.scope -ceq 'global' -and $data.Count -eq 1) 'LIVE_SELF_INPUT'
            return $replyJson.DeserializeObject($replyJson.Serialize(@{status='ok'; contract='clued.ci.connection-self/1'
              binding_id=$view.bindingId; connection_expires_at=$view.expiresAt
              node=@{node_id=$view.nodeId; binding_generation=$view.bindingGeneration; state='active'}}))
          }
          Assert-Test ($rpc -ceq 'whimwren_work_verify_v1' -and $data.action -ceq 'fleet_maintenance' -and $data.command -ceq 'status' -and
            $data.scope -ceq 'global' -and $data.node_id -ceq $view.nodeId -and $data.binding_generation -eq $view.bindingGeneration) 'LIVE_READ_NOT_STATUS'
          $reply = @{status='ok'; node_id=$data.node_id; binding_generation=$data.binding_generation; grant_id=$nextGrant
            has_other_healthy=$view.fleetTarget.has_other_healthy; install_ready=$false; state=$view.maintenance.state
            operation_id=$view.maintenance.operation_id; receipt_id=$view.maintenance.receipt_id; fleet_target=$view.fleetTarget; on_duty=$view.onDuty}
          foreach ($key in $script:liveDrop) { [void]$reply.Remove($key) }
          $replyJson.DeserializeObject($replyJson.Serialize($reply))
        }
        function Invoke-FixtureGenerate([bool]$consent) {
          $kept = $FleetResources.journalRoot
          $FleetResources.journalRoot = $Work
          try { New-FleetStaleReinstallApproval $from (Join-Path $from "$tag.bootstrap.ps1") $sid $consent $listed 'fixture-node.exe' 'fixture-tool.mjs' $assetNames }
          finally { $FleetResources.journalRoot = $kept }
        }
        function Get-FixtureRefusal([scriptblock]$run) {
          try { $null = & $run; @{code='ACCEPTED'; items=@()} }
          catch { @{code=[string]$_.Exception.Message; items=@($_.Exception.Data['FleetStaleReinstallPreflight'])} }
        }
        # G8: under a test run, with another lane's argument, in a stage or not elevated, the switch is refused.
        $keptEnv = @($env:CLUED_UNDER_TEST, $env:NODE_TEST_CONTEXT, $env:WHIMWREN_UNDER_TEST)
        try {
          $env:CLUED_UNDER_TEST = $null; $env:NODE_TEST_CONTEXT = $null; $env:WHIMWREN_UNDER_TEST = $null
          $StaleReinstall = $true
          Assert-FleetStaleReinstallArguments $true $false
          $refusals = @(
            { $env:CLUED_UNDER_TEST = '1'; try { Assert-FleetStaleReinstallArguments $true $false } finally { $env:CLUED_UNDER_TEST = $null } },
            { $env:WHIMWREN_UNDER_TEST = '1'; try { Assert-FleetStaleReinstallArguments $true $false } finally { $env:WHIMWREN_UNDER_TEST = $null } },
            { $env:NODE_TEST_CONTEXT = 'child'; try { Assert-FleetStaleReinstallArguments $true $false } finally { $env:NODE_TEST_CONTEXT = $null } },
            { Assert-FleetStaleReinstallArguments $false $false },
            { Assert-FleetStaleReinstallArguments $true $true },
            { $Stage = 'install'; Assert-FleetStaleReinstallArguments $true $false },
            { $Reset = $true; Assert-FleetStaleReinstallArguments $true $false },
            { $StaleReinstallApproval = 'C:\x\approval.json'; Assert-FleetStaleReinstallArguments $true $false })
          foreach ($case in $refusals) {
            Assert-Test ((Get-FixtureRefusal $case).code -ceq 'FLEET_STALE_REINSTALL_ARGUMENT_REFUSED') ('G8_ARGUMENT_ACCEPTED ' + $case)
          }
        } finally { $env:CLUED_UNDER_TEST = $keptEnv[0]; $env:NODE_TEST_CONTEXT = $keptEnv[1]; $env:WHIMWREN_UNDER_TEST = $keptEnv[2]; $StaleReinstall = $false }
        # PR-丙 重装不分代 (PLAN-cicd-endstate-s6-s8-20261130 第 11 节): whatever is installed, of any generation, classification,
        # Grant, source, upgrade count or journal kind, the elevated entry writes an approval the formal lane reads and takes
        # over as a whole reinstall; the target not the accepted package, the node or registration not this one, still refuse,
        # all listed at once. Every case is run and every failure reported together.
        $anyFailures = [Collections.Generic.List[string]]::new()
        $anyCheck = { param($ok, [string]$code) if (-not $ok) { $anyFailures.Add($code) } }
        $anyJournal = [IO.File]::ReadAllBytes($journal)
        $anyFormal = @{ action='Install'; machine=$ctx.machine; operatorSid=$sid; archiveSha256=$listed["$tag.tar"]
          acceptanceSha256=(Sha256File $fromAccept); grantId=$nextGrant; sourceSha256=('3'*64); repository='fixture/repo'; version='g000034'
          bindingId=$binding; bindingGeneration=1; nodeConnection=@{nodeId=$nodeId; bindingId=$binding; generation=1; scope='global'} }
        $plainJournal = { param([string]$mode, [string]$step)
          [ordered]@{contract='whimwren.fleet.lifecycle-progress/1'; operationId=('5'*32); mode=$mode; step=$step; machine=$ctx.machine
            operatorSid=$sid; archiveSha256=('8'*64); acceptanceSha256=('9'*64); action='Install'} }
        $available = { param($p) $p.maintenance = @{state='available'; operation_id=$null; receipt_id=$null}; $p.fleetTarget.operation_id = $null }
        $opA = 'f1000000-0000-4000-8000-0000000000a1'
        $anyCases = [ordered]@{
          # G1: generation 33 as DESK has it: outside, its Grant not null, maintenance available, a debug journal.
          'G1' = @{ probe = { param($p) & $available $p
              $p.fleetTarget.holder_package = @{maintenance='available'; grantId=$sealedGrant; classification='outside'; revoked=$false
                version='g000033'; source=$newSource} }; journal = 'debug'; previous = $null }
          # G2: an older generation the server matches to no sealed package: no Grant, no journal at all.
          'G2' = @{ probe = { param($p) & $available $p
              $p.fleetTarget.holder_package = @{maintenance='available'; grantId=$null; classification='outside'} }; journal = 'none'; previous = $null }
          # G3: no classification (never reported a source), and legacy; journals that are no debug round's.
          'G3_NONE' = @{ probe = { param($p) & $available $p; [void]$p.fleetTarget.Remove('holder_package') }
            journal = (& $plainJournal 'Reinstall' 'complete'); previous = $null }
          'G3_LEGACY' = @{ probe = { param($p) & $available $p; $p.fleetTarget.holder_package = @{maintenance='available'; classification='legacy'} }
            journal = (& $plainJournal 'Fresh' 'launcher'); previous = $null }
          # G4: upgraded in place (current.json upgradeOrdinal 2, as the fixture has it) after a plain reinstall journal.
          'G4' = @{ probe = { param($p) & $available $p; $p.fleetTarget.holder_package = @{maintenance='available'; grantId=$sealedGrant; classification='previous'} }
            journal = (& { $j = & $plainJournal 'Reinstall' 'install'; $j.bindingId = $binding; $j.bindingGeneration = 1; $j }); previous = $null }
          # G5: the target is what is installed: the same upgrade ordinal again.
          'G5' = @{ probe = { param($p) $p.fleetTarget.holder_package = @{maintenance='delisted'; grantId=$nextGrant; classification='current'; source=('3'*64)} }
            journal = 'same-grant'; previous = $previousOp }
          # Bound to package A's approval, run again with package B: B's own directory, following A's operation.
          'BIND_A_THEN_B' = @{ probe = { param($p) $p.maintenance = @{state='delisted'; operation_id=$opA; receipt_id=$newDrain}
              $p.fleetTarget.operation_id = $opA }; journal = 'bound-a'; previous = $opA }
        }
        foreach ($name in $anyCases.Keys) {
          $case = $anyCases[$name]
          try {
            if ([IO.Directory]::Exists($recoveryRoot)) { [IO.Directory]::Delete($recoveryRoot, $true) }
            [IO.File]::WriteAllBytes($journal, $anyJournal)
            $journalValue = $null
            if ($case.journal -ceq 'none') { [IO.File]::Delete($journal) }
            elseif ($case.journal -ceq 'same-grant') {
              $sameGrant = (Read-FleetRecoveryEvidence $journal 4096).value; $sameGrant.debugGrantId = $nextGrant; Save-FixtureJson $journal $sameGrant
            } elseif ($case.journal -ceq 'bound-a') {
              $aDir = Join-Path $recoveryRoot $opA
              [void][IO.Directory]::CreateDirectory($aDir)
              Save-FixtureJson (Join-Path $aDir 'approval.json') @{targetFingerprint=@{acceptance_sha256=('0'*64)}}
              $bound = & $plainJournal 'Reinstall' 'install'
              $bound.maintenanceOperationId = $opA; $bound.bindingId = $binding; $bound.bindingGeneration = 1
              $bound.recoveryApprovalSha256 = Sha256File (Join-Path $aDir 'approval.json')
              Save-FixtureJson $journal $bound
            } elseif ($case.journal -is [Collections.IDictionary]) { Save-FixtureJson $journal $case.journal }
            $journalValue = Get-Key (Read-FleetRecoveryEvidence $journal 4096 -Optional) 'value'
            Save-FixtureProbe $case.probe
            $refusal = Get-FixtureRefusal { $script:anyMade = Invoke-FixtureGenerate $true }
            if ($refusal.code -cne 'ACCEPTED') { & $anyCheck $false ($name + '_REFUSED ' + $refusal.code + ' | ' + ($refusal.items -join ' ')); continue }
            $made = $script:anyMade
            $dir = Split-Path -Parent $made.approval
            & $anyCheck ((Split-Path -Leaf $dir) -cne $opA -and [IO.File]::Exists($made.approval) -and
              [IO.File]::Exists($made.bootstrap)) ($name + '_NOT_WRITTEN ' + $dir)
            # The formal lane reads it and takes whatever was there over with a new cursor for this approval.
            $record = Read-FleetStaleReinstallApproval $made.approval $sid
            $written = $record.value
            $start = Get-FleetStaleReinstallStart $anyFormal $record $null $journalValue $root
            $cursor = $start.progress
            $journalId = $(if ($journalValue) { $journalValue.operationId } else { (Split-Path -Leaf $dir).Replace('-', '') })
            & $anyCheck ($start.takeover -and $cursor.step -ceq 'intent' -and $cursor.mode -ceq 'Reinstall' -and
              $cursor.operationId -ceq $journalId -and $written.journalId -ceq $journalId -and
              $cursor.maintenanceOperationId -ceq (Split-Path -Leaf $dir) -and $cursor.recoveryApprovalSha256 -ceq $record.sha256 -and
              (Get-Key $written 'previousOperationId') -ceq $case.previous -and (Get-Key $cursor 'previousOperationId') -ceq $case.previous) (
              $name + '_NOT_TAKEN_OVER step=' + $cursor.step + ' op=' + $cursor.operationId + ' previous=' + (Get-Key $written 'previousOperationId'))
            foreach ($field in @('replacementCurrentSha256','replacementReceiptSha256','previousGrantId','debugBaseSha256','replacedReceiptSha256')) {
              & $anyCheck (-not $written.ContainsKey($field)) ($name + '_INSTALLED_FIELD ' + $field)
            }
          } catch { & $anyCheck $false ($name + '_THREW ' + $_.Exception.Message) }
        }
        # G4 in the formal lane: a resume past cleanup on a node upgraded in place is not refused. This package installed
        # (whatever the upgrade count) resumes; another package there now is taken over as a whole reinstall.
        try {
          $g4Root = Join-Path $Work 'g4-resident'
          foreach ($dir in @('upgrade','install')) { [void][IO.Directory]::CreateDirectory((Join-Path $g4Root $dir)) }
          $g4Receipt = Join-Path $g4Root 'install\install-receipt.json'
          $g4Context = @{ archiveSha256=('8'*64); sourceSha256=('3'*64); version='g000034'; commit=('7'*40) }
          Save-FixtureJson $g4Receipt @{installedPackage=@{archiveSha256=('8'*64); ciSourceManifestSha256=('3'*64); version='g000034'; commit=('7'*40)}}
          Save-FixtureJson (Join-Path $g4Root 'upgrade\current.json') @{upgradeOrdinal=2; installReceiptSha256=(Sha256File $g4Receipt)}
          & $anyCheck (Test-FleetStaleReinstallRetrySource $g4Root $g4Context) 'G4_UPGRADED_RESUME_REFUSED'
          $g4Context.version = 'g000035'
          & $anyCheck (-not (Test-FleetStaleReinstallRetrySource $g4Root $g4Context)) 'G4_OTHER_PACKAGE_RESUMED'
        } catch { & $anyCheck $false ('G4_RETRY_THREW ' + $_.Exception.Message) }
        # Still refused, all at once: the server's target withdrawn (not accepted, revoked); another archive and Grant than
        # the package, the server no longer letting it reinstall, and a journal of another registration together.
        try {
          if ([IO.Directory]::Exists($recoveryRoot)) { [IO.Directory]::Delete($recoveryRoot, $true) }
          [IO.File]::WriteAllBytes($journal, $anyJournal)
          Save-FixtureProbe { param($p) $p.fleetTarget = $null }
          $refusal = Get-FixtureRefusal { Invoke-FixtureGenerate $true }
          & $anyCheck ($refusal.code -ceq 'FLEET_STALE_REINSTALL_PREFLIGHT_REFUSED' -and -not [IO.Directory]::Exists($recoveryRoot) -and
            @(foreach ($item in @('fleetTarget.version','fleetTarget.grant_id','fleetTarget.archive_sha256','fleetTarget.acceptance_sha256')) {
              if ($refusal.items -cnotcontains $item) { $item } }).Count -eq 0) ('KEEP_WITHDRAWN_TARGET ' + $refusal.code + ' | ' + ($refusal.items -join ' '))
          $other = (Read-FleetRecoveryEvidence $journal 4096).value; $other.bindingId = $newDrain; Save-FixtureJson $journal $other
          Save-FixtureProbe { param($p) $p.fleetTarget.archive_sha256 = ('0'*64); $p.fleetTarget.grant_id = $newDrain; $p.fleetTarget.reinstall_eligible = $false }
          $refusal = Get-FixtureRefusal { Invoke-FixtureGenerate $true }
          & $anyCheck ($refusal.code -ceq 'FLEET_STALE_REINSTALL_PREFLIGHT_REFUSED' -and -not [IO.Directory]::Exists($recoveryRoot) -and
            @(foreach ($item in @('fleetTarget.archive_sha256','fleetTarget.grant_id','journal.bindingId','FLEET_STALE_REINSTALL_LIVE_PROBE_REFUSED:reinstall_eligible')) {
              if ($refusal.items -cnotcontains $item) { $item } }).Count -eq 0) ('KEEP_TOGETHER ' + $refusal.code + ' | ' + ($refusal.items -join ' '))
          # The formal lane: another node than the approval's, or a journal of another registration.
          $keepRecord = @{ sha256=('1'*64); value=@{ journalId=$operation; maintenanceOperationId=$newOp; nodeId=$nodeId; bindingId=$binding
            bindingGeneration=1; sourceSha256=('3'*64); targetFingerprint=@{grant_id=$nextGrant; version='g000034'; repository='fixture/repo'
              archive_sha256=$anyFormal.archiveSha256; acceptance_sha256=$anyFormal.acceptanceSha256}} }
          $otherNode = $anyFormal.Clone(); $otherNode.nodeConnection = @{nodeId=$newDrain; bindingId=$binding; generation=1; scope='global'}
          $code = (Get-FixtureRefusal { Get-FleetStaleReinstallStart $otherNode $keepRecord $null $null $root }).code
          & $anyCheck ($code -ceq 'FLEET_STALE_REINSTALL_SUBJECT_CHANGED') ('KEEP_OTHER_NODE ' + $code)
          $code = (Get-FixtureRefusal { Get-FleetStaleReinstallStart $anyFormal $keepRecord $null @{operationId=$operation; bindingId=$newDrain} $root }).code
          & $anyCheck ($code -ceq 'FLEET_STALE_REINSTALL_PREDECESSOR_CHANGED') ('KEEP_OTHER_REGISTRATION ' + $code)
        } catch { & $anyCheck $false ('KEEP_THREW ' + $_.Exception.Message) }
        if ([IO.Directory]::Exists($recoveryRoot)) { [IO.Directory]::Delete($recoveryRoot, $true) }
        [IO.File]::WriteAllBytes($journal, $anyJournal)
        Assert-Test ($anyFailures.Count -eq 0) ('ANYGEN ' + ($anyFailures -join ' | '))
        # G9: each live-probe item refuses by itself and is named in the code; several are named together.
        $probeApproval = @{nodeId=$nodeId; bindingId=$binding; bindingGeneration=1; previousGrantId=$sealedGrant; replacementSourceSha256=$newSource
          maintenanceOperationId=$newOp; targetFingerprint=@{repository='fixture/repo'; version='g000034'; grant_id=$nextGrant; receipt_id=$returned
            accepted_at='2026-11-29T14:00:00Z'; request_sha256=('2'*64); archive_sha256=$listed["$tag.tar"]; acceptance_sha256=(Sha256File $fromAccept)}}
        $probeOf = { Get-FleetStaleReinstallProbe $fixtureConnection $probeApproval $previousOp }
        # R1: the Broker's file half an hour old with the old target, or no file at all: the server as it is now decides.
        Save-FixtureProbe
        Assert-Test ((& $probeOf).has_other_healthy -ceq $false) ('G9_GOOD_PROBE_REFUSED ' + (Get-FixtureRefusal $probeOf).code)
        [IO.File]::Delete($probeFile)
        Assert-Test ((& $probeOf).version -ceq 'g000034') ('R1_PROBE_NEEDS_THE_CACHE ' + (Get-FixtureRefusal $probeOf).code)
        # R2: a fresh cache that agrees does not pass what the server refuses.
        Save-FixtureProbe { param($p) $p.fleetTarget.operation_id = $newDrain } -CacheAgrees
        $refusal = (Get-FixtureRefusal $probeOf).code
        Assert-Test ($refusal -ceq 'FLEET_STALE_REINSTALL_LIVE_PROBE_REFUSED:operation_id') ('R2_CACHE_DECIDED ' + $refusal)
        Save-FixtureProbe { param($p) $p.fleetTarget.version = 'g000035' } -CacheAgrees
        $refusal = (Get-FixtureRefusal $probeOf).code
        Assert-Test ($refusal -ceq 'FLEET_STALE_REINSTALL_TARGET_CHANGED:version') ('R2_CACHE_DECIDED_TARGET ' + $refusal)
        # R7: a status reply without the target (a server before the migration) is refused, never read from the cache.
        foreach ($key in @('fleet_target')) {
          Save-FixtureProbe -CacheAgrees
          $script:liveDrop = @($key)
          $refusal = (Get-FixtureRefusal $probeOf).code
          $script:liveDrop = @()
          Assert-Test ($refusal -ceq 'FLEET_MAINTENANCE_STATUS_INCOMPLETE') ('R7_INCOMPLETE_STATUS ' + $key + ' ' + $refusal)
        }
        $broken = [ordered]@{
          'nodeId' = { param($p) $p.nodeId = $newDrain }
          'bindingId' = { param($p) $p.bindingId = $newDrain }
          'bindingGeneration' = { param($p) $p.bindingGeneration = 2 }
          'expiresAt' = { param($p, $now) $p.expiresAt = $now.AddSeconds(-1).ToString('o') }
          'reinstall_eligible' = { param($p) $p.fleetTarget.reinstall_eligible = $false }
          'reinstall_busy' = { param($p) $p.fleetTarget.reinstall_busy = $true }
          'operation_id' = { param($p) $p.fleetTarget.operation_id = $newDrain }
          'has_other_healthy' = { param($p) $p.fleetTarget.has_other_healthy = 'no' }
        }
        foreach ($item in $broken.Keys) {
          Save-FixtureProbe $broken[$item]
          $refusal = (Get-FixtureRefusal $probeOf).code
          Assert-Test ($refusal -ceq ('FLEET_STALE_REINSTALL_LIVE_PROBE_REFUSED:' + $item)) ('G9_PROBE_ITEM ' + $item + ' ' + $refusal)
        }
        Save-FixtureProbe { param($p, $now) $p.expiresAt = $now.AddSeconds(-1).ToString('o'); $p.fleetTarget.reinstall_busy = $true }
        $refusal = (Get-FixtureRefusal $probeOf).code
        Assert-Test ($refusal -ceq 'FLEET_STALE_REINSTALL_LIVE_PROBE_REFUSED:expiresAt,reinstall_busy') ('G9_PROBE_ITEMS_TOGETHER ' + $refusal)
        # Duty and the installed package are not read: on duty, another package installed under another Grant, all pass.
        Save-FixtureProbe { param($p) $p.onDuty = $true; $p.fleetTarget.holder_package = @{maintenance='active'; grantId=$nextGrant; classification='outside'} }
        $refusal = (Get-FixtureRefusal $probeOf).code
        Assert-Test ($refusal -ceq 'ACCEPTED') ('G9_INSTALLED_PACKAGE_READ ' + $refusal)
        Save-FixtureProbe { param($p) $p.fleetTarget.version = 'g000035' }
        $refusal = (Get-FixtureRefusal $probeOf).code
        Assert-Test ($refusal -ceq 'FLEET_STALE_REINSTALL_TARGET_CHANGED:version') ('G9_TARGET_CODE_CHANGED ' + $refusal)
        # The formal lane's three rechecks read the server through the stage's own connection, not a directory. They sit in
        # the fence the stage enters with that connection.
        $stageText = (Get-Command Invoke-Stage -CommandType Function).ScriptBlock.ToString()
        Assert-Test ($stageText -cmatch 'Enter-FleetStaleReinstallFence \$residentRoot \$approval \$context \$recoveryFence') 'G9_STAGE_SKIPS_THE_FENCE'
        $stageCalls = @([regex]::Matches($stageText + (Get-Command Enter-FleetStaleReinstallFence -CommandType Function).ScriptBlock.ToString(),
          'Get-FleetStaleReinstallProbe (\S+) ') | ForEach-Object { $_.Groups[1].Value })
        Assert-Test ($stageCalls.Count -eq 3 -and @($stageCalls | Where-Object { $_ -cne '$context.nodeConnection' }).Count -eq 0) (
          'G9_STAGE_PROBE_NOT_LIVE ' + ($stageCalls -join ','))
        # G7 (first half): no journal and nothing to replay: a new reinstall (here stopped at the consent it lacks), not a refusal.
        Save-FixtureProbe
        [IO.File]::Move($journal, $journal + '.away')
        $refusal = Get-FixtureRefusal { Invoke-FixtureGenerate $false }
        [IO.File]::Move($journal + '.away', $journal)
        Assert-Test ($refusal.code -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' -and -not [IO.Directory]::Exists($recoveryRoot)) ('G7_NO_JOURNAL ' + $refusal.code)
        # G1: the only healthy node, no consent: refused before anything is written.
        $refusal = Get-FixtureRefusal { Invoke-FixtureGenerate $false }
        Assert-Test ($refusal.code -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' -and
          -not [IO.Directory]::Exists($recoveryRoot)) ('G1_SOLE_NODE_WITHOUT_CONSENT ' + $refusal.code)
        # G2 (R4): the server's target another archive and version than the package, and no consent, are listed in one refusal;
        # the cache's age is no item.
        Save-FixtureProbe { param($p) $p.fleetTarget.archive_sha256 = '0'*64; $p.fleetTarget.version = 'g000035' }
        $refusal = Get-FixtureRefusal { Invoke-FixtureGenerate $false }
        Assert-Test ($refusal.code -ceq 'FLEET_STALE_REINSTALL_PREFLIGHT_REFUSED' -and -not [IO.Directory]::Exists($recoveryRoot)) ('G2_PREFLIGHT_CODE ' + $refusal.code)
        foreach ($item in @('fleetTarget.archive_sha256','fleetTarget.version','FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT')) {
          Assert-Test ($refusal.items -ccontains $item) ('G2_PREFLIGHT_ITEM_MISSING ' + $item + ' | ' + ($refusal.items -join ' '))
        }
        Assert-Test ($refusal.items.Count -eq 3) ('G2_PREFLIGHT_EXTRA_ITEMS ' + ($refusal.items -join ' '))
        # R4: no connection, or a status without the target: one item live:<code> among the others, nothing written.
        foreach ($case in @(@{fail='FLEET_MAINTENANCE_CONNECTION_REFUSED'; drop=@()}, @{fail=$null; drop=@('fleet_target')})) {
          Save-FixtureProbe -CacheAgrees
          $script:connectFailure = $case.fail; $script:liveDrop = $case.drop
          $refusal = Get-FixtureRefusal { Invoke-FixtureGenerate $true }
          $script:connectFailure = $null; $script:liveDrop = @()
          $code = $(if ($case.fail) { $case.fail } else { 'FLEET_MAINTENANCE_STATUS_INCOMPLETE' })
          Assert-Test ($refusal.code -ceq 'FLEET_STALE_REINSTALL_PREFLIGHT_REFUSED' -and $refusal.items -ccontains ('live:' + $code) -and
            -not [IO.Directory]::Exists($recoveryRoot)) ('R4_LIVE_FAILURE_NOT_LISTED ' + $refusal.code + ' | ' + ($refusal.items -join ' '))
        }
        # G3 (R3): the Broker's file still the old target and half an hour old; the server the sealed package: the approval is
        # written, its fields copied from the server. With consent it and the assets pass the unchanged formal path below.
        Save-FixtureProbe
        $copyTool = (Get-Command Copy-ToWork -CommandType Function).ScriptBlock
        $script:copies = 0
        function Copy-ToWork([string]$source, [string]$dir, [string]$sha256) { $script:copies++; & $copyTool $source $dir $sha256 }
        $made = Invoke-FixtureGenerate $true
        $newOp = Split-Path -Leaf (Split-Path -Parent $made.approval)
        $targetDir = Join-Path $recoveryRoot $newOp
        $assets = Join-Path $targetDir 'assets'
        $approvalFile = Join-Path $targetDir 'approval.json'
        Assert-Test ($newOp -cmatch '^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' -and
          $newOp -ceq (Get-FleetStaleReinstallOperationId $operation $nodeId $binding 1 $previousOp $nextGrant) -and $made.approval -ceq $approvalFile -and
          $made.assets -ceq $assets -and $made.bootstrap -ceq (Join-Path $assets "$tag.bootstrap.ps1") -and
          $script:copies -eq $fromFiles -and @(Get-ChildItem -LiteralPath $assets -File -Force).Count -eq $fromFiles -and
          -not [IO.File]::Exists((Join-Path $assets 'notes.txt'))) 'G3_GENERATED_LAYOUT'
        $written = (Read-FleetRecoveryEvidence $approvalFile 16384).value
        $served = $script:live.fleetTarget
        Assert-Test ($written.nodeId -ceq $nodeId -and $written.bindingId -ceq $binding -and $written.bindingGeneration -eq 1 -and
          @(foreach ($field in @('repository','version','grant_id','receipt_id','accepted_at','request_sha256','archive_sha256','acceptance_sha256')) {
            if ($written.targetFingerprint[$field] -cne $served[$field]) { $field } }).Count -eq 0) 'R3_FINGERPRINT_NOT_FROM_THE_SERVER'
        # G4: not bound yet: the same command lands in the same directory and copies nothing again; what is installed
        # (current.json) is not read, so changing it changes nothing.
        $goodCurrent = [IO.File]::ReadAllText($currentFile)
        $script:copies = 0
        Save-FixtureProbe
        $again = Invoke-FixtureGenerate $true
        Assert-Test ($again.approval -ceq $approvalFile -and $script:copies -eq 0) 'G4_RERUN_MOVED_OR_COPIED'
        $firstBytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($approvalFile))
        [IO.File]::WriteAllText($currentFile, $goodCurrent + ' ')
        $again = Invoke-FixtureGenerate $true
        Assert-Test ($again.approval -ceq $approvalFile -and [Convert]::ToBase64String([IO.File]::ReadAllBytes($approvalFile)) -ceq $firstBytes -and
          @(Get-ChildItem -LiteralPath $recoveryRoot -Directory -Force).Count -eq 1) 'G4_INSTALLED_STATE_READ'
        [IO.File]::WriteAllText($currentFile, $goodCurrent)
        $null = Invoke-FixtureGenerate $true
        Assert-Test ($script:copies -eq 0) 'G4_RERUN_COPIED'
        $approval = (Read-FleetRecoveryEvidence $approvalFile 16384).value
        $target = $approval.targetFingerprint
        Assert-Test ($approval.zeroNodeConsent -ceq $true -and $approval.operatorSid -ceq $sid -and
          $approval.previousOperationId -ceq $previousOp -and $approval.previousDrainReceiptId -ceq $previousDrain) 'G3_APPROVAL_CONSENT_OR_OPERATOR'
        $bootstrapFile = Join-Path $assets "$tag.bootstrap.ps1"
        $archiveFile = Join-Path $assets "$tag.tar"
        $acceptFile = Join-Path $assets "$tag.acceptance.json"
        $sumsFile = Join-Path $assets "$tag.first-install.SHA256SUMS"
      }
      # The formal path after the approval: the hand-written one (handoff) and the generated one (generate) share it.
      $downstream = {
      $record = & {
        function Assert-FleetLocalPath { throw 'LIFECYCLE_NOT_LOADED_BEFORE_UNPACK' }
        function Get-FleetPathItem { throw 'LIFECYCLE_NOT_LOADED_BEFORE_UNPACK' }
        $early = Read-FleetStaleReinstallApproval $approvalFile $sid
        Assert-FleetStaleReinstallAssets $early.value $approvalFile $bootstrapFile $archiveFile $acceptFile $sumsFile
        Assert-Test ($null -eq (Read-FleetRecoveryEvidence (Join-Path $targetDir 'missing.json') -Optional)) 'ABSENT_RECOVERY_EVIDENCE_READBACK'
        $early
      }
      [IO.File]::AppendAllText($archiveFile, 'different archive')
      try {
        Assert-FleetStaleReinstallAssets $record.value $approvalFile $bootstrapFile $archiveFile $acceptFile $sumsFile
        throw 'UNAPPROVED_ARCHIVE_ACCEPTED'
      } catch { Assert-Test ($_.Exception.Message -ceq 'FLEET_STALE_REINSTALL_ASSETS_CHANGED') $_.Exception.Message }
      $formal = @{ action='Install';machine=$ctx.machine;operatorSid=$sid;archiveSha256=$target.archive_sha256;acceptanceSha256=$target.acceptance_sha256;
        grantId=$nextGrant;sourceSha256=$approval.sourceSha256;repository=$target.repository;version=$target.version; bindingId=$binding;
        bindingGeneration=1;nodeConnection=@{nodeId=$nodeId;bindingId=$binding;generation=1;scope='global'};ownerUac=$true
        previewReceipt=($nextGrant + '.' + $target.acceptance_sha256);zeroNodeConsent=$false }
      $oldProgress.debugGrantId = $sealedGrant
      $oldProgress.maintenanceOperationId = $previousOp
      $oldProgress.drainReceiptId = $previousDrain
      $oldProgress.bindingId = $binding
      $oldProgress.bindingGeneration = 1
      Write-FleetProgress $journal $oldProgress
      $historical = Read-FleetStaleReinstallJournal $journal $formal
      $next = New-FleetStaleReinstallProgress $formal $historical $record
      Assert-Test ($next.step -ceq 'intent' -and $next.operationId -ceq $operation -and
        $next.maintenanceOperationId -ceq $newOp -and -not (Get-Key $next 'drainReceiptId') -and
        -not (Get-Key $next 'debugCleanupComplete') -and -not (Get-Key $next 'debugLaunchStarted')) 'STALE_CURSOR_REUSED'
      & {
        $installContext = $formal.Clone()
        $installContext.retryingInstall = $false
        $installContext.drainProgress = @{}
        foreach ($key in $next.Keys) { $installContext.drainProgress[$key] = $next[$key] }
        $installContext.drainProgress.drainReceiptId = $newDrain
        $drainStatus = @{status='ok';node_id=$nodeId;binding_generation=1;grant_id=$nextGrant;has_other_healthy=$false;
          state='delisted';operation_id=$newOp;receipt_id=$newDrain;install_ready=$false}
        $installEffects = [Collections.Generic.List[string]]::new()
        function Invoke-FleetNodeRpc($connection, $rpc, $data) {
          Assert-Test ($connection.bindingId -ceq $binding -and $rpc -ceq 'whimwren_work_verify_v1' -and
            $data.action -ceq 'fleet_maintenance' -and $data.command -ceq 'status' -and
            $data.scope -ceq 'global' -and $data.node_id -ceq $nodeId -and $data.binding_generation -eq 1) 'INSTALL_DRAIN_READ_WROTE_OR_CHANGED_SUBJECT'
          $installEffects.Add($data.command)
          $drainStatus.Clone()
        }
        $installContext.install = {
          param($value)
          $installEffects.Add('install')
          @{sourceSha256=$value.sourceSha256}
        }
        foreach ($block in @('not-ready','wrong-receipt')) {
          if ($block -ceq 'wrong-receipt') {
            $drainStatus.install_ready = $true
            $drainStatus.receipt_id = $previousDrain
          }
          try { Invoke-FleetStep 'install' $installContext; throw ('INSTALL_DRAIN_RECHECK_MISSED:' + $block) }
          catch { Assert-Test ($_.Exception.Message -ceq 'FLEET_STALE_REINSTALL_DRAIN_CHANGED') $_.Exception.Message }
        }
        Assert-Test (($installEffects -join ',') -ceq 'status,status') 'REJECTED_INSTALL_HAD_SIDE_EFFECTS'
        $drainStatus.receipt_id = $newDrain
        Invoke-FleetStep 'install' $installContext
        Assert-Test (($installEffects -join ',') -ceq 'status,status,status,install' -and
          $installContext.installed.sourceSha256 -ceq $formal.sourceSha256) 'INSTALL_NOT_BOUND_TO_FINAL_DRAIN_READ'
      }
      $script:status = @{status='ok';node_id=$nodeId;binding_generation=1;grant_id=$nextGrant; has_other_healthy=$false;
        state='delisted';operation_id=$previousOp;receipt_id=$previousDrain;install_ready=$false}
      $script:effects = [Collections.Generic.List[string]]::new()
      $script:installed = $false
      $script:cleaned = $false
      $script:readsSinceDelist = 0
      $send = {
        param($request)
        if ($request.command -ceq 'delist') {
          Assert-Test ($request.operation_id -ceq $newOp -and $request.grant_id -ceq $nextGrant -and
            $request.method -ceq 'reinstall' -and $request.sole_node_agreed -eq $true) 'NEW_DELIST_SUBJECT_CHANGED'
          $script:effects.Add('delist')
          $script:status.operation_id = $newOp
          $script:status.receipt_id = $newDrain
        } elseif ($request.command -ceq 'verify_started') {
          Assert-Test ($request.operation_id -ceq $newOp -and $script:installed) 'VERIFY_BEFORE_INSTALL'
          $script:effects.Add('verify_started')
          $script:status.state = 'returned'
          $script:status.receipt_id = $returned
          $script:status.install_ready = $false
        } elseif ($script:status.operation_id -ceq $newOp -and $script:status.state -cne 'returned') {
          $script:readsSinceDelist++
          $script:status.install_ready = $script:readsSinceDelist -ge 2
        }
        $script:status.Clone()
      }
      $rpc = (Get-Command Invoke-FleetMaintenance -CommandType Function).ScriptBlock
      function Invoke-FleetMaintenance($Phase, $Context) { & $rpc $Phase $Context -Send $send -Wait {} }
      function Invoke-FleetCleanupPreflight($context) { }
      $observe = {
        param($step,$value)
        if ($step -ceq 'cleanup' -and $script:cleaned) { return 'complete' }
        if ($step -cin @('install','verify') -and $script:installed) { return 'complete' }
        if ($step -ceq 'return' -and (Get-Key $value.maintenance 'restored')) { return 'complete' }
        'pending'
      }
      $apply = {
        param($step,$value)
        Assert-Test ($script:status.install_ready -and $script:status.receipt_id -ceq $newDrain) 'EFFECT_BEFORE_FRESH_DRAIN'
        $script:effects.Add($step)
        if ($step -ceq 'cleanup') { $script:cleaned = $true; return }
        if (@($script:effects | Where-Object { $_ -ceq 'install' }).Count -eq 1) { throw 'FIXTURE_INSTALL_INTERRUPTED' }
        $script:installed = $true
        $value.installed = @{sourceSha256=$value.sourceSha256;receiptSha256=('9'*64);
          localVerification='RESIDENT_VERIFIED_AND_COMPANION_QUALIFIED'}
      }
      try { $null = Invoke-FleetLifecycle $formal 'Reinstall' $journal $observe $apply -LockedProgress $next; throw 'CONSENT_GATE_MISSED' }
      catch { Assert-Test ($_.Exception.Message -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT') $_.Exception.Message }
      Assert-Test ($script:effects.Count -eq 0) 'CONSENT_REFUSAL_HAD_EFFECTS'
      $formal.zeroNodeConsent = $true
      $script:status.receipt_id = $newDrain
      try { $null = Invoke-FleetLifecycle $formal 'Reinstall' $journal $observe $apply; throw 'OLD_DRAIN_CAS_MISSED' }
      catch { Assert-Test ($_.Exception.Message -ceq 'FLEET_STALE_REINSTALL_DRAIN_CHANGED') $_.Exception.Message }
      Assert-Test ($script:effects.Count -eq 0) 'DRAIN_REFUSAL_HAD_EFFECTS'
      $script:status.receipt_id = $previousDrain
      try { $null = Invoke-FleetLifecycle $formal 'Reinstall' $journal $observe $apply; throw 'INTERRUPTION_NOT_OBSERVED' }
      catch { Assert-Test ($_.Exception.Message -ceq 'FIXTURE_INSTALL_INTERRUPTED') $_.Exception.Message }
      $resumed = Read-FleetProgress $journal $formal
      Assert-Test ($resumed.step -ceq 'install' -and $resumed.maintenanceOperationId -ceq $newOp -and
        $resumed.drainReceiptId -ceq $newDrain) 'RETRY_LOST_DRAIN_OR_OPERATION'
      $finished = Invoke-FleetLifecycle $formal 'Reinstall' $journal $observe $apply -LockedProgress $resumed
      $completed = Read-FleetProgress $journal $formal
      Assert-Test ((Get-Key $finished 'status') -ceq 'FLEET_LIFECYCLE_COMPLETE' -and $completed.completion.returnReceiptId -ceq $returned -and
        ($script:effects -join ',') -ceq 'delist,cleanup,install,install,verify_started') 'FORMAL_REINSTALL_EFFECTS'
      }
      . $downstream
      if ($StaleResume -ceq 'generate') {
        # G3: the generated approval went through the whole formal path above, to the lifecycle's verdict.
        Assert-Test ((Get-Key $finished 'status') -ceq 'FLEET_LIFECYCLE_COMPLETE' -and
          ($script:effects -join ',') -ceq 'delist,cleanup,install,install,verify_started') 'G3_GENERATED_APPROVAL_NOT_COMPLETED'
        # G5: once the journal names the approval, the generator returns the directory as it is, with or without the consent switch.
        $bound = (Read-FleetRecoveryEvidence $journal 4096).value
        Assert-Test ((Get-Key $bound 'recoveryApprovalSha256') -ceq (Sha256File $approvalFile)) 'G5_JOURNAL_NOT_BOUND'
        $approvalBytes = [Convert]::ToBase64String([IO.File]::ReadAllBytes($approvalFile))
        $tamperedArchive = Sha256File $archiveFile
        $script:copies = 0
        [IO.File]::WriteAllText($currentFile, $goodCurrent + ' ')
        $again = Invoke-FixtureGenerate $false
        Assert-Test ($again.approval -ceq $approvalFile -and $script:copies -eq 0 -and (Sha256File $archiveFile) -ceq $tamperedArchive -and
          [Convert]::ToBase64String([IO.File]::ReadAllBytes($approvalFile)) -ceq $approvalBytes) 'G5_BOUND_APPROVAL_REWRITTEN'
        # G6: what changed after binding is left for the formal checks, which refuse it.
        $refusal = (Get-FixtureRefusal { Assert-FleetStaleReinstallAssets $approval $approvalFile $bootstrapFile $archiveFile $acceptFile $sumsFile }).code
        Assert-Test ($refusal -ceq 'FLEET_STALE_REINSTALL_ASSETS_CHANGED') ('G6_CHANGED_ARCHIVE ' + $refusal)
        [IO.File]::WriteAllText($currentFile, $goodCurrent)
        # G10: the host step's fence stops the old resident through the SCM itself and asks nothing of it. A generation-33
        # resident answers the idle handshake with idle:false (its queue is never empty); it is beside every case, unused.
        & {
          Save-FixtureProbe
          $statusFile = Join-Path $root 'state\status.json'
          $brokerResponses = Join-Path $root 'broker\responses'
          $brokerRequests = Join-Path $root 'broker\requests'
          foreach ($dir in @($brokerResponses, $brokerRequests)) { [void][IO.Directory]::CreateDirectory($dir) }
          $notice = Join-Path $brokerResponses 'reinstall-idle.json'
          $tree = Join-Path $root ('resident\' + ('4' * 40))
          $runtimeNode = Join-Path $root 'runtime\node.exe'
          $executorLine = '"' + $runtimeNode + '" "' + (Join-Path $tree 'src\service-main.mjs') + '"'
          $fenceContext = @{nodeConnection=$fixtureConnection}
          $script:fence = $null
          function Reset-FixtureFence([string]$resident = 'Running', [string]$current = 'null', [int]$lingers = 0, [string]$currentAfterStop = 'null',
              [switch]$Decoy) {
            foreach ($dir in @($brokerResponses, $brokerRequests)) {
              foreach ($file in @(Get-ChildItem -LiteralPath $dir -File -Force)) { [IO.File]::Delete($file.FullName) }
            }
            $script:fence = @{services=[ordered]@{WhimwrenCIResident=$resident; WhimwrenCISwapBroker='Running'; WhimwrenCIUpgrader='Running'}
              executor=($resident -ceq 'Running'); lingers=$lingers; lingered=0; currentAfterStop=$currentAfterStop; sleeps=0; slept=0; writers=0; decoy=$Decoy.IsPresent
              executorAtUpgraderStop=$null; stops=[Collections.Generic.List[string]]::new(); starts=[Collections.Generic.List[string]]::new()}
            [IO.File]::WriteAllText($statusFile, '{"executor":{"state":"DEFERRED"},"current":' + $current + '}')
            @{hold=$null; stoppedByUs=$false; residentStoppedByUs=$false; cleanupOwned=$false}
          }
          function Get-FleetServices {
            foreach ($name in $script:fence.services.Keys) {
              $state = $script:fence.services[$name]
              @{Name=$name; State=$state; ProcessId=$(if ($state -ceq 'Stopped') { 0 } else { 42 })
                PathName=('"' + (Join-Path $tree ('windows\' + $name + '.exe')) + '" --service')}
            }
          }
          function Get-CimInstance {
            if ($script:fence.executor -and $script:fence.services.WhimwrenCIResident -ceq 'Stopped') {
              # The SCM reports Stopped before the executor's node child has left.
              if ($script:fence.lingers -gt 0) { $script:fence.lingers--; $script:fence.lingered++ } else { $script:fence.executor = $false }
            }
            @{ProcessId=7; ExecutablePath='C:\Windows\explorer.exe'; CommandLine='C:\Windows\explorer.exe'}
            if ($script:fence.executor) { @{ProcessId=4242; ExecutablePath=$runtimeNode; CommandLine=$executorLine} }
            # Another node naming the same file (an editor's, say) is not the executor.
            if ($script:fence.decoy) { @{ProcessId=4343; ExecutablePath='C:\Program Files\nodejs\node.exe'; CommandLine=$executorLine} }
          }
          function Stop-Service([string]$Name, $ErrorAction) {
            $script:fence.stops.Add($Name)
            $script:fence.services[$Name] = 'Stopped'
            if ($Name -ceq 'WhimwrenCIResident') {
              if ($script:fence.lingers -eq 0) { $script:fence.executor = $false }
              [IO.File]::WriteAllText($statusFile, '{"executor":{"state":"STOPPED"},"current":' + $script:fence.currentAfterStop + '}')
            } elseif ($Name -ceq 'WhimwrenCIUpgrader') { $script:fence.executorAtUpgraderStop = $script:fence.executor }
          }
          function Start-Service([string]$Name, $ErrorAction) {
            $script:fence.starts.Add($Name)
            $script:fence.services[$Name] = 'Running'
            if ($Name -ceq 'WhimwrenCIResident') { $script:fence.executor = $true }
          }
          # The fence's wait moves the fixture's clock instead of waiting; a wait with no end is stopped here.
          function Wait-FleetStaleReinstallClock([int]$seconds) {
            $script:fence.sleeps++
            $script:fence.slept += $seconds
            if ($script:fence.sleeps -gt 1000) { throw 'FIXTURE_WAIT_UNBOUNDED' }
          }
          function Get-FleetStaleReinstallNow { $fixtureNow.AddSeconds($script:fence.slept) }
          # As the real reader: a carrier not there yet reads as nothing.
          function Read-FleetConnectionJson([string]$file) {
            if ([IO.File]::Exists($file)) { (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($file)) }
          }
          function Stop-FleetWindowsWriters { $script:fence.writers++ }
          # Generation 33's confirmIdle (canStart={queueEmpty:false}): the moment the idle notice is written beside its
          # challenge, the resident answers that challenge idle:false. Answered in step, so nothing here waits on a clock.
          $writeJournal = (Get-Command Write-FleetJournalJson -CommandType Function).ScriptBlock
          function Write-FleetJournalJson([string]$file, $value) {
            & $writeJournal $file $value
            if ($file -ceq $notice) {
              $js = New-Object Web.Script.Serialization.JavaScriptSerializer
              $asked = $js.DeserializeObject([IO.File]::ReadAllText((Join-Path $brokerResponses ($value.requestId + '.idle'))))
              [IO.File]::WriteAllText((Join-Path $brokerRequests ($value.requestId + '.idle')), $js.Serialize(@{requestId=$asked['requestId']
                nonce=$asked['nonce']; expiresAt=$asked['expiresAt']; idle=$false}))
            }
          }
          $failures = [Collections.Generic.List[string]]::new()
          $check = { param($ok, [string]$code) if (-not $ok) { $failures.Add($code) } }
          try {
            # R1: a running resident with no batch: stopped before the upgrader, and the handshake is never written.
            $recoveryFence = Reset-FixtureFence
            $code = (Get-FixtureRefusal { Enter-FleetStaleReinstallFence $root $approval $fenceContext $recoveryFence }).code
            & $check ($code -ceq 'ACCEPTED' -and ($script:fence.stops -join ',') -ceq 'WhimwrenCIResident,WhimwrenCIUpgrader' -and
              -not [IO.File]::Exists($notice) -and $recoveryFence.residentStoppedByUs -eq $true) ('R1_FENCE ' + $code + ' stops=' + ($script:fence.stops -join ','))
            $verdict = @{}
            Exit-FleetStaleReinstallFence $root $approval $recoveryFence $verdict
            # The upgrader starts first: a resident started before it could fill the inbox the upgrader's start checks empty.
            & $check (($script:fence.starts -join ',') -ceq 'WhimwrenCIUpgrader,WhimwrenCIResident' -and -not $verdict.ContainsKey('recoveryFenceRelease')) (
              'R1_RESTORE starts=' + ($script:fence.starts -join ','))
            # R2: a batch the old resident holds before the stop is not waited for: stopped, its lease runs out elsewhere.
            $recoveryFence = Reset-FixtureFence -current '{"pr":1419}'
            $code = (Get-FixtureRefusal { Enter-FleetStaleReinstallFence $root $approval $fenceContext $recoveryFence }).code
            & $check ($code -ceq 'ACCEPTED' -and ($script:fence.stops -join ',') -ceq 'WhimwrenCIResident,WhimwrenCIUpgrader') ('R2_BUSY_BEFORE_STOP ' + $code + ' stops=' + ($script:fence.stops -join ','))
            # R3: the frozen status after the stop still names a batch: the same.
            $recoveryFence = Reset-FixtureFence -currentAfterStop '{"pr":1419}'
            $code = (Get-FixtureRefusal { Enter-FleetStaleReinstallFence $root $approval $fenceContext $recoveryFence }).code
            & $check ($code -ceq 'ACCEPTED' -and ($script:fence.stops -join ',') -ceq 'WhimwrenCIResident,WhimwrenCIUpgrader') (
              'R3_BUSY_AFTER_STOP ' + $code + ' stops=' + ($script:fence.stops -join ','))
            # R8: no resident or upgrader service (an older generation, a half-removed node): nothing to stop, and the
            # carriers are kept as the receipt installed now names them.
            $recoveryFence = Reset-FixtureFence
            [void]$script:fence.services.Remove('WhimwrenCIResident'); [void]$script:fence.services.Remove('WhimwrenCIUpgrader'); $script:fence.executor = $false
            $code = (Get-FixtureRefusal { Enter-FleetStaleReinstallFence $root $approval $fenceContext $recoveryFence }).code
            & $check ($code -ceq 'ACCEPTED' -and $script:fence.stops.Count -eq 0 -and
              $fenceContext.recoveryCarrierReceiptSha256 -ceq (Sha256File $receipt)) ('R8_NO_SERVICES ' + $code + ' stops=' + ($script:fence.stops -join ','))
            # R4: the SCM says Stopped while the executor's process stays for three reads: the fence waits it out first.
            $recoveryFence = Reset-FixtureFence -lingers 3
            $code = (Get-FixtureRefusal { Enter-FleetStaleReinstallFence $root $approval $fenceContext $recoveryFence }).code
            & $check ($code -ceq 'ACCEPTED' -and $script:fence.lingered -eq 3 -and $script:fence.sleeps -ge 1 -and
              $script:fence.executorAtUpgraderStop -eq $false) ('R4_LINGERING_EXECUTOR ' + $code + ' lingered=' + $script:fence.lingered +
              ' atUpgraderStop=' + $script:fence.executorAtUpgraderStop)
            # R5: the resident is started again before removal: cleanup refuses before it stops the writers.
            $recoveryFence = Reset-FixtureFence
            $residentRoot = $root
            $code = (Get-FixtureRefusal {
              Enter-FleetStaleReinstallFence $root $approval $fenceContext $recoveryFence
              $script:fence.services.WhimwrenCIResident = 'Running'; $script:fence.executor = $true
              Invoke-FleetCleanup $fenceContext }).code
            & $check ($code -ceq 'FLEET_STALE_REINSTALL_RESIDENT_RESTARTED' -and $script:fence.writers -eq 0) ('R5_RESTARTED_RESIDENT ' + $code + ' writers=' + $script:fence.writers)
            # R7: the executor never leaves: after 600 seconds the fence refuses, and the release starts the resident again.
            $recoveryFence = Reset-FixtureFence -lingers 100000
            $code = (Get-FixtureRefusal { Enter-FleetStaleReinstallFence $root $approval $fenceContext $recoveryFence }).code
            $verdict = @{}
            Exit-FleetStaleReinstallFence $root $approval $recoveryFence $verdict
            & $check ($code -ceq 'FLEET_STALE_REINSTALL_RESIDENT_NOT_STOPPED' -and $script:fence.slept -ge 600 -and
              ($script:fence.stops -join ',') -ceq 'WhimwrenCIResident' -and ($script:fence.starts -join ',') -ceq 'WhimwrenCIResident') (
              'R7_EXECUTOR_NEVER_LEFT ' + $code + ' slept=' + $script:fence.slept + ' stops=' + ($script:fence.stops -join ',') +
              ' starts=' + ($script:fence.starts -join ','))
            # R6: a resident already stopped with no batch passes; it is neither stopped nor started by the fence. Another
            # node naming the executor's file is not taken for it.
            $recoveryFence = Reset-FixtureFence -resident 'Stopped' -Decoy
            $code = (Get-FixtureRefusal { Enter-FleetStaleReinstallFence $root $approval $fenceContext $recoveryFence }).code
            $verdict = @{}
            Exit-FleetStaleReinstallFence $root $approval $recoveryFence $verdict
            & $check ($code -ceq 'ACCEPTED' -and ($script:fence.stops -join ',') -ceq 'WhimwrenCIUpgrader' -and
              ($script:fence.starts -join ',') -ceq 'WhimwrenCIUpgrader' -and -not $recoveryFence.residentStoppedByUs) (
              'R6_ALREADY_STOPPED ' + $code + ' stops=' + ($script:fence.stops -join ',') + ' starts=' + ($script:fence.starts -join ','))
          } finally { [IO.File]::Delete($statusFile) }
          Assert-Test ($failures.Count -eq 0) ('G10 ' + ($failures -join ' | '))
        }
        # G7 (second half): the journal is gone after completion: the one directory with this acceptance and a receipt is
        # replayed while that completion still holds: this install receipt in place, the server returned under its operation.
        Save-FixtureJson (Join-Path $targetDir 'lifecycle-receipt.json') @{contract='whimwren.independent-ci.fleet-reinstall-completion/1'
          status='FLEET_LIFECYCLE_COMPLETE'; mode='Reinstall'; maintenanceOperationId=$newOp; receiptSha256=(Sha256File $receipt)
          returnReceiptId=$returned; nodeId=$nodeId; bindingId=$binding; bindingGeneration=1}
        # The serializer refuses Split-Path's wrapped string: the server's view holds plain strings.
        $completedProbe = { param($p) $p.maintenance = @{state='returned'; operation_id=[string]$newOp; receipt_id=$returned}
          $p.fleetTarget.operation_id = [string]$newOp }
        Save-FixtureProbe $completedProbe
        $decoy = Join-Path $recoveryRoot $newDrain
        [void][IO.Directory]::CreateDirectory($decoy)
        $other = @{targetFingerprint=@{acceptance_sha256=('0'*64)}}
        Save-FixtureJson (Join-Path $decoy 'approval.json') $other
        [IO.File]::WriteAllText((Join-Path $decoy 'lifecycle-receipt.json'), '{}')
        [IO.File]::Move($journal, $journal + '.away')
        try {
          $script:again = $null
          $refusal = Get-FixtureRefusal { $script:again = Invoke-FixtureGenerate $false }
          $again = $script:again
          if (-not ((Get-Key $again 'approval') -ceq $approvalFile -and $script:copies -eq 0 -and
              [Convert]::ToBase64String([IO.File]::ReadAllBytes($approvalFile)) -ceq $approvalBytes)) {
            # Every input of the completion check, in the one failure.
            $doneRead = try { ConvertTo-JsonLine (Read-FleetRecoveryEvidence (Join-Path $targetDir 'lifecycle-receipt.json') 16384).value } catch { 'unreadable ' + $_ }
            $liveRead = try { ConvertTo-JsonLine (Read-FleetLiveProbe $fixtureConnection).maintenance } catch { 'probe ' + $_ }
            $installed = try { Test-FleetInstalledReceipt (Sha256File $receipt) } catch { 'receipt ' + $_ }
            throw ('G7_COMPLETED_DIRECTORY_NOT_RETURNED ' + $refusal.code + ' | ' + ($refusal.items -join ' ') + ' | done=' + $doneRead +
              ' | live=' + $liveRead + ' | installed=' + $installed + ' | copies=' + $script:copies)
          }
          # The same package a second time (PLAN-cicd-endstate-s6-s8-20261130 section 11, table row 6): the node broke after that
          # completion (its install receipt changed), so the completion is stale and a new approval is written beside it.
          $goodReceipt = [IO.File]::ReadAllText($receipt)
          [IO.File]::WriteAllText($receipt, $goodReceipt + ' ')
          $refusal = Get-FixtureRefusal { $script:second = Invoke-FixtureGenerate $true }
          $secondDir = if ($refusal.code -ceq 'ACCEPTED') { Split-Path -Parent $script:second.approval }
          Assert-Test ($refusal.code -ceq 'ACCEPTED' -and $secondDir -and $secondDir -cne $targetDir -and
            [IO.File]::Exists($script:second.approval) -and [IO.File]::Exists($script:second.bootstrap) -and
            [Convert]::ToBase64String([IO.File]::ReadAllBytes($approvalFile)) -ceq $approvalBytes) (
            'G7_STALE_COMPLETION_REPLAYED ' + $refusal.code + ' ' + $secondDir + ' | ' + ($refusal.items -join ' '))
          [IO.File]::WriteAllText($receipt, $goodReceipt)
          if ($secondDir) { [IO.Directory]::Delete($secondDir, $true) }
          # The server no longer returned under that operation: stale the same way.
          Save-FixtureProbe
          $refusal = Get-FixtureRefusal { $script:second = Invoke-FixtureGenerate $true }
          $secondDir = if ($refusal.code -ceq 'ACCEPTED') { Split-Path -Parent $script:second.approval }
          Assert-Test ($refusal.code -ceq 'ACCEPTED' -and $secondDir -and $secondDir -cne $targetDir) (
            'G7_STALE_SERVER_COMPLETION_REPLAYED ' + $refusal.code + ' ' + $secondDir + ' | ' + ($refusal.items -join ' '))
          if ($secondDir) { [IO.Directory]::Delete($secondDir, $true) }
          $other.targetFingerprint.acceptance_sha256 = $target.acceptance_sha256
          Save-FixtureJson (Join-Path $decoy 'approval.json') $other
          $refusal = (Get-FixtureRefusal { Invoke-FixtureGenerate $false }).code
          Assert-Test ($refusal -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT') ('G7_TWO_DIRECTORIES ' + $refusal)
        } finally { [IO.File]::Move($journal + '.away', $journal) }
        [IO.File]::Delete($approvalFile)
        $refusal = Get-FixtureRefusal { $script:rewritten = Invoke-FixtureGenerate $true }
        Assert-Test ($refusal.code -ceq 'ACCEPTED' -and [IO.File]::Exists($script:rewritten.approval)) ('G5_MISSING_APPROVAL ' + $refusal.code)
      }
    }
    return
  }
  $sameRound = Read-FleetProgress $journal $oldContext -RetargetReinstall
  Assert-Test (-not (Get-Key $sameRound 'debugPreviousArchiveSha256')) 'ROUND_12_PROGRESS_UNEXPECTED_FIELDS'
  $sameResume = Get-FleetDebugCompanionResume $oldContext $sameRound $log
  Assert-Test ((Get-Key $sameResume 'prepare') -ceq $prepare) 'SAME_ROUND_PREPARE_LOST'
  # Round 12 could persist the previous round's archive alone after
  # retargeting, even though its own launcher has already started.
  $oldProgress.debugPreviousArchiveSha256 = '1' * 64
  Write-FleetProgress $journal $oldProgress
  $sameRound = Read-FleetProgress $journal $oldContext -RetargetReinstall
  $sameResume = Get-FleetDebugCompanionResume $oldContext $sameRound $log
  Assert-Test ((Get-Key $sameResume 'prepare') -ceq $prepare) 'LEGACY_PREVIOUS_ARCHIVE_OVERRULED_CURRENT_LAUNCH'
  function Assert-FleetDebugAttemptIdle($subject) {
    Assert-Test ($subject.archiveSha256 -ceq $archive -and $subject.operationId -ceq $operation) 'LEGACY_IDLE_CHECK_USED_PREVIOUS_LAUNCH'
    throw 'EXPECTED_IDLE_CHECK_BOUNDARY'
  }
  try { $null = Invoke-FleetLifecycle $oldContext 'Reinstall' $journal {}; throw 'IDLE_CHECK_SKIPPED' }
  catch { Assert-Test ($_.Exception.Message -ceq 'EXPECTED_IDLE_CHECK_BOUNDARY') $_.Exception.Message }
  $progress = Read-FleetProgress $journal $ctx -RetargetReinstall
  Assert-Test ($progress.debugPreviousStep -ceq 'install' -and $progress.operationId -ceq $operation) 'ROUND_12_PROGRESS_NOT_RETARGETED'
  [IO.File]::WriteAllText($candidateSource, "import { createSign } from 'node:crypto';")
  $resume = Get-FleetDebugCompanionResume $ctx $progress $log $roundTree
  Assert-Test ($null -eq $resume -and $progress.step -ceq 'intent') 'CHANGED_RESIDENT_SOURCE_REUSED_INSTALLED_GENERATION'
  [IO.File]::WriteAllText($candidateSource, $priorSource)
  $progress.step = 'cleanup'
  Assert-Test ($null -eq (Get-FleetDebugCompanionResume $ctx $progress $log $roundTree)) 'CLEANUP_RETRY_REUSED_PREVIOUS_INSTALL'
  $progress.step = 'intent'
  $oldImport = Join-Path $priorTree 'reinstall\linux\finish-archive-import.py'
  [IO.File]::Delete($oldImport)
  Assert-Test ($null -eq (Get-FleetDebugCompanionResume $ctx $progress $log $roundTree)) 'PRE_FIX_ARCHIVE_REUSED'
  [IO.File]::WriteAllText($oldImport, '# fixture')
  $resume = Get-FleetDebugCompanionResume $ctx $progress $log $roundTree
  Assert-Test ($resume.archiveSha256 -ceq $archive -and $resume.acceptanceSha256 -ceq $acceptance -and $resume.commit -ceq $head -and
    $resume.sourceSha256 -ceq $source -and $resume.prepare -ceq $prepare -and $resume.target -ceq $plan.firstInstall.wslVhdxDirectory -and
    $resume.terminal.install.receiptSha256 -ceq (Sha256File $receipt)) 'COMPANION_RESUME_INSTALL_SUBJECT_LOST'
  $script:companionCalls = 0
  $returned = Invoke-FleetDebugCompanionResume $resume $log {
    param($candidate)
    $script:companionCalls++
    Assert-Test ($candidate.commit -ceq $head) 'COMPANION_CANDIDATE_CHANGED'
    @{status='COMPANION_HEADLESS_QUALIFIED'}
  }
  Assert-Test ($script:companionCalls -eq 1 -and $returned.companionHeadless.status -ceq 'COMPANION_HEADLESS_QUALIFIED' -and
    (Read-StageResult $log).last.packageHead -ceq $head) 'COMPANION_ONLY_RESUME_NOT_RECORDED'
  $facts.liveMatchesCurrent = $false
  Save-FixtureJson $factsFile $facts
  $formal = $oldContext.Clone()
  $formal.Remove('debugBaseSha256')
  $formal.version = 'g000031'
  $returned.installedPackage = @{archiveSha256=$archive; ciSourceManifestSha256=$source; commit=$head; version=$formal.version}
  $formalLog = Join-Path $Work 'formal-launcher.jsonl'
  Save-FixtureJson $formalLog $returned
  Assert-Test ($null -eq (Get-FleetNewInstall $formal $formalLog)) 'FORMAL_INSTALL_ACCEPTED_STALE_LINUX_GENERATION'
  Assert-Test ($null -eq (Get-FleetNewInstall $oldContext $log)) 'STALE_LINUX_GENERATION_ACCEPTED_AS_INSTALLED'
  Assert-Test ($null -eq (Get-FleetDebugCompanionResume $ctx $progress $log $roundTree)) 'STALE_LINUX_GENERATION_REUSED_BY_NEXT_ROUND'
  $facts.liveMatchesCurrent = $true
  Save-FixtureJson $factsFile $facts
  Assert-Test ((Get-Key (Get-FleetNewInstall $formal $formalLog) 'receiptSha256') -ceq (Sha256File $receipt)) 'FORMAL_INSTALL_LOST_LINUX_PROOF'
  $returned.installedPackage = $null
  $resume = Get-FleetDebugCompanionResume $ctx $progress $log $roundTree
  $null = Invoke-FleetDebugCompanionResume $resume $log { throw 'QUALIFIED_SWITCH_REPEATED' }
  $proof = Get-FleetNewInstall $oldContext $log
  Assert-Test ((Get-Key $proof 'receiptSha256') -ceq (Sha256File $receipt) -and
    (Get-Key $proof 'sourceSha256') -ceq $source) 'ROUND_12_INSTALL_PROOF_LOST'
  Assert-Test ($proof.terminalAt -ceq $terminal.at) 'INSTALL_PROOF_TERMINAL_TIME_LOST'
  $returned.sourceSha = 'a' * 40
  Save-FixtureJson $log $returned
  Assert-Test ($null -eq (Get-FleetNewInstall $oldContext $log)) 'INSTALL_PROOF_ACCEPTED_WRONG_SOURCE_COMMIT'
  $returned.sourceSha = $head
  Save-FixtureJson $log $returned
  $current.ciSourceManifestSha256 = '4' * 64
  Save-FixtureJson $currentFile $current
  Assert-Test ($null -eq (Get-FleetNewInstall $oldContext $log)) 'INSTALL_PROOF_ACCEPTED_WRONG_SOURCE_DIGEST'
  $current.ciSourceManifestSha256 = $source
  $current.installReceiptSha256 = '5' * 64
  Save-FixtureJson $currentFile $current
  Assert-Test ($null -eq (Get-FleetNewInstall $oldContext $log)) 'INSTALL_PROOF_ACCEPTED_UNBOUND_CURRENT'
  $current.installReceiptSha256 = Sha256File $receipt
  Save-FixtureJson $currentFile $current
  $generation = '2' * 64
  $verify = Join-Path $root "resident\$generation\windows\verify-resident.ps1"
  [void][IO.Directory]::CreateDirectory((Split-Path -Parent $verify))
  [IO.File]::WriteAllText($verify, '# verify fixture')
  $manifest = @{files=@(@{path='windows/verify-resident.ps1'; sha256=(Sha256File $verify)})}
  function Invoke-StageChild($exe, $arguments, $limit, $output, $environment) {
    Assert-Test ($arguments -ccontains $verify -and $arguments -ccontains '-ReadOnly' -and
      $arguments -ccontains $proof.receiptSha256 -and $arguments -ccontains $proof.pauseSha256 -and
      $arguments -cnotcontains '-LinuxVersionFactsFile') 'RESUME_VERIFY_DID_NOT_USE_LIVE_LINUX_FACTS'
    @{exit=0; last=@{status='RESIDENT_VERIFIED'}}
  }
  $verified = Invoke-FleetDebugPostSwitchVerify $resume $proof $generation $manifest @{}
  Assert-Test ($verified.last.status -ceq 'RESIDENT_VERIFIED') 'RESUME_VERIFY_NOT_RUN'
  [IO.File]::AppendAllText($verify, ' tampered')
  try { $null = Invoke-FleetDebugPostSwitchVerify $resume $proof $generation $manifest @{}; throw 'VERIFY_PIN_BYPASSED' }
  catch { Assert-Test ($_.Exception.Message -ceq 'FLEET_DEBUG_VERIFY_DOOR_CHANGED') $_.Exception.Message }

  [void][IO.Directory]::CreateDirectory((Join-Path $FleetDebugRoot 'results'))
  function Assert-ResumeFailure([string]$code, [string]$field, $actual, $expected) {
    $result = Get-LastJsonLine (Invoke-FleetDebugRound { $null = Get-FleetDebugCompanionResume $ctx $progress $log $roundTree })
    Assert-Test ($result.code -ceq $code -and $result.evidenceDirectory) ('WRONG_RESUME_CODE:' + $result.code)
    $published = Read-FleetConnectionJson (Join-Path $result.evidenceDirectory 'verdict.json')
    $detail = $published.verdict.detail
    Assert-Test ($detail.field -ceq $field -and $detail.actual -ceq $actual -and $detail.expected -ceq $expected) ('WRONG_RESUME_DETAIL:' + $field)
  }
  $subjectCode = 'FLEET_DEBUG_COMPANION_RESUME_SUBJECT_CHANGED:'
  $terminal.verify.status = 'Bearer fixture-private-value'
  Save-FixtureJson $log $terminal
  Assert-ResumeFailure ($subjectCode + 'TERMINAL_VERIFY') 'terminal.verify.status' '[redacted]' 'RESIDENT_VERIFIED'
  $terminal.verify.status = 'RESIDENT_VERIFIED'
  $terminal.packageHead = 'a' * 40
  Save-FixtureJson $log $terminal
  Assert-ResumeFailure ($subjectCode + 'TERMINAL_COMMIT') 'terminal.packageHead' $terminal.packageHead $head
  $terminal.packageHead = $head
  $terminal.sourceSha = $source
  Save-FixtureJson $log $terminal
  Assert-ResumeFailure ($subjectCode + 'TERMINAL_SOURCE_FORMAT') 'terminal.sourceSha' $source '40 lowercase hex digits'
  $terminal.sourceSha = 'a' * 40
  Save-FixtureJson $log $terminal
  Assert-ResumeFailure ($subjectCode + 'TERMINAL_SOURCE_COMMIT') 'terminal.sourceSha' $terminal.sourceSha $head
  $terminal.sourceSha = $head
  Save-FixtureJson $log $terminal
  $plan.archive_sha256 = $ctx.archiveSha256
  Save-LauncherPlan $plan $dryPlanSha
  Assert-ResumeFailure ($subjectCode + 'PLAN_ARCHIVE_SHA256') 'plan.archive_sha256' $ctx.archiveSha256 $archive
  $plan.archive_sha256 = $archive
  $plan.ciSourceManifestSha256 = $head
  Save-LauncherPlan $plan $dryPlanSha
  Assert-ResumeFailure ($subjectCode + 'PLAN_SOURCE_SHA256') 'plan.ciSourceManifestSha256' $head '64 lowercase hex digits'
  $plan.ciSourceManifestSha256 = $source
  Save-LauncherPlan $plan $dryPlanSha
  # Upgraded in place since this launch (current.upgradeOrdinal 2): the resume is stale, given up, not refused.
  $current.upgradeOrdinal = 2
  Save-FixtureJson $currentFile $current
  $giveUp = Get-FixtureResumeOutcome { Get-FleetDebugCompanionResume $ctx $progress $log $roundTree }
  Assert-Test ($giveUp -ceq 'NO_RESUME') ('UPGRADED_RESUME_NOT_GIVEN_UP ' + $giveUp)
  $current.upgradeOrdinal = 1
  $current.ciSourceManifestSha256 = '4' * 64
  Save-FixtureJson $currentFile $current
  Assert-ResumeFailure ($subjectCode + 'CURRENT_SOURCE_SHA256') 'current.ciSourceManifestSha256' $current.ciSourceManifestSha256 $source
  $current.ciSourceManifestSha256 = $source
  Save-FixtureJson $currentFile $current
  Save-FixtureJson $pause @{source=@{requestSha256=('3'*64)}}
  Assert-ResumeFailure 'FLEET_DEBUG_PAUSE_CHANGED:PAUSE_FILE_SHA256' 'PAUSED.json.sha256' (Sha256File $pause) $terminal.pause.paused.sha256
  return
}

if ($HostAcl) {
  $hostScript = Join-Path $PSScriptRoot '..\..\..\windows\first-install-host.ps1'
  . $hostScript
  $CiRoot = Join-Path $Work 'ci'
  $FirstDir = Join-Path $CiRoot 'first-install'
  $CredDir = Join-Path $FirstDir 'credentials'
  $ControlRoot = Join-Path $Work 'control'
  $SecretTargets = @{ciToken=(Join-Path $CiRoot 'secrets\ci-admission.token'); appKey=(Join-Path $ControlRoot 'trusted\controller-checks-app.pem')}
  $operator = 'S-1-5-21-1-2-3-1001'
  $controller = 'S-1-5-21-1-2-3-1002'
  $directories = Get-CiRootDirectories $operator $controller
  $directories['control'] = @($ControlRoot, ('O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;' + $controller + ')'))
  $directories['trusted'] = @((Split-Path -Parent $SecretTargets.appKey), (Get-SecretDirectorySddl $controller))
  $importAcl = 'O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;' + $operator + ')'
  $directories['import-parent'] = @((Join-Path $CiRoot 'wsl-first-install'), $importAcl)
  $directories['import'] = @((Join-Path $CiRoot 'wsl-first-install\WhimwrenResident-Linux'), $importAcl)
  $script:acl = @{}
  $script:writes = 0
  # Exercise the real path and descriptor checks. An unelevated fixture
  # cannot assign Administrators or SYSTEM as the owner of its directories.
  function Get-Acl([string]$LiteralPath) {
    $descriptor = if ([IO.File]::Exists($LiteralPath)) { [Security.AccessControl.FileSecurity]::new() }
      else { [Security.AccessControl.DirectorySecurity]::new() }
    $descriptor.SetSecurityDescriptorSddlForm($script:acl[$LiteralPath])
    $descriptor
  }
  function Set-Acl([string]$LiteralPath, $AclObject) {
    Assert-Test ($script:acl.ContainsKey($LiteralPath)) 'ACL_WRITE_OUTSIDE_FIXTURE'
    $script:writes++
    if (-not $script:dropWrite) { $script:acl[$LiteralPath] = $AclObject.Sddl }
  }
  function Stop-Host($code, $detail) {
    $script:aclDetail = $detail
    throw $code
  }
  function Read-Refusal([scriptblock]$action) { try { $null = & $action; 'UNEXPECTED_ACCEPTANCE' } catch { $_.Exception.Message } }
  $script:dropWrite = $false
  $old = (Get-AdminOnlySddl) -creplace '^O:BA', 'O:SY'
  foreach ($dir in $directories.Values) {
    $path, $want = $dir
    [void][IO.Directory]::CreateDirectory($path)
    $script:acl[$path] = $old + '(A;OICI;FR;;;AU)'
    $code = Read-Refusal { New-Dir $path $want }
    Assert-Test ($code -ceq 'DIRECTORY_ACL_NOT_THE_WANTED' -and $script:aclDetail.actual -and $script:aclDetail.want -ceq $want) 'FRESH_INSTALL_REPAIRED_OLD_ACL'
    $before = $script:writes
    try { $state = New-Dir $path $want -ReconcileAcl } catch { throw ('REINSTALL_REJECTED_OLD_ACL: ' + $_.Exception.Message) }
    Assert-Test ($state -ceq 'reconciled' -and $script:writes -eq ($before + 1) -and
      (Test-SddlIs $script:acl[$path] $want @('S-1-5-18', 'S-1-5-32-544'))) ('REINSTALL_DACL_NOT_APPLIED: ' + $path)
    Assert-Test ((New-Dir $path $want -ReconcileAcl) -ceq 'checked' -and $script:writes -eq ($before + 1)) 'REINSTALL_REWROTE_MATCHING_ACL'
  }
  $path, $want = $directories[$CiRoot]
  $before = $script:writes
  $script:acl[$path] = $want -creplace '^O:BA', ('O:' + $operator)
  Assert-Test ((Read-Refusal { New-Dir $path $want -ReconcileAcl }) -ceq 'DIRECTORY_ACL_NOT_THE_WANTED' -and
    $script:writes -eq $before) 'REINSTALL_REPAIRED_FOREIGN_OWNER'
  $link = Join-Path $Work 'link'
  $null = New-Item -ItemType Junction -Path $link -Target $CiRoot
  try {
    $code = Read-Refusal { New-Dir (Join-Path $link 'secrets') $want -ReconcileAcl }
    Assert-Test ($code -like 'FLEET_RESOURCE_REPARSE_POINT:*' -and $script:writes -eq $before) 'REINSTALL_FOLLOWED_PARENT_LINK'
  } finally { [IO.Directory]::Delete($link) }
  $script:dropWrite = $true
  $script:acl[$path] = $old
  Assert-Test ((Read-Refusal { New-Dir $path $want -ReconcileAcl }) -ceq 'DIRECTORY_ACL_READBACK' -and
    $script:aclDetail.path -ceq $path -and $script:aclDetail.actual -and $script:aclDetail.want -ceq $want) 'REINSTALL_SKIPPED_READBACK'
  $script:dropWrite = $false
  $files = @(
    @((Join-Path $FirstDir 'facts.json'), (Get-FirstInstallFileSddl $operator)),
    @((Join-Path $FirstDir 'companion-wsl.json'), (Get-FirstInstallFileSddl $operator)),
    @((Join-Path $CredDir 'resident-upgrade.token'), (Get-AdminOnlyFileSddl)),
    @((Join-Path $CredDir 'ci-node-heartbeat.token'), (Get-AdminOnlyFileSddl))
  )
  foreach ($file in $files) {
    $path, $want = $file
    [IO.File]::WriteAllText($path, 'fixture-only')
    $script:acl[$path] = 'O:SYG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;AU)'
    Assert-Test ((Confirm-ReinstallProductAcl $path $want 'FILE') -ceq 'reconciled' -and
      (Test-SddlIs $script:acl[$path] $want @('S-1-5-18')) -and
      [IO.File]::ReadAllText($path) -ceq 'fixture-only') 'REINSTALL_FILE_ACL_OR_BYTES'
  }
  return
}

if ($CompanionCleanup) {
  $sid = 'S-1-5-21-1-2-3-1002'
  $id = '{71000000-0000-4000-8000-000000000001}'
  $other = '{71000000-0000-4000-8000-000000000002}'
  $target = Join-Path $Work 'WhimwrenResident-Linux'
  [void][IO.Directory]::CreateDirectory($target)
  $disk = Join-Path $target 'ext4.vhdx'
  $name = $FleetResources.distribution
  $row = @{id=$id; name=$name; ownerSid=$sid; basePath=$target; kind='dedicated'; recordedDirectory=$target}
  $key = [pscustomobject]@{ values=@{DistributionName=$name; BasePath=('\\?\' + $target); VhdFileName='ext4.vhdx'} }
  $key | Add-Member ScriptMethod GetValue { param($value) $this.values[$value] }
  $key | Add-Member ScriptMethod Dispose { }
  $lxss = [pscustomobject]@{ keys=@{ $id=$key; $other=[pscustomobject]@{ keep=$true } }; default=$id; failDelete=$false }
  $lxss | Add-Member ScriptMethod GetSubKeyNames { @($this.keys.Keys) }
  $lxss | Add-Member ScriptMethod OpenSubKey { param($name) $this.keys[$name] }
  $lxss | Add-Member ScriptMethod GetValue { param($name) if ($name -eq 'DefaultDistribution') { $this.default } }
  $lxss | Add-Member ScriptMethod DeleteValue { param($name) if ($name -ne 'DefaultDistribution') { throw 'UNEXPECTED_VALUE' }; $this.default = $null }
  $lxss | Add-Member ScriptMethod DeleteSubKeyTree {
    param($name)
    if ($this.failDelete) { throw 'INJECTED_REGISTRY_FAILURE' }
    $this.keys.Remove($name)
  }
  function Get-LocalUser { @{SID=@{Value=$sid}} }
  function Register-ScheduledTask { throw 'COMPANION_CLEANUP_TRIED_S4U' }
  function New-ScheduledTaskPrincipal { throw 'COMPANION_CLEANUP_TRIED_S4U' }
  function Invoke-FleetWslRegistry([string]$ownerSid, [scriptblock]$action, [switch]$Writable) {
    Assert-Test ($ownerSid -ceq $sid -and $Writable) 'WRONG_WRITABLE_HIVE'
    & $action $lxss
  }
  function Get-FleetWslRegistryRows([string]$ownerSid) {
    if ($ownerSid -ceq $row.ownerSid -and $lxss.keys.ContainsKey($row.id)) {
      @{id=$row.id; name=$row.name; basePath=$row.basePath}
    }
  }
  function Remove-FixtureCompanionWsl { Invoke-FleetOwnedWsl $row 'remove' ('a' * 32) $terminate }
  function Get-FixtureRefusal { try { $null = Remove-FixtureCompanionWsl; 'ACCEPTED' } catch { $_.Exception.Message } }
  $terminate = $null
  [IO.File]::WriteAllText($disk, 'fixture-only')
  $diagnostic = Join-Path $target 'companion-wsl-import-result.json'
  $partial = Join-Path $target 'ext4.vhdx.partial'
  $temporary = $diagnostic + '.' + ('a' * 32) + '.tmp'
  foreach ($entry in @($diagnostic, $partial, $temporary)) { [IO.File]::WriteAllText($entry, 'fixture-only') }
  $key.values.BasePath = Join-Path $Work 'unrelated'
  $code = Get-FixtureRefusal
  Assert-Test ($code -ceq 'FLEET_WSL_REGISTRATION_CHANGED' -and [IO.File]::Exists($disk)) ('CHANGED_REGISTRATION: ' + $code)
  $key.values.BasePath = '\\?\' + $target
  $key.values.VhdFileName = 'other.vhdx'
  Assert-Test ((Get-FixtureRefusal) -ceq 'FLEET_WSL_REGISTRATION_CHANGED') 'WRONG_VHDX_NAME_ACCEPTED'
  $key.values.VhdFileName = 'ext4.vhdx'
  $alias = Join-Path $Work 'hard-link.vhdx'
  New-Item -Path $alias -ItemType HardLink -Target $disk | Out-Null
  Assert-Test ((Get-FixtureRefusal) -ceq 'FLEET_WSL_DISK_IDENTITY_REFUSED' -and $lxss.keys.ContainsKey($id)) 'HARD_LINK_ACCEPTED'
  [IO.File]::Delete($alias)
  $termination = @{calls=0}
  $terminate = {
    param($subject)
    Assert-Test ($subject.id -ceq $lxss.default -and $subject.ownerSid -ceq $sid -and $subject.basePath -ceq $target -and
      $lxss.keys.ContainsKey($subject.id)) 'TERMINATION_SUBJECT_CHANGED'
    $termination.calls++
  }
  function Wait-FleetWslDiskRelease { throw 'FLEET_WSL_DISK_IN_USE' }
  $busy = [IO.File]::Open($disk, 'Open', 'ReadWrite', 'None')
  try {
    $code = Get-FixtureRefusal
    Assert-Test ($code -ceq 'FLEET_WSL_DISK_IN_USE' -and $termination.calls -eq 1 -and
      $lxss.keys.ContainsKey($id)) ('BUSY_DISK_NOT_SAFELY_TERMINATED: ' + $code)
  } finally { $busy.Dispose() }
  $lxss.failDelete = $true
  Assert-Test ((Get-FixtureRefusal) -like '*INJECTED_REGISTRY_FAILURE*' -and -not [IO.File]::Exists($disk) -and
    $lxss.keys.ContainsKey($id)) 'DISK_FIRST_INTERRUPTION_NOT_OBSERVED'
  $lxss.failDelete = $false
  Assert-Test ((Remove-FixtureCompanionWsl) -eq 0 -and -not $lxss.keys.ContainsKey($id) -and $null -eq $lxss.default -and
    $lxss.keys[$other].keep) 'RETRY_DID_NOT_REMOVE_EXACT_REGISTRATION'
  Assert-Test (-not [IO.Directory]::Exists($target)) 'REGISTERED_COMPANION_DIRECTORY_NOT_REMOVED'

  # Round six left the cursor at cleanup and the same live operation delisted.
  $grant = '71000000-0000-4000-8000-000000000003'
  $receipt = '71000000-0000-4000-8000-000000000004'
  $binding = '71000000-0000-4000-8000-000000000005'
  $fixtureNodeId = '71000000-0000-4000-8000-000000000006'
  $ctx = @{machine='FIXTURE'; operatorSid='S-1-5-21-1-2-3-1001'; archiveSha256=('a'*64); acceptanceSha256=('b'*64)
    action='Install'; debugBaseSha256=('c'*64); debugGrantId=$grant; ownerUac=$true; grantId=$grant; zeroNodeConsent=$true
    bindingId=$binding; bindingGeneration=1; nodeConnection=@{scope='global'; nodeId=$fixtureNodeId; bindingId=$binding; generation=1}
    sourceSha256=('d'*64)}
  $progress = New-FleetProgress $ctx 'Reinstall'
  $progress.step = 'cleanup'
  $progress.drainReceiptId = $receipt
  $progress.bindingId = $binding
  $progress.bindingGeneration = 1
  $maintenanceOperation = Get-FleetProgressMaintenanceId $progress
  $journal = Join-Path $Work 'retry.json'
  Write-FleetProgress $journal $progress
  $ctx.archiveSha256 = 'e'*64
  $ctx.acceptanceSha256 = 'f'*64
  $resume = @{residue=$true; cleanups=0; installs=0; returned=$false}
  # The return step reads the post-install pause under the product root; keep it in the fixture, never the host's.
  $FleetResources.ciRoot = Join-Path $Work 'ci'
  function Assert-FleetDebugAttemptIdle($progress) {}
  function Invoke-FleetNodeRpc($connection, $rpc, $data) {
    Assert-Test ($data.command -cin @('status','verify_started')) 'DELISTED_RETRY_TRIED_TO_DELIST_AGAIN'
    if ($data.command -ceq 'verify_started') {
      Assert-Test ($resume.installs -eq 1) 'RETURN_BEFORE_INSTALL'
      $resume.returned = $true
    }
    @{status='ok'; node_id=$fixtureNodeId; binding_generation=1; grant_id=$grant; has_other_healthy=$false
      install_ready=(-not $resume.returned); state=$(if ($resume.returned) { 'returned' } else { 'delisted' })
      operation_id=$maintenanceOperation; receipt_id=$receipt}
  }
  function Invoke-FleetCleanupPreflight($context) {}
  function Get-FleetInventory { @{complete=$true; residue=@(); wsl=@()} }
  function Get-FleetProductPaths { if ($resume.residue) { 'fixture-residue' } }
  function Test-FleetResidentRootAce { $false }
  function Test-FleetOldConnectionSidecar { $false }
  function Get-FleetWslScratchTasks {}
  function Invoke-FleetCleanup($context) { $resume.cleanups++; $resume.residue=$false }
  $ctx.observeInstall = { param($context) if ($resume.installs -gt 0) { @{sourceSha256=$context.sourceSha256} } }
  $ctx.install = {
    param($context)
    Assert-Test ($context.drainProgress.debugCleanupComplete -eq $true) 'INSTALL_BEFORE_CLEANUP_READBACK'
    $resume.installs++
    @{sourceSha256=$context.sourceSha256}
  }
  $done = Invoke-FleetLifecycle $ctx 'Reinstall' $journal ${function:Get-FleetStepState} ${function:Invoke-FleetStep}
  Assert-Test ($done.status -ceq 'FLEET_LIFECYCLE_COMPLETE' -and $done.operationId -ceq $progress.operationId -and
    $resume.cleanups -eq 1 -and $resume.installs -eq 1) 'DELISTED_RETRY_DID_NOT_REACH_INSTALL'
  return
}

if ($CleanupCompleteResume) {
  $FleetResources.ciRoot = Join-Path $Work 'ci'
  $FleetResources.journalRoot = Join-Path $Work 'journal'
  $operator = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $sid = 'S-1-5-21-1-2-3-1002'
  $target = Join-Path $Work 'external\WhimwrenResident-Linux'
  [void][IO.Directory]::CreateDirectory($target)
  $disk = Join-Path $target 'ext4.vhdx'
  $diagnostic = Join-Path $target 'companion-wsl-import-result.json'
  [IO.File]::WriteAllText($disk, 'fixture-only')
  [IO.File]::WriteAllText($diagnostic, 'fixture-only')
  $shared = Join-Path $Work 'WhimwrenCI-Linux'
  [void][IO.Directory]::CreateDirectory($shared)
  $sharedDisk = Join-Path $shared 'ext4.vhdx'
  [IO.File]::WriteAllText($sharedDisk, 'shared')
  $record = @{contract='whimwren.independent-ci.companion-wsl/1'; stage='qualified'; companionSid=$sid
    distro=$FleetResources.distribution; target=$disk}
  $ctx = @{machine='FIXTURE'; operatorSid=$operator; archiveSha256=('a'*64); acceptanceSha256=('b'*64)
    action='Install'; debugBaseSha256=('c'*64); sourceSha256=('d'*64)}
  $progress = New-FleetProgress $ctx 'Reinstall'
  $progress.step = 'install'
  $progress.debugCleanupComplete = $true
  $progress.drainReceiptId = '71000000-0000-4000-8000-000000000004'
  $journal = Join-Path $Work 'retry.json'
  Write-FleetProgress $journal $progress
  $ctx.archiveSha256 = 'e'*64
  $ctx.acceptanceSha256 = 'f'*64
  $resume = @{checks=0; installs=0; overlap=$true}
  function Assert-FleetDebugAttemptIdle($progress) {}
  function Read-FleetDebugDrain($context) {
    Assert-Test ($context.drainProgress.step -ceq 'install' -and $context.drainProgress.debugCleanupComplete) 'WRONG_RESUME_CURSOR'
    $resume.checks++
  }
  function Invoke-FleetMaintenance($Phase, $Context) {
    Assert-Test ($Phase -ceq 'before-return') 'ALREADY_DELISTED_RESUME_REENTERED_DRAIN'
    @{ok=$true; sealed=$true; restored=$true; archiveSha256=$Context.archiveSha256
      acceptanceSha256=$Context.acceptanceSha256; operationId=$Context.operationId}
  }
  function Invoke-FleetCleanup { throw 'ALREADY_DELISTED_RESUME_REPEATED_CLEANUP' }
  function Get-LocalUser { @{SID=@{Value=$sid}} }
  function Get-FleetWslRegistryRows([string]$ownerSid) {
    if ($ownerSid -ceq $operator) {
      @{id='{71000000-0000-4000-8000-000000000001}'; name='WhimwrenCI-Linux'; basePath=$(if ($resume.overlap) { $target } else { $shared })}
    }
  }
  $ctx.checkConnection = { param($context, $carry) @{companionWsl=$record} }
  $ctx.observeInstall = { param($context) if ($resume.installs -gt 0) { @{sourceSha256=$context.sourceSha256} } }
  $ctx.install = {
    param($context)
    Assert-Test (-not [IO.Directory]::Exists($target)) 'INSTALL_REACHED_WITH_OLD_WSL_CONTENTS'
    $resume.installs++
    @{sourceSha256=$context.sourceSha256}
  }
  $judgement = try { 'OK:' + (Get-FleetCompanionWslDirectory $record $sid $FleetResources.distribution) } catch {
    'ITEMS:' + (@($_.Exception.Data['FleetCompanionWslMismatches']) -join ',') }
  Assert-Test ($judgement -ceq ('OK:' + $target)) ('CLEANUP_RESUME_RECORD_JUDGEMENT: ' + $judgement)
  $refused = try {
    $null = Invoke-FleetLifecycle $ctx 'Reinstall' $journal ${function:Get-FleetStepState} ${function:Invoke-FleetStep}
    'ACCEPTED'
  } catch { $_.Exception.Message }
  Assert-Test ($refused -ceq 'FLEET_WSL_CLEANUP_PATH_IN_USE' -and [IO.File]::Exists($disk)) ('SHARED_WSL_DIRECTORY_NOT_REFUSED: ' + $refused)
  $resume.overlap = $false
  $unknown = Join-Path $target 'unrelated.txt'
  [IO.File]::WriteAllText($unknown, 'unrelated')
  $refused = try {
    $null = Invoke-FleetLifecycle $ctx 'Reinstall' $journal ${function:Get-FleetStepState} ${function:Invoke-FleetStep}
    'ACCEPTED'
  } catch { $_.Exception.Message }
  Assert-Test ($refused -ceq 'FLEET_WSL_CLEANUP_ENTRY_REFUSED' -and [IO.File]::Exists($unknown) -and
    [IO.File]::Exists($disk)) ('UNKNOWN_FILE_NOT_REFUSED: ' + $refused)
  [IO.File]::Delete($unknown)
  [IO.File]::WriteAllText((Join-Path $target 'shortcut.ico'), 'WSL distribution shortcut fixture')
  $done = Invoke-FleetLifecycle $ctx 'Reinstall' $journal ${function:Get-FleetStepState} ${function:Invoke-FleetStep}
  Assert-Test ($done.status -ceq 'FLEET_LIFECYCLE_COMPLETE' -and $done.operationId -ceq $progress.operationId -and
    $resume.checks -eq 3 -and $resume.installs -eq 1 -and [IO.File]::ReadAllText($sharedDisk) -ceq 'shared') 'CLEANUP_COMPLETE_RESUME_FAILED'
  return
}

if ($ZeroNodeConsentRound) {
  $baseFile = Join-Path $Work 'debug-base.json'
  $inputFile = Join-Path $Work 'round.debug.json'
  $fixtureNodeId = '00000000-0000-4000-8000-000000000001'
  $binding = '00000000-0000-4000-8000-000000000002'
  $grant = '00000000-0000-4000-8000-000000000003'
  $drained = '00000000-0000-4000-8000-000000000004'
  $base = [ordered]@{ contract='whimwren.independent-ci.fleet-node-acceptance/1'; repository='fixture/repo'; version='g000029'
    archive_sha256=('a' * 64); cluedDecision=$grant; fleetRefs=@{sourceAcceptanceRef=$grant}; firstInstallKitSha256=('b' * 64) }
  [IO.File]::WriteAllText($baseFile, ($base | ConvertTo-Json -Compress))
  $round = [ordered]@{ contract='whimwren.independent-ci.fleet-debug-input/1'; repository=$base.repository; version='debug-0123456789ab'
    archive_sha256=('c' * 64); cluedDecision=$grant; fleetRefs=$base.fleetRefs; firstInstallKitSha256=$base.firstInstallKitSha256
    ciSourceManifestSha256=('d' * 64); commit='0123456789ab0123456789ab0123456789ab0123' }
  $case = @{ operation=$null; ready=$false; hasPeer=$false; writes=[Collections.Generic.List[object]]::new() }
  $send = {
    param($request)
    if ($request.command -ceq 'delist') {
      $case.writes.Add($request)
      $case.operation = $request.operation_id
      $case.ready = $true
      $case.hasPeer = $false
    }
    @{status='ok'; node_id=$fixtureNodeId; binding_generation=1; grant_id=$grant; has_other_healthy=$case.hasPeer;
      install_ready=$case.ready; state=$(if ($case.operation) {'delisted'} else {'available'}); operation_id=$case.operation; receipt_id=$drained}
  }
  function Read-FixtureContext {
    [IO.File]::WriteAllText($inputFile, ($round | ConvertTo-Json -Compress))
    $ctx = New-FleetContext $inputFile $round.archive_sha256 'S-1-5-21-1-2-3-1001' 'Install'
    $ctx.ownerUac = $true
    $ctx.operationId = 'e' * 32
    $ctx.mode = 'Reinstall'
    $ctx.nodeConnection = @{nodeId=$fixtureNodeId; bindingId=$binding; generation=1; scope='global'}
    Set-FleetDebugContext $ctx $inputFile $baseFile
    $ctx
  }
  $ZeroNodeConsent = [switch]$true # A reused administrator session may still forward its old switch.
  $absent = Read-FixtureContext
  $refused = Invoke-FleetMaintenance -Phase before-remove -Context $absent -Send $send
  Assert-Test ($refused.code -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' -and $case.writes.Count -eq 0) 'NO_ROUND_CONSENT_MUST_REFUSE'
  $round.zeroNodeConsent = 'true'
  $invalid = try { $null = Read-FixtureContext; 'ACCEPTED' } catch { $_.Exception.Message }
  Assert-Test ($invalid -ceq 'FLEET_DEBUG_INPUT_REFUSED') ('BAD_ROUND_CONSENT_ACCEPTED:' + $invalid)
  $round.zeroNodeConsent = $true
  $consent = Read-FixtureContext
  $allowed = Invoke-FleetMaintenance -Phase before-remove -Context $consent -Send $send
  Assert-Test ($allowed.ok -and $allowed.drained -and $case.writes.Count -eq 1 -and
    $case.writes[0]['sole_node_agreed'] -is [bool] -and $case.writes[0].sole_node_agreed) 'ROUND_CONSENT_NOT_SENT'
  $round.Remove('zeroNodeConsent')
  $retry = Read-FixtureContext
  $resumed = Invoke-FleetMaintenance -Phase before-remove -Context $retry -Send $send
  Assert-Test ($resumed.ok -and $case.writes.Count -eq 1 -and -not $retry.zeroNodeConsent) 'SAME_DRAIN_MUST_RESUME_WITHOUT_NEW_CONSENT'
  $retry.operationId = 'f' * 32
  $refused = Invoke-FleetMaintenance -Phase before-remove -Context $retry -Send $send
  Assert-Test ($refused.code -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' -and $case.writes.Count -eq 1) 'ROUND_CONSENT_LEAKED_TO_NEW_DRAIN'
  $retry.operationId = $consent.operationId
  $retry.requireFreshDrain = $true
  $retry.drainProgress = New-FleetProgress $retry 'Reinstall'
  $retry.drainProgress.drainReceiptId = '00000000-0000-4000-8000-000000000005'
  $retry.drainJournal = Join-Path $Work 'fresh-drain.json'
  $case.ready = $false
  $refused = Invoke-FleetMaintenance -Phase before-remove -Context $retry -Send $send
  $freshRefused = $refused.code -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' -and $case.writes.Count -eq 1 -and
    -not [IO.File]::Exists($retry.drainJournal)
  $case.writes.Clear()
  $case.operation = $null
  $case.hasPeer = $true
  $allowed = Invoke-FleetMaintenance -Phase before-remove -Context $consent -Send $send
  $peerRaceConfirmed = $allowed.ok -and $case.writes.Count -eq 1 -and $case.writes[0]['sole_node_agreed'] -eq $true
  Assert-Test ($freshRefused -and $peerRaceConfirmed) "DRAIN_CONSENT_FRESH_REFUSED_${freshRefused}_PEER_RACE_${peerRaceConfirmed}"
  return
}

if ($ConsentResume) {
  $baseFile = Join-Path $Work 'debug-base.json'
  $inputFile = Join-Path $Work 'round.debug.json'
  $journal = Join-Path $Work 'operation.json'
  $grant = '00000000-0000-4000-8000-000000000003'
  $base = [ordered]@{ contract='whimwren.independent-ci.fleet-node-acceptance/1'; repository='fixture/repo'; version='g000029'
    archive_sha256=('a' * 64); cluedDecision=$grant; fleetRefs=@{sourceAcceptanceRef=$grant}; firstInstallKitSha256=('b' * 64) }
  $round = [ordered]@{ contract='whimwren.independent-ci.fleet-debug-input/1'; repository=$base.repository; version='debug-0123456789ab'
    archive_sha256=('c' * 64); cluedDecision=$grant; fleetRefs=$base.fleetRefs; firstInstallKitSha256=$base.firstInstallKitSha256
    ciSourceManifestSha256=('d' * 64); commit='0123456789ab0123456789ab0123456789ab0123'; zeroNodeConsent=$true }
  [IO.File]::WriteAllText($baseFile, ($base | ConvertTo-Json -Compress))
  function Read-FixtureContext {
    [IO.File]::WriteAllText($inputFile, ($round | ConvertTo-Json -Compress))
    $ctx = New-FleetContext $inputFile $round.archive_sha256 'S-1-5-21-1-2-3-1001' 'Install'
    Set-FleetDebugContext $ctx $inputFile $baseFile
    $ctx
  }
  $original = Read-FixtureContext
  $progress = New-FleetProgress $original 'Reinstall'
  $progress.step = 'verify'
  $progress.debugCleanupComplete = $true
  $progress.debugLaunchStarted = $true
  $progress.drainReceiptId = '00000000-0000-4000-8000-000000000004'
  Write-FleetProgress $journal $progress
  $round.Remove('zeroNodeConsent')
  $retry = Read-FixtureContext
  $resumed = Read-FleetProgress $journal $retry -RetargetReinstall
  Assert-Test ($resumed.step -ceq 'verify' -and $resumed.debugCleanupComplete -and $resumed.debugLaunchStarted -and
    $resumed.drainReceiptId -ceq $progress.drainReceiptId -and $resumed.operationId -ceq $progress.operationId -and
    $resumed.acceptanceSha256 -ceq $retry.acceptanceSha256) 'CONSENT_ONLY_CHANGE_REPEATED_CLEANUP'
  $round.ciSourceManifestSha256 = 'f' * 64
  $changed = Read-FixtureContext
  $retargeted = Read-FleetProgress $journal $changed -RetargetReinstall
  Assert-Test ($retargeted.step -ceq 'intent' -and $retargeted.debugPreviousArchiveSha256 -ceq $original.archiveSha256) 'CHANGED_INSTALL_INPUTS_REUSED_CURSOR'
  return
}

if ($FailureDetails) {
  $FleetDebugRoot = $Work
  $results = Join-Path $Work 'results'
  $launcher = Join-Path $Work 'launch-debug-fixture'
  [void][IO.Directory]::CreateDirectory($results)
  # Only the trust check is substituted. The writer uses the real result folder and inherited ACL.
  function Assert-FleetDeliveryTrust([string]$path) {
    Assert-Test ($path -in @($Work, $results, $launcher, (Join-Path $launcher 'progress'))) 'DIAGNOSTICS_TRUSTED_UNEXPECTED_PATH'
    Assert-Test (-not ((Get-Item -LiteralPath $path).Attributes -band [IO.FileAttributes]::ReparsePoint)) 'DIAGNOSTICS_LINK'
  }
  $Stage = 'debug-round'
  $secret = 'unique-test-lease-value'
  $body = {
    Out-Step 'assets' 'ok' $null @('SHA256SUMS')
    $script:FleetDebugStep = 'host'
    $script:FleetDebugHostOutput = Join-Path $Work 'stage.jsonl'
    $failure = try {
      throw [IO.IOException]::new('could not open registered disk', [UnauthorizedAccessException]::new("lease_key=$secret"))
    } catch {
      $verdict = Get-StageFailure 'install' $_.Exception
      $verdict.error = Get-FleetDebugErrorDetails $_
      $verdict
    }
    [IO.File]::WriteAllLines($script:FleetDebugHostOutput, @(
      '{"name":"credential-files","result":"ok","environment":{"demo":"env-secret"}}',
      '{"status":"FIRST_INSTALL_HOST_REFUSED","code":"TEST_HOST","detail":{"path":"D:\\fixture\\ext4.vhdx","stdout":"raw-secret","token":"field-secret"}}',
      'Bearer raw-unstructured-secret',
      (ConvertTo-JsonLine $failure)
    ))
    $failure.step = 'host'
    ConvertTo-JsonLine $failure
  }
  $last = Get-LastJsonLine ((Invoke-FleetDebugRound $body) -join "`n")
  # The 21:25 parent uses the child's final step, code and evidenceDirectory.
  Assert-Test ($last.step -ceq 'host' -and $last.code -ceq 'BOOTSTRAP_STAGE_FAILED' -and
    [IO.Path]::GetDirectoryName($last.evidenceDirectory) -ieq $results) 'RUNNING_SESSION_DID_NOT_GET_EVIDENCE'
  $detailFile = Join-Path $last.evidenceDirectory 'verdict.json'
  $raw = [IO.File]::ReadAllText($detailFile)
  $detail = Get-LastJsonLine $raw
  Assert-Test ($detail.verdict.message -ceq 'could not open registered disk' -and $detail.verdict.type -ceq 'System.IO.IOException' -and
    $detail.verdict.error.exceptionChain[1].type -ceq 'System.UnauthorizedAccessException' -and
    $detail.verdict.error.scriptStackTrace -like '*test-debug-install.ps1*' -and
    $detail.verdict.error.invocationInfo.scriptName -like '*test-debug-install.ps1' -and
    $detail.verdict.error.invocationInfo.scriptLineNumber -gt 0) 'NATIVE_FAILURE_CONTEXT_LOST'
  Assert-Test ($detail.logs.bootstrap[0].name -ceq 'assets' -and $detail.logs.host[1].detail.path -ceq 'D:\fixture\ext4.vhdx') 'STAGE_TAIL_LOST'
  Assert-Test ($raw -notmatch "$secret|env-secret|raw-secret|field-secret|raw-unstructured-secret" -and
    (Get-Acl -LiteralPath $detailFile).Access.Where({ $_.IsInherited }).Count -gt 0) 'DIAGNOSTIC_SECRET_OR_ACL'

  $actual = 'O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
  $want = 'O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
  $aclRefusal = Get-LastJsonLine ((Invoke-FleetDebugRound {
    $DebugBase = 'fixture'
    $child = @{status='FIRST_INSTALL_HOST_REFUSED'; code='DIRECTORY_ACL_NOT_THE_WANTED'
      detail=@{path='D:\fixture\ci'; actual=$actual; want=$want}}
    $script:FleetDebugStep = 'host'
    $script:FleetDebugHostOutput = Join-Path $Work 'stage-acl.jsonl'
    $code = Add-StageChildFailure @{last=$child; exit=1} 'first-install-host.ps1' $script:FleetDebugHostOutput
    Stop-StageWithCause 'FLEET_HOST_PREPARATION_FAILED' $code
  }) -join "`n")
  $detail = Get-LastJsonLine ([IO.File]::ReadAllText((Join-Path $aclRefusal.evidenceDirectory 'verdict.json')))
  $aclDetail = $detail.logs.host[-1].last.detail
  Assert-Test ($aclDetail.path -ceq 'D:\fixture\ci' -and (Get-Key $aclDetail 'actual') -ceq $actual -and
    (Get-Key $aclDetail 'want') -ceq $want) 'P1_ACL_DESCRIPTORS_LOST'

  $refused = Get-LastJsonLine ((Invoke-FleetDebugRound { Stop-Bootstrap 'first-install-check' 'FIXTURE_REFUSED' @{codes=@('CHECK_ONE','CHECK_TWO')} }) -join "`n")
  $detail = Get-LastJsonLine ([IO.File]::ReadAllText((Join-Path $refused.evidenceDirectory 'verdict.json')))
  Assert-Test ($refused.step -ceq 'first-install-check' -and $refused.code -ceq 'FIXTURE_REFUSED' -and
    $detail.verdict.detail.codes.Count -eq 2) 'EXPLICIT_REFUSAL_DETAIL_LOST'
  $native = Get-LastJsonLine ((Invoke-FleetDebugRound { throw [IO.FileNotFoundException]::new('missing prerequisites') }) -join "`n")
  $detail = Get-LastJsonLine ([IO.File]::ReadAllText((Join-Path $native.evidenceDirectory 'verdict.json')))
  Assert-Test ($native.step -ceq 'arguments' -and $detail.verdict.type -ceq 'System.IO.FileNotFoundException') 'EARLY_EXCEPTION_DETAIL_LOST'

  $target = Join-Path $Work 'companion-disk'
  $wrongType = Join-Path $target 'shortcut.ico'
  [void][IO.Directory]::CreateDirectory($wrongType)
  $disk = Join-Path $target 'ext4.vhdx'
  [IO.File]::WriteAllText($disk, 'fixture-disk')
  [IO.File]::WriteAllText((Join-Path $target 'unrelated.txt'), 'fixture-private-content')
  [IO.File]::WriteAllText((Join-Path $target 'swap.vhdx'), 'fixture-swap')
  $cleanup = Get-LastJsonLine ((Invoke-FleetDebugRound { Remove-FleetCompanionWslDirectory $target }) -join "`n")
  $raw = [IO.File]::ReadAllText((Join-Path $cleanup.evidenceDirectory 'verdict.json'))
  $detail = Get-Key (Get-Key (Get-LastJsonLine $raw) 'verdict') 'detail'
  $found = Get-Key $detail 'found'
  Assert-Test ($cleanup.code -ceq 'FLEET_WSL_CLEANUP_ENTRY_REFUSED' -and (Get-Key $detail 'foundCount') -eq 3 -and @($found).Count -eq 3 -and
    $found -ccontains 'shortcut.ico' -and $found -ccontains 'unrelated.txt' -and $found -ccontains 'swap.vhdx' -and
    [IO.File]::Exists($disk) -and [IO.Directory]::Exists($wrongType) -and
    $raw -cnotmatch 'companion-disk|fixture-private-content|fixture-swap') 'WSL_CLEANUP_REFUSAL_NAMES_LOST_OR_UNSAFE'

  $success = Get-LastJsonLine ((Invoke-FleetDebugRound { ConvertTo-JsonLine @{status='FLEET_DEBUG_INSTALLED'; commit=('a'*40)} }) -join "`n")
  Assert-Test ($success.status -ceq 'FLEET_DEBUG_INSTALLED' -and $success.commit -ceq ('a'*40) -and
    -not (Get-Key $success 'evidenceDirectory')) 'SUCCESS_CHANGED_BY_DIAGNOSTICS'
  & {
    function Write-FleetDebugFailure { throw [IO.IOException]::new('fixture evidence write refused') }
    $unpublished = Get-LastJsonLine ((Invoke-FleetDebugRound {
      ConvertTo-JsonLine @{status='FLEET_DEBUG_INSTALLED'; commit=('a'*40); installedCommit=('b'*40); step='verify'}
    }) -join "`n")
    Assert-Test ($unpublished.status -ceq 'BOOTSTRAP_STAGE_FAILED' -and $unpublished.step -ceq 'verify' -and
      $unpublished.code -ceq 'FLEET_DEBUG_EVIDENCE_WRITE_FAILED') 'PRIOR_GENERATION_REPORTED_AS_NEW_WITHOUT_EVIDENCE'
  }

  & {
    $resident = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
    $tree = [IO.Path]::GetFullPath((Join-Path $resident '..\..'))
    . (Join-Path $resident 'windows\first-install-host.ps1') -Tree $tree -DebugDiagnostics
    function Invoke-HostPreparation { throw [IO.IOException]::new('P1 fixture failure', [ArgumentException]::new('bad target')) }
    $lines = [Collections.Generic.List[string]]::new()
    try { Invoke-Host | ForEach-Object { $lines.Add([string]$_) } } catch { }
    $child = Get-LastJsonLine ($lines -join "`n")
    Assert-Test ($child.message -ceq 'P1 fixture failure' -and $child.error.exceptionChain[1].message -ceq 'bad target' -and
      $child.error.invocationInfo.scriptLineNumber -gt 0) 'P1_NATIVE_FAILURE_CONTEXT_LOST'
  }
  $template = Join-Path $PSScriptRoot '..\..\..\reinstall\launcher\template.ps1'
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($template, [ref]$tokens, [ref]$errors)
  Assert-Test ($errors.Count -eq 0) 'LAUNCHER_PARSE'
  $function = $ast.Find({ param($item) $item -is [Management.Automation.Language.FunctionDefinitionAst] -and $item.Name -ceq 'Get-FleetDebugLauncherTerminal' }, $true)
  . ([scriptblock]::Create($function.Extent.Text))
  $child = try { throw [IO.IOException]::new('launcher fixture failure', [ArgumentException]::new("Bearer $secret")) }
    catch {
      $json = Get-FleetDebugLauncherTerminal (Join-Path $PSScriptRoot '..\bootstrap.ps1') '{"status":"STOPPED","code":"LAUNCHER_EXCEPTION"}' $_
      Get-LastJsonLine $json
    }
  Assert-Test ($child.status -ceq 'STOPPED' -and $child.error.exceptionChain[0].message -ceq 'launcher fixture failure' -and
    $child.error.exceptionChain[1].message -ceq '[redacted]' -and $child.error.invocationInfo.scriptLineNumber -gt 0) 'LAUNCHER_NATIVE_FAILURE_CONTEXT_LOST'
  $Work = $fixtureRoot
  [void][IO.Directory]::CreateDirectory((Join-Path $launcher 'progress'))
  $report = @{status='COMPANION_HEADLESS_FELL_BACK'; result=@{failed='COMPANION_WSL_MOVE_FAILED:WSL_VHDX_STILL_IN_USE';
    qualification=@{why='linux-facts'; task=@{lastTaskResult=5}}; password='fixture-raw-password'; nested=@{lease_key='fixture-raw-lease'}}}
  foreach ($name in @('companion-headless-report.json','runner-quiet-report.json','linux-report.json','verify.stdout.json','progress\001-output.json','terminal.json')) {
    [IO.File]::WriteAllText((Join-Path $launcher $name), (ConvertTo-Json -InputObject $report -Depth 8))
  }
  [IO.File]::WriteAllText((Join-Path $launcher 'linux-out-acl-probe-report.json'), 'invalid JSON fixture')
  $round = Get-LastJsonLine ((Invoke-FleetDebugRound {
    ConvertTo-JsonLine @{status='BOOTSTRAP_STAGE_FAILED'; code='FLEET_LOCAL_INSTALL_NOT_VERIFIED'; launcherTerminal=$report; launcherOutput=$launcher}
  }) -join "`n")
  Assert-Test ($round.evidenceDirectory) 'LAUNCHER_EVIDENCE_DIRECTORY_NOT_RETURNED'
  $published = $round.evidenceDirectory
  foreach ($name in @('companion-headless-report.json','runner-quiet-report.json','linux-report.json','verify.stdout.json','progress\001-output.json','terminal.json','linux-out-acl-probe-report.json')) {
    $saved = Join-Path $published ('launcher\' + $name)
    Assert-Test ([IO.File]::Exists($saved)) ('LAUNCHER_REPORT_MISSING:' + $name)
    Assert-Test ([IO.File]::ReadAllText($saved) -cnotmatch 'fixture-raw-(password|lease)|invalid JSON fixture') 'LAUNCHER_REPORT_SECRET'
  }
  $file = Join-Path $published 'verdict.json'
  $detail = Get-LastJsonLine ([IO.File]::ReadAllText($file))
  Assert-Test ($detail.verdict.launcherTerminal.result.failed -ceq $report.result.failed -and
    $detail.verdict.launcherTerminal.result.qualification.task.lastTaskResult -eq 5) 'LAUNCHER_TERMINAL_DETAIL_LOST'

  $pin = 'b' * 64
  $root = 'C:\ProgramData\CluedIndependentCI\resident'
  $entry = "$root\resident\$pin\src\companion-main.mjs"
  $retry = @{status='COMPANION_HEADLESS_FELL_BACK'; result=@{qualification=@{
    launch=@{upgradeOrdinal=1; configSha256=$pin; entry=$entry; nodeExe="$root\runtime\node.exe"; homeDir='fixture-private-home'}
    processLooks=@(1..48 | ForEach-Object { @{index=$_; why='companion-process'; children=@(@{
      pid=42; parentPid=7; created='2026-11-29T00:00:00Z'; configSha256Matches=$false; entryMatches=$true; commandLine='fixture-private-command'
    })} })
    supervisor=@{lastRefusal='LAUNCH_ACL_OWNER'; exits=@(1..50 | ForEach-Object { @{exitCode=$_; generation=1; ranSeconds=0; failure='CHILD_CREATE_FAILED'} })}
    task=@{lastTaskResult=267009; instances=@(@{instanceGuid='{AAAAAAAA-0000-0000-0000-000000000001}'; state=4; enginePid=7})}
  }}}
  $retryDir = Write-FleetDebugFailure @{installedCommit=('a'*40); launcherTerminal=@{companionHeadless=$retry}} @() '' ''
  foreach ($reportName in @('companion-headless-retry-report.json', 'verdict.json')) {
    $raw = [IO.File]::ReadAllText((Join-Path $retryDir $reportName))
    $saved = Get-LastJsonLine $raw
    $q = if ($reportName -ceq 'verdict.json') { $saved.verdict.launcherTerminal.companionHeadless.result.qualification } else { $saved.result.qualification }
    Assert-Test ($q.launch.upgradeOrdinal -eq 1 -and $q.launch.configSha256 -ceq $pin -and $q.launch.entry -ceq $entry -and
      $q.launch.nodeExe -ceq "$root\runtime\node.exe" -and $q.processLooks.Count -eq 48 -and
      $q.processLooks[47].children[0].parentPid -eq 7 -and $q.processLooks[47].children[0].entryMatches -eq $true -and
      $q.processLooks[47].children[0].configSha256Matches -eq $false -and $q.supervisor.exits.Count -eq 50 -and
      $q.supervisor.exits[49].failure -ceq 'CHILD_CREATE_FAILED' -and $q.supervisor.lastRefusal -ceq 'LAUNCH_ACL_OWNER' -and
      $q.task.lastTaskResult -eq 267009 -and $q.task.instances[0].instanceGuid -and $raw -cnotmatch 'fixture-private') ('COMPANION_RETRY_DIAGNOSTICS_LOST:' + $reportName)
  }
  $wslFailure = [InvalidOperationException]::new('FLEET_WSL_CLEANUP_REFUSED')
  $wslFailure.Data['FleetWslCleanupRows'] = @(@{ owner = 'operator'; name = 'Ubuntu-24.04'; kind = 'shared-candidate'; path = 'C:\x'; exitCode = 1; code = 'FLEET_WSL_CLEANUP_REFUSED' })
  $wslVerdict = Get-StageFailure 'install' $wslFailure
  Assert-Test ($null -ne $wslVerdict.detail -and @($wslVerdict.detail.rows).Count -eq 1 -and $wslVerdict.detail.rows[0].exitCode -eq 1) 'FAILURE_WSL_ROWS_DROPPED'
  $itemsDiagnostic = ConvertTo-FleetDebugDiagnostic @{ name = 'COMPANION_WSL_RECORD'; code = 'NODE_COMPANION_WSL_RECORD_REFUSED'; items = @('distro') }
  Assert-Test ($null -ne $itemsDiagnostic['items']) 'DIAGNOSTIC_ITEMS_DROPPED'
  return
}

if ($CarryShape) {
  $FleetResources.ciRoot = Join-Path $Work 'ci'
  $carry = Join-Path $Work 'carry'
  [void][IO.Directory]::CreateDirectory($carry)
  $binding = '71000000-0000-4000-8000-000000000001'
  $sid = 'S-1-5-21-1-2-3-1002'
  $record = @{contract='whimwren.independent-ci.companion-wsl/1'; stage='qualified'; companionSid=$sid
    distro=$FleetResources.distribution; target=(Join-Path $Work 'disk\ext4.vhdx')}
  $saved = @{nodeRecord=@{ciPrincipalBindingId=$binding; ciTokenPinSha256=('a'*64)}; companionWsl=@{stage='qualified'}}
  $file = Join-Path $carry 'metadata.json'
  [IO.File]::WriteAllText($file, (ConvertTo-JsonLine $saved))
  function Get-FleetCarrierFingerprint { 'a' * 64 }
  foreach ($observed in @($record, $null)) {
    $code = try {
      $null = Get-FleetPreservedConnection @{bindingId=$binding; companionWsl=$observed} $carry 'fixture' 'fixture'
      'ACCEPTED_BAD_SAVED_RECORD'
    } catch { $_.Exception.Message }
    Assert-Test ($code -ceq 'NODE_COMPANION_WSL_RECORD_REFUSED') ('CARRY_RECORD_VALIDATION: ' + $code)
  }
  return
}

if ($HostTarget) {
  $R = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
  $checkout = [IO.Path]::GetFullPath((Join-Path $R '..\..'))
  $operator = 'S-1-5-21-1-2-3-1001'
  $companionSid = 'S-1-5-21-1-2-3-1002'
  $pin = 'a' * 64
  $params = @{Tree=$checkout; ExpectedOperatorSid=$operator; PrereqDirectory=$Work; PrereqManifest='fixture'; Kit='fixture'
    PrereqManifestSha256=$pin; KitSha256=$pin; ToolchainNodeSha256=$pin; RegistrarSha256=$pin
    PreservedConnectionFile=(Join-Path $Work 'connection.json')}
  . (Join-Path $R 'windows\first-install-host.ps1') @params
  $CiRoot = Join-Path $Work 'ci'
  $ResidentRoot = Join-Path $CiRoot 'resident'
  # B7-delta1: the launcher template's installed/target root pairs, this fixture's one root for both
  $InstalledRoot = $ResidentRoot; $TargetRoot = $ResidentRoot; $InstalledCiRoot = $CiRoot; $TargetCiRoot = $CiRoot
  $CiSweepParents = @($CiRoot); $InstalledSpool = Join-Path $CiRoot 'formal-spool'; $Spool = Join-Path $CiRoot 'formal-spool'
  $FirstDir = Join-Path $CiRoot 'first-install'
  $VhdxDirectory = Join-Path $CiRoot 'wsl\WhimwrenResident-Linux'
  $SecretTargets = @{ciToken=(Join-Path $Work 'unused')}
  $custom = Join-Path $Work 'external\WhimwrenResident-Linux'
  [void][IO.Directory]::CreateDirectory($custom)
  $record = @{contract='whimwren.independent-ci.companion-wsl/1'; stage='qualified'; companionSid=$companionSid
    distro=$Distribution; target=(Join-Path $custom 'ext4.vhdx')}
  $diagnostic = Join-Path $custom 'companion-wsl-import-result.json'
  $diagnosticRecord = @{contract='whimwren.independent-ci.companion-wsl-import-result/1'; distro=$Distribution
    vhdx=$record.target; identity=@{sid=$companionSid}}
  [IO.File]::WriteAllText($diagnostic, (ConvertTo-JsonLine $diagnosticRecord))
  function Get-HostElevatedOperator { $operator }
  function Get-ExecutionPolicy([switch]$List) {
    foreach ($scope in @('MachinePolicy','UserPolicy','Process','CurrentUser','LocalMachine')) {
      [pscustomobject]@{Scope=$scope; ExecutionPolicy='Undefined'}
    }
  }
  function Read-PreservedConnection { @{companionWsl=$record} }
  function Get-LocalUser { @{SID=@{Value=$companionSid}} }
  function Get-Service {}
  function Get-NetFirewallRule {}
  function Get-ScheduledTask {}
  function Get-CompanionDistributionState { 'absent' }
  function Step {}
  function Enter-Step($step) {
    if ($step -ceq 'execution-policy-baseline') { throw 'BASELINE_REACHED' }
    Assert-Test ($step -cin @('credential-files','execution-policy','operator','residue')) 'UNEXPECTED_P1_STEP'
  }
  function Stop-Host($code, $detail) { throw ($code + ':' + ($detail.found -join ',')) }
  $judgement = try { 'OK:' + (Get-FleetCompanionWslDirectory $record $companionSid $Distribution) } catch {
    'ITEMS:' + (@($_.Exception.Data['FleetCompanionWslMismatches']) -join ',') }
  Assert-Test ($judgement -ceq ('OK:' + $custom)) ('P1_RECORD_JUDGEMENT: ' + $judgement + '; target=' + $record.target +
    '; distro=' + $Distribution + '; sid=' + $companionSid)
  $first = try { Invoke-HostPreparation; 'NO_VERDICT' } catch { $_.Exception.Message }
  Assert-Test ($first -ceq 'BASELINE_REACHED') ('P1_REFUSED_ITS_DIAGNOSTIC:' + $first)
  [IO.File]::WriteAllText($record.target, 'fixture-only')
  $second = try { Invoke-HostPreparation; 'NO_VERDICT' } catch { $_.Exception.Message }
  Assert-Test ($second -ceq ('FIRST_INSTALL_RESIDUE_PRESENT:DIRECTORY_NOT_EMPTY:' + $custom)) ('P1_MISSED_RECORDED_DISK_RESIDUE:' + $second)
  return
}

if ($Incoming) {
  $cache = Join-Path $Work 'cache'
  [void][IO.Directory]::CreateDirectory($cache)
  $first = Join-Path $Work 'first'
  $second = Join-Path $Work 'second'
  $answer = Copy-FleetDebugSnapshot $Incoming $first $cache
  Assert-Test ($answer.commit -cmatch '^[a-f0-9]{40}$') 'SNAPSHOT_COMMIT'
  # A fresh snapshot with the same checksums needs no shared input files.
  $shared = Join-Path (Split-Path -Parent $Incoming) 'assets'
  [IO.Directory]::Move($shared, ($shared + '.off'))
  try {
    $again = Copy-FleetDebugSnapshot $Incoming $second $cache
    Assert-Test ($answer.archiveSha256 -ceq $again.archiveSha256) 'SNAPSHOT_CACHE'
    foreach ($file in @(Get-ChildItem $second -File)) { [IO.File]::Move($file.FullName, (Join-Path $Work $file.Name)) }
  } finally { [IO.Directory]::Move(($shared + '.off'), $shared) }
  $inputName = 'fleet-node-debug-' + $answer.commit.Substring(0,12) + '.debug.json'
  $incomingInput = Join-Path $Incoming $inputName
  $originalInput = [IO.File]::ReadAllText($incomingInput)
  try {
    [IO.File]::WriteAllText($incomingInput, $originalInput.Replace('"zeroNodeConsent":true', '"zeroNodeConsent":false'))
    $refused = try { $null = Copy-FleetDebugSnapshot $Incoming (Join-Path $Work 'tampered') $cache; 'ACCEPTED' }
      catch { $_.Exception.Message }
    Assert-Test ($refused -ceq ('LOCAL_COPY_NOT_THE_PINNED:' + $inputName)) 'SNAPSHOT_ACCEPTED_ALTERED_CONSENT'
  } finally { [IO.File]::WriteAllText($incomingInput, $originalInput) }
  return
}

# 16bedf5a: the four roots of a test process are its own temp roots from the load on, whoever loads the lifecycle file
# (a product function reloads it), and a root set back to a production one is refused before any read or write.
# R0: without a marker the production values are unchanged; R1: under either marker every default root lies in the temp
# directory, away from the production one; R2: under a marker, a root set to the production one is refused by the path
# check itself (FLEET_PRODUCTION_ROOT_UNDER_TEST), before the read the stubs below turn into a failure. Only strings are
# compared and the reads are stubs: nothing here touches a production directory. Every case that does not hold is named.
& {
  $rootNames = @('ciRoot', 'controlRoot', 'journalRoot', 'evidenceRoot')
  $failures = [Collections.Generic.List[string]]::new()
  $keptEnv = @($env:CLUED_UNDER_TEST, $env:NODE_TEST_CONTEXT, $env:WHIMWREN_UNDER_TEST)
  $keptScript = @($script:FleetWriterWaitSeconds, $script:FleetHiveCopyReads, $script:FleetHiveUnloadable)
  $lifecycle = Join-Path $PSScriptRoot '..\package-lifecycle.ps1'
  try {
    $env:CLUED_UNDER_TEST = $null; $env:NODE_TEST_CONTEXT = $null; $env:WHIMWREN_UNDER_TEST = $null
    . $lifecycle
    $production = [ordered]@{}
    foreach ($name in $rootNames) { $production[$name] = [string]$FleetResources[$name] }
    if ($production.ciRoot -cne 'C:\ProgramData\CluedIndependentCI') { $failures.Add('R0 ciRoot=' + $production.ciRoot) }
    $temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    foreach ($marker in @('WHIMWREN_UNDER_TEST', 'CLUED_UNDER_TEST', 'NODE_TEST_CONTEXT')) {
      $env:CLUED_UNDER_TEST = $null; $env:NODE_TEST_CONTEXT = $null; $env:WHIMWREN_UNDER_TEST = $null
      Set-Item -Path ('env:' + $marker) -Value 'fixture'
      . $lifecycle
      foreach ($name in $rootNames) {
        $root = [string]$FleetResources[$name]
        $prod = $production[$name].TrimEnd('\')
        if (-not $root -or $root.TrimEnd('\') -ieq $prod -or $root.StartsWith($prod + '\', [StringComparison]::OrdinalIgnoreCase) -or
            -not ([IO.Path]::GetFullPath($root)).StartsWith($temp, [StringComparison]::OrdinalIgnoreCase)) {
          $failures.Add('R1 ' + $marker + ' ' + $name + '=' + $root)
        }
      }
      function Get-FleetPathItem([string]$path) { throw ('PRODUCTION_ROOT_READ ' + $path) }
      function Get-FleetLongPathAttributes([string]$longPath) { throw ('PRODUCTION_ROOT_READ ' + $longPath) }
      foreach ($name in $rootNames) { $FleetResources[$name] = $production[$name] }
      $calls = [ordered]@{
        AssertFleetJournalRoot = { Assert-FleetJournalRoot (Join-Path $production.journalRoot ('connection-' + ('a' * 32))) }
        GetFleetResidentRootAceRules = { $null = Get-FleetResidentRootAceRules }
        SaveFleetConnectionCarriers = { Save-FleetConnectionCarriers @{ operationId = ('a' * 32) } }
        # A production root written with '/' (Windows resolves it to the same directory), and one written half and half.
        SlashJournalRoot = {
          $FleetResources.journalRoot = $production.journalRoot.Replace('\', '/')
          try { Assert-FleetJournalRoot $FleetResources.journalRoot }
          finally { $FleetResources.journalRoot = $production.journalRoot }
        }
        MixedCiRootChild = { Assert-FleetJournalRoot ($production.ciRoot + '/resident') }
      }
      foreach ($call in $calls.GetEnumerator()) {
        $outcome = try { & $call.Value; 'NOT_REFUSED' } catch { $_.Exception.Message }
        if ($outcome -cne 'FLEET_PRODUCTION_ROOT_UNDER_TEST') { $failures.Add('R2 ' + $marker + ' ' + $call.Key + ': ' + $outcome) }
      }
    }
  } finally {
    $env:CLUED_UNDER_TEST = $keptEnv[0]; $env:NODE_TEST_CONTEXT = $keptEnv[1]; $env:WHIMWREN_UNDER_TEST = $keptEnv[2]
    $script:FleetWriterWaitSeconds = $keptScript[0]; $script:FleetHiveCopyReads = $keptScript[1]; $script:FleetHiveUnloadable = $keptScript[2]
  }
  Assert-Test ($failures.Count -eq 0) ('PRODUCTION_ROOT_ISOLATION: ' + ($failures -join ' | '))
}

# A test process never reaches this host's production root: with ciRoot set
# to its production value, the Resume door refuses under either test marker
# before it reads PAUSED.json, whatever pause the host holds (628cad1b).
& {
  function Get-FleetConnectionCarrier([string]$path) { throw ('PRODUCTION_ROOT_READ ' + $path) }
  function Get-FleetPathItem([string]$path) { throw ('PRODUCTION_ROOT_READ ' + $path) }
  $keptEnv = @($env:CLUED_UNDER_TEST, $env:NODE_TEST_CONTEXT, $env:WHIMWREN_UNDER_TEST)
  $keptRoot = $FleetResources.ciRoot
  try {
    # The default is a temp root now (16bedf5a): the production value is set here, as a mistaken test would.
    $FleetResources.ciRoot = $FleetProductionRoots.ciRoot
    foreach ($marker in @('WHIMWREN_UNDER_TEST', 'CLUED_UNDER_TEST', 'NODE_TEST_CONTEXT')) {
      $env:CLUED_UNDER_TEST = $null; $env:NODE_TEST_CONTEXT = $null; $env:WHIMWREN_UNDER_TEST = $null
      Set-Item -Path ('env:' + $marker) -Value 'fixture'
      $outcome = try { Resume-FleetInstallPause @{} ('0' * 64) $null; 'NOT_REFUSED' } catch { $_.Exception.Message }
      Assert-Test ($outcome -ceq 'FLEET_PRODUCTION_ROOT_UNDER_TEST') ('PRODUCTION_ROOT_GUARD ' + $marker + ': ' + $outcome)
    }
  } finally { $env:CLUED_UNDER_TEST = $keptEnv[0]; $env:NODE_TEST_CONTEXT = $keptEnv[1]; $env:WHIMWREN_UNDER_TEST = $keptEnv[2]; $FleetResources.ciRoot = $keptRoot }
}

$inbox = Join-Path $Work 'inbox'
$results = Join-Path $Work 'results'
foreach ($dir in @($inbox, $results)) { [void][IO.Directory]::CreateDirectory($dir) }
$first = 'round-' + ('1' * 32)
$second = 'round-' + ('2' * 32)
$script:attempts = 0
$apply = {
  param($incoming, $result)
  $script:attempts++
  $result.commit = 'a' * 40
  if ($result.round -ceq $first) { throw 'INJECTED_FIRST_ROUND_FAILURE' }
  $result.status = 'FLEET_DEBUG_INSTALLED'
}
[void][IO.Directory]::CreateDirectory((Join-Path $inbox '.pending-upload'))
Invoke-FleetDebugRounds $inbox $results $apply -Once
Assert-Test ($script:attempts -eq 0) 'INCOMPLETE_UPLOAD_CONSUMED'
$notice = Get-FleetDebugRoundNotice @{ round = 'round-0123456789abcdef0123456789abcdef'; status = 'FLEET_DEBUG_ROUND_FAILED'; stage = 'install'; code = 'FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT' }
Assert-Test ($notice -clike '*failed at install: FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT*' -and
  $notice -clike '*still waiting for the next round. Do not close this window.') 'debug-session:failed-round-says-keep-the-window-open'
$notice = Get-FleetDebugRoundNotice @{ round = 'round-0123456789abcdef0123456789abcdef'; status = 'FLEET_DEBUG_INSTALLED' }
Assert-Test ($notice -clike '*installed. This session is finished.') 'debug-session:installed-round-says-finished'
[IO.Directory]::Move((Join-Path $inbox '.pending-upload'), (Join-Path $inbox $first))
Invoke-FleetDebugRounds $inbox $results $apply -Once
Invoke-FleetDebugRounds $inbox $results $apply -Once
Assert-Test ($script:attempts -eq 1) 'ROUND_RAN_MORE_THAN_ONCE'
$failed = Read-FleetConnectionJson (Join-Path $results ($first + '.json'))
Assert-Test ($failed.code -ceq 'INJECTED_FIRST_ROUND_FAILURE' -and $failed.commit -ceq ('a' * 40)) 'FAILED_RESULT'
[void][IO.Directory]::CreateDirectory((Join-Path $inbox $second))
Invoke-FleetDebugRounds $inbox $results $apply -Once
$passed = Read-FleetConnectionJson (Join-Path $results ($second + '.json'))
Assert-Test ($script:attempts -eq 2 -and $passed.status -ceq 'FLEET_DEBUG_INSTALLED') 'NEXT_ROUND_RESULT'

# Execute cleanup preflight against unreadable observations and check the
# terminal code consumed by the resident debug session.
& {
  function Get-FleetServices { throw 'service provider unavailable' }
  function Get-FleetTasks {}
  function Get-FleetFirewallRules {}
  function Get-FleetWslInventory {}
  function Get-FleetProfileDirectory {}
  function Get-LocalUser {}
  function Assert-FleetLocalPath([string]$path) { throw "access denied: $path" }
  function Assert-FleetNoUpgradeInFlight {}
  function Get-FleetProductPaths { throw 'INCOMPLETE_INVENTORY_REACHED_CLEANUP' }
  # d81efffe R4: the items that read nothing of the inventory are still judged; the inherited ACE and the carriers pass
  # here because this fixture cannot carry them: its Assert-FleetLocalPath refuses every path and its context has no
  # operationId, so they would add refusals this case does not inject (16bedf5a: the roots themselves are temp roots).
  function Get-FleetResidentRootAceRules {}
  function Save-FleetConnectionCarriers {}
  $debugContext = @{debugBaseSha256=('a' * 64)}
  try {
    $null = Invoke-FleetCleanupPreflight $debugContext
    throw 'INCOMPLETE_INVENTORY_ACCEPTED'
  } catch {
    $failure = Get-InstallStageVerdict (Get-StageFailure 'install' $_.Exception)
    # d81efffe R4: the incomplete inventory is one entry of the aggregated refusal; the service ownership item
    # does not depend on the inventory and is still judged (the failing provider), each segment pinned exactly.
    $expectedCodes = @('FLEET_LOCAL_INVENTORY_INCOMPLETE:SERVICES_DIRECTORY', 'FLEET_CLEANUP_PREFLIGHT_ITEM_FAILED')
    Assert-Test ($failure.code -ceq ('FLEET_CLEANUP_PREFLIGHT_REFUSED:' + ($expectedCodes -join ';'))) ("INVENTORY_FAILURE_CODE: " + $failure.code)
    $diagnostics = $debugContext.debugInventoryFailures
    Assert-Test ($diagnostics[0].name -ceq 'SERVICES' -and
      $diagnostics[0].error.exceptionChain[0].message -ceq 'service provider unavailable' -and
      @($diagnostics | Where-Object { $_.name -ceq 'DIRECTORY' }).Count -gt 0) 'INVENTORY_DIAGNOSTICS_LOST'
  }
}

& {
  function Get-FleetServices {}
  function Get-FleetTasks {}
  function Get-FleetFirewallRules {}
  function Assert-FleetLocalPath {}
  function Get-FleetPathItem {}
  function Get-FleetProductPaths { throw 'INCOMPLETE_INVENTORY_REACHED_CLEANUP' }
  # d81efffe R4: the carriers are judged even with the inventory unknown; they pass here because the fixture context
  # has no operationId (FLEET_OPERATION_ID_REFUSED), so the one injected cause stays alone and is thrown as it was.
  function Save-FleetConnectionCarriers {}
  $companionSid = 'S-1-5-21-1-2-3-1002'
  function Get-LocalUser { @{ Name = $FleetResources.account; SID = @{ Value = $companionSid } } }
  function Get-FleetProfileDirectory([string]$sid) {
    if ($sid -ceq $companionSid -and $injectDenied) {
      # Only the exception kind may escape, never the message or nested text.
      throw [Management.Automation.MethodInvocationException]::new('fixture wrapper',
        [Security.SecurityException]::new('denied: fixture-private-path'))
    }
  }
  function Get-FleetWslRegistryRows([string]$sid) {
    if ($sid -ceq $companionSid) {
      @{ id = '{00000000-0000-4000-8000-000000000001}'; name = $FleetResources.distribution; basePath = 'Z:\fixture-private-path' }
    }
  }
  foreach ($injectDenied in @($false, $true)) {
    $expected = if ($injectDenied) { 'FLEET_WSL_OWNER_ACCESS_DENIED' } else { 'FLEET_WSL_REGISTRATION_PATH_REFUSED' }
    try {
      $null = Invoke-FleetCleanupPreflight @{}
      throw 'INCOMPLETE_INVENTORY_ACCEPTED'
    } catch {
      $failure = Get-InstallStageVerdict (Get-StageFailure 'install' $_.Exception)
      Assert-Test ($failure.code -ceq ('FLEET_LOCAL_INVENTORY_INCOMPLETE:' + $expected)) ("COMPANION_WSL_FAILURE_CODE: " + $failure.code)
      Assert-Test ($failure.message -ceq $failure.code) 'INVENTORY_EXCEPTION_DETAIL_LEAKED'
    }
  }
}

# 25282558 case B: the DESK node as found on 2026-12-10. Both hives answer RegLoadAppKey 1009 (the operator's makes the inventory
# incomplete; the companion's is the rebuild fact), the companion profile holds a .vhdx, the install directory has only its three
# files (no companion-wsl.json) and nothing else is named. Every collector is stubbed: one throw must carry the hive item and the
# VHDX item together (the hive item used to be thrown first and the rebuild judgement, VHDX_IN_PROFILE among it, never ran).
& {
  $companionSid = 'S-1-5-21-1-2-3-1002'
  $profileDir = 'C:\Users\' + $FleetResources.account
  $vhdx = $profileDir + '\AppData\Local\Packages\CanonicalGroupLimited.Ubuntu\LocalState\ext4.vhdx'
  $kept = $script:FleetHiveUnloadable
  $script:FleetHiveUnloadable = @{}
  function Assert-FleetNoUpgradeInFlight {}
  function Get-FleetServices {}
  function Get-FleetTasks {}
  function Get-FleetFirewallRules {}
  function Assert-FleetLocalPath {}
  function Get-FleetPathItem {}
  function Get-FleetProductPaths { @() }
  function Get-FleetResidentRootAceRules {}
  function Save-FleetConnectionCarriers {}
  function Get-LocalUser { @{ Name = $FleetResources.account; SID = @{ Value = $companionSid } } }
  function Get-FleetProfileDirectory([string]$sid) { if ($sid -ceq $companionSid) { $profileDir } else { 'C:\Users\fixture-operator' } }
  function Get-FleetWslInventory([string]$sid, [string]$profile) {
    $script:FleetHiveUnloadable[$sid] = @{ sid = $sid; profileDirectory = $profile
      evidence = @{ originalRc = 1009; retryRc = 1009; copyRc = 1009; refusalClass = 'REG_LOAD_APP_KEY_1009' } }
  }
  function Read-FleetCompanionWslRecord {}
  function Read-FleetCompanionProfileRebuildRecord {}
  function Get-FleetCompanionAccountFacts { @{ comment = (Get-FleetCompanionPrepareCommentPrefix) + ' fixture'; administrator = $false; local = $true; caller = $false } }
  function Get-FleetCompanionProfilePin { '' }
  function Test-FleetHiveLoaded { $false }
  function Get-FleetProfileVhdxScan { @{ complete = $true; paths = @($vhdx) } }
  function Test-FleetCompanionGhCarriage { $true }
  $context = @{ rebuildCompanionProfile = { throw 'NOT_REACHED' }; checkCompanionGhOffline = { throw 'NOT_REACHED' } }
  try {
    $null = Invoke-FleetCleanupPreflight $context
    throw 'RINGWALK_B_ACCEPTED'
  } catch {
    if ($_.Exception.Message -ceq 'RINGWALK_B_ACCEPTED') { throw }
    $codes = @($_.Exception.Data['FleetRefusalCodes'])
    Assert-Test (@($codes | Where-Object { $_ -clike '*FLEET_WSL_OWNER_HIVE_UNAVAILABLE*' }).Count -eq 1 -and
      @($codes | Where-Object { $_ -clike '*VHDX_IN_PROFILE*' }).Count -eq 1) ('RINGWALK_B_NOT_ONE_ANSWER: ' + $_.Exception.Message)
    $failure = Get-StageFailure 'install' $_.Exception
    Assert-Test ($failure.code -ceq 'FLEET_CLEANUP_PREFLIGHT_REFUSED:FLEET_LOCAL_INVENTORY_INCOMPLETE:FLEET_WSL_OWNER_HIVE_UNAVAILABLE;COMPANION_PROFILE_REBUILD_REFUSED:VHDX_IN_PROFILE') ('RINGWALK_B_CODE: ' + $failure.code)
    Assert-Test (@($failure.refusals).Count -eq 2) ('RINGWALK_B_REFUSALS: ' + (@($failure.refusals) -join ' | '))
    $thrown = $_.Exception.Data['FleetRefusalCodes']
  } finally { $script:FleetHiveUnloadable = $kept }
  # 25282558 PR-B (c): the same DESK facts through the pure judgement give every refusal at once, item for item the Data the
  # preflight above threw (the gate calls only this function).
  $prefix = Get-FleetCompanionPrepareCommentPrefix
  $deskInventory = @{ complete = $false; residue = @('account:' + $FleetResources.account); unknown = @('OPERATOR_WSL'); companionWslFailure = $null
    operatorWslFailure = 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE'; companionSid = $companionSid; wsl = @()
    companionHiveUnloadable = @{ sid = $companionSid; profileDirectory = $profileDir; evidence = @{ refusalClass = 'REG_LOAD_APP_KEY_1009' } } }
  $deskRebuild = [ordered]@{ seamsMissing = @(); profile = $profileDir; record = $false; rebuilt = $false
    companionAccount = [ordered]@{ ok = $true; comment = $prefix + ' fixture'; commentPrefix = $prefix; administrator = $false; caller = $false; local = $true }
    profilePin = [ordered]@{ ok = $true; profileDirectory = '' }; hiveLoaded = [ordered]@{ ok = $true; loaded = $false }
    profileVhdx = [ordered]@{ complete = $true; entries = @([ordered]@{ path = $vhdx; swap = $false; state = $null }) }; ghCarriable = $true }
  $judged = @(Test-FleetCleanupPreflightFacts $deskInventory $false $deskRebuild)
  Assert-Test ((@($judged | ForEach-Object { $_.code }) -join '|') -ceq
    'FLEET_LOCAL_INVENTORY_INCOMPLETE:FLEET_WSL_OWNER_HIVE_UNAVAILABLE|COMPANION_PROFILE_REBUILD_REFUSED:VHDX_IN_PROFILE') ('PREFLIGHT_FACTS_CODES: ' + (ConvertTo-Json -InputObject $judged -Depth 4 -Compress))
  Assert-Test (@($judged[0].items).Count -eq 0 -and (@($judged[1].items) -join '|') -ceq ('VHDX_IN_PROFILE:' + $vhdx)) ('PREFLIGHT_FACTS_ITEMS: ' + (ConvertTo-Json -InputObject $judged -Depth 4 -Compress))
  Assert-Test ((@($judged | ForEach-Object { $_.code }) -join '|') -ceq (@($thrown) -join '|')) ('PREFLIGHT_FACTS_NOT_THE_THROWN_DATA: ' + (@($thrown) -join '|'))
  # What is only held open now (a swap.vhdx in use, the hive loaded) is not refused here; with no rebuild facts nothing is judged.
  $held = [ordered]@{}
  foreach ($key in @($deskRebuild.Keys)) { $held[$key] = $deskRebuild[$key] }
  $held.hiveLoaded = [ordered]@{ ok = $true; loaded = $true }
  $held.profileVhdx = [ordered]@{ complete = $true; entries = @([ordered]@{ path = $profileDir + '\AppData\Local\Temp\swap\swap.vhdx'; swap = $true; state = 'in-use' }) }
  $complete = @{ complete = $true; unknown = @(); wsl = @(); companionSid = $companionSid }
  Assert-Test (@(Test-FleetCleanupPreflightFacts $complete $false $held).Count -eq 0) 'PREFLIGHT_FACTS_HELD_REFUSED'
  Assert-Test (@(Test-FleetCleanupPreflightFacts $complete $false $null).Count -eq 0) 'PREFLIGHT_FACTS_NO_REBUILD_REFUSED'
}

# 25282558 PR-B (a): the Broker runs as SYSTEM, whose own SID is never an owner of WSL rows. The collector reads the operator the
# install recorded (companion-account.json operatorSid): Get-FleetInventory -OperatorSid reads that SID's hive and names it, and
# Get-FleetNodeFacts passes it through and reports it with the operator's own failure code.
& {
  $operatorSid = 'S-1-5-21-858977881-4031698862-3006450925-1000'
  $seen = [Collections.Generic.List[string]]::new()
  $kept = $script:FleetHiveUnloadable
  $script:FleetHiveUnloadable = @{}
  function Assert-FleetNoUpgradeInFlight {}
  function Get-FleetServices {}
  function Get-FleetTasks {}
  function Get-FleetFirewallRules {}
  function Assert-FleetLocalPath {}
  function Get-FleetPathItem {}
  function Get-LocalUser {}
  function Get-FleetProfileDirectory([string]$sid) { 'C:\Users\fixture-operator' }
  function Get-FleetWslInventory([string]$sid, [string]$profile) {
    $seen.Add($sid)
    $script:FleetHiveUnloadable[$sid] = @{ sid = $sid; profileDirectory = $profile; evidence = @{ refusalClass = 'REG_LOAD_APP_KEY_1009' } }
  }
  try {
    $inventory = Get-FleetInventory ([Collections.Generic.List[object]]::new()) -OperatorSid $operatorSid
    Assert-Test ((@($seen) -join '|') -ceq $operatorSid) ('OPERATOR_SID_NOT_READ: ' + (@($seen) -join '|'))
    Assert-Test ($inventory.operatorSid -ceq $operatorSid -and $inventory.operatorWslFailure -ceq 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE') ('OPERATOR_SID_NOT_NAMED: ' + $inventory.operatorSid + ' ' + $inventory.operatorWslFailure)
    $seen.Clear()
    $facts = Get-FleetNodeFacts -OperatorSid $operatorSid
    Assert-Test ((@($seen) -join '|') -ceq $operatorSid) ('NODE_FACTS_OPERATOR_SID_NOT_PASSED: ' + (@($seen) -join '|'))
    Assert-Test ($facts.inventory.operatorSid -ceq $operatorSid -and $facts.inventory.operatorWslFailure -ceq 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE') ('NODE_FACTS_OPERATOR_NOT_REPORTED: ' + (ConvertTo-Json -InputObject $facts.inventory -Compress))
    # Without -OperatorSid the caller's own identity is read, as before (the elevated stage).
    $seen.Clear()
    $own = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $inventory = Get-FleetInventory ([Collections.Generic.List[object]]::new())
    Assert-Test ((@($seen) -join '|') -ceq $own -and $inventory.operatorSid -ceq $own) ('OPERATOR_SID_DEFAULT_CHANGED: ' + (@($seen) -join '|'))
  } finally { $script:FleetHiveUnloadable = $kept }
}

# The companion hive is loaded privately in-process with RegLoadAppKey (DESK-W-591, 2026-12-09/10: inside the
# elevated install stage reg.exe load failed three times where a separate elevated run of the same function passed,
# and the reg.exe child layer could not be named; it is gone now). This fixture loads a real hive and needs no
# elevation: RegLoadAppKey creates a new hive at a missing NTUSER.DAT, and once it is written with an Lxss
# registration the product function must read it, never mount anything under HKU, and unload on handle close.
& {
  $hiveProfile = Join-Path $Work 'fixture-hive-profile'
  [void][IO.Directory]::CreateDirectory($hiveProfile)
  $hiveFile = Join-Path $hiveProfile 'NTUSER.DAT'
  $distributionId = '{11111111-2222-3333-4444-555555555555}'
  Initialize-FleetHiveLoader
  $created = $null
  $rc = [Whimwren.FleetHive]::RegLoadAppKey($hiveFile, [ref]$created, 0xF003F, 0, 0)
  Assert-Test ($rc -eq 0) ("FIXTURE_HIVE_CREATE_FAILED: " + $rc)
  $fixture = [Microsoft.Win32.RegistryKey]::FromHandle($created)
  try {
    $distro = $fixture.CreateSubKey(('Software\Microsoft\Windows\CurrentVersion\Lxss\' + $distributionId))
    try {
      $distro.SetValue('DistributionName', 'WhimwrenFixture')
      $distro.SetValue('BasePath', (Join-Path $Work 'fixture-base'))
    } finally { $distro.Dispose() }
  } finally { $fixture.Dispose() }
  $sid = 'S-1-5-21-1-2-3-1999'
  function Get-FleetProfileDirectory([string]$sid) { $hiveProfile }
  function Assert-FleetLocalPath {}
  Assert-Test (-not (@([Microsoft.Win32.Registry]::Users.GetSubKeyNames()) -ccontains $sid)) 'FIXTURE_SID_IN_HKU'
  $rows = Invoke-FleetWslRegistry $sid {
    param($lxss)
    Assert-Test (-not @([Microsoft.Win32.Registry]::Users.GetSubKeyNames() | Where-Object { $_ -clike 'WhimwrenFleet-*' }).Count) 'HIVE_MOUNTED_IN_HKU'
    $ids = @($lxss.GetSubKeyNames())
    $name = $null
    foreach ($id in $ids) {
      $key = $lxss.OpenSubKey($id)
      try { if ($id -ceq $distributionId) { $name = $key.GetValue('DistributionName') } }
      finally { $key.Dispose() }
    }
    @{ ids = $ids; name = $name }
  }
  Assert-Test ($rows.ids.Count -eq 1 -and $rows.ids[0] -ceq $distributionId -and $rows.name -ceq 'WhimwrenFixture') 'HIVE_ROWS_WRONG'
  try {
    $probe = [IO.File]::Open($hiveFile, 'Open', 'ReadWrite', 'None')
    $probe.Dispose()
  } catch { throw 'HIVE_NOT_UNLOADED' }
  # A file that is not a hive: the load fails with the Win32 number and nothing else, and the inventory code
  # stays the bare one.
  $badProfile = Join-Path $Work 'fixture-bad-hive-profile'
  [void][IO.Directory]::CreateDirectory($badProfile)
  [IO.File]::WriteAllText((Join-Path $badProfile 'NTUSER.DAT'), 'not a hive')
  function Get-FleetProfileDirectory([string]$sid) { $badProfile }
  function Get-FleetPathItem { @{ fixture = $true } }
  try {
    Invoke-FleetWslRegistry $sid { throw 'HIVE_ACTION_REACHED' }
    throw 'HIVE_LOAD_FAILURE_ACCEPTED'
  } catch {
    $message = $_.Exception.Message
    # d81efffe (1009): one failure record carries the whole discrimination: the bare Win32 code plus one
    # compressed evidence JSON whose keys are none Protect-FleetDebugText would redact, so the message survives
    # verbatim into the failure record.
    Assert-Test ($message -match '^FLEET_WSL_OWNER_HIVE_UNAVAILABLE:REG_LOAD_APP_KEY_\d+ evidence=\{') ("HIVE_LOAD_DETAIL: " + $message)
    $evidenceJson = $message.Substring($message.IndexOf('evidence=') + 'evidence='.Length) | ConvertFrom-Json
    foreach ($key in @('originalRc', 'retryRc', 'copyRc', 'shareRead', 'files', 'caller', 'hku', 'hivelist', 'profileList')) {
      Assert-Test ($null -ne $evidenceJson.PSObject.Properties[$key]) ('HIVE_EVIDENCE_KEY_MISSING:' + $key)
    }
    Assert-Test ((Protect-FleetDebugText $message) -ceq $message) 'HIVE_EVIDENCE_REDACTED_OR_TRUNCATED'
    Assert-Test ((Get-FleetWslInventoryFailureCode $_.Exception) -ceq 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE') 'HIVE_LOAD_CODE_CHANGED'
  }
}

# d81efffe (1009 inside the elevated install stage): the read path falls back to a protected copy only after the
# original load failed and one retry of the original (no wait) also failed. The fixture holds the original for
# reading, exactly the sharing a load of the original cannot have, so the copy is what gets read; the evidence of
# that read is kept for the inventory and the verdict, and the copy directory is gone afterwards. T3: the write
# path never copies: it refuses with the same prefix and the same evidence and the action never runs. T8: the
# COMPANION_HIVE_COPY diagnostic rides the verdict even when the install walks through.
& {
  $hiveProfile = Join-Path $Work 'fixture-copy-hive-profile'
  [void][IO.Directory]::CreateDirectory($hiveProfile)
  $hiveFile = Join-Path $hiveProfile 'NTUSER.DAT'
  $distributionId = '{22222222-3333-4444-5555-666666666666}'
  Initialize-FleetHiveLoader
  $created = $null
  $rc = [Whimwren.FleetHive]::RegLoadAppKey($hiveFile, [ref]$created, 0xF003F, 0, 0)
  Assert-Test ($rc -eq 0) ("FIXTURE_HIVE_CREATE_FAILED: " + $rc)
  $fixture = [Microsoft.Win32.RegistryKey]::FromHandle($created)
  try {
    $distro = $fixture.CreateSubKey(('Software\Microsoft\Windows\CurrentVersion\Lxss\' + $distributionId))
    try {
      $distro.SetValue('DistributionName', 'WhimwrenFixtureCopy')
      $distro.SetValue('BasePath', (Join-Path $Work 'fixture-copy-base'))
    } finally { $distro.Dispose() }
  } finally { $fixture.Dispose() }
  $sid = 'S-1-5-21-1-2-3-1998'
  function Get-FleetProfileDirectory([string]$sid) { $hiveProfile }
  function Assert-FleetLocalPath {}
  function Get-FleetPathItem { @{ fixture = $true } }
  # Premise: while the original is held for reading, RegLoadAppKey on it must fail (rc <> 0). A system that still
  # loads under that hold would make the file hold vacuous, so the load seam stands in instead (returns 1009 for
  # the original only; the copy loads for real).
  $hold = [IO.File]::Open($hiveFile, 'Open', 'Read', 'Read')
  $probed = $null
  $premiseRc = [Whimwren.FleetHive]::RegLoadAppKey($hiveFile, [ref]$probed, 0x20019, 0, 0)
  if ($premiseRc -eq 0) { [Microsoft.Win32.RegistryKey]::FromHandle($probed).Dispose() }
  if ($premiseRc -ne 0) {
    try {
      $rows = Invoke-FleetWslRegistry $sid { param($lxss) @($lxss.GetSubKeyNames()) }
    } finally { $hold.Dispose() }
  } else {
    $hold.Dispose()
    $realLoad = ${function:Invoke-FleetRegLoadAppKey}
    function Invoke-FleetRegLoadAppKey([string]$hive, [int]$desired) {
      if ($hive -ceq $hiveFile) { return @{ rc = 1009; handle = $null } }
      return & $realLoad $hive $desired
    }
    $rows = Invoke-FleetWslRegistry $sid { param($lxss) @($lxss.GetSubKeyNames()) }
  }
  $rowList = @($rows)
  Assert-Test ($rowList.Count -eq 1 -and $rowList[0] -ceq $distributionId) ('HIVE_COPY_ROWS_WRONG: rows=' + (@($rows) -join ','))
  $copyReads = $script:FleetHiveCopyReads[$sid]
  Assert-Test ($null -ne $copyReads -and $copyReads.originalRc -ne 0) 'HIVE_COPY_EVIDENCE_MISSING'
  Assert-Test ($null -ne $copyReads -and $copyReads.retryRc -ne 0) 'HIVE_COPY_RETRY_MISSING'
  Assert-Test ($null -ne $copyReads -and $copyReads.copyRc -eq 0) 'HIVE_COPY_LOAD_FAILED'
  Assert-Test ($null -ne $copyReads -and -not [IO.Directory]::Exists([string]$copyReads.copyDirectory)) 'HIVE_COPY_DIRECTORY_LEFT'
  # T3: the write path refuses with the same prefix and evidence, the action never runs, and no copy is made.
  $tempBefore = @([IO.Directory]::GetDirectories([IO.Path]::GetTempPath(), 'whimwren-hive-*')).Count
  $script:t3ActionReached = $false
  $writeMessage = $null
  $hold2 = [IO.File]::Open($hiveFile, 'Open', 'Read', 'Read')
  try {
    try { $null = Invoke-FleetWslRegistry $sid { $script:t3ActionReached = $true } -Writable }
    finally { $hold2.Dispose() }
  } catch { $writeMessage = $_.Exception.Message }
  Assert-Test ($writeMessage -match '^FLEET_WSL_OWNER_HIVE_UNAVAILABLE:REG_LOAD_APP_KEY_\d+ evidence=\{') ('HIVE_WRITE_DETAIL: ' + $writeMessage)
  Assert-Test (-not $script:t3ActionReached) 'HIVE_WRITE_ACTION_REACHED'
  Assert-Test (@([IO.Directory]::GetDirectories([IO.Path]::GetTempPath(), 'whimwren-hive-*')).Count -eq $tempBefore) 'HIVE_WRITE_COPIED_ANYWAY'
  # T8: bootstrap lifts the COMPANION_HIVE_COPY evidence onto the verdict after Invoke-FleetLifecycle; the lift
  # statements are taken from the real bootstrap.ps1 (the lines that name hiveCopyReads) and run against a
  # fixture diagnostic list.
  $context = @{ debugInventoryFailures = @(
    @{ name = 'SERVICES'; code = 'SOMETHING' },
    @{ name = 'COMPANION_HIVE_COPY'; code = 'FLEET_WSL_OWNER_HIVE_COPY_READ'; evidence = @{ originalRc = 32; retryRc = 32; copyRc = 0 } }) }
  $verdict = @{ status = 'FLEET_LIFECYCLE_COMPLETE' }
  $liftLines = @([string[]](([IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\bootstrap.ps1'))) -split "`r?`n") | Where-Object { $_ -cmatch 'hiveCopyReads' })
  Assert-Test ($liftLines.Count -ge 2) 'VERDICT_HIVE_COPY_READS_LIFT_MISSING'
  $liftText = ($liftLines -join "`n")
  Assert-Test (-not ($liftText -cmatch '\$mode') -and ($liftText.Length -lt 600)) ('VERDICT_LIFT_TEXT_SUSPECT: length=' + $liftText.Length)
  . ([scriptblock]::Create($liftText))
  $lifted = @(Get-Key $verdict 'hiveCopyReads')
  Assert-Test ($lifted.Count -eq 1 -and $null -ne $lifted[0] -and $lifted[0].originalRc -eq 32) ('VERDICT_HIVE_COPY_READS_NOT_LIFTED: ' + (@($lifted) -join ','))
}

# d81efffe review-fix: the companion account mostly has no Lxss key, so the read path returns right after the
# copy read succeeded. The evidence must be recorded the moment copySucceeded is set, not after the action: the
# early return must not drop it. Same fixture shape as the copy-read block, no Lxss subkey in the hive.
& {
  $hiveProfile = Join-Path $Work 'fixture-copy-hive-nolxss'
  [void][IO.Directory]::CreateDirectory($hiveProfile)
  $hiveFile = Join-Path $hiveProfile 'NTUSER.DAT'
  Initialize-FleetHiveLoader
  $created = $null
  $rc = [Whimwren.FleetHive]::RegLoadAppKey($hiveFile, [ref]$created, 0xF003F, 0, 0)
  Assert-Test ($rc -eq 0) ("FIXTURE_HIVE_CREATE_FAILED: " + $rc)
  [Microsoft.Win32.RegistryKey]::FromHandle($created).Dispose()
  $sid = 'S-1-5-21-1-2-3-1997'
  $script:FleetHiveCopyReads = @{ }
  function Get-FleetProfileDirectory([string]$sid) { $hiveProfile }
  function Assert-FleetLocalPath {}
  function Get-FleetPathItem { @{ fixture = $true } }
  $hold = [IO.File]::Open($hiveFile, 'Open', 'Read', 'Read')
  $probed = $null
  $premiseRc = [Whimwren.FleetHive]::RegLoadAppKey($hiveFile, [ref]$probed, 0x20019, 0, 0)
  if ($premiseRc -eq 0) { [Microsoft.Win32.RegistryKey]::FromHandle($probed).Dispose() }
  $script:nolxssActionReached = $false
  $result = $null
  if ($premiseRc -ne 0) {
    try { $result = Invoke-FleetWslRegistry $sid { $script:nolxssActionReached = $true; 'reached' } }
    finally { $hold.Dispose() }
  } else {
    $hold.Dispose()
    $realLoad = ${function:Invoke-FleetRegLoadAppKey}
    function Invoke-FleetRegLoadAppKey([string]$hive, [int]$desired) {
      if ($hive -ceq $hiveFile) { return @{ rc = 1009; handle = $null } }
      return & $realLoad $hive $desired
    }
    $result = Invoke-FleetWslRegistry $sid { $script:nolxssActionReached = $true; 'reached' }
  }
  Assert-Test (-not $script:nolxssActionReached -and $null -eq $result) 'HIVE_COPY_NOLXSS_ACTION_REACHED'
  $copyReads = $script:FleetHiveCopyReads[$sid]
  Assert-Test ($null -ne $copyReads) 'HIVE_COPY_NOLXSS_EVIDENCE_MISSING'
  Assert-Test ($null -ne $copyReads -and $copyReads.copyRc -eq 0) 'HIVE_COPY_NOLXSS_COPY_FAILED'
  Assert-Test ($null -ne $copyReads -and [bool]$copyReads.copySucceeded) 'HIVE_COPY_NOLXSS_SUCCESS_NOT_MARKED'
  Assert-Test ($null -ne $copyReads -and -not [IO.Directory]::Exists([string]$copyReads.copyDirectory)) 'HIVE_COPY_NOLXSS_DIRECTORY_LEFT'
}

# d81efffe review-fix: a copy step that throws must leave no protected directory behind in %TEMP%: the cleanup
# runs in the catch and the exception still travels. The load seam keeps the original load failing so the copy
# path is reached without depending on which sharing the platform enforces.
& {
  $hiveProfile = Join-Path $Work 'fixture-copy-hive-throw'
  [void][IO.Directory]::CreateDirectory($hiveProfile)
  $hiveFile = Join-Path $hiveProfile 'NTUSER.DAT'
  Initialize-FleetHiveLoader
  $created = $null
  $rc = [Whimwren.FleetHive]::RegLoadAppKey($hiveFile, [ref]$created, 0xF003F, 0, 0)
  Assert-Test ($rc -eq 0) ("FIXTURE_HIVE_CREATE_FAILED: " + $rc)
  [Microsoft.Win32.RegistryKey]::FromHandle($created).Dispose()
  $sid = 'S-1-5-21-1-2-3-1996'
  function Get-FleetProfileDirectory([string]$sid) { $hiveProfile }
  function Assert-FleetLocalPath {}
  function Get-FleetPathItem { @{ fixture = $true } }
  $tempBefore = @([IO.Directory]::GetDirectories([IO.Path]::GetTempPath(), 'whimwren-hive-*')).Count
  $hold = [IO.File]::Open($hiveFile, 'Open', 'Read', 'Read')
  $probed = $null
  $premiseRc = [Whimwren.FleetHive]::RegLoadAppKey($hiveFile, [ref]$probed, 0x20019, 0, 0)
  if ($premiseRc -eq 0) { [Microsoft.Win32.RegistryKey]::FromHandle($probed).Dispose() }
  if ($premiseRc -ne 0) {
    $realCopy = ${function:Copy-FleetHiveForRead}
    function Copy-FleetHiveForRead([string]$profile, [string]$copyDirectory, $evidence) { throw 'FIXTURE_COPY_THROW' }
    $thrown = $null
    try {
      try { $null = Invoke-FleetWslRegistry $sid { param($lxss) 'reached' } }
      finally { $hold.Dispose() }
    } catch { $thrown = $_.Exception.Message }
    ${function:Copy-FleetHiveForRead} = $realCopy
  } else {
    $hold.Dispose()
    $realLoad = ${function:Invoke-FleetRegLoadAppKey}
    $realCopy = ${function:Copy-FleetHiveForRead}
    function Invoke-FleetRegLoadAppKey([string]$hive, [int]$desired) {
      if ($hive -ceq $hiveFile) { return @{ rc = 1009; handle = $null } }
      return & $realLoad $hive $desired
    }
    function Copy-FleetHiveForRead([string]$profile, [string]$copyDirectory, $evidence) { throw 'FIXTURE_COPY_THROW' }
    $thrown = $null
    try { $null = Invoke-FleetWslRegistry $sid { param($lxss) 'reached' } }
    catch { $thrown = $_.Exception.Message }
    ${function:Copy-FleetHiveForRead} = $realCopy
  }
  Assert-Test ($thrown -ceq 'FIXTURE_COPY_THROW') ('HIVE_COPY_THROW_NOT_PROPAGATED: ' + $thrown)
  Assert-Test (@([IO.Directory]::GetDirectories([IO.Path]::GetTempPath(), 'whimwren-hive-*')).Count -eq $tempBefore) 'HIVE_COPY_THROW_DIRECTORY_LEFT'
}

# d81efffe review-fix: the hivelist evidence is never empty just because hivelist values start with \Device\...
# while $hive starts with a drive letter. This machine's hivelist carries neither the SYSTEM hive nor the test
# account's own hive, and RegLoadAppKey loads never register there, so the fixture takes one real \Device\...
# entry out of the hivelist, hands the evidence function a drive-lettered path with the same tail (the file need
# not exist: the match is a string match), and requires the entry back. Before the fix the drive-lettered
# EndsWith never matches a \Device\ value; the account running the test does not matter.
& {
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\hivelist')
  if ($null -eq $key) { throw 'HIVELIST_KEY_MISSING' }
  $target = $null
  try {
    foreach ($name in $key.GetValueNames()) {
      $value = $key.GetValue($name) -as [string]
      if ($value -cmatch '^(?:\\Device\\[^\\]+)(\\.+)$') { $target = @{ value = $value; hive = 'C:' + $Matches[1] }; break }
    }
  } finally { $key.Dispose() }
  if ($null -eq $target) { throw 'HIVELIST_NO_DEVICE_ENTRY' }
  $evidence = Get-FleetHiveLoadEvidence 'S-1-5-18' $target.hive
  $entries = @($evidence.hivelist)
  Assert-Test ($entries.Count -ge 1) 'HIVELIST_EMPTY'
  Assert-Test (@($entries | Where-Object { $_.file -ceq $target.value }).Count -eq 1) 'HIVELIST_ENTRY_UNEXPECTED'
}

# d81efffe review-fix: the diagnostic projection must not drop hiveCopyReads or the evidence fields inside it:
# the verdict projection runs through ConvertTo-FleetDebugDiagnostic, whose whitelist applies at every level.
& {
  $diagnosticInput = @{ status = 'X'; hiveCopyReads = @(@{ originalRc = 32; retryRc = 32; copyRc = 0; shareRead = @(@{ name = 'NTUSER.DAT'; ok = $true }) }) }
  $projected = ConvertTo-FleetDebugDiagnostic $diagnosticInput
  $projectedReads = @($projected.hiveCopyReads)
  Assert-Test ($projectedReads.Count -eq 1) 'DIAGNOSTIC_HIVE_COPY_DROPPED'
  Assert-Test ($projectedReads.Count -eq 1 -and $projectedReads[0].originalRc -eq 32) 'DIAGNOSTIC_HIVE_COPY_ORIGINAL_RC_DROPPED'
  Assert-Test ($projectedReads.Count -eq 1 -and $projectedReads[0].copyRc -eq 0) 'DIAGNOSTIC_HIVE_COPY_RC_DROPPED'
}

# d81efffe (companion hive 1009): the regf/LOG evidence readings on a real, cleanly closed fixture hive.
& {
  $cleanProfile = Join-Path $Work 'fixture-offline\clean-profile'
  $cleanFile = Join-Path $cleanProfile 'NTUSER.DAT'
  Initialize-FleetHiveLoader
  [void][IO.Directory]::CreateDirectory($cleanProfile)
  $created = $null
  $rc = [Whimwren.FleetHive]::RegLoadAppKey($cleanFile, [ref]$created, 0xF003F, 0, 0)
  Assert-Test ($rc -eq 0) ("FIXTURE_HIVE_CREATE_FAILED: " + $rc)
  [Microsoft.Win32.RegistryKey]::FromHandle($created).Dispose()
  $evidence = Get-FleetHiveLoadEvidence 'S-1-5-21-1-2-3-1995' $cleanFile
  Assert-Test ($evidence.Contains('regf')) 'HIVE_REGF_EVIDENCE_MISSING'
  $regf = $evidence.regf
  Assert-Test ($regf.signature -ceq 'regf') ('HIVE_REGF_SIGNATURE: ' + $regf.signature)
  Assert-Test ($null -ne $regf.primarySeq -and $null -ne $regf.secondarySeq) 'HIVE_REGF_SEQ_MISSING'
  Assert-Test ($null -ne $regf.lastWriteUtc -and $null -ne $regf.majorVersion -and $null -ne $regf.minorVersion) 'HIVE_REGF_VERSION_MISSING'
  Assert-Test ($null -ne $regf.checksumStored -and $null -ne $regf.checksumComputed) 'HIVE_REGF_CHECKSUM_MISSING'
  Assert-Test ([bool]$regf.checksumMatch) ('HIVE_REGF_CHECKSUM_MISMATCH: stored=' + $regf.checksumStored + ' computed=' + $regf.checksumComputed)
  Assert-Test ($regf.Contains('log1') -and $regf.Contains('log2')) 'HIVE_LOG_EVIDENCE_MISSING'
  $evidenceJson = ConvertTo-FleetHiveEvidenceJson $evidence
  Assert-Test ((Protect-FleetDebugText $evidenceJson) -ceq $evidenceJson) 'HIVE_REGF_EVIDENCE_REDACTED'
}

# d81efffe (companion hive 1009, the rebuild): the one fact at the one choke point (Invoke-FleetWslRegistry: the
# original and the protected copy both refuse with 1009, the SID counts zero rows), the cleanup preflight's rebuild
# refusals reported once in full, the five-step write section through the two context seams, the resume, and the
# qualified-record release. The dirty hive is a real fixture hive with a patched header sequence, a recomputed
# checksum and an older log sequence; the probe first proves the platform itself refuses it (1009) in place and as a
# copy, so every load below is the real one unless a case says otherwise. Each case collects its own failure, so one
# run names every case that does not hold. Nothing here touches a production hive, account or profile.
& {
  $kept = @{ ciRoot = $FleetResources.ciRoot; journalRoot = $FleetResources.journalRoot; controlRoot = $FleetResources.controlRoot
    evidenceRoot = $(if ($FleetResources.Contains('evidenceRoot')) { $FleetResources['evidenceRoot'] } else { $null }) }
  $script:rbBase = Join-Path $Work 'fixture-rebuild'
  $script:rbSid = 'S-1-5-21-1-2-3-2000'
  $script:rbCaller = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $script:rbCleanDir = Join-Path $script:rbBase 'clean-template'
  $script:rbCleanFile = Join-Path $script:rbCleanDir 'NTUSER.DAT'
  $script:rbDirtyDir = Join-Path $script:rbBase 'dirty-template'
  $script:rbGhRelative = 'AppData\Local\CluedIndependentCI\companion-gh'
  $script:rbGhFiles = [ordered]@{ 'gh\hosts.yml' = "github.com:`n    user: whimwren-fixture`n"; 'gh\config.yml' = "version: `"1`"`n"
    'home\.gitconfig' = "[user]`n`tname = whimwren-fixture`n" }
  $script:rbGhOriginal = @{}
  $script:rbFailures = [Collections.Generic.List[string]]::new()
  $script:rbCalls = [Collections.Generic.List[string]]::new()
  $script:rbVerbCalls = [Collections.Generic.List[string]]::new()
  $script:rbCheckCalls = [Collections.Generic.List[string]]::new()
  $script:rbProfileList = $null
  $script:rbOriginalRc = $null
  $script:rbOriginalPrefix = $null
  $script:rbHiveLoaded = $false
  $script:rbActionReached = $false
  $script:rbVerbMode = 'rebuild'
  $script:rbGoodAccount = @{ comment = 'Whimwren CI resident companion (ADR 0023) fixture'; administrator = $false; local = $true; caller = $false }
  $script:rbAccount = $script:rbGoodAccount
  $script:rbDenied = $null
  $script:rbCaseMode = $null
  Initialize-FleetHiveLoader
  foreach ($dir in @($script:rbCleanDir, $script:rbDirtyDir)) { [void][IO.Directory]::CreateDirectory($dir) }
  $created = $null
  $rc = [Whimwren.FleetHive]::RegLoadAppKey($script:rbCleanFile, [ref]$created, 0xF003F, 0, 0)
  Assert-Test ($rc -eq 0) ("REBUILD_FIXTURE_HIVE_CREATE_FAILED: " + $rc)
  [Microsoft.Win32.RegistryKey]::FromHandle($created).Dispose()
  # The dirty shape: patched primary sequence (the two sequence numbers differ), recomputed base block checksum, log
  # base sequence older than the header.
  $dirtyHive = Join-Path $script:rbDirtyDir 'NTUSER.DAT'
  [IO.File]::Copy($script:rbCleanFile, $dirtyHive)
  $bytes = [IO.File]::ReadAllBytes($dirtyHive)
  $primary = [BitConverter]::ToUInt32($bytes, 4)
  $secondary = [BitConverter]::ToUInt32($bytes, 8)
  $patched = $primary
  while ($patched -eq $secondary) { $patched++ }
  [Array]::Copy([BitConverter]::GetBytes($patched), 0, $bytes, 4, 4)
  $computed = [int64]0
  for ($i = 0; $i -lt 127; $i++) { $computed = $computed -bxor [BitConverter]::ToUInt32($bytes, $i * 4) }
  if ($computed -eq 4294967295) { $computed = 4294967294 } elseif ($computed -eq 0) { $computed = 1 }
  [Array]::Copy([BitConverter]::GetBytes([uint32]$computed), 0, $bytes, 508, 4)
  [IO.File]::WriteAllBytes($dirtyHive, $bytes)
  $cleanLog = Join-Path $script:rbCleanDir 'NTUSER.DAT.LOG1'
  if ([IO.File]::Exists($cleanLog) -and ([IO.FileInfo]::new($cleanLog)).Length -ge 512) { $logBytes = [IO.File]::ReadAllBytes($cleanLog) }
  else {
    $logBytes = New-Object byte[] 4096
    [Array]::Copy([Text.Encoding]::ASCII.GetBytes('regf'), 0, $logBytes, 0, 4)
  }
  [Array]::Copy([BitConverter]::GetBytes([uint32]1), 0, $logBytes, 4, 4)
  [IO.File]::WriteAllBytes((Join-Path $script:rbDirtyDir 'NTUSER.DAT.LOG1'), $logBytes)
  [IO.File]::WriteAllBytes((Join-Path $script:rbDirtyDir 'NTUSER.DAT.LOG2'), (New-Object byte[] 0))
  # The fixture's own proof: the platform refuses the patched hive in place (read-only, as the first read) and as a
  # byte-identical copy loaded writable (as the protected-copy fallback loads it): 1009 both times.
  foreach ($probe in @(@('probe-original', 0x20019), @('probe-copy', 0xF003F))) {
    $probeDir = Join-Path $script:rbBase $probe[0]
    [void][IO.Directory]::CreateDirectory($probeDir)
    foreach ($name in @('NTUSER.DAT', 'NTUSER.DAT.LOG1', 'NTUSER.DAT.LOG2')) { [IO.File]::Copy((Join-Path $script:rbDirtyDir $name), (Join-Path $probeDir $name)) }
    $probeHandle = $null
    $probeRc = [Whimwren.FleetHive]::RegLoadAppKey((Join-Path $probeDir 'NTUSER.DAT'), [ref]$probeHandle, $probe[1], 0, 0)
    if ($probeRc -eq 0) { [Microsoft.Win32.RegistryKey]::FromHandle($probeHandle).Dispose() }
    Assert-Test ($probeRc -eq 1009) ('REBUILD_PROBE_NOT_1009(' + $probe[0] + '): ' + $probeRc)
  }

  function Get-RbSha([string]$file) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { -join ($hash.ComputeHash([IO.File]::ReadAllBytes($file)) | ForEach-Object { $_.ToString('x2') }) } finally { $hash.Dispose() }
  }
  # A companion profile: the dirty or the clean hive, and a companion-gh folder with plain fixture files.
  function New-RbProfile([string]$name, [string]$kind) {
    $profileDir = Join-Path $script:rbBase $name
    [void][IO.Directory]::CreateDirectory($profileDir)
    if ($kind -ceq 'dirty') {
      foreach ($file in @('NTUSER.DAT', 'NTUSER.DAT.LOG1', 'NTUSER.DAT.LOG2')) { [IO.File]::Copy((Join-Path $script:rbDirtyDir $file), (Join-Path $profileDir $file)) }
    } else { [IO.File]::Copy($script:rbCleanFile, (Join-Path $profileDir 'NTUSER.DAT')) }
    $gh = Join-Path $profileDir $script:rbGhRelative
    foreach ($relative in @($script:rbGhFiles.Keys)) {
      $file = Join-Path $gh $relative
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $file))
      [IO.File]::WriteAllText($file, $script:rbGhFiles[$relative])
      $script:rbGhOriginal[$relative] = Get-RbSha $file
    }
    $script:rbProfileList = $profileDir
    $profileDir
  }
  # What the registrar verb leaves behind: a fresh profile at the same path with a clean hive and no companion-gh.
  function Reset-RbProfile([string]$profileDir) {
    if ([IO.Directory]::Exists($profileDir)) { [IO.Directory]::Delete($profileDir, $true) }
    [void][IO.Directory]::CreateDirectory($profileDir)
    [IO.File]::Copy($script:rbCleanFile, (Join-Path $profileDir 'NTUSER.DAT'))
  }
  function Reset-RbCase {
    $script:rbCalls.Clear(); $script:rbVerbCalls.Clear(); $script:rbCheckCalls.Clear()
    $script:rbAccount = $script:rbGoodAccount
    $script:rbHiveLoaded = $false
    $script:rbOriginalRc = $null
    $script:rbOriginalPrefix = $null
    $script:rbVerbMode = 'rebuild'
    $script:FleetHiveUnloadable = @{}
    $script:FleetHiveCopyReads = @{}
  }
  function New-RbContext {
    @{ operationId = [Guid]::NewGuid().ToString('N'); rebuildCompanionProfile = $script:rbVerbSeam; checkCompanionGhOffline = $script:rbCheckSeam }
  }
  function Invoke-RbCleanup($context) {
    try { Invoke-FleetCleanup $context; $null } catch { $_.Exception }
  }
  function Get-RbCode($failure) {
    if ($null -eq $failure) { return 'no-failure' }
    if ($failure.Data.Contains('StageFailureCode')) { return [string]$failure.Data['StageFailureCode'] }
    $failure.Message
  }
  function Test-RbCase([string]$name, [scriptblock]$body) {
    Reset-RbCase
    try { & $body } catch { $script:rbFailures.Add($name + ': ' + $_.Exception.Message) }
  }
  function Get-RbCarry($context) { Join-Path $FleetResources.journalRoot ('connection-' + $context.operationId + '\companion-profile') }
  function Assert-RbGhRestored([string]$profileDir, [string]$label) {
    $gh = Join-Path $profileDir $script:rbGhRelative
    foreach ($relative in @($script:rbGhFiles.Keys)) {
      $file = Join-Path $gh $relative
      Assert-Test ([IO.File]::Exists($file) -and (Get-RbSha $file) -ceq $script:rbGhOriginal[$relative]) ($label + '_GH_NOT_RESTORED: ' + $relative)
    }
    $acl = [IO.Directory]::GetAccessControl($gh)
    $holders = @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value })
    Assert-Test ($acl.AreAccessRulesProtected -and $holders -ccontains $script:rbSid -and $holders -ccontains 'S-1-5-18' -and $holders -ccontains 'S-1-5-32-544') ($label + '_GH_ACL: ' + ($holders -join ','))
  }

  # The seams the bootstrap wires to the registrar's rebuild-profile verb and to companion-gh-login -Check -Offline.
  $script:rbVerbSeam = {
    param($name, $expected)
    $script:rbVerbCalls.Add($name + '|' + $expected)
    if ($script:rbVerbMode -ceq 'path-changed-answer') { return @{ exit = 1; code = 'COMPANION_PROFILE_REBUILD_PATH_CHANGED' } }
    if ($script:rbVerbMode -ceq 'cut') {
      [IO.Directory]::Delete($expected, $true)
      $script:rbProfileList = $null
      throw 'FIXTURE_CUT_BETWEEN_DELETE_AND_CREATE'
    }
    Reset-RbProfile $expected
    $script:rbProfileList = $(if ($script:rbVerbMode -ceq 'path-moved') { $expected + '.WHIMWRENFIXTURE' } else { $expected })
    @{ exit = 0; code = 'PROFILE_REBUILT' }
  }
  $script:rbCheckSeam = {
    param($profileDir, $owner)
    $script:rbCheckCalls.Add($profileDir + '|' + $owner)
    $gh = Join-Path $profileDir $script:rbGhRelative
    $bad = @(foreach ($relative in @($script:rbGhFiles.Keys)) {
      $file = Join-Path $gh $relative
      if (-not [IO.File]::Exists($file) -or (Get-RbSha $file) -cne $script:rbGhOriginal[$relative]) { $relative }
    })
    if ($bad.Count) { @{ exit = 1; status = 'COMPANION_GH_LOGIN_NOT_READY:' + ($bad -join ',') } } else { @{ exit = 0; status = 'COMPANION_GH_LOGIN_READY' } }
  }

  # Stand-ins: the machine around the companion (accounts, tasks, services, the journal ACL a non-elevated test
  # cannot set). The hive loads, the hive readers, the scan and the carriage stay the real code.
  $script:rbRealLoad = ${function:Invoke-FleetRegLoadAppKey}
  $script:rbRealRows = ${function:Get-FleetWslRegistryRows}
  $script:rbRealLoaded = ${function:Test-FleetHiveLoaded}
  function Invoke-FleetRegLoadAppKey([string]$hive, [int]$desired) {
    if ($script:rbOriginalRc -and $hive.StartsWith($script:rbOriginalPrefix, [StringComparison]::OrdinalIgnoreCase)) { return @{ rc = $script:rbOriginalRc; handle = $null } }
    & $script:rbRealLoad $hive $desired
  }
  function Get-FleetProfileDirectory([string]$s) { if ($s -ceq $script:rbSid) { $script:rbProfileList } }
  function Get-FleetWslRegistryRows([string]$s) { if ($s -ceq $script:rbSid) { & $script:rbRealRows $s } }
  function Test-FleetHiveLoaded([string]$s, [string]$p) { if ($script:rbHiveLoaded) { return $true }; & $script:rbRealLoaded $s $p }
  function Get-FleetCompanionAccountFacts([string]$s) { $script:rbAccount }
  function Get-FleetCompanionGhSddl([string]$s) { 'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;' + $s + ')(A;OICI;FA;;;' + $script:rbCaller + ')' }
  function Assert-FleetJournalRoot([string]$root) { [void][IO.Directory]::CreateDirectory($root) }
  function Get-LocalUser { @{ Name = $FleetResources.account; SID = @{ Value = $script:rbSid } } }
  function Get-FleetServices { @() }
  function Get-FleetTasks { @() }
  function Get-FleetFirewallRules { @() }
  function Get-FleetProductPaths { @() }
  function Save-FleetConnectionCarriers($context) { $c = Get-FleetCarryDirectory $context; [void][IO.Directory]::CreateDirectory($c); $c }
  function Stop-FleetWindowsWriters { $script:rbCalls.Add('stop-writers') }
  function Clear-FleetWslScratchTasks([string]$o) { }
  function Remove-FleetWslProducts($rows, [string]$o, [scriptblock]$t) { $script:rbCalls.Add('wsl-products:' + @($rows).Count) }
  function Remove-FleetWindowsRegistrations { $script:rbCalls.Add('registrations') }
  function Remove-FleetResidentRootAce { }
  function Remove-FleetProductPaths { $script:rbCalls.Add('product-paths') }
  function Remove-FleetWslDisk([string]$path, [scriptblock]$OnBusy) { $script:rbCalls.Add('disk:' + $path); [IO.File]::Delete($path) }
  function Write-FleetLifecycleProgress([string]$stage, [string]$event, [string]$step = '') { $script:rbCalls.Add($event + ':' + $step) }
  $FleetResources.ciRoot = Join-Path $Work 'rb-ci'
  $FleetResources.journalRoot = Join-Path $Work 'rb-journal'
  $FleetResources.controlRoot = Join-Path $Work 'rb-control'
  $FleetResources['evidenceRoot'] = Join-Path $Work 'rb-evidence'
  [void][IO.Directory]::CreateDirectory((Join-Path $FleetResources.ciRoot 'secrets'))
  try {
    # R1 (the one fact): the real loads of the dirty hive refuse in place, on retry and as the protected copy: the
    # read path records the fact for the SID and returns zero rows; it never throws, never records a copy read, and
    # the action never runs.
    Test-RbCase 'R1' {
      $profileDir = New-RbProfile 'r1-profile' 'dirty'
      $script:rbActionReached = $false
      $result = Invoke-FleetWslRegistry $script:rbSid { $script:rbActionReached = $true; 'rows' }
      Assert-Test ($null -eq $result) ('REBUILD_CHOKEPOINT_RESULT: ' + $result)
      Assert-Test (-not $script:rbActionReached) 'REBUILD_CHOKEPOINT_ACTION_REACHED'
      Assert-Test ($null -ne $script:FleetHiveUnloadable -and $script:FleetHiveUnloadable.ContainsKey($script:rbSid)) 'REBUILD_UNLOADABLE_FACT_MISSING'
      $fact = $script:FleetHiveUnloadable[$script:rbSid]
      Assert-Test ((Get-Key $fact 'sid') -ceq $script:rbSid -and (Get-Key $fact 'profileDirectory') -ceq $profileDir) 'REBUILD_UNLOADABLE_FACT_FIELDS'
      $evidence = Get-Key $fact 'evidence'
      Assert-Test ((Get-Key $evidence 'originalRc') -eq 1009 -and (Get-Key $evidence 'retryRc') -eq 1009 -and (Get-Key $evidence 'copyRc') -eq 1009) ('REBUILD_UNLOADABLE_RCS: ' + (ConvertTo-FleetHiveEvidenceJson $evidence))
      Assert-Test ((Get-Key $evidence 'refusalClass') -ceq 'dirty-header-stale-log') ('REBUILD_UNLOADABLE_CLASS: ' + (Get-Key $evidence 'refusalClass'))
      Assert-Test ($null -eq $script:FleetHiveCopyReads[$script:rbSid]) 'REBUILD_UNLOADABLE_SET_COPY_READS'
    }
    # R2: the other two package readers over the same hive: the inventory counts zero rows and the cleanup path
    # check finds no registration in the way; neither throws.
    Test-RbCase 'R2' {
      $null = New-RbProfile 'r2-profile' 'dirty'
      $rows = @(Get-FleetWslInventory $script:rbSid $script:rbProfileList)
      Assert-Test ($rows.Count -eq 0) ('REBUILD_INVENTORY_ROWS: ' + $rows.Count)
      Assert-FleetWslCleanupPath (Join-Path $Work 'rb-disk') $script:rbSid @()
      Assert-Test ($script:FleetHiveUnloadable.ContainsKey($script:rbSid)) 'REBUILD_INVENTORY_FACT_MISSING'
    }
    # R3a: the profile vhdx scan is recursive and complete on a readable tree; a missing root is complete and empty.
    Test-RbCase 'R3a' {
      $nested = Join-Path $script:rbBase 'r3-nested'
      $nestedVhdx = Join-Path $nested 'deep\deeper\ext4.vhdx'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $nestedVhdx))
      [IO.File]::WriteAllText($nestedVhdx, 'fixture-only')
      $scan = Get-FleetProfileVhdxScan $nested
      Assert-Test ([bool]$scan.complete) 'REBUILD_SCAN_INCOMPLETE_ON_CLEAN_DIR'
      Assert-Test (@($scan.paths) -ccontains $nestedVhdx) ('REBUILD_SCAN_VHDX_MISSED: ' + (@($scan.paths) -join ','))
      $absent = Get-FleetProfileVhdxScan (Join-Path $script:rbBase 'r3-absent')
      Assert-Test ([bool]$absent.complete -and @($absent.paths).Count -eq 0) 'REBUILD_SCAN_ABSENT_ROOT'
    }
    # R3b: the preflight refusal list names every item in one answer, the two missing seams included.
    Test-RbCase 'R3b' {
      $profileDir = New-RbProfile 'r3b-profile' 'dirty'
      $vhdx = Join-Path $profileDir 'Disks\ext4.vhdx'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $vhdx))
      [IO.File]::WriteAllText($vhdx, 'fixture-only')
      $script:rbAccount = @{ comment = 'not the prepare comment'; administrator = $true; local = $true; caller = $false }
      $script:rbHiveLoaded = $true
      function Get-FleetProfileVhdxScan([string]$p) { @{ complete = $false; paths = @($vhdx) } }
      function Test-FleetCompanionGhCarriage([string]$gh) { $false }
      $items = @(Get-FleetCompanionProfileRebuildRefusals @{} $script:rbSid $profileDir $null)
      $expected = @('REBUILD_SEAM_MISSING:rebuildCompanionProfile', 'REBUILD_SEAM_MISSING:checkCompanionGhOffline', 'ACCOUNT_NOT_MADE_BY_PREPARE',
        'COMPANION_ACCOUNT_IS_ADMINISTRATOR', 'HIVE_STILL_LOADED', 'PROFILE_SCAN_INCOMPLETE', ('VHDX_IN_PROFILE:' + $vhdx), 'COMPANION_GH_NOT_CARRIABLE')
      Assert-Test (($items -join '|') -ceq ($expected -join '|')) ('REBUILD_REFUSAL_ITEMS: ' + ($items -join '|'))
    }
    # R3c: a stale WSL swap.vhdx (name swap.vhdx, GUID parent, <profile>\AppData\Local\Temp grandparent) is not a
    # refusal: free to open it is recorded for the evidence and carries no VHDX item; held open it refuses with the
    # new code VHDX_IN_USE; any other vhdx shape still refuses VHDX_IN_PROFILE; the GUID directory name is matched
    # ignoring case (the field's are upper case).
    Test-RbCase 'R3c' {
      # 1: stale residue, free: no VHDX item at all, the path recorded in the context.
      $profileDir = New-RbProfile 'r3c-stale' 'dirty'
      $staleDir = Join-Path $profileDir ('AppData\Local\Temp\' + [Guid]::NewGuid().ToString('D'))
      [void][IO.Directory]::CreateDirectory($staleDir)
      $staleVhdx = Join-Path $staleDir 'swap.vhdx'
      [IO.File]::WriteAllText($staleVhdx, 'fixture-only')
      $context = @{}
      $items = @(Get-FleetCompanionProfileRebuildRefusals $context $script:rbSid $profileDir $null)
      $vhdxItems = @($items | Where-Object { $_ -imatch '\AVHDX_' })
      Assert-Test ($vhdxItems.Count -eq 0) ('R3C_STALE_REFUSED: ' + ($items -join '|'))
      Assert-Test (@($context['staleSwapVhdx']) -ccontains $staleVhdx) ('R3C_STALE_NOT_RECORDED: ' + ($context['staleSwapVhdx'] -join '|'))
      # 2: the same shape held open exclusively: the new code, never VHDX_IN_PROFILE, never recorded as stale.
      $profileDir2 = New-RbProfile 'r3c-inuse' 'dirty'
      $heldDir = Join-Path $profileDir2 ('AppData\Local\Temp\' + [Guid]::NewGuid().ToString('D'))
      [void][IO.Directory]::CreateDirectory($heldDir)
      $heldVhdx = Join-Path $heldDir 'swap.vhdx'
      [IO.File]::WriteAllText($heldVhdx, 'fixture-only')
      $held = [IO.File]::Open($heldVhdx, 'Open', 'ReadWrite', 'None')
      try {
        $context2 = @{}
        $items2 = @(Get-FleetCompanionProfileRebuildRefusals $context2 $script:rbSid $profileDir2 $null)
        Assert-Test ($items2 -ccontains ('VHDX_IN_USE:' + $heldVhdx)) ('R3C_IN_USE_CODE_MISSING: ' + ($items2 -join '|'))
        Assert-Test (-not @($items2 | Where-Object { $_ -imatch '\AVHDX_IN_PROFILE:' })) ('R3C_IN_USE_AS_PROFILE: ' + ($items2 -join '|'))
        Assert-Test ($null -eq $context2['staleSwapVhdx']) 'R3C_IN_USE_RECORDED_AS_STALE'
      } finally { $held.Dispose() }
      # 3: a swap.vhdx under a non-GUID directory is no stale residue: VHDX_IN_PROFILE as before.
      $profileDir3 = New-RbProfile 'r3c-nonguid' 'dirty'
      $plainDir = Join-Path $profileDir3 'AppData\Local\Temp\not-a-guid'
      [void][IO.Directory]::CreateDirectory($plainDir)
      $plainVhdx = Join-Path $plainDir 'swap.vhdx'
      [IO.File]::WriteAllText($plainVhdx, 'fixture-only')
      $context3 = @{}
      $items3 = @(Get-FleetCompanionProfileRebuildRefusals $context3 $script:rbSid $profileDir3 $null)
      Assert-Test ($items3 -ccontains ('VHDX_IN_PROFILE:' + $plainVhdx)) ('R3C_NON_GUID_NOT_REFUSED: ' + ($items3 -join '|'))
      Assert-Test ($null -eq $context3['staleSwapVhdx']) 'R3C_NON_GUID_RECORDED_AS_STALE'
      # 4: an upper-case GUID directory (the field's shape): the shape match ignores case, still stale, not a refusal.
      $profileDir4 = New-RbProfile 'r3c-upper' 'dirty'
      $upperDir = Join-Path $profileDir4 ('AppData\Local\Temp\' + [Guid]::NewGuid().ToString('D').ToUpperInvariant())
      [void][IO.Directory]::CreateDirectory($upperDir)
      $upperVhdx = Join-Path $upperDir 'swap.vhdx'
      [IO.File]::WriteAllText($upperVhdx, 'fixture-only')
      $context4 = @{}
      $items4 = @(Get-FleetCompanionProfileRebuildRefusals $context4 $script:rbSid $profileDir4 $null)
      $vhdxItems4 = @($items4 | Where-Object { $_ -imatch '\AVHDX_' })
      Assert-Test ($vhdxItems4.Count -eq 0) ('R3C_UPPER_REFUSED: ' + ($items4 -join '|'))
      Assert-Test (@($context4['staleSwapVhdx']) -ccontains $upperVhdx) ('R3C_UPPER_NOT_RECORDED: ' + ($context4['staleSwapVhdx'] -join '|'))
      # 5: the same shape but read-only and free: the probe opens for reading alone, so no VHDX item at all
      # (never VHDX_IN_USE on the read-only attribute) and the path recorded as stale.
      $profileDir5 = New-RbProfile 'r3c-readonly' 'dirty'
      $readOnlyDir = Join-Path $profileDir5 ('AppData\Local\Temp\' + [Guid]::NewGuid().ToString('D'))
      [void][IO.Directory]::CreateDirectory($readOnlyDir)
      $readOnlyVhdx = Join-Path $readOnlyDir 'swap.vhdx'
      [IO.File]::WriteAllText($readOnlyVhdx, 'fixture-only')
      [IO.File]::SetAttributes($readOnlyVhdx, [IO.FileAttributes]::ReadOnly)
      try {
        $context5 = @{}
        $items5 = @(Get-FleetCompanionProfileRebuildRefusals $context5 $script:rbSid $profileDir5 $null)
        $vhdxItems5 = @($items5 | Where-Object { $_ -imatch '\AVHDX_' })
        Assert-Test ($vhdxItems5.Count -eq 0) ('R3C_READONLY_REFUSED: ' + ($items5 -join '|'))
        Assert-Test (@($context5['staleSwapVhdx']) -ccontains $readOnlyVhdx) ('R3C_READONLY_NOT_RECORDED: ' + ($context5['staleSwapVhdx'] -join '|'))
      } finally { [IO.File]::SetAttributes($readOnlyVhdx, [IO.FileAttributes]::Normal) }
    }
    # 1 (main path): the fact is recorded, the preflight passes, the write section runs between stop-writers and
    # wsl: the evidence copies (three files, sha256 equal to the originals), companion-gh carried, the verb called
    # once with the account and the profile path, companion-gh back byte for byte with its ACL, the offline check
    # READY, the carried copy gone.
    Test-RbCase 'case1-main' {
      $profileDir = New-RbProfile 'c1-profile' 'dirty'
      $originals = @{}
      foreach ($name in @('NTUSER.DAT', 'NTUSER.DAT.LOG1', 'NTUSER.DAT.LOG2')) { $originals[$name] = Get-RbSha (Join-Path $profileDir $name) }
      $context = New-RbContext
      $facts = Get-FleetInventory
      Assert-Test ($facts.complete) ('CASE1_INVENTORY_INCOMPLETE: ' + (@($facts.unknown) -join ','))
      Assert-Test ($null -ne (Get-Key $facts 'companionHiveUnloadable')) 'CASE1_FACT_NOT_IN_INVENTORY'
      $failure = Invoke-RbCleanup $context
      Assert-Test ($null -eq $failure) ('CASE1_CLEANUP_FAILED: ' + (Get-RbCode $failure))
      Assert-Test (($script:rbVerbCalls -join ';') -ceq ($FleetResources.account + '|' + $profileDir)) ('CASE1_VERB_CALLS: ' + ($script:rbVerbCalls -join ';'))
      $evidenceDir = Join-Path $FleetResources['evidenceRoot'] ('companion-hive-' + $context.operationId)
      foreach ($name in @($originals.Keys)) {
        $copy = Join-Path $evidenceDir $name
        Assert-Test ([IO.File]::Exists($copy) -and (Get-RbSha $copy) -ceq $originals[$name]) ('CASE1_EVIDENCE_COPY: ' + $name)
      }
      $record = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText((Join-Path $evidenceDir 'evidence.json')))
      Assert-Test ((Get-Key $record 'sid') -ceq $script:rbSid -and (Get-Key $record 'profileDirectory') -ceq $profileDir) 'CASE1_EVIDENCE_RECORD'
      $staleRecorded = @(Get-Key $record 'staleSwapVhdx')
      Assert-Test ($staleRecorded.Count -eq 0) ('CASE1_EVIDENCE_STALE_SWAP: ' + ($staleRecorded -join '|'))
      Assert-RbGhRestored $profileDir 'CASE1'
      Assert-Test ($script:rbCheckCalls.Count -eq 1) ('CASE1_CHECK_CALLS: ' + $script:rbCheckCalls.Count)
      Assert-Test (-not [IO.Directory]::Exists((Get-RbCarry $context))) 'CASE1_CARRY_LEFT'
      $order = @($script:rbCalls)
      $rebuildAt = [Array]::IndexOf($order, 'step-start:companion-profile')
      Assert-Test ($rebuildAt -gt [Array]::IndexOf($order, 'stop-writers') -and $rebuildAt -lt [Array]::IndexOf($order, 'step-start:wsl') -and
        $order -ccontains 'wsl-products:0' -and $order -ccontains 'product-paths') ('CASE1_STEP_ORDER: ' + ($order -join ','))
    }
    # 2 (every refusal at once, nothing stopped): no prepare comment, a vhdx deep in the profile, a directory the scan
    # cannot list (a real access denial), the hive loaded elsewhere.
    Test-RbCase 'case2-refusals' {
      $profileDir = New-RbProfile 'c2-profile' 'dirty'
      $vhdx = Join-Path $profileDir 'nested\deep\disk.vhdx'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $vhdx))
      [IO.File]::WriteAllText($vhdx, 'fixture-only')
      $locked = Join-Path $profileDir 'locked'
      [void][IO.Directory]::CreateDirectory((Join-Path $locked 'inner'))
      $acl = [IO.Directory]::GetAccessControl($locked)
      $deny = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($script:rbCaller),
        [Security.AccessControl.FileSystemRights]::ListDirectory, [Security.AccessControl.AccessControlType]::Deny)
      $acl.AddAccessRule($deny)
      [IO.Directory]::SetAccessControl($locked, $acl)
      $script:rbDenied = @{ path = $locked; rule = $deny }
      $script:rbAccount = @{ comment = 'made by hand'; administrator = $false; local = $true; caller = $false }
      $script:rbHiveLoaded = $true
      $context = New-RbContext
      $failure = Invoke-RbCleanup $context
      $code = Get-RbCode $failure
      Assert-Test ($code -ceq 'COMPANION_PROFILE_REBUILD_REFUSED:ACCOUNT_NOT_MADE_BY_PREPARE,HIVE_STILL_LOADED,PROFILE_SCAN_INCOMPLETE,VHDX_IN_PROFILE') ('CASE2_CODE: ' + $code)
      Assert-Test ($failure.Message.Contains('disk.vhdx')) ('CASE2_MESSAGE_NAMES_NO_PATH: ' + $failure.Message)
      Assert-Test ($script:rbVerbCalls.Count -eq 0 -and -not ($script:rbCalls -ccontains 'stop-writers')) ('CASE2_WENT_ON: ' + ($script:rbCalls -join ','))
    }
    if ($script:rbDenied) {
      $acl = [IO.Directory]::GetAccessControl($script:rbDenied.path)
      [void]$acl.RemoveAccessRule($script:rbDenied.rule)
      [IO.Directory]::SetAccessControl($script:rbDenied.path, $acl)
      $script:rbDenied = $null
    }
    # 3 (the path changed): the verb answers COMPANION_PROFILE_REBUILD_PATH_CHANGED (exit 1), or answers rebuilt while
    # the registry names another path: the same code, nothing after it runs, the carried copy stays.
    foreach ($mode in @('path-changed-answer', 'path-moved')) {
      $script:rbCaseMode = $mode
      Test-RbCase ('case3-' + $mode) {
        $mode = $script:rbCaseMode
        $null = New-RbProfile ('c3-' + $mode) 'dirty'
        $script:rbVerbMode = $mode
        $context = New-RbContext
        $failure = Invoke-RbCleanup $context
        $code = Get-RbCode $failure
        Assert-Test ($code -ceq 'COMPANION_PROFILE_REBUILD_PATH_CHANGED') ('CASE3_CODE(' + $mode + '): ' + $code)
        Assert-Test ($script:rbVerbCalls.Count -eq 1 -and $script:rbCheckCalls.Count -eq 0 -and -not ($script:rbCalls -ccontains 'step-start:wsl')) ('CASE3_WENT_ON(' + $mode + '): ' + ($script:rbCalls -join ','))
        Assert-Test ([IO.File]::Exists((Join-Path (Get-RbCarry $context) 'rebuild.json'))) ('CASE3_CARRY_GONE(' + $mode + ')')
      }
    }
    # 3 (pinned profile): the preflight reads the install receipt; a pin of the companion's own SID that differs from the profile
    # path refuses in the preflight (one answer, nothing stopped, no rebuild.json, verb never called).
    Test-RbCase 'case3-pin-differs' {
      $profileDir = New-RbProfile 'pin-differs' 'dirty'
      $receipt = Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $receipt))
      [IO.File]::WriteAllText($receipt, ('{"node":{"ownerSid":' + (ConvertTo-Json $script:rbSid) + ',"ownerProfileDirectory":' + (ConvertTo-Json ($profileDir + '-elsewhere')) + '}}'))
      try {
        $context = New-RbContext
        $code = Get-RbCode (Invoke-RbCleanup $context)
        Assert-Test ($code -ceq 'COMPANION_PROFILE_REBUILD_REFUSED:PROFILE_PIN_DIFFERS') ('PIN_DIFFERS_CODE: ' + $code)
        Assert-Test ($script:rbVerbCalls.Count -eq 0 -and $script:rbCheckCalls.Count -eq 0) ('PIN_DIFFERS_VERB_RAN: ' + ($script:rbVerbCalls -join ';'))
        Assert-Test (-not ($script:rbCalls -ccontains 'stop-writers')) ('PIN_DIFFERS_STOPPED_WRITERS: ' + ($script:rbCalls -join ','))
        Assert-Test (-not [IO.File]::Exists((Join-Path (Get-RbCarry $context) 'rebuild.json'))) 'PIN_DIFFERS_REBUILD_JSON_LEFT'
        [Console]::Out.WriteLine('pin-differs: code=' + $code + ' verbCalls=' + $script:rbVerbCalls.Count)
      } finally { [IO.File]::Delete($receipt) }
    }
    # A receipt whose ownerSid is not the companion's is stale: no pin, the recorded path is used, nothing refused.
    Test-RbCase 'case3-pin-sid-differs' {
      $profileDir = New-RbProfile 'pin-sid-differs' 'dirty'
      $receipt = Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $receipt))
      [IO.File]::WriteAllText($receipt, ('{"node":{"ownerSid":"S-1-5-21-9-9-9-9999","ownerProfileDirectory":' + (ConvertTo-Json ($profileDir + '-elsewhere')) + '}}'))
      try {
        $context = New-RbContext
        $failure = Invoke-RbCleanup $context
        Assert-Test ($null -eq $failure) ('PIN_SID_DIFFERS_FAILED: ' + (Get-RbCode $failure))
        Assert-Test (($script:rbVerbCalls -join ';') -ceq ($FleetResources.account + '|' + $profileDir)) ('PIN_SID_DIFFERS_VERB: ' + ($script:rbVerbCalls -join ';'))
      } finally { [IO.File]::Delete($receipt) }
    }
    # A receipt that cannot be read is one more refusal in the preflight, not a throw after the writers stopped.
    Test-RbCase 'case3-pin-unreadable' {
      $null = New-RbProfile 'pin-unreadable' 'dirty'
      $receipt = Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $receipt))
      [IO.File]::WriteAllText($receipt, '{not json')
      try {
        $context = New-RbContext
        $code = Get-RbCode (Invoke-RbCleanup $context)
        Assert-Test ($code -ceq 'COMPANION_PROFILE_REBUILD_REFUSED:PROFILE_PIN_UNREADABLE') ('PIN_UNREADABLE_CODE: ' + $code)
        Assert-Test ($script:rbVerbCalls.Count -eq 0 -and -not ($script:rbCalls -ccontains 'stop-writers')) ('PIN_UNREADABLE_WENT_ON: ' + ($script:rbCalls -join ','))
      } finally { [IO.File]::Delete($receipt) }
    }
    Test-RbCase 'case3-pin-same' {
      $profileDir = New-RbProfile 'pin-same' 'dirty'
      $receipt = Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $receipt))
      [IO.File]::WriteAllText($receipt, ('{"node":{"ownerSid":' + (ConvertTo-Json $script:rbSid) + ',"ownerProfileDirectory":' + (ConvertTo-Json $profileDir) + '}}'))
      try {
        $context = New-RbContext
        $failure = Invoke-RbCleanup $context
        Assert-Test ($null -eq $failure) ('PIN_SAME_FAILED: ' + (Get-RbCode $failure))
        Assert-Test (($script:rbVerbCalls -join ';') -ceq ($FleetResources.account + '|' + $profileDir)) ('PIN_SAME_VERB: ' + ($script:rbVerbCalls -join ';'))
        [Console]::Out.WriteLine('pin-same: failure=' + (Get-RbCode $failure) + ' verb=' + ($script:rbVerbCalls -join ';'))
      } finally { [IO.File]::Delete($receipt) }
    }
    # 4 (cut between the delete and the create): the step state says pending; the next run finds the carried record,
    # the verb creates the profile at the recorded path, companion-gh goes back and the check says READY.
    Test-RbCase 'case4-resume' {
      $profileDir = New-RbProfile 'c4-profile' 'dirty'
      $script:rbVerbMode = 'cut'
      $context = New-RbContext
      $failure = Invoke-RbCleanup $context
      Assert-Test ((Get-RbCode $failure).Contains('FIXTURE_CUT_BETWEEN_DELETE_AND_CREATE')) ('CASE4_CUT: ' + (Get-RbCode $failure))
      Assert-Test (-not [IO.Directory]::Exists($profileDir)) 'CASE4_PROFILE_NOT_DELETED'
      $state = Get-FleetStepState 'cleanup' $context
      Assert-Test ($state -ceq 'pending') ('CASE4_STATE: ' + $state + ' ' + $context['cleanupStateCause'])
      $script:rbCalls.Clear(); $script:rbVerbCalls.Clear()
      $script:rbVerbMode = 'rebuild'
      $failure = Invoke-RbCleanup $context
      Assert-Test ($null -eq $failure) ('CASE4_RESUME_FAILED: ' + (Get-RbCode $failure))
      Assert-Test (($script:rbVerbCalls -join ';') -ceq ($FleetResources.account + '|' + $profileDir)) ('CASE4_VERB_CALLS: ' + ($script:rbVerbCalls -join ';'))
      Assert-RbGhRestored $profileDir 'CASE4'
      Assert-Test ($script:rbCheckCalls.Count -eq 1) ('CASE4_CHECK_CALLS: ' + $script:rbCheckCalls.Count)
      Assert-Test (-not [IO.Directory]::Exists((Get-RbCarry $context))) 'CASE4_CARRY_LEFT'
    }
    # 5 (regression): the original refuses with a sharing violation and the copy loads: no fact, no rebuild.
    Test-RbCase 'case5-copy-loads' {
      $profileDir = New-RbProfile 'c5-profile' 'clean'
      $script:rbOriginalRc = 32
      $script:rbOriginalPrefix = $profileDir + '\'
      $context = New-RbContext
      $failure = Invoke-RbCleanup $context
      Assert-Test ($null -eq $failure) ('CASE5_CLEANUP_FAILED: ' + (Get-RbCode $failure))
      Assert-Test ((Get-Key $script:FleetHiveCopyReads[$script:rbSid] 'copyRc') -eq 0) 'CASE5_NOT_READ_THROUGH_COPY'
      Assert-Test (-not $script:FleetHiveUnloadable.ContainsKey($script:rbSid)) 'CASE5_FACT_RECORDED'
      Assert-Test ($script:rbVerbCalls.Count -eq 0 -and -not ($script:rbCalls -ccontains 'step-start:companion-profile')) ('CASE5_REBUILT: ' + ($script:rbCalls -join ','))
    }
    # 6 (regression): a healthy hive loads on the first try: no fact, no copy read, no rebuild.
    Test-RbCase 'case6-healthy' {
      $null = New-RbProfile 'c6-profile' 'clean'
      $context = New-RbContext
      $failure = Invoke-RbCleanup $context
      Assert-Test ($null -eq $failure) ('CASE6_CLEANUP_FAILED: ' + (Get-RbCode $failure))
      Assert-Test ($null -eq $script:FleetHiveCopyReads[$script:rbSid] -and -not $script:FleetHiveUnloadable.ContainsKey($script:rbSid)) 'CASE6_NOT_A_PLAIN_READ'
      Assert-Test ($script:rbVerbCalls.Count -eq 0) ('CASE6_REBUILT: ' + $script:rbVerbCalls.Count)
    }
    # 7 (qualified record, disk present, hive unloadable): no FLEET_DEDICATED_WSL_STILL_PRESENT; the recorded
    # directory goes through the cleanup entries (its disk removed, the directory gone).
    Test-RbCase 'case7-qualified' {
      $null = New-RbProfile 'c7-profile' 'dirty'
      $diskDir = Join-Path $Work 'rb-disk'
      $disk = Join-Path $diskDir 'ext4.vhdx'
      [void][IO.Directory]::CreateDirectory($diskDir)
      [IO.File]::WriteAllText($disk, 'fixture-only')
      $recordFile = Join-Path $FleetResources.ciRoot 'resident\install\companion-wsl.json'
      [void][IO.Directory]::CreateDirectory((Split-Path -Parent $recordFile))
      [IO.File]::WriteAllText($recordFile, (ConvertTo-Json -Compress -InputObject @{ contract = 'whimwren.independent-ci.companion-wsl/1'; stage = 'qualified'
        companionSid = $script:rbSid; distro = $FleetResources.distribution; target = $disk }))
      try {
        $context = New-RbContext
        $failure = Invoke-RbCleanup $context
        Assert-Test ($null -eq $failure) ('CASE7_CLEANUP_FAILED: ' + (Get-RbCode $failure))
        Assert-Test ($script:rbCalls -ccontains ('disk:' + $disk) -and -not [IO.Directory]::Exists($diskDir)) ('CASE7_DIRECTORY_NOT_CLEANED: ' + ($script:rbCalls -join ','))
      } finally { [IO.File]::Delete($recordFile) }
    }
  } finally {
    if ($script:rbDenied) {
      $acl = [IO.Directory]::GetAccessControl($script:rbDenied.path)
      [void]$acl.RemoveAccessRule($script:rbDenied.rule)
      [IO.Directory]::SetAccessControl($script:rbDenied.path, $acl)
    }
    $FleetResources.ciRoot = $kept.ciRoot
    $FleetResources.journalRoot = $kept.journalRoot
    $FleetResources.controlRoot = $kept.controlRoot
    if ($null -ne $kept.evidenceRoot) { $FleetResources['evidenceRoot'] = $kept.evidenceRoot } else { $FleetResources.Remove('evidenceRoot') }
    $script:FleetHiveUnloadable = @{}
    $script:FleetHiveCopyReads = @{}
  }
  Assert-Test ($script:rbFailures.Count -eq 0) ('COMPANION_REBUILD_CASES: ' + ($script:rbFailures -join ' | '))
}

# d81efffe: a dedicated companion distribution whose hive was only readable through the protected copy means the
# original could not be loaded: the cleanup preflight refuses before anything was stopped (the write path would
# otherwise fail after Stop-FleetWindowsWriters), with the same cause the write path carries.
& {
  $companionSid = 'S-1-5-21-1-2-3-1002'
  $script:FleetHiveCopyReads = @{ }
  $script:FleetHiveCopyReads[$companionSid] = @{ originalRc = 32; retryRc = 32; copyRc = 0 }
  function Get-FleetInventory($Diagnostics) {
    @{ complete = $true; residue = @(); unknown = @(); companionSid = $companionSid
      wsl = @(@{ kind = 'dedicated'; ownerSid = $companionSid; name = 'WhimwrenFixture'; basePath = (Join-Path $Work 'fixture-dedicated') }) }
  }
  # d81efffe R4: the unavailable hive joins the one refusal and the items that read nothing of the inventory are still
  # judged: preflightCleanup (the read-only feature check) is reached and named next to it. The services and firewall
  # rules would read this machine, and the carriers have no operationId in this context: they pass here, so the refusal
  # holds only what this case injects.
  function Get-FleetServices {}
  function Get-FleetFirewallRules {}
  function Get-FleetResidentRootAceRules {}
  function Save-FleetConnectionCarriers {}
  $context = @{ preflightCleanup = { throw 'PREFLIGHT_CLEANUP_REACHED' } }
  $failure = $null
  try { $null = Invoke-FleetCleanupPreflight $context } catch { $failure = $_.Exception }
  $expectedCodes = @('FLEET_LOCAL_INVENTORY_INCOMPLETE:FLEET_WSL_OWNER_HIVE_UNAVAILABLE', 'PREFLIGHT_CLEANUP_REACHED')
  Assert-Test ($null -ne $failure -and [string]$failure.Data['StageFailureCode'] -ceq ('FLEET_CLEANUP_PREFLIGHT_REFUSED:' + ($expectedCodes -join ';'))) ('HIVE_COPY_PREFLIGHT_CAUSE: ' + $(if ($null -ne $failure) { $failure.Message } else { 'no-failure' }))
}

# d81efffe: the cleanup step's bare 'unknown' swallows nothing anymore: the inventory cause (or, for an exception,
# its failure code) is written to $context.cleanupStateCause and travels with FLEET_STEP_NOT_CONFIRMED:cleanup.
& {
  function Get-FleetInventory { @{ complete = $false; residue = @(); unknown = @('COMPANION_WSL'); companionWslFailure = 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE' } }
  $context = @{ install = { throw 'INSTALL_REACHED' }; retryingInstall = $true }
  $failure = $null
  try { $null = Invoke-FleetStep 'install' $context } catch { $failure = $_.Exception.Message }
  Assert-Test ($failure -ceq 'FLEET_STEP_NOT_CONFIRMED:cleanup:FLEET_WSL_OWNER_HIVE_UNAVAILABLE') ('STEP_STATE_CAUSE: ' + $failure)
  Assert-Test ($context.cleanupStateCause -ceq 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE') 'STEP_STATE_CAUSE_NOT_RECORDED'
  # An exception instead of incomplete facts: the failure code of the chain is the cause, and its details ride the
  # diagnostic list when one exists. bootstrap.ps1 (dot-sourced at line 8) provides Get-FleetDebugErrorDetails.
  function Get-FleetInventory { throw [InvalidOperationException]::new('FLEET_WSL_OWNER_HIVE_UNAVAILABLE:REG_LOAD_APP_KEY_1009 evidence={} from Get-FleetInventory') }
  $context = @{ install = { throw 'INSTALL_REACHED' }; retryingInstall = $true
    debugInventoryFailures = [Collections.Generic.List[object]]::new() }
  $failure = $null
  try { $null = Invoke-FleetStep 'install' $context } catch { $failure = $_.Exception.Message }
  Assert-Test ($failure -ceq 'FLEET_STEP_NOT_CONFIRMED:cleanup:FLEET_WSL_OWNER_HIVE_UNAVAILABLE') ('STEP_STATE_EXCEPTION_CAUSE: ' + $failure)
  $cleanupDetails = @($context.debugInventoryFailures | Where-Object { $_.name -ceq 'CLEANUP_STATE' })
  Assert-Test ($cleanupDetails.Count -eq 1) 'STEP_STATE_DETAILS_LOST'
  Assert-Test ($cleanupDetails.Count -eq 1 -and $cleanupDetails[0].code -ceq 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE') ('STEP_STATE_DETAILS_CODE: ' + $(if ($cleanupDetails.Count -eq 1) { [string]$cleanupDetails[0].code } else { 'missing' }))
}

# A qualified record under live or kept install authorizes only its own SID
# and exact registration. Cleanup still rechecks the registration and disk.
& {
  . (Join-Path $PSScriptRoot '..\package-lifecycle.ps1')
  $FleetResources.ciRoot = Join-Path $Work 'fixture-ci'
  $FleetResources.controlRoot = Join-Path $Work 'fixture-control'
  $operator = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $companionSid = 'S-1-5-21-1-2-3-1002'
  $targetDir = Join-Path $Work 'external\WhimwrenResident-Linux'
  $disk = Join-Path $targetDir 'ext4.vhdx'
  $record = @{contract='whimwren.independent-ci.companion-wsl/1'; stage='qualified'; companionSid=$companionSid
    distro=$FleetResources.distribution; target=$disk}
  $live = Join-Path $FleetResources.ciRoot 'resident\install'
  $kept = Join-Path $FleetResources.ciRoot 'resident-uninstalled-20261128T210000Z-abcd\install'
  foreach ($dir in @($targetDir, $live, $kept)) { [void][IO.Directory]::CreateDirectory($dir) }
  $liveRecord = Join-Path $live 'companion-wsl.json'
  $keptRecord = Join-Path $kept 'companion-wsl.json'
  $json = $record | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($keptRecord, $json)
  [IO.File]::WriteAllText($liveRecord, $json)
  [IO.File]::WriteAllText($disk, 'fixture-only')
  function Get-FleetServices {}
  function Get-FleetTasks {}
  function Get-FleetFirewallRules {}
  function Get-FleetProfileDirectory {}
  function Save-FleetConnectionCarriers {}
  function Get-LocalUser { @{Name=$FleetResources.account; SID=@{Value=$companionSid}} }
  $registry = @{sid=$companionSid; base=$targetDir; present=$true}
  function Get-FleetWslRegistryRows([string]$sid) {
    if ($registry.present -and $sid -ceq $registry.sid) {
      @{id='{00000000-0000-4000-8000-000000000001}'; name=$FleetResources.distribution; basePath=$registry.base}
    }
    if ($sid -ceq $companionSid) {
      @{id='{00000000-0000-4000-8000-000000000002}'; name=$FleetResources.sharedDistribution; basePath=(Join-Path $Work 'shared')}
    }
  }
  foreach ($source in @($liveRecord, $keptRecord)) {
    $ctx = @{}
    $facts = Invoke-FleetCleanupPreflight $ctx
    $dedicated = @($facts.wsl | Where-Object { $_.kind -ceq 'dedicated' })
    Assert-Test ($dedicated.Count -eq 1 -and $dedicated[0].basePath -ieq $targetDir -and $dedicated[0].ownerSid -ceq $companionSid) 'RECORDED_COMPANION_PATH_NOT_IN_INVENTORY'
    Assert-Test ($ctx.companionWsl.target -ceq $disk) 'CLEANUP_DID_NOT_CARRY_RECORDED_TARGET'
    if ($source -ceq $liveRecord) { [IO.File]::Delete($liveRecord) }
  }
  $binding = '71000000-0000-4000-8000-000000000001'
  $ctx.bindingId = $binding
  $ctx.nodeConnection = @{scope='global'; supabaseUrl='https://fixture.invalid'; publishableKey='fixture'}
  $carry = Join-Path $Work 'preserved'
  $installation = Join-Path $FleetResources.ciRoot 'resident\record\installation.json'
  [void][IO.Directory]::CreateDirectory($carry)
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($installation))
  [IO.File]::WriteAllText($installation, (@{ciPrincipalBindingId=$binding; ciTokenPinSha256=('a'*64)
    appKeyId=1; appPublicKeySha256Base64='fixture'; ciPrincipalQualificationRef=$binding; ciPrincipalRoleRef=$binding} | ConvertTo-Json -Compress))
  function Get-FleetCarrierFingerprint { 'a' * 64 }
  function Invoke-StageChild { @{exit=0; last=@{status='PRESERVED_CONNECTION_CARRIERS_VERIFIED'}} }
  Add-FleetConnectionPreflight $ctx $Work @{node='fixture'; environment=@{}} 'fingerprint-fixture' @() ''
  $null = & $ctx.checkConnection $ctx $carry
  $projection = Read-FleetConnectionJson $ctx.preflightInput.connectionFile
  Assert-Test ($projection.companionWsl.target -ceq $disk) 'P1_PROJECTION_LOST_RECORDED_TARGET'
  [IO.File]::Delete($installation)
  $ctx.companionWsl = $null
  $null = & $ctx.checkConnection $ctx $carry
  $projection = Read-FleetConnectionJson $ctx.preflightInput.connectionFile
  Assert-Test ($projection.companionWsl.target -ceq $disk) 'RESUME_LOST_RECORDED_TARGET'
  function Invoke-StageChild([string]$exe, [string[]]$argv) {
    $position = [Array]::IndexOf($argv, '--preserved-connection')
    Assert-Test ($argv[1] -ceq 'prepare' -and $position -ge 0 -and $argv[$position + 1] -ceq $ctx.preflightInput.connectionFile) 'LAUNCHER_PREPARE_MISSING_PROJECTION'
    @{exit=1; last=@{status='FLEET_NODE_INSTALL_REFUSED'; code='FIXTURE_PREPARE_BOUNDARY'}}
  }
  $inputFiles = @{node='fixture'; environment=@{}; acceptance='fixture'; assets=$Work}
  $prepare = Invoke-FirstInstallLauncher $Work 'fixture.tar' 'install.mjs' $inputFiles '' -PreservedConnectionFile $ctx.preflightInput.connectionFile
  Assert-Test ($prepare.code -ceq 'FIXTURE_PREPARE_BOUNDARY') 'TEST_LAUNCHER_CROSSED_PREPARE_BOUNDARY'

  # A record that does not fit is a stale location hint, not tampering: it is
  # ignored, the disk stays where it is, and the qualified kept root is NOT
  # used in its place (see docs of task 98440358, section 2.1).
  $script:untrustedRecord = $false
  function Assert-FleetDeliveryTrust([string]$path) {
    if ($script:untrustedRecord -and $path -ieq $liveRecord) { throw 'FLEET_REINSTALL_ROOT_REFUSED' }
  }
  $registry.present = $false
  # The shared table holds the judgement both sides must give; install.mjs reads the same file (task 98440358).
  $cases = Read-FleetConnectionJson (Join-Path $PSScriptRoot 'companion-wsl-record-cases.json')
  foreach ($case in @($cases.cases)) {
    $probe = @{}
    foreach ($key in @($cases.base.Keys)) { $probe[$key] = $cases.base[$key] }
    if ($null -ne $case.set) { foreach ($key in @($case.set.Keys)) { $probe[$key] = $case.set[$key] } }
    foreach ($key in @($case.remove)) { [void]$probe.Remove($key) }
    $found = @(Get-FleetCompanionWslRecordMismatch $probe $cases.sid $cases.distribution)
    $want = @($case.mismatches)
    Assert-Test ((($found | Sort-Object) -join ',') -ceq (($want | Sort-Object) -join ',')) (
      'SHARED_RECORD_CASES: ' + $case.name + ' got=' + ($found -join ',') + ' want=' + ($want -join ','))
  }
  $badRecords = @(
    @{companionSid=$operator}, @{distro='Unrelated'}, @{target=(Join-Path $targetDir '..\ext4.vhdx')},
    @{contract='whimwren.independent-ci.companion-wsl/2'}, @{stage='unknown-stage'})
  foreach ($bad in $badRecords) {
    $invalid = $record.Clone()
    foreach ($k in $bad.Keys) { $invalid[$k] = $bad[$k] }
    [IO.File]::WriteAllText($liveRecord, ($invalid | ConvertTo-Json -Compress))
    $facts = Get-FleetInventory
    Assert-Test ($facts.complete -and @($facts.unknown).Count -eq 0 -and $null -eq $facts.companionWsl -and
      [IO.File]::Exists($disk)) ('BAD_LIVE_RECORD_USED_KEPT_FALLBACK: ' + ($bad.Keys -join ','))
  }
  foreach ($missing in @('contract','stage','companionSid','distro','target')) {
    $invalid = $record.Clone()
    $invalid.Remove($missing)
    [IO.File]::WriteAllText($liveRecord, ($invalid | ConvertTo-Json -Compress))
    $facts = Get-FleetInventory
    Assert-Test ($facts.complete -and @($facts.unknown).Count -eq 0 -and $null -eq $facts.companionWsl -and
      [IO.File]::Exists($disk)) ('BAD_LIVE_RECORD_MISSING_FIELD_USED_KEPT_FALLBACK: ' + $missing)
  }
  [IO.File]::WriteAllText($liveRecord, '{"contract":"whimwren.independent-ci.companion-wsl/1",')
  $facts = Get-FleetInventory
  Assert-Test ($facts.complete -and @($facts.unknown).Count -eq 0 -and $null -eq $facts.companionWsl -and
    [IO.File]::Exists($disk)) 'BAD_JSON_RECORD_USED_KEPT_FALLBACK'

  # Every stage the writer can leave behind only marks how far the move got:
  # the formal cleanup takes it as a location hint, exactly as the debug round.
  $registry.present = $true
  foreach ($stage in @('new','exported','archive-ready','copied','moved','imported','forgotten','restored')) {
    $staged = $record.Clone()
    $staged.stage = $stage
    if ($stage -ceq 'imported') { $staged.imported = $true; $staged.archiveSha256 = ('a' * 64) }
    [IO.File]::WriteAllText($liveRecord, ($staged | ConvertTo-Json -Compress))
    $stagedContext = @{}
    $stagedFacts = Invoke-FleetCleanupPreflight $stagedContext
    Assert-Test ($stagedFacts.complete -and $null -ne $stagedContext.companionWsl -and
      $stagedContext.companionWsl.target -ceq $disk -and $stagedContext.companionWsl.stage -ceq $stage) (
      'FORMAL_CLEANUP_REFUSED_STALE_STAGE: ' + $stage)
  }

  # moved with no registration is the normal half-moved shape: the orphan disk is
  # removed through the recorded directory instead of refusing the reinstall.
  $moved = $record.Clone()
  $moved.stage = 'moved'
  [IO.File]::WriteAllText($liveRecord, ($moved | ConvertTo-Json -Compress))
  $registry.present = $false
  $movedContext = @{}
  $null = Invoke-FleetCleanupPreflight $movedContext
  $recordedDirectory = Get-FleetRecordedCompanionCleanupDirectory $movedContext.companionWsl
  Remove-FleetCompanionWslDirectory $recordedDirectory
  Assert-Test (-not [IO.File]::Exists($disk) -and -not [IO.Directory]::Exists($targetDir)) 'MOVED_ORPHAN_DISK_NOT_REMOVED'
  [void][IO.Directory]::CreateDirectory($targetDir)
  [IO.File]::WriteAllText($disk, 'fixture-only')

  # The owner of a record that is not qualified is still checked: an untrusted
  # record directory is refused, not silently ignored.
  $script:untrustedRecord = $true
  $untrusted = try { $null = Invoke-FleetCleanupPreflight @{}; 'ACCEPTED' } catch { $_.Exception.Message }
  Assert-Test ($untrusted -ceq 'FLEET_LOCAL_INVENTORY_INCOMPLETE:FLEET_REINSTALL_ROOT_REFUSED') ('UNTRUSTED_RECORD_DIRECTORY_ACCEPTED: ' + $untrusted)
  $script:untrustedRecord = $false

  # One record wrong in three items: the formal diagnostic names all three.
  $three = $record.Clone()
  $three.companionSid = $operator
  $three.distro = 'Unrelated'
  $three.target = 'relative\ext4.vhdx'
  [IO.File]::WriteAllText($liveRecord, ($three | ConvertTo-Json -Compress))
  $diagnostics = [Collections.Generic.List[object]]::new()
  $null = Get-FleetInventory $diagnostics
  $entry = @($diagnostics | Where-Object { $_.name -ceq 'COMPANION_WSL_RECORD' })
  $items = @(if ($entry.Count) { $entry[0].items })
  Assert-Test ($entry.Count -eq 1 -and $items.Count -eq 3 -and $items -contains 'companionSid' -and
    $items -contains 'distro' -and $items -contains 'target') ('RECORD_MISMATCH_ITEMS_NOT_REPORTED: ' + ($items -join ','))
  # ... and names where the disk the record pointed at is, so the orphan of a custom directory is seen, not only its items
  # (docs of task 98440358, section 2.1 row 2: "the result names the path").
  Assert-Test ($entry[0].target -ceq $three.target) ('RECORD_MISMATCH_TARGET_NOT_REPORTED: ' + [string]$entry[0].target)
  $sidOnly = $record.Clone()
  $sidOnly.companionSid = $operator
  [IO.File]::WriteAllText($liveRecord, ($sidOnly | ConvertTo-Json -Compress))
  $sidDiagnostics = [Collections.Generic.List[object]]::new()
  $null = Get-FleetInventory $sidDiagnostics
  $sidEntry = @($sidDiagnostics | Where-Object { $_.name -ceq 'COMPANION_WSL_RECORD' })
  Assert-Test ($sidEntry.Count -eq 1 -and @($sidEntry[0].items) -contains 'companionSid' -and $sidEntry[0].target -ceq $disk) (
    'RECORD_MISMATCH_DISK_PATH_NOT_REPORTED: ' + [string]$sidEntry[0].target)

  # The same fixture under the formal and the debug context: one judgement.
  $copied = $record.Clone()
  $copied.stage = 'copied'
  [IO.File]::WriteAllText($liveRecord, ($copied | ConvertTo-Json -Compress))
  $registry.present = $true
  $registry.base = $targetDir
  $registry.sid = $companionSid
  $formalContext = @{}
  $formalFacts = Invoke-FleetCleanupPreflight $formalContext
  $debugContext = @{debugBaseSha256=('a' * 64)}
  $debugFacts = Invoke-FleetCleanupPreflight $debugContext
  Assert-Test ($formalFacts.complete -and $debugFacts.complete -and
    $formalContext.companionWsl.target -ceq $debugContext.companionWsl.target -and
    (@($formalFacts.unknown) -join ',') -ceq (@($debugFacts.unknown) -join ',')) 'FORMAL_AND_DEBUG_CLEANUP_DIFFER'

  [IO.File]::Delete($liveRecord)
  $registry.base = Join-Path $Work 'unrelated'
  Assert-Test ((Get-FleetInventory).companionWslFailure -ceq 'FLEET_WSL_REGISTRATION_PATH_REFUSED') 'RECORD_AUTHORIZED_DIFFERENT_PATH'
  $registry.base = $targetDir
  $registry.sid = $operator
  Assert-Test ((Get-FleetInventory).unknown -contains 'OPERATOR_WSL') 'COMPANION_RECORD_AUTHORIZED_OPERATOR'
  $registry.sid = $companionSid
  $registry.present = $false
  $orphan = try { $null = Invoke-FleetCleanupPreflight @{}; 'ACCEPTED' } catch { $_.Exception.Message }
  Assert-Test ($orphan -ceq 'FLEET_DEDICATED_WSL_STILL_PRESENT') 'CLEANUP_ACCEPTED_UNREGISTERED_DISK'
  $registry.present = $true

  $removed = [Collections.Generic.List[string]]::new()
  function Invoke-FleetOwnedWsl($row, [string]$mode) {
    Assert-Test ($mode -ceq 'remove' -and $row.ownerSid -ceq $companionSid) 'CLEANUP_WRONG_OWNER'
    $removed.Add($row.name)
    if ($row.kind -ceq 'dedicated') {
      Assert-Test ($row.basePath -ieq $targetDir) 'CLEANUP_WRONG_PATH'
      $registry.present = $false
      [IO.File]::Delete($disk)
    }
    0
  }
  $facts = Get-FleetInventory
  $sharedFirst = @($facts.wsl | Sort-Object kind -Descending)
  Remove-FleetWslProducts $sharedFirst ('a' * 32)
  Assert-Test (($removed -join ',') -ceq $FleetResources.distribution) 'CLEANUP_READBACK_DID_NOT_KEEP_REGISTRATION_SCOPE'
  Assert-Test (@($facts.wsl | Where-Object { $_.kind -ceq 'retained' -and $_.name -ceq $FleetResources.sharedDistribution }).Count -eq 1) 'CLEANUP_COMPANION_SHARED_NOT_RETAINED'
  function Invoke-FleetOwnedWsl($row, [string]$mode) { if ($row.kind -ceq 'dedicated') { 1 } else { 7 } }
  $twoRows = @(
    @{ name = 'Two-Dedicated'; kind = 'dedicated'; ownerSid = $companionSid; basePath = $targetDir; id = '{00000000-0000-4000-8000-000000000002}' },
    @{ name = 'Two-Shared'; kind = 'shared-candidate'; ownerSid = $operator; basePath = $targetDir; id = '{00000000-0000-4000-8000-000000000002}'; recordedDirectory = $null })
  $caught = try { Remove-FleetWslProducts $twoRows ('b' * 32); $null } catch { $_.Exception }
  Assert-Test ($null -ne $caught -and $caught.Message -ceq 'FLEET_WSL_CLEANUP_REFUSED') 'CLEANUP_ROWS_FIRST_CODE'
  $rows = if ($null -ne $caught -and $caught.Data.Contains('FleetWslCleanupRows')) { @($caught.Data['FleetWslCleanupRows']) } else { @() }
  Assert-Test ($rows.Count -eq 2 -and (($rows | ForEach-Object { $_.exitCode }) -join ',') -ceq '1,7') 'CLEANUP_ROWS_NOT_ALL_REPORTED'
  $linuxCommand = New-FleetSharedLinuxCommand $true
  $script = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(($linuxCommand.Split('|')[0].Split(' ')[1])))
  $bootedAt = $script.IndexOf('if (( booted ))')
  Assert-Test ($script.Contains('/run/systemd/system') -and $bootedAt -ge 0 -and $script.IndexOf('systemctl list-units') -gt $bootedAt) 'SHARED_CLEANUP_NEEDS_SYSTEMD'
  # T5: an operator shared-name registration whose disk file is gone holds no product: retained, named, never entered.
  $ghostBase = Join-Path $Work 'ghost-shared'
  [void][IO.Directory]::CreateDirectory($ghostBase)
  function Get-FleetWslRegistryRows([string]$sid) {
    if ($sid -ceq $operator) { @{id='{00000000-0000-4000-8000-000000000003}'; name=$FleetResources.sharedDistribution; basePath=$ghostBase} }
  }
  function Invoke-FleetOwnedWsl($row, [string]$mode) { throw ('GHOST_SHARED_WSL_ENTERED:' + $mode) }
  $ghostDiagnostics = [Collections.Generic.List[object]]::new()
  $ghostFacts = Get-FleetInventory $ghostDiagnostics
  $ghostRows = @($ghostFacts.wsl | Where-Object { $_.ownerSid -ceq $operator })
  Assert-Test ($ghostRows.Count -eq 1 -and $ghostRows[0].kind -ceq 'retained') 'GHOST_SHARED_WSL_NOT_RETAINED'
  Remove-FleetWslProducts $ghostFacts.wsl ('c' * 32)
  Assert-Test ((Get-FleetSharedWslState $ghostFacts.wsl ('c' * 32)) -ceq 'complete') 'GHOST_SHARED_WSL_PROBED'
  Assert-Test (@($ghostDiagnostics | Where-Object { $_.code -ceq 'FLEET_SHARED_WSL_DISK_ABSENT_RETAINED' }).Count -eq 1) 'GHOST_SHARED_WSL_NOT_NAMED'
}

# Exercise the real lifecycle and atomic on-disk cursor with the Windows and
# service boundaries replaced by observations of a temporary fixture.
$journal = Join-Path $Work 'operation.json'
$carrier = Join-Path $Work 'carrier'
[IO.File]::WriteAllText($carrier, 'synthetic-carrier')
$script:cleanupCalls = 0
$script:installCalls = 0
$script:delistCalls = 0
$script:ready = $false
$script:retryArchive = $null
$sid = 'S-1-5-21-1-2-3-1001'
$node = '00000000-0000-4000-8000-000000000001'
$binding = '00000000-0000-4000-8000-000000000002'
$grant = '00000000-0000-4000-8000-000000000003'
$script:fixtureDrain = '00000000-0000-4000-8000-000000000004'
# The return step reads the post-install pause under the product root; keep it in the fixture, never the host's.
$FleetResources.ciRoot = Join-Path $Work 'lifecycle-ci'
$context = @{ machine='FIXTURE'; operatorSid=$sid; archiveSha256=('a' * 64); acceptanceSha256=('b' * 64); action='Install'
  debugBaseSha256=('c' * 64); debugGrantId=$grant; grantId=$grant; ownerUac=$true; sourceSha256=('d' * 64)
  bindingId=$binding; bindingGeneration=1; nodeConnection=@{nodeId=$node; bindingId=$binding; generation=1; scope='global'} }
function Invoke-FleetCleanupPreflight($context) {
  Assert-Test ([IO.File]::Exists($carrier)) 'CARRY_WAS_REMOVED'
}
function Assert-FleetDebugAttemptIdle($progress) {
  Assert-Test ($progress.archiveSha256 -ceq ('a' * 64)) 'RESUME_SUBJECT'
}
$script:fixtureReturned = $false
function Invoke-FleetNodeRpc($connection, $rpc, $data) {
  if ($data.command -ceq 'delist') {
    $script:delistCalls++
    $script:maintenanceOperation = $data.operation_id
  } elseif ($data.command -ceq 'verify_started') {
    Assert-Test ($script:ready -and $data.operation_id -ceq $script:maintenanceOperation) 'VERIFY_WRONG_OPERATION'
    $script:fixtureReturned = $true
  } elseif ($data.command -cne 'status') { throw 'UNEXPECTED_RPC' }
  @{status='ok'; node_id=$connection.nodeId; binding_generation=1; grant_id=$grant; has_other_healthy=$true;
    install_ready=($script:delistCalls -gt 0 -and -not $script:fixtureReturned)
    state=$(if ($script:fixtureReturned) { 'returned' } else { 'delisted' })
    operation_id=$script:maintenanceOperation; receipt_id=$script:fixtureDrain}
}
$script:maintenanceOperation = $null
function Invoke-FleetCleanup($context) { $script:cleanupCalls++ }
$observe = {
  param($step, $context)
  if ($step -ceq 'cleanup' -and $script:cleanupCalls -eq 0) { return 'pending' }
  if ($step -ceq 'install' -and -not $script:ready) { return 'pending' }
  'complete'
}
$context.install = {
  param($context)
  $script:installCalls++
  Assert-Test ([IO.File]::Exists($carrier)) 'CARRY_WAS_REMOVED'
  if ($script:installCalls -eq 1) { throw 'INJECTED_INSTALL_FAILURE' }
  $script:retryArchive = $context.archiveSha256
  $script:ready = $true
  @{sourceSha256=$context.sourceSha256}
}
try {
  $null = Invoke-FleetLifecycle $context 'Reinstall' $journal $observe ${function:Invoke-FleetStep}
  throw 'EXPECTED_INSTALL_FAILURE'
} catch { Assert-Test ($_.Exception.Message -ceq 'INJECTED_INSTALL_FAILURE') $_.Exception.Message }
$interrupted = Read-FleetProgress $journal $context
Assert-Test ($interrupted.step -ceq 'install') 'CLEANUP_CURSOR'
$revision = $context.Clone()
$revision.archiveSha256 = 'e' * 64
$revision.acceptanceSha256 = 'f' * 64
$retargeted = Read-FleetProgress $journal $revision -RetargetReinstall
Assert-Test ($retargeted.step -ceq 'install' -and $retargeted.archiveSha256 -ceq $revision.archiveSha256 -and
  $retargeted.operationId -ceq $interrupted.operationId -and $retargeted.drainReceiptId -ceq $interrupted.drainReceiptId) 'REVISION_DISCARDED_CONFIRMED_CLEANUP'
$copy = $context.Clone()
$done = Invoke-FleetLifecycle $copy 'Reinstall' $journal $observe ${function:Invoke-FleetStep}
Assert-Test ($done.status -ceq 'FLEET_LIFECYCLE_COMPLETE' -and $script:retryArchive -ceq $context.archiveSha256) 'SAME_INPUT_RESUME'
Assert-Test ($script:cleanupCalls -eq 1 -and $script:installCalls -eq 2 -and $script:delistCalls -eq 1) 'RESUME_REPEATED_CLEANUP'
Assert-Test ([IO.File]::Exists($carrier)) 'CARRY_REMOVED_BEFORE_FINALIZATION'

$template = Join-Path $PSScriptRoot '..\..\..\reinstall\launcher\template.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($template, [ref]$tokens, [ref]$errors)
Assert-Test ($errors.Count -eq 0) 'LAUNCHER_PARSE'
foreach ($name in @('Read-DebugLinuxCheckpoint','Read-DebugWindowsInstall','Step-FirstInstallPreflight',
    'Step-FirstInstallWindowsPreflight','Test-FleetLinuxOutput','Get-FileSha','Write-New','Sha256Bytes','Get-NodeBrand','NodeName')) {
  $body = $ast.Find({ param($entry) $entry -is [Management.Automation.Language.FunctionDefinitionAst] -and $entry.Name -ceq $name }, $true)
  Assert-Test ($null -ne $body) ('MISSING_LAUNCHER_FUNCTION:' + $name)
  . ([scriptblock]::Create($body.Extent.Text))
}
function Parse-Json([string]$value) { $Js.DeserializeObject($value) }
function Stop-Launch([string]$code, $detail) { throw $code }
function Get-ScState([string]$service) { @{state=4} }
function Start-Service { throw 'COMPLETED_SERVICE_STARTED_AGAIN' }
$Js = New-Object Web.Script.Serialization.JavaScriptSerializer
$U8 = [Text.UTF8Encoding]::new($false)
$DebugRetry = $true
Remove-Variable -Name Stage
$Stage = Join-Path $Work 'stage'
[void][IO.Directory]::CreateDirectory($Stage)
$PackageHead = 'e' * 40
$PackageManifestSha256 = 'f' * 64
$CiSourceManifestSha256 = '1' * 64
$FleetLinuxManifestSha256 = '2' * 64
$DebugLinuxCheckpoint = Join-Path $Work 'debug-linux.json'
$evidence = "sha256: $CiSourceManifestSha256`npackage: $PackageManifestSha256`nexit: 0`n"
$facts = @{contract='whimwren.independent-ci.linux-version-facts/2'; upgradeOrdinal=1; staged=$null; ciSourceManifestSha256=$CiSourceManifestSha256;
  sourceCommit=$PackageHead; manifestSha256=$FleetLinuxManifestSha256; pinsOk=$true; liveMatchesCurrent=$true}
[IO.File]::WriteAllText($DebugLinuxCheckpoint, (ConvertTo-Json -InputObject @{
  packageManifestSha256=$PackageManifestSha256; evidence=$evidence; facts=(ConvertTo-Json -InputObject $facts -Compress)
} -Compress))
$linux = Read-DebugLinuxCheckpoint
Assert-Test ($linux.resumed -eq $true -and (Sha256File $linux.factsSource) -ceq $linux.factsSha256) 'LINUX_RESUME'
$ResidentRoot = Join-Path $Work 'resident'
# B7-delta1: the launcher template's installed/target root pairs, this fixture's one root for both
$InstalledRoot = $ResidentRoot; $TargetRoot = $ResidentRoot; $InstalledCiRoot = $Work; $TargetCiRoot = $Work
$CiSweepParents = @($Work); $InstalledSpool = Join-Path $Work 'formal-spool'; $Spool = Join-Path $Work 'formal-spool'
# B7-4b: the launcher names services, tasks and the firewall rule through top-level variables derived from the brand of its root
# (template.ps1 lines 83-91); the extracted functions read them from this scope. Over this fixture's root (a temp path) the
# brand is whimwren and the names are the old Clued ones.
foreach ($name in @('NodeBrand','SvcResident','SvcBroker','SvcUpgrader','FirewallRule','TaskFolder','TaskCompanion','TaskCompanionStart','TaskCompanionFallback')) {
  $assign = $ast.Find({ param($entry) $entry -is [Management.Automation.Language.AssignmentStatementAst] -and $entry.Parent -is [Management.Automation.Language.NamedBlockAst] -and $entry.Left.Extent.Text -ceq ('$' + $name) }, $false)
  Assert-Test ($null -ne $assign) ('MISSING_LAUNCHER_NAME:' + $name)
  . ([scriptblock]::Create($assign.Extent.Text))
}
foreach ($part in @('install','upgrade')) { [void][IO.Directory]::CreateDirectory((Join-Path $ResidentRoot $part)) }
$installReceipt = Join-Path $ResidentRoot 'install\install-receipt.json'
[IO.File]::WriteAllText($installReceipt, '{}')
$current = Join-Path $ResidentRoot 'upgrade\current.json'
[IO.File]::WriteAllText($current, (ConvertTo-Json -InputObject @{upgradeOrdinal=1; installReceiptSha256=(Sha256File $installReceipt);
  packageManifestSha256=$PackageManifestSha256; ciSourceManifestSha256=$CiSourceManifestSha256} -Compress))
$windows = Read-DebugWindowsInstall
Assert-Test ($windows.resumed -eq $true -and $windows.receiptSha256 -ceq (Sha256File $installReceipt)) 'WINDOWS_RESUME'
$DebugWindowsInstall = $windows
Step-FirstInstallPreflight
Step-FirstInstallWindowsPreflight
[IO.File]::AppendAllText($installReceipt, 'changed')
try {
  $null = Read-DebugWindowsInstall
  throw 'WINDOWS_TAMPER_ACCEPTED'
} catch { Assert-Test ($_.Exception.Message -ceq 'FLEET_DEBUG_WINDOWS_RECEIPT_CHANGED') $_.Exception.Message }

$FleetResources.ciRoot = Join-Path $Work 'partial-ci'
$partialRoot = Join-Path $FleetResources.ciRoot 'resident'
[void][IO.Directory]::CreateDirectory($partialRoot)
[IO.File]::WriteAllText((Join-Path $partialRoot 'partial.txt'), 'fixture')
$prepare = Join-Path $Work 'prepare'
[void][IO.Directory]::CreateDirectory($prepare)
$context.commit = $PackageHead
$context.drainProgress.debugLaunchStarted = $true
[IO.File]::WriteAllText((Join-Path $prepare 'install-plan.json'), (ConvertTo-Json -InputObject @{
  archive_sha256=$context.archiveSha256; commit=$context.commit; packageManifestSha256=$PackageManifestSha256
} -Compress))
$script:windowsCleanupCalls = 0
function Stop-FleetWindowsWriters { $script:windowsCleanupCalls++ }
function Remove-FleetWindowsRegistrations {}
function Remove-FleetResidentRootAce {}
function Get-FleetServices {}
function Get-FleetTasks {}
function Get-FleetFirewallRules {}
function Test-FleetResidentRootAce { $false }
Repair-FleetDebugWindowsPartial $context $prepare
Repair-FleetDebugWindowsPartial $context $prepare
Assert-Test ($script:windowsCleanupCalls -eq 1 -and -not [IO.Directory]::Exists($partialRoot)) 'PARTIAL_WINDOWS_REPAIR'
Assert-Test ([IO.File]::Exists($DebugLinuxCheckpoint) -and [IO.File]::Exists($carrier)) 'PARTIAL_WINDOWS_DELETED_OTHER_PHASE'

# Exercise successful debug finalization with the real pause and receipt
# bindings in a temp root. The installed Resume door is the only stub.
$FleetResources.ciRoot = $Work
$residentSha = '3' * 64
$resumePath = Join-Path $ResidentRoot "resident\$residentSha\windows\rearm-resident.ps1"
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $resumePath))
[IO.File]::WriteAllText($resumePath, 'fixture Resume door')
[IO.File]::WriteAllText($installReceipt, (ConvertTo-Json -InputObject @{residentManifestSha256=$residentSha} -Compress))
$pauseFile = Join-Path $ResidentRoot 'state\PAUSED.json'
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $pauseFile))
$requestSha = '4' * 64
[IO.File]::WriteAllText($pauseFile, ('{"source":{"requestSha256":"' + $requestSha + '"}}'))
$launcherPause = Sha256File $pauseFile
$script:resumeCalls = 0
function Invoke-StageChild($exe, $arguments, $limitSeconds) {
  Assert-Test ($exe -ceq $PowerShellExe -and $arguments[-5] -ceq $resumePath -and
    $arguments[-4] -ceq '-Request' -and $arguments[-3] -ceq 'Resume' -and
    $arguments[-2] -ceq '-ExpectedPausedSha256' -and $arguments[-1] -ceq $launcherPause) 'RESUME_CAS_ARGUMENTS'
  $script:resumeCalls++
  [IO.File]::Delete($pauseFile)
  @{exit=0; last=@{status='RESUME_REQUESTED_SERVICE_WILL_VERIFY'}}
}
function Remove-FleetCompletedCarry($context) {}
$proof = { @{ receiptSha256=(Sha256File $installReceipt); pauseSha256=$launcherPause; pauseRequestSha256=$requestSha } }
$copy.commit = $PackageHead
# Simulate reopening a completed journal without the previous process's return gate.
$copy.Remove('maintenance')
$null = Complete-FleetDebugInstall $journal $copy $proof (Sha256File $resumePath)
Assert-Test ($script:resumeCalls -eq 1 -and -not [IO.File]::Exists($pauseFile)) 'DEBUG_FINALIZATION_LEFT_LAUNCHER_PAUSED'
$null = Complete-FleetDebugInstall $journal $copy $proof (Sha256File $resumePath)
Assert-Test ($script:resumeCalls -eq 1) 'DEBUG_FINALIZATION_RESUMED_TWICE'
[IO.File]::WriteAllText($pauseFile, ('{"source":{"requestSha256":"' + ('5' * 64) + '"}}'))
$launcherPause = Sha256File $pauseFile # Even if the terminal observed its digest, this is a different request.
try {
  $null = Complete-FleetDebugInstall $journal $copy $proof (Sha256File $resumePath)
  throw 'INDEPENDENT_PAUSE_ACCEPTED'
} catch {
  Assert-Test ($_.Exception.Message -ceq 'FLEET_INSTALL_PAUSE_CHANGED') $_.Exception.Message
  $reported = @($_.Exception.Data['FleetDebugResumeChecks'])
  Assert-Test ($reported.Count -eq 1 -and $reported[0].field -ceq 'PAUSED.json.source.requestSha256' -and
    $reported[0].actual -ceq ('5' * 64) -and $reported[0].expected -ceq $requestSha) 'INDEPENDENT_PAUSE_REFUSAL_HID_A_DIGEST'
}
Assert-Test ($script:resumeCalls -eq 1 -and [IO.File]::Exists($pauseFile)) 'INDEPENDENT_PAUSE_REMOVED'
# 11c4f590 PR-2: the cleanup judges before it stops anything, and a failed re-judgement after the stop puts back what the
# stop changed. The processes, services, tasks and the delivery claim are a fixture world; Assert's own inputs (the process
# listing) are what fails, so nothing here names a function the repair adds.
# P1: a process the cleanup can never end (its own chain, under the resident root) is found before the stop: no service
#     stopped or disabled, no task disabled, no process ended; the claim is left as it was (no RETRY_PREFLIGHT: a claim whose
#     operation is spent is not taken again by the preflight, recovery is the services being up).
# P2: a process the cleanup would end but that survives the ending is found after the stop: the services run again with the
#     start type they had (delayed ones delayed, the upgrader before the resident), the tasks that were enabled are enabled
#     again, the one that was disabled stays so, and the claim is left as it was. The failure still carries the original code.
# P3: the put-back itself fails (sc.exe config exits non-zero for one service, Start-Service throws for another): the failure
#     is its own code with the list of what was not put back, Get-StageFailure carries the list, and the claim is not a retry.
& {
  $failures = [Collections.Generic.List[string]]::new()
  $keptWait = $script:FleetWriterWaitSeconds
  # The file is loaded again into this scope: the cleanup under test is the product's, not an earlier stub of the run.
  . (Join-Path $PSScriptRoot '..\package-lifecycle.ps1')
  $FleetResources.ciRoot = Join-Path $Work 'rollback-ci'
  $FleetResources.controlRoot = Join-Path $Work 'rollback-control'
  $script:FleetWriterWaitSeconds = 0
  $FleetDeliveryRoot = Join-Path $Work 'rollback-delivery'
  . (Get-FleetEntryFunctions (Join-Path $PSScriptRoot '..\..\..\windows\fleet-reinstall-interactive.ps1'))
  $FleetDeliveryRoot = Join-Path $Work 'rollback-delivery'
  [void][IO.Directory]::CreateDirectory((Join-Path $FleetDeliveryRoot 'claims'))
  $operation = 'a1000000-0000-4000-8000-0000000000b2'
  $residentImage = (Join-Path $FleetResources.ciRoot 'resident') + '\bin\node.exe'
  $world = @{ log = [Collections.Generic.List[string]]::new(); services = [ordered]@{}; tasks = [ordered]@{}; processes = @(); scFails = ''; startFails = '' }
  function Reset-RollbackWorld($processes) {
    $world.log.Clear()
    $world.services.Clear(); $world.tasks.Clear()
    foreach ($row in @(@('WhimwrenCIResident', 'Auto', $true), @('WhimwrenCISwapBroker', 'Auto', $false), @('WhimwrenCIUpgrader', 'Auto', $true))) {
      $world.services[$row[0]] = [pscustomobject]@{ Name = $row[0]; State = 'Running'; ProcessId = 4242; StartMode = $row[1]; DelayedAutoStart = $row[2]
        PathName = ('"' + $residentImage + '"') }
    }
    foreach ($row in @(@('WhimwrenCIResidentNotifier', 'Ready'), @('WhimwrenCIFleetReinstall', 'Ready'), @('WhimwrenCIResidentCompanion', 'Disabled'))) {
      $world.tasks[$row[0]] = [pscustomobject]@{ TaskName = $row[0]; TaskPath = '\Whimwren\'; State = $row[1] }
    }
    $world.processes = @($processes)
    $claim = Join-Path $FleetDeliveryRoot ('claims\' + $operation + '.json')
    [IO.File]::Delete($claim)
    Write-FleetReinstallClaim $operation 'PREFLIGHT' '' -Create
  }
  function Get-CimInstance($ClassName, $ErrorAction) {
    if ($ClassName -ceq 'Win32_Service') { @($world.services.Values) } else { @($world.processes) }
  }
  function Get-ScheduledTask($ErrorAction) { @($world.tasks.Values) }
  function Get-FleetProcessImage([int]$Id) { $null }
  function Assert-FleetServiceOwnership($service) { }
  function Invoke-FleetCleanupPreflight($context) { @{ wsl = @() } }
  function Disable-ScheduledTask($InputObject, $ErrorAction) { $world.log.Add('task-disable:' + $InputObject.TaskName); $world.tasks[$InputObject.TaskName].State = 'Disabled' }
  function Enable-ScheduledTask($InputObject, $ErrorAction) { $world.log.Add('task-enable:' + $InputObject.TaskName); $world.tasks[$InputObject.TaskName].State = 'Ready' }
  function Stop-ScheduledTask($InputObject, $ErrorAction) { $world.log.Add('task-stop:' + $InputObject.TaskName) }
  function Set-Service($Name, $StartupType, $ErrorAction) { $world.log.Add('set-start:' + $Name + ':' + $StartupType); $world.services[$Name].StartMode = [string]$StartupType; $world.services[$Name].DelayedAutoStart = $false }
  function Stop-Service($Name, $ErrorAction) { $world.log.Add('stop:' + $Name); $world.services[$Name].State = 'Stopped'; $world.services[$Name].ProcessId = 0 }
  function Start-Service($Name, $ErrorAction) { $world.log.Add('start:' + $Name); if ($Name -ceq $world.startFails) { throw 'injected start failure' }; $world.services[$Name].State = 'Running'; $world.services[$Name].ProcessId = 4243 }
  function Stop-Process($Id, [switch]$Force, $ErrorAction) { $world.log.Add('kill:' + $Id) }
  function Invoke-NativeChild([string]$exe, [string[]]$arguments, [int]$seconds) {
    # sc.exe config <name> start= <auto|delayed-auto|demand|disabled>
    $world.log.Add('sc:' + ($arguments -join ' '))
    if ($arguments[0] -ceq 'config' -and $arguments[1] -ceq $world.scFails) { return [ordered]@{ exit = 1060; stdout = ''; stderr = ''; timedOut = $false } }
    if ($arguments[0] -ceq 'config') {
      $service = $world.services[$arguments[1]]
      $service.DelayedAutoStart = $arguments[3] -ceq 'delayed-auto'
      $service.StartMode = switch ($arguments[3]) { 'delayed-auto' { 'Auto' } 'auto' { 'Auto' } 'demand' { 'Manual' } 'disabled' { 'Disabled' } default { 'Unknown' } }
    }
    [ordered]@{ exit = 0; stdout = ''; stderr = ''; timedOut = $false }
  }
  function Read-RollbackClaim { $f = Join-Path $FleetDeliveryRoot ('claims\' + $operation + '.json'); New-Object Web.Script.Serialization.JavaScriptSerializer | ForEach-Object { $_.DeserializeObject([IO.File]::ReadAllText($f)) } }
  function Get-RollbackRefusal {
    try { Invoke-FleetCleanup @{ reinstallOperation = $operation }; 'ACCEPTED' } catch { $_.Exception.Message }
  }
  $mutating = '^(stop|set-start|sc|task-disable|task-stop|kill):'
  try {
    # P1: the cleanup's own chain lives under the resident root: it can never be ended, so nothing is stopped.
    Reset-RollbackWorld @(@{ ProcessId = [int]$PID; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $residentImage })
    $code = Get-RollbackRefusal
    $claim = Read-RollbackClaim
    if ($code -cne 'FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT') { $failures.Add('P1_CODE ' + $code) }
    $touched = @($world.log | Where-Object { $_ -cmatch $mutating })
    if ($touched.Count) { $failures.Add('P1_STOPPED_BEFORE_JUDGING ' + ($touched -join ',')) }
    if ($claim.phase -cne 'PREFLIGHT' -or $claim.retryAt) { $failures.Add('P1_CLAIM phase=' + $claim.phase + ' retryAt=' + $claim.retryAt + ' code=' + $claim.code) }
    # P2: a process under the resident root that the cleanup may end (so the judgement before the stop lets it through) and
    # that survives the ending.
    Reset-RollbackWorld @(@{ ProcessId = 5000; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $residentImage })
    $code = Get-RollbackRefusal
    $claim = Read-RollbackClaim
    if ($code -cne 'FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT') { $failures.Add('P2_CODE ' + $code) }
    if (@($world.log | Where-Object { $_ -cmatch '^stop:' }).Count -ne 3) { $failures.Add('P2_NEVER_STOPPED ' + ($world.log -join ',')) }
    $modes = @($world.services.Values | ForEach-Object { $_.Name + '=' + $_.State + '/' + $_.StartMode + '/' + $_.DelayedAutoStart }) -join ','
    if ($modes -cne 'WhimwrenCIResident=Running/Auto/True,WhimwrenCISwapBroker=Running/Auto/False,WhimwrenCIUpgrader=Running/Auto/True') { $failures.Add('P2_SERVICES ' + $modes) }
    $starts = @($world.log | Where-Object { $_ -cmatch '^start:' }) -join ','
    if ($starts -cne 'start:WhimwrenCIUpgrader,start:WhimwrenCIResident,start:WhimwrenCISwapBroker') { $failures.Add('P2_START_ORDER ' + $starts) }
    $tasks = @($world.tasks.Values | ForEach-Object { $_.TaskName + '=' + $_.State }) -join ','
    if ($tasks -cne 'WhimwrenCIResidentNotifier=Ready,WhimwrenCIFleetReinstall=Ready,WhimwrenCIResidentCompanion=Disabled') { $failures.Add('P2_TASKS ' + $tasks) }
    if ($claim.phase -cne 'PREFLIGHT' -or $claim.retryAt) { $failures.Add('P2_CLAIM phase=' + $claim.phase + ' retryAt=' + $claim.retryAt + ' code=' + $claim.code) }
    # P3: the same survivor, but sc.exe will not put the Broker's start type back and the resident will not start.
    Reset-RollbackWorld @(@{ ProcessId = 5000; ParentProcessId = 0; CommandLine = ''; CreationDate = $null; ExecutablePath = $residentImage })
    $world.scFails = 'WhimwrenCISwapBroker'; $world.startFails = 'WhimwrenCIResident'
    $caught = $null
    try { Invoke-FleetCleanup @{ reinstallOperation = $operation } } catch { $caught = $_.Exception }
    $claim = Read-RollbackClaim
    $world.scFails = ''; $world.startFails = ''
    if ($null -eq $caught) { $failures.Add('P3_ACCEPTED') }
    else {
      $verdict = Get-StageFailure 'cleanup' $caught
      if ($verdict.code -cne 'FLEET_WRITERS_ROLLBACK_INCOMPLETE') { $failures.Add('P3_CODE ' + $verdict.code) }
      $listed = if ($verdict.Contains('detail') -and $verdict.detail.ContainsKey('restoreFailed')) { (@($verdict.detail.restoreFailed) | Sort-Object) -join ',' } else { 'NO_LIST' }
      if ($listed -cne 'WhimwrenCIResident,WhimwrenCISwapBroker') { $failures.Add('P3_LIST ' + $listed) }
    }
    if ($claim.phase -cne 'PREFLIGHT' -or $claim.retryAt) { $failures.Add('P3_CLAIM phase=' + $claim.phase + ' retryAt=' + $claim.retryAt + ' code=' + $claim.code) }
  } finally { $script:FleetWriterWaitSeconds = $keptWait }
  Assert-Test ($failures.Count -eq 0) ('CLEANUP_ROLLBACK ' + ($failures -join ' | '))
}

'DEBUG_ROUNDS_VERIFIED'
