<#
.SYNOPSIS
  The one node entry of the universal node package (Release asset fleet-node-<v>.bootstrap.ps1): first install, reinstall, the same
  command on every node, no node argument.

    powershell -NoProfile -ExecutionPolicy Bypass -File <dir>\fleet-node-<v>.bootstrap.ps1 -From <dir> [-Reset]
    powershell -NoProfile -ExecutionPolicy Bypass -File <dir>\fleet-node-<v>.bootstrap.ps1 -From <dir> -StaleReinstall [-ZeroNodeConsent]

.DESCRIPTION
  Run by the Owner in a NORMAL (not elevated) window, with the system's own Windows PowerShell 5.1. <dir> holds one version's Release
  assets (a USB stick, a share, a synced folder: only the hashes count); its path, like every path this script hands to an elevated
  process, is letters, digits, '.', '_', '-' and '\' only (a path with a blank or any other character is refused, never quoted):
    fleet-node-<v>.tar, fleet-node-<v>.release.json, SHA256SUMS, fleet-node-<v>.bootstrap.ps1, fleet-node-<v>.prereq-manifest.json,
    fleet-node-<v>.acceptance.json (the Owner's acceptance; install.mjs validates it as a whole)
    and, for a first install, fleet-node-<v>.first-install-kit.json, role-image-<64hex>.tar.gz (each local role image the kit names)
    and fleet-node-<v>.first-install.SHA256SUMS (over those two kinds; uploaded by publish.mjs prepare).
  Every file either sums file lists must be in <dir> with its hash; a listed file that is missing or a hash that differs refuses.
  Any other file in <dir> (the whole Release may be downloaded into it) is not read, checked or copied.

  Steps, each judged by the last JSON object of what it ran:
    1. the asset set and every hash (Test-AssetSet, Read-Sha256Sums);
    2. the prerequisite manifest (Test-PrereqManifest): every item this run uses pinned (PREREQ_NOT_PINNED otherwise: nothing is fetched
       unpinned). A node with a resident (the reinstall) uses node, python and git only; a first install all seven and the .debs
       (Get-NeededPrereqs). Each file from <dir> when it is there with its pinned hash, else downloaded with bounded retries and
       Range resume where supported, then held to sha256 and size;
       node, python and git expanded with Windows tar into directories named by the full ZIP SHA-256. Node is needed before UAC;
       only its kit-pinned executable crosses into the protected stage. Python, Git and the runner are expanded in the admin-only cache;
    3. the archive's tree/ (Windows' own tar.exe, which cannot write a name outside ASCII: the package builder refuses such a path,
       universal.mjs UNIVERSAL_TREE_PATH_NOT_ASCII; install.mjs checks its own bytes against the archive, so the tool is not trusted);
    4. a node with C:\ProgramData\CluedIndependentCI\resident\install\install-receipt.json: install.mjs prepare, then the launcher;
       a node that needs host preparation (fresh install or clean reinstall):
         a. install.mjs first-install-check, NOT elevated: the acceptance, the archive's and the kit's sha256 held to it, the kit read
            whole, every role image asset there; its output (kit sha256, toolchain node sha256, the registrar's pin in the archive's
            resident manifest, the images) is all the host preparation is given (M2, L2); the toolchain's node.exe must be the kit's
            controller runtime (Test-FirstInstallCheck: CONTROLLER_NODE_NOT_THE_FLEETS before any UAC);
         b. one elevated stage copies the checked assets and pinned tools to an admin-only directory, verifies them again, and
            resolves any remaining upgrade routing or maintenance preview and runs host preparation, package preparation and the
            launcher under the same operator and install lock. The token
            staging directory is cleaned in that stage before host preparation and after its final verdict.
  An elevated stage reads child stdout and stderr separately so it can retain the final verdict.
  -Reset (a first install only, no resident on the host): the install stage runs first-install-host.ps1 -Reset, which removes what this
  host preparation made and nothing else.
  -StaleReinstall (an ELEVATED window; a node whose debug installation a formal upgrade has replaced): after steps 1-3 it copies
  the node's present facts into C:\ProgramData\CluedFleetDebug\recovery\<operation>\approval.json and the assets into its assets\
  (New-FleetStaleReinstallApproval, in package-lifecycle.ps1; everything that differs is refused at once, before anything is written), then runs that copy
  of this file with -StaleReinstallApproval, the formal lane, whose checks are the ones that decide. -ZeroNodeConsent is the
  operator's consent to CI being unavailable when this is the only healthy node. Interrupted: the same command again.
  A declined UAC prompt is UAC_DECLINED (nothing elevated ran); in a normal window it waits for the owner to leave and come back, then
  runs the same command again. An elevated run that has not ended within its limit is
  ELEVATED_RUN_STILL_RUNNING (nothing is killed). A stage's terminating exception is kept in its result with its message (L4) and its
  temporary copies are removed in every case. The last line printed is one JSON object: {status, step, code?, detail?, workDir}.
#>
param([string]$From, [string]$DebugFrom, [string]$DebugPublisherSid, [string]$DebugBase,
  [ValidateSet('', 'install', 'debug-round', 'debug-worker')][string]$Stage = '', [string]$Result, [string]$Tar, [string]$ArchiveSha256,
  [string]$PrereqDirectory, [string]$PrereqManifest, [string]$PrereqManifestSha256, [string]$KitSha256, [string]$ToolchainNodeSha256, [string]$RegistrarSha256,
  [string]$ExpectedOperatorSid, [string]$Kit, [string]$ControllerNode,
  [ValidateSet('Install','Retire','Rollback')][string]$Action = 'Install',
  [ValidateSet('Fresh','Probe','Reinstall','Retire','Rollback')][string]$LifecycleMode = 'Probe',
  [string]$PreviewReceipt, [switch]$ZeroNodeConsent,
  [string]$AcceptanceFile, [string]$AcceptanceSha256, [string]$FirstInstallSums, [string]$FirstInstallSumsSha256, [switch]$Reset,
  [switch]$StaleReinstall, [string]$StaleReinstallApproval,
  [ValidatePattern('^[0-9a-f]{32}$')][string]$RecoveryOperation,
  [ValidatePattern('^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$')][string]$ReinstallOperation)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Web.Extensions   # JavaScriptSerializer (Windows PowerShell 5.1 does not load it by itself)
$env:PSModulePath = 'C:\Windows\System32\WindowsPowerShell\v1.0\Modules'
$CredentialDirectory = 'C:\ProgramData\CluedIndependentCI\first-install\credentials'
$WorkParent = 'C:\ProgramData\CluedBootstrap'
$ProtectedToolCache = 'C:\ProgramData\CluedBootstrapTools'
$FleetDebugRoot = 'C:\ProgramData\CluedFleetDebug'
$PowerShellExe = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$TarExe = 'C:\Windows\System32\tar.exe'
$Resident = 'tree/work/independent-ci-resident-v1'
$PrereqContract = 'clued.independent-ci.fleet-node-prereq-manifest/1'
$PrereqNames = @('node', 'python', 'git', 'ubuntu-rootfs', 'actions-runner', 'linux-node', 'wsl', 'gh', 'git-for-windows')
$AdminOnlySddl = 'O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
$InstallProgressRoot = 'C:\ProgramData\CluedInstallProgress'
$FleetDeliveryEntry = 'C:\ProgramData\CluedFleetDelivery\interactive.ps1'   # the delivery lane's installed entry (one source for its path)
$HostLimitSeconds = 4 * 3600      # P1: Windows features, WSL, accounts, the distribution, docker in it
$LauncherLimitSeconds = 6 * 3600  # Linux A (1800 s) + B (7200 s) + runner-quiet wait + verify, with margin

# ------------------------------------------------------------------ pure functions (test/test-bootstrap.ps1 runs them)
# A key of a parsed JSON object, or $null when it is not one (Dictionary's indexer throws on a missing key).
function Get-Key($d, [string]$k) { if ($d -is [Collections.IDictionary] -and ([Collections.IDictionary]$d).Contains($k)) { $d[$k] } else { $null } }
# A sums file: "<64 lower hex>  <name>" per line (LF or CRLF), a plain file name only (no path, no duplicate). An ordered map
# name -> hash; throws BOOTSTRAP_SUMS_REFUSED:<line> on anything else.
function Read-Sha256Sums([string]$text) {
  $map = [ordered]@{}
  foreach ($line in @($text -split "`r?`n")) {
    if ($line -ceq '') { continue }
    if ($line -cnotmatch '^([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9._+~-]{0,200})$') { throw ('BOOTSTRAP_SUMS_REFUSED:' + $line) }
    if ($map.Contains($Matches[2])) { throw ('BOOTSTRAP_SUMS_DUPLICATE:' + $Matches[2]) }
    $map[$Matches[2]] = $Matches[1]
  }
  $map
}
# The version from the one fleet-node-<v>.tar among the names; throws when there is not exactly one.
function Get-ReleaseVersion([string[]]$names) {
  $v = @($names | Where-Object { $_ -cmatch '^fleet-node-([A-Za-z0-9][A-Za-z0-9._+-]*)\.tar$' } | ForEach-Object { $_.Substring(11, $_.Length - 15) })
  if ($v.Count -ne 1) { throw ('BOOTSTRAP_NOT_ONE_ARCHIVE:' + $v.Count) }
  $v[0]
}
# What must be there for a version: the release's own assets always, the first-install assets for a first install.
function Get-RequiredAssets([string]$version, [bool]$firstInstall) {
  $t = 'fleet-node-' + $version
  $r = @("$t.tar", "$t.release.json", 'SHA256SUMS', "$t.bootstrap.ps1", "$t.prereq-manifest.json", "$t.acceptance.json")
  if ($firstInstall) { $r += @("$t.first-install-kit.json", "$t.first-install.SHA256SUMS") }
  , $r
}
# The asset set: every listed file present (in one sums file), every required one there; other files in the directory are not looked
# at. $prereqFiles is kept for callers that dot-source this across versions (drill/first-install-entry.ps1). Returns the codes.
function Test-AssetSet([string[]]$present, $sums, $firstSums, [string]$version, [bool]$firstInstall, [string[]]$prereqFiles) {
  $codes = @()
  $t = 'fleet-node-' + $version
  $listed = @{}
  foreach ($k in @($sums.Keys)) { $listed[$k] = 'release' }
  if ($null -ne $firstSums) { foreach ($k in @($firstSums.Keys)) { if ($listed.ContainsKey($k)) { $codes += ('ASSET_IN_BOTH_SUMS:' + $k) } else { $listed[$k] = 'first-install' } } }
  foreach ($n in @($listed.Keys)) { if (@($present) -cnotcontains $n) { $codes += ('ASSET_LISTED_NOT_PRESENT:' + $n) } }
  foreach ($n in (Get-RequiredAssets $version $firstInstall)) { if (@($present) -cnotcontains $n) { $codes += ('ASSET_REQUIRED_MISSING:' + $n) } }
  if ($null -ne $firstSums) { foreach ($k in @($firstSums.Keys)) { if ($k -cne "$t.first-install-kit.json" -and $k -cnotmatch '^role-image-[0-9a-f]{64}\.tar\.gz$') { $codes += ('FIRST_INSTALL_SUMS_NAMES_OTHER:' + $k) } } }
  foreach ($k in @($sums.Keys)) { if ($k -cmatch '^role-image-' -or $k -ceq "$t.first-install-kit.json") { $codes += ('RELEASE_SUMS_NAMES_FIRST_INSTALL_ASSET:' + $k) } }
  , @($codes | Sort-Object -Unique)
}
# The asset set's names among $present, in $present's order: those either sums file lists, and the few that lie there unlisted (the
# sums files, the acceptance, the prerequisite files the manifest names). Only these are copied on (-StaleReinstall).
function Get-AssetSetNames([string[]]$present, $sums, $firstSums, [string]$version, [string[]]$prereqFiles) {
  $t = 'fleet-node-' + $version
  $known = @('SHA256SUMS', "$t.acceptance.json", "$t.first-install.SHA256SUMS") + @($prereqFiles) + @($sums.Keys)
  if ($null -ne $firstSums) { $known += @($firstSums.Keys) }
  , @(@($present) | Where-Object { $known -ccontains $_ })
}
# The prerequisite manifest: exactly the seven items, each pinned (sha256 and bytes), an https URL, a plain file name, a known kind;
# the WSL package with its exact version; the docker closure as .deb files, each pinned (the drill VM's set, installed by dpkg from
# these files only: no apt resolution anywhere). Returns the codes; PREREQ_NOT_PINNED:<name> for what a coordinator has not pinned yet.
#   M6: $needed are the items this run fetches (Get-NeededPrereqs): only those must be pinned; the .debs only when $debsNeeded (a first
#   install). Every item's shape is checked whatever the run.
function Test-PrereqManifest($m, [string[]]$needed = $PrereqNames, [bool]$debsNeeded = $true) {
  $codes = @()
  if ((Get-Key $m 'contract') -cne $PrereqContract -or $null -eq (Get-Key $m 'items')) { return , @('PREREQ_MANIFEST_SHAPE') }
  $names = @()
  foreach ($i in @($m['items'])) {
    if ($i -isnot [Collections.IDictionary]) { $codes += 'PREREQ_ITEM_SHAPE'; continue }
    $name = [string](Get-Key $i 'name'); $names += $name
    if ($PrereqNames -cnotcontains $name) { $codes += ('PREREQ_UNKNOWN_ITEM:' + $name) }
    $b = Get-Key $i 'bytes'
    $pinned = ([string](Get-Key $i 'sha256') -cmatch '^[0-9a-f]{64}$') -and ($b -is [int] -or $b -is [long]) -and [long]$b -gt 0
    if (-not $pinned -and @($needed) -ccontains $name) { $codes += ('PREREQ_NOT_PINNED:' + $name) }
    # (an item not pinned yet may not name its URL either: the coordinator names both)
    if (($pinned -or $null -ne (Get-Key $i 'url')) -and [string](Get-Key $i 'url') -cnotmatch '^https://[A-Za-z0-9.-]+/[^\s"''`]+$') { $codes += ('PREREQ_URL:' + $name) }
    if ([string](Get-Key $i 'fileName') -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._+~-]{0,200}$') { $codes += ('PREREQ_FILE_NAME:' + $name) }
    if (@('zip', 'exe', 'msi', 'wsl', 'tar.gz', 'tar.xz') -cnotcontains [string](Get-Key $i 'kind')) { $codes += ('PREREQ_KIND:' + $name) }
    if ((Get-Key $i 'kind') -ceq 'zip') {
      $max = Get-Key $i 'maxEntryPathLength'
      if (-not (($max -is [int] -or $max -is [long]) -and $max -gt 0 -and $max -le [int]::MaxValue)) { $codes += ('PREREQ_ZIP_MAX_ENTRY_PATH_LENGTH:' + $name) }
    }
    if ($name -ceq 'wsl' -and [string](Get-Key $i 'version') -cnotmatch '^\d+\.\d+\.\d+\.\d+$') { $codes += 'PREREQ_WSL_VERSION' }
  }
  foreach ($n in $PrereqNames) { if (@($names | Where-Object { $_ -ceq $n }).Count -ne 1) { $codes += ('PREREQ_ITEM_NOT_ONCE:' + $n) } }
  if (-not $debsNeeded) { return , @($codes) }
  $debs = @(Get-Key $m 'debs' | Where-Object { $null -ne $_ })
  if ($debs.Count -lt 1) { $codes += 'PREREQ_DEBS_SHAPE' }
  foreach ($d in $debs) {
    $pkg = [string](Get-Key $d 'package')
    if ($pkg -cnotmatch '^[a-z0-9][a-z0-9.+-]{0,100}$' -or [string](Get-Key $d 'version') -cnotmatch '^[A-Za-z0-9.+:~-]{1,100}$') { $codes += ('PREREQ_DEB_SHAPE:' + $pkg); continue }
    if ([string](Get-Key $d 'fileName') -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._+~-]{0,200}\.deb$') { $codes += ('PREREQ_DEB_FILE_NAME:' + $pkg) }
    if ([string](Get-Key $d 'url') -cnotmatch '^https?://[A-Za-z0-9.-]+/[^\s"''`]+\.deb$') { $codes += ('PREREQ_DEB_URL:' + $pkg) }   # by its sha256: the archive serves http
    $b = Get-Key $d 'bytes'
    if ([string](Get-Key $d 'sha256') -cnotmatch '^[0-9a-f]{64}$' -or -not (($b -is [int] -or $b -is [long]) -and [long]$b -gt 0)) { $codes += ('PREREQ_NOT_PINNED:deb:' + $pkg) }
  }
  , @($codes)
}
# The last JSON object a child printed: its last line when that parses, else the text from the last line that begins with '{' (the
# launcher prints its terminal as an indented object). $null when there is none.
function Get-LastJsonLine([string]$text) {
  if ($null -eq $text) { return $null }
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer; $js.MaxJsonLength = 16777216
  $lines = @($text -split "`r?`n" | Where-Object { $_.Trim() })
  if ($lines.Count -eq 0) { return $null }
  $o = $null
  try { $o = $js.DeserializeObject($lines[$lines.Count - 1]) } catch { $o = $null }
  if ($o -isnot [Collections.IDictionary]) {
    $at = -1; for ($i = $lines.Count - 1; $i -ge 0; $i--) { if ($lines[$i] -ceq '{') { $at = $i; break } }
    if ($at -ge 0) { try { $o = $js.DeserializeObject((@($lines[$at..($lines.Count - 1)]) -join "`n")) } catch { $o = $null } }
  }
  if ($o -is [Collections.IDictionary]) { $o } else { $null }
}
# M3: a path handed on is a drive path of letters, digits, '.', '_', '-' only (no blank, no quote, no '..', no trailing '\').
function Test-SafePath([string]$p) { $p -cmatch '^[A-Za-z]:(?:\\[A-Za-z0-9_-][A-Za-z0-9._-]*)+$' -and ($p.Split('\') -cnotcontains '..') }
# M3: any other argument value: a word of letters, digits, '.', '_', '-', ':' or '\'; one with ':' or '\' must be a safe path.
function Test-SafeArgument([string]$v) {
  if ($v -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._:\\-]{0,500}$') { return $false }
  if ($v.Contains('\') -or $v.Contains(':')) { return (Test-SafePath $v) }
  $true
}
# M3: the elevated command line: -File <this script> and named arguments one by one (pairs), every value inside the whitelist. No value
# is ever part of code text; Start-Process joins them with blanks and none can hold one.
function Get-ElevatedArguments([string]$scriptFile, [string[]]$named, [string[]]$switches = @()) {
  if (-not (Test-SafePath $scriptFile)) { throw ('BOOTSTRAP_ELEVATED_ARGUMENT_REFUSED:' + $scriptFile) }
  $a = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $scriptFile)
  if (@($named).Count % 2) { throw 'BOOTSTRAP_ELEVATED_ARGUMENT_REFUSED:pairs' }
  for ($i = 0; $i -lt @($named).Count; $i += 2) {
    if ($named[$i] -cnotmatch '^-[A-Z][A-Za-z0-9]{1,40}$') { throw ('BOOTSTRAP_ELEVATED_ARGUMENT_REFUSED:' + $named[$i]) }
    if (-not (Test-SafeArgument $named[$i + 1])) { throw ('BOOTSTRAP_ELEVATED_ARGUMENT_REFUSED:' + $named[$i + 1]) }
    $a += @($named[$i], $named[$i + 1])
  }
  foreach ($s in @($switches)) { if ($s -cnotmatch '^-[A-Z][A-Za-z0-9]{1,40}$') { throw ('BOOTSTRAP_ELEVATED_ARGUMENT_REFUSED:' + $s) }; $a += $s }
  , $a
}
# True when an exception is the UAC prompt declined (ERROR_CANCELLED 1223), however PowerShell wrapped it.
function Test-UacDeclined($err) {
  $e = $err
  while ($null -ne $e) { if ($e -is [ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 1223) { return $true }; $e = $e.InnerException }
  $false
}
# L1: an expansion is complete only when its marker holds the sha256 of what was expanded.
function Get-ExtractState([string]$dir, [string]$sourceSha256) {
  if (-not [IO.Directory]::Exists($dir)) { return 'absent' }
  if ([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint) { return 'incomplete' }
  $marker = Join-Path $dir '.bootstrap-complete'
  if ([IO.File]::Exists($marker) -and -not ([IO.File]::GetAttributes($marker) -band [IO.FileAttributes]::ReparsePoint) -and
      ([IO.File]::ReadAllText($marker)).Trim() -ceq $sourceSha256) { 'complete' } else { 'incomplete' }
}
# L4: a stage's terminating exception, kept with its message and type.
function Get-StageFailure([string]$stage, $exception) {
  $message = [string]$exception.Message
  $code = if ($exception.Data.Contains('StageFailureCode')) { $exception.Data['StageFailureCode'] }
    elseif ($message -cmatch '^([A-Z][A-Z0-9_]+)(?::|$)') { $Matches[1] }
    else { 'BOOTSTRAP_STAGE_FAILED' }
  $failure = [ordered]@{ status = 'BOOTSTRAP_STAGE_FAILED'; stage = $stage; code = $code; message = $message; type = $exception.GetType().FullName }
  if ($code -ceq 'FLEET_WSL_CLEANUP_ENTRY_REFUSED' -and $exception.Data.Contains('FleetWslCleanupEntries')) {
    $names = $exception.Data['FleetWslCleanupEntries']
    $failure.detail = @{ found = @($names | Select-Object -First 30 | ForEach-Object { Protect-FleetDebugText $_ }); foundCount = $names.Count }
  }
  if ($exception.Data.Contains('FleetResidualWriters')) {
    $left = $exception.Data['FleetResidualWriters']
    $failure.detail = @{ services = @($left.services); tasks = @($left.tasks); processCount = @($left.processes).Count
      processes = @($left.processes | Select-Object -First 30 | ForEach-Object {
        @{ pid = $_.pid; parent = $_.parent; started = $_.started; reason = $_.reason; ended = $_.end
          image = Protect-FleetDebugText $_.image; command = Protect-FleetDebugText $_.command } }) }
  }
  if ($exception.Data.Contains('FleetWslCleanupRows')) {
    $failure.detail = @{ rows = @($exception.Data['FleetWslCleanupRows'] | Select-Object -First 30 | ForEach-Object {
      @{ owner = $_.owner; name = $_.name; kind = $_.kind; exitCode = $_.exitCode; code = $_.code; path = Protect-FleetDebugText ([string]$_.path) } }) }
  }
  if ($exception.Data.Contains('FleetDebugResumeCheck')) { $failure.detail = $exception.Data['FleetDebugResumeCheck'] }
  if ($exception.Data.Contains('FleetDebugResumeChecks')) { $failure.checks = $exception.Data['FleetDebugResumeChecks'] }
  if ($exception.Data.Contains('FleetRefusalLines')) { $failure.codes = $exception.Data['FleetRefusalCodes']; $failure.refusals = $exception.Data['FleetRefusalLines'] }
  $failure
}
function Stop-StageWithCause([string]$code, [string]$cause) {
  if ($cause) { $code += ':' + $cause }
  $exception = [InvalidOperationException]::new($code)
  $exception.Data['StageFailureCode'] = $code
  throw $exception
}

function Protect-FleetDebugText([string]$text) {
  # Free-form error messages sometimes contain arguments, headers or opaque credentials.
  # Keep the type and location even when the message cannot be published.
  if ($text -match '(?im)-----BEGIN |\b(?:bearer|basic)\s+\S|(?:clued_bnd_|clued_hbt_|gh[pousr]_|github_pat_|sb_secret_|sbp_|AKIA|eyJ)[A-Za-z0-9_-]{8,}|\b[a-f0-9]{64}\b|https?://[^\s/]+@|https?://[^\s''"]+\?|\b(?:authorization|apikey|authHash|[A-Za-z0-9_-]*(?:token|password|secret|lease[ _-]?key|private[ _-]?key|app[ _-]?key))["'']?\s*[:=]|^\s*[A-Z_][A-Z0-9_]*=') {
    return '[redacted]'
  }
  if ($text.Length -gt 4096) { return $text.Substring(0,4096) + ' [truncated]' }
  $text
}

function Get-FleetDebugErrorDetails($record) {
  $chain = @(for ($cause = $record.Exception; $cause; $cause = $cause.InnerException) {
    @{type=$cause.GetType().FullName; message=(Protect-FleetDebugText $cause.Message); hresult=$cause.HResult}
  })
  $position = $record.InvocationInfo
  [ordered]@{ exceptionChain=$chain; scriptStackTrace=(Protect-FleetDebugText $record.ScriptStackTrace)
    invocationInfo=$(if ($position) {
      @{scriptName=(Protect-FleetDebugText $position.ScriptName)
        scriptLineNumber=$position.ScriptLineNumber; offsetInLine=$position.OffsetInLine}
    }) }
}

function ConvertTo-FleetDebugDiagnostic($value, [int]$depth = 0, [int]$listLimit = 30) {
  if ($depth -ge 12) { return '[truncated]' }
  if ($value -is [Collections.IDictionary]) {
    # Stage output can contain child stdout, credential records and env maps.
    # Project diagnostic fields only, even inside nested verdicts.
    $hiveCopyReadKeys = @('hiveCopyReads')
    $kept = [ordered]@{}
    foreach ($key in @('contract','status','stage','step','name','started','at','archiveReadyAt','importedAt','ms','result','code','codes','rejectCode','message','type','hresult',
        'error','diagnosticError','exceptionChain','scriptStackTrace','invocationInfo','scriptName','scriptLineNumber','offsetInLine',
        'child','exit','timedOut','pid','last','detail','found','foundCount','path','distro','target','why','next','completed','stderrCode',
        'stepTail','cleanupError','items','rows','owner','kind',
        'verify','companion','companionHeadless','linux','pause','notOk','launcherTail','launcherTerminal','sourcePosition',
        'inventoryFailures','evidenceError','ran','failed','fellBack','earlierPendingFellBack','qualified','manualRecovery',
        'preflight','refusals','wsl','source','target','distribution','imported','importResult','importWatch','importDiagnostic',
        'registrar','registrarDetail','task','taskRun','qualification','mode','state','lastTaskResult','instances','enginePid',
        'instanceGuid','enabled','lastRunTime','nextRunTime','numberOfMissedRuns','fallbackError',
        'before','after','returned','runError','transitions','startedAfterMs','endedAfterMs','instancesUnreadable',
        'supervisorCounts','looks','supervisors','children','processLooks','supervisorCount','supervisor','exits','generation','ranSeconds',
        'lastRefusal','failure','parentPid','sessionId','created','configSha256Matches','entryMatches','imagePathMatches','commandLineReadable',
        'startupPaths','adminOwner','untrustedWriter','denyAces','companionReadExecuteAce','companionModifyAce',
        'memory','waitSeconds','runnerQuiet','confirmed','verified',
        'vmShutdown','exclusiveFileConfirmed','vhdxRelease','phase','refusal','client','file','readable','commands','ok','problems','logonType',
        'exitCode','registration','matches','basePathMatches','truncated','finishedAt','identity',
        'userHiveLoaded','resumed','runs','pinned','installedPackage','install','train','paused','index',
        'installedCommit','installedArchiveSha256','sourceSha256','receiptSha256','sourceSha','packageHead','postSwitchVerify',
        'evidence','originalRc','retryRc','retrySucceeded','copyRc','copySucceeded','copyDirectory','copyDeleteError',
        'shareRead','hku','hkuError','hivelist','hivelistError','profileList','profileListError','caller','callerError','files') + $hiveCopyReadKeys) {
      $field = $value[$key]
      if ($null -ne $field) {
        $limit = if ($key -in @('processLooks','exits')) { 50 } else { 30 }
        $kept[$key] = ConvertTo-FleetDebugDiagnostic $field ($depth + 1) $limit
      }
    }
    $launch = Get-Key $value 'launch'
    if ($launch -is [Collections.IDictionary]) {
      # Only these public pins and the fixed installed paths can bypass the
      # free-text redactor (the entry path contains a 64-hex generation).
      $generation = Get-Key $launch 'generation'
      $configSha = Get-Key $launch 'configSha256'
      $entry = Get-Key $launch 'entry'
      $nodeExe = Get-Key $launch 'nodeExe'
      $fixed = 'C:\ProgramData\CluedIndependentCI\resident'
      $kept['launch'] = [ordered]@{
        generation = $(if (($generation -is [int] -or $generation -is [long]) -and $generation -gt 0) { $generation })
        configSha256 = $(if ($configSha -is [string] -and $configSha -cmatch '^[0-9a-f]{64}\z') { $configSha })
        entry = $(if ($entry -is [string] -and $entry -imatch ('\A' + [regex]::Escape($fixed) + '\\resident\\[0-9a-f]{64}\\src\\companion-main\.mjs\z')) { $entry })
        nodeExe = $(if ($nodeExe -is [string] -and $nodeExe -ieq ($fixed + '\runtime\node.exe')) { $nodeExe })
      }
    }
    foreach ($key in @('installedArchiveSha256','sourceSha256','receiptSha256','sourceSha','packageManifestSha256','planSha256')) {
      $digest = Get-Key $value $key
      if ($digest -is [string] -and $digest -cmatch '^[a-f0-9]{64}$') { $kept[$key] = $digest }
    }
    $checks = Get-Key $value 'checks'
    if ($checks -is [Collections.IDictionary]) {
      $kept['checks'] = @(foreach ($name in $checks.Keys) {
        if ($name -cnotmatch '^[a-zA-Z0-9._-]{1,90}$') { continue }
        $check = ConvertTo-FleetDebugDiagnostic $checks[$name] ($depth + 1)
        if ($check -is [Collections.IDictionary]) { $check['name'] = $name; $check }
      })
    }
    if ((Get-Key $value 'code') -cmatch '^(DIRECTORY|FILE)_ACL_(NOT_THE_WANTED|REPAIR_FAILED|READBACK)$' -and
        $kept['detail'] -is [Collections.IDictionary]) {
      $detail = Get-Key $value 'detail'
      foreach ($key in @('actual','want')) {
        $sddl = Get-Key $detail $key
        if ($sddl -is [string]) { $kept['detail'][$key] = Protect-FleetDebugText $sddl }
      }
    }
    $checkCode = '^FLEET_DEBUG_(?:(?:COMPANION_RESUME_SUBJECT|PAUSE)_CHANGED|REPLACEMENT_UNCONFIRMED):[A-Z][A-Z0-9_]+$'
    if ((Get-Key $value 'code') -cmatch $checkCode) {
      $detail = Get-Key $value 'detail'
      $field = Get-Key $detail 'field'
      if ($field -is [string] -and $field -cmatch '^[a-zA-Z][a-zA-Z0-9_.]+$') {
        $check = [ordered]@{field=$field}
        foreach ($key in @('actual','expected')) {
          $observed = Get-Key $detail $key
          # These fields contain public integrity pins. Other strings still
          # pass through the normal credential filter.
          $check[$key] = if ($field -cmatch '(?:Sha(?:256)?|sha256)$' -and
              $observed -is [string] -and $observed -cmatch '^[a-f0-9]{64}$') { $observed }
            elseif ($observed -is [string]) { Protect-FleetDebugText $observed }
            elseif ($observed -is [ValueType]) { $observed }
        }
        $kept['detail'] = $check
      }
      if ($checks -is [Collections.IList]) {
        $kept['checks'] = @(foreach ($row in $checks) {
          $code = Get-Key $row 'code'
          if ($code -cnotmatch $checkCode) { continue }
          $safe = ConvertTo-FleetDebugDiagnostic @{code=$code;detail=$row} ($depth + 1)
          if (Get-Key $safe 'detail') { $safe.detail['code'] = $code; $safe.detail }
        })
      }
    }
    if ((Get-Key $value 'code') -ceq 'FLEET_DEBUG_COMPANION_RESUME_REPLACED') {
      $detail = Get-Key $value 'detail'
      $kept['detail'] = [ordered]@{classification='Replaced';generation=(Get-Key $detail 'generation')}
      foreach ($key in @('previousReceiptSha256','installReceiptSha256','currentSha256','replacementOperationId','grantId')) {
        $pin = Get-Key $detail $key
        if ($pin -is [string] -and $pin -cmatch '^(?:[a-f0-9]{64}|[a-f0-9-]{36})$') { $kept.detail[$key] = $pin }
      }
    }
    return $kept
  }
  if ($value -is [string]) { return (Protect-FleetDebugText $value) }
  if ($value -is [Collections.IList]) {
    return ,@(foreach ($entry in ($value | Select-Object -First $listLimit)) {
      ConvertTo-FleetDebugDiagnostic $entry ($depth + 1)
    })
  }
  if ($value -is [ValueType]) { $value }
}

function Get-FleetDebugLogTail([string[]]$lines) {
  foreach ($line in ($lines | Select-Object -Last 30)) {
    if ($line.Length -gt 65536 -or -not $line.TrimStart().StartsWith('{')) { continue }
    $entry = ConvertTo-FleetDebugDiagnostic (Get-LastJsonLine $line)
    if ($entry -and $entry.Count) { $entry }
  }
}

function Read-FleetDebugReport($item) {
  if ($item.PSIsContainer -or $item.LinkType -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      $item.Length -gt 16MB) { return }
  Get-LastJsonLine ([IO.File]::ReadAllText($item.FullName))
}

function Copy-FleetDebugLauncherReports([string]$source, [string]$target) {
  Assert-FleetDeliveryTrust $source
  [void][IO.Directory]::CreateDirectory($target)
  foreach ($directory in @($source, (Join-Path $source 'progress'))) {
    if (-not [IO.Directory]::Exists($directory)) { continue }
    Assert-FleetDeliveryTrust $directory
    $destination = if ($directory -ceq $source) { $target } else { Join-Path $target 'progress' }
    [void][IO.Directory]::CreateDirectory($destination)
    foreach ($item in (Get-ChildItem -LiteralPath $directory -File -Force)) {
      if ($item.Name -cnotmatch '^(?:[A-Za-z0-9._-]+(?:-report|\.stdout)|[0-9]{3}-[A-Za-z0-9_-]+|terminal|intent|install-receipt|linux-version-facts|ci-connection-after-install)\.json$') { continue }
      $report = try { Read-FleetDebugReport $item } catch { $null }
      $safe = if ($report) { ConvertTo-FleetDebugDiagnostic $report } else { @{status='FLEET_DEBUG_REPORT_UNREADABLE'} }
      [IO.File]::WriteAllText((Join-Path $destination $item.Name), (ConvertTo-JsonLine $safe -Progress))
    }
  }
}

function Write-FleetDebugFailure($verdict, $bootstrapTail, [string]$hostLog, [string]$launcherOutput, [string[]]$savedHostTail = @()) {
  $results = Join-Path $FleetDebugRoot 'results'
  foreach ($path in @($FleetDebugRoot, $results)) { Assert-FleetDeliveryTrust $path }
  # The running session already grants its publisher read-only inheritance
  # here, including when the publisher and the elevated operator differ.
  $directory = Join-Path $results ('failure-' + [Guid]::NewGuid().ToString('N') + '.detail')
  [void][IO.Directory]::CreateDirectory($directory)
  $hostLogError = $null
  $hostTail = if ($savedHostTail.Count) { Get-FleetDebugLogTail $savedHostTail }
  elseif ($hostLog -and [IO.File]::Exists($hostLog)) {
    try { Get-FleetDebugLogTail @(Get-Content -LiteralPath $hostLog -Encoding UTF8 -Tail 30) }
    catch { $hostLogError = $_.Exception.GetType().FullName }
  }
  $evidence = [ordered]@{ contract='clued.independent-ci.fleet-debug-failure/1'
    verdict=(ConvertTo-FleetDebugDiagnostic $verdict)
    logs=@{bootstrap=@(Get-FleetDebugLogTail $bootstrapTail); host=@($hostTail); hostLogError=$hostLogError} }
  $child = Get-Key $verdict 'child'
  $safeChild = Get-Key $evidence.verdict 'child'
  if ($child -is [Collections.IDictionary] -and $safeChild -is [Collections.IDictionary]) {
    foreach ($key in @('exit','timedOut','stderrCode','sourcePosition','type')) {
      if (-not $safeChild.Contains($key) -and ([Collections.IDictionary]$child).Contains($key)) { $safeChild[$key] = $null }
    }
    $safeChild['evidenceDirectory'] = Get-FleetDebugEvidenceDirectory (Get-Key $child 'evidenceDirectory')
  }
  if ($launcherOutput -and [IO.Directory]::Exists($launcherOutput)) {
    try { Copy-FleetDebugLauncherReports $launcherOutput (Join-Path $directory 'launcher') }
    catch { $evidence.verdict['evidenceError'] = $_.Exception.GetType().FullName }
  }
  if (Get-Key $verdict 'installedCommit') {
    $report = Get-Key (Get-Key $evidence.verdict 'launcherTerminal') 'companionHeadless'
    if ($report) {
      [IO.File]::WriteAllText((Join-Path $directory 'companion-headless-retry-report.json'), (ConvertTo-JsonLine $report -Progress))
    }
  }
  $file = Join-Path $directory 'verdict.json'
  $json = ConvertTo-JsonLine $evidence -Progress
  if ((Get-Key (Get-LastJsonLine $json) 'contract') -cne $evidence.contract) { throw 'FLEET_DEBUG_EVIDENCE_NOT_SERIALIZED' }
  [IO.File]::WriteAllText(($file + '.pending'), $json)
  [IO.File]::Move(($file + '.pending'), $file)
  $directory
}

function Get-FleetDebugEvidenceDirectory($path) {
  if ($path -isnot [string]) { return }
  $prefix = [regex]::Escape((Join-Path $FleetDebugRoot 'results'))
  if ($path -match ('\A' + $prefix + '\\failure-[a-f0-9]{32}\.detail\z') -and
      [IO.Directory]::Exists($path)) { $path }
}

function Get-FleetDebugStepRecord($entry) {
  $name = Get-Key $entry 'name'
  $result = Get-Key $entry 'result'
  if ($name -isnot [string] -or $name -cnotmatch '\A[A-Za-z][A-Za-z0-9_-]{0,79}\z' -or
      (Protect-FleetDebugText $name) -cne $name -or $result -cnotin @('started','ok','failed')) { return }
  $code = Get-Key $entry 'code'
  if (-not $code) { $code = Get-Key $entry 'rejectCode' }
  if ($code -isnot [string] -or $code -cnotmatch '\A[A-Z][A-Z0-9_]{1,90}(?::[A-Z][A-Z0-9_]{1,90})?\z' -or
      (Protect-FleetDebugText $code) -cne $code) { $code = $null }
  [ordered]@{name=$name; result=$result; code=$code}
}

function Get-FleetDebugChildFailure($run, [string]$step, [string[]]$outputLines = @()) {
  $tail = [Collections.Generic.Queue[object]]::new()
  $directory = $null
  $last = $run.last
  # Inspect structured records only. Raw stdout/stderr can contain secrets.
  foreach ($line in (([string]$run.stdout -split "`r?`n") + $outputLines)) {
    if ($line.Length -gt 65536 -or -not $line.TrimStart().StartsWith('{')) { continue }
    $entry = Get-LastJsonLine $line
    $record = Get-FleetDebugStepRecord $entry
    if ($record) {
      if ($tail.Count -eq 12) { $null = $tail.Dequeue() }
      $tail.Enqueue($record)
    }
    $prior = Get-FleetDebugEvidenceDirectory (Get-Key $entry 'evidenceDirectory')
    if ($prior) { $directory = $prior }
  }
  $prior = Get-FleetDebugEvidenceDirectory (Get-Key $last 'evidenceDirectory')
  if ($prior) { $directory = $prior }
  $steps = $tail.ToArray()
  $reportedStep = Get-Key $last 'step'
  if ($reportedStep -cmatch '\A[A-Za-z][A-Za-z0-9_-]{0,79}\z' -and
      (Protect-FleetDebugText $reportedStep) -ceq $reportedStep) { $step = $reportedStep }
  elseif ($steps.Count) { $step = $steps[-1].name }
  $reportedCode = Get-Key $last 'code'
  $code = if ($run.timedOut) { 'FLEET_DEBUG_STAGE_TIMEOUT' }
    elseif ($run.stderrCode) { ($run.stderrCode -split ':', 2)[0] }
    elseif ($reportedCode -cmatch '\A[A-Z][A-Z0-9_]{1,90}(?::[A-Z][A-Z0-9_]{1,90})?\z' -and
        (Protect-FleetDebugText $reportedCode) -ceq $reportedCode) { $reportedCode }
    elseif ($steps.Count -and $steps[-1].result -ceq 'failed') { $steps[-1].code }
  if (-not $code) { $code = 'FLEET_DEBUG_STAGE_UNCONFIRMED' }
  [ordered]@{status='BOOTSTRAP_STAGE_FAILED'; step=$step; code=$code
    child=[ordered]@{exit=$run.exit; timedOut=$run.timedOut; stderrCode=$run.stderrCode
      sourcePosition=$run.stderr; type=$run.stderrType; stepTail=$steps; evidenceDirectory=$directory} }
}

function Test-FleetDebugRoundVerdict($run) {
  $last = $run.last
  if ($run.timedOut -or (Get-Key $last 'step') -cnotmatch '\A[A-Za-z][A-Za-z0-9_-]{0,79}\z') { return $false }
  if ((Get-Key $last 'status') -ceq 'FLEET_DEBUG_INSTALLED') { return $run.exit -eq 0 }
  (Get-Key $last 'status') -cin @('BOOTSTRAP_STAGE_FAILED','BOOTSTRAP_REFUSED','RESTART_THEN_RUN_THE_SAME_COMMAND') -and
    (Get-Key $last 'code') -cmatch '\A[A-Z][A-Z0-9_]{1,90}(?::[A-Z][A-Z0-9_]{1,90})?\z'
}

function Invoke-FleetDebugRound([scriptblock]$Run = { Invoke-Bootstrap -DebugRound }, [scriptblock]$Cleanup, [switch]$StreamSteps) {
  $script:FleetDebugStep = 'arguments'
  $script:FleetDebugHostOutput = $null
  $lines = [Collections.Generic.Queue[string]]::new()
  $errorRecord = $null
  $cleanupError = $null
  try {
    & $Run | ForEach-Object {
      if ($lines.Count -eq 30) { $null = $lines.Dequeue() }
      $lines.Enqueue([string]$_)
      if ($StreamSteps) {
        $entry = Get-LastJsonLine ([string]$_)
        $stepRecord = Get-FleetDebugStepRecord $entry
        if ($stepRecord) { ConvertTo-JsonLine $stepRecord -Progress }
        $directory = Get-FleetDebugEvidenceDirectory (Get-Key $entry 'evidenceDirectory')
        if ($directory) { ConvertTo-JsonLine @{evidenceDirectory=$directory} -Progress }
      }
    }
  } catch { $errorRecord = $_ }
  $last = Get-LastJsonLine ($lines.ToArray() -join "`n")
  # Capture the host log while the worker still owns its scratch directory.
  # Cleanup errors are recorded independently of the installation verdict.
  if ($null -eq $errorRecord -and (Get-Key $last 'status') -ceq 'FLEET_DEBUG_INSTALLED') {
    if (-not (Get-Key $last 'step')) { $last['step'] = $script:FleetDebugStep }
    if ((Get-Key $last 'installedCommit') -and -not (Get-FleetDebugEvidenceDirectory (Get-Key $last 'evidenceDirectory'))) {
      # An older session's result envelope binds commit/archive to the input.
      # The published evidence identifies the bytes that actually stayed installed.
      try { $last['evidenceDirectory'] = Write-FleetDebugFailure $last $lines.ToArray() $script:FleetDebugHostOutput (Get-Key $last 'launcherOutput') }
      catch {
        $last['status'] = 'BOOTSTRAP_STAGE_FAILED'
        $last['code'] = 'FLEET_DEBUG_EVIDENCE_WRITE_FAILED'
        $last['error'] = Get-FleetDebugErrorDetails $_
      }
      if ($last['status'] -ceq 'FLEET_DEBUG_INSTALLED') {
        [void]$last.Remove('launcherOutput')
        [void]$last.Remove('launcherTerminal')
      }
    }
  } elseif (-not (Get-Key $last 'status') -or ($errorRecord -and (Get-Key $last 'status') -cne 'BOOTSTRAP_REFUSED')) {
    $last = if ($errorRecord) { Get-StageFailure $script:FleetDebugStep $errorRecord.Exception }
      else { @{status='BOOTSTRAP_STAGE_FAILED'; code='FLEET_DEBUG_STAGE_UNCONFIRMED'} }
  }
  if ($errorRecord) { $last['error'] = Get-FleetDebugErrorDetails $errorRecord }
  if (-not (Get-Key $last 'step')) { $last['step'] = $script:FleetDebugStep }
  $code = Get-Key $last 'code'
  if ((Get-Key $last 'status') -ceq 'RESTART_THEN_RUN_THE_SAME_COMMAND') { $code = 'RESTART_THEN_RUN_THE_SAME_COMMAND' }
  if ($code -cnotmatch '^[A-Z][A-Z0-9_]{1,90}(?::[A-Z][A-Z0-9_]{1,90})?$') { $code = 'FLEET_DEBUG_STAGE_UNCONFIRMED' }
  $installed = $last['status'] -ceq 'FLEET_DEBUG_INSTALLED'
  $result = if ($installed) { $last } else {
    $last['code'] = $code
    [ordered]@{status=$last['status']; code=$code; step=$last['step']; evidenceDirectory=(Get-FleetDebugEvidenceDirectory (Get-Key $last 'evidenceDirectory'))}
  }
  $hostTail = @()
  if ($Cleanup) {
    $hostLog = $script:FleetDebugHostOutput
    if ($hostLog -and [IO.File]::Exists($hostLog)) {
      try { $hostTail = @(Get-Content -LiteralPath $hostLog -Encoding UTF8 -Tail 30) } catch { $last['evidenceError'] = $_.Exception.GetType().FullName }
    }
    try { & $Cleanup } catch { $cleanupError = Get-FleetDebugErrorDetails $_ }
  }
  if ($cleanupError) {
    $last['cleanupError'] = $cleanupError
    if ($installed) {
      $result = [ordered]@{status='BOOTSTRAP_STAGE_FAILED'; code='FLEET_DEBUG_WORK_CLEANUP_FAILED'; step=$last['step']; evidenceDirectory=$null}
    }
  }
  if ((-not $installed -or $cleanupError) -and -not $result.evidenceDirectory) {
    try {
      $result.evidenceDirectory = Write-FleetDebugFailure $last $lines.ToArray() $script:FleetDebugHostOutput (Get-Key $last 'launcherOutput') $hostTail
    } catch { $result.evidenceError = $_.Exception.GetType().FullName }
  }
  ConvertTo-JsonLine $result -Progress
}

# The running session can only consume the final line of debug-round.
# Supervise the worker inside these delivery bytes so an exit cannot strand
# that older session without a verdict.
function Invoke-FleetDebugRoundProcess([string]$entry, [string]$snapshot) {
  Invoke-FleetDebugRound {
    $workerArgs = Get-ElevatedArguments $entry @('-Stage','debug-worker','-From',$snapshot)
    $worker = Invoke-StageChild $PowerShellExe $workerArgs 0 $null @{ NODE_OPTIONS=''; NODE_PATH='' }
    $verdict = if (Test-FleetDebugRoundVerdict $worker) { $worker.last }
      else { Get-FleetDebugChildFailure $worker 'arguments' }
    ConvertTo-JsonLine $verdict -Progress
  }
}

# M4: the elevated stage runs as the operator who started the bootstrap, or not at all (a UAC prompt answered with another account).
function Test-StageOperator([string]$actualSid, [string]$expectedSid) {
  if ($expectedSid -cnotmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') { return 'EXPECTED_OPERATOR_SID_REQUIRED' }
  if ($actualSid -cne $expectedSid) { return 'ELEVATED_ACCOUNT_IS_NOT_THE_OPERATOR' }
  $null
}

function Assert-FleetDeliveryTrust([string]$path) {
  $item = Get-Item -LiteralPath $path -Force
  $acl = Get-Acl -LiteralPath $path
  $manager = @('S-1-5-18','S-1-5-32-544')
  $sid = [Security.Principal.SecurityIdentifier]
  # Include generic rights in addition to the concrete write and delete rights.
  $mutation = 0x500d0156
  $unsafe = @($acl.GetAccessRules($true, $true, $sid) | Where-Object {
    $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -cnotin $manager -and
      ([int]$_.FileSystemRights -band $mutation)
  })
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      $acl.GetOwner($sid).Value -cnotin $manager -or $unsafe.Count) { throw 'FLEET_REINSTALL_ROOT_REFUSED' }
}

function Get-FleetReinstallEntryEvidence {
  $root = Join-Path $FleetResources.ciRoot 'resident'
  $delivery = 'C:\ProgramData\CluedFleetDelivery'
  $files = @((Join-Path $root 'upgrade\current.json'), (Join-Path $root 'install\install-receipt.json'))
  try {
    $hasDelivery = $null -ne (Get-FleetPathItem $delivery)
    $hasCurrent = $null -ne (Get-FleetPathItem $files[0])
    $hasReceipt = $null -ne (Get-FleetPathItem $files[1])
    if (-not ($hasCurrent -or $hasReceipt)) {
      if ($hasDelivery) { return @{ problem = 'FLEET_REINSTALL_ENTRY_CHANGED' } }
      return
    }
    foreach ($path in @($root, (Split-Path -Parent $files[0]), (Split-Path -Parent $files[1])) + $files) {
      Assert-FleetLocalPath $path
      Assert-FleetDeliveryTrust $path
    }
    $current = Read-FleetInstallReceipt $files[0]
    $receiptItem = Get-FleetPathItem $files[1]
    if ($receiptItem.PSIsContainer -or $receiptItem.LinkType -or $receiptItem.Length -lt 1 -or $receiptItem.Length -gt 1MB) {
      throw 'FLEET_REINSTALL_INSTALL_EVIDENCE_REFUSED'
    }
    $raw = [IO.File]::ReadAllBytes($files[1])
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = [BitConverter]::ToString($sha.ComputeHash($raw)).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    $receipt = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([Text.Encoding]::UTF8.GetString($raw))
    if ($current.contract -cne 'clued.independent-ci.resident-generation/1' -or
        $receipt.contract -cnotmatch '^clued\.independent-ci\.resident-install-receipt/[1-6]$' -or
        $current.installReceiptSha256 -cne $digest) {
      throw 'FLEET_REINSTALL_INSTALL_EVIDENCE_REFUSED'
    }
    if (-not $receipt.ContainsKey('fleetReinstallEntrySha256')) {
      if ($hasDelivery) { return @{ problem = 'FLEET_REINSTALL_ENTRY_CHANGED' } }
      return
    }
    $sid = Get-Key (Get-Key $receipt 'node') 'ownerSid'
    $account = Join-Path $root 'install\companion-account.json'
    if ($null -ne (Get-FleetPathItem $account)) {
      Assert-FleetLocalPath $account
      Assert-FleetDeliveryTrust $account
      $record = Read-FleetConnectionJson $account
      if ($record.contract -cne 'clued.independent-ci.companion-account/1') {
        return @{ problem = 'FLEET_REINSTALL_OPERATOR_REFUSED' }
      }
      $sid = $record.operatorSid
    }
    @{ entrySha256 = $receipt.fleetReinstallEntrySha256; operatorSid = $sid }
  } catch { @{ problem = 'FLEET_REINSTALL_INSTALL_EVIDENCE_REFUSED' } }
}

# Load an entry script's top-level functions and variable assignments only, never its param block (12-07: dot-sourcing the
# delivery entry emptied Invoke-Stage's $ExpectedOperatorSid). Same as package-lifecycle.ps1:373-383, 440-445.
function Get-FleetEntryFunctions([string]$path) {
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
  if ($errors.Count) { throw 'FLEET_REINSTALL_ENTRY_CHECK_FAILED' }
  $parts = New-Object Collections.Generic.List[string]
  foreach ($s in @($ast.EndBlock.Statements)) {
    if ($s -is [Management.Automation.Language.FunctionDefinitionAst]) { $parts.Add($s.Extent.Text); continue }
    if ($s -is [Management.Automation.Language.AssignmentStatementAst] -and
        $s.Left -is [Management.Automation.Language.VariableExpressionAst]) { $parts.Add($s.Extent.Text) }
  }
  [scriptblock]::Create(($parts -join [Environment]::NewLine))
}

function Get-FleetManualReinstallRecovery($context, [string]$entryScript, [switch]$CheckActiveStage) {
  $journal = Join-Path $FleetResources.journalRoot 'operation.json'
  $progress = Read-FleetManualRecoveryProgress $journal $context ${function:Assert-FleetDeliveryTrust}
  if ($progress -and $progress.mode -cin @('Fresh','Reinstall') -and -not (Get-Key $progress 'debugBaseSha256')) {
    if (Get-Key $progress 'recoveryApprovalSha256') { throw 'FLEET_STALE_REINSTALL_APPROVAL_REQUIRED' }
    if ($CheckActiveStage) {
      try {
        $running = [Threading.Mutex]::OpenExisting('Global\CluedIndependentCI.PackageLifecycle', 'Synchronize')
        $running.Dispose()
        throw 'FLEET_REINSTALL_IN_PROGRESS'
      } catch [Threading.WaitHandleCannotBeOpenedException] {
        # No elevated stage still holds the lifecycle mutex.
      } catch [UnauthorizedAccessException] { throw 'FLEET_REINSTALL_IN_PROGRESS' }
    }
    return $progress.operationId
  }
  $entry = Get-FleetReinstallEntryEvidence
  if (-not $entry) { return }
  if ($entry['problem']) { throw $entry.problem }
  if ($entry.operatorSid -cne $context.operatorSid) { throw 'FLEET_REINSTALL_OPERATOR_REFUSED' }
  if (-not [IO.File]::Exists($entryScript)) { throw 'FLEET_REINSTALL_ENTRY_CHECK_FAILED' }
  . (Get-FleetEntryFunctions $entryScript)
  Assert-FleetReinstallEntry $entry.operatorSid $entry.entrySha256
  throw 'FLEET_REINSTALL_BROKER_REQUIRED'
}

function New-FleetDebugDirectory([string]$path, [string]$reader = '', [string]$writer = '') {
  $access = $AdminOnlySddl
  if ($reader) { $access += "(A;OICI;0x1200a9;;;$reader)" }
  if ($writer) {
    $access += "(A;;0x1201bf;;;$writer)(A;OICIIO;0x1301bf;;;$writer)"
  }
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetSecurityDescriptorSddlForm($access)
  [void][IO.Directory]::CreateDirectory($path, $security)
  $item = Get-Item -LiteralPath $path -Force
  if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'FLEET_DEBUG_DIRECTORY_REFUSED' }
  if ($writer) {
    if ((Get-Acl -LiteralPath $path).GetOwner([Security.Principal.SecurityIdentifier]).Value -cnotin @('S-1-5-18','S-1-5-32-544')) {
      throw 'FLEET_DEBUG_INBOX_OWNER_REFUSED'
    }
  } else { Assert-FleetDeliveryTrust $path }
  Set-Acl -LiteralPath $path -AclObject $security
}

function Copy-FleetDebugSnapshot([string]$source, [string]$target, [string]$cache) {
  $folder = Get-Item -LiteralPath $source -Force
  if (-not $folder.PSIsContainer -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'FLEET_DEBUG_ROUND_REFUSED' }
  $manifest = Join-Path $source 'DEBUGSUMS'
  $item = Get-Item -LiteralPath $manifest -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 65536) { throw 'FLEET_DEBUG_SUMS_REFUSED' }
  $sums = Read-Sha256Sums ([IO.File]::ReadAllText($manifest))
  if ($sums.Count -gt 64) { throw 'FLEET_DEBUG_SUMS_REFUSED' }
  $version = Get-ReleaseVersion @($sums.Keys)
  $tag = 'fleet-node-' + $version
  if ($version -cnotmatch '^debug-[0-9a-f]{12}$') { throw 'FLEET_DEBUG_INPUT_REFUSED' }
  foreach ($name in $sums.Keys) {
    if ($name -cnotin @('debug-base.json','SHA256SUMS',"$tag.tar","$tag.release.json","$tag.bootstrap.ps1",
      "$tag.prereq-manifest.json","$tag.debug.json","$tag.first-install.SHA256SUMS")) { throw 'FLEET_DEBUG_ASSET_NAME_REFUSED' }
    $file = Join-Path $source $name
    $item = Get-Item -LiteralPath $file -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'FLEET_DEBUG_ASSET_REFUSED' }
    $null = Copy-ToWork $file $target $sums[$name]
  }
  $first = Read-Sha256Sums ([IO.File]::ReadAllText((Join-Path $target "$tag.first-install.SHA256SUMS")))
  $shared = Join-Path (Split-Path -Parent $source) 'assets'
  foreach ($name in $first.Keys) {
    if ($name -cne "$tag.first-install-kit.json" -and $name -cnotmatch '^role-image-[0-9a-f]{64}\.tar\.gz$') {
      throw 'FLEET_DEBUG_ASSET_NAME_REFUSED'
    }
    $digest = $first[$name]
    $cached = Join-Path $cache $digest
    if (-not [IO.File]::Exists($cached)) {
      foreach ($file in @($shared, (Join-Path $shared $digest))) {
        if ((Get-Item -LiteralPath $file -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'FLEET_DEBUG_ASSET_REFUSED' }
      }
      $pending = $cached + '.pending'
      [IO.File]::Copy((Join-Path $shared $digest), $pending, $true)
      if ((Sha256File $pending) -cne $digest) { throw 'FLEET_DEBUG_ASSET_HASH_MISMATCH' }
      [IO.File]::Move($pending, $cached)
    }
    # Both paths are inside administrator-owned directories on the same volume.
    $null = New-Item -ItemType HardLink -Path (Join-Path $target $name) -Target $cached
  }
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer
  $inputData = $js.DeserializeObject([IO.File]::ReadAllText((Join-Path $target "$tag.debug.json")))
  if ((Get-Key $inputData 'contract') -cne 'clued.independent-ci.fleet-debug-input/1' -or
      (Get-Key $inputData 'commit') -cnotmatch '^[0-9a-f]{40}$' -or $version -cne ('debug-' + $inputData.commit.Substring(0,12)) -or
      (Get-Key $inputData 'version') -cne $version -or (Get-Key $inputData 'archive_sha256') -cnotmatch '^[0-9a-f]{64}$' -or
      $inputData.archive_sha256 -cne (Get-Key $sums "$tag.tar")) { throw 'FLEET_DEBUG_INPUT_REFUSED' }
  @{ commit=$inputData.commit; archiveSha256=$inputData.archive_sha256; entry=(Join-Path $target "$tag.bootstrap.ps1") }
}

# The line the session window shows after a round, so the person at the machine knows whether to keep it open.
function Get-FleetDebugRoundNotice($result) {
  $round = [string](Get-Key $result 'round')
  if ([string](Get-Key $result 'status') -ceq 'FLEET_DEBUG_INSTALLED') { return 'Round ' + $round + ' installed. This session is finished.' }
  'Round ' + $round + ' failed at ' + [string](Get-Key $result 'stage') + ': ' + [string](Get-Key $result 'code') +
    '. This session is still waiting for the next round. Do not close this window.'
}

function Invoke-FleetDebugRounds([string]$inbox, [string]$results, [scriptblock]$Apply,
    [scriptblock]$Wait = { Start-Sleep -Seconds 2 }, [switch]$Once) {
  do {
    $pending = @(Get-ChildItem -LiteralPath $inbox -Directory -Force | Where-Object { $_.Name -cmatch '^round-[0-9a-f]{32}$' } |
      Sort-Object CreationTimeUtc, Name)
    foreach ($item in $pending) {
      $file = Join-Path $results ($item.Name + '.json')
      if ([IO.File]::Exists($file)) { continue }
      $result = @{ contract='clued.independent-ci.fleet-debug-result/1'; round=$item.Name; machine=[Environment]::MachineName
        status='FLEET_DEBUG_ROUND_FAILED'; at=[DateTimeOffset]::UtcNow.ToString('o') }
      Write-Host ('Round ' + $item.Name + ' started.')
      try { & $Apply $item.FullName $result } catch {
        $code = ([string]$_.Exception.Message -split ':', 2)[0]
        $result.code = if ($code -cmatch '^[A-Z][A-Z0-9_]{1,90}$') { $code } else { 'FLEET_DEBUG_ROUND_REFUSED' }
        $result.status = 'FLEET_DEBUG_ROUND_FAILED'
      }
      # The publisher has read access here. Only the protected session creates
      # or renames files. Emit the compact result, never the raw child log.
      $tmp = $file + '.pending'
      [IO.File]::WriteAllText($tmp, (ConvertTo-JsonLine $result -Progress))
      [IO.File]::Move($tmp, $file)
      ConvertTo-JsonLine $result -Progress
      Write-Host (Get-FleetDebugRoundNotice $result)
      if ($result.status -ceq 'FLEET_DEBUG_INSTALLED') { return }
    }
    if (-not $Once) { & $Wait }
  } while (-not $Once)
}

function Invoke-FleetDebugSession {
  $operator = [Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not ([Security.Principal.WindowsPrincipal]::new($operator)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'FLEET_DEBUG_ADMIN_REQUIRED'
  }
  if ($From -or $Stage -or $DebugBase -or $Reset -or $ReinstallOperation -or $StaleReinstall -or $StaleReinstallApproval -or $Action -cne 'Install' -or
      $DebugFrom -ine (Join-Path $FleetDebugRoot 'inbox')) { throw 'FLEET_DEBUG_ARGUMENT_REFUSED' }
  $publisher = if ($DebugPublisherSid) { [Security.Principal.SecurityIdentifier]::new($DebugPublisherSid).Value } else { $operator.User.Value }
  New-FleetDebugDirectory $FleetDebugRoot $publisher
  $work = Join-Path $FleetDebugRoot 'work'
  New-FleetDebugDirectory $work
  $lock = [IO.File]::Open((Join-Path $work 'session.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
  try {
    $results = Join-Path $FleetDebugRoot 'results'
    $cache = Join-Path $work 'assets'
    New-FleetDebugDirectory $cache
    New-FleetDebugDirectory $results $publisher
    New-FleetDebugDirectory $DebugFrom '' $publisher
    Write-Host ('Fleet debug drop: ' + $DebugFrom + ' | publisher: ' + $publisher + ' | results: ' + $results)
    Write-Host 'Waiting for rounds. Keep this window open.'
    Invoke-FleetDebugRounds $DebugFrom $results {
      param($incoming, $result)
      $snapshot = Join-Path $work ([Guid]::NewGuid().ToString('N').Substring(0,12))
      New-FleetDebugDirectory $snapshot
      try {
        $inputData = Copy-FleetDebugSnapshot $incoming $snapshot $cache
        $result.commit = $inputData.commit
        $result.archiveSha256 = $inputData.archiveSha256
        $args = Get-ElevatedArguments $inputData.entry @('-Stage','debug-round','-From',$snapshot)
        $run = Invoke-StageChild $PowerShellExe $args 0 $null @{ PATH='C:\Windows\System32;C:\Windows'; NODE_OPTIONS=''; NODE_PATH='' } -FollowProgress
        $last = $run.last
        $code = [string](Get-Key $last 'code')
        $result.stage = Get-Key $last 'step'
        $result.evidenceDirectory = Get-FleetDebugEvidenceDirectory (Get-Key $last 'evidenceDirectory')
        $hasVerdict = Test-FleetDebugRoundVerdict $run
        if ($hasVerdict -and (Get-Key $last 'status') -ceq 'FLEET_DEBUG_INSTALLED' -and
            (Get-Key $last 'commit') -ceq $result.commit -and (Get-Key $last 'archiveSha256') -ceq $result.archiveSha256) {
          foreach ($key in @('status','operationId','receiptSha256','sourceSha256','drainReceiptId')) { $result[$key] = Get-Key $last $key }
        } else {
          if (-not $hasVerdict) {
            $failure = Get-FleetDebugChildFailure $run 'arguments'
            $result.stage = $failure.step
            $result.code = $failure.code
            $result.child = $failure.child
          } else {
            $result.code = if ($code) { $code } else { 'FLEET_DEBUG_STAGE_SUBJECT_CHANGED' }
          }
        }
      } finally {
        try { [IO.Directory]::Delete($snapshot, $true) }
        catch { $result.cleanupError = Get-FleetDebugErrorDetails $_ }
      }
    }
  } finally { $lock.Dispose() }
}
# H2: the token directory removed: what was there and whether it is gone.
function Clear-CredentialDirectory([string]$dir) {
  $longPath = '\\?\' + $dir
  $existed = [IO.Directory]::Exists($longPath); $cleared = $true
  if ($existed) { try { [IO.Directory]::Delete($longPath, $true) } catch { $cleared = $false } }
  [ordered]@{ existed = $existed; cleared = ($cleared -and -not [IO.Directory]::Exists($longPath)) }
}
# M2: install.mjs first-install-check's answer held to what this run checked itself, before the first UAC: its status, the archive, the
# kit the first-install sums list, the shape of every pin it hands on, and the toolchain's node.exe = the fleet's controller runtime
# (prepare refuses another one: FIRST_INSTALL_CONTROLLER_NODE_NOT_THE_FLEETS, but only after the host preparation changed the machine).
function Test-FirstInstallCheck($chk, [string]$archiveSha, [string]$kitSha, [string]$nodeSha) {
  $codes = @()
  if ([string](Get-Key $chk 'status') -cne 'FIRST_INSTALL_INPUTS_ACCEPTED') { $codes += 'STATUS' }
  if ([string](Get-Key $chk 'archiveSha256') -cne $archiveSha) { $codes += 'ARCHIVE_NOT_THE_CHECKED' }
  if (-not $kitSha -or [string](Get-Key $chk 'kitSha256') -cne $kitSha) { $codes += 'KIT_NOT_THE_LISTED' }
  foreach ($k in @('kitSha256', 'toolchainNodeSha256', 'controllerNodeSha256', 'registrarSha256')) { if ([string](Get-Key $chk $k) -cnotmatch '^[0-9a-f]{64}$') { $codes += ('PIN_SHAPE:' + $k) } }
  if ([string](Get-Key $chk 'controllerNodeSha256') -cne $nodeSha) { $codes += 'CONTROLLER_NODE_NOT_THE_FLEETS' }
  , @($codes)
}
# M3: a file the elevated stage reads, copied into the work directory (a local disk) and held to its hash: an elevated token does not see
# the drive letters the Owner mapped (no EnableLinkedConnections), so nothing elevated reads -From.
function Copy-ToWork([string]$source, [string]$dir, [string]$sha256) {
  if (-not [IO.Directory]::Exists($dir)) { [void][IO.Directory]::CreateDirectory($dir) }
  $to = Join-Path $dir ([IO.Path]::GetFileName($source))
  [IO.File]::Copy($source, $to, $false)
  if ((Sha256File $to) -cne $sha256) { [IO.File]::Delete($to); throw ('LOCAL_COPY_NOT_THE_PINNED:' + [IO.Path]::GetFileName($source)) }
  $to
}
function Test-UnderDirectory([string]$path, [string]$dir) {
  $d = [IO.Path]::GetFullPath($dir).TrimEnd('\') + '\'
  [IO.Path]::GetFullPath($path).StartsWith($d, [StringComparison]::OrdinalIgnoreCase)
}
# M4: the run's verdict from the launcher's terminal. A first install is done only when the M5-b switch moved the distribution to the
# companion account (companion-headless COMPANION_HEADLESS_QUALIFIED): until then it is the operator's (wsl-first-install), which the
# profile's ownerSid (the companion) does not match. A reinstall's verdict is as before.
# Order: a launcher that did not end verified and paused; then the switch. Every verdict keeps the switch's status in companionSwitch.
# code (Fable ruling 11-20 "first install r4" section 5(a), E5): why the launcher did not end done, as the launcher said it -- a terminal
# that stopped gives its own code, a companion switch not done the switch's status, no terminal an empty code; a done verdict has none. The
# status words: BOOTSTRAP_LAUNCHER_ENDED, BOOTSTRAP_FIRST_INSTALL_COMPANION_SWITCH_NOT_DONE, BOOTSTRAP_DONE; the step line and the
# result line carry the code (Out-LauncherVerdict), and the drill's entry takes it as its stop code from this verdict.
function Get-LauncherVerdict([bool]$firstInstall, $terminal) {
  $ts = [string](Get-Key $terminal 'status')
  $chh = Get-Key $terminal 'companionHeadless'
  $ch = [string](Get-Key $chh 'status')
  if ($ts -cne 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED') {
    $code = Get-Key $terminal 'code'
    return [ordered]@{ status = 'BOOTSTRAP_LAUNCHER_ENDED'; code = $(if ($code -is [string] -and $code.Length) { $code } else { $null }); companionSwitch = $ch; next = $null }
  }
  if ($firstInstall -and $ch -cne 'COMPANION_HEADLESS_QUALIFIED') {
    $r = Get-Key $chh 'result'; $e = [string](Get-Key $chh 'error')
    $c = @(@($ch; $(if ($e -cmatch '^[A-Z][A-Z0-9_]+') { $Matches[0] }); [string](Get-Key $r 'failed'); (@(Get-Key (Get-Key $r 'preflight') 'refusals') -join ',')) | ? { $_ } | Select -Unique) -join ':'
    return [ordered]@{ status = 'BOOTSTRAP_FIRST_INSTALL_COMPANION_SWITCH_NOT_DONE'; code = $(if ($c) { $c } else { $null }); companionSwitch = $ch
      next = 'installed and verified, but the distribution is still the operator''s: the companion switch (the installed rearm-resident.ps1 -CompanionAccount -WslVhdxDirectory <facts.companionWsl.vhdxDirectory>, elevated) has to pass; see companion-headless-report.json of this launch' }
  }
  [ordered]@{ status = 'BOOTSTRAP_DONE'; companionSwitch = $ch; next = $null }
}

function Get-InstallStageVerdict($terminal) {
  if ((Get-Key $terminal 'bootstrapPhase') -ceq 'launcher' -and (Get-Key $terminal 'status') -cne 'BOOTSTRAP_STAGE_FAILED') {
    $result = Get-LauncherVerdict $true $terminal
  } else {
    $code = Get-Key $terminal 'code'
    if (-not $code) { $code = Get-Key $terminal 'status' }
    $result = [ordered]@{ status = 'HOST_PREPARATION_NOT_DONE'; code = $code; message = (Get-Key $terminal 'message') }
  }
  foreach ($key in @('evidenceDirectory','evidenceError','stagingDirectory')) {
    $value = Get-Key $terminal $key
    if ($value) { $result[$key] = $value }
  }
  $result
}

function New-BootstrapFailureDirectory {
  # The normal bootstrap work parent is user writable. Keep elevated evidence
  # under a separate, checked Administrator/SYSTEM directory.
  $root = 'C:\ProgramData\CluedBootstrapFailures'
  $ds = New-Object Security.AccessControl.DirectorySecurity
  $ds.SetSecurityDescriptorSddlForm($AdminOnlySddl)
  $item = [IO.Directory]::CreateDirectory($root, $ds)
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'BOOTSTRAP_EVIDENCE_ROOT_REFUSED' }
  $acl = Get-Acl -LiteralPath $root
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cnotin @('S-1-5-18','S-1-5-32-544') -or
      $rules.Count -ne 2 -or @($rules | Where-Object { $_.IdentityReference.Value -cnotin @('S-1-5-18','S-1-5-32-544') -or
        $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl' }).Count) { throw 'BOOTSTRAP_EVIDENCE_ROOT_REFUSED' }
  $target = Join-Path $root ([guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($target, $ds)
  $target
}

function Copy-BootstrapEvidence($item, [string]$target) {
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'BOOTSTRAP_EVIDENCE_REPARSE_POINT' }
  if ($item.PSIsContainer) {
    [void][IO.Directory]::CreateDirectory($target)
    foreach ($child in @(Get-ChildItem -LiteralPath $item.FullName -Force)) {
      Copy-BootstrapEvidence $child (Join-Path $target $child.Name)
    }
  } else {
    [IO.File]::Copy($item.FullName, $target, $false)
  }
}

function Complete-InstallStageVerdict($terminal, [string]$stageDir) {
  if ($null -eq $terminal -or -not $stageDir -or (Get-Key $terminal 'status') -ceq 'FLEET_LIFECYCLE_COMPLETE' -or
      (Get-InstallStageVerdict $terminal).status -ceq 'BOOTSTRAP_DONE') { return $terminal }
  try {
    $work = Join-Path $stageDir 'prepare'
    if (-not [IO.Directory]::Exists($work)) { return $terminal }
    if (([IO.File]::GetAttributes($work) -band [IO.FileAttributes]::ReparsePoint)) { throw 'BOOTSTRAP_EVIDENCE_REPARSE_POINT' }
    $items = @(Get-ChildItem -LiteralPath $work -Force | Where-Object {
      ($_.PSIsContainer -and $_.Name -clike 'launch-*') -or (-not $_.PSIsContainer -and $_.Name -ceq 'install-plan.json')
    })
    if ($items.Count) {
      $saved = New-BootstrapFailureDirectory
      foreach ($item in $items) { Copy-BootstrapEvidence $item (Join-Path $saved $item.Name) }
      $terminal['evidenceDirectory'] = $saved
    }
  } catch {
    $terminal['evidenceError'] = [string]$_.Exception.Message
    $terminal['stagingDirectory'] = $stageDir
  }
  $terminal
}
# M6: what a run fetches: a first install everything; a node with a resident (the reinstall: prepare, rehearse.py, generate.py) node,
# python and git only, never the rootfs, the WSL package, the runner, the Linux toolchain node or the .debs.
function Get-NeededPrereqs([bool]$firstInstall) { if ($firstInstall) { , @($PrereqNames) } else { , @('node', 'python', 'git') } }

# ------------------------------------------------------------------ host actions
function Sha256File([string]$p) { $s = [Security.Cryptography.SHA256]::Create(); $f = [IO.File]::OpenRead($p); try { (-join ($s.ComputeHash($f) | ForEach-Object { $_.ToString('x2') })) } finally { $f.Dispose(); $s.Dispose() } }
# The JSON writer (Fable ruling 11-19 renew-key section 4.4a): windows/first-install-host.ps1's two functions, character for character
# (this file is downloaded on its own and cannot load a file of the package; test-bootstrap.ps1 holds the two texts equal). Under
# Windows PowerShell 5.1 the Work directory (Join-Path) is a string in a PSObject shell, which the bare serializer refused with a
# PSParameterizedProperty circular reference: every result after the assets step (each refusal, the reset result,
# RESTART_THEN_RUN_THE_SAME_COMMAND, the final verdict) became an exception. Every output here uses -Progress: it never throws and never
# changes the control flow (the credential clean-up order stays); a value that is not plain data is printed as its type name (the status
# and code of every result are literals of this script; the rest is diagnosis).
function ConvertTo-PlainData($value, [bool]$progress, [string]$at = '$', [int]$depth = 0) {
  if ($null -eq $value) { return $null }
  $v = $value.PSObject.BaseObject
  $t = $v.GetType()
  if ($v -is [string] -or $v -is [bool]) { return $v }
  $tc = [int][Type]::GetTypeCode($t)
  if ($t.IsPrimitive -and -not $t.IsEnum -and $tc -ge 5 -and $tc -le 14 -or $v -is [decimal]) { return $v }   # SByte..Double, Decimal
  if ($depth -lt 32) {
    if ($v -is [Collections.IDictionary]) {
      $o = [ordered]@{}
      foreach ($k in @($v.Keys)) {
        $key = if ($null -ne $k) { $k.PSObject.BaseObject } else { $null }
        if ($key -isnot [string]) { $o = $null; break }
        $r = ConvertTo-PlainData $v[$k] $progress ($at + '.' + $key) ($depth + 1)
        if ($null -ne $r) { $r = $r.PSObject.BaseObject }   # an array a function returns comes back in a shell again
        $o[$key] = $r
      }
      if ($null -ne $o) { return $o }
    } elseif ($v -is [Collections.IEnumerable]) {
      $items = @(foreach ($x in $v) { , $x })
      $a = New-Object object[] $items.Count
      for ($i = 0; $i -lt $items.Count; $i++) {
        $r = ConvertTo-PlainData $items[$i] $progress ($at + '[' + $i + ']') ($depth + 1)
        if ($null -ne $r) { $r = $r.PSObject.BaseObject }
        $a[$i] = $r
      }
      return , $a
    }
  }
  if ($progress) { return ('<not plain data: ' + $t.FullName + '>') }
  $e = New-Object InvalidOperationException ('OUTPUT_NOT_PLAIN_DATA:' + $at + ':' + $t.FullName)
  $e.Data['OutputNotPlainData'] = $true   # the mark a caller recognizes the refusal by (never its text alone)
  throw $e
}
function ConvertTo-JsonLine($value, [switch]$Progress) {
  $plain = ConvertTo-PlainData $value $Progress.IsPresent
  if ($null -ne $plain) { $plain = $plain.PSObject.BaseObject }
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer
  $js.MaxJsonLength = [int]::MaxValue   # not the default 2,097,152: at least what a reader takes (bootstrap reads a stage child up to 16,777,216)
  if (-not $Progress) { return $js.Serialize($plain) }
  try { $js.Serialize($plain) } catch {
    # progress never throws: a line that cannot be written is replaced by one that keeps its status, step and code and names why
    $kept = [ordered]@{}
    if ($plain -is [Collections.IDictionary]) { foreach ($k in @('status', 'step', 'code', 'name', 'result', 'rejectCode')) { if ($plain.Contains($k) -and $plain[$k] -is [string]) { $kept[$k] = $plain[$k] } } }
    $kept['notWritten'] = [string]$_.Exception.GetType().FullName
    $js.Serialize($kept)
  }
}
function Out-Result([string]$status, [string]$step, $extra) {
  $r = [ordered]@{ status = $status; step = $step; workDir = $script:Work }
  if ($null -ne $extra) { foreach ($k in @($extra.Keys)) { $r[$k] = $extra[$k] } }
  ConvertTo-JsonLine $r -Progress
}
# The step lines (an aid), the shape windows/first-install-host.ps1 and the launcher print: {name, result: ok|failed, rejectCode, detail, at}.
# One per step of this run that ends; a refusal prints its step as failed before the verdict. Never throws.
function Out-Step([string]$name, [string]$result, $rejectCode, $detail) {
  $at = [DateTimeOffset]::UtcNow.ToString('o')
  try { ConvertTo-JsonLine ([ordered]@{ name = $name; result = $result; rejectCode = $rejectCode; detail = $detail; at = $at }) -Progress }
  catch { ConvertTo-JsonLine ([ordered]@{ name = $name; result = $result; rejectCode = $(if ($rejectCode -is [string]) { $rejectCode } else { $null }); detail = '<not printable>'; at = $at }) -Progress }
}
# The launcher's verdict as the run's last two lines (Get-LauncherVerdict): its step, failed with the launcher's code (the status when there
# is none), and the result, which carries that code beside the status as Stop-Bootstrap's result does; a done verdict has no code.
function Out-LauncherVerdict($v, $extra) {
  $done = $v.status -ceq 'BOOTSTRAP_DONE'
  $code = Get-Key $v 'code'
  Out-Step 'launcher' $(if ($done) { 'ok' } else { 'failed' }) $(if ($done) { $null } elseif ($code) { $code } else { $v.status }) $(if ($done) { [ordered]@{ launcher = $extra['launcher']; companionSwitch = $v.companionSwitch; exit = $extra['exit'] } } else { $null })
  $r = [ordered]@{}
  if (([Collections.IDictionary]$v).Contains('code')) { $r['code'] = $code }
  foreach ($k in @($extra.Keys)) { $r[$k] = $extra[$k] }
  Out-Result $v.status 'launcher' $r
}

function Out-InstallStageResult($stage, $verdict) {
  if ($verdict.status -ceq 'HOST_PREPARATION_NOT_DONE') {
    Out-Step 'host' 'failed' $verdict.code $stage.last
    Out-Result $verdict.status 'host' ([ordered]@{ code = $verdict.code; message = $verdict.message; last = $stage.last; exit = $stage.exit; output = $stage.output;
      evidenceDirectory = (Get-Key $verdict 'evidenceDirectory'); evidenceError = (Get-Key $verdict 'evidenceError'); stagingDirectory = (Get-Key $verdict 'stagingDirectory') })
    return
  }
  Out-LauncherVerdict $verdict ([ordered]@{ firstInstall = $true; launcher = (Get-Key $stage.last 'status'); companionSwitch = $verdict.companionSwitch; next = $verdict.next;
    exit = $stage.exit; output = $stage.output; evidenceDirectory = (Get-Key $verdict 'evidenceDirectory'); evidenceError = (Get-Key $verdict 'evidenceError');
    stagingDirectory = (Get-Key $verdict 'stagingDirectory') })
}
function Stop-Bootstrap([string]$step, [string]$code, $detail) {
  if ($script:ReinstallClaimed) { try { Write-FleetReinstallClaim $ReinstallOperation 'FAILED' $code } catch {} }
  elseif ($script:ReinstallPreflight) { try { Write-FleetReinstallClaim $ReinstallOperation 'PREFLIGHT' $code } catch {} }
  Out-Step $step 'failed' $code $null
  Out-Result 'BOOTSTRAP_REFUSED' $step ([ordered]@{ code = $code; detail = $detail })
  # Functions resolve unqualified variables through their callers. An
  # install child result named $stage must never shadow the entry's mode.
  if ($script:Stage -cin @('debug-round','debug-worker')) { throw 'FLEET_DEBUG_BOOTSTRAP_REFUSED' }
  exit 1
}
# One ShellExecuteEx start (verb runas): unlike Start-Process -Verb, whose error keeps only the message, a failure here keeps its
# Win32Exception (1223: the prompt declined or expired) for Test-UacDeclined. The arguments are joined with blanks, as Start-Process did.
function Start-ShellRunAs([string]$file, [string[]]$arguments, [string]$verb = 'runas') {
  $si = New-Object Diagnostics.ProcessStartInfo
  $si.FileName = $file; $si.Arguments = (@($arguments) -join ' ')
  $si.UseShellExecute = $true; $si.Verb = $verb; $si.WindowStyle = [Diagnostics.ProcessWindowStyle]::Normal
  [Diagnostics.Process]::Start($si)
}
# One elevated stage of this same file (-File, arguments one by one). Returns its exit, its last JSON object and the output file;
# declined: { declined = $true } (the caller decides what follows).
function Invoke-Elevated([string]$step, [string[]]$named, [int]$limitSeconds, [string[]]$switches = @()) {
  $result = Join-Path $script:Work ('elevated-' + $step + '-' + [Guid]::NewGuid().ToString('N') + '.txt')
  $arguments = try { Get-ElevatedArguments $script:Self (@('-Stage', $step, '-Result', $result) + @($named)) $switches } catch { Stop-Bootstrap $step 'ELEVATED_ARGUMENT_REFUSED' ([string]$_.Exception.Message) }
  $p = $null
  $launch = $null
  if ($script:ReinstallPreflight) {
    try {
      $launch = Request-FleetReinstallLaunchPermit $script:ReinstallPreflight
      if (-not (Test-FleetInteractiveDesktop)) { throw 'FLEET_WAITING_FOR_OWNER_SESSION' }
      $latest = Get-FleetReinstallDelivery $script:ReinstallPreflight.operatorSid $ReinstallOperation
      Assert-FleetReinstallLaunchPermit $script:ReinstallPreflight $launch
      $spent = Join-Path $FleetDeliveryRoot ('claims\' + $ReinstallOperation + '.spent.json')
      Write-FleetOperatorRecord $spent @{ operationId = $ReinstallOperation; nonce = $launch.nonce } -Create
      $script:ReinstallClaimed = $true
      try {
        Write-FleetReinstallClaim $ReinstallOperation 'PENDING_UAC' ''
        if (-not (Test-FleetInteractiveDesktop)) { throw 'FLEET_WAITING_FOR_OWNER_SESSION' }
        Assert-FleetReinstallLaunchPermit $latest $launch
      } catch {
        $failure = [string]$_.Exception.Message
        if ($failure -cin @('FLEET_WAITING_FOR_OWNER_SESSION','FLEET_REINSTALL_PERMIT_EXPIRED')) {
          # The preflight lock is still held, and this branch has never invoked RunAs.
          Write-FleetReinstallClaim $ReinstallOperation 'PREFLIGHT' $failure
          [IO.File]::Delete($spent)
          $script:ReinstallClaimed = $false
        }
        throw
      }
    } catch {
      $code = [string]$_.Exception.Message
      if ($code -cnotmatch '^[A-Z][A-Z0-9_]{1,79}$') { $code = 'FLEET_REINSTALL_PERMIT_REFUSED' }
      Stop-Bootstrap $step $code $null
    }
  }
  try { $p = Start-ShellRunAs $PowerShellExe $arguments }
  catch {
    if (Test-UacDeclined $_.Exception) {
      # Win32 1223 says ShellExecuteEx created no process: no elevated run happened. The marker lets the owner's return
      # ask once more (through a new operation); a write that fails leaves this an unknown interruption, the safe side.
      if ($launch) {
        try { Write-FleetOperatorRecord (Join-Path $FleetDeliveryRoot ('claims\' + $ReinstallOperation + '.declined.json')) @{
          operationId = $ReinstallOperation; nonce = $launch.nonce
          sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId; at = [DateTimeOffset]::UtcNow.ToString('o')
        } -Create } catch { }
      }
      return [ordered]@{ declined = $true; exit = $null; last = $null; output = $null }
    }
    throw
  }
  finally {
    if ($launch) {
      try { Write-FleetOperatorRecord (Join-Path $FleetDeliveryRoot ('claims\' + $ReinstallOperation + '.launched.json')) @{
        operationId = $ReinstallOperation; nonce = $launch.nonce
      } } catch { }
    }
  }
  if ($script:ReinstallClaimed) { try { Write-FleetReinstallClaim $ReinstallOperation 'INSTALLING' $null } catch {} }
  $watch = if (Test-Path -LiteralPath 'function:Show-InstallProgress') { @{ pid = $p.Id; n = 0 } }
  $deadline = [DateTime]::UtcNow.AddSeconds($limitSeconds)
  $ended = $false
  while (-not $ended -and [DateTime]::UtcNow -lt $deadline) { $ended = $p.WaitForExit(2000); if ($watch) { Show-InstallProgress $watch } }
  if (-not $ended) { $ended = $p.WaitForExit(0) }
  if (-not $ended) {
    foreach ($l in @((Read-StageResult $result).lines)) { [Console]::Out.WriteLine($l) }   # what the stage printed so far, as it is (never this function's value)
    Stop-Bootstrap $step 'ELEVATED_RUN_STILL_RUNNING' ([ordered]@{ pid = $p.Id; output = $result; note = 'nothing was killed' })
  }
  if ($launch) { $script:ReinstallFinished = $true }
  $read = Read-StageResult $result
  foreach ($l in @($read.lines)) { [Console]::Out.WriteLine($l) }   # the stage's lines, as they are (the child's step lines, the stage's notes, its verdict)
  if ($null -eq $read.last) { Stop-Bootstrap $step 'STAGE_GAVE_NO_VERDICT' ([ordered]@{ exit = $p.ExitCode; output = $result; lines = @($read.lines).Count }) }
  [ordered]@{ declined = $false; exit = $p.ExitCode; last = $read.last; output = $result }
}
# The same command again: this run's bound parameters (a switch only when set), every value inside the elevated whitelist.
function Get-BootstrapRerunArguments([string]$scriptFile, $bound) {
  $named = @(); $switches = @()
  if ($null -ne $bound) {
    foreach ($k in @($bound.Keys)) {
      $v = $bound[$k]
      if ($v -is [Management.Automation.SwitchParameter]) { if ($v.IsPresent) { $switches += ('-' + $k) } }
      else { $named += @(('-' + $k), [string]$v) }
    }
  }
  Get-ElevatedArguments $scriptFile $named $switches
}
# Runs the same command once more in a child sharing this window, and ends this run with the child's exit code.
function Restart-Bootstrap([string[]]$arguments) {
  $si = New-Object Diagnostics.ProcessStartInfo
  $si.FileName = $PowerShellExe; $si.Arguments = (@($arguments) -join ' '); $si.UseShellExecute = $false
  $p = [Diagnostics.Process]::Start($si)
  $p.WaitForExit()
  exit $p.ExitCode
}
# Entry B's clock and its 2-second beat (the same beat as Invoke-Elevated's WaitForExit(2000)); tests give their own.
function Get-BootstrapOwnerNow { [DateTimeOffset]::UtcNow }
function Wait-BootstrapOwnerBeat { Start-Sleep -Milliseconds 2000 }
# The host stage's elevation. Entry A (a Broker delivery): a declined prompt fails this operation; the owner's return asks again through
# a new operation. Entry B (a normal window): a declined or expired prompt, or a desktop locked before the first prompt, waits in this
# window until the owner has left and come back (Get-FleetOwnerReturnState, the one rule, from the unpacked entry script), then runs
# the same command again. Without that rule or a rerunnable command (or inside a debug round) it stops as before.
function Invoke-HostElevation([string]$entryScript, [string[]]$named, [int]$limitSeconds, [string[]]$switches) {
  if ($script:ReinstallPreflight) {
    $h = Invoke-Elevated 'install' $named $limitSeconds $switches
    if ($h.declined) { Stop-Bootstrap 'host' 'UAC_DECLINED' 'nothing elevated ran; run the same command again to continue' }
    return $h
  }
  $rerun = $null
  $runStage = Get-Variable -Name Stage -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  $bound = Get-Variable -Name BootstrapBound -Scope Script -ValueOnly -ErrorAction SilentlyContinue   # set only by a run from the command line
  if ($null -ne $bound -and $runStage -cnotin @('debug-round','debug-worker')) {
    try {
      . (Get-FleetEntryFunctions $entryScript)
      $rerun = Get-BootstrapRerunArguments $script:Self $bound
    } catch { $rerun = $null }
  }
  $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
  $refusal = $null
  if ($rerun -and -not (Test-FleetInteractiveDesktop)) { $code = 'FLEET_WAITING_FOR_OWNER_SESSION' }   # locked before the first prompt: away
  else {
    $h = Invoke-Elevated 'install' $named $limitSeconds $switches
    if (-not $h.declined) { return $h }
    if (-not $rerun) { Stop-Bootstrap 'host' 'UAC_DECLINED' 'nothing elevated ran; run the same command again to continue' }
    $code = 'UAC_DECLINED'
    $refusal = @{ sessionId = $session; at = (Get-BootstrapOwnerNow) }
  }
  [Console]::Out.WriteLine((Out-Step 'host' 'waiting' $code $null))
  Write-Host ([regex]::Unescape('UAC \u6ca1\u70b9\u5230\uff1b\u4f60\u79bb\u5f00\u518d\u56de\u6765\uff08\u89e3\u9501\u6216\u52a8\u9f20\u6807\u952e\u76d8\uff09\u65f6\u4f1a\u518d\u95ee\u4e00\u6b21\uff1b\u4e0d\u60f3\u7ee7\u7eed\u5c31\u5173\u6389\u8fd9\u4e2a\u7a97\u53e3'))
  $away = $null
  if ($null -eq $refusal) { $away = Get-BootstrapOwnerNow }
  while ($true) {
    Wait-BootstrapOwnerBeat   # first, so a click on No is not taken as the last input
    $state = Get-FleetOwnerReturnState $refusal $away (Test-FleetInteractiveDesktop) $session (Get-FleetLastInputAt)
    if ($state -ceq 'back') { break }
    if ($state -ceq 'away' -and $null -eq $away) { $away = Get-BootstrapOwnerNow }
  }
  Restart-Bootstrap $rerun
}
function Set-FleetChildEnvironment([Diagnostics.ProcessStartInfo]$startInfo, [hashtable]$overrides) {
  foreach ($name in $overrides.Keys) {
    $value = [string]$overrides[$name]
    # An empty entry still appears in the Windows child's Env: provider.
    if ($value.Length -eq 0) { $startInfo.EnvironmentVariables.Remove($name) }
    else { $startInfo.EnvironmentVariables[$name] = $value }
  }
}

function Get-StageChildCode([string]$text) {
  # Only a standalone error code, never a token found in warning text or the
  # PowerShell source excerpt. A suffix is data and needs a separate allowlist.
  $match = [regex]::Match($text, '(?m)^(?:Error: |(?:[A-Za-z]:\\[^\r\n:]+\.[pP][sS]1|[A-Za-z][A-Za-z0-9-]{0,80})[ \t]+:[ \t]+)?(?<code>[A-Z][A-Z0-9]{0,88}_[A-Z0-9_]{1,89})(?::(?<detail>[^\r\n]*))?\r?$')
  if (-not $match.Success) { return }
  $code = $match.Groups['code'].Value
  if ($code.Length -gt 91 -or (Protect-FleetDebugText $code) -cne $code) { return }
  $detail = $match.Groups['detail'].Value
  if ($detail -cin @('ciToken','appKey','upgradeToken','heartbeatToken')) { return ($code + ':' + $detail) }
  $names = @(switch -CaseSensitive ($code) {
    'ENVIRONMENT_INJECTION_REFUSED' {
      $detail -split ',' | Where-Object { $_ -match '^(COR_(?:ENABLE_PROFILING|PROFILER(?:_PATH(?:_32|_64)?)?)|(?:CORECLR|COMPlus|DOTNET)_[A-Za-z0-9_]{1,64}|NODE_(?:OPTIONS|PATH))$' }
    }
    'ELEVATED_HOST_LOADED_USER_MODULE' {
      $detail -split ',' | ForEach-Object {
        # Drop ModuleBase. A path can contain private account or directory names.
        if ($_ -cmatch '^([A-Za-z][A-Za-z0-9_.-]{0,79})@[^,]+$') { $Matches[1] }
      }
    }
  })
  $safeNames = @($names | Where-Object { (Protect-FleetDebugText $_) -ceq $_ } | Select-Object -First 10)
  if ($safeNames.Count) { return ($code + ':' + ($safeNames -join ',')) }
  $code
}

# The one place a child's command line is built: CommandLineToArgvW quoting, an empty value as ""; a non-string value or a
# repeated -Name is refused before any process starts (Windows PowerShell 5.1 has no ArgumentList).
function ConvertTo-FleetCommandLine([object[]]$arguments) {
  $parts = New-Object Collections.Generic.List[string]
  $names = @{}
  $count = @($arguments).Count
  for ($i = 0; $i -lt $count; $i++) {
    $value = $arguments[$i]
    if ($value -isnot [string]) { throw ('STAGE_CHILD_ARGUMENT_REFUSED:' + $i) }
    if ($value -cmatch '^-[A-Z][A-Za-z0-9]{1,40}$') {
      if ($names.ContainsKey($value)) { throw 'STAGE_CHILD_ARGUMENT_REFUSED:duplicate' }
      $names[$value] = $true
    }
    if ($value.Length -and $value -cnotmatch '[\s"]') { $parts.Add($value); continue }
    $quoted = New-Object Text.StringBuilder
    [void]$quoted.Append('"')
    $slashes = 0
    foreach ($c in $value.ToCharArray()) {
      if ($c -ceq '\') { $slashes++; continue }
      if ($c -ceq '"') { [void]$quoted.Append(('\' * (2 * $slashes + 1)) + '"'); $slashes = 0; continue }
      if ($slashes) { [void]$quoted.Append('\' * $slashes); $slashes = 0 }
      [void]$quoted.Append($c)
    }
    if ($slashes) { [void]$quoted.Append('\' * (2 * $slashes)) }
    [void]$quoted.Append('"')
    $parts.Add($quoted.ToString())
  }
  ($parts -join ' ')
}

function Invoke-NonElevated([string]$exe, [object[]]$arguments, [hashtable]$envAdd = @{}) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $exe; $psi.Arguments = ConvertTo-FleetCommandLine $arguments
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
  Set-FleetChildEnvironment $psi $envAdd
  $proc = [Diagnostics.Process]::Start($psi)
  $o = $proc.StandardOutput.ReadToEndAsync(); $e = $proc.StandardError.ReadToEndAsync()
  $proc.WaitForExit()
  [ordered]@{ exit = $proc.ExitCode; last = (Get-LastJsonLine $o.Result); stderr = $(if ($e.Result.Length -gt 600) { $e.Result.Substring($e.Result.Length - 600) } else { $e.Result }) }
}
# H1: a child of an elevated stage (P1, the launcher), stdout and stderr read apart as Invoke-NonElevated reads them: a line on stderr (the
# launcher's Stop-Launch rethrown, an unhandled exception, any tool below it) stays text and never becomes a PowerShell error, which under
# $ErrorActionPreference = 'Stop' ended the stage and lost the child's verdict (`& powershell ... 2>&1`). The child shares this stage's
# console (CreateNoWindow off: P1's dialogs keep the window they had) and its own stdin. $limitSeconds 0: wait for it to end.
# Defect 0e004509: stdout is read line by line as the child prints it, and each line is appended to $appendTo (the stage's output file)
# and flushed at once, so a child still running at the limit, or one that ends without a verdict, leaves every line it printed on disk
# and in stdout here (ReadToEndAsync held them all until the child's end). At the limit: timedOut, the lines so far, nothing killed.
function Invoke-StageChild([string]$exe, [object[]]$arguments, [int]$limitSeconds, [string]$appendTo = $null, [hashtable]$envAdd = @{},
    [string]$ProgressStage = '', [switch]$ShowProgress, [switch]$FollowProgress) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $exe; $psi.Arguments = ConvertTo-FleetCommandLine $arguments
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $false
  Set-FleetChildEnvironment $psi $envAdd
  $proc = [Diagnostics.Process]::Start($psi)
  $e = $proc.StandardError.ReadToEndAsync()
  $out = New-Object Text.StringBuilder
  $deadline = if ($limitSeconds -gt 0) { [DateTime]::UtcNow.AddSeconds($limitSeconds) } else { [DateTime]::MaxValue }
  $copySteps = $ProgressStage -and (Test-Path -LiteralPath 'function:ConvertFrom-ChildStepLine')
  $watch = if (($ShowProgress -or $FollowProgress) -and (Test-Path -LiteralPath 'function:Show-InstallProgress')) {
    @{ pid = $proc.Id; n = 0; follow = [bool]$FollowProgress; skip = $(if ($FollowProgress) { Get-InstallProgressRun }); run = '' } }
  $shown = [DateTime]::UtcNow
  $read = $proc.StandardOutput.ReadLineAsync()
  while ($true) {
    if ($read.Wait(250)) {
      $line = $read.Result
      if ($null -eq $line) { break }   # the end of stdout: the child (and anything that held its stdout) is done
      [void]$out.Append($line).Append("`n"); Add-ResultLine $appendTo $line
      if ($copySteps -and ($s = ConvertFrom-ChildStepLine $ProgressStage $line)) { Write-InstallProgress $s.stage $s.event $s.step $s.result $s.code $s.at }
      $read = $proc.StandardOutput.ReadLineAsync()
    } else {
      if ($watch -and ([DateTime]::UtcNow - $shown).TotalSeconds -ge 1) { Show-InstallProgress $watch; $shown = [DateTime]::UtcNow }
      if ([DateTime]::UtcNow -gt $deadline -and -not $proc.HasExited) {
        return [ordered]@{ exit = $null; timedOut = $true; pid = $proc.Id; stdout = $out.ToString(); stderr = $null; stderrCode = $null; stderrType = $null
          stderrErrorId = $null; stderrParameter = $null
          last = [ordered]@{ status = 'STAGE_CHILD_STILL_RUNNING'; pid = $proc.Id; note = 'nothing was killed' } }
      }
    }
  }
  if ($watch) { Show-InstallProgress $watch }
  $proc.WaitForExit()
  $err = [string]$e.Result
  # Keep stable codes and a known script source position only. External tools can echo
  # private inputs in stderr, including in the lines around an exception.
  $stderrCode = if ($proc.ExitCode -ne 0) { Get-StageChildCode $err }
  # The package's own .ps1 files the read-only host preparation dot-sources or starts on the -CheckPreservedConnection path are named
  # too (export-node-registration.ps1's functions for node-key-check, companion-gh-login.ps1 for the companion's login check), so a
  # position in one of them is kept; still only a file name and a line number, never the text around it.
  $position = [regex]::Match($err, '(?i)(?:first-install-host|(?:fleet-node-debug-[a-f0-9]{12}\.)?bootstrap|launcher|package-lifecycle|rearm-resident|companion-headless|export-node-registration|companion-gh-login)\.ps1:\d{1,6}(?=\s|$)')
  $type = [regex]::Match($err, '(?m)^\s*\+\s+FullyQualifiedErrorId\s*:\s*((?:System|Microsoft)\.[A-Za-z0-9_.]{1,120}Exception)(?=[,\s]|$)')
  if (-not $type.Success) {
    $type = [regex]::Match($err, '(?m)^\s*\+\s+CategoryInfo\s*:[^\r\n]*,\s*([A-Za-z][A-Za-z0-9_.]{0,120}(?:Exception|Error))\s*$')
  }
  # A binding failure has no .ps1:line: its error id and the -Name it quotes are recorded instead (names only, no text).
  $errorId = $null
  $id = [regex]::Match($err, '(?m)^\s*\+\s+FullyQualifiedErrorId\s*:\s*([A-Za-z][A-Za-z0-9]{1,80})(?:,|\s*$)')
  if ($id.Success -and $id.Groups[1].Value -cin @('MissingArgument','PositionalParameterNotFound','ParameterAlreadyBound','NamedParameterNotFound',
      'ParameterArgumentValidationError','ParameterArgumentTransformationError','AmbiguousParameter','ScriptContainedMaliciousContent','UnauthorizedAccess')) {
    $errorId = $id.Groups[1].Value
  }
  # The console wraps the message mid-name, so lines are joined and only -Name tokens this call passed are matched.
  $flat = [regex]::Replace($err, '\s*[\r\n]+\s*', '')
  $parameter = $null
  foreach ($name in @($arguments)) {
    if ($name -isnot [string] -or -not $name.StartsWith('-', [StringComparison]::Ordinal)) { continue }
    $bare = $name.Substring(1)
    if ($bare -cnotmatch '^[A-Z][A-Za-z0-9]{1,40}$') { continue }
    if ([regex]::IsMatch($flat, '(?<![A-Za-z0-9_])' + [regex]::Escape($bare) + '(?![A-Za-z0-9_])')) { $parameter = $bare; break }
  }
  [ordered]@{ exit = $proc.ExitCode; timedOut = $false; pid = $proc.Id; stdout = $out.ToString(); stderrCode = $stderrCode
    stderr = $(if ($position.Success) { $position.Value }); stderrType = $(if ($type.Success) { $type.Groups[1].Value })
    stderrErrorId = $errorId; stderrParameter = $parameter
    last = (Get-LastJsonLine $out.ToString()) }
}
# One line appended to a stage's output file and flushed to disk (the outer run reads the file while the stage runs: shared for reading).
function Add-ResultLine([string]$path, [string]$line) {
  if (-not $path) { return }
  $b = (New-Object Text.UTF8Encoding($false)).GetBytes($line + "`r`n")
  $f = New-Object IO.FileStream($path, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  try { $f.Write($b, 0, $b.Length); $f.Flush($true) } finally { $f.Dispose() }
}
# ------------------------------------------------------------------ the install progress record (README 5.2; an aid, never throws)
function Get-InstallProgressSddl { $AdminOnlySddl + '(A;OICI;0x1200a9;;;S-1-5-32-545)' }
function Get-InstallProgressCode($c) { if ($c -is [string] -and ($c = $c.Split(':')[0]) -cmatch '^[A-Z][A-Z0-9_]{1,90}$') { $c } }
function Read-InstallProgressJson($t) { try { (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($t) } catch { } }
function Initialize-InstallProgressRoot([string]$root) {
  $s = New-Object Security.AccessControl.DirectorySecurity
  $s.SetSecurityDescriptorSddlForm((Get-InstallProgressSddl))
  [void][IO.Directory]::CreateDirectory($root, $s)
  Assert-FleetDeliveryTrust $root
  Set-Acl -LiteralPath $root -AclObject $s
}
function Add-InstallProgressLine([string]$file, [string]$text) {
  $b = [Text.Encoding]::UTF8.GetBytes($text + "`n")
  $f = [IO.File]::Open($file, 'Append', 'Write', 'ReadWrite')
  try { $f.Write($b, 0, $b.Length); $f.Flush($true) } finally { $f.Dispose() }
}
function Read-InstallProgressLines([string]$file) {
  if (-not [IO.File]::Exists($file)) { return }
  $f = [IO.File]::Open($file, 'Open', 'Read', 'ReadWrite, Delete')
  try { $t = (New-Object IO.StreamReader($f)).ReadToEnd() } finally { $f.Dispose() }
  foreach ($l in $t.Split("`n")) { if ($l.Trim()) { $l.TrimEnd("`r") } }
}
function Test-InstallProgressRunning([string]$root) {
  $lock = Join-Path $root 'running.lock'
  if (-not [IO.File]::Exists($lock)) { return $false }
  try { [IO.File]::Open($lock, 'Open', 'Read', 'ReadWrite').Dispose(); $false } catch { if ($_.Exception.InnerException -isnot [IO.IOException]) { throw }; $true }
}
function Open-InstallProgress([string]$root, [string]$version, [string]$lane) {
  $lock = $null
  try {
    $lock = [IO.File]::Open((Join-Path $root 'running.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    $file = Join-Path $root 'current.jsonl'
    if ([IO.File]::Exists($file)) {
      $fmt = "yyyyMMdd'T'HHmmssfff'Z'"
      $stamp = try { ([DateTimeOffset][string](Get-Key (Read-InstallProgressJson @(Read-InstallProgressLines $file)[0]) 'startedAt')).UtcDateTime.ToString($fmt) }
        catch { [IO.File]::GetLastWriteTimeUtc($file).ToString($fmt) }
      [IO.File]::Move($file, (Join-Path $root "run-$stamp.jsonl"))
    }
    $now = [DateTimeOffset]::UtcNow.ToString('o')
    $script:InstallProgress = @{ file = $file; lock = $lock; startedAt = $now; stages = @{}; steps = @{} }
    Add-InstallProgressLine $file (ConvertTo-JsonLine -Progress ([ordered]@{ stage = 'run'; event = 'start'; startedAt = $now; result = 'running'
      version = $(if ($version) { $version }); lane = $(if ($lane) { $lane }); pid = $PID }))
    $true
  } catch { $script:InstallProgress = $null; if ($lock) { $lock.Dispose() }; $false }
}
function Write-InstallProgress([string]$stage, [string]$event, [string]$step, [string]$result, $code, [string]$at) {
  try {
    $p = Get-Variable -Name InstallProgress -Scope Script -ValueOnly -ErrorAction SilentlyContinue
    if (-not $p -or -not $stage) { return }
    if (-not $at) { $at = [DateTimeOffset]::UtcNow.ToString('o') }
    $open = if ($event -clike 'step-*') { $p.steps } else { $p.stages }
    if ($event -clike '*start') { $open[$stage] = $at; $from = $at; $to = $null; $result = 'running' }
    else { $from = $open[$stage]; $open.Remove($stage); $to = $at; if (-not $result) { $result = 'ok' } }
    Add-InstallProgressLine $p.file (ConvertTo-JsonLine -Progress ([ordered]@{ stage = $stage; event = $event; item = $null; step = $(if ($step) { $step }); bytes = $null
      startedAt = $from; endedAt = $to; result = $result; code = (Get-InstallProgressCode $code) }))
  } catch { }
}
function ConvertFrom-ChildStepLine([string]$stage, [string]$line) {
  $o = Read-InstallProgressJson $line
  if ($o -isnot [Collections.IDictionary] -or ([Collections.IDictionary]$o).Contains('status')) { return $null }
  $at = Get-Key $o 'at'
  $go = Get-Key $o 'started'; $name = Get-Key $o 'name'; $r = Get-Key $o 'result'; $n = '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'
  if ($go -is [string] -and $go -cmatch $n -and $null -eq $name -and $null -eq $r) { return @{ stage = $stage; event = 'step-start'; step = $go; result = 'running'; code = $null; at = $at } }
  if ($name -is [string] -and $name -cmatch $n -and $r -is [string] -and $r -cin 'ok', 'failed') {
    return @{ stage = $stage; event = 'step-end'; step = $name; result = $r; code = (Get-InstallProgressCode (Get-Key $o 'rejectCode')); at = $at }
  }
  $null
}
function Get-InstallProgressState([string[]]$lines, [bool]$running, [DateTimeOffset]$now = [DateTimeOffset]::UtcNow) {
  $run = $null; $end = $null; $bad = @{}; $open = New-Object Collections.ArrayList
  foreach ($t in @($lines)) {
    $l = Read-InstallProgressJson $t
    if ($l -isnot [Collections.IDictionary]) { continue }
    $sg = [string](Get-Key $l 'stage'); $ev = [string](Get-Key $l 'event'); $sp = [string](Get-Key $l 'step')
    if ($sg -ceq 'run') { if ($ev -ceq 'start') { $run = $l; $end = $null; $open.Clear(); $bad = @{} } elseif ($ev -ceq 'end') { $end = $l }; continue }
    if (-not $sg) { continue }
    if ($ev -ceq 'start') { [void]$open.Add(@{ stage = $sg; step = $null; at = (Get-Key $l 'startedAt') }); $bad.Remove($sg); continue }
    if ($ev -cnotin 'end', 'step-start', 'step-end') { continue }
    for ($i = $open.Count - 1; $i -ge 0; $i--) {
      if ($open[$i].stage -cne $sg) { continue }
      if ($null -ne $open[$i].step) { $open.RemoveAt($i) } elseif ($ev -ceq 'end') { $open.RemoveRange($i, $open.Count - $i); break }
    }
    if ($sp -and $ev -ceq 'step-start') { [void]$open.Add(@{ stage = $sg; step = $sp; at = (Get-Key $l 'startedAt') }) }
    if ($sp -and $ev -ceq 'step-end' -and (Get-Key $l 'result') -ceq 'failed' -and -not $bad.ContainsKey($sg)) { $bad[$sg] = $sp }
  }
  $state = if ($null -eq $run) { 'none' } elseif ($null -ne $end) { 'ended' } elseif ($running) { 'running' } else { 'interrupted' }
  $h = if ($open.Count) { $open[$open.Count - 1] } else { @{ stage = $null; step = $null; at = $null } }
  $sec = try { [long][Math]::Floor(($now - [DateTimeOffset][string]$h.at).TotalSeconds) } catch { $null }
  [ordered]@{ state = $state; stage = $h.stage; step = $h.step; startedAt = $h.at; seconds = $sec
    failedInStage = $(if ($h.stage -and $null -eq $h.step) { $bad[$h.stage] })
    result = $(switch ($state) { 'ended' { Get-Key $end 'result' } 'none' { $null } default { $state } })
    code = (Get-Key $end 'code'); failedStage = (Get-Key $end 'failedStage'); failedStep = (Get-Key $end 'failedStep'); status = (Get-Key $end 'status')
    version = (Get-Key $run 'version'); lane = (Get-Key $run 'lane'); runStartedAt = (Get-Key $run 'startedAt'); endedAt = (Get-Key $end 'endedAt') }
}
function Get-InstallOutcome($verdict) {
  $status = [string](Get-Key $verdict 'status'); $result = 'failed'; $code = $null
  if ($status -cmatch '^(FLEET_LIFECYCLE_COMPLETE|BOOTSTRAP_DONE|FLEET_NODE_(ALREADY_AT_THIS_PACKAGE|UPGRADE_IN_PROGRESS|UPGRADE_REQUESTED)|FIRST_INSTALL_HOST_RESET|FLEET_DEBUG_INSTALLED)$' -and
      -not (Get-Key $verdict 'code')) { $result = 'ok' }
  elseif ($status -ceq 'RESTART_THEN_RUN_THE_SAME_COMMAND') { $result = 'restart'; $code = $status }
  else {
    $judged = Get-InstallStageVerdict $verdict
    if ((Get-Key $judged 'status') -ceq 'BOOTSTRAP_DONE') { $result = 'ok' } else { $code = Get-Key $judged 'code'; if (-not $code) { $code = $status } }
  }
  [ordered]@{ result = $result; code = (Get-InstallProgressCode $code); status = (Get-InstallProgressCode $status) }
}
function Close-InstallProgress($verdict) {
  $p = Get-Variable -Name InstallProgress -Scope Script -ValueOnly -ErrorAction SilentlyContinue
  if (-not $p) { return }
  try {
    $o = Get-InstallOutcome $verdict
    $w = if ($o.result -cne 'ok') { Get-InstallProgressState @(Read-InstallProgressLines $p.file) $true } else { @{ stage = $null; step = $null; failedInStage = $null } }
    Add-InstallProgressLine $p.file (ConvertTo-JsonLine -Progress ([ordered]@{ stage = 'run'; event = 'end'; startedAt = $p.startedAt; endedAt = [DateTimeOffset]::UtcNow.ToString('o')
      result = $o.result; code = $o.code; failedStage = $w.stage; failedStep = $(if ($w.step) { $w.step } else { $w.failedInStage }); status = $o.status }))
  } catch { } finally { try { $p.lock.Dispose() } catch { }; $script:InstallProgress = $null }
}
# The start time of the run the progress record holds now ('' when there is none): it names one run.
function Get-InstallProgressRun {
  try {
    $lines = @(Read-InstallProgressLines (Join-Path $InstallProgressRoot 'current.jsonl'))
    if ($lines.Count) { [string](Get-Key (Read-InstallProgressJson $lines[0]) 'startedAt') } else { '' }
  } catch { '' }
}
function Show-InstallProgress($w) {
  try {
    $lines = @(Read-InstallProgressLines (Join-Path $InstallProgressRoot 'current.jsonl'))
    if ($lines.Count -eq 0) { return }
    $first = Read-InstallProgressJson $lines[0]
    if ($w.follow) {
      # The debug session is not the parent of the elevated stage that writes the record, so it knows the run by its
      # start time: the record that was there before the round is not replayed, and a new one starts at its first line.
      $run = [string](Get-Key $first 'startedAt')
      if (-not $run -or $run -ceq [string]$w.skip) { return }
      if ($run -cne [string]$w.run) { $w.run = $run; $w.n = 0 }
    } elseif ([string](Get-Key $first 'pid') -cne [string]$w.pid) { return }
    for (; $w.n -lt $lines.Count; $w.n++) {
      $l = Read-InstallProgressJson $lines[$w.n]
      if ($l -isnot [Collections.IDictionary]) { if ($w.n -eq $lines.Count - 1) { return }; continue }
      $g = { param($k) [string](Get-Key $l $k) }
      $t = & $g 'endedAt'; if (-not $t) { $t = & $g 'startedAt' }
      $c = try { ([DateTimeOffset]$t).ToLocalTime().ToString('HH:mm:ss') } catch { '--:--:--' }
      $s = & $g 'stage'; $e = & $g 'event'
      $words = if ($s -cne 'run') { $s, (& $g 'step'), $(if ($e -clike '*start') { 'started' } else { & $g 'result' }) }
        elseif ($e -ceq 'start') { 'RUN STARTED', (& $g 'version'), (& $g 'lane') }
        else { 'RUN', (& $g 'result').ToUpperInvariant(), (@((& $g 'failedStage'), (& $g 'failedStep')) -ne '' -join '/') }
      [Console]::Out.WriteLine((@($c) + $words + (& $g 'code') -ne '' -join ' '))
    }
  } catch { }
}
# A child's verdict is the last object it printed that has a status; a step line ({name, result, ...}) or nothing is no verdict:
# STAGE_CHILD_PRINTED_NO_VERDICT, by name (the lines it printed are in the stage's output file already).
function Get-StageVerdict($run, [string]$child) {
  if ($run.last -is [Collections.IDictionary] -and [string](Get-Key $run.last 'status')) { return $run.last }
  [ordered]@{ status = 'STAGE_CHILD_PRINTED_NO_VERDICT'; child = $child; exit = $run.exit; timedOut = $run.timedOut }
}
# Preserve the classified code and source position without publishing raw stderr.
function Add-StageChildFailure($run, [string]$child, [string]$out) {
  $stderrCode = Get-Key $run 'stderrCode'
  $terminalCode = Get-StageChildCode (Get-Key $run.last 'code')
  $code = if ($stderrCode) { $stderrCode } elseif ($terminalCode) { $terminalCode } else { 'STAGE_CHILD_FAILED' }
  # The session's compact result supports one cause and the legacy carrier labels.
  $summary = if ($code -cmatch '^[A-Z][A-Z0-9_]{1,90}(?::(?:ciToken|appKey|upgradeToken|heartbeatToken))?$') { $code } else { ($code -split ':', 2)[0] }
  $position = Get-Key $run 'stderr'
  $note = [ordered]@{ child = $child; exit = $run.exit; stderr = $position; code = $summary }
  # Why there was no code is diagnosis the install record needs every round, not only a debug one: the exception class
  # (already held to those the stage's own patterns accept) and the failed step's name (the child's step lines, held to the
  # same shape the installer's are), never free text or a path.
  $type = Get-Key $run 'stderrType'
  if ($type -is [string] -and $type -cmatch '^(?:System|Microsoft)\.[A-Za-z0-9_.]{1,120}Exception$') { $note.type = $type }
  # Binding error id and parameter on every lane (names only).
  $errorId = Get-Key $run 'stderrErrorId'
  if ($errorId -is [string] -and $errorId -cmatch '^[A-Za-z][A-Za-z0-9]{1,80}$') { $note.errorId = $errorId }
  $parameter = Get-Key $run 'stderrParameter'
  if ($parameter -is [string] -and $parameter -cmatch '^[A-Za-z][A-Za-z0-9]{0,60}$') { $note.parameter = $parameter }
  $last = Get-Key $run 'last'
  $step = Get-Key $last 'name'
  if ((Get-Key $last 'result') -ceq 'failed' -and $step -is [string] -and $step -cmatch '^[a-z][a-z0-9-]{0,60}$') { $note.step = $step }
  if ($DebugBase) {
    $note.sourcePosition = $position
    $note.stderrCode = $stderrCode
    $note.timedOut = Get-Key $run 'timedOut'
    # Save the structured terminal as one line. The launcher's JSON may span
    # more lines than the log tail, and may be followed by a diagnostic note.
    $note.last = ConvertTo-FleetDebugDiagnostic $run.last
    if ($note.last -is [Collections.IDictionary] -and (Get-Key $note.last 'code')) { $note.last['code'] = $terminalCode }
  }
  Add-ResultLine $out (ConvertTo-JsonLine $note -Progress)
  $summary
}
# The outer run's reading of a stage's output file: every line, and the verdict (the last object with a status) or $null.
function Read-StageResult([string]$path) {
  $text = if ($path -and [IO.File]::Exists($path)) { $fs = New-Object IO.FileStream($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite); try { (New-Object IO.StreamReader($fs, (New-Object Text.UTF8Encoding($false)))).ReadToEnd() } finally { $fs.Dispose() } } else { $null }
  $last = Get-LastJsonLine $text
  [ordered]@{ lines = @(([string]$text) -split "`r?`n" | Where-Object { $_ -ne '' }); last = $(if ($last -is [Collections.IDictionary] -and [string](Get-Key $last 'status')) { $last } else { $null }) }
}
# One HTTP attempt. The response headers and each pending read have a 30 s timeout; a download that keeps arriving has no
# total deadline (its bytes are held to the pin at the end).
function Receive-Prereq($item, [string]$partial, [long]$offset) {
  $expected = [long]$item['bytes']
  $request = [Net.WebRequest]::Create([string]$item['url'])
  $request.UserAgent = 'fleet-node-bootstrap'
  $request.MaximumAutomaticRedirections = 5
  if ($offset -gt 0) { $request.AddRange($offset) }
  $response = $null
  try {
    try {
      $pending = $request.GetResponseAsync()
      if (-not $pending.Wait(30000)) { return @{ state = 'retry'; reason = 'timeout' } }
      $response = $pending.Result
    }
    catch {
      $failure = $_.Exception
      while ($failure -is [Management.Automation.MethodInvocationException] -or $failure -is [AggregateException]) {
        $failure = $failure.InnerException
      }
      if ($failure -is [Net.WebException]) {
        $response = $failure.Response
        if ($null -ne $response) {
          $status = [int]$response.StatusCode
          if ($status -eq 416 -and $offset -gt 0) { return @{ state = 'restart'; reason = 'HTTP_416' } }
          $state = if ($status -ge 500 -and $status -lt 600) { 'retry' } else { 'refused' }
          return @{ state = $state; reason = "HTTP_$status" }
        }
        $state = if ($failure.Status -in @('TrustFailure', 'SecureChannelFailure', 'ProtocolError')) { 'refused' } else { 'retry' }
        return @{ state = $state; reason = [string]$failure.Status }
      }
      if ($failure -is [IO.IOException] -or $failure -is [TimeoutException]) {
        return @{ state = 'retry'; reason = $failure.GetType().Name }
      }
      throw
    }
    $status = [int]$response.StatusCode
    $length = $response.ContentLength
    if ($status -eq 200) {
      # The server ignored Range, or this is the first GET. Discard the old fragment before writing the full response.
      [IO.File]::Delete($partial)
      $offset = 0
      if ($length -lt 0) { $length = $expected }
      $mode = [IO.FileMode]::CreateNew
    } elseif ($status -eq 206) {
      if ($offset -eq 0 -or $response.Headers['Content-Range'] -cne "bytes ${offset}-$($expected - 1)/$expected" -or
          ($length -ge 0 -and $length -ne ($expected - $offset))) { return @{ state = 'restart'; reason = 'CONTENT_RANGE' } }
      $mode = [IO.FileMode]::Append
      $length = $expected - $offset
    } else { return @{ state = 'refused'; reason = "HTTP_$status" } }
    if ($length -gt ($expected - $offset)) { return @{ state = 'length'; bytes = ($offset + $length) } }
    $stream = $response.GetResponseStream()
    $file = [IO.File]::Open($partial, $mode, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
      $buffer = New-Object byte[] 65536
      $received = $offset
      while ($true) {
        try {
          $read = $stream.ReadAsync($buffer, 0, $buffer.Length)
          if (-not $read.Wait(30000)) { return @{ state = 'retry'; reason = 'timeout' } }
          $count = $read.Result
        } catch { return @{ state = 'retry'; reason = 'interrupted_body' } }
        if ($count -eq 0) { break }
        $received += $count
        if ($received -gt $expected) { return @{ state = 'length'; bytes = $received } }
        $file.Write($buffer, 0, $count)
      }
      if ($received -lt ($offset + $length)) { return @{ state = 'retry'; reason = 'short_body' } }
      return @{ state = 'complete' }
    } finally { $file.Dispose() }
  } finally {
    $request.Abort()
    if ($null -ne $response) { $response.Close() }
  }
}

# Local and downloaded bytes both have to match the pin before this file can be used; so does a file already at the target,
# which is otherwise removed and fetched again. Downloads try $urls in order, by default the shared Release fleet-prereqs (when
# the package's repository is known) and then the pinned URL: a source that fails (404, retries spent, other bytes) hands over
# to the next, and only the last one's failure stops the run.
function Get-Prereq($item, [string]$dest, [scriptblock]$waitBeforeRetry = { param($milliseconds) Start-Sleep -Milliseconds $milliseconds }, [string[]]$urls = $null) {
  $target = Join-Path $dest $item['fileName']
  $local = Join-Path $script:From $item['fileName']
  $partial = $target + '.part'
  if ([IO.File]::Exists($target)) {
    if ((Get-Item -LiteralPath $target).Length -eq [long]$item['bytes'] -and (Sha256File $target) -ceq $item['sha256']) { return $target }
    [IO.File]::Delete($target)
  }
  try {
    [IO.File]::Delete($partial)
    if ([IO.File]::Exists($local) -and (Sha256File $local) -ceq $item['sha256']) {
      [IO.File]::Copy($local, $partial, $false)
      $len = (Get-Item -LiteralPath $partial).Length
    } else {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      if ($null -eq $urls) {
        $urls = @([string]$item['url'])
        $repository = Get-Variable -Name PrereqStoreRepository -Scope Script -ValueOnly -ErrorAction SilentlyContinue
        if ($repository) { $urls = @((Get-PrereqStoreUrl $repository $item['sha256'])) + $urls }
      }
      $tier = 0
      foreach ($url in $urls) {
        $tier++
        $source = @{ url = $url; bytes = $item['bytes']; fileName = $item['fileName']; sha256 = $item['sha256'] }
        if ($tier -gt 1) { [IO.File]::Delete($partial) }
        $maxAttempts = 5
        $attempts = 0
        $download = @{ state = 'retry'; reason = 'none' }
        while ($attempts -lt $maxAttempts) {
          $offset = if ([IO.File]::Exists($partial)) { (Get-Item -LiteralPath $partial).Length } else { 0 }
          if ($offset -ge [long]$item['bytes']) { [IO.File]::Delete($partial); $offset = 0 }
          $attempts++
          $download = Receive-Prereq $source $partial $offset
          if ($download.state -notin @('retry', 'restart')) { break }
          if ($download.state -eq 'restart') { [IO.File]::Delete($partial) }
          if ($attempts -ge $maxAttempts) { break }
          $delay = [int](1000 * [Math]::Pow(2, $attempts - 1))
          & $waitBeforeRetry $delay
        }
        if ($tier -ge $urls.Count -or ($download.state -eq 'complete' -and (Get-Item -LiteralPath $partial).Length -eq [long]$item['bytes'] -and
            (Sha256File $partial) -ceq $item['sha256'])) { break }
      }
      if ($download.state -ne 'complete' -and $download.state -ne 'length') {
        $code = if ($download.state -eq 'refused') { 'PREREQ_DOWNLOAD_REFUSED' } else { 'PREREQ_DOWNLOAD_RETRY_EXHAUSTED' }
        Stop-Bootstrap 'prereq' $code ([ordered]@{ name = $item['fileName']; attempts = $attempts; reason = $download.reason })
      }
      $len = if ($download.state -eq 'length') { $download.bytes } else { (Get-Item -LiteralPath $partial).Length }
    }
    if ($len -ne [long]$item['bytes'] -or (Sha256File $partial) -cne $item['sha256']) {
      Stop-Bootstrap 'prereq' 'PREREQ_HASH_MISMATCH' ([ordered]@{ name = $item['fileName']; bytes = $len })
    }
    [IO.File]::Move($partial, $target)
  } finally {
    [IO.File]::Delete($partial)
  }
  $target
}

# The elevated lanes (a debug round, a formal reinstall's approval, the stale reinstall entry) against the window's own.
function Test-BootstrapElevatedLane { [bool]($DebugRound -or $approval -or $StaleReinstall) }

# The lane's prerequisite cache, kept across runs: admin-only for the elevated lanes, beside the work directories otherwise.
function Get-PrereqCacheRoot {
  if (Test-BootstrapElevatedLane) {
    $root = Join-Path $FleetDebugRoot 'work\prereq'
    New-FleetDebugDirectory $root
  } else {
    $root = Join-Path $WorkParent 'prereq'
    [void][IO.Directory]::CreateDirectory($root)
  }
  $root
}

# A role image's place in a prerequisite cache root. The cache directory is already named by the digest, so the image in it
# goes by a short fixed name: under its listed name (role-image-<64 hex>) one path carried two 64-hex names, which a deep root
# (a runner's temp directory) pushed past MAX_PATH.
function Get-RoleImageCacheFile([string]$root, [string]$digest) { Join-Path (Join-Path $root $digest) 'image.tar.gz' }

# A pinned prerequisite is fetched once into <cache>\<sha256> and taken from there in every later run of the lane; the run's
# own directory gets a hard link to it (elevated lanes) or a copy held to the pin (the window).
function Get-InstallPrereq($item, [string]$dest) {
  $digest = [string]$item['sha256']
  if ($digest -cnotmatch '^[0-9a-f]{64}$') { throw 'PREREQ_NOT_PINNED' }
  $cache = Join-Path (Get-PrereqCacheRoot) $digest
  if (Test-BootstrapElevatedLane) { New-FleetDebugDirectory $cache } else { [void][IO.Directory]::CreateDirectory($cache) }
  $cached = Get-Prereq $item $cache
  $file = Join-Path $dest $item['fileName']
  if ([IO.File]::Exists($file)) { [IO.File]::Delete($file) }
  if (Test-BootstrapElevatedLane) { $null = New-Item -ItemType HardLink -Path $file -Target $cached }
  else { $file = Copy-ToWork $cached $dest $digest }
  $file
}

# The shared Release that keeps each role image once, named by its compressed digest (rollout/fleet/delivery-assets.mjs:
# IMAGE_STORE_TAG and storeAssetName; rollout/fleet/test/entry-docs.test.mjs holds the two equal).
$ImageStoreTag = 'fleet-role-images'
function Get-ImageStoreUrl([string]$repository, [string]$sha256) {
  'https://github.com/' + $repository + '/releases/download/' + $ImageStoreTag + '/sha256-' + $sha256 + '.tar.gz'
}
# The shared Release that keeps each pinned prerequisite once, by its sha256 (delivery-assets.mjs PREREQ_STORE_TAG and
# prereqStoreName; rollout/test/fleet-accept-seal.test.mjs holds the two equal). Get-Prereq tries it before a pinned URL.
$PrereqStoreTag = 'fleet-prereqs'
function Get-PrereqStoreUrl([string]$repository, [string]$sha256) {
  'https://github.com/' + $repository + '/releases/download/' + $PrereqStoreTag + '/sha256-' + $sha256
}
# The stored file's length (only to resume its download: its bytes are held to the digest), or $null when the store has none (404).
function Get-ImageStoreLength([string]$url, [scriptblock]$waitBeforeRetry = { param($milliseconds) Start-Sleep -Milliseconds $milliseconds }) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $reason = 'none'
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    $request = [Net.WebRequest]::Create($url)
    $request.UserAgent = 'fleet-node-bootstrap'
    $request.MaximumAutomaticRedirections = 5
    $response = $null
    try {
      try {
        $pending = $request.GetResponseAsync()
        if (-not $pending.Wait(30000)) { $reason = 'timeout' }
        else {
          $response = $pending.Result
          if ($response.ContentLength -gt 0) { return [long]$response.ContentLength }
          $reason = 'NO_LENGTH'
        }
      } catch {
        $failure = $_.Exception
        while ($failure -is [Management.Automation.MethodInvocationException] -or $failure -is [AggregateException]) { $failure = $failure.InnerException }
        if ($failure -isnot [Net.WebException]) { throw }
        $response = $failure.Response
        $status = if ($null -ne $response) { [int]$response.StatusCode } else { 0 }
        if ($status -eq 404) { return $null }
        if ($status -ne 0 -and $status -ne 429 -and ($status -lt 500 -or $status -ge 600)) {
          Stop-Bootstrap 'assets' 'ROLE_IMAGE_STORE_REFUSED' ([ordered]@{ url = $url; reason = "HTTP_$status" })
        }
        $reason = if ($status) { "HTTP_$status" } else { [string]$failure.Status }
      }
    } finally {
      $request.Abort()
      if ($null -ne $response) { $response.Close() }
    }
    if ($attempt -lt 5) { & $waitBeforeRetry ([int](1000 * [Math]::Pow(2, $attempt - 1))) }
  }
  Stop-Bootstrap 'assets' 'ROLE_IMAGE_STORE_RETRY_EXHAUSTED' ([ordered]@{ url = $url; attempts = 5; reason = $reason })
}
# The window's first install: a role image the first-install sums list but the -From directory lacks is taken by its digest from
# the shared store into the prerequisite cache, then copied into -From under its listed name (held to the pin), so the asset set
# and every later step see the directory they always did. The elevated -StaleReinstall entry takes them the same way (into the
# elevated lanes' cache), before it copies -From into its assets. Not in a delivery, a debug round or an approved lane (their
# assets are handed over complete). The store having none (404) leaves the directory as it was. Returns the names now present.
function Add-StoredRoleImages($firstSums, [string[]]$present, [string]$acceptanceFile) {
  $out = @($present)
  if ($null -eq $firstSums -or $delivery -or $DebugRound -or $approval) { return , $out }
  # A listed image already in -From counts only when its bytes are the pinned ones: a copy cut short is taken again, not refused.
  $missing = @(@($firstSums.Keys) | Where-Object { $_ -cmatch '^role-image-[0-9a-f]{64}\.tar\.gz$' -and ($out -cnotcontains $_ -or
    -not [IO.File]::Exists((Join-Path $script:From $_)) -or (Sha256File (Join-Path $script:From $_)) -cne [string]$firstSums[$_]) })
  if (-not $missing.Count) { return , $out }
  $repository = $null
  if ([IO.File]::Exists($acceptanceFile)) {
    try { $repository = [string](Get-Key ((New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($acceptanceFile))) 'repository') } catch { }
  }
  if ($repository -cnotmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { return , $out }
  foreach ($name in $missing) {
    $digest = [string]$firstSums[$name]
    if ($digest -cnotmatch '^[0-9a-f]{64}$') { continue }
    $cached = Get-RoleImageCacheFile (Get-PrereqCacheRoot) $digest
    $cache = Split-Path -Parent $cached
    $cacheName = Split-Path -Leaf $cached
    if (-not ([IO.File]::Exists($cached) -and (Sha256File $cached) -ceq $digest)) {
      $url = Get-ImageStoreUrl $repository $digest
      $bytes = Get-ImageStoreLength $url
      if ($null -eq $bytes) { continue }
      [void][IO.Directory]::CreateDirectory($cache)
      $cached = Get-Prereq @{ fileName = $cacheName; sha256 = $digest; bytes = $bytes; url = $url } $cache -urls @($url)
    }
    # As Get-Prereq: copy under a temporary name, check the digest, then move into place, so a killed copy never sits under the name.
    $placed = Join-Path $script:From $name
    $part = $placed + '.part'
    try {
      if ([IO.File]::Exists($part)) { [IO.File]::Delete($part) }
      [IO.File]::Copy($cached, $part, $true)
      if ((Sha256File $part) -cne $digest) { throw ('LOCAL_COPY_NOT_THE_PINNED:' + $name) }
      if ([IO.File]::Exists($placed)) { [IO.File]::Delete($placed) }
      [IO.File]::Move($part, $placed)
    }
    catch { Stop-Bootstrap 'assets' 'ROLE_IMAGE_FROM_NOT_WRITABLE' ([ordered]@{ name = $name; reason = [string]$_.Exception.Message; hint = 'copy the assets to a folder on a local disk and run again' }) }
    finally { if ([IO.File]::Exists($part)) { [IO.File]::Delete($part) } }
    if ($out -cnotcontains $name) { $out += $name }
  }
  , $out
}
# After the prerequisite step: only the digests the current manifest names stay in the lane's cache, and $keep (the version's role
# images, which Add-StoredRoleImages takes into it). A directory that cannot be removed now is skipped (the next run tries again):
# this clean-up never stops the install.
function Remove-UnlistedPrereqCache($m, [string[]]$keep = @()) {
  $root = Get-PrereqCacheRoot
  $listed = @(@($m['items']) + @($m['debs']) | Where-Object { $_ } | ForEach-Object { [string]$_['sha256'] }) + @($keep)
  foreach ($dir in @(Get-ChildItem -LiteralPath $root -Directory -Force -ErrorAction Stop)) {
    if ($dir.Name -cmatch '^[0-9a-f]{64}$' -and $dir.Name -cnotin $listed) {
      try { [IO.Directory]::Delete($dir.FullName, $true) } catch { }
    }
  }
}
# L1: a zip expanded once per sha256 into the tools cache: into a new directory, marked complete, then renamed into place; a directory
# found incomplete (a cut-off run) is renamed aside, kept, and the expansion done again.
function Test-ProtectedToolTree([string]$zip, [string]$dir) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $root = [IO.Path]::GetFullPath($dir).TrimEnd('\') + '\'
  $entries = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::OrdinalIgnoreCase)
  $archive = [IO.Compression.ZipFile]::OpenRead($zip)
  try {
    foreach ($entry in $archive.Entries) {
      if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\')) { continue }
      $file = [IO.Path]::GetFullPath((Join-Path $root ($entry.FullName.Replace('/', '\'))))
      if (-not $file.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or $entries.ContainsKey($file) -or
          $file -ieq ($root + '.bootstrap-complete')) { return $false }
      $entries.Add($file, $entry)
    }
    if (-not $entries.Count) { return $false }
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($dir)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      while ($pending.Count) {
        foreach ($file in [IO.Directory]::EnumerateFileSystemEntries($pending.Pop())) {
          $attributes = [IO.File]::GetAttributes($file)
          if ($attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
          if ($attributes -band [IO.FileAttributes]::Directory) { $pending.Push($file); continue }
          if ($file -ieq ($root + '.bootstrap-complete')) { continue }
          if (-not $entries.ContainsKey($file)) { return $false }
          $entry = $entries[$file]
          if ([IO.FileInfo]::new($file).Length -ne $entry.Length) { return $false }
          $source = $entry.Open()
          try { $expected = [BitConverter]::ToString($sha.ComputeHash($source)) } finally { $source.Dispose() }
          $source = [IO.File]::OpenRead($file)
          try { $actual = [BitConverter]::ToString($sha.ComputeHash($source)) } finally { $source.Dispose() }
          if ($expected -cne $actual) { return $false }
          [void]$entries.Remove($file)
        }
      }
      $entries.Count -eq 0
    } finally { $sha.Dispose() }
  } finally { $archive.Dispose() }
}

function Expand-Cached([string]$zip, [string]$name, [string]$sha256, $maxEntryPathLength,
    [string]$cacheRoot = (Join-Path $WorkParent 'tools'), [string]$protectedInputDirectory) {
  if ($sha256 -cnotmatch '^[0-9a-f]{64}$') { throw ('PREREQ_ZIP_SHA256:' + $name) }
  if (-not (($maxEntryPathLength -is [int] -or $maxEntryPathLength -is [long]) -and $maxEntryPathLength -gt 0 -and $maxEntryPathLength -le [int]::MaxValue)) { throw ('PREREQ_ZIP_MAX_ENTRY_PATH_LENGTH:' + $name) }
  $dir = Join-Path $cacheRoot ($name + '-' + $sha256)
  $partial = $dir + '.p-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
  # Windows' default MAX_PATH includes the terminating NUL. Count the actual temporary prefix, archive root and completion marker.
  $longestPathLength = $partial.Length + 1 + [Math]::Max([long]$maxEntryPathLength, '.bootstrap-complete'.Length)
  if ($longestPathLength -gt 259) { throw ('TOOL_CACHE_PATH_TOO_LONG:' + $name + ':' + $longestPathLength + '>259:' + $partial) }
  # The install mutex serializes the protected cache. Normal bootstraps may run in parallel in the operator's session.
  $lock = $null; $locked = $false
  try {
    if (-not $protectedInputDirectory) {
      $lock = [Threading.Mutex]::new($false, ('Local\CluedBootstrap.Tool.' + $name + '.' + $sha256))
      try { $locked = $lock.WaitOne() } catch [Threading.AbandonedMutexException] { $locked = $true }
    }
    $state = Get-ExtractState $dir $sha256
    if ($protectedInputDirectory) { $zip = Copy-ToWork $zip $protectedInputDirectory $sha256 }
    if ($state -ceq 'complete' -and (-not $protectedInputDirectory -or (Test-ProtectedToolTree $zip $dir))) { return $dir }
    if ($state -cne 'absent') { [IO.Directory]::Move($dir, $dir + '.i-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)) }
    [void][IO.Directory]::CreateDirectory($partial)
    Invoke-PrereqTar $zip $partial
    if ($protectedInputDirectory -and -not (Test-ProtectedToolTree $zip $partial)) { throw ('PROTECTED_TOOL_CACHE_INVALID:' + $name) }
    [IO.File]::WriteAllText((Join-Path $partial '.bootstrap-complete'), $sha256)
    [IO.Directory]::Move($partial, $dir)
    $dir
  } finally {
    if ($locked) { $lock.ReleaseMutex() }
    if ($lock) { $lock.Dispose() }
  }
}

function Invoke-PrereqTar([string]$zip, [string]$destination) {
  & $TarExe -x -f $zip -C $destination
  if ($LASTEXITCODE -ne 0) { throw ('PREREQ_ZIP_EXTRACT_FAILED:' + $LASTEXITCODE + ':' + $zip) }
}

function Get-BootstrapUpgradeRoute($run) {
  $upgradeStatus = [string](Get-Key $run.last 'status')
  if ($upgradeStatus -ceq 'FLEET_NODE_UPGRADE_IN_PROGRESS') {
    try { if (-not (Test-FleetUpgradeInProgress $run.last)) { return 'Reinstall' } }
    catch { throw 'FLEET_UPGRADER_HEARTBEAT_UNKNOWN' }
  }
  if ($upgradeStatus -ceq 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL' -or (Get-Key $run.last 'code') -ceq 'NODE_HAS_NO_INSTALL_FIRST_INSTALL_PATH') { return 'Reinstall' }
  if ($run.exit -eq 0 -and $upgradeStatus -cin @('FLEET_NODE_ALREADY_AT_THIS_PACKAGE','FLEET_NODE_UPGRADE_IN_PROGRESS','FLEET_NODE_UPGRADE_REQUESTED')) { return 'Complete' }
  'Refused'
}

function Get-FleetSealedInstallPins($fingerprint, [string]$assets, [string]$residentTree) {
  $tag = 'fleet-node-' + $fingerprint.version
  $sums = Join-Path $assets "$tag.first-install.SHA256SUMS"
  $kit = Join-Path $assets "$tag.first-install-kit.json"
  $accept = Join-Path $assets "$tag.acceptance.json"
  $operation = Split-Path -Parent $assets
  foreach ($file in @((Split-Path -Parent $operation), $operation, $assets, $sums, $kit, $accept)) { Assert-FleetDeliveryTrust $file }
  if ((Sha256File $accept) -cne $fingerprint.acceptance_sha256) { throw 'FLEET_REINSTALL_SUBJECT_CHANGED' }
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer; $js.MaxJsonLength = 16777216
  $a = $js.DeserializeObject([IO.File]::ReadAllText($accept))
  $kitSha = [string](Get-Key $a 'firstInstallKitSha256')
  $first = Read-Sha256Sums ([IO.File]::ReadAllText($sums))
  if ($kitSha -cnotmatch '^[0-9a-f]{64}$' -or (Sha256File $kit) -cne $kitSha -or $first["$tag.first-install-kit.json"] -cne $kitSha) {
    throw 'FIRST_INSTALL_KIT_CHANGED'
  }
  $manifest = Join-Path $residentTree 'rollout\fleet\prereq-manifest.json'
  $pins = $js.DeserializeObject([IO.File]::ReadAllText($kit))
  $out = @{ manifestSha = (Sha256File $manifest); firstSumsSha = (Sha256File $sums); kitSha = $kitSha
    controllerSha = (Get-Key (Get-Key $pins 'record') 'controllerNodeSha256') }
  foreach ($hash in $out.Values) { if ($hash -cnotmatch '^[0-9a-f]{64}$') { throw 'PROTECTED_INSTALL_INPUTS_REFUSED' } }
  $out
}

function Get-ProtectedInstallInputs([string]$stageDir, $sealed = $null) {
  $assets = Join-Path $stageDir 'assets'
  $accept = Copy-ToWork $AcceptanceFile $assets $AcceptanceSha256
  $sumsCopy = Copy-ToWork $FirstInstallSums $assets $(if ($sealed) { $sealed.firstSumsSha } else { $FirstInstallSumsSha256 })
  $first = Read-Sha256Sums ([IO.File]::ReadAllText($sumsCopy))
  $assetDir = Split-Path -Parent $FirstInstallSums
  foreach ($name in $first.Keys) {
    if ($name -cne [IO.Path]::GetFileName($Kit) -and $name -cnotmatch '^role-image-[0-9a-f]{64}\.tar\.gz$') { throw 'FIRST_INSTALL_ASSET_NAME_REFUSED' }
    if ($DebugBase -and $name -cmatch '^role-image-[0-9a-f]{64}\.tar\.gz$') {
      $null = New-Item -ItemType HardLink -Path (Join-Path $assets $name) -Target (Join-Path $assetDir $name)
    } else {
      $null = Copy-ToWork (Join-Path $assetDir $name) $assets $first[$name]
    }
  }
  if ($first[[IO.Path]::GetFileName($Kit)] -cne $(if ($sealed) { $sealed.kitSha } else { $KitSha256 })) { throw 'FIRST_INSTALL_KIT_CHANGED' }

  $pm = Copy-ToWork $PrereqManifest $stageDir $(if ($sealed) { $sealed.manifestSha } else { $PrereqManifestSha256 })
  $kitJson = New-Object Web.Script.Serialization.JavaScriptSerializer -Property @{ MaxJsonLength = [int]::MaxValue }
  if ($sealed) {
    $manifest = $kitJson.DeserializeObject([IO.File]::ReadAllText($pm))
    if ((Test-PrereqManifest $manifest (Get-NeededPrereqs $true) $true).Count) { throw 'PREREQ_MANIFEST_REFUSED' }
  }
  $kitCopy = Join-Path $assets ([IO.Path]::GetFileName($Kit))
  $controllerSha = Get-Key (Get-Key ($kitJson.DeserializeObject([IO.File]::ReadAllText($kitCopy))) 'record') 'controllerNodeSha256'
  if ($controllerSha -cnotmatch '^[0-9a-f]{64}$' -or [IO.Path]::GetFileName($ControllerNode) -cne 'node.exe') { throw 'FIRST_INSTALL_CONTROLLER_NODE_REFUSED' }
  if ($sealed -and $controllerSha -cne $sealed.controllerSha) { throw 'CONTROLLER_NODE_NOT_THE_FLEETS' }
  $node = Copy-ToWork $ControllerNode (Join-Path $stageDir 'node') $controllerSha
  [ordered]@{ assets = $assets; acceptance = $accept; kit = $kitCopy; node = $node; manifest = $pm;
    environment = @{ PATH = 'C:\Windows\System32;C:\Windows'; PSModulePath = $env:PSModulePath; NODE_OPTIONS = ''; NODE_PATH = '' } }
}

function Add-ProtectedInstallTools($inputs, [string]$stageDir) {
  Assert-FleetJournalRoot $ProtectedToolCache
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer
  $tools = @{ node = $inputs.node }
  foreach ($item in @($js.DeserializeObject([IO.File]::ReadAllText($inputs.manifest))['items'])) {
    $name = [string]$item['name']
    if (@('git','python','actions-runner') -cnotcontains $name) { continue }
    if ($item['fileName'] -cnotmatch '^[A-Za-z0-9_-][A-Za-z0-9._-]*\.zip$') { throw 'FIRST_INSTALL_TOOL_NAME_REFUSED' }
    $zip = Join-Path $PrereqDirectory $item['fileName']
    $toolDir = Expand-Cached $zip $name $item['sha256'] (Get-Key $item 'maxEntryPathLength') $ProtectedToolCache $stageDir
    if ($name -ceq 'actions-runner') { $inputs['runner'] = $toolDir; continue }
    $exe = @(Get-ChildItem -LiteralPath $toolDir -Recurse -File -Filter ($name + '.exe') | Where-Object { $name -cne 'git' -or $_.Directory.Name -ceq 'cmd' })
    if ($exe.Count -ne 1) { throw 'FIRST_INSTALL_TOOL_NOT_ONE' }
    $tools[$name] = $exe[0].FullName
  }
  if ($tools.Count -ne 3 -or -not (Get-Key $inputs 'runner')) { throw 'FIRST_INSTALL_TOOLS_MISSING' }
  $path = (@('node','git','python') | ForEach-Object { Split-Path -Parent $tools[$_] }) -join ';'
  $inputs.environment.PATH = $path + ';C:\Windows\System32;C:\Windows'
}

function Invoke-FirstInstallLauncher([string]$stageDir, [string]$archive, [string]$entry, $inputFiles, [string]$out, [scriptblock]$BeforeLaunch,
    [string]$PrepareDirectory, [string]$PreservedConnectionFile, [string]$DebugLaunchId) {
  $recordProgress = Test-Path -LiteralPath 'function:Write-InstallProgress'
  $work = if ($PrepareDirectory) { $PrepareDirectory } else { Join-Path $stageDir 'prepare' }
  $marker = Join-Path $work 'prepared.json'
  $prepared = if ($PrepareDirectory -and [IO.File]::Exists($marker)) { Read-FleetConnectionJson $marker } else {
    if ($PrepareDirectory -and [IO.Directory]::Exists($work)) {
      # No launcher starts before its prepared record has been committed.
      Assert-FleetDeliveryTrust $work
      [IO.Directory]::Delete($work, $true)
    }
    $args = @($entry, 'prepare', '--artifact', $archive, '--artifact-sha', $ArchiveSha256,
      '--acceptance', $inputFiles.acceptance, '--work', $work, '--from', $inputFiles.assets)
    if ($PreservedConnectionFile) { $args += @('--preserved-connection', $PreservedConnectionFile) }
    if ($DebugBase) { $args += '--debug' }
    if ($recordProgress) { Write-InstallProgress 'prepare' 'start' }
    $run = Invoke-StageChild $inputFiles.node $args 0 $out $inputFiles.environment
    $answer = Get-StageVerdict $run 'install.mjs'
    if ($run.exit -ne 0 -or (Get-Key $answer 'status') -cne 'FLEET_NODE_FIRST_INSTALL_PREPARED') {
      $answer['code'] = Add-StageChildFailure $run 'install.mjs' $out
      return $answer
    }
    if ($recordProgress) { Write-InstallProgress 'prepare' 'end' }
    $answer
  }
  $launcher = Get-Key $prepared 'launcher'
  $file = Join-Path $work 'launcher.ps1'
  if ((Get-Key $launcher 'path') -cne $file -or (Get-Key $launcher 'sha256') -cne (Sha256File $file)) { throw 'LAUNCHER_CHANGED' }
  if ($PrepareDirectory -and -not [IO.File]::Exists($marker)) { Write-FleetJournalJson $marker $prepared }
  if ($BeforeLaunch) { & $BeforeLaunch }
  $args = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $file, '-RunApprovedInstall')
  if ($PrepareDirectory) {
    # The entry and diagnostics script come from the same verified archive
    # extracted into the install stage's private directory.
    $diagnosticsScript = Join-Path (Split-Path -Parent $entry) 'bootstrap.ps1'
    $args += @('-DebugRetry', '-DebugDiagnosticsScript', $diagnosticsScript)
    if ($DebugLaunchId) { $args += @('-DebugLaunchId', $DebugLaunchId) }
  }
  if ($recordProgress) { Write-InstallProgress 'launcher' 'start' }
  $run = Invoke-StageChild $PowerShellExe $args 0 $out $inputFiles.environment -ProgressStage 'launcher'
  $verdict = Get-StageVerdict $run 'launcher'
  if ($run.exit -ne 0 -or (Get-Key $verdict 'status') -cne 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED') {
    $code = Add-StageChildFailure $run 'launcher' $out
    if ((Get-Key $verdict 'status') -ceq 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED') { Stop-StageWithCause 'LAUNCHER_EXIT_CONFLICT' $code }
    $verdict['code'] = $code
  } elseif ($recordProgress) { Write-InstallProgress 'launcher' 'end' }
  $verdict
}

function Assert-FleetDebugResumeCheck([bool]$matched, [string]$check, [string]$field, $actual, $expected,
    [switch]$Pause, [switch]$Replacement, [Collections.Generic.List[object]]$Checks) {
  if ($matched) { return }
  $prefix = if ($Pause) { 'FLEET_DEBUG_PAUSE_CHANGED:' } elseif ($Replacement) { 'FLEET_DEBUG_REPLACEMENT_UNCONFIRMED:' }
    else { 'FLEET_DEBUG_COMPANION_RESUME_SUBJECT_CHANGED:' }
  $failure = [ordered]@{code=($prefix + $check); field=$field; actual=$actual; expected=$expected}
  if ($null -ne $Checks) { $Checks.Add($failure); return }
  Stop-FleetDebugResumeChecks @($failure)
}

function Stop-FleetDebugResumeChecks($checks) {
  if ($checks.Count -eq 0) { return }
  $first = $checks[0]
  $exception = [InvalidOperationException]::new($first.code)
  $exception.Data['StageFailureCode'] = $first.code
  $exception.Data['FleetDebugResumeCheck'] = [ordered]@{field=$first.field; actual=$first.actual; expected=$first.expected}
  $exception.Data['FleetDebugResumeChecks'] = @($checks | ForEach-Object { $_ })
  throw $exception
}

function Get-FleetRecoveryPathItem([string]$path) {
  # Recovery validates the approval and asset bytes before extracting the
  # archive that supplies package-lifecycle.ps1.
  if (-not (Test-SafePath $path)) { throw 'FLEET_REINSTALL_ROOT_REFUSED' }
  $leaf = $null
  for ($part = $path; $part; $part = [IO.Path]::GetDirectoryName($part)) {
    try { $item = Get-Item -LiteralPath $part -Force -ErrorAction Stop }
    catch [Management.Automation.ItemNotFoundException] { $item = $null }
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw ('FLEET_RESOURCE_REPARSE_POINT:' + $path)
    }
    if ($part -ceq $path) { $leaf = $item }
    if ($part -eq [IO.Path]::GetPathRoot($part)) { break }
  }
  $leaf
}

function Read-FleetRecoveryEvidence([string]$file, [long]$limit = 262144, [switch]$Optional) {
  $item = Get-FleetRecoveryPathItem $file
  if ($Optional -and $null -eq $item) { return }
  Assert-FleetDeliveryTrust $file
  if ($item.PSIsContainer -or $item.LinkType -or $item.Length -lt 1 -or $item.Length -gt $limit) {
    throw 'FLEET_REINSTALL_INSTALL_EVIDENCE_REFUSED'
  }
  $bytes = [IO.File]::ReadAllBytes($file)
  if ($bytes.Length -lt 1 -or $bytes.Length -gt $limit) { throw 'FLEET_REINSTALL_INSTALL_EVIDENCE_REFUSED' }
  $digest = [Security.Cryptography.SHA256]::Create()
  try { $sha = [BitConverter]::ToString($digest.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
  finally { $digest.Dispose() }
  $raw = [Text.Encoding]::UTF8.GetString($bytes)
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer -Property @{ MaxJsonLength = [int]$limit }
  @{value=$js.DeserializeObject($raw); sha256=$sha; text=$raw}
}

function Get-FleetHistoricalLauncherPlan($evidence, [string]$prepare, $checks) {
  $launcher = Get-Key $evidence.value 'launcher'
  $path = Join-Path $prepare 'launcher.ps1'
  Assert-FleetLocalPath $path
  Assert-FleetDeliveryTrust $path
  if ((Get-Key $launcher 'path') -cne $path -or (Get-Key $launcher 'sha256') -cne (Sha256File $path)) {
    Assert-FleetDebugResumeCheck $false 'PLAN_LAUNCHER_SHA256' 'plan.launcher' 'changed' 'pinned launcher' -Checks $checks
    return
  }
  $text = [IO.File]::ReadAllText($path)
  $fleetPins = [regex]::Matches($text, '(?m)^\$FleetPlanSha256 = ''([a-f0-9]{64})''[ \t]+#')
  $dryPins = [regex]::Matches($text, '(?m)^\$PlanSha256 = ''([a-f0-9]{64})''[ \t]+#')
  # install.mjs sets only the final launcher entry after generating the script.
  $before = [regex]::Replace($evidence.text, '(?m)^  "launcher": \{\r?\n    "path": "(?:[^"\\]|\\.)*",\r?\n    "sha256": "[a-f0-9]{64}"\r?\n  \}(?=\r?$)', '  "launcher": null')
  $digest = [Security.Cryptography.SHA256]::Create()
  try { $sha = [BitConverter]::ToString($digest.ComputeHash([Text.Encoding]::UTF8.GetBytes($before))).Replace('-', '').ToLowerInvariant() }
  finally { $digest.Dispose() }
  $pin = if ($fleetPins.Count -eq 1) { $fleetPins[0].Groups[1].Value }
  Assert-FleetDebugResumeCheck ($before -cne $evidence.text -and $pin -ceq $sha) 'FLEET_PLAN_SHA256' 'launcher.FleetPlanSha256' $pin $sha -Checks $checks
  if ($dryPins.Count -eq 1) { $dryPins[0].Groups[1].Value }
}

function Assert-FleetUpgradeQuiescent([string]$root, $checks) {
  $status = Get-Key (Read-FleetRecoveryEvidence (Join-Path $root 'upgrade\status.json') -Optional) 'value'
  if ((Get-Key $status 'contract') -cne 'clued.independent-ci.resident-upgrade-status/1' -or
      -not $status.ContainsKey('op') -or $null -ne $status.op) {
    Assert-FleetDebugResumeCheck $false 'UPGRADE_STATUS' 'upgrade.status.op' 'active or unknown' 'idle' -Replacement -Checks $checks
  }
  $ops = Join-Path $root 'upgrade\ops'
  Assert-FleetLocalPath $ops
  if (-not [IO.Directory]::Exists($ops)) { return }
  Assert-FleetDeliveryTrust $ops
  foreach ($dir in @(Get-ChildItem -LiteralPath $ops -Directory -Force -ErrorAction Stop)) {
    Assert-FleetDeliveryTrust $dir.FullName
    $terminal = Get-Key (Read-FleetRecoveryEvidence (Join-Path $dir.FullName '900-terminal.json') -Optional) 'value'
    if ((Get-Key $terminal 'contract') -cne 'clued.independent-ci.resident-upgrade-journal/1' -or
        (Get-Key $terminal 'opId') -cne $dir.Name -or (Get-Key $terminal 'seq') -ne 900 -or
        (Get-Key $terminal 'outcome') -cnotin @('SUCCEEDED','SUCCEEDED_STILL_PAUSED','ROLLED_BACK_PAUSED','REFUSED','GRANT_REJECTED','GRANT_EXPIRED','CANCELLED','STALE')) {
      Assert-FleetDebugResumeCheck $false 'UPGRADE_ACTIVE' 'upgrade.ops' $dir.Name 'terminal transaction' -Replacement -Checks $checks
    }
  }
}

function Assert-FleetHistoricalDebugTerminal([string]$prepare, $terminal, $checks) {
  $launchDirectory = Get-FleetDebugPriorLauncherOutput $prepare $terminal
  $original = if ($launchDirectory) {
    (Read-FleetRecoveryEvidence (Join-Path $launchDirectory 'terminal.json') 1MB).value
  }
  $match = {
    param([string]$label, $seen, $recorded)
    Assert-FleetDebugResumeCheck ($null -ne $recorded -and $seen -ceq $recorded) $label $label $seen $recorded -Checks $checks
  }
  foreach ($field in @('contract','status','planSha256','packageHead','sourceSha')) {
    & $match ('HISTORICAL_TERMINAL_' + $field.ToUpperInvariant()) (Get-Key $terminal $field) (Get-Key $original $field)
  }
  & $match 'HISTORICAL_RECEIPT_SHA256' (Get-Key (Get-Key $terminal 'install') 'receiptSha256') (Get-Key (Get-Key $original 'install') 'receiptSha256')
  $priorPause = Get-Key $original 'pause'
  $loggedPause = Get-Key $terminal 'pause'
  foreach ($field in @('requestSha256','confirmed')) {
    & $match ('HISTORICAL_PAUSE_' + $field.ToUpperInvariant()) (Get-Key $loggedPause $field) (Get-Key $priorPause $field)
  }
  & $match 'HISTORICAL_PAUSE_SHA256' (Get-Key (Get-Key $loggedPause 'paused') 'sha256') (Get-Key (Get-Key $priorPause 'paused') 'sha256')
  $pauseDocument = Get-LastJsonLine (Get-Key (Get-Key $priorPause 'paused') 'text')
  & $match 'HISTORICAL_PAUSE_REQUEST' (Get-Key (Get-Key $pauseDocument 'source') 'requestSha256') (Get-Key $priorPause 'requestSha256')
}

function Test-FleetDebugResidentCodeMatch([string]$root, [string]$residentTree) {
  $receipt = Read-FleetInstallReceipt (Join-Path $root 'install\install-receipt.json')
  $generation = Get-Key $receipt 'residentManifestSha256'
  $file = Join-Path $root 'config\resident-installed-manifest.json'
  Assert-FleetLocalPath $file
  if ($generation -cnotmatch '^[0-9a-f]{64}$' -or (Sha256File $file) -cne $generation) { throw 'FLEET_DEBUG_RESUME_DOOR_CHANGED' }
  $files = Get-Key (Read-FleetInstallReceipt $file) 'files'
  $source = @($files | Where-Object { (Get-Key $_ 'path') -clike 'src/*' })
  $incoming = @(Get-ChildItem -LiteralPath (Join-Path $residentTree 'src') -Recurse -File -Force -ErrorAction Stop)
  if ($source.Count -ne $incoming.Count) { return $false }
  $fleet = @($files | Where-Object { (Get-Key $_ 'path') -clike 'rollout/fleet/*' })
  foreach ($entry in ($source + $fleet)) {
    $rel = Get-Key $entry 'path'
    if ($rel -cnotmatch '^(?:src|rollout/fleet)(?:/[A-Za-z0-9_.@-]+)+$' -or $rel -cmatch '/\.\.?(?:/|$)') {
      throw 'FLEET_DEBUG_RESUME_DOOR_CHANGED'
    }
    $inputFile = Join-Path $residentTree $rel.Replace('/', '\')
    if (-not [IO.File]::Exists($inputFile) -or (Sha256File $inputFile) -cne (Get-Key $entry 'sha256')) { return $false }
  }
  $true
}

function Get-FleetDebugCompanionResume($context, $progress, [string]$log, [string]$residentTree) {
  # A retargeted round may use the previous install only before it enters cleanup.
  $canResume = (Get-Key $progress 'debugLaunchStarted') -or (Get-Key $progress 'step') -ceq 'intent'
  $launch = Get-FleetDebugLaunchProgress $progress
  if (-not $launch) { return }
  $root = Join-Path $FleetResources.ciRoot 'resident'
  $pointerFile = Join-Path $root 'upgrade\current.json'
  $laterGeneration = $false
  if (-not $canResume) {
    # A retargeted cleanup cursor can still carry an old launch. An intervening
    # formal replacement must be classified before any debug cleanup continues.
    $current = Get-Key (Read-FleetRecoveryEvidence $pointerFile -Optional) 'value'
    $laterGeneration = (Get-Key $current 'generation') -gt 1
    if (-not $laterGeneration) { return }
  }
  $archive = Get-Key $launch 'archiveSha256'
  $acceptance = Get-Key $launch 'acceptanceSha256'
  $step = Get-Key $launch 'step'
  $sha256 = '^[0-9a-f]{64}$'
  $contract = 'clued.independent-ci.source-v2-windows-launch-terminal/1'
  $paused = 'R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED'
  Assert-FleetLocalPath $log
  $hasLog = [IO.File]::Exists($log)
  $terminal = if ($hasLog) {
    Assert-FleetDeliveryTrust $log
    (Read-StageResult $log).last
  }
  $logContract = Get-Key $terminal 'contract'
  $logStatus = Get-Key $terminal 'status'
  # No paused launch to resume. With a later generation over it the launch is only more stale: the resume is given up
  # and the retargeted cursor reinstalls as a whole (PLAN-cicd-endstate-s6-s8-20261130 section 11, table row 9).
  if ($archive -cnotmatch $sha256 -or $acceptance -cnotmatch $sha256 -or $logContract -cne $contract -or $logStatus -cne $paused) { return }
  $switchStatus = Get-Key (Get-Key $terminal 'companionHeadless') 'status'
  $prepare = Join-Path $FleetDebugRoot ('work\p-' + $archive.Substring(0,16) + '\prepare')
  Assert-FleetLocalPath $prepare
  Assert-FleetDeliveryTrust $prepare
  $checks = [Collections.Generic.List[object]]::new()
  $planRecord = Read-FleetRecoveryEvidence (Join-Path $prepare 'install-plan.json') 4MB
  $plan = $planRecord.value
  $planPin = Get-FleetHistoricalLauncherPlan $planRecord $prepare $checks
  $terminalPlan = Get-Key $terminal 'planSha256'
  Assert-FleetDebugResumeCheck ($planPin -and $terminalPlan -ceq $planPin) 'PLAN_SHA256' 'terminal.planSha256' $terminalPlan $planPin -Checks $checks
  $first = Get-Key $plan 'firstInstall'
  $planArchive = Get-Key $plan 'archive_sha256'
  $packageSha = Get-Key $plan 'packageManifestSha256'
  $planCommit = Get-Key $plan 'commit'
  $planSourceSha256 = Get-Key $plan 'ciSourceManifestSha256'
  $operator = Get-Key $first 'operatorSid'
  $target = Get-Key $first 'wslVhdxDirectory'
  $head = Get-Key $terminal 'packageHead'
  $sourceCommit = Get-Key $terminal 'sourceSha'
  $verified = Get-Key (Get-Key $terminal 'verify') 'status'
  $receiptSha = Get-Key (Get-Key $terminal 'install') 'receiptSha256'
  Assert-FleetDebugResumeCheck ($archive -ceq $planArchive) 'PLAN_ARCHIVE_SHA256' 'plan.archive_sha256' $planArchive $archive -Checks $checks
  Assert-FleetDebugResumeCheck ($packageSha -is [string] -and $packageSha -cmatch '^[a-f0-9]{64}$') 'PLAN_PACKAGE_SHA256' 'plan.packageManifestSha256' $packageSha '64 lowercase hex digits' -Checks $checks
  Assert-FleetDebugResumeCheck ($planSourceSha256 -is [string] -and $planSourceSha256 -cmatch '^[a-f0-9]{64}$') 'PLAN_SOURCE_SHA256' 'plan.ciSourceManifestSha256' $planSourceSha256 '64 lowercase hex digits' -Checks $checks
  Assert-FleetDebugResumeCheck ($head -is [string] -and $head -cmatch '^[a-f0-9]{40}$') 'TERMINAL_COMMIT_FORMAT' 'terminal.packageHead' $head '40 lowercase hex digits' -Checks $checks
  Assert-FleetDebugResumeCheck ($head -ceq $planCommit) 'TERMINAL_COMMIT' 'terminal.packageHead' $head $planCommit -Checks $checks
  Assert-FleetDebugResumeCheck ($sourceCommit -is [string] -and $sourceCommit -cmatch '^[a-f0-9]{40}$') 'TERMINAL_SOURCE_FORMAT' 'terminal.sourceSha' $sourceCommit '40 lowercase hex digits' -Checks $checks
  Assert-FleetDebugResumeCheck ($sourceCommit -ceq $planCommit) 'TERMINAL_SOURCE_COMMIT' 'terminal.sourceSha' $sourceCommit $planCommit -Checks $checks
  Assert-FleetDebugResumeCheck ($context.operatorSid -ceq $operator) 'PLAN_OPERATOR_SID' 'plan.firstInstall.operatorSid' $operator $context.operatorSid -Checks $checks
  Assert-FleetDebugResumeCheck ($target -is [string] -and (Test-SafePath $target)) 'PLAN_VHDX_DIRECTORY' 'plan.firstInstall.wslVhdxDirectory' $target 'safe absolute Windows path' -Checks $checks
  Assert-FleetDebugResumeCheck ('RESIDENT_VERIFIED' -ceq $verified) 'TERMINAL_VERIFY' 'terminal.verify.status' $verified 'RESIDENT_VERIFIED' -Checks $checks
  Assert-FleetDebugResumeCheck ($receiptSha -is [string] -and $receiptSha -cmatch '^[a-f0-9]{64}$') 'TERMINAL_RECEIPT_FORMAT' 'terminal.install.receiptSha256' $receiptSha '64 lowercase hex digits' -Checks $checks
  $pause = Get-Key $terminal 'pause'
  $confirmed = Get-Key $pause 'confirmed'
  $request = Get-Key $pause 'requestSha256'
  $pauseSha = Get-Key (Get-Key $pause 'paused') 'sha256'
  Assert-FleetDebugResumeCheck ($confirmed -is [bool] -and $confirmed) 'TERMINAL_PAUSE_CONFIRMED' 'terminal.pause.confirmed' $confirmed $true -Pause -Checks $checks
  Assert-FleetDebugResumeCheck ($request -is [string] -and $request -cmatch '^[a-f0-9]{64}$') 'TERMINAL_PAUSE_REQUEST_FORMAT' 'terminal.pause.requestSha256' $request '64 lowercase hex digits' -Pause -Checks $checks
  Assert-FleetDebugResumeCheck ($pauseSha -is [string] -and $pauseSha -cmatch '^[a-f0-9]{64}$') 'TERMINAL_PAUSE_FILE_FORMAT' 'terminal.pause.paused.sha256' $pauseSha '64 lowercase hex digits' -Pause -Checks $checks
  $liveFile = Join-Path $root 'install\install-receipt.json'
  Assert-FleetLocalPath $liveFile
  Assert-FleetLocalPath $pointerFile
  $actual = if ([IO.File]::Exists($liveFile)) { Sha256File $liveFile }
  $current = Read-FleetConnectionJson $pointerFile
  if ($laterGeneration -and -not ((Get-Key $current 'generation') -gt 1)) {
    # The upgrade count moved again since it was read: stale, not tampered. Only the checks above refuse; the resume is given up.
    Stop-FleetDebugResumeChecks $checks
    return
  }
  if ($actual -and $actual -cne $receiptSha -and (Get-Key $current 'generation') -ne 1) {
    foreach ($path in @($root, (Split-Path -Parent $liveFile), (Split-Path -Parent $pointerFile))) {
      Assert-FleetDeliveryTrust $path
    }
    Assert-FleetDebugAttemptIdle @{operationId=$progress.operationId; archiveSha256=$archive}
    Assert-FleetHistoricalDebugTerminal $prepare $terminal $checks
    $live = Read-FleetRecoveryEvidence $liveFile 1MB
    $pointer = Read-FleetRecoveryEvidence $pointerFile -Optional
    # Upgraded in place since the launch, once or many times: which chain of upgrades led here is not asked. Any of them
    # makes the launch stale, and a stale resume is given up, never refused (PLAN-cicd-endstate-s6-s8-20261130 section 11).
    Assert-FleetDebugResumeCheck ((Sha256File $liveFile) -ceq $live.sha256 -and $pointer -and
      (Sha256File $pointerFile) -ceq (Get-Key $pointer 'sha256')) 'LIVE_READBACK_CHANGED' 'live receipt/current' 'changed' 'same protected snapshot' -Replacement -Checks $checks
    Stop-FleetDebugResumeChecks $checks
    # Replaced by a formal upgrade: the debug launch is stale. No resume; the retargeted cursor reinstalls as a whole.
    return
  }
  Assert-FleetDebugResumeCheck ($actual -and $actual -ceq $receiptSha) 'LIVE_RECEIPT_SHA256' 'install-receipt.json.sha256' $actual $receiptSha -Checks $checks
  $running = @(Get-FleetServices | Where-Object { $_.Name -iin $FleetResources.services -and $_.State -ieq 'Running' -and $_.ProcessId -gt 0 })
  Assert-FleetDebugResumeCheck ($running.Count -eq $FleetResources.services.Count) 'RUNNING_SERVICES' 'services.runningCount' $running.Count $FleetResources.services.Count -Checks $checks
  $generation = Get-Key $current 'generation'
  $currentPackage = Get-Key $current 'packageManifestSha256'
  $currentSourceSha256 = Get-Key $current 'ciSourceManifestSha256'
  $currentReceipt = Get-Key $current 'installReceiptSha256'
  # Upgraded in place since this launch (another upgrade count): the pointer is another generation's and the resume is
  # stale, given up below once the tamper checks pass. It is no refusal of its own.
  $upgraded = $generation -ne 1
  if (-not $upgraded) {
    Assert-FleetDebugResumeCheck ($packageSha -ceq $currentPackage) 'CURRENT_PACKAGE_SHA256' 'current.packageManifestSha256' $currentPackage $packageSha -Checks $checks
    Assert-FleetDebugResumeCheck ($planSourceSha256 -ceq $currentSourceSha256) 'CURRENT_SOURCE_SHA256' 'current.ciSourceManifestSha256' $currentSourceSha256 $planSourceSha256 -Checks $checks
    Assert-FleetDebugResumeCheck ($receiptSha -ceq $currentReceipt) 'CURRENT_RECEIPT_SHA256' 'current.installReceiptSha256' $currentReceipt $receiptSha -Checks $checks
  }
  $pauseFile = Join-Path $root 'state\PAUSED.json'
  Assert-FleetLocalPath $pauseFile
  if ([IO.File]::Exists($pauseFile)) {
    $actualPause = Sha256File $pauseFile
    Assert-FleetDebugResumeCheck ($pauseSha -ceq $actualPause) 'PAUSE_FILE_SHA256' 'PAUSED.json.sha256' $actualPause $pauseSha -Pause -Checks $checks
    $actualRequest = Get-Key (Get-Key (Read-FleetConnectionJson $pauseFile) 'source') 'requestSha256'
    Assert-FleetDebugResumeCheck ($request -ceq $actualRequest) 'PAUSE_REQUEST_SHA256' 'PAUSED.json.source.requestSha256' $actualRequest $request -Pause -Checks $checks
  } else {
    Assert-FleetDebugResumeCheck ('complete' -ceq $step) 'MISSING_PAUSE_STEP' 'progress.step' $step 'complete' -Pause -Checks $checks
    Assert-FleetDebugResumeCheck ('COMPANION_HEADLESS_QUALIFIED' -ceq $switchStatus) 'MISSING_PAUSE_SWITCH' 'terminal.companionHeadless.status' $switchStatus 'COMPANION_HEADLESS_QUALIFIED' -Pause -Checks $checks
  }
  Stop-FleetDebugResumeChecks $checks
  if ($upgraded) { return }
  # A retry can supply a new switch helper, but it cannot qualify new runtime
  # code by launching the old generation. Use the normal reinstall gate then.
  if ($archive -cne $context.archiveSha256) {
    if (-not (Test-FleetDebugResidentCodeMatch $root $residentTree)) { return }
    $priorTree = Join-Path $prepare ('tree-' + $head.Substring(0,8) + '\work\independent-ci-resident-v1')
    foreach ($name in @('first-install.py','finish-archive-import.py')) {
      $old = Join-Path $priorTree ('reinstall\linux\' + $name)
      $new = Join-Path $residentTree ('reinstall\linux\' + $name)
      Assert-FleetLocalPath $old
      if (-not [IO.File]::Exists($old) -or (Sha256File $old) -cne (Sha256File $new)) { return }
    }
  }
  if ($switchStatus -ceq 'COMPANION_HEADLESS_QUALIFIED' -and
      -not (Test-FleetInstalledLinuxGeneration $root $current $head $planSourceSha256)) { return }
  @{ archiveSha256=$archive; acceptanceSha256=$acceptance; sourceSha256=$planSourceSha256; commit=$head
    terminal=$terminal; prepare=$prepare; root=$root; target=$target }
}

function Invoke-FleetDebugCompanionResume($candidate, [string]$log, [scriptblock]$Switch) {
  $terminal = $candidate.terminal
  if ((Get-Key (Get-Key $terminal 'companionHeadless') 'status') -ceq 'COMPANION_HEADLESS_QUALIFIED') { return $terminal }
  $report = & $Switch $candidate
  $terminal['companionHeadless'] = $report
  Add-ResultLine $log (ConvertTo-JsonLine $terminal -Progress)
  $terminal
}

function Read-FleetStaleReinstallApproval([string]$path, [string]$operator) {
  $directory = Split-Path -Parent $path
  $parent = Join-Path $FleetDebugRoot 'recovery'
  if (-not (Test-SafePath $path) -or (Split-Path -Leaf $path) -cne 'approval.json' -or
      (Split-Path -Parent $directory) -ine $parent) { throw 'FLEET_STALE_REINSTALL_APPROVAL_REFUSED' }
  foreach ($item in @($FleetDebugRoot,$parent,$directory)) {
    $null = Get-FleetRecoveryPathItem $item
    Assert-FleetDeliveryTrust $item
  }
  $record = Read-FleetRecoveryEvidence $path 16384
  $approval = $record.value
  $uuid = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  if ((Get-Key $approval 'contract') -cne 'clued.independent-ci.stale-reinstall-approval/1' -or
      (Get-Key $approval 'operatorSid') -cne $operator -or
      (Get-Key $approval 'journalId') -cnotmatch '^[0-9a-f]{32}$' -or
      (Get-Key $approval 'maintenanceOperationId') -cne (Split-Path -Leaf $directory) -or
      (Get-Key $approval 'bindingGeneration') -isnot [int] -or $approval.bindingGeneration -lt 1 -or
      (Get-Key $approval 'zeroNodeConsent') -isnot [bool]) { throw 'FLEET_STALE_REINSTALL_APPROVAL_REFUSED' }
  # Nothing of the installed package is in it: a reinstall removes whatever is there. The operation before it is the
  # server's, when there is one.
  foreach ($field in @('nodeId','bindingId','maintenanceOperationId')) {
    if ((Get-Key $approval $field) -cnotmatch $uuid) { throw ('FLEET_STALE_REINSTALL_APPROVAL_REFUSED:' + $field) }
  }
  foreach ($field in @('previousOperationId','previousDrainReceiptId')) {
    if ($null -ne (Get-Key $approval $field) -and (Get-Key $approval $field) -cnotmatch $uuid) { throw ('FLEET_STALE_REINSTALL_APPROVAL_REFUSED:' + $field) }
  }
  foreach ($field in @('sourceSha256','bootstrapSha256','sumsSha256','firstInstallSumsSha256')) {
    if ((Get-Key $approval $field) -cnotmatch '^[a-f0-9]{64}$') { throw ('FLEET_STALE_REINSTALL_APPROVAL_REFUSED:' + $field) }
  }
  $fingerprint = Get-Key $approval 'targetFingerprint'
  foreach ($field in @('archive_sha256','acceptance_sha256','request_sha256')) {
    if ((Get-Key $fingerprint $field) -cnotmatch '^[a-f0-9]{64}$') { throw ('FLEET_STALE_REINSTALL_APPROVAL_REFUSED:' + $field) }
  }
  if ((Get-Key $fingerprint 'grant_id') -cnotmatch $uuid -or (Get-Key $fingerprint 'receipt_id') -cnotmatch $uuid -or
      (Get-Key $fingerprint 'version') -cnotmatch '^g(?:(?!000000)[0-9]{6}|[1-9][0-9]*(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9])$' -or
      (Get-Key $fingerprint 'repository') -cnotmatch '^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$' -or
      -not (Get-Key $fingerprint 'accepted_at') -or
      $approval.maintenanceOperationId -ceq (Get-Key $approval 'previousOperationId')) { throw 'FLEET_STALE_REINSTALL_APPROVAL_REFUSED' }
  $record
}

# -StaleReinstall is its own lane: an elevated window, the plain entry, no other lane's argument and never a test run.
function Assert-FleetStaleReinstallArguments([bool]$admin, [bool]$debugRound) {
  if (-not $StaleReinstall) { return }
  if (-not $admin -or $debugRound -or $Stage -or $DebugFrom -or $DebugBase -or $Reset -or $RecoveryOperation -or $ReinstallOperation -or
      $StaleReinstallApproval -or $Action -cne 'Install' -or $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT) {
    throw 'FLEET_STALE_REINSTALL_ARGUMENT_REFUSED'
  }
}

# The new maintenance operation of a stale reinstall, the name of its recovery directory: an RFC 9562 version 8 UUID from
# the journal, the registration, the server's operation it follows and the target Grant, so that the same command
# lands in the same directory. What is empty (no journal, no operation) takes part as empty.
function Get-FleetStaleReinstallOperationId([string]$journalId, [string]$nodeId, [string]$bindingId, $bindingGeneration,
    [string]$previousOperationId, [string]$grantId) {
  $digest = [Security.Cryptography.SHA256]::Create()
  try {
    $bytes = $digest.ComputeHash([Text.Encoding]::UTF8.GetBytes((@('clued.independent-ci.stale-reinstall-approval/1', $journalId,
      $nodeId, $bindingId, [string]$bindingGeneration, $previousOperationId, $grantId) -join '|')))
  } finally { $digest.Dispose() }
  $bytes[6] = ($bytes[6] -band 0x0f) -bor 0x80
  $bytes[8] = ($bytes[8] -band 0x3f) -bor 0x80
  $hex = -join ($bytes[0..15] | ForEach-Object { $_.ToString('x2') })
  @($hex.Substring(0,8), $hex.Substring(8,4), $hex.Substring(12,4), $hex.Substring(16,4), $hex.Substring(20,12)) -join '-'
}

function Assert-FleetStaleReinstallAssets($approval, [string]$approvalPath, [string]$bootstrap, [string]$archive, [string]$accept, [string]$firstSums) {
  $fingerprint = $approval.targetFingerprint
  $tag = 'fleet-node-' + $fingerprint.version
  $assets = Split-Path -Parent $bootstrap
  $mainSums = Join-Path $assets 'SHA256SUMS'
  foreach ($file in @($assets,$bootstrap,$archive,$accept,$mainSums,$firstSums)) {
    $null = Get-FleetRecoveryPathItem $file
    Assert-FleetDeliveryTrust $file
  }
  if ($assets -ine (Join-Path (Split-Path -Parent $approvalPath) 'assets') -or
      $bootstrap -ine (Join-Path $assets "$tag.bootstrap.ps1") -or $archive -ine (Join-Path $assets "$tag.tar") -or
      $accept -ine (Join-Path $assets "$tag.acceptance.json") -or $firstSums -ine (Join-Path $assets "$tag.first-install.SHA256SUMS") -or
      (Sha256File $bootstrap) -cne $approval.bootstrapSha256 -or (Sha256File $archive) -cne $fingerprint.archive_sha256 -or
      (Sha256File $accept) -cne $fingerprint.acceptance_sha256 -or (Sha256File $mainSums) -cne $approval.sumsSha256 -or
      (Sha256File $firstSums) -cne $approval.firstInstallSumsSha256) {
    throw 'FLEET_STALE_REINSTALL_ASSETS_CHANGED'
  }
}

function Assert-FleetStaleReinstallBinding($approval, $context) {
  if ($context.nodeConnection.nodeId -cne $approval.nodeId -or $context.bindingId -cne $approval.bindingId -or
      $context.bindingGeneration -ne $approval.bindingGeneration -or $context.grantId -cne $approval.targetFingerprint.grant_id -or
      $context.version -cne $approval.targetFingerprint.version -or $context.sourceSha256 -cne $approval.sourceSha256 -or
      $context.repository -cne $approval.targetFingerprint.repository -or
      $context.archiveSha256 -cne $approval.targetFingerprint.archive_sha256 -or
      $context.acceptanceSha256 -cne $approval.targetFingerprint.acceptance_sha256) { throw 'FLEET_STALE_REINSTALL_SUBJECT_CHANGED' }
}

# The journal as it lies, whatever lane, mode, package or generation wrote it: only that it is this machine's and this
# operator's. A reinstall that takes it over keeps its operation (the connection carried under it) and nothing else.
function Read-FleetStaleReinstallJournal([string]$file, $context) {
  $record = Read-FleetRecoveryEvidence $file 4096 -Optional
  if (-not $record) { return }
  $value = $record.value
  if ((Get-Key $value 'contract') -cne 'clued.fleet.lifecycle-progress/1' -or (Get-Key $value 'operationId') -cnotmatch '^[0-9a-f]{32}$') {
    throw 'FLEET_PROGRESS_REFUSED'
  }
  foreach ($key in @('machine','operatorSid')) {
    if ((Get-Key $value $key) -cne $context[$key]) { throw ('FLEET_PROGRESS_DIFFERS:' + $key) }
  }
  $value
}

# The journal names this approval: the formal lane resumes it.
function Test-FleetStaleReinstallBound($journal, $record) {
  [bool]($journal -and (Get-Key $journal 'recoveryApprovalSha256') -ceq $record.sha256 -and
    $journal.operationId -ceq $record.value.journalId -and (Get-FleetProgressMaintenanceId $journal) -ceq $record.value.maintenanceOperationId)
}

# A new cursor for this approval in place of whatever was there ($previous: the journal, or nothing). Only this node and
# registration are checked against it; the server's operation before this one is carried when the server has the node
# delisted under it.
function New-FleetStaleReinstallProgress($context, $previous, $record) {
  $approval = $record.value
  Assert-FleetStaleReinstallBinding $approval $context
  if (($previous -and $previous.operationId -cne $approval.journalId) -or
      ((Get-Key $previous 'bindingId') -and $previous.bindingId -cne $approval.bindingId) -or
      ((Get-Key $previous 'bindingGeneration') -and $previous.bindingGeneration -ne $approval.bindingGeneration)) {
    throw 'FLEET_STALE_REINSTALL_PREDECESSOR_CHANGED'
  }
  $next = New-FleetProgress $context 'Reinstall'
  $next.operationId = $approval.journalId
  $next.maintenanceOperationId = $approval.maintenanceOperationId
  $next.bindingId = $approval.bindingId
  $next.bindingGeneration = $approval.bindingGeneration
  $next.recoveryApprovalSha256 = $record.sha256
  if ((Get-Key $approval 'previousOperationId') -and (Get-Key $approval 'previousDrainReceiptId')) {
    $next.previousOperationId = $approval.previousOperationId
    $next.previousDrainReceiptId = $approval.previousDrainReceiptId
  }
  $next
}

# Where the formal stale lane starts: the journal its approval wrote ($progress, read by Read-FleetProgress) is resumed
# while that is still its own work (before or in cleanup, finished, or past cleanup with nothing or this package
# installed). Anything else, no journal, a journal of any other kind ($journal), or a resume overtaken by what is
# installed now, is taken over with a new cursor for this approval: a whole reinstall, not a refusal.
function Get-FleetStaleReinstallStart($context, $record, $progress, $journal, [string]$residentRoot) {
  Assert-FleetStaleReinstallBinding $record.value $context
  if ($progress -and ($progress.step -cin @('intent','cleanup','complete') -or (Test-FleetStaleReinstallRetrySource $residentRoot $context))) {
    return @{ progress = $progress; takeover = $false }
  }
  @{ progress = (New-FleetStaleReinstallProgress $context $journal $record); takeover = $true }
}

# The live probe's clock, its one reading (a test gives its fixture time here instead of the machine's).
function Get-FleetStaleReinstallNow { [DateTimeOffset]::UtcNow }

# The stale reinstall fence's one wait (a test moves its fixture clock here instead of waiting).
function Wait-FleetStaleReinstallClock([int]$seconds) { Start-Sleep -Seconds $seconds }

# The server as it is now (Read-FleetLiveProbe through the node's own connection), judged against the approval.
function Get-FleetStaleReinstallProbe($connection, $approval, [string]$expectedOperation) {
  Assert-FleetStaleReinstallProbe (Read-FleetLiveProbe $connection) $approval $expectedOperation
}

function Assert-FleetStaleReinstallProbe($probe, $approval, [string]$expectedOperation) {
  $target = Get-Key $probe 'fleetTarget'
  $now = Get-FleetStaleReinstallNow
  $expires = [DateTimeOffset]::MinValue
  # Every item that refuses is named, not only the first. This node, this registration, a target the server lets it
  # reinstall to now; nothing of the package installed (holder_package) or of duty is read.
  $expected = @($approval.maintenanceOperationId, $(if ($expectedOperation) { $expectedOperation } else { $null }))
  $items = [ordered]@{
    'nodeId' = (Get-Key $probe 'nodeId') -cne $approval.nodeId
    'bindingId' = (Get-Key $probe 'bindingId') -cne $approval.bindingId
    'bindingGeneration' = (Get-Key $probe 'bindingGeneration') -ne $approval.bindingGeneration
    'expiresAt' = -not [DateTimeOffset]::TryParse((Get-Key $probe 'expiresAt'), [ref]$expires) -or $expires -le $now
    'reinstall_eligible' = (Get-Key $target 'reinstall_eligible') -cne $true
    'reinstall_busy' = (Get-Key $target 'reinstall_busy') -cne $false
    'operation_id' = (Get-Key $target 'operation_id') -cnotin $expected
    'has_other_healthy' = (Get-Key $target 'has_other_healthy') -isnot [bool]
  }
  $refused = @($items.Keys | Where-Object { $items[$_] })
  if ($refused.Count) { throw ('FLEET_STALE_REINSTALL_LIVE_PROBE_REFUSED:' + ($refused -join ',')) }
  $changed = @(foreach ($field in @('repository','version','grant_id','receipt_id','accepted_at','request_sha256','archive_sha256','acceptance_sha256')) {
    if ((Get-Key $target $field) -cne $approval.targetFingerprint[$field]) { $field }
  })
  if ($changed.Count) { throw ('FLEET_STALE_REINSTALL_TARGET_CHANGED:' + ($changed -join ',')) }
  $target
}

function Enter-FleetStaleReinstallIdle([string]$root, $approval) {
  $id = [Guid]::NewGuid().ToString('D')
  $nonce = [Guid]::NewGuid().ToString('D')
  $responses = Join-Path $root 'broker\responses'
  $requests = Join-Path $root 'broker\requests'
  Assert-FleetLocalPath $responses
  Assert-FleetLocalPath $requests
  Assert-FleetDeliveryTrust $responses
  $notice = Join-Path $responses 'reinstall-idle.json'
  $challenge = Join-Path $responses ($id + '.idle')
  $reply = Join-Path $requests ($id + '.idle')
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $expiresAt = [DateTimeOffset]::UtcNow.AddSeconds(45).ToUnixTimeMilliseconds()
  foreach ($path in @($notice,$challenge,$reply)) { Assert-FleetLocalPath $path }
  $existing = Get-Key (Read-FleetRecoveryEvidence $notice -Optional) 'value'
  if ((Get-Key $existing 'expiresAt') -gt [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'FLEET_WAITING_FOR_IDLE' }
  Write-FleetJournalJson $challenge @{requestId=$id; nonce=$nonce; expiresAt=$expiresAt; targetFingerprint=$approval.targetFingerprint}
  Write-FleetJournalJson $notice @{requestId=$id; operationId=$approval.maintenanceOperationId; expiresAt=$expiresAt}
  while ($clock.Elapsed.TotalSeconds -lt 45 -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $expiresAt) {
    Assert-FleetLocalPath $reply
    $ack = Read-FleetConnectionJson $reply
    if ($ack) {
      if ((Get-Key $ack 'requestId') -cne $id -or (Get-Key $ack 'nonce') -cne $nonce -or
          (Get-Key $ack 'expiresAt') -ne $expiresAt -or (Get-Key $ack 'idle') -cne $true) { break }
      $hold = [IO.File]::Open($challenge, 'Open', 'Read', 'None')
      if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $expiresAt) { return $hold }
      $hold.Dispose()
      break
    }
    Start-Sleep -Milliseconds 250
  }
  throw 'FLEET_WAITING_FOR_IDLE'
}

function Assert-FleetStaleReinstallSource([string]$root, $approval) {
  $checks = [Collections.Generic.List[object]]::new()
  Assert-FleetUpgradeQuiescent $root $checks
  Stop-FleetDebugResumeChecks $checks
  $inbox = Join-Path $root 'upgrade\inbox'
  Assert-FleetLocalPath $inbox
  if (@(Get-ChildItem -LiteralPath $inbox -Force -ErrorAction Stop).Count -or
      (Get-FleetPathItem (Join-Path $root 'state\PAUSED.json'))) { throw 'FLEET_STALE_REINSTALL_UPGRADER_BUSY' }
  $current = Read-FleetRecoveryEvidence (Join-Path $root 'upgrade\current.json')
  $receipt = Read-FleetRecoveryEvidence (Join-Path $root 'install\install-receipt.json') 1MB
  if ($current.sha256 -cne $approval.replacementCurrentSha256 -or $receipt.sha256 -cne $approval.replacementReceiptSha256 -or
      (Get-Key $current.value 'opId') -cne $approval.replacementOperationId) { throw 'FLEET_STALE_REINSTALL_SOURCE_CHANGED' }
}

# A resume past cleanup finds nothing installed, or this package (as installed, whatever its upgrade count). Anything
# else means the resume is stale: the caller takes it over as a whole reinstall instead of refusing.
function Test-FleetStaleReinstallRetrySource([string]$root, $context) {
  $current = Read-FleetRecoveryEvidence (Join-Path $root 'upgrade\current.json') -Optional
  $receipt = Read-FleetRecoveryEvidence (Join-Path $root 'install\install-receipt.json') 1MB -Optional
  if (-not ($current -or $receipt)) { return $true }
  $package = Get-Key (Get-Key $receipt 'value') 'installedPackage'
  -not (-not $receipt -or ($current -and (Get-Key $current.value 'installReceiptSha256') -cne $receipt.sha256) -or
      (Get-Key $package 'archiveSha256') -cne $context.archiveSha256 -or
      (Get-Key $package 'ciSourceManifestSha256') -cne $context.sourceSha256 -or
      (Get-Key $package 'version') -cne $context.version -or (Get-Key $package 'commit') -cne $context.commit)
}

function Assert-FleetStaleReinstallUpgraderStopped {
  # No upgrader service at all (an older generation, or one half removed) is stopped.
  $upgrader = @(Get-FleetServices | Where-Object { $_.Name -ceq 'CluedCIUpgrader' })
  if ($upgrader.Count -gt 1 -or ($upgrader.Count -eq 1 -and ($upgrader[0].State -cne 'Stopped' -or $upgrader[0].ProcessId -ne 0))) {
    throw 'FLEET_STALE_REINSTALL_UPGRADER_BUSY'
  }
  $prefix = Join-Path $FleetResources.ciRoot 'resident\upgrader\'
  foreach ($process in @(Get-CimInstance Win32_Process -ErrorAction Stop)) {
    if ($process.ProcessId -ne $PID -and (([string]$process.ExecutablePath).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or
        ([string]$process.CommandLine).IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0)) {
      throw 'FLEET_STALE_REINSTALL_UPGRADER_BUSY'
    }
  }
}

# The old resident's own view (state\status.json, written by its service account) names no batch. It is read for
# that alone, not trusted as evidence, at the resident's own status size limit.
function Assert-FleetStaleReinstallResidentIdle([string]$root) {
  $file = Join-Path $root 'state\status.json'
  Assert-FleetLocalPath $file
  $item = Get-FleetPathItem $file
  if ($null -eq $item -or $item.PSIsContainer -or $item.LinkType -or $item.Length -lt 1 -or $item.Length -gt 262144) {
    throw 'FLEET_STALE_REINSTALL_RESIDENT_BUSY'
  }
  try {
    $js = New-Object Web.Script.Serialization.JavaScriptSerializer -Property @{ MaxJsonLength = 262144 }
    $status = $js.DeserializeObject([IO.File]::ReadAllText($item.FullName))
  } catch { throw 'FLEET_STALE_REINSTALL_RESIDENT_BUSY' }
  if ($status -isnot [Collections.IDictionary] -or -not $status.ContainsKey('current') -or $null -ne $status['current']) {
    throw 'FLEET_STALE_REINSTALL_RESIDENT_BUSY'
  }
}

# The SCM has the resident stopped and no executor (the resident runtime's node.exe running the resident tree's
# src\service-main.mjs) is left running.
function Test-FleetStaleReinstallResidentStopped {
  $resident = @(Get-FleetServices | Where-Object { $_.Name -ceq 'CluedCIResident' })
  if ($resident.Count -gt 1 -or ($resident.Count -eq 1 -and ($resident[0].State -cne 'Stopped' -or $resident[0].ProcessId -ne 0))) { return $false }
  $tree = Join-Path $FleetResources.ciRoot 'resident\resident\'
  $node = Join-Path $FleetResources.ciRoot 'resident\runtime\node.exe'
  foreach ($process in @(Get-CimInstance Win32_Process -ErrorAction Stop)) {
    $line = [string]$process.CommandLine
    if (([string]$process.ExecutablePath) -ieq $node -and $line.IndexOf($tree, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and
        $line.IndexOf('\src\service-main.mjs', [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $false }
  }
  $true
}

function Assert-FleetStaleReinstallResidentStopped {
  if (-not (Test-FleetStaleReinstallResidentStopped)) { throw 'FLEET_STALE_REINSTALL_RESIDENT_RESTARTED' }
}

# The stale reinstall host step's fence around the old resident and the upgrader, entered after the entry check. What
# is installed, of whatever generation, is not read: the old resident is stopped through the SCM, never asked, and a
# batch it held is not waited for (its lease runs out and another node takes the work). Services that are not there
# (an older generation, a half-removed node) are stopped already.
function Enter-FleetStaleReinstallFence([string]$residentRoot, $approval, $context, $recoveryFence) {
  $target = Get-FleetStaleReinstallProbe $context.nodeConnection $approval $approval.previousOperationId
  if (-not $target.has_other_healthy -and -not $approval.zeroNodeConsent) { throw 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' }
  $resident = @(Get-FleetServices | Where-Object { $_.Name -ceq 'CluedCIResident' })
  if ($resident.Count -gt 1 -or ($resident.Count -eq 1 -and $resident[0].State -cnotin @('Running','Stopped'))) { throw 'FLEET_STALE_REINSTALL_RESIDENT_BUSY' }
  if ($resident.Count) { Assert-FleetServiceOwnership $resident[0] }
  if ($resident.Count -and $resident[0].State -ceq 'Running') {
    $recoveryFence.residentStoppedByUs = $true
    Stop-Service -Name $resident[0].Name -ErrorAction Stop
  }
  # The SCM can report Stopped before the executor's node child has left. As upgrade-apply's resident stop,
  # 600 seconds; the release then starts the resident again.
  $until = (Get-FleetStaleReinstallNow).AddSeconds(600)
  while (-not (Test-FleetStaleReinstallResidentStopped)) {
    if ((Get-FleetStaleReinstallNow) -gt $until) { throw 'FLEET_STALE_REINSTALL_RESIDENT_NOT_STOPPED' }
    Wait-FleetStaleReinstallClock 2
  }
  $upgrader = @(Get-FleetServices | Where-Object { $_.Name -ceq 'CluedCIUpgrader' })
  if ($upgrader.Count -gt 1 -or ($upgrader.Count -eq 1 -and $upgrader[0].State -cnotin @('Running','Stopped'))) { throw 'FLEET_STALE_REINSTALL_UPGRADER_BUSY' }
  if ($upgrader.Count) { Assert-FleetServiceOwnership $upgrader[0] }
  # The installed upgrader has no lifecycle mutex. Stop its SCM writer gracefully now that the old resident is stopped.
  if ($upgrader.Count -and $upgrader[0].State -ceq 'Running') {
    $recoveryFence.stoppedByUs = $true
    Stop-Service -Name $upgrader[0].Name -ErrorAction Stop
  }
  Assert-FleetStaleReinstallUpgraderStopped
  $null = Get-FleetStaleReinstallProbe $context.nodeConnection $approval $approval.previousOperationId
  # The carriers are kept as the receipt installed at this moment names them (none when nothing is installed).
  $liveReceipt = Read-FleetRecoveryEvidence (Join-Path $residentRoot 'install\install-receipt.json') 1MB -Optional
  $context.recoveryCarrierReceiptSha256 = Get-Key $liveReceipt 'sha256'
  $context.verifyRemovalSubject = {
    param($ctx)
    Assert-FleetStaleReinstallResidentStopped
    Assert-FleetStaleReinstallUpgraderStopped
    $null = Get-FleetStaleReinstallProbe $context.nodeConnection $approval $approval.previousOperationId
    if ($ctx.maintenance.operationId -cne $ctx.operationId -or
        ($approval.previousDrainReceiptId -and $ctx.drainProgress.drainReceiptId -ceq $approval.previousDrainReceiptId)) {
      throw 'FLEET_STALE_REINSTALL_DRAIN_CHANGED'
    }
    $gate = Invoke-FleetMaintenance -Phase 'before-remove' -Context $ctx
    Assert-FleetRemovalGate $gate $ctx
  }
  $context.afterStopWriters = { $recoveryFence.cleanupOwned = $true }
}

# What the fence stopped and cleanup did not take over is started again; a failed start is recorded in the verdict.
function Exit-FleetStaleReinstallFence([string]$residentRoot, $approval, $recoveryFence, $verdict) {
  $unconfirmed = [Collections.Generic.List[string]]::new()
  # The upgrader first: its start checks an empty inbox and no PAUSED, which a resident started before it could change.
  if ($recoveryFence.stoppedByUs -and -not $recoveryFence.cleanupOwned) {
    try {
      Assert-FleetStaleReinstallUpgraderStopped
      Start-Service -Name 'CluedCIUpgrader' -ErrorAction Stop
    } catch { $unconfirmed.Add('FLEET_STALE_REINSTALL_UPGRADER_RESTART_UNCONFIRMED') }
  }
  if ($recoveryFence.residentStoppedByUs -and -not $recoveryFence.cleanupOwned) {
    try { Start-Service -Name 'CluedCIResident' -ErrorAction Stop }
    catch { $unconfirmed.Add('FLEET_STALE_REINSTALL_RESIDENT_RESTART_UNCONFIRMED') }
  }
  if ($verdict -and $unconfirmed.Count) { $verdict['recoveryFenceRelease'] = $unconfirmed -join ',' }
}

function Read-FleetStaleReinstallCompletion([string]$path, $context, $record) {
  $approval = $record.value
  $receipt = (Read-FleetRecoveryEvidence $path 16384).value
  if ((Get-Key $receipt 'contract') -cne 'clued.independent-ci.fleet-reinstall-completion/1' -or
      $receipt.recoveryApprovalSha256 -cne $record.sha256 -or $receipt.operationId -cne $approval.journalId -or
      $receipt.maintenanceOperationId -cne $approval.maintenanceOperationId -or $receipt.grantId -cne $context.grantId -or
      $receipt.nodeId -cne $context.nodeConnection.nodeId -or $receipt.sourceSha256 -cne $context.sourceSha256 -or
      $receipt.bindingId -cne $context.bindingId -or $receipt.bindingGeneration -ne $context.bindingGeneration -or
      -not (Test-FleetInstalledReceipt $receipt.receiptSha256)) { throw 'FLEET_REINSTALL_RESULT_REFUSED' }
  $node = $context.nodeConnection
  $read = @{action='fleet_maintenance';command='status';scope=$node.scope;node_id=$node.nodeId;binding_generation=$node.generation}
  $status = Invoke-FleetNodeRpc $node 'clued_work_verify_v1' $read
  Assert-FleetMaintenanceStatus $status $read $context.grantId
  if ($status.state -cne 'returned' -or $status.install_ready -or $status.operation_id -cne $receipt.maintenanceOperationId -or
      $status.receipt_id -cne $receipt.returnReceiptId) { throw 'FLEET_REINSTALL_RESULT_REFUSED' }
  $receipt
}

function Invoke-FleetDebugCompanionSwitch([string]$helper, $candidate, [string]$operatorSid, [string]$registrarSha256, [string]$archiveSha256) {
  # Use the verified retry round's helper and registrar source together.
  # The installed generation, services and their receipt remain in place.
  . $helper
  $root = $candidate.root
  $acceptanceFile = Join-Path $root 'record\acceptance.json'
  Assert-FleetLocalPath $acceptanceFile
  $node = (Get-Content -LiteralPath $acceptanceFile -Raw -Encoding UTF8 | ConvertFrom-Json).node
  if ($null -eq (Read-CompanionAccountRecord $root $node) -or
      (Get-CompanionOperatorSid $root $node) -cne $operatorSid -or
      [Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne $operatorSid) { throw 'OWNER_ACCOUNT_REQUIRED' }
  $source = Join-Path (Split-Path -Parent (Split-Path -Parent $helper)) $CompanionBuildPrograms.registrar[0]
  $report = Invoke-CompanionAccountSwitch $root $node $candidate.target 'account' -BuildRegistrar {
    param($installRoot)
    New-CompanionBuildFromPackage $installRoot $source $registrarSha256 $archiveSha256
  }
  $report = Get-LastJsonLine (ConvertTo-Json -InputObject $report -Depth 12 -Compress)
  @{ status=$(if ($report.qualified) { 'COMPANION_HEADLESS_QUALIFIED' }
    elseif ($report.failed -ceq 'PREFLIGHT') { 'COMPANION_HEADLESS_PREFLIGHT_REFUSED' }
    elseif ($report.fellBack) { 'COMPANION_HEADLESS_FELL_BACK' }
    else { 'COMPANION_HEADLESS_FAILED' }); result=$report }
}

function Get-FleetDebugPriorLauncherOutput([string]$prepare, $terminal) {
  foreach ($dir in (Get-ChildItem -LiteralPath $prepare -Directory -Filter 'launch-*')) {
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    Assert-FleetDeliveryTrust $dir.FullName
    $file = Join-Path $dir.FullName 'terminal.json'
    if (-not [IO.File]::Exists($file)) { continue }
    $prior = Read-FleetDebugReport (Get-Item -LiteralPath $file -Force)
    if ((Get-Key $prior 'at') -ceq $terminal.at -and (Get-Key $prior 'sourceSha') -ceq $terminal.sourceSha -and
        (Get-Key $prior 'packageHead') -ceq $terminal.packageHead) { return $dir.FullName }
  }
}

function Get-FleetDebugInstalledScriptPin($manifest, [string]$name) {
  $pins = @((Get-Key $manifest 'files') | Where-Object { (Get-Key $_ 'path') -ceq ('windows/' + $name) })
  $pin = if ($pins.Count -eq 1) { Get-Key $pins[0] 'sha256' }
  if ($pin -cnotmatch '^[0-9a-f]{64}$') { throw 'FLEET_DEBUG_RESUME_DOOR_CHANGED' }
  $pin
}

function Invoke-FleetDebugPostSwitchVerify($candidate, $proof, [string]$gen, $manifest, $environment) {
  $verify = Join-Path $candidate.root "resident\$gen\windows\verify-resident.ps1"
  Assert-FleetLocalPath $verify
  if ((Sha256File $verify) -cne (Get-FleetDebugInstalledScriptPin $manifest 'verify-resident.ps1')) { throw 'FLEET_DEBUG_VERIFY_DOOR_CHANGED' }
  $args = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$verify,
    '-ExpectedInstallReceiptSha256',$proof.receiptSha256,'-ReadOnly')
  if ([IO.File]::Exists((Join-Path $candidate.root 'state\PAUSED.json'))) { $args += @('-ExpectPausedSha256',$proof.pauseSha256) }
  Invoke-StageChild $PowerShellExe $args 0 $null $environment
}

function Test-FleetInstalledReceipt([string]$receiptSha, [switch]$ExplainDebugResume) {
  $receipt = Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json'
  Assert-FleetLocalPath $receipt
  $actual = if ([IO.File]::Exists($receipt)) { Sha256File $receipt }
  if (-not $actual -or $actual -cne $receiptSha) {
    if ($ExplainDebugResume) { Assert-FleetDebugResumeCheck $false 'LIVE_RECEIPT_SHA256' 'install-receipt.json.sha256' $actual $receiptSha }
    return $false
  }
  $running = @(Get-FleetServices | Where-Object { $_.Name -iin $FleetResources.services -and $_.State -ieq 'Running' -and $_.ProcessId -gt 0 })
  if ($running.Count -ne $FleetResources.services.Count) {
    if ($ExplainDebugResume) { Assert-FleetDebugResumeCheck $false 'RUNNING_SERVICES' 'services.runningCount' $running.Count $FleetResources.services.Count }
    return $false
  }
  $true
}

function Test-FleetInstalledLinuxGeneration([string]$root, $current, [string]$commit, [string]$sourceSha, [int]$Generation = 1) {
  $facts = Read-FleetConnectionJson (Join-Path $root 'upgrade\mailbox\responses\version-facts.json')
  $linux = Get-Key $current 'linux'
  $manifest = Get-Key $linux 'manifestSha256'
  $match = Get-Key $facts 'liveMatchesCurrent'
  $pins = Get-Key $facts 'pinsOk'
  return ((Get-Key $facts 'contract') -ceq 'clued.independent-ci.linux-version-facts/1' -and
    (Get-Key $facts 'generation') -eq $Generation -and (Get-Key $linux 'generation') -eq $Generation -and
    $match -is [bool] -and $match -and $pins -is [bool] -and $pins -and $facts.ContainsKey('staged') -and $null -eq $facts.staged -and
    (Get-Key $facts 'sourceCommit') -ceq $commit -and (Get-Key $facts 'ciSourceManifestSha256') -ceq $sourceSha -and
    (Get-Key $linux 'ciSourceManifestSha256') -ceq $sourceSha -and $manifest -cmatch '^[0-9a-f]{64}$' -and
    (Get-Key $facts 'manifestSha256') -ceq $manifest)
}

function Get-FleetNewInstall($context, [string]$resultFile) {
  Assert-FleetLocalPath $resultFile
  $terminal = (Read-StageResult $resultFile).last
  if ((Get-LauncherVerdict $true $terminal).status -cne 'BOOTSTRAP_DONE') { return }
  $receiptSha = Get-Key (Get-Key $terminal 'install') 'receiptSha256'
  $terminalAt = [DateTimeOffset]::MinValue
  if ($receiptSha -cnotmatch '^[0-9a-f]{64}$' -or -not [DateTimeOffset]::TryParse([string](Get-Key $terminal 'at'), [ref]$terminalAt)) { return }
  $package = Get-Key $terminal 'installedPackage'
  if ($context['debugBaseSha256']) {
    if ((Get-Key $terminal 'sourceSha') -cne $context.commit -or (Get-Key $terminal 'packageHead') -cne $context.commit) { return }
  } elseif ((Get-Key $package 'archiveSha256') -cne $context.archiveSha256 -or
      (Get-Key $package 'ciSourceManifestSha256') -cne $context.sourceSha256 -or
      (Get-Key $package 'commit') -cne $context.commit -or (Get-Key $package 'version') -cne $context.version) { return }
  $root = Join-Path $FleetResources.ciRoot 'resident'
  $current = Read-FleetConnectionJson (Join-Path $root 'upgrade\current.json')
  if ((Get-Key $current 'generation') -ne 1 -or (Get-Key $current 'ciSourceManifestSha256') -cne $context.sourceSha256 -or
      (Get-Key $current 'installReceiptSha256') -cne $receiptSha -or
      -not (Test-FleetInstalledLinuxGeneration $root $current $context.commit $context.sourceSha256) -or
      -not (Test-FleetInstalledReceipt $receiptSha)) { return }
  $proof = @{
    sourceSha256 = $context.sourceSha256; receiptSha256 = $receiptSha
    terminalAt = $terminalAt.ToUniversalTime().ToString('o'); localVerification = 'RESIDENT_VERIFIED_AND_COMPANION_QUALIFIED'
  }
  $pause = Get-FleetInstallPauseProof $terminal
  $proof.pauseRequestSha256 = $pause.pauseRequestSha256
  $proof.pauseSha256 = $pause.pauseSha256
  $proof
}

function Write-FleetDeliveryResult([string]$path, $delivery, [string]$phase, [string]$code, [string]$receiptSha, [string]$returnReceiptId = '') {
  Write-FleetJournalJson $path @{
    contract = 'clued.independent-ci.fleet-reinstall-result/1'; operationId = $delivery.operationId
    grantId = $delivery.grantId; requestSha256 = $delivery.requestSha256; sourceSha256 = $delivery.sourceSha256
    nodeId = $delivery.nodeId; bindingGeneration = $delivery.bindingGeneration
    phase = $phase; receiptSha256 = $receiptSha; returnReceiptId = $returnReceiptId; code = $code; pid = $PID; at = [DateTimeOffset]::UtcNow.ToString('o')
  }
}

function Confirm-FleetDeliveryComplete([string]$path, $delivery, $progress, $installProof) {
  $evidence = Get-Key $progress 'completion'
  if ($progress.step -cne 'complete' -or (Get-FleetProgressMaintenanceId $progress) -cne $delivery.operationId -or
      (Get-Key $evidence 'grantId') -cne $delivery.grantId -or (Get-Key $evidence 'nodeId') -cne $delivery.nodeId -or
      (Get-Key $evidence 'sourceSha256') -cne $delivery.sourceSha256 -or $progress.bindingId -cne $delivery.bindingId -or
      $progress.bindingGeneration -ne $delivery.bindingGeneration -or
      (Get-Key $evidence 'receiptSha256') -cne $installProof.receiptSha256 -or
      $evidence.returnReceiptId -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'FLEET_REINSTALL_RESULT_REFUSED' }
  $back = Read-FleetConnectionJson $path
  if ((Get-Key $back 'phase') -cne 'COMPLETE') {
    Write-FleetDeliveryResult $path $delivery 'COMPLETE' '' $installProof.receiptSha256 $evidence.returnReceiptId
    $back = Read-FleetConnectionJson $path
  }
  Assert-FleetDeliveryResult $back $delivery $installProof.receiptSha256 $evidence.returnReceiptId
}

function Assert-FleetDeliveryResult($back, $delivery, [string]$receiptSha, [string]$returned) {
  if ((Get-Key $back 'contract') -cne 'clued.independent-ci.fleet-reinstall-result/1' -or
      $back.phase -cne 'COMPLETE' -or $back.operationId -cne $delivery.operationId -or $back.grantId -cne $delivery.grantId -or
      $back.requestSha256 -cne $delivery.requestSha256 -or $back.sourceSha256 -cne $delivery.sourceSha256 -or
      $back.nodeId -cne $delivery.nodeId -or $back.bindingGeneration -ne $delivery.bindingGeneration -or
      $receiptSha -cnotmatch '^[0-9a-f]{64}$' -or $back.receiptSha256 -cne $receiptSha -or
      $returned -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or $back.returnReceiptId -cne $returned) {
    throw 'FLEET_REINSTALL_RESULT_WRITE_FAILED'
  }
}

function Confirm-ProtectedInstallInputs($protected, [string]$entry, [string]$archive, [string]$archiveSha, [string]$kitSha,
    [string]$linuxNodeSha, [string]$registrarSha, [string]$out) {
  $args = @($entry, 'first-install-check', '--artifact', $archive, '--artifact-sha', $archiveSha,
    '--acceptance', $protected.acceptance, '--from', $protected.assets)
  if ($DebugBase) { $args += '--debug' }
  $check = Invoke-StageChild $protected.node $args 0 $out $protected.environment
  $codes = Test-FirstInstallCheck $check.last $archiveSha $kitSha (Sha256File $protected.node)
  if ($check.exit -ne 0 -or $codes.Count) {
    Stop-StageWithCause 'PROTECTED_INSTALL_INPUTS_REFUSED' (Add-StageChildFailure $check 'install.mjs first-install-check' $out)
  }
  Get-ProtectedHostPins $check.last $linuxNodeSha $registrarSha
}

function Get-ProtectedHostPins($check, [string]$linuxNode, [string]$registrar) {
  $pins = @{
    toolchainNodeSha256 = Get-Key $check 'toolchainNodeSha256'
    registrarSha256 = Get-Key $check 'registrarSha256'
  }
  if ($pins.toolchainNodeSha256 -cne $linuxNode) { throw 'PROTECTED_INSTALL_PIN_CHANGED:toolchainNodeSha256' }
  if ($pins.registrarSha256 -cne $registrar) { throw 'PROTECTED_INSTALL_PIN_CHANGED:registrarSha256' }
  $pins
}

# This cursor survives both carrier removal and delivery result publication.
# Only files owned by this exact operation may be removed.
function Complete-FleetReinstall([string]$progressFile, $context, $delivery, [string]$resultFile) {
  $progress = Read-FleetProgress $progressFile $context
  $proof = Get-Key $progress 'completion'
  if (-not $progress -or $progress.mode -cne 'Reinstall' -or $progress.step -cne 'complete' -or
      $progress.operationId -cne $context.operationId -or
      (Get-FleetProgressMaintenanceId $progress) -cne ([Guid]$(if ($context['maintenanceOperationId']) { $context.maintenanceOperationId } else { $context.operationId })).ToString('D') -or
      (Get-Key $proof 'grantId') -cne $context.grantId -or (Get-Key $proof 'sourceSha256') -cne $context.sourceSha256 -or
      (Get-Key $proof 'nodeId') -cne $context.nodeConnection.nodeId -or
      $progress.bindingId -cne $context.bindingId -or $progress.bindingGeneration -ne $context.bindingGeneration -or
      (Get-Key $proof 'returnReceiptId') -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or
      (Get-Key $proof 'receiptSha256') -cnotmatch '^[0-9a-f]{64}$' -or
      ((Get-Key $proof 'localVerification') -cne 'RESIDENT_VERIFIED_AND_COMPANION_QUALIFIED' -and
        (Get-Key (Get-FleetNewInstall $context (Join-Path $FleetResources.journalRoot ('launcher-' + $context.operationId + '.jsonl'))) 'receiptSha256') -cne $proof.receiptSha256) -or
      -not (Test-FleetInstalledReceipt $proof.receiptSha256)) { throw 'FLEET_REINSTALL_RESULT_REFUSED' }

  if ($delivery -and ((Get-FleetProgressMaintenanceId $progress) -cne $delivery.operationId -or
      $proof.grantId -cne $delivery.grantId -or $proof.nodeId -cne $delivery.nodeId -or
      $proof.sourceSha256 -cne $delivery.sourceSha256 -or $progress.bindingId -cne $delivery.bindingId -or
      $progress.bindingGeneration -ne $delivery.bindingGeneration)) { throw 'FLEET_REINSTALL_RESULT_REFUSED' }

  if (Get-Key $context 'recoveryResult') {
    Assert-FleetLocalPath $context.recoveryResult
    Write-FleetJournalJson $context.recoveryResult @{
      contract='clued.independent-ci.fleet-reinstall-completion/1'; status='FLEET_LIFECYCLE_COMPLETE'; mode='Reinstall'
      recoveryApprovalSha256=$progress.recoveryApprovalSha256; operationId=$progress.operationId
      maintenanceOperationId=(Get-FleetProgressMaintenanceId $progress); grantId=$proof.grantId; nodeId=$proof.nodeId
      bindingId=$progress.bindingId; bindingGeneration=$progress.bindingGeneration; sourceSha256=$proof.sourceSha256
      receiptSha256=$proof.receiptSha256; returnReceiptId=$proof.returnReceiptId
    }
  }
  Remove-FleetCompletedCarry $context
  if ($delivery) { Confirm-FleetDeliveryComplete $resultFile $delivery $progress $proof }
  $launcher = Join-Path $FleetResources.journalRoot ('launcher-' + $context.operationId + '.jsonl')
  Assert-FleetLocalPath $launcher
  [IO.File]::Delete($launcher)
  [IO.File]::Delete($progressFile)
  if (@(Get-ChildItem -LiteralPath $FleetResources.journalRoot -Force).Count -eq 0) {
    [IO.Directory]::Delete($FleetResources.journalRoot)
  }
}

function Assert-FleetCompletedReinstallCanRetarget($progress, $context, $delivery) {
  $receipt = [string](Get-Key $progress 'previewReceipt')
  $grant = $receipt.Split('.')[0]
  # The old journal recorded complete only after return. Its preview and Binding identify that operation.
  if ($grant -ceq $context.grantId -or $grant -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or
      $receipt -cne ($grant + '.' + $progress.acceptanceSha256) -or
      (Get-Key $progress 'bindingId') -cne $context.bindingId -or
      (Get-Key $progress 'bindingGeneration') -ne $context.bindingGeneration) {
    throw 'FLEET_REINSTALL_FINISH_PREVIOUS_TARGET'
  }
  if ($delivery) {
    $operation = Get-FleetProgressMaintenanceId $progress
    $proof = Get-Key $progress 'completion'
    $receiptSha = Get-Key $proof 'receiptSha256'
    $sourceSha = Get-Key $proof 'sourceSha256'
    if ($operation -ceq $delivery.operationId -or (Get-Key $proof 'grantId') -cne $grant -or
        (Get-Key $proof 'nodeId') -cne $delivery.nodeId -or $sourceSha -cnotmatch '^[0-9a-f]{64}$' -or
        $receiptSha -cne $delivery.installReceiptSha256) { throw 'FLEET_REINSTALL_PREVIOUS_RESULT_UNCONFIRMED' }

    # pending.json now points at the new delivery. Find the old result by its journal UUID.
    Assert-FleetDeliveryTrust $FleetDeliveryRoot
    $resultPath = $null
    $subject = @{ operationId = $operation; grantId = $grant; sourceSha256 = $sourceSha
      nodeId = $delivery.nodeId; bindingGeneration = $progress.bindingGeneration }
    foreach ($request in (Get-ChildItem -LiteralPath $FleetDeliveryRoot -Directory -Force -ErrorAction Stop)) {
      if ($request.Name -cnotmatch '^[0-9a-f]{64}$') { continue }
      Assert-FleetDeliveryTrust $request.FullName
      $directory = Join-Path $request.FullName $operation
      if ($null -eq (Get-FleetPathItem $directory)) { continue }
      Assert-FleetDeliveryTrust $directory
      if ($resultPath) { throw 'FLEET_REINSTALL_PREVIOUS_RESULT_UNCONFIRMED' }
      $resultPath = Join-Path $directory 'result.json'
      $subject.requestSha256 = $request.Name
    }
    if (-not $resultPath -or $null -eq (Get-FleetPathItem $resultPath)) { throw 'FLEET_REINSTALL_PREVIOUS_RESULT_UNCONFIRMED' }
    Assert-FleetDeliveryTrust $resultPath
    $result = Read-FleetConnectionJson $resultPath
    try { Assert-FleetDeliveryResult $result $subject $receiptSha (Get-Key $proof 'returnReceiptId') }
    catch { throw 'FLEET_REINSTALL_PREVIOUS_RESULT_UNCONFIRMED' }
    return
  }
  # A pending delivery for this operation still needs its original result path.
  $deliveryRoot = 'C:\ProgramData\CluedFleetDelivery'
  if ($null -ne (Get-FleetPathItem $deliveryRoot)) {
    Assert-FleetDeliveryTrust $deliveryRoot
    $pendingFile = Join-Path $deliveryRoot 'pending.json'
    if ($null -ne (Get-FleetPathItem $pendingFile)) {
      Assert-FleetDeliveryTrust $pendingFile
      $pending = Read-FleetConnectionJson $pendingFile
      $pendingOperation = Get-Key $pending 'operationId'
      if ((Get-Key $pending 'contract') -cne 'clued.independent-ci.fleet-reinstall/1' -or
          $pendingOperation -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or
          $pendingOperation -ceq (Get-FleetProgressMaintenanceId $progress)) {
        throw 'FLEET_REINSTALL_FINISH_PREVIOUS_TARGET'
      }
    }
  }
}

function Invoke-FleetHostChild([string[]]$p1Args, [string]$out, $environment) {
  $arguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass') + $p1Args
  Invoke-StageChild $PowerShellExe $arguments 0 $out $environment
}

function Add-FleetConnectionPreflight($context, [string]$stageDir, $protected, [string]$fingerprintTool, [string[]]$p1Args, [string]$out) {
  $context.preflightInput = @{
    connectionFile = Join-Path $stageDir 'preserved-connection.json'
    protected = $protected; fingerprintTool = $fingerprintTool; p1Args = $p1Args; out = $out
  }
  $context.preflightCleanup = {
    param($ctx)
    foreach ($feature in @('Microsoft-Windows-Subsystem-Linux','VirtualMachinePlatform')) {
      if ((Get-WindowsOptionalFeature -Online -FeatureName $feature -ErrorAction Stop).State -ne 'Enabled') { throw 'FLEET_WINDOWS_FEATURE_NOT_READY' }
    }
  }
  $context.checkConnection = {
    param($ctx, $carry)
    $inputFiles = $ctx.preflightInput
    $connectionFile = $inputFiles.connectionFile
    $protected = $inputFiles.protected
    $fingerprintTool = $inputFiles.fingerprintTool
    $p1Args = $inputFiles.p1Args
    $out = $inputFiles.out
    $recordProgress = Test-Path -LiteralPath 'function:Write-InstallProgress'
    if ($recordProgress) { Write-InstallProgress 'preflight' 'start' }
    $connection = Get-FleetPreservedConnection $ctx $carry $protected.node $fingerprintTool
    if ($null -eq $connection -or (Get-Key (Get-Key $connection 'nodeRecord') 'ciPrincipalBindingId') -cne $ctx.bindingId) {
      throw 'FLEET_PRESERVED_BINDING_REFUSED'
    }
    $record = [ordered]@{}
    foreach ($key in @('appKeyId','appPublicKeySha256Base64','ciPrincipalBindingId','ciPrincipalQualificationRef','ciPrincipalRoleRef','ciTokenPinSha256')) {
      $record[$key] = Get-Key (Get-Key $connection 'nodeRecord') $key
      if ($record[$key] -isnot [string] -and $record[$key] -isnot [int] -and $record[$key] -isnot [long]) { throw 'FLEET_PRESERVED_CONNECTION_SHAPE_REFUSED' }
    }
    $upgradePin = Get-Key (Get-Key $connection 'upgradeToken') 'fingerprint'
    $heartbeat = Get-Key $connection 'heartbeatToken'
    $heartbeatProjection = if ($heartbeat) {
      @{ bindingId = Get-Key $heartbeat 'bindingId'; fingerprint = Get-Key $heartbeat 'fingerprint' }
    }
    if ($upgradePin -cnotmatch '^[0-9a-f]{64}$' -or ($heartbeat -and ($heartbeatProjection.fingerprint -cnotmatch '^[0-9a-f]{64}$' -or
        $heartbeatProjection.bindingId -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))) { throw 'FLEET_PRESERVED_CONNECTION_SHAPE_REFUSED' }
    [IO.File]::WriteAllText($connectionFile, (ConvertTo-JsonLine -Progress @{
      nodeRecord = $record; upgradeToken = @{fingerprint = $upgradePin}; heartbeatToken = $heartbeatProjection
      companionWsl = Get-Key $connection 'companionWsl'
    }))
    $args = $p1Args + @('-PreservedConnectionFile', $connectionFile, '-PreservedCarrierDirectory', $carry, '-PreservedNodeExe', $protected.node, '-CheckPreservedConnection')
    # The same $out the install step passes: the child's step lines and its verdict belong to this stage's record too,
    # so a preflight that ends without a verdict still shows how far the read-only host got.
    $run = Invoke-FleetHostChild $args $out $protected.environment
    $answer = Get-StageVerdict $run 'first-install-host.ps1'
    if ($run.exit -ne 0 -or (Get-Key $answer 'status') -cne 'PRESERVED_CONNECTION_CARRIERS_VERIFIED') {
      Stop-StageWithCause 'FLEET_PRESERVED_CONNECTION_CHECK_FAILED' (Add-StageChildFailure $run 'first-install-host.ps1' $out)
    }
    Add-ResultLine $out (ConvertTo-JsonLine @{status='PRESERVED_CONNECTION_CARRIERS_VERIFIED'} -Progress)
    $connection.rpcSite = @{ scope=$ctx.nodeConnection.scope; supabaseUrl=$ctx.nodeConnection.supabaseUrl; publishableKey=$ctx.nodeConnection.publishableKey }
    Write-FleetJournalJson (Join-Path $carry 'metadata.json') $connection
    if ($recordProgress) { Write-InstallProgress 'preflight' 'end' }
    $connection
  }
}

function Invoke-Stage {
  $stageDir = $null; $status = $null; $verdict = $null
  $context = $null
  $debugLauncherLog = $null
  $debugLauncherTerminal = $null
  $candidate = $null
  $lock = $null; $locked = $false; $clearCredentials = $false
  $delivery = $null; $resultDelivery = $null; $deliveryResult = $null; $completionDue = $false
  $recoveryRecord = $null
  $recoveryFence = @{stoppedByUs=$false; residentStoppedByUs=$false; cleanupOwned=$false}
  $out = if ($Result -and (Test-SafePath $Result)) { $Result } else { $null }   # every line below is appended to it when it is made
  try {
    if ($DebugBase) { Add-ResultLine $out (Out-Step 'host' 'started' $null $null) }
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not (New-Object Security.Principal.WindowsPrincipal($me)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'STAGE_NOT_ELEVATED' }
    $code = Test-StageOperator $me.User.Value $ExpectedOperatorSid
    if ($code) { throw $code }
    # Read from the token; the entry scripts loaded below can no longer empty it (Get-FleetEntryFunctions).
    $operatorSid = $me.User.Value
    $mutexAcl = [Security.AccessControl.MutexSecurity]::new()
    foreach ($sid in @('S-1-5-18', 'S-1-5-32-544')) {
      $rule = [Security.AccessControl.MutexAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), 'FullControl', 'Allow')
      $mutexAcl.AddAccessRule($rule)
    }
    $created = $false
    $lock = [Threading.Mutex]::new($false, 'Global\CluedIndependentCI.PackageLifecycle', [ref]$created, $mutexAcl)
    try { $locked = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'FLEET_INSTALL_ALREADY_RUNNING' }
    # the install progress record (README 5.2)
    try { $pv = if ([IO.Path]::GetFileName([string]$Tar) -cmatch '^fleet-node-([\w.-]{1,64})\.tar$') { $Matches[1] }
    $pl = if ($DebugBase) { 'debug' } elseif ($StaleReinstallApproval) { 'stale-reinstall' } elseif ($ReinstallOperation) { 'delivery' } elseif ($Reset) { 'reset' } else { 'bootstrap' }
    Initialize-InstallProgressRoot $InstallProgressRoot; $null = Open-InstallProgress $InstallProgressRoot $pv $pl } catch { }
    Assert-FleetStaleReinstallArguments $true $false
    if ($StaleReinstallApproval) {
      if ($DebugBase -or $Reset -or $RecoveryOperation -or $ReinstallOperation -or $Action -cne 'Install' -or
          $LifecycleMode -cne 'Reinstall' -or $Stage -cne 'install' -or $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT) {
        throw 'FLEET_STALE_REINSTALL_ARGUMENT_REFUSED'
      }
      $recoveryRecord = Read-FleetStaleReinstallApproval $StaleReinstallApproval $me.User.Value
      $approval = $recoveryRecord.value
      Assert-FleetStaleReinstallAssets $approval $StaleReinstallApproval $PSCommandPath $Tar $AcceptanceFile $FirstInstallSums
      if ($ArchiveSha256 -cne $approval.targetFingerprint.archive_sha256 -or
          $AcceptanceSha256 -cne $approval.targetFingerprint.acceptance_sha256 -or
          $FirstInstallSumsSha256 -cne $approval.firstInstallSumsSha256) { throw 'FLEET_STALE_REINSTALL_ASSETS_CHANGED' }
    }
    if ($ReinstallOperation) {
      if ($Reset -or $Action -cne 'Install' -or $LifecycleMode -cne 'Reinstall' -or $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT) {
        throw 'FLEET_REINSTALL_ARGUMENT_REFUSED'
      }
      Assert-FleetDeliveryTrust 'C:\ProgramData\CluedFleetDelivery'
      Assert-FleetDeliveryTrust $FleetDeliveryEntry
      . (Get-FleetEntryFunctions $FleetDeliveryEntry)
      $delivery = Get-FleetReinstallDelivery $me.User.Value $ReinstallOperation
      if ($ArchiveSha256 -cne $delivery.targetFingerprint.archive_sha256 -or $AcceptanceSha256 -cne $delivery.targetFingerprint.acceptance_sha256 -or
          $PSCommandPath -cne (Join-Path (Get-FleetReinstallAssetDirectory $delivery) ('fleet-node-' + $delivery.targetFingerprint.version + '.bootstrap.ps1')) -or
          (Sha256File $PSCommandPath) -cne $delivery.bootstrapSha256) { throw 'FLEET_REINSTALL_SUBJECT_CHANGED' }
      $deliveryResult = Join-Path (Split-Path -Parent (Get-FleetReinstallAssetDirectory $delivery)) 'result.json'
      $resultDelivery = $delivery
    }
    $stageDir = Join-Path 'C:\Windows\Temp' ('cb-' + [Guid]::NewGuid().ToString('N'))
    $ds = New-Object Security.AccessControl.DirectorySecurity; $ds.SetSecurityDescriptorSddlForm($AdminOnlySddl)
    [void][IO.Directory]::CreateDirectory($stageDir, $ds)
    if ($Stage -ceq 'install') {
      foreach ($p in @($Tar, $PrereqDirectory, $PrereqManifest, $Kit, $ControllerNode, $AcceptanceFile, $FirstInstallSums)) { if (-not (Test-SafePath $p)) { throw ('STAGE_ARGUMENT_REFUSED:' + $p) } }
      foreach ($h in @($ArchiveSha256, $PrereqManifestSha256, $KitSha256, $ToolchainNodeSha256, $RegistrarSha256, $AcceptanceSha256, $FirstInstallSumsSha256)) { if ($h -cnotmatch '^[0-9a-f]{64}$') { throw 'STAGE_ARGUMENT_REFUSED:sha256' } }
      Write-InstallProgress 'inputs' 'start'
      $copy = Join-Path $stageDir 'a.tar'
      [IO.File]::Copy($Tar, $copy, $false)
      if ((Sha256File $copy) -cne $ArchiveSha256) { throw 'ARCHIVE_COPY_NOT_THE_ACCEPTED' }
      & $TarExe -x -f $copy -C $stageDir 'tree'
      if ($LASTEXITCODE -ne 0) { throw ('ARCHIVE_EXTRACT_FAILED:' + $LASTEXITCODE) }
      $residentTree = Join-Path $stageDir $Resident.Replace('/', '\')
      $entry = Join-Path $residentTree 'rollout\fleet\install.mjs'
      $sealed = if ($delivery) { Get-FleetSealedInstallPins $delivery.targetFingerprint (Get-FleetReinstallAssetDirectory $delivery) $residentTree }
        elseif ($recoveryRecord) { Get-FleetSealedInstallPins $approval.targetFingerprint (Split-Path -Parent $Tar) $residentTree }
      # Both manual lanes and Broker delivery pin the manifest to the archive copy that first-install-check validates below.
      $PrereqManifestSha256 = if ($sealed) { $sealed.manifestSha } else {
        Sha256File (Join-Path $residentTree 'rollout\fleet\prereq-manifest.json')
      }
      if ($sealed) { $KitSha256 = $sealed.kitSha }
      $protected = Get-ProtectedInstallInputs $stageDir $sealed
      $pins = Confirm-ProtectedInstallInputs $protected $entry $copy $ArchiveSha256 $KitSha256 $ToolchainNodeSha256 $RegistrarSha256 $out
      $ToolchainNodeSha256 = $pins.toolchainNodeSha256
      $RegistrarSha256 = $pins.registrarSha256
      Write-InstallProgress 'inputs' 'end'
      . (Join-Path $residentTree 'rollout\fleet\package-lifecycle.ps1')
      $context = New-FleetContext $protected.acceptance $ArchiveSha256 $operatorSid $Action
      $context.ownerUac = $true
      # d81efffe: the shared companion build; the seam wiring is Set-FleetCompanionLifecycleSeams (package-lifecycle.ps1).
      $withCompanionBuild = {
        param($work)
        . (Join-Path $residentTree 'windows\companion-headless.ps1')
        $source = Join-Path $residentTree $CompanionBuildPrograms.registrar[0]
        $build = New-CompanionBuildFromPackage $stageDir $source $RegistrarSha256 $ArchiveSha256
        try { & $work $build } finally { Remove-CompanionBuild $build.directory }
      }
      Set-FleetCompanionLifecycleSeams $context $withCompanionBuild
      if ($DebugBase) {
        if ($Reset -or $ReinstallOperation -or $LifecycleMode -cne 'Reinstall' -or
            $DebugBase -ine (Join-Path (Split-Path -Parent $PSCommandPath) 'debug-base.json') -or
            (Split-Path -Parent (Split-Path -Parent $DebugBase)) -ine (Join-Path $FleetDebugRoot 'work')) {
          throw 'FLEET_DEBUG_SNAPSHOT_REFUSED'
        }
        Assert-FleetDeliveryTrust (Split-Path -Parent $DebugBase)
        Assert-FleetDeliveryTrust $DebugBase
        Set-FleetDebugContext $context $protected.acceptance $DebugBase
      }
      if ($delivery) {
        if ($context.sourceSha256 -cne $delivery.sourceSha256 -or $context.grantId -cne $delivery.grantId -or
            $context.version -cne $delivery.targetFingerprint.version) { throw 'FLEET_REINSTALL_SUBJECT_CHANGED' }
        $context.reinstallOperation = $ReinstallOperation
      }
      # d81efffe K1-K9: the node's facts before anything is removed, for the operator (never throws)
      Add-ResultLine $out (Get-FleetElevatedFactsLine $context)
      $p1 = Join-Path $residentTree 'windows\first-install-host.ps1'
      $p1Args = @('-File', $p1, '-Tree', (Join-Path $stageDir 'tree'), '-PrereqDirectory', $PrereqDirectory,
        '-PrereqManifest', $protected.manifest, '-PrereqManifestSha256', $PrereqManifestSha256, '-KitSha256', $KitSha256, '-ToolchainNodeSha256', $ToolchainNodeSha256,
        '-RegistrarSha256', $RegistrarSha256, '-ExpectedOperatorSid', $operatorSid, '-Kit', $protected.kit, '-BootstrapNodeExe', $protected.node)
      # The delivery lane reinstalls a node that already has a resident, so its P1 finds facts.json where the residue step looks: like
      # the stale-reinstall lane it resumes the preserved connection (first-install-host.ps1's $ResumePreservedConnection) instead of
      # refusing the node's own record as FLEET_PRESERVED_INSTALL_RESIDUE.
      if ($recoveryRecord -or $delivery) { $p1Args += '-ResumePreservedConnection' }
      if ($DebugBase) {
        $p1Args += @('-DebugDiagnostics','-ResumePreservedConnection')
        $context.debugStageLog = $out
      }
      # P1 appends its steps to it (the drill entry passes its own -StepProgress)
      $openProgress = Get-Variable -Name InstallProgress -Scope Script -ValueOnly -ErrorAction SilentlyContinue
      if ($openProgress) { $p1Args += @('-StepProgress', $openProgress.file) }
      $journalRoot = $FleetResources.journalRoot
      $progressFile = Join-Path $journalRoot 'operation.json'
      $progress = $null
      $staleJournal = $null
      Assert-FleetLocalPath $journalRoot
      $entryScript = Join-Path $residentTree 'windows\fleet-reinstall-interactive.ps1'
      $manualInstall = -not ($delivery -or $DebugBase -or $Reset -or $recoveryRecord) -and $Action -ceq 'Install'
      $hasTargetPreview = $manualInstall -and $LifecycleMode -cin @('Probe','Reinstall') -and
        $PreviewReceipt -ceq ($context.grantId + '.' + $context.acceptanceSha256)
      if ($RecoveryOperation -and -not $manualInstall) { throw 'FLEET_REINSTALL_RECOVERY_CHANGED' }
      if ($manualInstall -and ($RecoveryOperation -or $LifecycleMode -cin @('Reinstall','Probe'))) {
        $recovery = Get-FleetManualReinstallRecovery $context $entryScript
        if ($RecoveryOperation -and $recovery -cne $RecoveryOperation) { throw 'FLEET_REINSTALL_RECOVERY_CHANGED' }
      }
      if ($null -ne (Get-FleetPathItem $journalRoot)) {
        Assert-FleetJournalRoot $journalRoot
        # The stale lane resumes only a journal its own approval wrote; any other journal, of whatever lane, mode,
        # package or generation, is the predecessor its reinstall takes over below.
        if ($recoveryRecord) {
          $staleJournal = Read-FleetStaleReinstallJournal $progressFile $context
          $progress = if (Test-FleetStaleReinstallBound $staleJournal $recoveryRecord) { Read-FleetProgress $progressFile $context } else { $null }
        } else {
          $progress = Read-FleetProgress $progressFile $context -ArchiveStaleFresh -RetargetReinstall -ReadPreviousCompletedReinstall:($hasTargetPreview -or $delivery)
        }
        if ($null -eq $progress) {
          if ([IO.Directory]::Exists($journalRoot) -and @(Get-ChildItem -LiteralPath $journalRoot -Force -ErrorAction Stop).Count -eq 0) {
            [IO.Directory]::Delete($journalRoot)
          }
        }
      }
      if ($recoveryRecord) {
        $context.recoveryResult = Join-Path (Split-Path -Parent $StaleReinstallApproval) 'lifecycle-receipt.json'
        Assert-FleetLocalPath $context.recoveryResult
        if (-not $progress -and -not $staleJournal -and [IO.File]::Exists($context.recoveryResult)) {
          $kitRecord = Get-Key (Read-FleetRecoveryEvidence $protected.kit 16MB).value 'record'
          $tool = Join-Path $residentTree 'tools\secret-fingerprint.mjs'
          $context.nodeConnection = Connect-FleetMaintenance $kitRecord $null $protected.node $tool
          $context.bindingId = $context.nodeConnection.bindingId
          $context.bindingGeneration = $context.nodeConnection.generation
          Assert-FleetStaleReinstallBinding $approval $context
          $verdict = Read-FleetStaleReinstallCompletion $context.recoveryResult $context $recoveryRecord
          return
        }
      }
      # An unfinished stale reinstall is finished by its own lane; a finished one is the past any lane installs over.
      if (-not $recoveryRecord -and (Get-Key $progress 'recoveryApprovalSha256') -and $progress.step -cne 'complete') {
        throw 'FLEET_STALE_REINSTALL_APPROVAL_REQUIRED'
      }
      if ($DebugBase -and $progress) {
        Set-FleetDebugLifecycleStep $context 'reinstall-route'
        $debugLauncherLog = Join-Path $journalRoot ('launcher-' + $progress.operationId + '.jsonl')
        $candidate = Get-FleetDebugCompanionResume $context $progress $debugLauncherLog $residentTree
      }
      # A result can outlive its completed journal. An exact replay can only
      # report the verified result, even if its original caller lost the reply.
      if ($deliveryResult -and -not $progress) {
        Assert-FleetLocalPath $deliveryResult
        $priorResult = Read-FleetConnectionJson $deliveryResult
        if ((Get-Key $priorResult 'phase') -ceq 'COMPLETE') {
          $completionDue = $true
          Assert-FleetDeliveryResult $priorResult $delivery $priorResult.receiptSha256 $priorResult.returnReceiptId
          if (-not (Test-FleetInstalledReceipt $priorResult.receiptSha256)) { throw 'FLEET_INSTALL_POSTCONDITION_UNAVAILABLE' }
          $verdict = @{ status = 'FLEET_LIFECYCLE_COMPLETE'; mode = 'Reinstall'; operationId = ([Guid]$delivery.operationId).ToString('N') }
          return
        }
      }
      $freshOutput = $null
      if ($null -ne $progress -and $progress.mode -ceq 'Fresh') {
        $freshOutput = Join-Path $journalRoot ('launcher-' + $progress.operationId + '.jsonl')
        Assert-FleetLocalPath $freshOutput
        if ($progress.step -ceq 'launcher') {
          $terminal = (Read-StageResult $freshOutput).last
          $terminalStatus = Get-Key $terminal 'status'
          $launcherTerminal = (Get-Key $terminal 'contract') -ceq 'clued.independent-ci.source-v2-windows-launch-terminal/1' -and
            $terminalStatus -cin @('STOPPED','R4_WINDOWS_REINSTALLED_VERIFY_NOT_PASSED_RESIDENT_STOPPED','PAUSE_NOT_CONFIRMED','R4_WINDOWS_REINSTALLED_VERIFIED_PAUSED')
          # Old journals could already say launcher when prepare refused.
          if ($terminalStatus -ceq 'FLEET_NODE_INSTALL_REFUSED' -or
              ($launcherTerminal -and (Get-LauncherVerdict $true $terminal).status -cne 'BOOTSTRAP_DONE')) {
            $progress.step = 'install'
            Write-FleetProgress $progressFile $progress
          }
        }
      }
      $resumeAsReinstall = $null -ne $progress -and $progress.mode -ceq 'Fresh' -and $progress.step -cin @('launcher','verify') -and -not $Reset -and
        -not (Get-FleetNewInstall $context $freshOutput)
      $completedReinstall = $progress -and $progress.mode -ceq 'Reinstall' -and $progress.step -ceq 'complete'
      $previousComplete = $completedReinstall -and
        ($progress.archiveSha256 -cne $context.archiveSha256 -or $progress.acceptanceSha256 -cne $context.acceptanceSha256)
      $finishingReinstall = $completedReinstall -and -not $previousComplete
      $mode = if ($finishingReinstall) { 'Resume' } elseif ($DebugBase -or $previousComplete -or $recoveryRecord) { 'Reinstall' } else { Get-FleetLifecycleMode $Action { Get-FleetInventory } $progress }
      if ($mode -ceq 'InspectUpgrade') {
        if ($Reset) { throw 'RESET_ONLY_WITHOUT_A_RESIDENT' }
        if (-not $delivery -and $LifecycleMode -cne 'Reinstall') {
          if ($null -eq (Get-FleetPathItem $journalRoot)) {
            # A request can outlive this stage; its package must survive stage cleanup and stay protected.
            Assert-FleetJournalRoot $ProtectedToolCache
            $upgradeWork = Join-Path $ProtectedToolCache ('upgrade-' + [Guid]::NewGuid().ToString('N'))
            $upgrade = Join-Path $residentTree 'rollout\fleet\upgrade.mjs'
            $run = Invoke-StageChild $protected.node @($upgrade, '--artifact', $copy, '--artifact-sha', $ArchiveSha256,
              '--acceptance', $protected.acceptance, '--work', $upgradeWork) 0 $out $protected.environment
            $route = Get-BootstrapUpgradeRoute $run
            if ($route -ceq 'Complete') { $verdict = $run.last; return }
            if ($route -ceq 'Refused') { Stop-StageWithCause 'FLEET_UPGRADE_REFUSED' (Add-StageChildFailure $run 'upgrade.mjs' $out) }
          } elseif (-not $hasTargetPreview) {
            throw 'FLEET_REINSTALL_REQUIRES_PREVIEW'
          }
        }
        $mode = 'Reinstall'
      }
      # A repeated Broker permit can resume only its exact protected operation.
      if ($delivery -and $mode -cne 'Reinstall') {
        if (-not $progress -or $progress.mode -cne 'Reinstall' -or
            (Get-FleetProgressMaintenanceId $progress) -cne $delivery.operationId) { throw 'FLEET_REINSTALL_MODE_CHANGED' }
        $context.reinstallResume = $true
      }
      if ($mode -ceq 'Probe') { throw 'FLEET_LOCAL_INVENTORY_INCOMPLETE' }
      if ($Reset -and $mode -cne 'Fresh' -and -not ($null -ne $progress -and $progress.mode -ceq 'Fresh' -and $progress.step -ceq 'install')) {
        throw 'RESET_ONLY_WITHOUT_A_RESIDENT'
      }
      if ($resumeAsReinstall) { $mode = 'Reinstall' }
      if ($manualInstall -and $LifecycleMode -ceq 'Fresh' -and $mode -cin @('Reinstall','Resume')) {
        $null = Get-FleetManualReinstallRecovery $context $entryScript
      }
      if (-not $finishingReinstall) {
        Add-ProtectedInstallTools $protected $stageDir
        $p1Args += @('-BootstrapRunnerDirectory', $protected.runner)
      }
      if ($mode -cne 'Fresh' -and ($resumeAsReinstall -or $null -eq $progress -or $progress.mode -cne 'Fresh')) {
        Assert-FleetJournalRoot $FleetResources.journalRoot
        if ($Action -cne 'Install') { throw 'FLEET_MAINTENANCE_ACTION_REFUSED' }
        # The protected kit was checked above against the accepted digest and embeds the Source manifest.
        $kitJson = New-Object Web.Script.Serialization.JavaScriptSerializer -Property @{ MaxJsonLength = [int]::MaxValue }
        $kitRecord = Get-Key ($kitJson.DeserializeObject([IO.File]::ReadAllText($protected.kit))) 'record'
        $fingerprintTool = Join-Path $residentTree 'tools\secret-fingerprint.mjs'
        $carriedSite = $null
        $carrySubject = if ($progress) { $progress } else { $staleJournal }
        if ($carrySubject) {
          $priorCarry = Get-FleetCarryDirectory $carrySubject
          if ($null -ne (Get-FleetPathItem $priorCarry)) {
            Assert-FleetJournalRoot $priorCarry
            $carriedSite = Get-Key (Read-FleetConnectionJson (Join-Path $priorCarry 'metadata.json')) 'rpcSite'
          }
        }
        Write-InstallProgress 'connect' 'start'
        $context.nodeConnection = Connect-FleetMaintenance $kitRecord $carriedSite $protected.node $fingerprintTool
        Write-InstallProgress 'connect' 'end'
        $context.bindingId = $context.nodeConnection.bindingId
        $context.bindingGeneration = $context.nodeConnection.generation
        Set-FleetDebugLifecycleStep $context 'reinstall-route'
        if ($recoveryRecord) {
          $residentRoot = Join-Path $FleetResources.ciRoot 'resident'
          $start = Get-FleetStaleReinstallStart $context $recoveryRecord $progress $staleJournal $residentRoot
          $progress = $start.progress
          $context.reinstallOperation = $approval.maintenanceOperationId
          $context.reinstallResume = -not $start.takeover
          $context.zeroNodeConsent = $approval.zeroNodeConsent
          $context.previewReceipt = $context.grantId + '.' + $context.acceptanceSha256
          if ($progress.step -cin @('intent','cleanup')) {
            # The delivery entry an installed package registered is checked when it can be read; what an older
            # generation never wrote, or a half-removed node lost, is no reason to refuse removing it.
            $entryEvidence = Get-FleetReinstallEntryEvidence
            if ($entryEvidence -and -not (Get-Key $entryEvidence 'problem')) {
              if ($entryEvidence.operatorSid -cne $context.operatorSid) { throw 'FLEET_REINSTALL_ENTRY_CHECK_FAILED' }
              . (Get-FleetEntryFunctions $entryScript)
              Assert-FleetReinstallEntry $entryEvidence.operatorSid $entryEvidence.entrySha256
            }
            Enter-FleetStaleReinstallFence $residentRoot $approval $context $recoveryFence
          }
          if ($start.takeover -and $staleJournal) {
            # The predecessor's record, kept beside the approval when it can be; nothing decides on it.
            $evidenceDir = Split-Path -Parent $StaleReinstallApproval
            foreach ($pair in @(@{from=(Join-Path $journalRoot ('launcher-' + $staleJournal.operationId + '.jsonl')); name='previous-launch.jsonl'},
                @{from=$progressFile; name='previous-operation.json'})) {
              try {
                $saved = Join-Path $evidenceDir $pair.name
                Assert-FleetLocalPath $saved
                if ([IO.File]::Exists($pair.from) -and -not [IO.File]::Exists($saved)) { [IO.File]::Copy($pair.from, $saved, $false) }
              } catch { }
            }
          }
        }
        if ($DebugBase -and $candidate) {
            Set-FleetDebugLifecycleStep $context 'companion-switch'
            $debugLauncherTerminal = $candidate.terminal
            try { $context.debugLauncherOutput = Get-FleetDebugPriorLauncherOutput $candidate.prepare $candidate.terminal }
            catch { $context.debugLauncherEvidenceError = $_.Exception.GetType().FullName }
            Assert-FleetDebugAttemptIdle @{operationId=$progress.operationId; archiveSha256=$candidate.archiveSha256}
            $installedContext = $context.Clone()
            foreach ($key in @('archiveSha256','acceptanceSha256','sourceSha256','commit')) { $installedContext[$key] = $candidate[$key] }
            $prior = Read-FleetProgress $progressFile $installedContext -RetargetReinstall
            $installedContext.operationId = $prior.operationId
            $installedContext.drainProgress = $prior
            if ((Get-Key $prior 'bindingId') -cne $context.bindingId -or
                (Get-Key $prior 'bindingGeneration') -ne $context.bindingGeneration) { throw 'FLEET_MAINTENANCE_BINDING_REFUSED' }
            $null = Read-FleetDebugDrain $installedContext
            $debugLauncherTerminal = Invoke-FleetDebugCompanionResume $candidate $debugLauncherLog {
              param($subject)
              try { Invoke-FleetDebugCompanionSwitch (Join-Path $residentTree 'windows\companion-headless.ps1') $subject $context.operatorSid $RegistrarSha256 $ArchiveSha256 }
              catch { @{status='COMPANION_HEADLESS_FAILED'; error=(Get-FleetDebugErrorDetails $_)} }
            }
            $proof = Get-FleetNewInstall $installedContext $debugLauncherLog
            if (-not $proof) { Stop-StageWithCause 'FLEET_LOCAL_INSTALL_NOT_VERIFIED' (Get-LauncherVerdict $true $debugLauncherTerminal).code }
            $receipt = Read-FleetInstallReceipt (Join-Path $candidate.root 'install\install-receipt.json')
            $gen = Get-Key $receipt 'residentManifestSha256'
            if ($gen -cnotmatch '^[0-9a-f]{64}$') { throw 'FLEET_DEBUG_INSTALL_NOT_CONFIRMED' }
            $manifestPath = Join-Path $candidate.root 'config\resident-installed-manifest.json'
            Assert-FleetLocalPath $manifestPath
            if ((Sha256File $manifestPath) -cne $gen) { throw 'FLEET_DEBUG_RESUME_DOOR_CHANGED' }
            $manifest = Read-FleetInstallReceipt $manifestPath
            $run = Invoke-FleetDebugPostSwitchVerify $candidate $proof $gen $manifest $protected.environment
            $debugLauncherTerminal['postSwitchVerify'] = Get-StageVerdict $run 'verify-resident.ps1'
            if ($run.exit -ne 0 -or (Get-Key $run.last 'status') -cne 'RESIDENT_VERIFIED') {
              Stop-StageWithCause 'FLEET_DEBUG_POST_SWITCH_VERIFY_REFUSED' (Add-StageChildFailure $run 'verify-resident.ps1' $out)
            }
            $rearmSha = Get-FleetDebugInstalledScriptPin $manifest 'rearm-resident.ps1'
            $installedContext.observeInstall = {
              param($ctx) Get-FleetNewInstall $ctx $debugLauncherLog
            }
            $installedContext.rearmSha256 = $rearmSha
            $installedContext.stageLog = $out
            $prior.step = 'verify'
            $null = Invoke-FleetLifecycle $installedContext 'Reinstall' $progressFile ${function:Get-FleetStepState} ${function:Invoke-FleetStep} -LockedProgress $prior
            $verdict = Complete-FleetDebugInstall $progressFile $installedContext $installedContext.observeInstall $rearmSha $out
            if (-not (Clear-CredentialDirectory $CredentialDirectory).cleared) { throw 'CREDENTIAL_STAGING_CLEANUP_FAILED' }
            # The running session binds commit/archive to the delivery. The
            # installed Source and receipt still identify the previous round.
            $verdict['launcherTerminal'] = $debugLauncherTerminal
            if ($candidate.archiveSha256 -cne $context.archiveSha256) {
              $verdict['installedCommit'] = $candidate.commit
              $verdict['installedArchiveSha256'] = $candidate.archiveSha256
            }
            $verdict.commit = $context.commit
            $verdict.archiveSha256 = $context.archiveSha256
            return
        }
        if ($delivery -and ($context.bindingId -cne $delivery.bindingId -or $context.bindingGeneration -ne $delivery.bindingGeneration -or
            $context.nodeConnection.nodeId -cne $delivery.nodeId)) { throw 'FLEET_REINSTALL_BINDING_CHANGED' }
        if (-not $DebugBase -and -not $delivery -and -not $recoveryRecord -and -not $env:CLUED_UNDER_TEST -and -not $env:NODE_TEST_CONTEXT) {
          # An explicitly restarted bootstrap can finish the very same operation
          # after the old resident and its probe have already been removed.
          $resultRoot = 'C:\ProgramData\CluedFleetDelivery'
          $pending = try {
            Assert-FleetDeliveryTrust $resultRoot
            $pendingFile = Join-Path $resultRoot 'pending.json'
            Assert-FleetDeliveryTrust $pendingFile
            Read-FleetConnectionJson $pendingFile
          } catch { $null }
          if ($pending -and (Get-Key $pending 'contract') -ceq 'clued.independent-ci.fleet-reinstall/1' -and
              (Get-Key $pending 'operationId') -cmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -and
              (-not $progress -or (Get-Key $pending 'operationId') -ceq (Get-FleetProgressMaintenanceId $progress)) -and
              (Get-Key $pending 'requestSha256') -cmatch '^[0-9a-f]{64}$' -and
              (Get-Key $pending 'operatorSid') -ceq $context.operatorSid -and (Get-Key $pending 'grantId') -ceq $context.grantId -and
              (Get-Key $pending 'sourceSha256') -ceq $context.sourceSha256 -and (Get-Key $pending 'nodeId') -ceq $context.nodeConnection.nodeId -and
              (Get-Key $pending 'bindingGeneration') -eq $context.bindingGeneration -and (Get-Key $pending 'bindingId') -ceq $context.bindingId -and
              (Get-Key (Get-Key $pending 'targetFingerprint') 'archive_sha256') -ceq $context.archiveSha256 -and
              (Get-Key (Get-Key $pending 'targetFingerprint') 'acceptance_sha256') -ceq $context.acceptanceSha256) {
            $resultDelivery = $pending
            $deliveryResult = Join-Path $resultRoot ($pending.requestSha256 + '\' + $pending.operationId + '\result.json')
            Assert-FleetLocalPath $deliveryResult
            Assert-FleetDeliveryTrust (Split-Path -Parent $deliveryResult)
            $context.reinstallOperation = $pending.operationId
            $context.reinstallResume = $null -ne $progress
          }
        }
        if ($finishingReinstall -and -not $DebugBase) {
          $completionDue = $true
          $context.operationId = $progress.operationId
          $context.maintenanceOperationId = Get-Key $progress 'maintenanceOperationId'
          Complete-FleetReinstall $progressFile $context $resultDelivery $deliveryResult
          $verdict = @{ status = 'FLEET_LIFECYCLE_COMPLETE'; mode = 'Reinstall'; operationId = $progress.operationId }
          if ($recoveryRecord) { $verdict = Read-FleetStaleReinstallCompletion $context.recoveryResult $context $recoveryRecord }
          return
        }
        $resumingVerified = $progress -and $progress.step -cin @('verify','return') -and
          (Get-FleetNewInstall $context (Join-Path $journalRoot ('launcher-' + $progress.operationId + '.jsonl')))
        if (-not $resumingVerified -and -not $DebugBase) {
          Write-InstallProgress 'preview' 'start'
          $preview = Invoke-FleetMaintenance -Phase 'preview' -Context $context
          Assert-FleetGateOk $preview
          if ($recoveryRecord) { Confirm-FleetStagePreview $preview $context $context.previewReceipt $approval.zeroNodeConsent $null }
          else { Confirm-FleetStagePreview $preview $context $PreviewReceipt $ZeroNodeConsent.IsPresent $delivery }
          Write-InstallProgress 'preview' 'end'
        }
        if ($previousComplete) {
          Assert-FleetCompletedReinstallCanRetarget $progress $context $delivery
          $progress = New-FleetRetargetedReinstallProgress $context $progress
        }
        if ($resumeAsReinstall) {
          # The fresh lane has no maintenance operation. Keep its ID, and commit the new intent only after preview and consent.
          $progress.mode = 'Reinstall'
          $progress.step = 'intent'
          $progress['previewReceipt'] = $context.previewReceipt
          $progress['zeroNodeConsent'] = $context.zeroNodeConsent
          Write-FleetProgress $progressFile $progress
        }
        if ($deliveryResult) { Write-FleetDeliveryResult $deliveryResult $resultDelivery 'INSTALLING' '' '' }
        Add-FleetConnectionPreflight $context $stageDir $protected $fingerprintTool $p1Args $out
        $context.observeInstall = {
          param($ctx)
          Get-FleetNewInstall $ctx (Join-Path $FleetResources.journalRoot ('launcher-' + $ctx.operationId + '.jsonl'))
        }
        # The return step lifts the launcher's post-install pause through this package's Resume door.
        $rearmSha = Sha256File (Join-Path $residentTree 'windows\rearm-resident.ps1')
        $context.rearmSha256 = $rearmSha
        $context.stageLog = $out
        $context.install = {
          param($ctx)
          $carry = Get-FleetCarryDirectory $ctx
          $prepare = $null
          $beforeLaunch = $null
          if ($DebugBase) {
            $roundWork = Join-Path $FleetDebugRoot ('work\p-' + $ctx.archiveSha256.Substring(0,16))
            Assert-FleetJournalRoot $roundWork
            $prepare = Join-Path $roundWork 'prepare'
            $beforeLaunch = {
              $ctx.drainProgress.debugLaunchStarted = $true
              Write-FleetProgress $ctx.drainJournal $ctx.drainProgress
            }
            Repair-FleetDebugWindowsPartial $ctx $prepare
          }
          if (-not $prepare -or -not [IO.File]::Exists((Join-Path $prepare 'prepared.json'))) {
            Write-InstallProgress 'host' 'start'
            $args = $p1Args + @('-PreservedConnectionFile', $ctx.preflightInput.connectionFile, '-PreservedCarrierDirectory', $carry, '-PreservedNodeExe', $protected.node)
            $run = Invoke-FleetHostChild $args $out $protected.environment
            $answer = Get-StageVerdict $run 'first-install-host.ps1'
            if ($DebugBase -and (Get-Key $answer 'status') -ceq 'RESTART_THEN_RUN_THE_SAME_COMMAND') {
              $null = Add-StageChildFailure $run 'first-install-host.ps1' $out
              throw 'RESTART_THEN_RUN_THE_SAME_COMMAND'
            }
            if ($run.exit -ne 0 -or (Get-Key $answer 'status') -cne 'FIRST_INSTALL_HOST_READY') {
              Stop-StageWithCause 'FLEET_HOST_PREPARATION_FAILED' (Add-StageChildFailure $run 'first-install-host.ps1' $out)
            }
            Write-InstallProgress 'host' 'end'
          }
          $localResult = Join-Path $FleetResources.journalRoot ('launcher-' + $ctx.operationId + '.jsonl')
          Assert-FleetLocalPath $localResult
          [IO.File]::Delete($localResult)
          $launchId = if ($DebugBase) { [Guid]::NewGuid().ToString('N') }
          if ($launchId) { $ctx.debugLauncherOutput = Join-Path $prepare ('launch-debug-' + $launchId) }
          $terminal = Invoke-FirstInstallLauncher $stageDir $copy $entry $protected $localResult $beforeLaunch $prepare $ctx.preflightInput.connectionFile $launchId
          if ($DebugBase) { $ctx.debugLauncherTerminal = $terminal }
          $proof = Get-FleetNewInstall $ctx $localResult
          if (-not $proof) {
            $result = Get-LauncherVerdict $true $terminal
            Stop-StageWithCause 'FLEET_LOCAL_INSTALL_NOT_VERIFIED' $result['code']
          }
          $proof
        }
        $verdict = Invoke-FleetLifecycle $context $mode $progressFile ${function:Get-FleetStepState} ${function:Invoke-FleetStep} -LockedProgress $progress
        $status = $verdict.status
        $hiveCopyReads = @(Get-Key $context 'debugInventoryFailures' | Where-Object { $null -ne $_ -and $_.name -ceq 'COMPANION_HIVE_COPY' } | ForEach-Object { $_.evidence })
        if ($hiveCopyReads.Count) { $verdict.hiveCopyReads = $hiveCopyReads }
        if ($DebugBase -and $status -ceq 'FLEET_LIFECYCLE_COMPLETE') {
          $verdict = Complete-FleetDebugInstall $progressFile $context $context.observeInstall $rearmSha $out
          if ($hiveCopyReads.Count) { $verdict.hiveCopyReads = $hiveCopyReads }
          if (-not (Clear-CredentialDirectory $CredentialDirectory).cleared) { throw 'CREDENTIAL_STAGING_CLEANUP_FAILED' }
        } elseif ($context.mode -ceq 'Reinstall' -and $status -ceq 'FLEET_LIFECYCLE_COMPLETE') {
          $completionDue = $true
          Complete-FleetReinstall $progressFile $context $resultDelivery $deliveryResult
          if ($recoveryRecord) { $verdict = Read-FleetStaleReinstallCompletion $context.recoveryResult $context $recoveryRecord }
        }
        return
      }
      $protectedOutput = $out
      if (-not $Reset) {
        Assert-FleetJournalRoot $FleetResources.journalRoot
        if ($null -eq $progress) { $progress = New-FleetProgress $context 'Fresh' }
        $protectedOutput = Join-Path $FleetResources.journalRoot ('launcher-' + $progress.operationId + '.jsonl')
        Assert-FleetLocalPath $protectedOutput
        if ($progress.step -cin @('launcher','verify','complete')) {
          $verdict = (Read-StageResult $protectedOutput).last
          if ((Get-LauncherVerdict $true $verdict).status -cne 'BOOTSTRAP_DONE') { throw 'FLEET_INSTALL_RESULT_UNCONFIRMED' }
          # Lift the launcher's post-install pause before the cursor says complete: first-install admission needs NORMAL.
          Resume-FleetInstallPause (Get-FleetInstallPauseProof $verdict) (Sha256File (Join-Path $residentTree 'windows\rearm-resident.ps1')) $out
          $verdict['bootstrapPhase'] = 'launcher'
          $progress.step = 'complete'
          Write-FleetProgress $progressFile $progress
          [IO.File]::Delete($progressFile)
          [IO.File]::Delete($protectedOutput)
          [IO.Directory]::Delete($FleetResources.journalRoot)
          return
        }
        $progress.step = 'install'
        Write-FleetProgress $progressFile $progress
      }
      $clearCredentials = $true
      $swept = Clear-CredentialDirectory $CredentialDirectory
      Add-ResultLine $out (ConvertTo-JsonLine ([ordered]@{ credentialsLeftByAnEarlierRun = $swept.existed; removed = $swept.cleared; directory = $CredentialDirectory }) -Progress)
      if (-not $swept.cleared) { throw ('CREDENTIALS_LEFT_BY_AN_EARLIER_RUN_NOT_REMOVED:' + $CredentialDirectory) }
      if ($Reset) { $p1Args += '-Reset' }
      Write-InstallProgress 'host' 'start'
      $run = Invoke-FleetHostChild $p1Args $out $protected.environment
      $verdict = Get-StageVerdict $run 'first-install-host.ps1'
      $status = [string](Get-Key $verdict 'status')
      $expectedStatus = if ($Reset) { 'FIRST_INSTALL_HOST_RESET' } else { 'FIRST_INSTALL_HOST_READY' }
      if ($run.exit -ne 0 -or $status -cne $expectedStatus) {
        $verdict['code'] = Add-StageChildFailure $run 'first-install-host.ps1' $out
      } else {
        Add-ResultLine $out (ConvertTo-JsonLine ([ordered]@{ child = 'first-install-host.ps1'; exit = $run.exit; stderr = $run.stderr }) -Progress)
        Write-InstallProgress 'host' 'end'
      }
      if ($Reset -and $run.exit -eq 0 -and $status -ceq 'FIRST_INSTALL_HOST_RESET' -and $null -ne $progress) {
        [IO.File]::Delete($freshOutput)
        [IO.File]::Delete($progressFile)
        [IO.Directory]::Delete($FleetResources.journalRoot)
      }
      if ($run.exit -eq 0 -and $status -ceq 'FIRST_INSTALL_HOST_READY' -and -not $Reset) {
        $verdict = Invoke-FirstInstallLauncher $stageDir $copy $entry $protected $protectedOutput -BeforeLaunch {
          [IO.File]::Delete($protectedOutput)
          $progress.step = 'launcher'
          Write-FleetProgress $progressFile $progress
        }
        if ($progress.step -ceq 'launcher') { $verdict['bootstrapPhase'] = 'launcher' }
        $status = [string](Get-Key $verdict 'status')
        if ((Get-LauncherVerdict $true $verdict).status -ceq 'BOOTSTRAP_DONE') {
          Resume-FleetInstallPause (Get-FleetInstallPauseProof $verdict) (Sha256File (Join-Path $residentTree 'windows\rearm-resident.ps1')) $out
          $progress.step = 'complete'
          Write-FleetProgress $progressFile $progress
          [IO.File]::Delete($progressFile)
          [IO.File]::Delete($protectedOutput)
          [IO.Directory]::Delete($FleetResources.journalRoot)
        }
      }
    }
  } catch {
    $f = Get-StageFailure $Stage $_.Exception
    # The formal path reports which inventory items failed, not only the debug round (task 98440358).
    $inventoryFailures = @(Get-Key $context 'debugInventoryFailures' | Where-Object { $null -ne $_ })
    if ($inventoryFailures.Count) { $f.inventoryFailures = $inventoryFailures }
    if ($DebugBase) {
      $f.message = Protect-FleetDebugText $f.message
      $f.error = Get-FleetDebugErrorDetails $_
      $f.step = if (Get-Key $context 'debugStep') { $context.debugStep } else { 'host' }
    }
    Add-ResultLine $out (ConvertTo-JsonLine $f -Progress); $status = $f.status; $verdict = $f
  } finally {
    if ($clearCredentials) {
      $c = Clear-CredentialDirectory $CredentialDirectory
      Add-ResultLine $out (ConvertTo-JsonLine ([ordered]@{ credentialsCleared = $c.cleared; directory = $CredentialDirectory }) -Progress)
      if (-not $c.cleared) { $verdict = [ordered]@{ status = 'BOOTSTRAP_STAGE_FAILED'; code = 'CREDENTIAL_STAGING_CLEANUP_FAILED' } }
    }
    if ($DebugBase) {
      $operationId = Get-Key $context 'operationId'
      if ($verdict -and ((Get-Key $verdict 'status') -cne 'FLEET_DEBUG_INSTALLED' -or (Get-Key $verdict 'installedCommit'))) {
        try {
          $log = if ($debugLauncherLog) { $debugLauncherLog }
            elseif ($operationId -cmatch '^[a-f0-9]{32}$') { Join-Path $FleetResources.journalRoot ('launcher-' + $operationId + '.jsonl') }
          if ($log) { Assert-FleetLocalPath $log }
          if ($log -and [IO.File]::Exists($log)) {
            $verdict['launcherTail'] = @(Get-FleetDebugLogTail @(Get-Content -LiteralPath $log -Encoding UTF8 -Tail 30))
          }
          $verdict['launcherTerminal'] = if ($debugLauncherTerminal) { $debugLauncherTerminal } else { Get-Key $context 'debugLauncherTerminal' }
          $verdict['launcherOutput'] = Get-Key $context 'debugLauncherOutput'
          $verdict['evidenceError'] = Get-Key $context 'debugLauncherEvidenceError'
          if ($candidate) {
            $verdict['installedCommit'] = $candidate.commit
            $verdict['installedArchiveSha256'] = $candidate.archiveSha256
          }
        } catch { $verdict['evidenceError'] = $_.Exception.GetType().FullName }
      }
    } else { $verdict = Complete-InstallStageVerdict $verdict $stageDir }
    if ($deliveryResult -and -not $completionDue -and (Get-Command Write-FleetJournalJson -ErrorAction SilentlyContinue)) {
      try {
        # The Broker consumes a single code. The stage verdict retains the full cause chain.
        $deliveryCode = ([string](Get-Key $verdict 'code') -split ':', 2)[0]
        Write-FleetDeliveryResult $deliveryResult $resultDelivery 'FAILED' $deliveryCode ''
      } catch {
        $verdict = @{ status = 'BOOTSTRAP_STAGE_FAILED'; code = 'FLEET_REINSTALL_RESULT_WRITE_FAILED' }
      }
    }
    try {
      try {
        if ($recoveryFence.residentStoppedByUs -or $recoveryFence.stoppedByUs) { Exit-FleetStaleReinstallFence $residentRoot $approval $recoveryFence $verdict }
        if ($stageDir -and -not (Get-Key $verdict 'stagingDirectory')) {
          $cleanupAction = if ($DebugBase) { 'Stop' } else { 'SilentlyContinue' }
          Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction $cleanupAction
        }
      } finally {
        try { if ($locked) { $lock.ReleaseMutex() } } finally { if ($lock) { $lock.Dispose() } }
      }
    } catch {
      if (-not $DebugBase) { throw }
      $cleanupError = Get-FleetDebugErrorDetails $_
      if (-not (Get-Key $verdict 'code')) {
        $verdict = @{status='BOOTSTRAP_STAGE_FAILED'; code='FLEET_DEBUG_STAGE_CLEANUP_FAILED'; step='host'}
      }
      $verdict['cleanupError'] = $cleanupError
    } finally {
      # Keep the verdict after the cleanup notes, including when cleanup fails.
      if ($null -ne $verdict) { Add-ResultLine $out (ConvertTo-JsonLine $verdict -Progress) }
      Close-InstallProgress $verdict
    }
  }
}

# ------------------------------------------------------------------ the non-elevated entry
function Invoke-Bootstrap([switch]$DebugRound) {
  if (-not $From -or -not [IO.Directory]::Exists($From)) { Stop-Bootstrap 'arguments' 'FROM_DIRECTORY_MISSING' $From }
  $script:From = [IO.Path]::GetFullPath($From).TrimEnd('\')
  $script:Self = $PSCommandPath
  foreach ($p in @($script:From, $script:Self)) { if (-not (Test-SafePath $p)) { Stop-Bootstrap 'arguments' 'PATH_NOT_ALLOWED' ([ordered]@{ path = $p; allowed = 'a drive path of letters, digits, ".", "_", "-" only: copy the assets to such a folder' }) } }
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $admin = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $approval = $null
  Assert-FleetStaleReinstallArguments $admin $DebugRound.IsPresent
  if ($StaleReinstallApproval) {
    if (-not $admin -or $DebugRound -or $Reset -or $RecoveryOperation -or $ReinstallOperation -or $Action -cne 'Install' -or
        $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT) { throw 'FLEET_STALE_REINSTALL_ARGUMENT_REFUSED' }
    $approval = (Read-FleetStaleReinstallApproval $StaleReinstallApproval $id.User.Value).value
    $tag = 'fleet-node-' + $approval.targetFingerprint.version
    $formalSums = Join-Path $script:From "$tag.first-install.SHA256SUMS"
    Assert-FleetStaleReinstallAssets $approval $StaleReinstallApproval $script:Self (Join-Path $script:From "$tag.tar") (Join-Path $script:From "$tag.acceptance.json") $formalSums
  }
  if ($DebugRound) {
    $parent = Join-Path $FleetDebugRoot 'work'
    if (-not $admin -or $Reset -or $ReinstallOperation -or $Action -cne 'Install' -or
        (Split-Path -Parent $script:From) -ine $parent -or (Split-Path -Parent $script:Self) -ine $script:From) {
      Stop-Bootstrap 'arguments' 'FLEET_DEBUG_SNAPSHOT_REFUSED' $null
    }
    foreach ($p in @($FleetDebugRoot,$parent,$script:From,$script:Self)) { Assert-FleetDeliveryTrust $p }
  } elseif ($admin -and -not $approval -and -not $StaleReinstall) { Stop-Bootstrap 'arguments' 'RUN_NOT_ELEVATED' 'run this in a normal window: it asks for UAC itself where it must' }
  $operator = $id.User.Value
  $delivery = $null
  if ($ReinstallOperation) {
    if ($Reset -or $Action -cne 'Install' -or $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT) { Stop-Bootstrap 'arguments' 'FLEET_REINSTALL_ARGUMENT_REFUSED' $null }
    Assert-FleetDeliveryTrust 'C:\ProgramData\CluedFleetDelivery'
    Assert-FleetDeliveryTrust $FleetDeliveryEntry
    . (Get-FleetEntryFunctions $FleetDeliveryEntry)
    $delivery = Get-FleetReinstallDelivery $operator $ReinstallOperation
    if ($script:From -cne (Get-FleetReinstallAssetDirectory $delivery) -or
        $script:Self -cne (Join-Path $script:From ('fleet-node-' + $delivery.targetFingerprint.version + '.bootstrap.ps1')) -or
        (Sha256File $script:Self) -cne $delivery.bootstrapSha256) { Stop-Bootstrap 'arguments' 'FLEET_REINSTALL_SUBJECT_CHANGED' $null }
    $lockFile = Join-Path $FleetDeliveryRoot ('claims\' + $ReinstallOperation + '.preflight.lock')
    $script:ReinstallPreflightLock = [IO.File]::Open($lockFile, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    if (-not (Test-FleetPreflightDue $ReinstallOperation)) { Stop-Bootstrap 'arguments' 'FLEET_REINSTALL_ALREADY_CLAIMED' $null }
    $script:ReinstallPreflight = $delivery
    Write-FleetReinstallClaim $ReinstallOperation 'PREFLIGHT' ''
  }
  # 1. the asset set and every hash
  if ($DebugRound) { $script:FleetDebugStep = 'assets' }
  $present = @(Get-ChildItem -LiteralPath $script:From -File -Force | ForEach-Object { $_.Name })
  $version = try { Get-ReleaseVersion $present } catch { Stop-Bootstrap 'assets' ([string]$_.Exception.Message) $null }
  $t = 'fleet-node-' + $version
  if ($Reset -and $Action -cne 'Install') { Stop-Bootstrap 'arguments' 'RESET_ACTION_REFUSED' $null }
  Out-Step 'arguments' 'ok' $null ([ordered]@{ action = $Action; version = $version })
  $sums = try { Read-Sha256Sums ([IO.File]::ReadAllText((Join-Path $script:From 'SHA256SUMS'))) } catch { Stop-Bootstrap 'assets' ([string]$_.Exception.Message) $null }
  $firstSumsFile = Join-Path $script:From "$t.first-install.SHA256SUMS"
  $firstSums = if ([IO.File]::Exists($firstSumsFile)) { try { Read-Sha256Sums ([IO.File]::ReadAllText($firstSumsFile)) } catch { Stop-Bootstrap 'assets' ([string]$_.Exception.Message) $null } } else { $null }
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer; $js.MaxJsonLength = 16777216
  $prereqFile = Join-Path $script:From "$t.prereq-manifest.json"
  $prereqNamesInDir = @()
  if ([IO.File]::Exists($prereqFile)) {
    try { $pm = $js.DeserializeObject([IO.File]::ReadAllText($prereqFile)); $prereqNamesInDir = @(@(Get-Key $pm 'items') + @(Get-Key $pm 'debs') | Where-Object { $null -ne $_ } | ForEach-Object { [string](Get-Key $_ 'fileName') }) } catch { $prereqNamesInDir = @() }
  }
  $present = Add-StoredRoleImages $firstSums $present (Join-Path $script:From "$t.acceptance.json")
  # the package's repository (its acceptance, read as Add-StoredRoleImages does): Get-Prereq takes a pin from its fleet-prereqs first
  $script:PrereqStoreRepository = $null
  try { $script:PrereqStoreRepository = [string](Get-Key ($js.DeserializeObject([IO.File]::ReadAllText((Join-Path $script:From "$t.acceptance.json")))) 'repository') } catch { }
  if ($script:PrereqStoreRepository -cnotmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { $script:PrereqStoreRepository = $null }
  if ($DebugRound) {
    if ($version -cnotmatch '^debug-[a-f0-9]{12}$' -or $present -cnotcontains 'debug-base.json' -or $present -cnotcontains "$t.debug.json" -or
        $present -ccontains "$t.acceptance.json") { Stop-Bootstrap 'assets' 'FLEET_DEBUG_INPUT_REFUSED' $null }
    $present = @($present | Where-Object { $_ -cnotin @('debug-base.json',"$t.debug.json") }) + @("$t.acceptance.json")
  }
  $codes = Test-AssetSet $present $sums $firstSums $version $false $prereqNamesInDir
  if ($codes.Count) { Stop-Bootstrap 'assets' 'ASSET_SET_REFUSED' $codes }
  $assetNames = Get-AssetSetNames $present $sums $firstSums $version $prereqNamesInDir
  $all = [ordered]@{}; foreach ($k in @($sums.Keys)) { $all[$k] = $sums[$k] }; if ($null -ne $firstSums) { foreach ($k in @($firstSums.Keys)) { $all[$k] = $firstSums[$k] } }
  foreach ($n in @($all.Keys)) {
    if ($DebugRound -and $n -cmatch '^role-image-[0-9a-f]{64}\.tar\.gz$' -and
        (Get-Item -LiteralPath (Join-Path $script:From $n) -Force).LinkType -ceq 'HardLink') { continue }
    if ((Sha256File (Join-Path $script:From $n)) -cne $all[$n]) { Stop-Bootstrap 'assets' 'ASSET_HASH_MISMATCH' $n }
  }
  Out-Step 'assets' 'ok' $null @($all.Keys)
  # 2. the prerequisites
  if ($DebugRound) { $script:FleetDebugStep = 'prereq' }
  $m = $js.DeserializeObject([IO.File]::ReadAllText($prereqFile))
  # Download the controller tools before selecting the installation lane.
  $needed = Get-NeededPrereqs $false
  $pc = Test-PrereqManifest $m $needed $false
  if ($pc.Count) { Stop-Bootstrap 'prereq' $(if (@($pc | Where-Object { $_ -like 'PREREQ_NOT_PINNED:*' }).Count) { 'PREREQ_NOT_PINNED' } else { 'PREREQ_MANIFEST_REFUSED' }) $pc }
  if (Test-BootstrapElevatedLane) {
    $script:Work = Join-Path 'C:\Windows\Temp' ('cd-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
    New-FleetDebugDirectory $script:Work
    Assert-FleetDeliveryTrust $script:Work
  } else {
    if (-not [IO.Directory]::Exists($WorkParent)) { [void][IO.Directory]::CreateDirectory($WorkParent) }
    $script:Work = if ($delivery) { Get-FleetPreflightDirectory $WorkParent $ReinstallOperation } else { Join-Path $WorkParent ([Guid]::NewGuid().ToString('N')) }
    [void][IO.Directory]::CreateDirectory($script:Work)
  }
  $pre = Join-Path $script:Work 'prereq'
  [void][IO.Directory]::CreateDirectory($pre)
  $nodeItem = @($m['items'] | Where-Object { $_['name'] -ceq 'node' })[0]
  $file = Get-InstallPrereq $nodeItem $pre
  $nodeDir = if (Test-BootstrapElevatedLane) {
    New-FleetDebugDirectory $ProtectedToolCache
    Expand-Cached $file 'node' $nodeItem['sha256'] (Get-Key $nodeItem 'maxEntryPathLength') $ProtectedToolCache $script:Work
  } else { Expand-Cached $file 'node' $nodeItem['sha256'] (Get-Key $nodeItem 'maxEntryPathLength') }
  $nodeExe = @(Get-ChildItem -LiteralPath $nodeDir -Recurse -File -Filter node.exe | ForEach-Object { $_.FullName })
  if ($nodeExe.Count -ne 1) { Stop-Bootstrap 'prereq' 'PREREQ_TOOL_NOT_ONE' ([ordered]@{ node = $nodeExe.Count }) }
  Out-Step 'prereq' 'ok' $null @('node')
  $childEnv = @{ PATH = ((Split-Path -Parent $nodeExe[0]) + ';C:\Windows\System32;C:\Windows'); PSModulePath = $env:PSModulePath }
  if (Test-BootstrapElevatedLane) { $childEnv.NODE_OPTIONS = ''; $childEnv.NODE_PATH = '' }
  # 3. the archive's tree (a new work directory every run: never a half one)
  if ($DebugRound) { $script:FleetDebugStep = 'unpack' }
  $tar = Join-Path $script:From "$t.tar"
  $x = Join-Path $script:Work 'x'; [void][IO.Directory]::CreateDirectory($x)
  & $TarExe -x -f $tar -C $x 'tree' 'universal-manifest.json'
  if ($LASTEXITCODE -ne 0) { Stop-Bootstrap 'unpack' 'ARCHIVE_EXTRACT_FAILED' $LASTEXITCODE }
  Out-Step 'unpack' 'ok' $null $null
  $install = Join-Path $x ($Resident.Replace('/', '\') + '\rollout\fleet\install.mjs')
  $acceptance = Join-Path $script:From $(if ($DebugRound) { "$t.debug.json" } else { "$t.acceptance.json" })
  $archiveSha = $sums["$t.tar"]
  $lifecycle = Join-Path (Split-Path -Parent $install) 'package-lifecycle.ps1'
  if (-not [IO.File]::Exists($lifecycle)) { Stop-Bootstrap 'unpack' 'FLEET_PACKAGE_LIFECYCLE_MISSING' $null }
  . $lifecycle
  if ($StaleReinstall) {
    # The assets are checked and the package's lifecycle code is loaded: write the approval, then hand over to the formal
    # lane as the copy of this file beside the copied assets. Its output and exit code are this run's.
    $made = $null; $failure = $null
    try {
      $made = New-FleetStaleReinstallApproval $script:From $script:Self $operator $ZeroNodeConsent.IsPresent $all $nodeExe[0] (
        Join-Path $x ($Resident.Replace('/', '\') + '\tools\secret-fingerprint.mjs')) $assetNames
    } catch { $failure = $_ }
    [IO.Directory]::Delete($script:Work, $true)
    if ($failure) {
      $refused = @($failure.Exception.Data['FleetStaleReinstallPreflight'] | Where-Object { $_ })
      if ($refused -ccontains 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT') {
        Write-Host 'CI will be unavailable until the new installation passes service verification. Run the same command with -ZeroNodeConsent in this elevated window to consent.'
      }
      Stop-Bootstrap 'stale-reinstall' ([string]$failure.Exception.Message) $refused
    }
    Out-Step 'stale-reinstall' 'ok' $null ([ordered]@{ approval = $made.approval })
    & $PowerShellExe -NoProfile -ExecutionPolicy Bypass -File $made.bootstrap -From $made.assets -StaleReinstallApproval $made.approval
    exit $LASTEXITCODE
  }
  $facts = Get-FleetInventory
  $mode = Get-FleetLifecycleMode $Action $facts $null
  $recovery = $null
  if ($Action -ceq 'Install' -and (Test-FleetProgressHint)) { $mode = 'Probe' }
  if ($delivery -or $DebugRound -or $approval) { $mode = 'Reinstall' }
  if ($Reset -and $mode -ceq 'InspectUpgrade') { Stop-Bootstrap 'arguments' 'RESET_ONLY_WITHOUT_A_RESIDENT' $null }
  if ($mode -ceq 'InspectUpgrade') {
    $upgrade = Join-Path (Split-Path -Parent $install) 'upgrade.mjs'
    $u = Invoke-NonElevated $nodeExe[0] @($upgrade, '--artifact', $tar, '--artifact-sha', $archiveSha, '--acceptance', $acceptance,
      '--work', (Join-Path $script:Work 'upgrade')) $childEnv
    $route = try { Get-BootstrapUpgradeRoute $u } catch { Stop-Bootstrap 'upgrade' ([string]$_.Exception.Message) $null }
    if ($route -ceq 'Complete') {
      $upgradeStatus = [string](Get-Key $u.last 'status')
      Out-Step 'upgrade' 'ok' $null $upgradeStatus
      Out-Result $upgradeStatus 'upgrade' $u.last
      return
    }
    if ($route -ceq 'Refused') { Stop-Bootstrap 'upgrade' 'FLEET_UPGRADE_REFUSED' $u.last }
    Out-Step 'upgrade' 'ok' $null 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL'
    $mode = 'Reinstall'
  }
  if (-not ($delivery -or $DebugRound -or $Reset -or $approval) -and $Action -ceq 'Install' -and $mode -cin @('Reinstall','Probe')) {
    try {
      $context = New-FleetContext $acceptance $archiveSha $operator $Action
      $entryScript = Join-Path $x ($Resident.Replace('/', '\') + '\windows\fleet-reinstall-interactive.ps1')
      $recovery = Get-FleetManualReinstallRecovery $context $entryScript -CheckActiveStage
    } catch { Stop-Bootstrap 'host' ([string]$_.Exception.Message) $null }
  }
  # The protected stage can use these same pinned assets for either install lane.
  if ($DebugRound) { $script:FleetDebugStep = 'prereq' }
  $codes = Test-AssetSet $present $sums $firstSums $version $true $prereqNamesInDir
  if ($codes.Count) { Stop-Bootstrap 'assets' 'ASSET_SET_REFUSED' $codes }
  $pc = Test-PrereqManifest $m (Get-NeededPrereqs $true) $true
  if ($pc.Count) { Stop-Bootstrap 'prereq' 'PREREQ_MANIFEST_REFUSED' $pc }
  foreach ($i in @($m['items'] | Where-Object { $_['name'] -cne 'node' })) { $null = Get-InstallPrereq $i $pre }
  $debDir = Join-Path $pre 'debs'; [void][IO.Directory]::CreateDirectory($debDir)
  foreach ($d in @($m['debs'])) { $null = Get-InstallPrereq $d $debDir }
  Remove-UnlistedPrereqCache $m @(if ($null -ne $firstSums) { @($firstSums.Keys) | Where-Object { $_ -cmatch '^role-image-[0-9a-f]{64}\.tar\.gz$' } | ForEach-Object { [string]$firstSums[$_] } })
  $checkArgs = @($install, 'first-install-check', '--artifact', $tar, '--artifact-sha', $archiveSha, '--acceptance', $acceptance, '--from', $script:From)
  if ($DebugRound) { $script:FleetDebugStep = 'first-install-check' }
  if ($DebugRound) { $checkArgs += '--debug' }
  $c = Invoke-NonElevated $nodeExe[0] $checkArgs $childEnv
  $chk = $c.last
  # M2: the toolchain's node.exe is the fleet's controller runtime, checked here before the first UAC (not first in prepare, after P1)
  $kitListed = $(if ($null -ne $firstSums) { [string]$firstSums["$t.first-install-kit.json"] } else { $null })
  $fc = Test-FirstInstallCheck $chk $archiveSha $kitListed (Sha256File $nodeExe[0])
  if ($c.exit -ne 0 -or $fc.Count) {
    Stop-Bootstrap 'first-install-check' $(if ($fc -ccontains 'CONTROLLER_NODE_NOT_THE_FLEETS') { 'CONTROLLER_NODE_NOT_THE_FLEETS' } else { 'FIRST_INSTALL_INPUTS_NOT_ACCEPTED' }) ([ordered]@{ codes = $fc; exit = $c.exit; last = $chk; stderr = $c.stderr })
  }
  Out-Step 'first-install-check' 'ok' $null $null
  if ($DebugRound) { $script:FleetDebugStep = 'host' }
  # M3: the elevated stage reads local copies only (the archive and the manifest copied into the work directory, held to their hashes;
  # the prerequisites are there already): an elevated token does not see a drive letter the Owner mapped
  $hostIn = Join-Path $script:Work 'host-inputs'
  $acceptHash = Sha256File $acceptance
  $sumsHash = Sha256File $firstSumsFile
  $kitFile = Join-Path $script:From "$t.first-install-kit.json"
  if ($delivery -or $DebugRound -or $approval) {
    $tarLocal = $tar; $prereqLocal = $prereqFile; $kitLocal = $kitFile
    $acceptLocal = $acceptance; $sumsLocal = $firstSumsFile
  } else {
    $tarLocal = try { Copy-ToWork $tar $hostIn $archiveSha } catch { Stop-Bootstrap 'host' 'LOCAL_COPY_REFUSED' ([string]$_.Exception.Message) }
    $prereqLocal = try { Copy-ToWork $prereqFile $hostIn $sums["$t.prereq-manifest.json"] } catch { Stop-Bootstrap 'host' 'LOCAL_COPY_REFUSED' ([string]$_.Exception.Message) }
    $kitLocal = try { Copy-ToWork $kitFile $hostIn ([string]$chk['kitSha256']) } catch { Stop-Bootstrap 'host' 'LOCAL_COPY_REFUSED' ([string]$_.Exception.Message) }
    $acceptLocal = Copy-ToWork $acceptance $hostIn $acceptHash
    $sumsLocal = Copy-ToWork $firstSumsFile $hostIn $sumsHash
    foreach ($name in $firstSums.Keys) {
      if ($name -cne "$t.first-install-kit.json") { $null = Copy-ToWork (Join-Path $script:From $name) $hostIn $firstSums[$name] }
    }
    foreach ($p in @($tarLocal, $pre, $prereqLocal, $kitLocal)) { if (-not (Test-UnderDirectory $p $script:Work)) { Stop-Bootstrap 'host' 'ELEVATED_INPUT_NOT_LOCAL' $p } }
  }
  $hostInputs = @('-Tar', $tarLocal, '-ArchiveSha256', $archiveSha, '-PrereqDirectory', $pre, '-PrereqManifest', $prereqLocal, '-PrereqManifestSha256', $sums["$t.prereq-manifest.json"],
    '-KitSha256', [string]$chk['kitSha256'], '-ToolchainNodeSha256', [string]$chk['toolchainNodeSha256'], '-RegistrarSha256', [string]$chk['registrarSha256'], '-ExpectedOperatorSid', $operator, '-Kit', $kitLocal, '-ControllerNode', $nodeExe[0],
    '-AcceptanceFile', $acceptLocal, '-AcceptanceSha256', $acceptHash, '-FirstInstallSums', $sumsLocal, '-FirstInstallSumsSha256', $sumsHash)
  $hostArgs = $hostInputs + @('-Action', $Action, '-LifecycleMode', $mode)
  if ($DebugRound) {
    $out = Join-Path $script:Work 'stage.jsonl'
    $script:FleetDebugHostOutput = $out
    $args = Get-ElevatedArguments $script:Self (@('-Stage','install','-Result',$out,'-DebugBase',(Join-Path $script:From 'debug-base.json')) + $hostArgs)
    $hostRun = Invoke-StageChild $PowerShellExe $args 0 $null $childEnv
    $read = Read-StageResult $out
    $last = $read.last
    $hostRun.last = $last
    if ($last -and (Get-Key $last 'status') -cin @('FLEET_DEBUG_INSTALLED','BOOTSTRAP_STAGE_FAILED')) {
      if (-not (Get-Key $last 'step')) { $last['step'] = 'host' }
    }
    if (-not (Test-FleetDebugRoundVerdict $hostRun)) { $last = Get-FleetDebugChildFailure $hostRun 'host' $read.lines }
    ConvertTo-JsonLine $last -Progress
    return
  }
  if ($approval) {
    $out = Join-Path $script:Work 'stage.jsonl'
    $args = Get-ElevatedArguments $script:Self (@('-Stage','install','-Result',$out,'-StaleReinstallApproval',$StaleReinstallApproval) + $hostArgs)
    $run = Invoke-StageChild $PowerShellExe $args 0 $null $childEnv -ShowProgress
    $last = (Read-StageResult $out).last
    if ((Get-Key $last 'status') -ceq 'FLEET_LIFECYCLE_COMPLETE' -and $run.exit -eq 0) { Out-Result $last.status 'host' $last; return }
    $code = Get-Key $last 'code'
    if (-not $code) { $code = 'FLEET_STALE_REINSTALL_STAGE_UNCONFIRMED' }
    Stop-Bootstrap 'host' $code $last
  }
  $switches = @()
  if ($Reset) { $switches += '-Reset' }
  if ($mode -cin @('Probe','Reinstall','Retire','Rollback') -and -not $Reset) {
    $context = New-FleetContext $acceptLocal $archiveSha $operator $Action
    $preview = if ($delivery) {
      $latest = Get-FleetReinstallDelivery $operator $ReinstallOperation
      if ($latest.hasPeer -ne $delivery.hasPeer -or $context.archiveSha256 -cne $latest.targetFingerprint.archive_sha256 -or
          $context.acceptanceSha256 -cne $latest.targetFingerprint.acceptance_sha256 -or $context.grantId -cne $latest.grantId) {
        Stop-Bootstrap 'host' 'FLEET_REINSTALL_PREVIEW_CHANGED' $null
      }
      New-FleetMaintenancePreview $context $latest.hasPeer
    } else { Invoke-FleetMaintenance -Phase 'preview' -Context $context }
    if ($preview.ok -eq $true) {
      Assert-FleetPreview $preview $context
      $hostArgs += @('-PreviewReceipt', $preview.previewReceipt)
      if ($preview.healthyPeers -eq 0) {
        Write-Host 'CI will be unavailable until the new installation passes service verification. Continue at the Windows UAC prompt to consent.'
        $switches += '-ZeroNodeConsent'
      }
    } elseif ($preview.code -ceq 'FLEET_MAINTENANCE_PREVIEW_UNKNOWN') {
      Write-Host 'If there are no other healthy nodes, CI will be unavailable until the new installation passes service verification. Continue at the Windows UAC prompt to consent.'
      $hostArgs += @('-PreviewReceipt', ($context.grantId + '.' + $context.acceptanceSha256))
      $switches += '-ZeroNodeConsent'
    } elseif ($mode -cne 'Probe') {
      Stop-Bootstrap 'host' $preview.code $null
    }
  }
  if ($delivery) {
    if (-not (Test-FleetInteractiveDesktop)) { Stop-Bootstrap 'host' 'FLEET_WAITING_FOR_OWNER_SESSION' $null }
    $hostArgs += @('-ReinstallOperation', $ReinstallOperation)
    Write-Host ('Preparing clean reinstall of ' + $context.version + ' on ' + $context.machine + '.')
  }
  if ($recovery) { $hostArgs += @('-RecoveryOperation', $recovery) }
  $entryScript = Join-Path $x ($Resident.Replace('/', '\') + '\windows\fleet-reinstall-interactive.ps1')
  $h = Invoke-HostElevation $entryScript $hostArgs ($HostLimitSeconds + $LauncherLimitSeconds + 5400) $switches
  $st = [string](Get-Key $h.last 'status')
  if ($delivery -and $st -cne 'FLEET_LIFECYCLE_COMPLETE') {
    $code = ([string](Get-Key $h.last 'code') -split ':', 2)[0]
    if ($code -cnotmatch '^[A-Z][A-Z0-9_]{1,79}$') { $code = 'FLEET_REINSTALL_STAGE_UNCONFIRMED' }
    Stop-Bootstrap 'host' $code $h.last
  }
  if ($h.exit -eq 0 -and $st -cin @('FLEET_NODE_ALREADY_AT_THIS_PACKAGE','FLEET_NODE_UPGRADE_IN_PROGRESS','FLEET_NODE_UPGRADE_REQUESTED')) {
    Out-Step 'upgrade' 'ok' $null $st
    Out-Result $st 'upgrade' $h.last
    return
  }
  if ($st -ceq 'FLEET_LIFECYCLE_COMPLETE') { Out-Result $st 'host' $h.last; return }
  if ($Reset) {
    $resetDone = $st -ceq 'FIRST_INSTALL_HOST_RESET'
    Out-Step 'host' $(if ($resetDone) { 'ok' } else { 'failed' }) $(if ($resetDone) { $null } else { 'BOOTSTRAP_RESET_NOT_DONE' }) $(if ($resetDone) { [ordered]@{ status = $st } } else { $null })
    Out-Result $(if ($resetDone) { 'BOOTSTRAP_RESET_DONE' } else { 'BOOTSTRAP_RESET_NOT_DONE' }) 'host' ([ordered]@{ last = $h.last; output = $h.output }); return
  }
  if ($st -ceq 'RESTART_THEN_RUN_THE_SAME_COMMAND') { Out-Step 'host' 'failed' 'RESTART_THEN_RUN_THE_SAME_COMMAND' $null; Out-Result 'RESTART_THEN_RUN_THE_SAME_COMMAND' 'host' ([ordered]@{ detail = $h.last }); exit 3 }
  $v = Get-InstallStageVerdict $h.last
  Out-InstallStageResult $h $v
  if ($v.status -cne 'BOOTSTRAP_DONE') { exit 1 }
  return
}

$script:Work = $null; $script:Self = $null; $script:ReinstallClaimed = $false
$script:ReinstallPreflight = $null; $script:ReinstallPreflightLock = $null; $script:ReinstallFinished = $false
$script:InstallProgress = $null; $script:BootstrapBound = $null
if ($MyInvocation.InvocationName -ne '.') {
  if ($DebugFrom) { Invoke-FleetDebugSession }
  elseif ($Stage -ceq 'debug-round') { Invoke-FleetDebugRoundProcess $PSCommandPath $From }
  elseif ($Stage -ceq 'debug-worker') {
    Invoke-FleetDebugRound -StreamSteps -Cleanup { if ($script:Work) { [IO.Directory]::Delete($script:Work, $true) } }
  }
  elseif ($Stage) { Invoke-Stage }
  else {
    $script:BootstrapBound = $PSBoundParameters   # the same command again (Invoke-HostElevation, entry B)
    try { Invoke-Bootstrap }
    catch {
      if (-not $script:ReinstallPreflight) { throw }
      $code = [string]$_.Exception.Message
      if ($code -cnotmatch '^[A-Z][A-Z0-9_]{1,79}$') { $code = 'FLEET_REINSTALL_PREFLIGHT_FAILED' }
      Stop-Bootstrap 'host' $code $null
    } finally {
      if ($script:ReinstallPreflightLock) { $script:ReinstallPreflightLock.Dispose() }
      if ($script:ReinstallFinished) { Remove-FleetPreflightWork $WorkParent $ReinstallOperation $ReinstallOperation }
    }
  }
}
