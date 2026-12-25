<#
.SYNOPSIS
  Read-only probe of the M5 prerequisites (ADR 0022 section 6, Q1-Q4): for the Owner, whenever he wants it. It writes nothing,
  registers nothing, stores no credential and changes no setting. The Agent does not run it on the Owner's behalf.

.DESCRIPTION
  What has to hold for the companion to run under the password logon (session 0, no desktop):
    Q1  WSL works in that session: wsl --distribution <D> --user root --exec /bin/true; /mnt/c reads resident\bundles; the distribution's
        own docker.service (DESIGN section 9, not Docker Desktop) is active.
    Q2  the background session and the Owner's console reach the SAME instance of the distribution: the same boot_id, and the Owner's
        own `wsl -d <D> -u root` still works while the companion holds it (no "vhdx in use").
    Q3  the companion's gh login works (since the Owner decision: its own classic token, companion-gh-login.ps1), and git fetches
        through it.
    Q4  the companion's token is not elevated.

  A read-only script cannot open a password-logon session itself (that needs the password). So the probe reads both sides:
    - this session (the Owner's console): Q1, Q2's boot_id, Q3 with the companion's own gh configuration;
    - the background session, as the companion recorded it there: %LOCALAPPDATA%\<brand>IndependentCI\companion-session.json (written at
      every companion start: its boot_id, wsl's exit code, docker.service; src/companion-session.mjs) and supervisor.json (the
      supervisor's session id), plus the live processes (session id from Win32_Process; the real token only when this probe runs
      elevated, through bin\<brand>CompanionTaskRegistrar.exe token-facts).
  Before the switch, the background half reads "not-yet" (the companion runs in the Owner's session); during and after
  rearm-resident.ps1 -CompanionHeadless it is filled in. That switch itself checks Q1/Q4 from the elevated side and falls back to the
  interactive token within 8 minutes when they do not hold, so running the switch is the field check; this probe shows the details.
  Q5 (log-off) and Q6 (fast startup) are the runbook's T2 and T7.

  powershell.exe -NoProfile -ExecutionPolicy Bypass -File probe-companion-headless.ps1 [-Distribution <name>]
#>
[CmdletBinding()]
param([ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')][string]$Distribution, [ValidatePattern('^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$')][string]$Repo = 'tdoljyj/cross-memory-system')
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$env:PSModulePath = 'C:\Windows\System32\WindowsPowerShell\v1.0\Modules'
# B7-4b (PLAN-489152fa-B7-4b section 3.1): the node's machine names are written once, as the Whimwren name; the brand of
# the object is read from where it lives and the old name is derived. One copy per script, held identical by
# work/independent-ci-resident-v1/test/whimwren-node-rename.test.mjs.
function NodeName([string]$name, [string]$brand) {
  if ($brand -ceq 'whimwren') { return $name }
  $map = @(('WHIMWREN', 'CLUED'), ('Whimwren', 'Clued'), ('whimwren', 'clued'))
  foreach ($pair in $map) { $name = $name.Replace($pair[0], $pair[1]) }
  return $name
}
function Get-NodeBrand([string]$path) {
  if (([string]$path) -match '(?i)\\WhimwrenIndependentCI(?:\\|$)') { return 'whimwren' }
  return 'clued'
}
# The brand of this copy: the root it was installed under (a Whimwren root: whimwren; an old node: clued).
$Brand = Get-NodeBrand $PSCommandPath
$CiRoot = NodeName 'C:\ProgramData\WhimwrenIndependentCI' $Brand
$Root = NodeName 'C:\ProgramData\WhimwrenIndependentCI\resident' $Brand
$LocalDir = NodeName 'WhimwrenIndependentCI' $Brand
$CompanionTaskFolder = NodeName 'Whimwren' $Brand
$CompanionTaskName = NodeName 'WhimwrenCIResidentCompanion' $Brand
$CompanionSupervisorExe = NodeName 'WhimwrenCompanionSupervisor.exe' $Brand
$CompanionRegistrarExe = NodeName 'WhimwrenCompanionTaskRegistrar.exe' $Brand
# The validator is executable code. Even a probe launched from a checkout loads
# only the installed, receipt-bound generation after checking its exact bytes.
function Get-ProbeSha256([byte[]]$bytes) {
  $h = [Security.Cryptography.SHA256]::Create()
  try { ([BitConverter]::ToString($h.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() } finally { $h.Dispose() }
}
function Read-ProbePlain([string]$p, [int]$max) {
  $i = Get-Item -LiteralPath $p -Force -ErrorAction Stop
  if ($i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $i.Length -lt 1 -or $i.Length -gt $max) { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
  return ,([IO.File]::ReadAllBytes($p))
}
try {
  foreach ($d in @('C:\', 'C:\ProgramData', $CiRoot, $Root, (Join-Path $Root 'install'), (Join-Path $Root 'config'), (Join-Path $Root 'resident'))) {
    $i = Get-Item -LiteralPath $d -Force -ErrorAction Stop
    if (-not $i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
  }
  $receipt = [Text.Encoding]::UTF8.GetString((Read-ProbePlain (Join-Path $Root 'install\install-receipt.json') 1048576)) | ConvertFrom-Json
  $gen = [string]$receipt.residentManifestSha256
  if ($gen -cnotmatch '^[0-9a-f]{64}$') { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
  $manifestBytes = Read-ProbePlain (Join-Path $Root 'config\resident-installed-manifest.json') 4194304
  if ((Get-ProbeSha256 $manifestBytes) -cne $gen) { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
  $manifest = [Text.Encoding]::UTF8.GetString($manifestBytes) | ConvertFrom-Json
  if ($manifest.contract -cne 'whimwren.independent-ci.resident-installed-manifest/1' -or $manifest.root -cne 'resident') { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
  $pins = @($manifest.files | Where-Object { $_.path -ceq 'windows/wsl-client.ps1' })
  if ($pins.Count -ne 1 -or $pins[0].sha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
  foreach ($d in @((Join-Path $Root ('resident\' + $gen)), (Join-Path $Root ('resident\' + $gen + '\windows')))) {
    $i = Get-Item -LiteralPath $d -Force -ErrorAction Stop
    if (-not $i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
  }
  $clientHelper = Join-Path $Root ('resident\' + $gen + '\windows\wsl-client.ps1')
  $helperBytes = Read-ProbePlain $clientHelper 65536
  if ($helperBytes.Length -ne $pins[0].bytes -or (Get-ProbeSha256 $helperBytes) -cne $pins[0].sha256) { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
} catch { throw 'WSL_CLIENT_VALIDATOR_UNTRUSTED' }
. $clientHelper
$WslClient = Get-WhimwrenMachineWslClient
$Wsl = [string]$WslClient.path
$GhExe = 'C:\Program Files\GitHub CLI\gh.exe'
$Git = 'C:\Program Files\Git\cmd\git.exe'

function Read-JsonOrNull([string]$p) { try { if (Test-Path -LiteralPath $p -PathType Leaf) { Get-Content -LiteralPath $p -Raw | ConvertFrom-Json } else { $null } } catch { $null } }
# One child, its exit code and its first line (bounded); the environment overrides apply to the child only.
function Invoke-Read([string]$exe, [string[]]$arguments, [hashtable]$env = @{}, [int]$seconds = 120) {
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { return [ordered]@{ exit = 'missing'; first = $null } }
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $exe; $psi.Arguments = (($arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + $_.Replace('"', '\"') + '"' } else { $_ } }) -join ' ')
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
  foreach ($k in @('GH_TOKEN', 'GITHUB_TOKEN')) { $psi.EnvironmentVariables.Remove($k) }
  foreach ($k in $env.Keys) { $psi.EnvironmentVariables[$k] = $env[$k] }
  $p = [Diagnostics.Process]::Start($psi)
  $out = $p.StandardOutput.ReadToEndAsync(); $null = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($seconds * 1000)) { try { $p.Kill() } catch { }; return [ordered]@{ exit = 'timeout'; first = $null } }
  $first = @(($out.Result -replace "`0", '') -split "`r?`n" | Where-Object { $_.Trim() }) | Select-Object -First 1
  [ordered]@{ exit = $p.ExitCode; first = $(if ($first -and $first -notmatch 'github_pat_|gh[opsu]_') { ([string]$first).Trim().Substring(0, [Math]::Min(120, ([string]$first).Trim().Length)) } else { $null }) }
}

$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = (New-Object Security.Principal.WindowsPrincipal($me)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$node = $null
$accepted = Read-JsonOrNull (Join-Path $Root 'record\acceptance.json')
if ($accepted -and ($accepted.PSObject.Properties.Name -ccontains 'node')) { $node = $accepted.node }
if (-not $Distribution) { $Distribution = if ($node) { [string]$node.wslDistribution } else { throw 'DISTRIBUTION_REQUIRED' } }
$profileDir = if ($node) { [string]$node.ownerProfileDirectory } else { [string]$env:USERPROFILE }
$local = Join-Path $profileDir ('AppData\Local\' + $LocalDir)
$gh = [ordered]@{ gh = (Join-Path $local 'companion-gh\gh'); home = (Join-Path $local 'companion-gh\home') }
$here = [ordered]@{ user = $me.User.Value; sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId; elevated = $elevated }
$rootCmd = { param([string[]]$linux) @('--distribution', $Distribution, '--user', 'root', '--exec') + $linux }

# Q1 (this session)
$q1 = [ordered]@{ wslTrue = (Invoke-Read $Wsl (& $rootCmd @('/bin/true'))).exit
  bundlesReadable = (Invoke-Read $Wsl (& $rootCmd @('/usr/bin/test', '-r', ('/mnt/c/ProgramData/' + $LocalDir + '/resident/bundles')))).exit
  docker = (Invoke-Read $Wsl (& $rootCmd @('/usr/bin/systemctl', 'is-active', 'docker.service'))).first }
# Q2: the boot_id here, and the background session's as the companion recorded it
$bootHere = (Invoke-Read $Wsl (& $rootCmd @('/usr/bin/cat', '/proc/sys/kernel/random/boot_id'))).first
$session = Read-JsonOrNull (Join-Path $local 'companion-session.json')
$supervisor = Read-JsonOrNull (Join-Path $local 'supervisor.json')
Import-Module 'C:\Windows\System32\WindowsPowerShell\v1.0\Modules\CimCmdlets\CimCmdlets.psd1'
$sup = @(Get-CimInstance -ClassName Win32_Process -Filter ("Name='" + $CompanionSupervisorExe + "'") | Where-Object { [string]::Equals([string]$_.ExecutablePath, (Join-Path $Root ('bin\' + $CompanionSupervisorExe)), [StringComparison]::OrdinalIgnoreCase) })
$kids = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" | Where-Object { ([string]$_.CommandLine).Contains('companion-main.mjs') -and [string]::Equals([string]$_.ExecutablePath, (Join-Path $Root 'runtime\node.exe'), [StringComparison]::OrdinalIgnoreCase) })
$background = [ordered]@{
  supervisorProcesses = @($sup | ForEach-Object { [ordered]@{ pid = [int]$_.ProcessId; sessionId = [int]$_.SessionId } })
  companionProcesses = @($kids | ForEach-Object { [ordered]@{ pid = [int]$_.ProcessId; sessionId = [int]$_.SessionId; parent = [int]$_.ParentProcessId } })
  supervisorRecord = $(if ($supervisor) { [ordered]@{ sessionId = $supervisor.sessionId; at = $supervisor.at; lastRefusal = $supervisor.lastRefusal; exits = @($supervisor.exits).Count } } else { $null })
  sessionRecord = $(if ($session) { [ordered]@{ at = $session.at; bootId = $session.bootId; wslExitCode = $session.wslExitCode; docker = $session.docker } } else { $null }) }
$inSession0 = @($kids | Where-Object { [int]$_.SessionId -eq 0 }).Count -gt 0
$q2 = [ordered]@{ bootIdHere = $bootHere; bootIdBackground = $(if ($session) { $session.bootId } else { $null })
  sameInstance = $(if (-not $inSession0) { 'not-yet' } elseif ($session -and $bootHere -and $session.bootId -ceq $bootHere) { $true } else { $false })
  ownersRootShellWorks = ($q1.wslTrue -eq 0) }
# Q3: the companion's own gh login, from this session (the companion itself refuses to start without it)
$ghEnv = @{ GH_CONFIG_DIR = $gh.gh; HOME = $gh.home; GIT_TERMINAL_PROMPT = '0'; GH_PROMPT_DISABLED = '1'; GH_NO_UPDATE_NOTIFIER = '1' }
$q3 = [ordered]@{ ghAuthStatus = (Invoke-Read $GhExe @('auth', 'status', '--hostname', 'github.com') $ghEnv 60).exit
  gitLsRemote = (Invoke-Read $Git @('ls-remote', "https://github.com/$Repo", 'HEAD') $ghEnv 120).exit
  backgroundStarted = ($inSession0 -and $null -eq $(if ($supervisor) { $supervisor.lastRefusal } else { $null })) }
# Q4: session 0 for both; the real tokens only when elevated (through the registrar's read-only token-facts)
$q4 = [ordered]@{ supervisorSession0 = (@($sup | Where-Object { [int]$_.SessionId -eq 0 }).Count -eq @($sup).Count -and @($sup).Count -gt 0); companionSession0 = $inSession0; tokens = 'run-elevated-to-read' }
$registrar = Join-Path $Root ('bin\' + $CompanionRegistrarExe)
if ($elevated -and (Test-Path -LiteralPath $registrar -PathType Leaf)) {
  $q4.tokens = @(foreach ($p in @($sup) + @($kids)) { try { (& $registrar token-facts ([int]$p.ProcessId) | Out-String) | ConvertFrom-Json } catch { $null } })
}
# The task as it is (read-only; the Owner may read it)
$task = Get-ScheduledTask -TaskPath ('\' + $CompanionTaskFolder + '\') -TaskName $CompanionTaskName -ErrorAction SilentlyContinue
$taskView = if ($task) { [ordered]@{ logonType = [string]$task.Principal.LogonType; runLevel = [string]$task.Principal.RunLevel; action = [string]@($task.Actions)[0].Execute
    lastTaskResult = $(try { '0x' + ('{0:X8}' -f ([int64](Get-ScheduledTaskInfo -InputObject $task).LastTaskResult -band 0xFFFFFFFFL)) } catch { $null }) } } else { $null }
[ordered]@{ contract = 'whimwren.independent-ci.companion-headless-probe/1'; at = [DateTimeOffset]::UtcNow.ToString('o'); distribution = $Distribution; wslClient = $WslClient; here = $here; task = $taskView
  q1 = $q1; q2 = $q2; q3 = $q3; q4 = $q4; background = $background; writesAnything = 'nothing-of-its-own (gh may keep its own state files)' } | ConvertTo-Json -Depth 6
