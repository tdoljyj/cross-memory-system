<#
.SYNOPSIS
  Owner uninstall of the resident executor (DRAFT). Keeps every piece of evidence.

.DESCRIPTION
  Run the INSTALLED copy. Dry run by default (prints the plan). -Apply (elevated Owner, UAC) needs:
    * no open batch in the ledger (guaranteed by the rule on a node off duty, DESIGN section 72), the runner service Stopped/Manual on its original binary, and no
      executor process alive (the instance lock's holder pid is checked: stopping the service never
      kills the executor, so SCM "STOPPED" alone proves nothing);
    * -ExpectedPlanSha256 equal to the plan computed now.
  Steps: stop both services (the resident exits between batches), delete them and the companion task
  (configuration objects, not evidence), stop the companion's node process (its task runs it under
  conhost --headless, and ending the task does not end node), confirm the runner service is byte-for-byte what install
  recorded (it was never modified), then rename the whole resident directory to
  resident-uninstalled-<UTC>-<hex>. Ledger, receipts, archives, inbox history, owner requests and
  install records all stay, byte for byte. The Linux half is linux/uninstall-resident-linux.sh.
  The upgrade channel (018da927): WhimwrenCIUpgrader (and the old CluedCIUpgrader) is stopped first (its host ends the upgrader at a
  step boundary, at most 60 s) and deleted with the other two; an upgrade that is RUNNING or ROLLING_BACK (upgrade\status.json)
  refuses the uninstall. Its journal, upgrade-ordinals, archive and token stay inside the renamed directory.
  M5 (ADR 0022 section 4.4): the companion task's running instance is stopped first (the supervisor, and with its job object the
  companion), then both tasks are deleted (\Whimwren\WhimwrenCIResidentCompanion and \Whimwren\WhimwrenCIResidentNotifier; the old
  \Clued\CluedCIResidentCompanion and \Clued\CluedCIResidentNotifier too); the password the Task Scheduler stored for the companion task
  is deleted with it. K3: the SYSTEM start task \Whimwren\WhimwrenCIResidentCompanionStart (and the old \Clued\ name), when there is one,
  is deleted before all of them.
#>
[CmdletBinding()]
param([switch]$Apply, [ValidatePattern('^[0-9a-f]{64}$')][string]$ExpectedPlanSha256)
# M5-b (ADR 0023) review r2 n7: the stage of an unfinished move of the resident distribution, or $null (no move, qualified, restored);
# 'unreadable' when the record cannot be read.
function Get-CompanionWslUnfinished([string]$root) {
  $f = Join-Path $root 'install\companion-wsl.json'
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return $null }
  $r = try { Get-Content -LiteralPath $f -Raw | ConvertFrom-Json } catch { $null }
  if ($null -eq $r -or -not ($r.PSObject.Properties.Name -ccontains 'stage')) { return 'unreadable' }
  if (@('qualified', 'restored') -ccontains [string]$r.stage) { return $null }
  [string]$r.stage
}
# B7-4b (PLAN-489152fa-B7-4b section 3.1): the node's machine names are written once, as the Whimwren name; the brand of
# the object is read from where it lives and the old name is derived from it. One copy per script, held identical by
# work/independent-ci-resident-v1/test/whimwren-node-rename.test.mjs.
function NodeName([string]$name, [string]$brand) {
  if ($brand -ceq 'whimwren') { return $name }
  $map = @(('WHIMWREN', 'CLUED'), ('Whimwren', 'Clued'), ('whimwren', 'clued'))
  foreach ($pair in $map) { $name = $name.Replace($pair[0], $pair[1]) }
  return $name
}
# N2/N10 (section 3.3): the runner slot supervisor is paired with its brand, once per brand: its own helper exe gives the
# old runner service back (one --old-service and at most one --old-service-restore per service), and the machine-wide
# deny-write entries are removed once for the whole uninstall. Only the one slot root the helper accepts is passed.
function Invoke-RunnerSlotCleanup([string]$Root, [string]$Sc, [string[]]$Brands) {
  $slotsRoot = 'C:\whimwren-ci\slots'
  $present = @(foreach ($b in @($Brands)) { $e = Join-Path $Root ('bin\' + (NodeName 'WhimwrenRunnerSlots.exe' $b)); if (Test-Path -LiteralPath $e) { $e } })
  $used = @()
  foreach ($b in @($Brands)) {
    $name = NodeName 'WhimwrenRunnerSlots' $b
    if ((& $Sc query $name | Out-String) -notmatch 'SERVICE_NAME') { continue }
    & $Sc stop $name | Out-Null
    $deadline = (Get-Date).AddSeconds(120)
    while ((& $Sc queryex $name | Out-String) -notmatch 'STATE\s*:\s*1\s') { if ((Get-Date) -gt $deadline) { throw 'RUNNER_SLOTS_STILL_RUNNING_NOTHING_REMOVED' }; Start-Sleep -Seconds 2 }
    $exe = Join-Path $Root ('bin\' + (NodeName 'WhimwrenRunnerSlots.exe' $b))
    if (-not (Test-Path -LiteralPath $exe)) { $exe = if (@($present).Count -gt 0) { [string]$present[0] } else { $null } }
    if ($null -ne $exe) {
      $old = (& $exe --old-service $slotsRoot | Out-String) | ConvertFrom-Json
      if ($LASTEXITCODE -ne 0 -or -not $old.ok) { throw ('RUNNER_SLOT_OLD_SERVICE_UNREAD:' + $old.code) }
      if ($old.service -and $old.disabledBySupervisor) {
        $back = (ConvertTo-Json -Compress -InputObject ([ordered]@{ service = [string]$old.service }) | & $exe --old-service-restore $slotsRoot | Out-String) | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0 -or -not $back.ok) { throw ('RUNNER_SLOT_OLD_SERVICE_NOT_RESTORED:' + $back.code) }
      }
      if (@($used) -cnotcontains $exe) { $used += $exe }
    }
    & $Sc delete $name | Out-Null
  }
  if (@($used).Count -gt 0 -and @($present).Count -gt 0) {
    $deny = (& ([string]$present[0]) --deny-machine-writes remove | Out-String)
    if ($LASTEXITCODE -ne 0) { throw ('RUNNER_SLOT_DENY_WRITES_NOT_REMOVED:' + $deny.Trim()) }
  }
}
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$env:PSModulePath = 'C:\Windows\System32\WindowsPowerShell\v1.0\Modules'   # no user module directory (review M1)
Import-Module 'C:\Windows\System32\WindowsPowerShell\v1.0\Modules\ScheduledTasks\ScheduledTasks.psd1'
# B7 (task 6e111142): the node identities were renamed Clued -> Whimwren (services, scheduled tasks, firewall rule,
# install directory, runner slot helper, the resident's own WSL distro). A host installed before the
# rename still carries the Clued names, so this uninstall enumerates BOTH name lists and removes every item of either;
# a new install writes only the Whimwren names. Evidence stays as it always did.
# Only what the resident itself installed is removed. The host's GitHub runner stays untouched (DESIGN section 927): its
# hook folder (C:\ProgramData\Clued/WhimwrenRunnerHook, scripts/runner/install-hook-loader.mjs), its local accounts
# (whimwren-runner) and the shared runner distro (WhimwrenCI-Linux) are never deleted, moved or unregistered here.
$CiRoot = 'C:\ProgramData\WhimwrenIndependentCI'
$LegacyCiRoot = 'C:\ProgramData\CluedIndependentCI'
$Root = Join-Path $(if (Test-Path -LiteralPath (Join-Path $CiRoot 'resident') -PathType Container) { $CiRoot } else { $LegacyCiRoot }) 'resident'
# B7-4b: the brands a host may carry side by side (an old install, a new install, both during a transition). Every name
# below is written once, as the Whimwren name, and derived for each brand through NodeName.
$Brands = @('whimwren', 'clued')
$ServiceNames = @(foreach ($b in $Brands) { foreach ($n in @('WhimwrenCIResident', 'WhimwrenCISwapBroker', 'WhimwrenCIUpgrader', 'WhimwrenRunnerSlots')) { NodeName $n $b } })
$TaskFolders = @(foreach ($b in $Brands) { '\' + (NodeName 'Whimwren' $b) + '\' })
$TaskNames = @(foreach ($b in $Brands) { foreach ($n in @('WhimwrenCIResidentCompanionStart', 'WhimwrenCIResidentCompanion', 'WhimwrenCIResidentCompanionFallback', 'WhimwrenCIResidentNotifier', 'WhimwrenCIFleetReinstall')) { NodeName $n $b } })
$FirewallRuleNames = @(foreach ($b in $Brands) { NodeName 'WhimwrenCIResident-BlockOutbound' $b })
# The resident's OWN WSL distro only (scripts/ci/self-hosted/node-profiles.json resident_distro = CluedResident-Linux, plus its
# new name). The shared Windows-node runner distro WhimwrenCI-Linux belongs to the host's GitHub runner and is never unregistered.
$WslDistros = @('WhimwrenResident-Linux', 'CluedResident-Linux')
if (-not ([IO.Path]::GetFullPath($PSCommandPath)).StartsWith((Join-Path $Root 'resident\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'RUN_THE_INSTALLED_COPY' }
$Sc = 'C:\Windows\System32\sc.exe'
# This node's runner service: the installed record's node profile (record\acceptance.json `node`, admin-only, validated by
# the install; design section 9 C1), held to its fixed shape before it reaches sc.exe.
$Runner = [string](([IO.File]::ReadAllText((Join-Path $Root 'record\acceptance.json'), (New-Object Text.UTF8Encoding($false, $true))) | ConvertFrom-Json).node.runnerService)
if ($Runner -cnotmatch '^actions\.runner\.tdoljyj-cross-memory-system\.(?:clued|whimwren)-ci-[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?\z') { throw 'INSTALLED_NODE_PROFILE_REFUSED' }
function Sha256Text([string]$t) { $s = [Security.Cryptography.SHA256]::Create(); try { ([BitConverter]::ToString($s.ComputeHash([Text.Encoding]::UTF8.GetBytes($t)))).Replace('-', '').ToLowerInvariant() } finally { $s.Dispose() } }
# The upgrade op the upgrader reports (upgrade\status.json, A5): only RUNNING and ROLLING_BACK have side effects in flight.
function Get-UpgradeOpState {
  $f = Join-Path $Root 'upgrade\status.json'
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return $null }
  try {
    $s = Get-Content -LiteralPath $f -Raw | ConvertFrom-Json
    $op = if (@($s.PSObject.Properties.Name) -ccontains 'op') { $s.op } else { $null }
    if ($null -eq $op) { return $null }
    if (@($op.PSObject.Properties.Name) -ccontains 'state') { return [string]$op.state } else { return 'unreadable' }
  } catch { return 'unreadable' }
}
function ExecutorAlive {
  $h = Join-Path $Root 'state\executor.lock\holder.json'
  if (-not (Test-Path -LiteralPath $h)) { return $false }
  $holderPid = (Get-Content -LiteralPath $h -Raw | ConvertFrom-Json).pid
  return [bool](Get-Process -Id $holderPid -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq 'node' })
}

$open = @(Get-ChildItem -LiteralPath (Join-Path $Root 'state\ledger') -Directory | Where-Object { -not (Test-Path -LiteralPath (Join-Path $_.FullName '90-terminal.json')) })
# sc.exe sdshow also prints the SACL ("S:...") when the caller may read it (elevated) and not otherwise;
# every service-descriptor comparison uses the DACL section alone, so both views agree.
function Get-DaclPart([string]$sd) { $t = ([string]$sd).Trim(); $i = $t.IndexOf('D:'); if ($i -lt 0) { return $t }; $t = $t.Substring($i); $j = $t.IndexOf('S:'); if ($j -ge 0) { $t = $t.Substring(0, $j) }; $t }
$installed = Get-Content -LiteralPath (Join-Path $Root 'install\install-receipt.json') -Raw | ConvertFrom-Json
$qc = & $Sc qc $Runner | Out-String
$plan = [ordered]@{
  contract = 'whimwren.independent-ci.resident-uninstall-plan/3'   # /3 (018da927): the upgrader
  openBatches = $open.Count
  upgraderService = [bool](@($ServiceNames | Where-Object { $_ -like '*Upgrader' } | ForEach-Object { Get-Service -Name $_ -ErrorAction SilentlyContinue } | Where-Object { $_ }).Count)
  upgradeOpState = (Get-UpgradeOpState)
  executorAlive = (ExecutorAlive)
  runnerOriginalStopped = ($qc -match 'C:\\ProgramData\\(?:Clued|Whimwren)Control\\runner\\bin\\RunnerService\.exe') -and ((& $Sc queryex $Runner | Out-String) -match 'STATE\s*:\s*1\s')
  runnerSddlUnchanged = ((Get-DaclPart (& $Sc sdshow $Runner | Out-String)) -ceq $installed.runnerSddlUnchanged)
  renameTo = 'resident-uninstalled-<UTC>-<hex>'
  wslDistros = $WslDistros
  deletesEvidence = $false
}
$sha = Sha256Text ($plan | ConvertTo-Json -Depth 6)
if (-not $Apply) { [ordered]@{ status = 'DRY_RUN_PLAN_ONLY_NOTHING_WRITTEN'; planSha256 = $sha; plan = $plan } | ConvertTo-Json -Depth 8; exit 0 }

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'ELEVATED_OWNER_TOKEN_REQUIRED' }
if ($ExpectedPlanSha256 -cne $sha) { throw 'PLAN_CHANGED_SINCE_REVIEW' }
# DESIGN section 72 (ADR 0027): kept as the last guard; a node off duty has no open batch by the rule, so there is nothing to re-arm first.
if ($plan.openBatches -ne 0) { throw 'UNINSTALL_REQUIRES_NO_OPEN_BATCH' }
if (-not $plan.runnerOriginalStopped) { throw 'RUNNER_SERVICE_NOT_ORIGINAL_STOPPED' }
if (-not $plan.runnerSddlUnchanged) { throw 'RUNNER_SDDL_CHANGED_OWNER_LOOK' }
if (@('RUNNING', 'ROLLING_BACK', 'unreadable') -ccontains $plan.upgradeOpState) { throw 'UNINSTALL_REQUIRES_NO_RUNNING_UPGRADE' }
# M5-b review r2 n7: the move of the resident distribution keeps its stages in install\companion-wsl.json; the uninstall renames install\
# away with the rest, so it never runs while a move is half done (qualified or restored only), before anything is changed.
$wslUnfinished = Get-CompanionWslUnfinished $Root
if ($null -ne $wslUnfinished) { throw ('COMPANION_WSL_MOVE_UNFINISHED:' + $wslUnfinished) }

# The upgrader first (either name), so nothing starts an upgrade step while the services go: its host asks it to stop at a step
# boundary and ends its job after 60 s (UpgraderServiceHost.cs); every step is journaled and is never repeated blindly.
if ($plan.upgraderService) {
  foreach ($name in @($ServiceNames | Where-Object { $_ -like '*Upgrader' })) {
    if (-not (Get-Service -Name $name -ErrorAction SilentlyContinue)) { continue }
    & $Sc stop $name | Out-Null
    $deadline = (Get-Date).AddSeconds(120)
    while ((& $Sc queryex $name | Out-String) -notmatch 'STATE\s*:\s*1\s') { if ((Get-Date) -gt $deadline) { throw 'UPGRADER_STILL_RUNNING_NOTHING_REMOVED' }; Start-Sleep -Seconds 2 }
  }
}

# The runner slot supervisor (task cbe653ca), either name: stopped first (its job ends the slot's node child and any job runner),
# then the slot's old runner service is given back when the supervisor disabled it. Only the one slot root the helper accepts is
# passed, C:\whimwren-ci\slots: the helper pins its root there (RunnerSlotCore.SlotsRoot) and refuses any other root with
# RUNNER_SLOT_USAGE, which would abort the uninstall on the first call. The three
# deny-write entries for the runner account are removed. The helper binary is probed under both names: a node installed before the
# rename has only bin\CluedRunnerSlots.exe, a node installed after it only bin\WhimwrenRunnerSlots.exe; with both present both are used.
Invoke-RunnerSlotCleanup -Root $Root -Sc $Sc -Brands $Brands
foreach ($name in @($ServiceNames | Where-Object { $_ -like '*Resident' })) { & $Sc stop $name | Out-Null }   # the host writes STOP-REQUESTED; the executor exits between batches
$deadline = (Get-Date).AddMinutes(10)
while (ExecutorAlive) { if ((Get-Date) -gt $deadline) { throw 'EXECUTOR_STILL_RUNNING_NOTHING_REMOVED' }; Start-Sleep -Seconds 2 }
foreach ($name in @($ServiceNames | Where-Object { $_ -like '*SwapBroker' })) { & $Sc stop $name | Out-Null }
foreach ($name in $ServiceNames) {
  if ($name -like '*Upgrader' -and -not $plan.upgraderService) { continue }
  if (Get-Service -Name $name -ErrorAction SilentlyContinue) { & $Sc delete $name | Out-Null }
}
# K3 (task 87d330d0): the SYSTEM start task (\Whimwren\WhimwrenCIResidentCompanionStart, and the old \Clued\ name, RunEx ignoring
# constraints every 15 minutes and on boot; only beside the password definition) goes first, so nothing starts the companion again
# while it is stopped and deleted.
# M5: end the supervisor's instance first (its job object ends the companion), then delete both tasks; the companion task's stored
# password goes with its definition. Both task folders (\Whimwren\ and the old \Clued\) and both name lists are enumerated.
foreach ($folder in $TaskFolders) {
  foreach ($task in $TaskNames) {
    if (-not (Get-ScheduledTask -TaskPath $folder -TaskName $task -ErrorAction SilentlyContinue)) { continue }
    try { Stop-ScheduledTask -TaskPath $folder -TaskName $task -ErrorAction Stop } catch { }
    if ($task -like '*FleetReinstall') { Disable-ScheduledTask -TaskPath $folder -TaskName $task | Out-Null }
    Unregister-ScheduledTask -TaskPath $folder -TaskName $task -Confirm:$false
  }
}
# The uninstall has removed the task definitions. Retire any remaining supervisors of this installation.
# The marker inherits config's DACL and is archived with the old root.
$retireAcl = [Security.AccessControl.FileSecurity]::new()
$retireAcl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
$retire = Join-Path $Root 'config\companion-supervisor-retired'
[IO.FileStream]::new($retire, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::Write,
  [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $retireAcl).Dispose()
# The companion runs as conhost --headless -> node (install-resident.ps1 Get-CompanionAction); ending or
# unregistering its task ends conhost, not node. With both services stopped only the companion can still run
# the installed node copy, so every such process is stopped before the resident directory is renamed. The companion's
# job hosts (bin\WhimwrenCompanionJobHost.exe, DESIGN section 24) end with node's job, but asynchronously: they are waited for too.
Import-Module 'C:\Windows\System32\WindowsPowerShell\v1.0\Modules\CimCmdlets\CimCmdlets.psd1'
$installed = @((Join-Path $Root 'runtime\node.exe'), (Join-Path $Root 'upgrader\runtime\node.exe'))
$procNames = @('node.exe')
foreach ($b in $Brands) { foreach ($n in @('WhimwrenCompanionSupervisor.exe', 'WhimwrenCompanionJobHost.exe', 'WhimwrenRunnerSlots.exe')) { $installed += Join-Path $Root ('bin\' + (NodeName $n $b)); $procNames += NodeName $n $b } }
$procFilter = @(foreach ($n in $procNames) { "Name='" + $n + "'" }) -join ' OR '
$until = (Get-Date).AddSeconds(30)
do {
  $left = @(Get-CimInstance -ClassName Win32_Process -Filter $procFilter | Where-Object { $p = [string]$_.ExecutablePath; @($installed | Where-Object { [string]::Equals($p, $_, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0 })
  foreach ($p in $left) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($left.Count) { Start-Sleep -Milliseconds 500 }
} while ($left.Count -and (Get-Date) -lt $until)
if ($left.Count) { throw 'COMPANION_STILL_RUNNING_RESIDENT_NOT_RENAMED' }
# The resident's outbound block (review MINOR-5) is configuration of the deleted service, not evidence.
Import-Module 'C:\Windows\System32\WindowsPowerShell\v1.0\Modules\NetSecurity\NetSecurity.psd1'
foreach ($rule in $FirewallRuleNames) { Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule }
# Only what the resident itself installed goes with it. The host's GitHub runner stays untouched (DESIGN section 927): its hook
# folder (C:\ProgramData\WhimwrenRunnerHook / C:\ProgramData\CluedRunnerHook, scripts/runner/install-hook-loader.mjs, holds the
# runner hooks and app.pem), its local accounts (whimwren-runner / clued-runner) and the shared runner distro WhimwrenCI-Linux are
# never removed, moved or unregistered here; install-resident.ps1 never created any of them.
# The resident's own WSL distro (node-profiles.json resident_distro, old and new name; its systemd units and binaries go with
# the distro) is unregistered. wsl.exe prints UTF-16LE through PowerShell 5.1, so the NULs come off every line before the name
# is compared, or the comparison would never match.
foreach ($distro in $WslDistros) {
  $have = @(& wsl.exe --list --quiet 2>$null | ForEach-Object { (([string]$_) -replace "`0", '').Trim() })
  if ($have -ccontains $distro) { & wsl.exe --unregister $distro | Out-Null }
}
$stamp = [DateTimeOffset]::UtcNow.ToString('yyyyMMddTHHmmssZ')
$hex = -join ((1..6) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })
$target = (Split-Path -Parent $Root) + '\resident-uninstalled-' + $stamp + '-' + $hex
[IO.Directory]::Move($Root, $target)
$r = Join-Path $target 'install\uninstall-receipt.json'
$f = [IO.File]::Open($r, 'CreateNew', 'Write', 'None'); try { $b = (New-Object Text.UTF8Encoding($false)).GetBytes(([ordered]@{ contract = 'whimwren.independent-ci.resident-uninstall-receipt/3'; planSha256 = $sha; keptAt = $target; at = [DateTimeOffset]::UtcNow.ToString('o') } | ConvertTo-Json)); $f.Write($b, 0, $b.Length) } finally { $f.Dispose() }
[ordered]@{ status = 'RESIDENT_UNINSTALLED_EVIDENCE_KEPT'; keptAt = $target } | ConvertTo-Json
