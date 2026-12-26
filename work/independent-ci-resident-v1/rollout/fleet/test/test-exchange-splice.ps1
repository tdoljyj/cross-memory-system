<#
  The node side of the pending connection exchange, spliced end to end (task 5639a11b). The real Wait-FleetConnectionExchange
  (package-lifecycle.ps1) asks the compiled broker (--renew-ci-once) until it stops, writing into a real install progress record
  (bootstrap.ps1's own writer, taken by AST). Only the wait between two asks is replaced: Wait-FleetConnectionExchangeRetry records the
  seconds, reads the progress head the way DESK does, and tells the caller over -Control (which approves the request at the second
  wait) instead of sleeping. Run by apps/whimwren-cloud/tests/ci-connection-renew-splice.test.mjs, which owns the database, the Worker,
  the HTTP edge and the broker build; this script prints one SPLICE-RESULT line that the caller checks.
#>
param([Parameter(Mandatory = $true)][string]$Broker,
  [Parameter(Mandatory = $true)][string]$Contract,
  [Parameter(Mandatory = $true)][ValidatePattern('^http://127\.0\.0\.1:[0-9]+$')][string]$Control,
  [Parameter(Mandatory = $true)][string]$ProgressRoot)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web.Extensions
$fleet = Split-Path -Parent $PSScriptRoot

function Get-FunctionText([string]$file, [string[]]$names) {
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
  if ($errors.Count) { throw ('parse ' + $file) }
  foreach ($name in $names) {
    $found = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $true))
    if ($found.Count -ne 1) { throw ('missing ' + $name + ' in ' + $file) }
    $found[0].Extent.Text
  }
}
$texts = @(Get-FunctionText (Join-Path $fleet 'bootstrap.ps1') @('Get-Key', 'ConvertTo-PlainData', 'ConvertTo-JsonLine', 'Get-InstallProgressCode',
    'Read-InstallProgressJson', 'Add-InstallProgressLine', 'Read-InstallProgressLines', 'Open-InstallProgress', 'Write-InstallProgress',
    'Get-InstallProgressState')) +
  @(Get-FunctionText (Join-Path $fleet 'package-lifecycle.ps1') @('Write-FleetLifecycleProgress', 'Get-FleetConnectionExchangeSite',
    'Wait-FleetConnectionExchange'))
foreach ($text in $texts) { . ([scriptblock]::Create($text)) }

$script:sleeps = New-Object Collections.Generic.List[int]
$script:heads = New-Object Collections.Generic.List[string]
$script:answers = New-Object Collections.Generic.List[string]
# The seam: record the interval and what DESK would read from the progress now, then let the caller act; never sleep.
function Wait-FleetConnectionExchangeRetry([int]$Seconds) {
  $script:sleeps.Add($Seconds)
  $state = Get-InstallProgressState @(Read-InstallProgressLines $script:InstallProgress.file) $true
  $script:heads.Add([string]$state.stage + '/' + [string]$state.step)
  $client = New-Object Net.WebClient
  try { [void]$client.UploadString($Control + '/control/sleep?seconds=' + $Seconds, '') } finally { $client.Dispose() }
}
# The same shape Invoke-AsSystemOnce returns (exit, stdout), from the broker run in this process's identity.
$ask = {
  $out = & $Broker '--renew-ci-once' 'S-1-5-21-1-2-3-1001' $Contract
  $text = (@($out) -join "`n")
  $script:answers.Add($text)
  [ordered]@{ exit = $LASTEXITCODE; stdout = $text }
}

[void][IO.Directory]::CreateDirectory($ProgressRoot)
if (-not (Open-InstallProgress $ProgressRoot 'splice' 'test')) { throw 'progress record not opened' }
$site = Get-FleetConnectionExchangeSite $Contract
try {
  Write-InstallProgress 'connect' 'start'
  $result = Wait-FleetConnectionExchange $ask $site
  Write-InstallProgress 'connect' 'end'
} finally { $script:InstallProgress.lock.Dispose(); $script:InstallProgress = $null }

$js = New-Object Web.Script.Serialization.JavaScriptSerializer
$progress = @(Read-InstallProgressLines (Join-Path $ProgressRoot 'current.jsonl') | ForEach-Object {
    $o = $js.DeserializeObject($_); [string]$o['stage'] + '/' + [string]$o['event'] + '/' + [string]$o['step'] + '/' + [string]$o['result'] })
$summary = [ordered]@{ result = $result; site = $site; sleeps = @($script:sleeps); heads = @($script:heads); answers = @($script:answers); progress = $progress }
Write-Output ('SPLICE-RESULT ' + (ConvertTo-Json $summary -Compress -Depth 5))
