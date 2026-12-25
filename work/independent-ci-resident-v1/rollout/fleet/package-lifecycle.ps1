# This file is loaded from the package tree. The destructive phases run under
# the bootstrap's machine mutex and same-operator administrator token.
# The one source of this host's production roots. A test process (either marker, as src/production-root-guard.mjs
# names them) starts from empty roots of its own under its temp directory instead, computed at every load, so a product
# function that reloads this file inside a test never lands on them; Assert-FleetNotProductionUnderTest refuses a root
# set back to one of them (16bedf5a). Without a marker the roots are the production ones, unchanged.
$FleetProductionRoots = [ordered]@{
  ciRoot = 'C:\ProgramData\CluedIndependentCI'
  controlRoot = 'C:\ProgramData\CluedControl'
  journalRoot = 'C:\ProgramData\WhimwrenFleetLifecycle'
  evidenceRoot = 'C:\ProgramData\WhimwrenFleetEvidence'
}
$FleetProductionCiRoot = $FleetProductionRoots.ciRoot
# B7-delta1 (task 489152fa): ciRoot above is still the old CI root only and every directory listed here is enumerated under it; keptRootPattern
# below is a leaf name and says nothing about the parent. Dual acceptance of the new root (kept roots and carry directories under either CI
# root) is left to delta2; no second parent root is listed here yet.
$FleetRootDefaults = $FleetProductionRoots
# B7-4b: the node's brand is read off the CI root, never a switch. The code writes the Whimwren name; the old Clued name
# is derived by NodeName. Until the root switch the CI root is the old one and every name below is today's, byte for byte.
function Get-NodeBrand([string]$Path) {
  if ($Path -and ($Path -match 'WhimwrenIndependentCI|whimwren-independent-ci')) { return 'whimwren' }
  return 'clued'
}
function NodeName([string]$Name, [string]$Brand) {
  if ($Brand -eq 'whimwren') { return $Name }
  return $Name.Replace('Whimwren', 'Clued').Replace('whimwren', 'clued').Replace('WHIMWREN', 'CLUED')
}
if ($env:WHIMWREN_UNDER_TEST -or $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT) {
  $FleetRootDefaults = [ordered]@{}
  @($FleetProductionRoots.Keys) | ForEach-Object {
    $FleetRootDefaults[$_] = Join-Path ([IO.Path]::GetTempPath()) ('whimwren-fleet-roots-' + $PID + '\' + $_)
  }
}
$FleetBrand = Get-NodeBrand ([string]$FleetRootDefaults.ciRoot)
$FleetResources = [ordered]@{
  ciRoot = $FleetRootDefaults.ciRoot
  controlRoot = $FleetRootDefaults.controlRoot
  journalRoot = $FleetRootDefaults.journalRoot
  # Admin-only evidence that outlives the round: the journal root and the stage work directory are both removed when
  # the operation completes, and the copied companion hive must survive the profile rebuild that replaces it.
  evidenceRoot = $FleetRootDefaults.evidenceRoot
  services = @('WhimwrenCIResident', 'WhimwrenCISwapBroker', 'WhimwrenCIUpgrader', 'WhimwrenRunnerSlots' | ForEach-Object { NodeName $_ $FleetBrand })
  runnerPrefix = 'actions.runner.tdoljyj-cross-memory-system.whimwren-ci-'
  taskPath = '\' + (NodeName 'Whimwren' $FleetBrand) + '\'
  tasks = @('WhimwrenCIResidentCompanion', 'WhimwrenCIResidentCompanionStart', 'WhimwrenCIResidentCompanionFallback', 'WhimwrenCIResidentCompanionWslImport', 'WhimwrenCIResidentNotifier', 'WhimwrenCIFleetReinstall' | ForEach-Object { NodeName $_ $FleetBrand })
  firewallRules = @('WhimwrenCIResident-BlockOutbound' | ForEach-Object { NodeName $_ $FleetBrand })
  account = 'whimwren-companion'
  controller = 'whimwren-control'
  machineKeys = @('Whimwren-CI-Node-Identity-v1', 'Whimwren-CI-Node-Encryption-v1')
  distribution = 'WhimwrenResident-Linux'
  distributionDirectories = @('wsl\WhimwrenResident-Linux', 'wsl-first-install\WhimwrenResident-Linux')
  sharedDistribution = 'Ubuntu-24.04'
  ciDirectories = @('resident', 'first-install', 'state', 'formal-spool')
  controlEntries = @('runner', 'runner.first-install-complete')
  keptRootPattern = '^(?:resident-uninstalled-[A-Za-z0-9_-]+|reinstall-(?:carry|linux-out|progress)-[0-9a-f]{32})$'
  admissionAssets = @('secrets\ci-admission.token', 'secrets\ci-admission.connection.json')
  controlKey = 'trusted\controller-checks-app.pem'
  companionLogin = 'AppData\Local\' + (NodeName 'WhimwrenIndependentCI' $FleetBrand) + '\companion-gh\gh\hosts.yml'
  stagedTokens = [ordered]@{
    'resident\secrets\resident-upgrade.token' = 'resident-upgrade.token'
    'resident\secrets\heartbeat\ci-node-heartbeat.token' = 'ci-node-heartbeat.token'
  }
  sharedLinuxUnits = @('whimwren-ci-worker@.service', 'whimwren-ci-archive@.service', 'whimwren-ci-wsprep@.service' | ForEach-Object { NodeName $_ $FleetBrand })
  sharedLinuxDirectories = @('/opt/clued-independent-ci', '/etc/clued-independent-ci', '/var/lib/clued-independent-ci')
}

function Get-FleetServices {
  $runner = $FleetResources.runnerPrefix + [Environment]::MachineName.ToLowerInvariant()
  @(Get-CimInstance Win32_Service -ErrorAction Stop | Where-Object { $_.Name -iin $FleetResources.services -or $_.Name -ieq $runner })
}

function Get-FleetTasks {
  @(Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskPath -ieq $FleetResources.taskPath -and $_.TaskName -iin $FleetResources.tasks })
}

function Test-FleetUpgradeInProgress($answer, [scriptblock]$Now = { [DateTimeOffset]::UtcNow }) {
  $id = [guid]::Empty
  if (-not [guid]::TryParse([string]$answer.op.opId, [ref]$id)) { throw 'FLEET_UPGRADER_OPERATION_REFUSED' }
  $active = @(Get-FleetServices | Where-Object { $_.Name -ieq (NodeName 'WhimwrenCIUpgrader' $FleetBrand) -and ($_.State -ine 'Stopped' -or $_.ProcessId -ne 0) })
  if ($active.Count -eq 0) { return $false }
  $lock = Join-Path $FleetResources.ciRoot 'resident\upgrade\lock\executor.lock'
  $holder = Read-FleetConnectionJson (Join-Path $lock 'holder.json')
  $heartbeat = Read-FleetConnectionJson (Join-Path $lock 'alive.json')
  $pidNumber = Get-Key $holder 'pid'
  $beatAt = Get-Key $heartbeat 'at'
  $nowMs = (& $Now).ToUnixTimeMilliseconds()
  # The frozen upgrader touches the lock between ticks. The pulse ties the
  # holder to a point in the lifetime of the current service child.
  if ($active.Count -eq 1 -and $active[0].ProcessId -gt 0 -and $pidNumber -gt 0 -and
      (Get-Key $holder 'token') -and $holder['token'] -ceq (Get-Key $heartbeat 'token') -and
      $beatAt -is [long] -and $beatAt -le $nowMs) {
    $child = Get-CimInstance Win32_Process -Filter ('ProcessId=' + [int]$pidNumber) -ErrorAction Stop
    if ($child -and $child.ProcessId -eq $pidNumber -and $child.ParentProcessId -eq $active[0].ProcessId -and $child.CreationDate -is [DateTime] -and
        ([DateTimeOffset]$child.CreationDate).ToUnixTimeMilliseconds() -le $beatAt) { return $true }
  }
  # An active SCM service without this proof can still hold a writer.
  throw 'FLEET_UPGRADER_HEARTBEAT_UNKNOWN'
}

# A reinstall replaces whatever in-place operation the upgrader holds (its delist and drain take over, cleanup
# removes resident\upgrade), except one the live upgrader is applying or undoing: RUNNING and ROLLING_BACK have
# side effects in flight (uninstall-resident.ps1, same two states) and are not stopped halfway. A stopped upgrader
# holds nothing in flight, whatever status.json says (stale: the reinstall goes on). status.json is renamed into
# place whole, so an unreadable one is refused unless the upgrader is stopped.
function Assert-FleetNoUpgradeInFlight {
  $file = Join-Path $FleetResources.ciRoot 'resident\upgrade\status.json'
  Assert-FleetLocalPath $file
  $item = Get-FleetPathItem $file
  if ($null -eq $item) { return }
  $op = $null; $state = 'UNREADABLE'
  try {
    $op = Get-Key ((New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($item.FullName))) 'op'
    $state = Get-Key $op 'state'
  } catch { }
  if ($state -cnotin @('RUNNING','ROLLING_BACK','UNREADABLE')) { return }
  if ($state -ceq 'UNREADABLE') { $op = @{ opId = [guid]::Empty.ToString('D') } }
  # The liveness proof refuses with its own code, which names the operation and state like the stop below; a failure
  # that is not one of them (a CIM or lock read error) is an unknown heartbeat, never a bare .NET message.
  $refusal = $null
  try {
    if (Test-FleetUpgradeInProgress @{ op = $op }) { $refusal = 'FLEET_REINSTALL_UPGRADE_IN_PROGRESS' }
  } catch {
    $refusal = [string]$_.Exception.Message
    if ($refusal -cnotin @('FLEET_UPGRADER_HEARTBEAT_UNKNOWN', 'FLEET_UPGRADER_OPERATION_REFUSED')) {
      $refusal = 'FLEET_UPGRADER_HEARTBEAT_UNKNOWN'
    }
  }
  if ($refusal) { Stop-StageWithCause $refusal ([string]$op.opId + '/' + $state) }
}

function Get-FleetFirewallRules {
  @(Get-NetFirewallRule -PolicyStore PersistentStore -ErrorAction Stop | Where-Object { $_.Name -iin $FleetResources.firewallRules })
}

function Assert-FleetServiceOwnership($service) {
  $root = Join-Path $FleetResources.ciRoot 'resident'
  $image = if ($service.PathName -match '^\s*"([^"]+\.exe)"(?:\s|$)|^\s*([^\s"]+\.exe)(?:\s|$)') {
    if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
  }
  if (-not $image) { throw 'FLEET_SERVICE_IMAGE_REFUSED' }
  Assert-FleetLocalPath $image
  $allowed = $image.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)
  if ($service.Name -ilike ($FleetResources.runnerPrefix + '*')) {
    $allowed = $allowed -or $image -ieq (Join-Path $FleetResources.controlRoot 'runner\bin\RunnerService.exe')
  }
  if (-not $allowed -or [IO.Path]::GetFullPath($image) -ine $image) { throw 'FLEET_SERVICE_IMAGE_REFUSED' }
}

# The kernel's own image path of a process. WMI leaves ExecutablePath empty for a process whose loader never ran
# (created suspended, then orphaned), so the path is read from the process object. $null means it could not be read.
function Get-FleetProcessImage([int]$Id) {
  if (-not ('WhimwrenFleetProcessImage' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class WhimwrenFleetProcessImage {
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int id);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  public static string Read(int id) {
    const uint queryLimitedInformation = 0x1000;
    IntPtr process = OpenProcess(queryLimitedInformation, false, id);
    if (process == IntPtr.Zero) return null;
    try {
      var name = new StringBuilder(32768);
      int size = name.Capacity;
      return QueryFullProcessImageName(process, 0, name, ref size) ? name.ToString(0, size) : null;
    } finally { CloseHandle(process); }
  }
}
'@
  }
  try { [WhimwrenFleetProcessImage]::Read($Id) } catch { $null }
}

# The one judgment of which processes of the product are in the way (task 11c4f590). The probe before the elevation
# (reinstall/tools/file-locks.ps1, through Get-FleetProbeClearance) and the clearance after it (Get-FleetResidualProcesses,
# Assert-FleetWindowsWritersStopped) both call only this pure function. Never decided by name.
# $Processes: rows @{ pid; parent; image; command; created } (image '' when unreadable). $ResidentRoot, $RunnerRoot: directories.
# reason 'image': the real image is under the resident root. 'descendant': it descends from such a process. 'lock': it holds a
# file of the product through Restart Manager ($LockedIds). 'runner-image': the image is under the runner root. 'command-line':
# the command line mentions a root, which proves no ownership: information, never blocks and never ended.
# willEnd: the cleanup ends it (image, descendant, not the cleanup's own chain $SelfIds, not $UnendableIds).
# blocks: it is still in the way. $AfterStop $false (the probe, nothing stopped yet): an image or descendant that is not going to
# end, and a lock holder. $AfterStop $true (after the services were stopped and the ending was tried): every image, descendant,
# lock holder and runner-image still alive. A runner is stopped through its service, so it only blocks after that.
function Get-FleetProcessClearance($Processes, [string]$ResidentRoot, [string]$RunnerRoot, [bool]$AfterStop,
    [int[]]$SelfIds = @(), [int[]]$LockedIds = @(), [int[]]$UnendableIds = @()) {
  $prefix = $ResidentRoot.TrimEnd('\') + '\'
  $runner = $RunnerRoot.TrimEnd('\') + '\'
  $all = @($Processes)
  $byId = @{}
  foreach ($process in $all) { $byId[[int]$process.pid] = $process }
  $self = @{}; foreach ($id in $SelfIds) { $self[[int]$id] = $true }
  $locked = @{}; foreach ($id in $LockedIds) { $locked[[int]$id] = $true }
  $unendable = @{}; foreach ($id in $UnendableIds) { $unendable[[int]$id] = $true }
  $reason = @{}
  foreach ($process in $all) {
    if (([string]$process.image).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $reason[[int]$process.pid] = 'image' }
  }
  do {
    $added = $false
    foreach ($process in $all) {
      $id = [int]$process.pid
      $parent = [int]$process.parent
      if ($id -eq $parent -or $reason.ContainsKey($id) -or -not $reason.ContainsKey($parent)) { continue }
      # A parent id that was reused by a younger process is not a parent.
      if ($process.created -lt $byId[$parent].created) { continue }
      $reason[$id] = 'descendant'
      $added = $true
    }
  } while ($added)
  foreach ($process in $all) {
    $id = [int]$process.pid
    if ($reason.ContainsKey($id)) { continue }
    $command = [string]$process.command
    if ($locked.ContainsKey($id)) { $reason[$id] = 'lock' }
    elseif (([string]$process.image).StartsWith($runner, [StringComparison]::OrdinalIgnoreCase)) { $reason[$id] = 'runner-image' }
    elseif ($command.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
        $command.IndexOf($runner, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $reason[$id] = 'command-line' }
  }
  foreach ($process in $all) {
    $id = [int]$process.pid
    if (-not $reason.ContainsKey($id)) { continue }
    $kind = $reason[$id]
    $willEnd = ($kind -cin @('image', 'descendant')) -and -not $self.ContainsKey($id) -and -not $unendable.ContainsKey($id)
    $blocks = switch ($kind) {
      'command-line' { $false }
      'runner-image' { $AfterStop }
      'lock' { $true }
      default { $AfterStop -or -not $willEnd }
    }
    @{ pid = $id; parent = [int]$process.parent; image = [string]$process.image; command = [string]$process.command
      started = $(if ($process.created) { ([DateTime]$process.created).ToUniversalTime().ToString('o') } else { '' })
      reason = $kind; willEnd = $willEnd; blocks = [bool]$blocks }
  }
}

# Every process the shared clearance classifies, in listing order (task 11c4f590): the snapshot is taken here, after the
# services were stopped and the ending was tried, so every image and descendant that is still alive blocks. 'end' is willEnd:
# only an image or descendant is ever ended, never by name. Process facts that are informational (command-line) are listed
# and never block.
function Get-FleetProcessSnapshot {
  $all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $rows = foreach ($process in $all) {
    $id = [int]$process.ProcessId
    $image = [string]$process.ExecutablePath
    if (-not $image) { $image = Get-FleetProcessImage $id; if (-not $image) { $image = '' } }
    @{ pid = $id; parent = [int]$process.ParentProcessId; image = [string]$image; command = [string]$process.CommandLine; created = $process.CreationDate }
  }
  $byId = @{}
  foreach ($row in @($rows)) { $byId[$row.pid] = $row }
  # The cleanup never ends itself or a process it runs under.
  $self = New-Object Collections.Generic.List[int]
  $seen = @{}
  $at = [int]$PID
  while ($byId.ContainsKey($at) -and -not $seen.ContainsKey($at)) { $seen[$at] = $true; $self.Add($at); $at = [int]$byId[$at].parent }
  @{ rows = @($rows); self = $self.ToArray() }
}

function Get-FleetResidualProcesses {
  $snapshot = Get-FleetProcessSnapshot
  foreach ($row in @(Get-FleetProcessClearance @($snapshot.rows) (Join-Path $FleetResources.ciRoot 'resident') (Join-Path $FleetResources.controlRoot 'runner') $true $snapshot.self)) {
    $row['end'] = $row.willEnd
    $row
  }
}

# Task 11c4f590 PR-2, before anything is stopped: the same shared judgement as after the stop, with nothing stopped yet
# ($AfterStop $false: only what the cleanup can never end, or a lock holder, is in the way). A refusal here has changed nothing.
function Assert-FleetWritersMayBeStopped {
  $snapshot = Get-FleetProcessSnapshot
  $blocking = @(Get-FleetProcessClearance @($snapshot.rows) (Join-Path $FleetResources.ciRoot 'resident') (Join-Path $FleetResources.controlRoot 'runner') $false $snapshot.self |
    Where-Object { $_.blocks })
  if (-not $blocking.Count) { return }
  $failure = [Exception]::new('FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT')
  $failure.Data['FleetResidualWriters'] = @{ services = @(); tasks = @(); processes = $blocking }
  throw $failure
}

# Reports everything that is still in the way at once: services, tasks and processes.
function Assert-FleetWindowsWritersStopped {
  $services = @(Get-FleetServices | Where-Object { $_.State -ine 'Stopped' -or $_.ProcessId -ne 0 })
  $tasks = @(Get-FleetTasks | Where-Object { $_.State -ine 'Disabled' })
  $processes = @(Get-FleetResidualProcesses | Where-Object { $_.blocks })
  if (-not ($services.Count -or $tasks.Count -or $processes.Count)) { return }
  $code = if ($services.Count -or $tasks.Count) { 'FLEET_WINDOWS_WRITERS_NOT_STOPPED' } else { 'FLEET_WINDOWS_PRODUCT_PROCESS_STILL_PRESENT' }
  $failure = [Exception]::new($code)
  $failure.Data['FleetResidualWriters'] = @{
    services = @($services | ForEach-Object { @{ name = [string]$_.Name; state = [string]$_.State; pid = [int]$_.ProcessId } })
    tasks = @($tasks | ForEach-Object { @{ name = [string]$_.TaskName; state = [string]$_.State } })
    processes = $processes }
  throw $failure
}

# A companion supervisor that outlived its service keeps files of the product open. It is ended by its exact image path under
# the product's own root, never by name.
function Test-FleetProcessAlive([int]$Id) { $null -ne (Get-Process -Id $Id -ErrorAction SilentlyContinue) }

# What outlived the stopped services (the executor the service host never kills, a supervisor, a companion that was
# created suspended and orphaned) keeps files of the product open. What cannot be ended here is reported in full by
# Assert-FleetWindowsWritersStopped.
function Stop-FleetResidualProcesses {
  try { [Diagnostics.Process]::EnterDebugMode() } catch { }
  foreach ($process in @(Get-FleetResidualProcesses | Where-Object { $_.end })) {
    # A process that exited between the listing and this call is already stopped and is not a failure.
    try { Stop-Process -Id $process.pid -Force -ErrorAction Stop } catch { }
  }
}

# How long the writers (and, in the profile rebuild, a held swap.vhdx or a loaded hive) are waited for after they were stopped.
$script:FleetWriterWaitSeconds = 120

function Stop-FleetWindowsWriters {
  $services = @(Get-FleetServices)
  foreach ($service in $services) { Assert-FleetServiceOwnership $service }
  foreach ($task in @(Get-FleetTasks)) {
    # The exact task names live in the product's reserved Scheduler folder.
    $wasRunning = $task.State -iin @('Running','Queued')
    Disable-ScheduledTask -InputObject $task -ErrorAction Stop | Out-Null
    if ($wasRunning) { Stop-ScheduledTask -InputObject $task -ErrorAction Stop }
  }
  foreach ($service in $services) {
    Set-Service -Name $service.Name -StartupType Disabled -ErrorAction Stop
    if ($service.State -ine 'Stopped') {
      Stop-Service -Name $service.Name -ErrorAction Stop
    }
  }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  do {
    # Every round ends the product's processes that are still there or appeared since the previous one,
    # instead of letting the 120 second assertion run out.
    Stop-FleetResidualProcesses
    try { Assert-FleetWindowsWritersStopped; return }
    catch {
      if ($clock.Elapsed.TotalSeconds -ge $script:FleetWriterWaitSeconds) { throw }
      Start-Sleep -Seconds 1
    }
  } while ($true)
}

function Assert-FleetFirewallOwnership($rule) {
  $filter = @($rule | Get-NetFirewallServiceFilter -ErrorAction Stop)
  if ($filter.Count -ne 1 -or $filter[0].Service -ine $FleetResources.services[0]) { throw 'FLEET_FIREWALL_OWNERSHIP_REFUSED' }
}

function Remove-FleetWindowsRegistrations {
  Assert-FleetWindowsWritersStopped
  foreach ($task in @(Get-FleetTasks)) { Unregister-ScheduledTask -InputObject $task -Confirm:$false -ErrorAction Stop }
  foreach ($service in @(Get-FleetServices)) {
    Assert-FleetServiceOwnership $service
    Remove-FleetServiceRegistration $service.Name
  }
  foreach ($rule in @(Get-FleetFirewallRules)) {
    Assert-FleetFirewallOwnership $rule
    Disable-NetFirewallRule -InputObject $rule -ErrorAction Stop | Out-Null
    Remove-NetFirewallRule -InputObject $rule -ErrorAction Stop
  }
  if (@(Get-FleetTasks).Count -or @(Get-FleetServices).Count -or @(Get-FleetFirewallRules).Count) { throw 'FLEET_WINDOWS_REGISTRATION_STILL_PRESENT' }
}

function Invoke-NativeChild([string]$exe, [string[]]$arguments, [int]$seconds = 3600, [Text.Encoding]$encoding = ([Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)), [bool]$shareConsole = $false, [byte[]]$stdin = $null) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $exe; $psi.Arguments = (($arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' ')
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.RedirectStandardInput = ($null -ne $stdin); $psi.CreateNoWindow = (-not $shareConsole)
  # The default decodes with the machine's OEM code page: the in-box children a refusal names (sc, reg, icacls, dism, powercfg, secedit)
  # write their output there, and a UTF-8 default turned their Chinese text into replacement characters on a code page 936 machine. A
  # caller whose child writes another code page passes $encoding (node and git write UTF-8; wsl.exe writes UTF-16).
  $psi.StandardOutputEncoding = $encoding; $psi.StandardErrorEncoding = $encoding
  # Windows PowerShell 5.1 (.NET Framework) opens a redirected stdin as a StreamWriter in Console.InputEncoding and writes that
  # encoding's preamble at once: on a UTF-8 console (code page 65001) the child reads a BOM before $stdin (run 44705707829). While the
  # child starts, Console's cached input encoding (what its getter returns) is a UTF-8 without one; .NET Core has no such field and
  # writes no preamble. Our bytes go to the base stream, so the writer's encoding is otherwise unused.
  $cie = if ($psi.RedirectStandardInput) { [Console].GetField('_inputEncoding', [Reflection.BindingFlags]'NonPublic, Static') } else { $null }
  $was = if ($null -ne $cie) { $cie.GetValue($null) } else { $null }
  if ($null -ne $cie) { $cie.SetValue($null, (New-Object Text.UTF8Encoding($false))) }
  try { $p = [Diagnostics.Process]::Start($psi) } finally { if ($null -ne $cie) { $cie.SetValue($null, $was) } }
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  if ($null -ne $stdin) { try { $p.StandardInput.BaseStream.Write($stdin, 0, $stdin.Length); $p.StandardInput.BaseStream.Flush() } finally { $p.StandardInput.Close() } }   # a secret: never a command line
  if (-not $p.WaitForExit($seconds * 1000)) { return [ordered]@{ exit = $null; stdout = ''; stderr = ''; timedOut = $true } }
  $p.WaitForExit()   # the asynchronous reads end with the child
  $tail = { param($t) $t = ([string]$t) -replace "`0", ''; if ($t.Length -gt 1500) { $t.Substring($t.Length - 1500) } else { $t } }
  [ordered]@{ exit = $p.ExitCode; stdout = ([string]$o.Result -replace "`0", ''); stderr = (& $tail $e.Result); timedOut = $false }
}

function Remove-FleetServiceRegistration([string]$name) {
  $child = Invoke-NativeChild 'C:\Windows\System32\sc.exe' @('delete', $name) 120
  if ($child.exit -notin @(0,1060,1072)) { throw 'FLEET_SERVICE_DELETE_FAILED' }
}

function Get-FleetLifecycleMode([string]$action, $facts, $progress) {
  if ($null -ne $progress) { return 'Resume' }
  # The facts are a read, not a given: a caller with a journal to resume never pays for an inventory whose
  # result it discards, so bootstrap passes a scriptblock and it is taken only when this decision needs it.
  if ($facts -is [scriptblock]) { $facts = & $facts }
  if ($action -ceq 'Rollback' -or $action -ceq 'Retire') { return $action }
  if (@($facts.residue).Count) { return 'InspectUpgrade' }
  if ($facts.complete -eq $true) { return 'Fresh' }
  'Probe'
}

function New-FleetProgress($context, [string]$mode) {
  $operation = if ($context['reinstallOperation']) { ([Guid]$context['reinstallOperation']).ToString('N') } else { [guid]::NewGuid().ToString('N') }
  $value = [ordered]@{ contract = 'whimwren.fleet.lifecycle-progress/1'; operationId = $operation; mode = $mode; step = 'intent' }
  foreach ($key in @('machine','operatorSid','archiveSha256','acceptanceSha256','action')) { $value[$key] = $context[$key] }
  foreach ($key in @('debugBaseSha256','debugBaseArchiveSha256','debugGrantId','debugInstallInputsSha256')) {
    if ($context[$key]) { $value[$key] = $context[$key] }
  }
  $value
}

function Get-FleetProgressMaintenanceId($progress) {
  if (-not $progress) { return }
  $id = if ($progress['maintenanceOperationId']) { $progress['maintenanceOperationId'] } else { $progress.operationId }
  ([Guid]$id).ToString('D')
}

# Directory visibility is a routing hint. Only the elevated, locked reader
# can decide whether there is a valid operation for this exact package.
function Test-FleetProgressHint {
  $root = $FleetResources.journalRoot
  @(Get-ChildItem -LiteralPath (Split-Path -Parent $root) -Directory -Force -Filter (Split-Path -Leaf $root) -ErrorAction Stop).Count -eq 1
}

# The low-privilege preview reads the Broker's signed-probe projection. The
# node credential remains protected; elevated status rechecks the observation.
function Get-FleetMaintenancePreview($Context, [scriptblock]$Now) {
  try { $probe = Read-FleetConnectionJson (Join-Path $FleetResources.ciRoot 'resident\broker\renew-ci.json') }
  catch { throw 'FLEET_MAINTENANCE_PREVIEW_UNKNOWN' }
  $target = Get-Key $probe 'fleetTarget'
  $at = [DateTimeOffset]::MinValue
  if (-not [DateTimeOffset]::TryParse([string](Get-Key $probe 'at'), [ref]$at) -or $at -gt (& $Now) -or
      $at.AddMinutes(10) -lt (& $Now) -or (Get-Key $probe 'code') -or
      (Get-Key $target 'archive_sha256') -cne $Context.archiveSha256 -or (Get-Key $target 'grant_id') -cne $Context.grantId -or
      (Get-Key $target 'has_other_healthy') -isnot [bool]) { throw 'FLEET_MAINTENANCE_PREVIEW_UNKNOWN' }
  New-FleetMaintenancePreview $Context $target['has_other_healthy']
}

function New-FleetMaintenancePreview($Context, [bool]$hasPeer) {
  @{
    ok = $true; sealed = $true; archiveSha256 = $Context.archiveSha256; acceptanceSha256 = $Context.acceptanceSha256
    healthyPeers = [int]$hasPeer; previewReceipt = ($Context.grantId + '.' + $Context.acceptanceSha256)
  }
}

function Read-FleetConnectionJson([string]$file) {
  $item = Get-FleetConnectionCarrier $file
  if ($null -ne $item) {
    (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($item.FullName))
  }
}

# Install receipts can include the runner's full ACL and other install evidence.
# Use the fleet reinstall launcher's 1 MiB receipt limit.
function Read-FleetInstallReceipt([string]$file) {
  Assert-FleetLocalPath $file
  $item = Get-FleetPathItem $file
  if ($null -eq $item) { return }
  if ($item.PSIsContainer -or $item.LinkType -or $item.Length -lt 1 -or $item.Length -gt 1MB) { throw 'FLEET_INSTALL_RECEIPT_REFUSED' }
  (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($item.FullName))
}

function Get-FleetCarrierFingerprint([string]$node, [string]$tool, [string]$kind, [string]$file) {
  if ($null -eq (Get-FleetConnectionCarrier $file)) { throw 'FLEET_REQUIRED_CONNECTION_CARRIER_MISSING' }
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $node
  $psi.Arguments = '"' + $tool + '" ' + $kind
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.EnvironmentVariables.Clear()
  $psi.EnvironmentVariables['SystemRoot'] = 'C:\Windows'
  $cie = if ($psi.RedirectStandardInput) { [Console].GetField('_inputEncoding', [Reflection.BindingFlags]'NonPublic, Static') } else { $null }
  $was = if ($null -ne $cie) { $cie.GetValue($null) } else { $null }
  if ($null -ne $cie) { $cie.SetValue($null, (New-Object Text.UTF8Encoding($false))) }
  try { $process = [Diagnostics.Process]::Start($psi) } finally { if ($null -ne $cie) { $cie.SetValue($null, $was) } }
  try {
    $output = $process.StandardOutput.ReadToEndAsync()
    $null = $process.StandardError.ReadToEndAsync()
    $carrier = [IO.File]::Open($file, 'Open', 'Read', 'Read')
    try { $carrier.CopyTo($process.StandardInput.BaseStream) }
    finally { $carrier.Dispose(); $process.StandardInput.Close() }
    if (-not $process.WaitForExit(20000)) { $process.Kill(); throw 'FLEET_CONNECTION_FINGERPRINT_TIMEOUT' }
    if ($process.ExitCode -ne 0) { throw 'FLEET_CONNECTION_FINGERPRINT_REFUSED' }
    $answer = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($output.Result.Trim())
    if ($answer['kind'] -cne $kind -or $answer['fingerprint'] -cnotmatch '^[0-9a-f]{64}$') { throw 'FLEET_CONNECTION_FINGERPRINT_REFUSED' }
    [string]$answer['fingerprint']
  } finally { $process.Dispose() }
}

# The packaged runtime verifier is authoritative for the secret owner allowlist.
# Load only the literal assignment, never the verifier's entry point.
function Get-FleetSecretAdminSids {
  $tokens = $null; $errors = $null
  $verifier = Join-Path $PSScriptRoot '..\..\windows\verify-resident.ps1'
  $ast = [Management.Automation.Language.Parser]::ParseFile($verifier, [ref]$tokens, [ref]$errors)
  $admin = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and
    $n.Parent -is [Management.Automation.Language.NamedBlockAst] -and $n.Left.Extent.Text -ceq '$SecretAdmins' }, $false))
  if ($errors.Count -or $admin.Count -ne 1) { throw 'VERIFY_SECRET_HELPERS_NOT_FOUND' }
  . ([scriptblock]::Create($admin[0].Extent.Text))
  if (-not $SecretAdmins.Count) { throw 'VERIFY_SECRET_HELPERS_NOT_FOUND' }
  $SecretAdmins
}

function Assert-FleetMaintenanceCarrierAcl($acl, [string]$controller) {
  $administrators = @(Get-FleetSecretAdminSids)
  $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
  if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cnotin $administrators -or
      @($rules | Where-Object {
        $_.AccessControlType -ne 'Allow' -or ($_.IdentityReference.Value -cnotin $administrators -and
          ($_.IdentityReference.Value -cne $controller -or ($_.FileSystemRights -band ([Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'))))
      }).Count) { throw 'FLEET_MAINTENANCE_CARRIER_ACL_REFUSED' }
}

# One self read. A connection the server no longer accepts (revoked or expired: 42501 over HTTP 401 or 403) is named
# FLEET_MAINTENANCE_CONNECTION_DEAD and keeps its original code; every other failure passes through unchanged.
function Invoke-FleetMaintenanceSelf($connection) {
  try { Invoke-FleetNodeRpc $connection 'whimwren_ci_connection_self_v1' @{scope=$connection.scope} }
  catch {
    $code = [string]$_.Exception.Message
    if ($code -cnotmatch '\AFLEET_MAINTENANCE_REQUEST_FAILED_HTTP_40[13]_POSTGREST_42501\z') { throw }
    $dead = [Exception]::new('FLEET_MAINTENANCE_CONNECTION_DEAD')
    $dead.Data['FleetOriginalCode'] = $code
    throw $dead
  }
}

# A file of the cloud app in this tree: apps\whimwren-cloud when the tree has it, else apps\clued-cloud (B5, the app's move).
function Get-FleetCloudAppFile([string]$Relative) {
  $root = Join-Path $PSScriptRoot '..\..\..\..\apps'
  $new = Join-Path (Join-Path $root 'whimwren-cloud') $Relative
  if (Test-Path -LiteralPath $new) { return $new }
  Join-Path (Join-Path $root 'clued-cloud') $Relative
}

# What the one-time exchange compiles and runs, all from this package: the broker source and its three Source v2 files, the
# renewal contract, and the installer that defines the one-shot LocalSystem runner.
function Get-FleetConnectionExchangeInputs {
  $v2 = Join-Path $PSScriptRoot '..\..\..\actions-hosted-migration\independent-ci-v1\src\resident-v2\windows'
  [ordered]@{
    broker = Join-Path $PSScriptRoot '..\..\windows\SwapBroker.cs'
    scm = Join-Path $v2 'ResidentScmV2.cs'
    handshake = Join-Path $v2 'ScmPidHandshakeV2.cs'
    profile = Join-Path $v2 'NodeProfileV2.cs'
    contract = Get-FleetCloudAppFile 'worker\ci-connection-renew.contract.json'
    installer = Join-Path $PSScriptRoot '..\..\windows\install-resident.ps1'
  }
}

# The site the request's confirm link belongs to: scheme and host of the renewal contract's own endpoint, as the migration's
# confirm_path expects (/confirm/<request_id>); '' when the contract cannot be read.
function Get-FleetConnectionExchangeSite([string]$contract) {
  try { ([Uri][string](Get-Content -LiteralPath $contract -Raw -ErrorAction Stop | ConvertFrom-Json).endpoint).GetLeftPart([UriPartial]::Authority) } catch { '' }
}

# The wait between two polls of a renewal the Owner has not approved yet: one line, so a test records the interval instead of
# waiting it (the same seam as Wait-FleetNodeRpcRetry).
function Wait-FleetConnectionExchangeRetry([int]$Seconds) { Start-Sleep -Seconds $Seconds }

# The installed CI connection no longer works. Ask the server for its successor once, as LocalSystem, through the broker's own
# renewal transaction (signed by the node identity key, proved by the old token), then wait out the Owner's approval in
# Wait-FleetConnectionExchange. Returns $null when the files may now hold a new connection or when this process may not try (not
# elevated); otherwise the code that stopped it.
function Invoke-FleetConnectionExchange([string]$controller) {
  $elevated = (New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $elevated) { return $null }
  $inputs = Get-FleetConnectionExchangeInputs
  $fw = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\'
  $compiler = $fw + 'csc.exe'
  foreach ($path in @($inputs.Values) + @($compiler)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return 'FLEET_CONNECTION_EXCHANGE_SOURCE_MISSING' }
  }
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($inputs['installer'], [ref]$tokens, [ref]$errors)
  $runner = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $n.Name -ceq 'Invoke-AsSystemOnce' }, $true))
  if ($errors.Count -or $runner.Count -ne 1) { return 'FLEET_CONNECTION_EXCHANGE_SOURCE_MISSING' }
  . ([scriptblock]::Create($runner[0].Extent.Text))
  $dir = Join-Path 'C:\Windows\Temp' ('whimwren-exchange-' + [Guid]::NewGuid().ToString('N'))
  $security = New-Object Security.AccessControl.DirectorySecurity
  $security.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
  [void][IO.Directory]::CreateDirectory($dir, $security)
  try {
    $exe = Join-Path $dir 'SwapBroker.exe'
    $contract = Join-Path $dir 'ci-connection-renew.contract.json'
    Copy-Item -LiteralPath $inputs['contract'] -Destination $contract -ErrorAction Stop
    & $compiler /nologo /noconfig /target:exe /optimize+ ("/out:" + $exe) @("/reference:$($fw)System.dll", "/reference:$($fw)System.Core.dll",
      "/reference:$($fw)System.ServiceProcess.dll", "/reference:$($fw)System.Web.Extensions.dll") $inputs['broker'] $inputs['scm'] $inputs['handshake'] $inputs['profile'] | Out-Null
    if ($LASTEXITCODE -ne 0) { return 'FLEET_CONNECTION_EXCHANGE_COMPILE_FAILED' }
    $site = Get-FleetConnectionExchangeSite $contract
    $ask = { Invoke-AsSystemOnce $exe @('--renew-ci-once', $controller, $contract) }
    return (Wait-FleetConnectionExchange $ask $site)
  } finally { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
}

# Poll for the successor while the Owner's approval is pending: the same request is asked again at the server's own interval
# (pending_retry_seconds), a different request id ends the wait, and an approved one is answered by asking again (the server spends
# the Grant then). The wait is one install progress step named by the request and its confirm link, so DESK reads from the progress
# alone what the install is waiting for and which link the Owner confirms; the same link is printed once with the request it belongs
# to. The judgement is the one the loop had inside Invoke-FleetConnectionExchange; only the progress line and the link were added.
function Wait-FleetConnectionExchange([scriptblock]$Ask, [string]$site) {
  $request = $null; $step = ''
  try {
    do {
      $run = & $Ask
      $code = 'FLEET_CONNECTION_EXCHANGE_UNREADABLE'; $grant = ''; $seconds = 0
      try {
        $answer = [string]$run.stdout | ConvertFrom-Json -ErrorAction Stop
        if ([string]$answer.contract -ceq 'whimwren.independent-ci.reinstall-renew/1') {
          $code = $answer.code; $grant = [string]$answer.grantRequestId; $seconds = [int]$answer.retryAfterSeconds
        }
      } catch { $code = 'FLEET_CONNECTION_EXCHANGE_UNREADABLE' }
      if ($null -eq $code) { return $null }
      if ([string]$code -cne 'RENEW_PENDING_APPROVAL' -or $seconds -lt 1 -or -not $grant -or ($request -and $grant -cne $request)) { return [string]$code }
      if (-not $request) {
        $request = $grant
        $confirm = if ($site) { ' confirm=' + $site + '/confirm/' + $grant } else { '' }
        $step = 'owner-approval-' + $grant + $confirm
        Write-FleetLifecycleProgress 'connect' 'step-start' $step
        Write-Host ('FLEET_CONNECTION_EXCHANGE_PENDING request=' + $grant + ' retry_seconds=' + $seconds + $confirm)
      }
      Wait-FleetConnectionExchangeRetry $seconds
    } while ($true)
  } finally {
    if ($request) { Write-FleetLifecycleProgress 'connect' 'step-end' $step }
  }
}

function Connect-FleetMaintenance($kitRecord, $carriedSite, [string]$nodeExe, [string]$tool) {
  $installed = Read-FleetConnectionJson (Join-Path $FleetResources.ciRoot 'resident\record\installation.json')
  $site = if ($installed) { $installed } else { $carriedSite }
  foreach ($key in @('scope','supabaseUrl','publishableKey')) {
    if (-not (Get-Key $site $key) -or (Get-Key $site $key) -cne (Get-Key $kitRecord $key)) { throw 'FLEET_MAINTENANCE_ENDPOINT_REFUSED' }
  }
  $file = Join-Path $FleetResources.ciRoot $FleetResources.admissionAssets[0]
  if ($null -eq (Get-FleetConnectionCarrier $file)) { throw 'FLEET_REQUIRED_CONNECTION_CARRIER_MISSING' }
  $acl = Get-Acl -LiteralPath $file -ErrorAction Stop
  $controller = (Get-LocalUser -Name $FleetResources.controller -ErrorAction Stop).SID.Value
  Assert-FleetMaintenanceCarrierAcl $acl $controller
  $connection = @{
    scope = $site['scope']; supabaseUrl = $site['supabaseUrl']; publishableKey = $site['publishableKey']
    authHash = Get-FleetCarrierFingerprint $nodeExe $tool 'ci-rpc' $file
  }
  $self = $null
  try { $self = Invoke-FleetMaintenanceSelf $connection }
  catch {
    if ([string]$_.Exception.Message -cne 'FLEET_MAINTENANCE_CONNECTION_DEAD') { throw }
    # Exchange once, read the token file again, ask once more. Still dead: the exchange's code when it has one, else the original.
    $original = [string]$_.Exception.Data['FleetOriginalCode']
    $exchange = Invoke-FleetConnectionExchange $controller
    $connection.authHash = Get-FleetCarrierFingerprint $nodeExe $tool 'ci-rpc' $file
    try { $self = Invoke-FleetMaintenanceSelf $connection }
    catch {
      if ([string]$_.Exception.Message -cne 'FLEET_MAINTENANCE_CONNECTION_DEAD') { throw }
      throw $(if ($exchange) { $exchange } else { $original })
    }
  }
  $registered = Get-Key $self 'node'
  if ((Get-Key $self 'status') -cne 'ok' -or (Get-Key $self 'contract') -cne 'clued.ci.connection-self/1' -or
      $null -eq $registered) { throw 'FLEET_MAINTENANCE_CONNECTION_REFUSED' }
  $connection.nodeId = Get-Key $registered 'node_id'
  $connection.generation = Get-Key $registered 'binding_generation'
  $connection.bindingId = Get-Key $self 'binding_id'
  $connection
}

# The node and its fleet target as the server holds them at this moment: the connection's own self read, then the
# maintenance status for the binding it names. Nothing is taken from the Broker's cached projection; a status without
# the target is refused, not filled in.
function Read-FleetLiveProbe($connection) {
  $self = Invoke-FleetNodeRpc $connection 'whimwren_ci_connection_self_v1' @{scope=$connection.scope}
  $registered = Get-Key $self 'node'
  if ((Get-Key $self 'status') -cne 'ok' -or (Get-Key $self 'contract') -cne 'clued.ci.connection-self/1' -or
      $null -eq $registered) { throw 'FLEET_MAINTENANCE_CONNECTION_REFUSED' }
  $read = @{ action='fleet_maintenance'; command='status'; scope=$connection.scope
    node_id=(Get-Key $registered 'node_id'); binding_generation=(Get-Key $registered 'binding_generation') }
  $reply = Invoke-FleetNodeRpc $connection 'whimwren_work_verify_v1' $read
  # The reply is the serializer's Dictionary[string,object] (Hashtable in tests): its keys are asked with ContainsKey.
  $refused = Get-FleetMaintenanceReplyChecks $reply $read
  if ($refused.Count) { Stop-FleetRefusal 'FLEET_MAINTENANCE_SUBJECT_REFUSED' $refused }
  if (-not $reply.ContainsKey('fleet_target')) { throw 'FLEET_MAINTENANCE_STATUS_INCOMPLETE' }
  @{ nodeId = $read.node_id; bindingId = (Get-Key $self 'binding_id'); bindingGeneration = $read.binding_generation
    expiresAt = (Get-Key $self 'connection_expires_at'); fleetTarget = $reply['fleet_target']
    maintenance = @{ state = (Get-Key $reply 'state'); operationId = (Get-Key $reply 'operation_id'); receiptId = (Get-Key $reply 'receipt_id') } }
}

function Get-FleetPreservedConnection($Context, [string]$carry, [string]$nodeExe, [string]$tool) {
  $root = $FleetResources.ciRoot
  $saved = Read-FleetConnectionJson (Join-Path $carry 'metadata.json')
  $install = Read-FleetConnectionJson (Join-Path $root 'resident\record\installation.json')
  $facts = Read-FleetConnectionJson (Join-Path $root 'first-install\facts.json')
  $record = if ($install) { $install } elseif ($facts) { Get-Key $facts 'nodeRecord' } else { Get-Key $saved 'nodeRecord' }
  if ($null -eq $record) { throw 'FLEET_PRESERVED_CONNECTION_SHAPE_REFUSED' }
  $ciPin = Get-FleetCarrierFingerprint $nodeExe $tool 'ci-token' (Join-Path $root $FleetResources.admissionAssets[0])
  $sidecar = Read-FleetConnectionJson (Join-Path $root $FleetResources.admissionAssets[1])
  if ($sidecar) {
    if ($sidecar['contract'] -cne 'whimwren.independent-ci.ci-connection/1' -or
        $sidecar['bindingId'] -cne $Context.bindingId -or $sidecar['bindingGeneration'] -ne $Context.bindingGeneration -or
        $sidecar['tokenPinSha256'] -cne $ciPin) { throw 'FLEET_PRESERVED_BINDING_REFUSED' }
  } elseif ((Get-Key $record 'ciPrincipalBindingId') -cne $Context.bindingId -or (Get-Key $record 'ciTokenPinSha256') -cne $ciPin) {
    throw 'FLEET_PRESERVED_BINDING_REFUSED'
  }
  $next = [ordered]@{}
  foreach ($key in @('appKeyId','appPublicKeySha256Base64','ciPrincipalQualificationRef','ciPrincipalRoleRef')) {
    $next[$key] = Get-Key $record $key
  }
  $next.ciPrincipalBindingId = $Context.bindingId
  $next.ciTokenPinSha256 = $ciPin
  $receiptFile = Join-Path $root 'resident\install\install-receipt.json'
  $receipt = Read-FleetInstallReceipt $receiptFile
  $upgrade = Get-FleetCarrierFingerprint $nodeExe $tool 'ci-token' (Join-Path $carry 'resident-upgrade.token')
  $previousUpgrade = Get-Key (Get-Key $saved 'upgradeToken') 'fingerprint'
  if ($previousUpgrade -and $upgrade -cne $previousUpgrade) {
    if (-not $Context['recoveryCarrierReceiptSha256'] -or -not $receipt -or
        (Sha256File $receiptFile) -cne $Context.recoveryCarrierReceiptSha256 -or
        (Get-Key (Get-Key $receipt 'upgradeToken') 'fingerprint') -cne $upgrade -or
        (Get-Key (Get-Key $receipt 'upgrader') 'tokenFingerprint') -cne $upgrade) {
      throw 'FLEET_PRESERVED_CARRIER_REFUSED:upgradeToken'
    }
  }
  $hbFile = Join-Path $carry 'ci-node-heartbeat.token'
  $heartbeat = Get-Key $receipt 'heartbeatToken'
  if (-not $heartbeat) { $heartbeat = Get-Key (Get-Key $facts 'credentials') 'heartbeatToken' }
  if (-not $heartbeat) { $heartbeat = Get-Key $saved 'heartbeatToken' }
  if (Get-FleetConnectionCarrier $hbFile) {
    $pin = Get-FleetCarrierFingerprint $nodeExe $tool 'heartbeat-token' $hbFile
    $expected = Get-Key $heartbeat 'fingerprint'
    if ($expected -and $pin -cne $expected) { throw 'FLEET_PRESERVED_CARRIER_REFUSED:heartbeatToken' }
    $heartbeat = @{bindingId=(Get-Key $heartbeat 'bindingId'); fingerprint=$pin}
  } elseif ($heartbeat -and ((Get-Key $heartbeat 'placed') -eq $true -or (Get-Key $heartbeat 'fingerprint'))) {
    throw 'FLEET_REQUIRED_CONNECTION_CARRIER_MISSING'
  } else { $heartbeat = $null }
  $observedWsl = Get-Key $Context 'companionWsl'
  $savedWsl = Get-Key $saved 'companionWsl'
  foreach ($wsl in @($observedWsl, $savedWsl)) {
    if ($null -ne $wsl) {
      $null = Get-FleetCompanionWslDirectory $wsl (Get-Key $wsl 'companionSid') $FleetResources.distribution
    }
  }
  if ($observedWsl -and $savedWsl -and
      ($observedWsl.target -ine $savedWsl.target -or $observedWsl.companionSid -cne $savedWsl.companionSid)) {
    throw 'FLEET_PRESERVED_WSL_TARGET_CHANGED'
  }
  @{nodeRecord=$next; upgradeToken=@{fingerprint=$upgrade}; heartbeatToken=$heartbeat
    companionWsl=$(if ($observedWsl) { $observedWsl } else { $savedWsl })}
}

function Get-FleetNodeRpcFailure($ErrorRecord) {
  $failure = $ErrorRecord.Exception
  while ($failure.InnerException -and $failure -isnot [Net.WebException] -and $failure -isnot [TimeoutException]) {
    $failure = $failure.InnerException
  }
  $status = 0
  $postgrest = $null
  $retryable = $failure -is [TimeoutException] -or $failure -is [IO.IOException] -or $failure -is [Net.Sockets.SocketException]
  $code = 'FLEET_MAINTENANCE_REQUEST_FAILED'
  if ($failure -is [Net.WebException]) {
    $response = $failure.Response
    if ($response -is [Net.HttpWebResponse]) {
      $status = [int]$response.StatusCode
      if ($response.Headers['Proxy-Status'] -match '(?:^|,)\s*PostgREST\s*;\s*error\s*=\s*(?<code>"[A-Z0-9]+"|[A-Z0-9]+)(?=\s*(?:[,;]|$))') {
        $postgrest = $Matches['code'].Trim('"')
      }
      $codePattern = '\A(?:[A-Z0-9]{5}|PGRST[0-9]{3})\z'
      if ($postgrest -cnotmatch $codePattern) {
        try {
          $content = if ($ErrorRecord.ErrorDetails) { $ErrorRecord.ErrorDetails.Message }
          if (-not $content) {
            # Windows PowerShell 5.1 can leave the error body on the response stream.
            $reader = [IO.StreamReader]::new($response.GetResponseStream())
            try { $content = $reader.ReadToEnd() } finally { $reader.Dispose() }
          }
          if ($content) {
            $postgrest = Get-Key ((New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($content)) 'code'
          }
        } catch { $postgrest = $null }
      }
      $response.Close()
      $code += "_HTTP_$status"
      if ($postgrest -isnot [string] -or $postgrest -cnotmatch $codePattern) { $postgrest = $null }
      if ($postgrest) { $code += "_POSTGREST_$postgrest" }
      $retryable = $status -in @(408,429) -or ($status -ge 500 -and $status -lt 600) -or $postgrest -ceq '57014'
    } else {
      $retryable = $failure.Status -in @('Timeout','ConnectFailure','ConnectionClosed','ReceiveFailure','SendFailure',
        'KeepAliveFailure','PipelineFailure','NameResolutionFailure','ProxyNameResolutionFailure')
    }
  }
  @{ code = $code; retryable = $retryable; throttled = ($status -eq 429) }
}

function Wait-FleetNodeRpcRetry([int]$Milliseconds) { Start-Sleep -Milliseconds $Milliseconds }

# Task d9f98014: the one-shot "selfcheck due" marker the resident's self-check lane consumes (src/selfcheck.mjs#SELFCHECK_DUE_FILE,
# same responses directory as selfcheck.json). Written once after the verify_started receipt was read back, so the next self-check
# lands after the server's verify_started_at and the node returns without waiting for the next 10-minute tick. Best effort: a write
# that fails (no resident tree, an ACL refusal) degrades to the regular cadence and never blocks the return gate.
function Write-FleetSelfcheckDue {
  try {
    $dir = Join-Path $FleetResources.ciRoot 'resident\upgrade\mailbox\responses'
    [void][IO.Directory]::CreateDirectory($dir)
    [IO.File]::WriteAllText((Join-Path $dir 'selfcheck-due'), '')
    return $true
  } catch { return $false }
}

function Invoke-FleetNodeRpc($Connection, [ValidateSet('whimwren_ci_connection_self_v1','whimwren_work_verify_v1')][string]$Rpc, $InputData) {
  if ($Connection['supabaseUrl'] -cnotmatch '^https://[a-z0-9]+\.supabase\.co$' -or
      $Connection['publishableKey'] -cnotmatch '^sb_publishable_[A-Za-z0-9_-]+$' -or
      $Connection['authHash'] -cnotmatch '^[0-9a-f]{64}$') { throw 'FLEET_MAINTENANCE_CONNECTION_REFUSED' }
  # The maintenance status can reconcile a pause whose receipt guards replays under the server lock.
  # verify_started uses operation_id to replay its receipt. delist can start a new drain with that same ID.
  $operationId = [Guid]::Empty
  $mayRetry = $Rpc -ceq 'whimwren_ci_connection_self_v1' -or ($InputData['action'] -ceq 'fleet_maintenance' -and
    ($InputData['command'] -ceq 'status' -or ($InputData['command'] -ceq 'verify_started' -and
      [Guid]::TryParseExact($InputData['operation_id'], 'D', [ref]$operationId) -and $operationId -ne [Guid]::Empty)))
  $public = $Connection['publishableKey']
  $body = @{ p_token_hash = $Connection['authHash']; p_input = $InputData } | ConvertTo-Json -Depth 4 -Compress
  $attemptLimit = 3
  for ($attempt = 1; $attempt -le $attemptLimit; $attempt++) {
    try {
      $reply = Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($Connection['supabaseUrl'] + '/rest/v1/rpc/' + $Rpc) -ContentType 'application/json' -Body $body -TimeoutSec 100 -MaximumRedirection 0 -ErrorAction Stop -Headers @{apikey=$public; Authorization=('Bearer ' + $public)}
      break
    } catch {
      $failure = Get-FleetNodeRpcFailure $_
      if (-not $mayRetry -or -not $failure.retryable -or $attempt -eq $attemptLimit) { throw $failure.code }
      $baseMs = if ($failure.throttled) { 1000 } else { 50 }
      $backoffMs = [int]($baseMs * [Math]::Pow(2, $attempt - 1))
      Wait-FleetNodeRpcRetry (Get-Random -Minimum 0 -Maximum ($backoffMs + 1))
    }
  }
  try { (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($reply.Content) }
  catch { throw 'FLEET_MAINTENANCE_REPLY_REFUSED' }
}

function Invoke-FleetMaintenance([ValidateSet('preview','before-remove','before-return')][string]$Phase, $Context,
    [scriptblock]$Send, [scriptblock]$Wait = { Start-Sleep -Seconds 5 }, [scriptblock]$Now = { [DateTimeOffset]::UtcNow }) {
  try {
    if ($Context['action'] -cne 'Install') { throw 'FLEET_MAINTENANCE_ACTION_REFUSED' }
    if ($null -eq $Send -and $Phase -ceq 'preview' -and -not $Context['nodeConnection']) {
      return Get-FleetMaintenancePreview $Context $Now
    }
    $uuid = $FleetUuidPattern
    $node = $Context['nodeConnection']
    if ($null -eq $node -or $node['nodeId'] -cnotmatch $uuid -or $node['bindingId'] -cnotmatch $uuid -or
        ($node['generation'] -isnot [int] -and $node['generation'] -isnot [long]) -or
        $node['generation'] -lt 1 -or $Context['grantId'] -cnotmatch $uuid) { throw 'FLEET_MAINTENANCE_CONNECTION_REFUSED' }
    if (($Context['bindingId'] -and $Context['bindingId'] -cne $node['bindingId']) -or
        ($Context['bindingGeneration'] -and $Context['bindingGeneration'] -ne $node['generation'])) { throw 'FLEET_MAINTENANCE_BINDING_REFUSED' }
    if ($null -eq $Send) { $Send = { param($inputData) Invoke-FleetNodeRpc $node 'whimwren_work_verify_v1' $inputData } }
    $read = @{ action='fleet_maintenance'; command='status'; scope=$node['scope']; node_id=$node['nodeId']; binding_generation=$node['generation'] }
    $requested = & $Now
    $status = & $Send $read
    Assert-FleetMaintenanceStatus $status $read $Context.grantId
    if ($Phase -ceq 'preview') {
      $resume = $Context['reinstallResume'] -eq $true -and $status['operation_id'] -ceq $Context['reinstallOperation'] -and
        $status['state'] -cin @('delisted','verifying')
      if ($Context['reinstallOperation'] -and -not $resume -and
          ($status['reinstall_eligible'] -isnot [bool] -or -not $status['reinstall_eligible'])) {
        throw 'FLEET_MAINTENANCE_BLOCKED'
      }
      return New-FleetMaintenancePreview $Context $status['has_other_healthy']
    }
    if ($Context['ownerUac'] -ne $true) { throw 'FLEET_MAINTENANCE_UAC_REQUIRED' }
    $operation = ([Guid]$(if ($Context['maintenanceOperationId']) { $Context['maintenanceOperationId'] } else { $Context.operationId })).ToString('D')
    $write = $read.Clone()
    $write.grant_id = $Context.grantId
    $write.operation_id = $operation
    $reuseDrain = $false
    if ($Phase -ceq 'before-remove') {
      $write.command = 'delist'
      $write.method = 'reinstall'
      $debug = $Context['debugBaseSha256']
      $hasPeer = $status['has_other_healthy']
      $consent = $Context['zeroNodeConsent'] -eq $true
      # The server checks peer health again under its lock. An explicit debug
      # round consent covers a peer disappearing between status and delist.
      if ($consent -and ($debug -or -not $hasPeer)) { $write.sole_node_agreed = $true }
      $progress = $Context['drainProgress']
      $freshIntent = Get-Key $progress 'freshDrainIntent'
      $lastDrain = Get-Key $progress 'drainReceiptId'
      $same = $status['operation_id'] -ceq $operation
      $previousOperation = Get-Key $progress 'previousOperationId'
      $previousReceipt = Get-Key $progress 'previousDrainReceiptId'
      if ($previousOperation -and ((-not $same -and ($status['operation_id'] -cne $previousOperation -or
            $status['receipt_id'] -cne $previousReceipt -or $status['state'] -cne 'delisted')) -or
          ($same -and $status['receipt_id'] -ceq $previousReceipt))) { throw 'FLEET_STALE_REINSTALL_DRAIN_CHANGED' }
      $needsConsent = -not $hasPeer -and -not $consent
      if ($needsConsent -and -not ($debug -and $same -and $status['state'] -cin @('delisted','draining'))) {
        throw 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT'
      }
      if (($freshIntent -or $lastDrain) -and -not $same) {
        Stop-FleetRefusal 'FLEET_MAINTENANCE_SUBJECT_REFUSED' @(New-FleetRefusalCheck 'FLEET_MAINTENANCE_OPERATION_CHANGED' 'operation_id' $status['operation_id'] $operation)
      }
      if ($same) {
        $receipt = $status['receipt_id']
        if ($receipt -cnotmatch $uuid) { Stop-FleetRefusal 'FLEET_MAINTENANCE_SUBJECT_REFUSED' @(New-FleetRefusalCheck 'FLEET_MAINTENANCE_RECEIPT_MISSING' 'receipt_id' $receipt 'uuid') }
        $state = $status['state']
        if ($state -ceq 'returned') { throw 'FLEET_MAINTENANCE_OPERATION_ALREADY_RETURNED' }
        $activeDrain = $state -cin @('delisted','draining')
        $reuseDrain = $activeDrain
        if ($freshIntent) {
          $prior = Get-Key $freshIntent 'afterReceiptId'
          $since = [DateTimeOffset]::MinValue
          if (-not $Context['requireFreshDrain'] -or $prior -cnotmatch $uuid -or
              -not [DateTimeOffset]::TryParse([string](Get-Key $freshIntent 'requestedAt'), [ref]$since) -or $since -gt $requested) {
            throw 'FLEET_MAINTENANCE_STALE_DRAIN'
          }
          if ($receipt -cne $prior -or ($activeDrain -and $status['install_ready'])) {
            if (-not $activeDrain) { throw 'FLEET_MAINTENANCE_NOT_SAFE_TO_REMOVE' }
            $requested = $since
          } else { $reuseDrain = $false }
        } elseif ($Context['requireFreshDrain']) {
          # The server can report delisted with a verification receipt and install_ready=false.
          # An unchanged drain receipt means the existing round can still become ready.
          if ($state -ceq 'delisted' -and -not $status['install_ready'] -and $receipt -cne $lastDrain) { $reuseDrain = $false }
        }
        if (-not $reuseDrain) {
          if (-not $Context['requireFreshDrain'] -or $Context['mode'] -cne 'Reinstall' -or -not $progress -or
              $state -cnotin @('delisted','verifying')) { throw 'FLEET_MAINTENANCE_NOT_SAFE_TO_REMOVE' }
          if ($needsConsent) { throw 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT' }
          $requested = & $Now
          $progress['requireFreshDrain'] = $true
          $progress['freshDrainIntent'] = @{ afterReceiptId=$receipt; requestedAt=$requested.ToString('o') }
          Write-FleetProgress $Context['drainJournal'] $progress
        }
      }
    } else {
      if (-not $Context['installed']) { throw 'FLEET_INSTALL_POSTCONDITION_UNAVAILABLE' }
      # A previous invocation may have ended after the server committed return.
      # Its live receipt is enough to finish the journal without another write.
      if ($status['operation_id'] -ceq $operation -and $status['state'] -ceq 'returned' -and -not $status['install_ready']) {
        if ($status['receipt_id'] -cnotmatch $uuid) {
          Stop-FleetRefusal 'FLEET_MAINTENANCE_SUBJECT_REFUSED' @(New-FleetRefusalCheck 'FLEET_MAINTENANCE_RECEIPT_MISSING' 'receipt_id' $status['receipt_id'] 'uuid')
        }
        return @{ok=$true; sealed=$true; restored=$true; archiveSha256=$Context.archiveSha256; acceptanceSha256=$Context.acceptanceSha256
          operationId=$Context.operationId; returnReceiptId=$status['receipt_id']}
      }
      $write.command = 'verify_started'
    }
    # The drain wait stays bounded at 45 minutes. The return wait has no local 45-minute deadline: the server only alerts at
    # verify_started_at + 45 minutes and still returns the node. This call waits up to 120 minutes (the intake pause's own 2 h)
    # for a server terminal, then answers pending, never failed, so the same command resumes at this step.
    $deadline = (& $Now).AddMinutes($(if ($Phase -ceq 'before-return') { 120 } else { 45 }))
    if (-not $reuseDrain) {
      $response = & $Send $write
      Assert-FleetMaintenanceStatus $response $read $Context.grantId $operation
      # Task d9f98014: after verify_started's receipt was read back, arm the resident's one-shot selfcheck so the returning
      # node's fresh evidence lands within one lane tick instead of the next 10-minute selfcheck cycle. Never blocks the gate.
      if ($Phase -ceq 'before-return') { $null = Write-FleetSelfcheckDue }
    }
    do {
      # The write receipt alone can be an idempotent replay. Only the current
      # status for this very operation can authorize cleanup or return.
      $status = & $Send $read
      Assert-FleetMaintenanceStatus $status $read $Context.grantId $operation
      if ($Phase -ceq 'before-remove') {
        if ($status['state'] -cnotin @('delisted','draining')) { throw 'FLEET_MAINTENANCE_NOT_SAFE_TO_REMOVE' }
        if ($previousOperation -and $status['receipt_id'] -ceq $previousReceipt) { throw 'FLEET_STALE_REINSTALL_DRAIN_CHANGED' }
        if ($status['state'] -ceq 'delisted' -and $status['install_ready']) {
          if ($Context['requireFreshDrain']) {
            $confirmed = [DateTimeOffset]::MinValue
            if (-not [DateTimeOffset]::TryParse([string](Get-Key $status 'drain_confirmed_at'), [ref]$confirmed) -or
                $confirmed -lt $requested -or $confirmed -gt (& $Now)) {
              throw 'FLEET_MAINTENANCE_STALE_DRAIN'
            }
          }
          if ($progress) {
            $progress['drainReceiptId'] = $status['receipt_id']
            [void]$progress.Remove('freshDrainIntent')
            Write-FleetProgress $Context['drainJournal'] $progress
          }
          return @{
            ok=$true; sealed=$true; archiveSha256=$Context.archiveSha256; acceptanceSha256=$Context.acceptanceSha256
            operationId=$Context.operationId; bindingId=$node['bindingId']; bindingGeneration=$node['generation']
            ownerUac=$true; drained=$true; hasDuty=$false; freshDrain=($Context['requireFreshDrain'] -eq $true)
          }
        }
      } else {
        if ($status['state'] -ceq 'returned' -and -not $status['install_ready']) {
          return @{ok=$true; sealed=$true; restored=$true; archiveSha256=$Context.archiveSha256; acceptanceSha256=$Context.acceptanceSha256
            operationId=$Context.operationId; returnReceiptId=$status['receipt_id']}
        }
        # The server's verify_started_at + 45 minutes only raises an alert; it still returns the node later.
        if ($status['state'] -cnotin @('delisted','verifying')) { throw 'FLEET_MAINTENANCE_NOT_RESTORED' }
      }
      if ((& $Now) -ge $deadline) { break }
      & $Wait
    } while ($true)
    if ($Phase -ceq 'before-remove') { throw 'FLEET_MAINTENANCE_DRAIN_TIMEOUT' }
    Stop-FleetRefusal 'FLEET_MAINTENANCE_VERIFY_PENDING' @(
      New-FleetRefusalCheck 'FLEET_MAINTENANCE_EVIDENCE_TIME' 'verify_started_at' $status['verify_started_at'] $null
      New-FleetRefusalCheck 'FLEET_MAINTENANCE_EVIDENCE_TIME' 'verify_alerted_at' $status['verify_alerted_at'] $null
      New-FleetRefusalCheck 'FLEET_MAINTENANCE_EVIDENCE_TIME' 'last_read_at' (& $Now).ToString('o') $null
      New-FleetRefusalCheck 'FLEET_MAINTENANCE_EVIDENCE_STATE' 'state' $status['state'] 'returned')
  } catch {
    $code = [string]$_.Exception.Message
    if ($code -cnotmatch '^FLEET_[A-Z0-9_]{1,90}$') { $code = 'FLEET_MAINTENANCE_REPLY_REFUSED' }
    $answer = @{ ok = $false; code = $code }
    $rows = $_.Exception.Data['FleetRefusalChecks']
    if ($rows) { $answer.checks = @($rows) }
    $answer
  }
}

# A refused maintenance reply or gate keeps one top-level code; every check that did not hold rides on the exception
# (Data 'FleetRefusalChecks'), one row per field, so a reply from another Grant does not read like one from another node.
$FleetUuidPattern = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
function ConvertTo-FleetRefusalValue($value) {
  if ($null -eq $value -or $value -is [string] -or $value -is [ValueType]) { return $value }
  '<' + $value.GetType().Name + '>'
}
function New-FleetRefusalCheck([string]$Code, [string]$Field, $Actual, $Expected) {
  [ordered]@{ code = $Code; field = $Field; actual = (ConvertTo-FleetRefusalValue $Actual); expected = (ConvertTo-FleetRefusalValue $Expected) }
}
# $StageCode: the stage failure code when the message is not it; $Lines: refusal lines of the caller's own (the cleanup preflight's).
function Stop-FleetRefusal([string]$Code, $Checks, [string]$StageCode, [string[]]$Lines) {
  $exception = [InvalidOperationException]::new($Code)
  if ($StageCode) { $exception.Data['StageFailureCode'] = $StageCode }
  $rows = @($Checks | Where-Object { $null -ne $_ })
  if ($rows.Count) {
    $exception.Data['FleetRefusalChecks'] = $rows
    # What bootstrap.ps1 Get-StageFailure copies as codes and refusals (its own size is held under the pre-g37 download limit).
    $exception.Data['FleetRefusalCodes'] = @(@($rows | ForEach-Object { Get-Key $_ 'code' }) | Select-Object -Unique)
    $exception.Data['FleetRefusalLines'] = $(if ($Lines) { $Lines } else { @($rows | ForEach-Object {
      $a = Get-Key $_ 'actual'; $e = Get-Key $_ 'expected'
      '{0} {1}: actual {2}, expected {3}' -f (Get-Key $_ 'code'), (Get-Key $_ 'field'), $(if ($null -eq $a) { 'null' } else { [string]$a }), $(if ($null -eq $e) { 'null' } else { [string]$e })
    }) })
  }
  throw $exception
}
function Assert-FleetGateOk($Gate) { if ($Gate.ok -ne $true) { Stop-FleetRefusal $Gate.code (Get-Key $Gate 'checks') } }
function Get-FleetMaintenanceReplyChecks($Reply, $Read) {
  $checks = [Collections.Generic.List[object]]::new()
  if ($Reply -isnot [Collections.IDictionary]) {
    $checks.Add((New-FleetRefusalCheck 'FLEET_MAINTENANCE_REPLY_NOT_OBJECT' 'reply' $Reply 'object')); return ,$checks
  }
  if ((Get-Key $Reply 'status') -cne 'ok') { $checks.Add((New-FleetRefusalCheck 'FLEET_MAINTENANCE_REPLY_NOT_OK' 'status' (Get-Key $Reply 'status') 'ok')) }
  if ((Get-Key $Reply 'node_id') -cne $Read.node_id) { $checks.Add((New-FleetRefusalCheck 'FLEET_MAINTENANCE_NODE_CHANGED' 'node_id' (Get-Key $Reply 'node_id') $Read.node_id)) }
  if ((Get-Key $Reply 'binding_generation') -ne $Read.binding_generation) {
    $checks.Add((New-FleetRefusalCheck 'FLEET_MAINTENANCE_BINDING_GENERATION_CHANGED' 'binding_generation' (Get-Key $Reply 'binding_generation') $Read.binding_generation))
  }
  ,$checks
}

function Assert-FleetMaintenanceStatus($Reply, $Read, [string]$Grant, [string]$Operation) {
  $checks = Get-FleetMaintenanceReplyChecks $Reply $Read
  if ($Reply -is [Collections.IDictionary]) {
    if ((Get-Key $Reply 'grant_id') -cne $Grant) { $checks.Add((New-FleetRefusalCheck 'FLEET_MAINTENANCE_TARGET_GRANT_CHANGED' 'grant_id' (Get-Key $Reply 'grant_id') $Grant)) }
    foreach ($f in 'has_other_healthy', 'install_ready') {
      if ((Get-Key $Reply $f) -isnot [bool]) { $checks.Add((New-FleetRefusalCheck 'FLEET_MAINTENANCE_REPLY_FIELD_MISSING' $f (Get-Key $Reply $f) 'bool')) }
    }
    if ($Operation) {
      if ((Get-Key $Reply 'operation_id') -cne $Operation) { $checks.Add((New-FleetRefusalCheck 'FLEET_MAINTENANCE_OPERATION_CHANGED' 'operation_id' (Get-Key $Reply 'operation_id') $Operation)) }
      if ((Get-Key $Reply 'receipt_id') -cnotmatch $FleetUuidPattern) { $checks.Add((New-FleetRefusalCheck 'FLEET_MAINTENANCE_RECEIPT_MISSING' 'receipt_id' (Get-Key $Reply 'receipt_id') 'uuid')) }
    }
  }
  if ($checks.Count) { Stop-FleetRefusal 'FLEET_MAINTENANCE_SUBJECT_REFUSED' $checks }
}


function New-FleetContext([string]$acceptanceFile, [string]$archiveSha256, [string]$operatorSid, [string]$action) {
  $acceptance = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($acceptanceFile))
  if ($acceptance['archive_sha256'] -cne $archiveSha256 -or $acceptance['ciSourceManifestSha256'] -cnotmatch '^[0-9a-f]{64}$' -or
      $acceptance['repository'] -cnotmatch '^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$') { throw 'FLEET_TARGET_REFUSED' }
  @{
    repository = $acceptance['repository']; version = $acceptance['version']; commit = $acceptance['commit']; archiveSha256 = $archiveSha256
    grantId = $acceptance['cluedDecision']
    acceptanceSha256 = Sha256File $acceptanceFile; sourceSha256 = $acceptance['ciSourceManifestSha256']
    machine = [Environment]::MachineName.ToUpperInvariant(); operatorSid = $operatorSid; action = $action
  }
}

function Set-FleetDebugContext($context, [string]$inputFile, [string]$baseFile) {
  $js = New-Object Web.Script.Serialization.JavaScriptSerializer -Property @{ MaxJsonLength = [int]::MaxValue }
  $inputData = $js.DeserializeObject([IO.File]::ReadAllText($inputFile))
  $base = $js.DeserializeObject([IO.File]::ReadAllText($baseFile))
  if ((Get-Key $inputData 'contract') -cne 'whimwren.independent-ci.fleet-debug-input/1' -or
      (Get-Key $base 'contract') -cnotin @('whimwren.independent-ci.fleet-node-acceptance/1', 'clued.independent-ci.fleet-node-acceptance/1') -or
      (Get-Key $base 'version') -cnotmatch '^(?:v[1-9][0-9]{3}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]|g(?:(?!000000)[0-9]{6}|[1-9][0-9]*(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]))$' -or (Get-Key $base 'archive_sha256') -cnotmatch '^[a-f0-9]{64}$' -or
      (Get-Key $base 'cluedDecision') -cne $context.grantId -or (Get-Key $base 'repository') -cne $context.repository -or
      (Get-Key $base 'firstInstallKitSha256') -cne (Get-Key $inputData 'firstInstallKitSha256') -or
      ($js.Serialize((Get-Key $base 'fleetRefs'))) -cne ($js.Serialize((Get-Key $inputData 'fleetRefs')))) { throw 'FLEET_DEBUG_BASE_CHANGED' }
  $context.zeroNodeConsent = $false
  if ($inputData.ContainsKey('zeroNodeConsent')) {
    if ($inputData['zeroNodeConsent'] -isnot [bool]) { throw 'FLEET_DEBUG_INPUT_REFUSED' }
    $context.zeroNodeConsent = $inputData['zeroNodeConsent']
    [void]$inputData.Remove('zeroNodeConsent')
  }
  # The verified round bytes still bind the maintenance request. This separate
  # digest lets a retry of the same installer reuse the already proven steps.
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $inputs = [Text.Encoding]::UTF8.GetBytes($js.Serialize($inputData))
    $context.debugInstallInputsSha256 = [BitConverter]::ToString($sha.ComputeHash($inputs)).Replace('-', '').ToLowerInvariant()
  } finally { $sha.Dispose() }
  $context.debugBaseSha256 = Sha256File $baseFile
  $context.debugBaseArchiveSha256 = $base.archive_sha256
  $context.debugGrantId = $base.cluedDecision
}

function Read-FleetDebugDrain($context) {
  $node = $context.nodeConnection
  $read = @{ action='fleet_maintenance'; command='status'; scope=$node.scope; node_id=$node.nodeId; binding_generation=$node.generation }
  $status = Invoke-FleetNodeRpc $node 'whimwren_work_verify_v1' $read
  Assert-FleetMaintenanceStatus $status $read $context.debugGrantId
  if ((Get-Key $status 'operation_id') -cne (Get-FleetProgressMaintenanceId $context.drainProgress) -or
      (Get-Key $status 'receipt_id') -cne (Get-Key $context.drainProgress 'drainReceiptId') -or
      (Get-Key $status 'state') -cne 'delisted' -or (Get-Key $status 'install_ready') -ne $true) { throw 'FLEET_DEBUG_DRAIN_NOT_CONFIRMED' }
  $status
}

function Assert-FleetRecoveryInstallDrain($context) {
  $progress = $context.drainProgress
  $operation = Get-Key $progress 'maintenanceOperationId'
  $receipt = Get-Key $progress 'drainReceiptId'
  $uuid = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  if ($operation -cnotmatch $uuid -or $receipt -cnotmatch $uuid -or
      $operation -ceq (Get-Key $progress 'previousOperationId') -or
      $receipt -ceq (Get-Key $progress 'previousDrainReceiptId')) { throw 'FLEET_STALE_REINSTALL_DRAIN_CHANGED' }
  $node = $context.nodeConnection
  $read = @{ action='fleet_maintenance'; command='status'; scope=$node.scope; node_id=$node.nodeId; binding_generation=$node.generation }
  $status = Invoke-FleetNodeRpc $node 'whimwren_work_verify_v1' $read
  Assert-FleetMaintenanceStatus $status $read $context.grantId
  if ($status.operation_id -cne $operation -or $status.receipt_id -cne $receipt -or
      $status.state -cne 'delisted' -or -not $status.install_ready) { throw 'FLEET_STALE_REINSTALL_DRAIN_CHANGED' }
}

function Get-FleetDebugLaunchProgress($progress) {
  # Once this round launched, its log belongs to this round, even if an
  # older journal still carries a previous round's archive.
  if (Get-Key $progress 'debugLaunchStarted') { return $progress }
  $archive = Get-Key $progress 'debugPreviousArchiveSha256'
  if ($archive) {
    @{archiveSha256=$archive; acceptanceSha256=(Get-Key $progress 'debugPreviousAcceptanceSha256')
      step=(Get-Key $progress 'debugPreviousStep')}
  }
}

function Assert-FleetDebugAttemptIdle($progress) {
  if (-not $progress) { return }
  $carry = Get-FleetCarryDirectory $progress
  $launcher = '\WhimwrenFleetDebug\work\p-' + $progress.archiveSha256.Substring(0,16) + '\prepare\'
  $linux = Join-Path $FleetResources.ciRoot 'linux-run-'
  $wsl = '/mnt/c/' + $linux.Substring(3).Replace('\','/')
  foreach ($proc in @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)) {
    $line = [string]$proc.CommandLine
    if ($proc.ProcessId -ne $PID -and ($line.IndexOf($carry, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
        $line.IndexOf($launcher, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or
        $line.IndexOf($linux, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $line.Contains($wsl))) {
      throw 'FLEET_DEBUG_PREVIOUS_ROUND_RUNNING'
    }
  }
}

function Repair-FleetDebugWindowsPartial($context, [string]$prepare) {
  if (-not (Get-Key $context.drainProgress 'debugLaunchStarted')) { return }
  $plan = Read-FleetConnectionJson (Join-Path $prepare 'install-plan.json')
  if ((Get-Key $plan 'archive_sha256') -cne $context.archiveSha256 -or
      (Get-Key $plan 'commit') -cne $context.commit -or
      (Get-Key $plan 'packageManifestSha256') -cnotmatch '^[0-9a-f]{64}$') { throw 'FLEET_DEBUG_PREPARED_PLAN_CHANGED' }
  $root = Join-Path $FleetResources.ciRoot 'resident'
  $current = Read-FleetConnectionJson (Join-Path $root 'upgrade\current.json')
  if ($current) {
    if ((Get-Key $current 'packageManifestSha256') -cne $plan.packageManifestSha256 -or
        (Get-Key $current 'ciSourceManifestSha256') -cne $context.sourceSha256) { throw 'FLEET_DEBUG_WINDOWS_SUBJECT_CHANGED' }
    return
  }
  if (-not (Get-FleetPathItem $root) -and -not @(Get-FleetServices).Count -and -not @(Get-FleetTasks).Count -and
      -not @(Get-FleetFirewallRules).Count -and -not (Test-FleetResidentRootAce)) { return }
  Assert-FleetLocalPath $root -ExtendedPath
  if (Get-FleetPathItem $root) { $null = Get-FleetReadOnlyProductEntries ('\\?\' + $root) }
  Stop-FleetWindowsWriters
  Remove-FleetWindowsRegistrations
  Remove-FleetResidentRootAce
  if (Get-FleetPathItem $root) { Remove-FleetProductPaths @($root) }
}

# The launcher ends every install in its designed post-install pause (R5).
# Its terminal binds the pause request and the PAUSED.json digest it saw.
function Get-FleetInstallPauseProof($terminal) {
  $pause = Get-Key $terminal 'pause'
  @{ receiptSha256 = Get-Key (Get-Key $terminal 'install') 'receiptSha256'
    pauseRequestSha256 = Get-Key $pause 'requestSha256'; pauseSha256 = Get-Key (Get-Key $pause 'paused') 'sha256' }
}

# Every install (reinstall, debug round, first install) lifts that pause
# through the installed Resume door before it asks the server to return the
# node: the server returns or admits only a node that reports NORMAL.
function Resume-FleetInstallPause($proof, [string]$rearmSha, [string]$out) {
  # A test process never lifts, or even reads, this host's production pause
  # (628cad1b): it isolates ciRoot or it stops here before any file access.
  Assert-FleetNotProductionUnderTest $FleetResources.ciRoot
  $root = Join-Path $FleetResources.ciRoot 'resident'
  $paused = Join-Path $root 'state\PAUSED.json'
  # Already lifted, for example by an earlier run of this step: stale, go on.
  if (-not (Get-FleetConnectionCarrier $paused)) { return }
  $want = Get-Key $proof 'pauseSha256'
  $requestSha = Get-Key $proof 'pauseRequestSha256'
  # Bind the request and CAS digest to one read. The launcher's pause
  # confirmation and its terminal's file digest are separate observations.
  $bytes = [IO.File]::ReadAllBytes($paused)
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $actual = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
  finally { $sha.Dispose() }
  $pause = try { (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([Text.Encoding]::UTF8.GetString($bytes)) } catch { $null }
  $actualRequest = Get-Key (Get-Key $pause 'source') 'requestSha256'
  # Someone else's pause (an Owner Pause, say) is not this install's to lift;
  # a changed receipt or door is tampering. Report every difference at once.
  $checks = [Collections.Generic.List[object]]::new()
  if ($want -cnotmatch '^[a-f0-9]{64}$' -or $actual -cne $want) {
    $checks.Add([ordered]@{code='FLEET_INSTALL_PAUSE_CHANGED'; field='PAUSED.json.sha256'; actual=$actual; expected=$want})
  }
  if ($requestSha -cnotmatch '^[a-f0-9]{64}$' -or $actualRequest -cne $requestSha) {
    $checks.Add([ordered]@{code='FLEET_INSTALL_PAUSE_CHANGED'; field='PAUSED.json.source.requestSha256'; actual=$actualRequest; expected=$requestSha})
  }
  $receiptFile = Join-Path $root 'install\install-receipt.json'
  Assert-FleetLocalPath $receiptFile
  $receipt = if ([IO.File]::Exists($receiptFile)) { Sha256File $receiptFile }
  $manifest = $null
  $wantReceipt = Get-Key $proof 'receiptSha256'
  if ($wantReceipt -cnotmatch '^[a-f0-9]{64}$' -or $receipt -cne $wantReceipt) {
    $checks.Add([ordered]@{code='FLEET_INSTALL_PAUSE_INSTALL_NOT_CONFIRMED'; field='install-receipt.json.sha256'; actual=$receipt; expected=$wantReceipt})
  } else {
    $manifest = Get-Key (Read-FleetInstallReceipt $receiptFile) 'residentManifestSha256'
    if ($manifest -cnotmatch '^[a-f0-9]{64}$') {
      $checks.Add([ordered]@{code='FLEET_INSTALL_PAUSE_INSTALL_NOT_CONFIRMED'; field='install-receipt.json.residentManifestSha256'; actual=$manifest; expected='sha256'})
      $manifest = $null
    }
  }
  if ($manifest) {
    $door = Join-Path $root "resident\$manifest\windows\rearm-resident.ps1"
    Assert-FleetLocalPath $door
    $doorSha = if ([IO.File]::Exists($door)) { Sha256File $door }
    if ($rearmSha -cnotmatch '^[a-f0-9]{64}$' -or $doorSha -cne $rearmSha) {
      $checks.Add([ordered]@{code='FLEET_INSTALL_PAUSE_RESUME_DOOR_CHANGED'; field='rearm-resident.ps1.sha256'; actual=$doorSha; expected=$rearmSha})
    }
  }
  if ($checks.Count) {
    $first = $checks[0]
    $exception = [InvalidOperationException]::new($first.code)
    $exception.Data['StageFailureCode'] = $first.code
    $exception.Data['FleetDebugResumeCheck'] = [ordered]@{field=$first.field; actual=$first.actual; expected=$first.expected}
    $exception.Data['FleetDebugResumeChecks'] = @($checks | ForEach-Object { $_ })
    throw $exception
  }
  $run = Invoke-StageChild $PowerShellExe @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$door,
    '-Request','Resume','-ExpectedPausedSha256',$want) 60 $out
  if ($run.exit -ne 0 -or (Get-Key $run.last 'status') -cne 'RESUME_REQUESTED_SERVICE_WILL_VERIFY') {
    $null = Add-StageChildFailure $run 'rearm-resident.ps1' $out
    throw 'FLEET_INSTALL_PAUSE_RESUME_REFUSED'
  }
  $wait = [Diagnostics.Stopwatch]::StartNew()
  while (Get-FleetPathItem $paused) {
    # Match the fleet launcher's existing W1 Resume acknowledgement window.
    if ($wait.Elapsed.TotalSeconds -ge 420) { throw 'FLEET_INSTALL_PAUSE_RESUME_NOT_CONFIRMED' }
    Start-Sleep -Seconds 1
  }
}

function Complete-FleetDebugInstall([string]$file, $context, [scriptblock]$Observe, [string]$rearmSha, [string]$out) {
  $progress = Read-FleetProgress $file $context
  $proof = & $Observe $context
  if (-not $progress -or $progress.step -cne 'complete' -or $progress.operationId -cne $context.operationId -or
      (Get-Key $proof 'receiptSha256') -cnotmatch '^[a-f0-9]{64}$') { throw 'FLEET_DEBUG_INSTALL_NOT_CONFIRMED' }
  $context.drainProgress = $progress
  $context.maintenanceOperationId = Get-Key $progress 'maintenanceOperationId'
  $context.installed = $proof
  Resume-FleetInstallPause $proof $rearmSha $out
  if ((Get-Key $context['maintenance'] 'restored') -ne $true) {
    # Older complete journals only proved the local install. Confirm the
    # same operation has now returned before reporting a successful round.
    $gate = Invoke-FleetMaintenance -Phase 'before-return' -Context $context
    Assert-FleetGateOk $gate
    if ($gate.restored -ne $true) { throw 'FLEET_MAINTENANCE_NOT_RESTORED' }
  }
  Remove-FleetCompletedCarry $context
  @{status='FLEET_DEBUG_INSTALLED'; commit=$context.commit; archiveSha256=$context.archiveSha256; sourceSha256=$context.sourceSha256
    operationId=$progress.operationId; receiptSha256=$proof.receiptSha256; drainReceiptId=(Get-Key $progress 'drainReceiptId')}
}

function Assert-FleetPreview($preview, $context) {
  if ($preview['archiveSha256'] -cne $context.archiveSha256 -or $preview['acceptanceSha256'] -cne $context.acceptanceSha256 -or
      $preview['sealed'] -ne $true -or ($context.action -ceq 'Rollback' -and $preview['previous'] -ne $true) -or
      $preview['healthyPeers'] -isnot [int] -or $preview['healthyPeers'] -lt 0 -or
      $preview['previewReceipt'] -cne ($context.grantId + '.' + $context.acceptanceSha256)) { throw 'FLEET_MAINTENANCE_PREVIEW_REFUSED' }
}

# d81efffe C1: the receipt is grantId.acceptance. The same acceptance under another grant is stale (one package, a new
# grant): this preview's receipt goes on, and the sole-node consent goes with the acceptance. Another acceptance is a
# changed target and still refused.
function Confirm-FleetStagePreview($preview, $context, [string]$receipt, [bool]$zeroNodeConsent, $delivery) {
  Assert-FleetPreview $preview $context
  $now = [string]$preview.previewReceipt
  $same = $receipt -ceq $now -or (($receipt -cmatch '^[^.]+\.(.+)\z') -and $Matches[1] -ceq $context.acceptanceSha256)
  if ($receipt -and -not $same) { throw 'FLEET_MAINTENANCE_PREVIEW_REFUSED' }
  if ($delivery -and ($context.nodeConnection.nodeId -cne $delivery.nodeId -or ($preview.healthyPeers -gt 0) -ne $delivery.hasPeer)) {
    throw 'FLEET_REINSTALL_PREVIEW_CHANGED'
  }
  if ($preview.healthyPeers -eq 0 -and (-not $zeroNodeConsent -or -not $same)) {
    throw 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT'
  }
  $context.previewReceipt = $now
  $context.zeroNodeConsent = $zeroNodeConsent -and $same
}

function Get-FleetPathItem([string]$path) {
  try { Get-Item -LiteralPath $path -Force -ErrorAction Stop }
  catch [Management.Automation.ItemNotFoundException] { $null }
}

function Get-FleetLongPathAttributes([string]$longPath) {
  try { [IO.File]::GetAttributes($longPath) }
  catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { $null }
}

# Under a test marker a production root, or anything below one, is refused before it is read or written (16bedf5a):
# a cooperative marker, as in src/production-root-guard.mjs; it stops a mistake, not code that clears its environment.
function Assert-FleetNotProductionUnderTest([string]$path) {
  if (-not ($env:WHIMWREN_UNDER_TEST -or $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT)) { return }
  # Compared as Windows resolves it: '/' for '\', no \\?\ prefix, repeated '\' and '..' folded.
  $p = $path
  if ($path) {
    try { $p = [IO.Path]::GetFullPath(($path.Replace('/', '\') -replace '^\\\\\?\\', '')) } catch { $p = $path }
  }
  foreach ($root in $FleetProductionRoots.Values) {
    if ($p.TrimEnd('\') -ieq $root -or $p.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) {
      throw 'FLEET_PRODUCTION_ROOT_UNDER_TEST'
    }
  }
}

function Assert-FleetLocalPath([string]$path, [switch]$ExtendedPath) {
  Assert-FleetNotProductionUnderTest $path
  $original = $path
  if ($ExtendedPath) { $path = '\\?\' + $path }
  for (; $path; $path = [IO.Path]::GetDirectoryName($path)) {
    $attributes = if ($ExtendedPath) { Get-FleetLongPathAttributes $path } else {
      $item = Get-FleetPathItem $path
      if ($null -ne $item) { $item.Attributes }
    }
    if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw ('FLEET_RESOURCE_REPARSE_POINT:' + $original)
    }
    if ($path -eq [IO.Path]::GetPathRoot($path)) { break }
  }
}

function Assert-FleetJournalRoot([string]$root) {
  Assert-FleetLocalPath $root
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
  [void][IO.Directory]::CreateDirectory($root, $security)
  $actual = Get-Acl -LiteralPath $root
  $writers = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if (-not $actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -cnotin @('S-1-5-18','S-1-5-32-544') -or
      $writers.Count -ne 2 -or @($writers | Where-Object { $_.IdentityReference.Value -cnotin @('S-1-5-18','S-1-5-32-544') -or $_.AccessControlType -ne 'Allow' -or $_.FileSystemRights -ne 'FullControl' }).Count) {
    throw ('FLEET_JOURNAL_ACL_REFUSED: remove the refused journal directory ' + $root)
  }
}

function Get-FleetProfileDirectory([string]$sid) {
  $profile = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey(
    ('SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\' + $sid))
  if ($null -eq $profile) { return }
  try {
    $path = $profile.GetValue('ProfileImagePath')
    if ($path -isnot [string] -or $path -notmatch '^[A-Z]:\\') { throw 'FLEET_WSL_OWNER_PROFILE_REFUSED' }
    $path
  } finally { $profile.Dispose() }
}

function Initialize-FleetHiveLoader {
  # Why RegLoadAppKey and not reg.exe load: the hive is loaded privately into this process, so no reg.exe child
  # process is spawned, nothing is mounted under HKU, no SeRestore/SeBackup privilege is needed, closing the handle
  # unloads the hive (no unload race), and a failed load returns the Win32 error number directly instead of a
  # subprocess exit code and possibly-garbled words. It replaces reg.exe after DESK-W-591 (2026-12-09/10): inside
  # the elevated install stage reg.exe load failed three times (REG_LOAD_EXIT_1) where a separate elevated run of
  # the same function passed, and the reg.exe child layer could not be named. Since d81efffe (1009 inside the
  # elevated install stage): only when the original load fails does a protected copy get loaded (once, writable,
  # Lxss still read-only), one retry of the original with no wait comes first, and every evidence item is
  # collected in one pass (Get-FleetHiveLoadEvidence) so one failure record carries the whole discrimination.
  if ('Whimwren.FleetHive' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Whimwren {
  public static class FleetHive {
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    public static extern int RegLoadAppKey(string lpFile, out SafeRegistryHandle phkResult, int samDesired, int dwOptions, int Reserved);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool OpenProcessToken(IntPtr ProcessHandle, int DesiredAccess, out IntPtr TokenHandle);
    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, IntPtr TokenInformation, int TokenInformationLength, out int ReturnLength);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool ConvertSidToStringSid(IntPtr pSid, out IntPtr StringSid);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);
    [DllImport("kernel32.dll")]
    public static extern IntPtr LocalFree(IntPtr hMem);

    // The caller's mandatory integrity level (S-1-16-*), best effort: null when the token refuses to say.
    public static string GetIntegrityLevel() {
      IntPtr token;
      if (!OpenProcessToken(System.Diagnostics.Process.GetCurrentProcess().Handle, 0x0008, out token)) return null;
      try {
        int length;
        GetTokenInformation(token, 25, IntPtr.Zero, 0, out length);
        if (length <= 0) return null;
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try {
          if (!GetTokenInformation(token, 25, buffer, length, out length)) return null;
          IntPtr sid = Marshal.ReadIntPtr(buffer);   // TOKEN_MANDATORY_LABEL: first field is the SID
          IntPtr text;
          if (!ConvertSidToStringSid(sid, out text)) return null;
          try { return Marshal.PtrToStringUni(text); } finally { LocalFree(text); }
        } finally { Marshal.FreeHGlobal(buffer); }
      } finally { CloseHandle(token); }
    }
  }
}
'@
}

# The evidence a copy (or an original retry) was read with, keyed by owner SID; written only when a read walked
# through the copy fallback or a retry, read by the inventory (COMPANION_HIVE_COPY) and the cleanup preflight.
$script:FleetHiveCopyReads = @{}
# The one fact of the read path (d81efffe): the original hive and its protected copy both refuse to load with 1009
# (ERROR_BADDB), so the SID counts zero rows and the reinstall's cleanup rebuilds the companion profile. Keyed by SID;
# every read pass sets or clears its own SID's entry, so the fact is never older than the last read.
$script:FleetHiveUnloadable = @{}

function Invoke-FleetRegLoadAppKey([string]$hive, [int]$desired) {
  # The single seam over RegLoadAppKey: a load that fails (hive loaded elsewhere, path or file not acceptable)
  # carries its Win32 error number and nothing else. KEY_READ for a read pass, KEY_ALL_ACCESS for the writable
  # one. Tests may stand in for this function; nothing else calls the P/Invoke directly.
  $handle = $null
  $rc = [Whimwren.FleetHive]::RegLoadAppKey($hive, [ref]$handle, $desired, 0, 0)
  if ($rc -ne 0) { return @{ rc = $rc; handle = $null } }
  @{ rc = 0; handle = $handle }
}

# The regf base block readings of one registry file: the signature (offset 0), the two sequence numbers
# (0x4/0x8), the last write time (0xC, FILETIME), the major/minor version (0x14/0x18), and the base block
# checksum (stored at 0x1FC; recomputed over the first 508 bytes as 127 little-endian uint32 values XOR-ed
# together; a recomputed 0xFFFFFFFF is recorded as 0xFFFFFFFE and a recomputed 0 as 1, the shapes Windows
# stores). Every unreadable item stays null; this never throws.
function Read-FleetRegfHeader([string]$path) {
  $header = [ordered]@{ signature = $null; primarySeq = $null; secondarySeq = $null; lastWriteUtc = $null
    majorVersion = $null; minorVersion = $null; checksumStored = $null; checksumComputed = $null; checksumMatch = $null }
  try {
    $stream = [IO.File]::Open($path, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
      $buffer = New-Object byte[] 4096
      $filled = 0
      while ($filled -lt 4096) {
        $read = $stream.Read($buffer, $filled, 4096 - $filled)
        if ($read -le 0) { break }
        $filled += $read
      }
      if ($filled -ge 4) { $header.signature = [Text.Encoding]::ASCII.GetString($buffer, 0, 4) }
      if ($filled -ge 8) { $header.primarySeq = [BitConverter]::ToUInt32($buffer, 4) }
      if ($filled -ge 12) { $header.secondarySeq = [BitConverter]::ToUInt32($buffer, 8) }
      if ($filled -ge 20) {
        $fileTime = [BitConverter]::ToInt64($buffer, 12)
        if ($fileTime -gt 0) {
          try { $header.lastWriteUtc = [DateTime]::FromFileTimeUtc($fileTime).ToString('o') } catch { }
        }
      }
      if ($filled -ge 28) {
        $header.majorVersion = [BitConverter]::ToUInt32($buffer, 20)
        $header.minorVersion = [BitConverter]::ToUInt32($buffer, 24)
      }
      if ($filled -ge 512) {
        $header.checksumStored = [BitConverter]::ToUInt32($buffer, 508)
        $computed = [int64]0
        for ($i = 0; $i -lt 127; $i++) { $computed = $computed -bxor [BitConverter]::ToUInt32($buffer, $i * 4) }
        if ($computed -eq 4294967295) { $computed = 4294967294 } elseif ($computed -eq 0) { $computed = 1 }
        $header.checksumComputed = $computed
        $header.checksumMatch = ($computed -eq [BitConverter]::ToUInt32($buffer, 508))
      }
    } finally { $stream.Dispose() }
  } catch { }
  $header
}

# The regf readings of one hive file plus the LOG1/LOG2 header readings beside it (signature and the two
# sequence numbers). The original is read here; the copy is read the same way while the copy exists.
function Get-FleetHiveRegfEvidence([string]$datFile) {
  $readings = Read-FleetRegfHeader $datFile
  $profile = Split-Path -Parent $datFile
  $readings['log1'] = $null
  $readings['log2'] = $null
  foreach ($suffix in @('NTUSER.DAT.LOG1', 'NTUSER.DAT.LOG2')) {
    $log = Join-Path $profile $suffix
    if (-not [IO.File]::Exists($log)) { continue }
    $logHeader = Read-FleetRegfHeader $log
    $projected = [ordered]@{ signature = $logHeader.signature; primarySeq = $logHeader.primarySeq; secondarySeq = $logHeader.secondarySeq }
    if ($suffix -ceq 'NTUSER.DAT.LOG1') { $readings['log1'] = $projected } else { $readings['log2'] = $projected }
  }
  $readings
}

# One reading of a failed load from the regf evidence alone. Evidence only: it rides the failure record and the
# unloadable-hive fact, and no decision reads it.
# 'regf-bad'                the signature is wrong or the checksum does not match.
# 'dirty-header-stale-log'  the header is intact, the two sequence numbers differ, and the log's base sequence
#                           is older than the header's: the crash-without-checkpoint shape.
# 'clean-header-refused'    the header is intact and the sequence numbers agree, yet the load still failed.
# Anything else is 'unknown'.
function Get-FleetHiveRefusalClass($regf) {
  if ($null -eq $regf) { return 'unknown' }
  if ($regf.signature -cne 'regf') { return 'regf-bad' }
  if ($null -eq $regf.checksumStored -or $null -eq $regf.checksumComputed -or -not [bool]$regf.checksumMatch) { return 'regf-bad' }
  if ($null -eq $regf.primarySeq -or $null -eq $regf.secondarySeq) { return 'unknown' }
  if ($regf.primarySeq -ne $regf.secondarySeq) {
    $log = Get-Key $regf 'log1'
    $logSeq = $(if ($null -ne $log) { Get-Key $log 'primarySeq' } else { $null })
    if ($null -ne $logSeq -and $logSeq -lt $regf.primarySeq) { return 'dirty-header-stale-log' }
    return 'unknown'
  }
  return 'clean-header-refused'
}

# Every load-evidence item in one pass, read and write alike: a failed item is recorded, never thrown on, so one
# failure record carries the whole discrimination. Keys stay clear of the Protect-FleetDebugText secret words.
function Get-FleetHiveLoadEvidence([string]$sid, [string]$hive) {
  $profile = Split-Path -Parent $hive
  Initialize-FleetHiveLoader
  $evidence = [ordered]@{ files = @(); shareRead = @() }
  foreach ($suffix in @('NTUSER.DAT', 'NTUSER.DAT.LOG1', 'NTUSER.DAT.LOG2')) {
    $file = Join-Path $profile $suffix
    try {
      $item = Get-Item -LiteralPath ('\\?\' + $file) -Force -ErrorAction Stop
      $evidence.files += @{ name = $suffix; exists = $true; length = $item.Length;
        lastWriteTimeUtc = $item.LastWriteTimeUtc.ToString('o'); attributes = [string]$item.Attributes }
    } catch { $evidence.files += @{ name = $suffix; exists = $false; error = $_.Exception.Message } }
  }
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $evidence.caller = @{ sid = $identity.User.Value
      integrity = [Whimwren.FleetHive]::GetIntegrityLevel()
      elevated = ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId }
  } catch { $evidence.callerError = $_.Exception.Message }
  try { $evidence.hku = @([Microsoft.Win32.Registry]::Users.GetSubKeyNames()) } catch { $evidence.hkuError = $_.Exception.Message }
  try {
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\hivelist')
    if ($null -eq $key) { $evidence.hivelist = @() } else {
      try {
        $entries = @()
        # hivelist values start with \Device\... while $hive starts with a drive letter: compare without the drive.
        $hiveMatch = if ($hive.Length -gt 1 -and $hive[1] -ceq ':') { $hive.Substring(2) } else { $hive }
        foreach ($name in $key.GetValueNames()) {
          $value = $key.GetValue($name) -as [string]
          if ($value -and $value.EndsWith($hiveMatch, [StringComparison]::OrdinalIgnoreCase)) { $entries += @{ name = $name; file = $value } }
        }
        $evidence.hivelist = $entries
      } finally { $key.Dispose() }
    }
  } catch { $evidence.hivelistError = $_.Exception.Message }
  try {
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\' + $sid)
    if ($null -eq $key) { $evidence.profileList = $null } else {
      try { $evidence.profileList = @{ state = $key.GetValue('State'); refCount = $key.GetValue('RefCount') } }
      finally { $key.Dispose() }
    }
  } catch { $evidence.profileListError = $_.Exception.Message }
  # The regf/LOG readings ride every failure record (evidence only; no decision reads them).
  $evidence.regf = Get-FleetHiveRegfEvidence $hive
  $evidence
}

# The copy fallback lives in a directory only SYSTEM and BUILTIN\Administrators can touch, protected against
# inheritance, so the copied hive (which may replay its logs) is never reachable by another account.
function New-FleetHiveCopyDirectory {
  $directory = Join-Path ([IO.Path]::GetTempPath()) ('whimwren-hive-' + [Guid]::NewGuid().ToString('N'))
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetAccessRuleProtection($true, $false)
  # SYSTEM and BUILTIN\Administrators, plus the running account itself: the owner must be able to write its own
  # copy and replay its logs (the read path runs under the operator, elevated or not); nobody else reaches it.
  foreach ($holder in @('S-1-5-18', 'S-1-5-32-544', [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)) {
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      [Security.Principal.SecurityIdentifier]::new($holder), 'FullControl',
      ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit),
      [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
  }
  [void][IO.Directory]::CreateDirectory($directory, $security)
  $directory
}

# The copy is read with read access and share ReadWrite|Delete (the original may be held for reading elsewhere);
# success or sharing failure is recorded per file, never thrown on.
function Copy-FleetHiveForRead([string]$profile, [string]$copyDirectory, $evidence) {
  foreach ($suffix in @('NTUSER.DAT', 'NTUSER.DAT.LOG1', 'NTUSER.DAT.LOG2')) {
    $source = Join-Path $profile $suffix
    if (-not [IO.File]::Exists($source)) { continue }
    $entry = @{ name = $suffix; ok = $false }
    try {
      $sourceStream = [IO.File]::Open($source, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
      try {
        $copyStream = [IO.File]::Create((Join-Path $copyDirectory $suffix))
        try { $sourceStream.CopyTo($copyStream) } finally { $copyStream.Dispose() }
      } finally { $sourceStream.Dispose() }
      $entry.ok = $true
    } catch { $entry.error = $_.Exception.Message }
    $evidence.shareRead += $entry
  }
}

function Remove-FleetHiveCopy([string]$copyDirectory, $evidence) {
  if (-not $copyDirectory) { return }
  try { [IO.Directory]::Delete($copyDirectory, $true) } catch { $evidence.copyDeleteError = $_.Exception.Message }
}

# The evidence travels inside the failure message as one compressed JSON document; package-lifecycle.ps1 is
# dot-sourced into hosts that have no ConvertTo-JsonLine, so it is serialized here.
function ConvertTo-FleetHiveEvidenceJson($evidence) { ConvertTo-Json -InputObject $evidence -Compress -Depth 6 }

function Invoke-FleetWslRegistry([string]$sid, [scriptblock]$action, [switch]$Writable) {
  if ($sid -cnotmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') { throw 'FLEET_WSL_OWNER_SID_REFUSED' }
  if (-not $Writable) {
    if ($null -eq $script:FleetHiveUnloadable) { $script:FleetHiveUnloadable = @{} }
    $script:FleetHiveUnloadable.Remove($sid)
  }
  $owner = [Microsoft.Win32.Registry]::Users.OpenSubKey($sid)
  $handle = $null
  $copyDirectory = $null
  $evidence = $null
  if ($null -eq $owner) {
    $profile = Get-FleetProfileDirectory $sid
    if (-not $profile) {
      if ($Writable) { throw 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE' }
      return
    }
    $hive = Join-Path $profile 'NTUSER.DAT'
    Assert-FleetLocalPath $hive
    if ($null -eq (Get-FleetPathItem $hive)) { throw 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE' }
    Initialize-FleetHiveLoader
    $desired = $(if ($Writable) { 0xF003F } else { 0x20019 })
    $load = Invoke-FleetRegLoadAppKey $hive $desired
    if ($load.rc -ne 0) {
      # The original failed: collect every evidence item in one pass, retry the original once with no wait, and
      # only then fall back to a protected copy (read path). The write path never copies: it refuses with the
      # same prefix and the same evidence, before any writer was stopped.
      $evidence = Get-FleetHiveLoadEvidence $sid $hive
      $evidence['originalRc'] = $load.rc
      $retry = Invoke-FleetRegLoadAppKey $hive $desired
      $evidence['retryRc'] = $retry.rc
      if ($retry.rc -eq 0) {
        $handle = $retry.handle
        $evidence['retrySucceeded'] = $true
        if ($null -eq $script:FleetHiveCopyReads) { $script:FleetHiveCopyReads = @{} }
        $script:FleetHiveCopyReads[$sid] = $evidence
      } elseif ($Writable) {
        throw ('FLEET_WSL_OWNER_HIVE_UNAVAILABLE:REG_LOAD_APP_KEY_' + $load.rc + ' evidence=' + (ConvertTo-FleetHiveEvidenceJson $evidence))
      } else {
        $copyDirectory = New-FleetHiveCopyDirectory
        $evidence['copyDirectory'] = $copyDirectory
        try {
          Copy-FleetHiveForRead $profile $copyDirectory $evidence
          # The copy's own regf readings, taken while the copy exists: the evidence covers the file that was read.
          $evidence['copyRegf'] = Get-FleetHiveRegfEvidence (Join-Path $copyDirectory 'NTUSER.DAT')
          $copyLoad = Invoke-FleetRegLoadAppKey (Join-Path $copyDirectory 'NTUSER.DAT') 0xF003F
        } catch {
          # A step that throws must not leave the protected copy directory behind: clean it here and let the
          # exception travel.
          Remove-FleetHiveCopy $copyDirectory $evidence
          $copyDirectory = $null
          throw
        }
        $evidence['copyRc'] = $copyLoad.rc
        if ($copyLoad.rc -ne 0) {
          # Dispose first, then remove the directory: a directory that will not go is recorded, never thrown on.
          Remove-FleetHiveCopy $copyDirectory $evidence
          $copyDirectory = $null
          if ($load.rc -eq 1009 -and $copyLoad.rc -eq 1009) {
            # Not a lock (the copy is private to this process): the file itself does not load. The fact replaces the
            # refusal: zero rows for this SID, no copy read, and the reinstall's cleanup rebuilds the profile.
            $evidence['refusalClass'] = Get-FleetHiveRefusalClass $evidence.regf
            $script:FleetHiveUnloadable[$sid] = @{ sid = $sid; profileDirectory = $profile; evidence = $evidence }
            return
          }
          throw ('FLEET_WSL_OWNER_HIVE_UNAVAILABLE:REG_LOAD_APP_KEY_' + $load.rc + ' evidence=' + (ConvertTo-FleetHiveEvidenceJson $evidence))
        }
        $handle = $copyLoad.handle
        $evidence['copySucceeded'] = $true
        # The evidence rides the record from the moment the copy read succeeded: the account may have no Lxss key,
        # and the early return below must not drop it (production companions mostly have none).
        if ($null -eq $script:FleetHiveCopyReads) { $script:FleetHiveCopyReads = @{} }
        $script:FleetHiveCopyReads[$sid] = $evidence
      }
    } else { $handle = $load.handle }
    $owner = [Microsoft.Win32.RegistryKey]::FromHandle($handle)
  }
  try {
    if ($null -eq $owner) { throw 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE' }
    $lxss = $owner.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Lxss', $Writable.IsPresent)
    if ($null -eq $lxss) {
      if ($Writable) { throw 'FLEET_WSL_REGISTRATION_CHANGED' }
      return
    }
    try { & $action $lxss } finally { $lxss.Dispose() }
  } finally {
    # Closing the root handle unloads the privately loaded hive; there is no mount to unload anymore.
    if ($null -ne $owner) { $owner.Dispose() }
    elseif ($null -ne $handle) { $handle.Dispose() }
    if ($copyDirectory) { Remove-FleetHiveCopy $copyDirectory $evidence }
  }
}

function Get-FleetWslRegistryRows([string]$sid) {
  Invoke-FleetWslRegistry $sid {
    param($lxss)
    foreach ($id in $lxss.GetSubKeyNames()) {
      $key = $lxss.OpenSubKey($id)
      if ($null -eq $key) { throw 'FLEET_WSL_REGISTRATION_CHANGED' }
      try { @{ id = $id; name = $key.GetValue('DistributionName'); basePath = $key.GetValue('BasePath') } }
      finally { $key.Dispose() }
    }
  }
}

function Get-FleetWslInventoryFailureCode($exception) {
  for ($cause = $exception; $null -ne $cause; $cause = $cause.InnerException) {
    $code = ([string]$cause.Message -split ':', 2)[0]
    if ($code -cin @('FLEET_WSL_OWNER_PROFILE_REFUSED', 'FLEET_WSL_OWNER_SID_REFUSED',
        'FLEET_WSL_OWNER_HIVE_UNAVAILABLE', 'FLEET_WSL_OWNER_HIVE_NOT_UNLOADED',
        'FLEET_WSL_REGISTRATION_CHANGED', 'FLEET_WSL_REGISTRATION_REFUSED',
        'FLEET_WSL_REGISTRATION_PATH_REFUSED', 'FLEET_RESOURCE_REPARSE_POINT',
        'FLEET_REINSTALL_ROOT_REFUSED', 'NODE_COMPANION_WSL_RECORD_REFUSED')) { return $code }
    if ($cause -is [Security.SecurityException] -or $cause -is [UnauthorizedAccessException]) {
      return 'FLEET_WSL_OWNER_ACCESS_DENIED'
    }
  }
  'COMPANION_WSL'
}

# The stages the companion writer can leave in the record (companion-headless.ps1). Anything else is not a
# record this product wrote.
$FleetCompanionWslStages = @('new', 'exported', 'archive-ready', 'copied', 'moved', 'imported', 'forgotten', 'qualified', 'restored')

# Keep the record and target checks aligned with install.mjs companionWslMismatches: both name the items that do
# not fit, in this order, so a rule changed on one side alone turns the shared fixture table red.
function Get-FleetCompanionWslRecordMismatch($record, [string]$sid, [string]$distribution) {
  $items = [Collections.Generic.List[string]]::new()
  $value = Get-Key $record 'contract'
  if ($value -isnot [string] -or $value -cne 'whimwren.independent-ci.companion-wsl/1') { $items.Add('contract') }
  $value = Get-Key $record 'stage'
  if ($value -isnot [string] -or $FleetCompanionWslStages -cnotcontains $value) { $items.Add('stage') }
  $value = Get-Key $record 'companionSid'
  if ($value -isnot [string] -or $value -cne $sid) { $items.Add('companionSid') }
  $value = Get-Key $record 'distro'
  if ($value -isnot [string] -or -not $distribution -or $value -cne $distribution) { $items.Add('distro') }
  $value = Get-Key $record 'target'
  if ($value -isnot [string] -or $value -cnotmatch '\A([A-Z]:(?:\\(?!\.\.)[A-Za-z0-9._-]{0,63}[A-Za-z0-9_-]){1,7})\\ext4\.vhdx\z') { $items.Add('target') }
  if ($sid -cnotmatch '^S-1-5-21-[0-9]{1,10}-[0-9]{1,10}-[0-9]{1,10}-[0-9]{1,10}\z') { $items.Add('sid') }
  $items.ToArray()
}

function Get-FleetCompanionWslDirectory($record, [string]$sid, [string]$distribution) {
  $items = @(Get-FleetCompanionWslRecordMismatch $record $sid $distribution)
  if ($items.Count) {
    $failure = [InvalidOperationException]::new('NODE_COMPANION_WSL_RECORD_REFUSED')
    $failure.Data['FleetCompanionWslMismatches'] = $items
    throw $failure
  }
  $null = $record.target -match '\A([A-Z]:(?:\\(?!\.\.)[A-Za-z0-9._-]{0,63}[A-Za-z0-9_-]){1,7})\\ext4\.vhdx\z'
  $Matches[1]
}

# The record is a location hint for cleanup: a half-moved stage, a rebuilt companion account or a malformed
# field means "ignore it and clean by the registrations", never "tampering". A record that cannot be
# corroborated at all (untrusted owner or ACL) is still refused.
function Read-FleetCompanionWslRecord([string]$sid, [Collections.Generic.List[object]]$Diagnostics) {
  $parent = $FleetResources.ciRoot
  $relative = 'install\companion-wsl.json'
  $live = Join-Path $parent ('resident\' + $relative)
  Assert-FleetLocalPath $live
  $file = $live
  if ($null -eq (Get-FleetPathItem $live)) {
    if ($null -eq (Get-FleetPathItem $parent)) { return }
    # Same kept-root names and newest-first order as install.mjs. A kept root that is not a directory cannot
    # hold the record; the qualified live record is not replaced by a kept one.
    $kept = @(Get-ChildItem -LiteralPath $parent -Force -ErrorAction Stop |
      Where-Object { $_.Name -cmatch '^resident-uninstalled-[0-9]{8}T[0-9]{6}Z-[0-9a-f]+$' } | Sort-Object Name -Descending)
    $file = $null
    foreach ($root in $kept) {
      if (-not $root.PSIsContainer) { continue }
      $candidate = Join-Path $root.FullName $relative
      Assert-FleetLocalPath $candidate
      if ($null -ne (Get-FleetPathItem $candidate)) { $file = $candidate; break }
    }
  }
  if (-not $file) { return }
  $record = $null
  $ignored = @()
  try { $record = Read-FleetConnectionJson $file } catch { $ignored = @('json') }
  if ($null -eq $record -and -not $ignored.Count) { $ignored = @('json') }
  if (-not $ignored.Count) {
    $items = @(Get-FleetCompanionWslRecordMismatch $record $sid $FleetResources.distribution)
    if ($items.Count) { $ignored = $items }
  }
  if ($ignored.Count) {
    if ($null -ne $Diagnostics) {
      # The ignored record is still the only trace of where a custom directory's disk is: name that path too, so the
      # orphan it leaves behind is reported once here instead of being seen by neither the cleanup nor the output.
      $namedTarget = Get-Key $record 'target'
      $entry = @{name='COMPANION_WSL_RECORD'; code='NODE_COMPANION_WSL_RECORD_REFUSED'; items=$ignored}
      if ($record -is [Collections.IDictionary] -and $namedTarget -is [string]) { $entry.target = Protect-FleetDebugText $namedTarget }
      $Diagnostics.Add($entry)
    }
    return
  }
  Assert-FleetLocalPath $record.target
  # Qualification is runtime state, not evidence of tampering: every other stage is a location hint and its
  # file is held to the delivery trust checks.
  if ($record.stage -cne 'qualified') { Assert-FleetDeliveryTrust $file }
  # Only location and registration identity need to survive deletion.
  $kept = @{contract=$record.contract; stage=$record.stage; companionSid=$record.companionSid; distro=$record.distro; target=$record.target}
  if ($record.stage -ceq 'imported') {
    $kept.imported = $true
    $kept.archiveSha256 = $record.archiveSha256
  }
  $kept
}

function Get-FleetWslRegistrationBasePath([string]$path) {
  if ($path.StartsWith('\\?\', [StringComparison]::Ordinal)) { $path = $path.Substring(4) }
  if ($path -notmatch '^[A-Z]:\\[^:*?"<>|]+$' -or $path.Split('\') -contains '..' -or $path.Split('\') -contains '.') {
    throw 'FLEET_WSL_REGISTRATION_PATH_REFUSED'
  }
  [IO.Path]::GetFullPath($path).TrimEnd('\')
}

function Get-FleetWslInventory([string]$sid, [string]$profileDirectory, [string]$recordedDirectory) {
  if ($sid -cnotmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') { throw 'FLEET_WSL_OWNER_SID_REFUSED' }
  $dedicated = @($FleetResources.distributionDirectories | ForEach-Object { Join-Path $FleetResources.ciRoot $_ })
  if ($profileDirectory) { $dedicated += Join-Path $profileDirectory ('WSL\' + $FleetResources.distribution) }
  # Only the companion's inventory receives the recorded final target. The
  # operator still has its own first-install staging directory until cutover.
  if ($recordedDirectory) { $dedicated = @($recordedDirectory) }
  $seen = @{}
  foreach ($row in @(Get-FleetWslRegistryRows $sid)) {
    if ($row.name -ine $FleetResources.distribution -and $row.name -ine $FleetResources.sharedDistribution) { continue }
    $id = [guid]::Empty
    if (-not [guid]::TryParseExact($row.id, 'B', [ref]$id) -or $seen.ContainsKey($row.name)) { throw 'FLEET_WSL_REGISTRATION_REFUSED' }
    $seen[$row.name] = $true
    $path = Get-FleetWslRegistrationBasePath $row.basePath
    $kind = if ($row.name -ieq $FleetResources.distribution) {
      if ($dedicated -inotcontains $path) { throw 'FLEET_WSL_REGISTRATION_PATH_REFUSED' }
      'dedicated'
    } else { 'shared-candidate' }
    @{ id = $id.ToString('B'); ownerSid = $sid; name = $row.name; basePath = $path; kind = $kind; recordedDirectory = $recordedDirectory }
  }
}

function Assert-FleetWslCleanupPath([string]$directory, [string]$companionSid, $allowed = @()) {
  Assert-FleetLocalPath $directory -ExtendedPath
  $operator = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  foreach ($sid in @($operator, $companionSid) | Where-Object { $_ } | Select-Object -Unique) {
    foreach ($reg in @(Get-FleetWslRegistryRows $sid)) {
      if (-not $reg.name) { continue }
      $path = Get-FleetWslRegistrationBasePath $reg.basePath
      if ($path -ine $directory -and -not $path.StartsWith($directory + '\', [StringComparison]::OrdinalIgnoreCase) -and
          -not $directory.StartsWith($path + '\', [StringComparison]::OrdinalIgnoreCase)) { continue }
      if (-not @($allowed | Where-Object { $_.kind -ceq 'dedicated' -and $_.ownerSid -ceq $sid -and
          $_.id -ieq $reg.id -and $_.name -ieq $reg.name -and $_.basePath -ieq $path }).Count) {
        throw 'FLEET_WSL_CLEANUP_PATH_IN_USE'
      }
    }
  }
}

# A qualified location authorizes removal of WSL's files, not arbitrary
# contents. Validate the full set before deleting or unregistering anything.
function Get-FleetCompanionWslCleanupEntries([string]$directory) {
  Assert-FleetLocalPath $directory -ExtendedPath
  $longPath = '\\?\' + $directory
  $attributes = Get-FleetLongPathAttributes $longPath
  if ($null -eq $attributes) { return }
  $refused = [Collections.Generic.List[string]]::new()
  $entries = @(if ($attributes -band [IO.FileAttributes]::Directory) {
    $unsafe = [IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($longPath)) {
      $name = [IO.Path]::GetFileName($entry)
      # WSL stores shortcut.ico in the distro BasePath and normally removes it on unregister.
      if ($name -inotmatch '\A(?:ext4\.vhdx(?:\.partial)?|companion-wsl-transfer\.tar|companion-wsl-import-result\.json(?:\.[0-9a-f]{32}\.tmp)?|shortcut\.ico)\z' -or
          ([IO.File]::GetAttributes($entry) -band $unsafe)) {
        $refused.Add($name)
      } else { $entry.Substring(4) }
    }
  } else { $refused.Add([IO.Path]::GetFileName($directory)) })
  if ($refused.Count) {
    $failure = [InvalidOperationException]::new('FLEET_WSL_CLEANUP_ENTRY_REFUSED')
    $failure.Data['FleetWslCleanupEntries'] = $refused.ToArray()
    throw $failure
  }
  $entries
}

function Remove-FleetCompanionWslDirectory([string]$directory) {
  foreach ($entry in @(Get-FleetCompanionWslCleanupEntries $directory)) { Remove-FleetWslDisk $entry }
  Assert-FleetLocalPath $directory -ExtendedPath
  $longPath = '\\?\' + $directory
  if ($null -ne (Get-FleetLongPathAttributes $longPath)) { [IO.Directory]::Delete($longPath, $false) }
  if ($null -ne (Get-FleetLongPathAttributes $longPath)) { throw 'FLEET_DEDICATED_WSL_STILL_PRESENT' }
}

function Get-FleetRecordedCompanionCleanupDirectory($record, $allowed = @()) {
  $companion = Get-LocalUser -Name $FleetResources.account -ErrorAction Stop
  $sid = $companion.SID.Value
  $directory = Get-FleetCompanionWslDirectory $record $sid $FleetResources.distribution
  Assert-FleetWslCleanupPath $directory $sid $allowed
  $directory
}

# Use the exclusive, no-follow handle for both identity checks and deletion.
# Error 32 (sharing violation) is the only retryable observation.
function Remove-FleetWslDisk([string]$path, [scriptblock]$OnBusy) {
  Assert-FleetLocalPath $path
  if (-not ('WhimwrenFleetWslDisk' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class WhimwrenFleetWslDisk {
  [StructLayout(LayoutKind.Sequential)]
  struct FileInformation {
    public uint Attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security,
    uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation information);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint capacity, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref byte disposition, uint size);

  public static int Remove(string path) {
    const uint readAndDelete = 0x80010000, openExisting = 3, openReparsePoint = 0x00200000;
    using (var handle = CreateFile(path, readAndDelete, 0, IntPtr.Zero, openExisting, openReparsePoint, IntPtr.Zero)) {
      if (handle.IsInvalid) return Marshal.GetLastWin32Error();
      FileInformation file;
      if (!GetFileInformationByHandle(handle, out file)) return Marshal.GetLastWin32Error();
      if ((file.Attributes & (0x10 | 0x400)) != 0 || file.Links != 1) return -1;
      var finalPath = new StringBuilder(32768);
      uint size = GetFinalPathNameByHandle(handle, finalPath, (uint)finalPath.Capacity, 0);
      if (size == 0) return Marshal.GetLastWin32Error();
      if (size >= finalPath.Capacity || !String.Equals(path, finalPath.ToString(), StringComparison.OrdinalIgnoreCase)) return -1;
      byte deleteFile = 1;
      const int fileDispositionInfo = 4;
      return SetFileInformationByHandle(handle, fileDispositionInfo, ref deleteFile, 1) ? 0 : Marshal.GetLastWin32Error();
    }
  }
}
'@ -ErrorAction Stop
  }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  do {
    $code = [WhimwrenFleetWslDisk]::Remove(('\\?\' + $path))
    if ($code -eq 32) {
      if ($OnBusy) { & $OnBusy | Out-Null; $OnBusy = $null }
      Wait-FleetWslDiskRelease
    }
  } while ($code -eq 32 -and $clock.Elapsed.TotalSeconds -lt 120)
  if ($code -eq -1) { throw 'FLEET_WSL_DISK_IDENTITY_REFUSED' }
  if ($code -eq 32) { throw 'FLEET_WSL_DISK_IN_USE' }
  if ($code -notin @(0, 2, 3)) {
    throw [IO.IOException]::new('FLEET_WSL_DISK_DELETE_REFUSED', [ComponentModel.Win32Exception]::new($code))
  }
  if ($null -ne (Get-FleetPathItem $path)) { throw 'FLEET_DEDICATED_WSL_STILL_PRESENT' }
}

function Wait-FleetWslDiskRelease { Start-Sleep -Seconds 2 }

function Remove-FleetCompanionWsl($row, [scriptblock]$Terminate) {
  $id = [Guid]::Empty
  if ($row.name -ine $FleetResources.distribution -or -not [Guid]::TryParseExact($row.id, 'B', [ref]$id)) {
    throw 'FLEET_WSL_REGISTRATION_REFUSED'
  }
  Assert-FleetWslCleanupPath $row.basePath $row.ownerSid @($row)
  $null = @(Get-FleetCompanionWslCleanupEntries $row.basePath)
  $stop = if ($Terminate) { { & $Terminate $row } }
  Invoke-FleetWslRegistry $row.ownerSid -Writable -Action {
    param($lxss)
    $key = $lxss.OpenSubKey($row.id)
    if ($null -eq $key) { throw 'FLEET_WSL_REGISTRATION_CHANGED' }
    try {
      $path = Get-FleetWslRegistrationBasePath $key.GetValue('BasePath')
      $diskName = $key.GetValue('VhdFileName')
      if ($key.GetValue('DistributionName') -ine $row.name -or $path -ine $row.basePath -or
          ($null -ne $diskName -and $diskName -cnotin @('', 'ext4.vhdx'))) {
        throw 'FLEET_WSL_REGISTRATION_CHANGED'
      }
    } finally { $key.Dispose() }
    # Keep the registration until the disk has gone. If registry removal is
    # interrupted, the next inventory still identifies exactly what to finish.
    Remove-FleetWslDisk (Join-Path $path 'ext4.vhdx') $stop
    if ($lxss.GetValue('DefaultDistribution') -ieq $row.id) { $lxss.DeleteValue('DefaultDistribution') }
    $lxss.DeleteSubKeyTree($row.id)
  }
  Remove-FleetCompanionWslDirectory $row.basePath
}

function New-FleetSharedLinuxCommand([bool]$remove) {
  $units = $FleetResources.sharedLinuxUnits -join ' '
  $paths = $FleetResources.sharedLinuxDirectories -join ' '
  $script = @'
set -euo pipefail
units=(__UNITS__)
paths=(__PATHS__)
patterns=()
for unit in "${units[@]}"; do patterns+=("$unit" "${unit/@./@*.}"); done
booted=0; [[ -d /run/systemd/system ]] && booted=1
instances=()
if (( booted )); then
  loaded=$(systemctl list-units --all --no-legend --plain --no-pager "${patterns[@]}")
  mapfile -t instances < <(printf '%s\n' "$loaded" | awk 'NF {print $1}')
  for unit in "${instances[@]}"; do
    case "$unit" in *-ci-worker@*.service|*-ci-archive@*.service|*-ci-wsprep@*.service) ;; *) exit 12 ;; esac
  done
fi
if (( __REMOVE__ )); then
  for unit in "${instances[@]}"; do systemctl stop "$unit"; done
  for unit in "${instances[@]}"; do
    state=$(systemctl show -p ActiveState --value "$unit")
    pid=$(systemctl show -p MainPID --value "$unit")
    [[ "$state" == inactive || "$state" == failed ]] && [[ "$pid" == 0 ]] || exit 13
    systemctl disable "$unit"
  done
  for unit in "${units[@]}"; do
    file="/etc/systemd/system/$unit"
    if [[ -e "$file" || -L "$file" ]]; then if (( booted )); then systemctl disable "$unit"; fi; rm -f -- "$file"; fi
  done
  if (( booted )); then systemctl daemon-reload; fi
  mounts=$(findmnt -ln -o TARGET)
  for path in "${paths[@]}"; do
    for mount in $mounts; do
      [[ "$mount" != "$path" && "$mount" != "$path/"* ]] || exit 14
    done
    rm -rf --one-file-system -- "$path"
  done
else
  for unit in "${instances[@]}"; do
    state=$(systemctl show -p ActiveState --value "$unit")
    pid=$(systemctl show -p MainPID --value "$unit")
    [[ "$state" == inactive || "$state" == failed ]] && [[ "$pid" == 0 ]] || exit 10
  done
fi
if (( booted )); then
  files=$(systemctl list-unit-files --no-legend --no-pager "${patterns[@]}")
  [[ -z "$files" ]] || exit 10
fi
for unit in "${units[@]}"; do paths+=("/etc/systemd/system/$unit"); done
for path in "${paths[@]}"; do [[ ! -e "$path" && ! -L "$path" ]] || exit 10; done
exit 0
'@
  $mode = if ($remove) { '1' } else { '0' }
  $script = $script.Replace('__UNITS__', $units).Replace('__PATHS__', $paths).Replace('__REMOVE__', $mode).Replace([string][char]13, '')
  'echo ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($script)) + ' | base64 -d | /bin/bash'
}

# Bind the current Windows SID and the exact Lxss registration in the child.
function Invoke-FleetOwnedWsl($row, [ValidateSet('probe','remove')][string]$mode, [string]$operationId, [scriptblock]$Terminate) {
  $current = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ($current -cne $row.ownerSid) {
    $companion = Get-LocalUser -Name $FleetResources.account -ErrorAction Stop
    if ($companion.SID.Value -cne $row.ownerSid) { throw 'FLEET_WSL_OWNER_SID_REFUSED' }
    if ($row.kind -ceq 'dedicated' -and $mode -ceq 'remove') {
      Remove-FleetCompanionWsl $row $Terminate
      return 0
    }
  }
  $base = "'" + $row.basePath.Replace("'", "''") + "'"
  $native = if ($row.kind -ceq 'shared-candidate') {
    $linux = New-FleetSharedLinuxCommand ($mode -ceq 'remove')
    '& $wsl --distribution $name --user root --exec /bin/sh -c ''' + $linux + ''' *> $null; exit $LASTEXITCODE'
  } else {
    @'
$list = & $wsl --list --running --quiet 2>$null
if ($LASTEXITCODE -ne 0) { exit 11 }
$running = @($list | ForEach-Object { ([string]$_).Replace([string][char]0, '').Trim() })
if ($running -icontains $name) {
  & $wsl --terminate $name *> $null
  if ($LASTEXITCODE -ne 0) { exit 11 }
  $list = & $wsl --list --running --quiet 2>$null
  if ($LASTEXITCODE -ne 0 -or @($list | ForEach-Object { ([string]$_).Replace([string][char]0, '').Trim() }) -icontains $name) { exit 11 }
}
& $wsl --unregister $name *> $null
exit $LASTEXITCODE
'@
  }
  $command = @'
$ErrorActionPreference = 'Stop'
try {
  if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -cne '__SID__') { exit 11 }
  $name = '__NAME__'
  $key = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss\__ID__'
  $registered = ([string]$key.BasePath) -replace '^\\\\\?\\',''
  if ($key.DistributionName -ine $name -or [IO.Path]::GetFullPath($registered).TrimEnd('\') -ine __BASE__) { exit 11 }
  $wsl = 'C:\Windows\System32\wsl.exe'
  __NATIVE__
} catch { exit 11 }
'@
  $command = $command.Replace('__SID__', $row.ownerSid).Replace('__NAME__', $row.name).Replace('__ID__', $row.id).Replace('__BASE__', $base).Replace('__NATIVE__', $native)
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
  $powershell = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
  $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $encoded
  if ($current -ceq $row.ownerSid) {
    $p = Start-Process -FilePath $powershell -ArgumentList $arguments -WindowStyle Hidden -PassThru
    try {
      if (-not $p.WaitForExit(300000)) { $p.Kill(); throw 'FLEET_WSL_CLEANUP_TIMEOUT' }
      return $p.ExitCode
    } finally { $p.Dispose() }
  }
  if ($operationId -cnotmatch '^[0-9a-f]{32}$') { throw 'FLEET_OPERATION_ID_REFUSED' }
  $taskName = 'WhimwrenFleetWsl-' + $operationId + '-' + ([Guid]$row.id).ToString('N') + '-' + $mode
  $principal = New-ScheduledTaskPrincipal -UserId $row.ownerSid -LogonType S4U -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([timespan]::FromMinutes(5)) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments
  $existing = @(Get-FleetWslScratchTasks $operationId | Where-Object { $_.TaskName -ceq $taskName })
  if ($existing.Count) {
    if ($existing.Count -ne 1 -or @($existing[0].Actions).Count -ne 1 -or $existing[0].Actions[0].Execute -ine $powershell -or
        $existing[0].Actions[0].Arguments -cne $arguments -or $existing[0].Principal.LogonType -ne 'S4U') { throw 'FLEET_WSL_TASK_REFUSED' }
    Wait-FleetWslScratchTask $existing[0]
    Unregister-ScheduledTask -InputObject $existing[0] -Confirm:$false -ErrorAction Stop
  }
  $null = Register-ScheduledTask -TaskPath '\' -TaskName $taskName -Action $action -Principal $principal -Settings $settings -ErrorAction Stop
  try {
    $before = (Get-ScheduledTaskInfo -TaskPath '\' -TaskName $taskName -ErrorAction Stop).LastRunTime
    Start-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction Stop
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
      Start-Sleep -Milliseconds 500
      $task = Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction Stop
      $info = Get-ScheduledTaskInfo -TaskPath '\' -TaskName $taskName -ErrorAction Stop
      if ($task.State -eq 'Ready' -and $info.LastRunTime -ne $before) { return $info.LastTaskResult }
    } while ($clock.Elapsed.TotalSeconds -lt 300)
    throw 'FLEET_WSL_CLEANUP_TIMEOUT'
  } finally {
    $task = Get-ScheduledTask -TaskPath '\' -TaskName $taskName -ErrorAction Stop
    if ($task.State -in @('Running','Queued')) { Stop-ScheduledTask -InputObject $task -ErrorAction Stop }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false -ErrorAction Stop
  }
}

function Get-FleetWslScratchTasks([string]$operationId) {
  if ($operationId -cnotmatch '^[0-9a-f]{32}$') { return }
  Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskPath -ceq '\' -and $_.TaskName -cmatch ('^WhimwrenFleetWsl-' + $operationId + '-[0-9a-f]{32}-(?:probe|remove)$') }
}

function Wait-FleetWslScratchTask($task) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($task.State -in @('Running','Queued')) {
    if ($clock.Elapsed.TotalSeconds -ge 300) { throw 'FLEET_WSL_SCRATCH_TASK_STILL_RUNNING' }
    Start-Sleep -Milliseconds 500
    $task = Get-ScheduledTask -TaskName $task.TaskName -TaskPath '\' -ErrorAction Stop
  }
}

function Clear-FleetWslScratchTasks([string]$operationId) {
  foreach ($task in @(Get-FleetWslScratchTasks $operationId)) {
    if (@($task.Actions).Count -ne 1 -or $task.Actions[0].Execute -ine 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -or
        $task.Actions[0].Arguments -cnotmatch '^-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/]+=*$' -or
        $task.Principal.LogonType -ne 'S4U') { throw 'FLEET_WSL_TASK_REFUSED' }
    Wait-FleetWslScratchTask $task
    Unregister-ScheduledTask -InputObject $task -Confirm:$false -ErrorAction Stop
  }
  if (@(Get-FleetWslScratchTasks $operationId).Count) { throw 'FLEET_WSL_SCRATCH_TASK_STILL_PRESENT' }
}

function Get-FleetSharedWslState($rows, [string]$operationId) {
  foreach ($row in @($rows | Where-Object { $_.kind -ceq 'shared-candidate' })) {
    $code = Invoke-FleetOwnedWsl $row 'probe' $operationId
    if ($code -eq 10) { return 'pending' }
    if ($code -ne 0) { throw 'FLEET_SHARED_WSL_READBACK_REFUSED' }
  }
  'complete'
}

function Remove-FleetWslProducts($rows, [string]$operationId, [scriptblock]$Terminate) {
  # Every row is tried; all refusals are reported together so one round shows every row that will not clean.
  $wslCleanupOperatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $refused = [Collections.Generic.List[object]]::new()
  $firstError = $null
  foreach ($row in $rows) {
    if ($row.kind -ceq 'retained') { continue }
    $code = $null
    try {
      Assert-FleetLocalPath $row.basePath
      if ($row.kind -ceq 'dedicated') { Assert-FleetLocalPath (Join-Path $row.basePath 'ext4.vhdx') }
      $code = Invoke-FleetOwnedWsl $row 'remove' $operationId $Terminate
      if ($code -ne 0) { throw 'FLEET_WSL_CLEANUP_REFUSED' }
      $after = @(Get-FleetWslInventory $row.ownerSid (Get-FleetProfileDirectory $row.ownerSid) (Get-Key $row 'recordedDirectory') |
        Where-Object { $_.name -ieq $row.name })
      if ($row.kind -ceq 'dedicated') {
        if ($after.Count -or (Get-FleetPathItem (Join-Path $row.basePath 'ext4.vhdx'))) { throw 'FLEET_DEDICATED_WSL_STILL_PRESENT' }
      } elseif ($after.Count -ne 1 -or $after[0].id -cne $row.id -or $after[0].basePath -ine $row.basePath) {
        throw 'FLEET_SHARED_WSL_REGISTRATION_CHANGED'
      }
    } catch {
      if ($null -eq $firstError) { $firstError = $_.Exception }
      $message = [string]$_.Exception.Message
      $rowCode = if ($message -cmatch '^([A-Z][A-Z0-9_]+)') { $Matches[1] } else { 'FLEET_WSL_CLEANUP_REFUSED' }
      $owner = if ([string]$row.ownerSid -ceq $wslCleanupOperatorSid) { 'operator' } else { 'companion' }
      $refused.Add(@{ owner = $owner; name = $row.name; kind = $row.kind; path = $row.basePath; exitCode = $code; code = $rowCode })
    }
  }
  if ($refused.Count) {
    $failure = [InvalidOperationException]::new([string]$refused[0].code)
    foreach ($key in @($firstError.Data.Keys)) { $failure.Data[$key] = $firstError.Data[$key] }
    $failure.Data['FleetWslCleanupRows'] = $refused.ToArray()
    throw $failure
  }
}

# A denied or unreadable observation may never classify a host as clean.
# $OperatorSid: whose WSL registrations count as the operator's (fleet-facts.mjs passes install\companion-account.json's operatorSid:
# the probe runs as SYSTEM). Not given: the caller's own, as the elevated stage always read it.
function Get-FleetInventory([Collections.Generic.List[object]]$Diagnostics, [string]$OperatorSid) {
  $residue = [Collections.Generic.List[string]]::new()
  $unknown = [Collections.Generic.List[string]]::new()
  function Add-Unknown([string]$name, $failure, [string]$code) {
    $unknown.Add($name)
    if ($null -ne $Diagnostics) { $Diagnostics.Add(@{name=$name; code=$code; error=(Get-FleetDebugErrorDetails $failure)}) }
  }
  $companionWslFailure = $null
  $operatorWslFailure = $null
  $companionWsl = $null
  $companionOwnerSid = $null
  $companionHiveUnloadable = $null
  $wsl = @()
  try {
    foreach ($service in @(Get-FleetServices)) {
      $residue.Add('service:' + $service.Name)
    }
  } catch { Add-Unknown 'SERVICES' $_ }
  $paths = @($FleetResources.ciRoot) + @($FleetResources.controlEntries + @($FleetResources.controlKey) | ForEach-Object { Join-Path $FleetResources.controlRoot $_ })
  foreach ($root in $paths) {
    try {
      Assert-FleetLocalPath $root
      if ($null -ne (Get-FleetPathItem $root)) { $residue.Add('directory:' + $root) }
    } catch { Add-Unknown 'DIRECTORY' $_ }
  }
  $operator = $null
  try {
    $operator = $(if ($OperatorSid) { $OperatorSid } else { [Security.Principal.WindowsIdentity]::GetCurrent().User.Value })
    $wsl += @(Get-FleetWslInventory $operator (Get-FleetProfileDirectory $operator))
    # Only the companion profile is rebuilt: an operator hive that does not load is not zero rows, it is unknown.
    if ($script:FleetHiveUnloadable[$operator]) { throw 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE:REG_LOAD_APP_KEY_1009' }
  } catch { $operatorWslFailure = Get-FleetWslInventoryFailureCode $_.Exception; Add-Unknown 'OPERATOR_WSL' $_ }
  try {
    $tasks = @(Get-FleetTasks)
    foreach ($task in $tasks) { $residue.Add('task:' + $task.TaskName) }
  } catch { Add-Unknown 'TASKS' $_ }
  try {
    $rules = @(Get-FleetFirewallRules)
    foreach ($rule in $rules) { $residue.Add('firewall:' + $rule.Name) }
  } catch { Add-Unknown 'FIREWALL' $_ }
  try {
    foreach ($account in @(Get-LocalUser -ErrorAction Stop | Where-Object { $_.Name -iin @($FleetResources.account,$FleetResources.controller) })) {
      $residue.Add('account:' + $account.Name)
      if ($account.Name -ieq $FleetResources.account) {
        try {
          $companionOwnerSid = $account.SID.Value
          $profile = Get-FleetProfileDirectory $companionOwnerSid
          $companionWsl = Read-FleetCompanionWslRecord $companionOwnerSid $Diagnostics
          $directory = if ($companionWsl) { [IO.Path]::GetDirectoryName($companionWsl.target) }
          # A shared-name distribution under the companion account holds Owner data: keep it and only name it.
          $wsl += @(Get-FleetWslInventory $companionOwnerSid $profile $directory | ForEach-Object {
            if ($_.kind -ceq 'shared-candidate') {
              $_.kind = 'retained'
              if ($null -ne $Diagnostics) {
                $Diagnostics.Add(@{ name = 'COMPANION_SHARED_WSL'; code = 'FLEET_COMPANION_SHARED_WSL_RETAINED'; target = (Protect-FleetDebugText ([string]$_.basePath)) })
              }
            }
            $_ })
            # A companion read that only walked through the protected copy (or an original retry) still owes its
            # root-cause evidence: name it here so the failure record and the verdict both carry it.
            if ($script:FleetHiveCopyReads[$companionOwnerSid]) {
              if ($null -ne $Diagnostics) {
                $Diagnostics.Add(@{ name = 'COMPANION_HIVE_COPY'; code = 'FLEET_WSL_OWNER_HIVE_COPY_READ'; evidence = $script:FleetHiveCopyReads[$companionOwnerSid] })
              }
            }
            # The unloadable fact: zero rows were counted for the companion and the cleanup rebuilds its profile.
            $companionHiveUnloadable = $script:FleetHiveUnloadable[$companionOwnerSid]
            if ($companionHiveUnloadable -and $null -ne $Diagnostics) {
              $Diagnostics.Add(@{ name = 'COMPANION_HIVE_UNLOADABLE'; code = 'FLEET_WSL_OWNER_HIVE_UNLOADABLE'; evidence = $companionHiveUnloadable.evidence })
            }
        } catch {
          $companionWslFailure = Get-FleetWslInventoryFailureCode $_.Exception
          Add-Unknown 'COMPANION_WSL' $_ $companionWslFailure
        }
      }
    }
  } catch { Add-Unknown 'ACCOUNTS' $_ }
  # A shared-name registration whose disk file is gone cannot hold any product: keep the registration and only name it.
  foreach ($registration in @($wsl | Where-Object { $_.kind -ceq 'shared-candidate' })) {
    try {
      if ($null -eq (Get-FleetPathItem (Join-Path $registration.basePath 'ext4.vhdx'))) {
        $registration.kind = 'retained'
        if ($null -ne $Diagnostics) {
          $Diagnostics.Add(@{ name = 'SHARED_WSL_DISK'; code = 'FLEET_SHARED_WSL_DISK_ABSENT_RETAINED'; target = (Protect-FleetDebugText ([string]$registration.basePath)) })
        }
      }
    } catch { Add-Unknown 'SHARED_WSL_DISK' $_ }
  }
  foreach ($registration in $wsl) {
    if ($registration.kind -ceq 'dedicated') { $residue.Add('wsl:' + $registration.ownerSid + ':' + $registration.name) }
  }
  @{ complete = $unknown.Count -eq 0; residue = $residue.ToArray(); unknown = $unknown.ToArray()
    companionWslFailure = $companionWslFailure; operatorWslFailure = $operatorWslFailure; companionWsl = $companionWsl; companionSid = $companionOwnerSid; wsl = $wsl
    companionHiveUnloadable = $companionHiveUnloadable; operatorSid = $operator }
}

function Test-FleetOldConnectionSidecar {
  $null -ne (Get-FleetPathItem (Join-Path $FleetResources.ciRoot $FleetResources.admissionAssets[1]))
}

function Get-FleetProductEntryAttributes([string]$longPath) {
  $attributes = [IO.File]::GetAttributes($longPath)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw ('FLEET_RESOURCE_REPARSE_POINT:' + $longPath.Substring(4))
  }
  $attributes
}

# Walk every entry to refuse links, collecting only entries that need -Force
# behavior before the native delete.
function Get-FleetReadOnlyProductEntries([string]$longPath) {
  $stack = [Collections.Generic.Stack[string]]::new()
  $stack.Push($longPath)
  while ($stack.Count) {
    $entry = $stack.Pop()
    $attributes = Get-FleetProductEntryAttributes $entry
    if ($attributes -band [IO.FileAttributes]::Directory) {
      foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($entry)) { $stack.Push($child) }
    }
    if ($attributes -band [IO.FileAttributes]::ReadOnly) { $entry }
  }
}

# Collect only paths with reserved product names. Refuse nested links before
# deleting anything, including a link in a historical kept root.
function Get-FleetProductPaths {
  $root = $FleetResources.ciRoot
  Assert-FleetLocalPath $root -ExtendedPath
  $longRoot = '\\?\' + $root
  $kept = if ($null -ne (Get-FleetLongPathAttributes $longRoot)) {
    foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($longRoot)) {
      $candidate = [IO.Path]::GetFileName($child)
      if ($candidate -imatch $FleetResources.keptRootPattern) { $child.Substring(4) }
      elseif ($candidate -like 'resident-uninstalled-*') { throw 'FLEET_KEPT_ROOT_NAME_REFUSED' }
    }
  }
  $paths = @($FleetResources.ciDirectories + $FleetResources.distributionDirectories | ForEach-Object { [IO.Path]::Combine($root, $_) }) +
    @($FleetResources.controlEntries | ForEach-Object { [IO.Path]::Combine($FleetResources.controlRoot, $_) }) + @($kept)
  foreach ($path in $paths) {
    Assert-FleetLocalPath $path -ExtendedPath
    $longPath = '\\?\' + $path
    if ($null -eq (Get-FleetLongPathAttributes $longPath)) { continue }
    $null = Get-FleetReadOnlyProductEntries $longPath
    $path
  }
}

function Remove-FleetProductPaths([string[]]$paths = @(Get-FleetProductPaths)) {
  foreach ($path in $paths) {
    Assert-FleetLocalPath $path -ExtendedPath
    $longPath = '\\?\' + $path
    foreach ($entry in @(Get-FleetReadOnlyProductEntries $longPath)) {
      Assert-FleetLocalPath ($entry.Substring(4)) -ExtendedPath
      $attributes = Get-FleetProductEntryAttributes $entry
      [IO.File]::SetAttributes($entry, ($attributes -band (-bnot [IO.FileAttributes]::ReadOnly)))
    }
    if ((Get-FleetProductEntryAttributes $longPath) -band [IO.FileAttributes]::Directory) { [IO.Directory]::Delete($longPath, $true) }
    else { [IO.File]::Delete($longPath) }
    if ($null -ne (Get-FleetLongPathAttributes $longPath)) { throw ('FLEET_PRODUCT_PATH_STILL_PRESENT:' + $path) }
  }
}

function Get-FleetResidentSid {
  $sha1 = [Security.Cryptography.SHA1]::Create()
  try { $bytes = $sha1.ComputeHash([Text.Encoding]::Unicode.GetBytes($FleetResources.services[0].ToUpperInvariant())) }
  finally { $sha1.Dispose() }
  'S-1-5-80-' + ((0..4 | ForEach-Object { [BitConverter]::ToUInt32($bytes, $_ * 4) }) -join '-')
}

# The resident SID's rules on the CI root (none when the root is gone): one reading for the test, the removal and the preflight.
function Get-FleetResidentRootAceRules {
  $root = $FleetResources.ciRoot
  Assert-FleetLocalPath $root
  if ($null -eq (Get-FleetPathItem $root)) { return }
  $sid = Get-FleetResidentSid
  $acl = Get-Acl -LiteralPath $root -ErrorAction Stop
  @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -ceq $sid })
}

function Test-FleetResidentRootAce { @(Get-FleetResidentRootAceRules).Count -gt 0 }

function Remove-FleetResidentRootAce {
  $rules = @(Get-FleetResidentRootAceRules)
  if (-not $rules.Count) { return }
  $root = $FleetResources.ciRoot
  $acl = Get-Acl -LiteralPath $root -ErrorAction Stop
  foreach ($rule in $rules) {
    # The preflight refuses an inherited rule before anything is deleted; this is the second gate.
    if ($rule.IsInherited) { throw 'FLEET_RESIDENT_ACE_INHERITED' }
    $acl.RemoveAccessRuleSpecific($rule)
  }
  Set-Acl -LiteralPath $root -AclObject $acl -ErrorAction Stop
  if (Test-FleetResidentRootAce) { throw 'FLEET_RESIDENT_ACE_STILL_PRESENT' }
}

function Get-FleetCarryDirectory($context) {
  if ($context.operationId -cnotmatch '^[0-9a-f]{32}$') { throw 'FLEET_OPERATION_ID_REFUSED' }
  Join-Path $FleetResources.journalRoot ('connection-' + $context.operationId)
}

function Remove-FleetCompletedCarry($context) {
  $carry = Get-FleetCarryDirectory $context
  Assert-FleetLocalPath $carry
  if ($null -eq (Get-FleetPathItem $carry)) { return }
  Assert-FleetJournalRoot $carry
  $names = @($FleetResources.stagedTokens.Values) + @('metadata.json')
  $allowed = $names + @($names | ForEach-Object { $_ + '.pending' })
  $items = @(Get-ChildItem -LiteralPath $carry -Force -ErrorAction Stop)
  foreach ($item in $items) {
    if ($item.Name -cnotin $allowed -or $item.PSIsContainer -or $item.LinkType) { throw 'FLEET_REINSTALL_CARRY_CONTENT_REFUSED' }
    Assert-FleetLocalPath $item.FullName
  }
  foreach ($item in $items) { [IO.File]::Delete($item.FullName) }
  [IO.Directory]::Delete($carry)
}

function Get-FleetConnectionCarrier([string]$path) {
  Assert-FleetLocalPath $path
  $item = Get-FleetPathItem $path
  if ($null -ne $item -and ($item.PSIsContainer -or $item.LinkType -or $item.Length -lt 1 -or $item.Length -gt 65536)) {
    throw 'FLEET_CONNECTION_CARRIER_REFUSED'
  }
  $item
}

function Save-FleetConnectionCarriers($context) {
  $carry = Get-FleetCarryDirectory $context
  Assert-FleetJournalRoot $carry
  # The two native secrets outside the resident stay in place. Only the
  # per-resident carriers need opaque copies before the directory is removed.
  foreach ($path in @((Join-Path $FleetResources.ciRoot $FleetResources.admissionAssets[0]), (Join-Path $FleetResources.controlRoot $FleetResources.controlKey))) {
    if ($null -eq (Get-FleetConnectionCarrier $path)) { throw 'FLEET_REQUIRED_CONNECTION_CARRIER_MISSING' }
  }
  $liveReceipt = $null
  $saved = $null
  if ($context['recoveryCarrierReceiptSha256']) {
    $file = Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json'
    $proof = Read-FleetRecoveryEvidence $file 1MB
    if ($proof.sha256 -cne $context.recoveryCarrierReceiptSha256) { throw 'FLEET_STALE_REINSTALL_SOURCE_CHANGED' }
    $liveReceipt = $proof.value
    $saved = Read-FleetConnectionJson (Join-Path $carry 'metadata.json')
  }
  foreach ($relative in $FleetResources.stagedTokens.Keys) {
    $name = $FleetResources.stagedTokens[$relative]
    $target = Join-Path $carry $name
    $carried = Get-FleetConnectionCarrier $target
    if ($context['debugBaseSha256'] -and $null -ne $carried -and
        (Get-FleetPathItem (Join-Path $carry 'metadata.json'))) { continue }
    $source = Get-FleetConnectionCarrier (Join-Path $FleetResources.ciRoot $relative)
    if ($null -eq $source -and $null -eq $carried) { $source = Get-FleetConnectionCarrier (Join-Path $FleetResources.ciRoot ('first-install\credentials\' + $name)) }
    if ($null -eq $source) {
      if ($null -ne $carried) { continue }
      # Get-FleetPreservedConnection decides whether the optional heartbeat
      # was registered, using the receipt, facts and protected metadata.
      if ($name -ceq 'resident-upgrade.token') { throw 'FLEET_REQUIRED_CONNECTION_CARRIER_MISSING' }
      continue
    }
    $sourceSha = if ($liveReceipt) { Sha256File $source.FullName }
    if ($sourceSha -and $carried -and $sourceSha -cne (Sha256File $carried.FullName)) {
      $type = if ($name -ceq 'resident-upgrade.token') { 'upgradeToken' } else { 'heartbeatToken' }
      $kind = if ($type -ceq 'upgradeToken') { 'ci-token' } else { 'heartbeat-token' }
      $inputFiles = $context.preflightInput
      $oldPin = Get-FleetCarrierFingerprint $inputFiles.protected.node $inputFiles.fingerprintTool $kind $carried.FullName
      $newPin = Get-FleetCarrierFingerprint $inputFiles.protected.node $inputFiles.fingerprintTool $kind $source.FullName
      $previous = Get-Key $saved $type
      $active = Get-Key $liveReceipt $type
      # Allow the retry after copying a validated replacement and before metadata readback.
      if (($oldPin -cne (Get-Key $previous 'fingerprint') -and $oldPin -cne (Get-Key $active 'fingerprint')) -or
          $newPin -cne (Get-Key $active 'fingerprint') -or
          ($type -ceq 'upgradeToken' -and $newPin -cne (Get-Key (Get-Key $liveReceipt 'upgrader') 'tokenFingerprint'))) {
        throw ('FLEET_PRESERVED_CARRIER_REFUSED:' + $type)
      }
    }
    # Move through a private pending name so a terminated Copy cannot become
    # the next attempt's accepted carrier.
    $pending = $target + '.pending'
    Assert-FleetLocalPath $pending
    [IO.File]::Delete($pending)
    [IO.File]::Copy($source.FullName, $pending, $false)
    if ($null -eq $carried) { [IO.File]::Move($pending, $target) }
    else { [IO.File]::Replace($pending, $target, [NullString]::Value) }
    if ($null -eq (Get-FleetConnectionCarrier $target) -or
        ($sourceSha -and (Sha256File $target) -cne $sourceSha)) { throw 'FLEET_CREDENTIAL_CARRY_READBACK_REFUSED' }
  }
  $carry
}

# ---- d81efffe: the companion profile rebuild (the hive no longer loads; the account and its SID stay) ----
# Preflight (before anything is stopped): every refusal in one answer. Write section (after the writers stopped,
# before the WSL and product steps): evidence copy, companion-gh carried, the registrar's rebuild-profile verb through
# the context seam, companion-gh placed back and checked offline, the carried copy removed. The carried record makes
# every step resumable: a run cut anywhere finds the record and goes on from it.
$FleetCompanionProfileRebuildContract = 'whimwren.independent-ci.companion-profile-rebuild/1'

function Get-FleetCompanionGhDirectory([string]$profile) {
  # companionLogin is <companion-gh>\gh\hosts.yml: the carried folder is two levels up (one source for the path).
  Join-Path $profile (Split-Path -Parent (Split-Path -Parent $FleetResources.companionLogin))
}

function Get-FleetCompanionProfileCarry($context) { Join-Path (Get-FleetCarryDirectory $context) 'companion-profile' }

function Read-FleetCompanionProfileRebuildRecord($context) {
  if ([string]$context['operationId'] -cnotmatch '^[0-9a-f]{32}$') { return }
  $file = Join-Path (Get-FleetCompanionProfileCarry $context) 'rebuild.json'
  Assert-FleetLocalPath $file
  $item = Get-FleetPathItem $file
  if ($null -eq $item) { return }
  $record = $null
  if (-not $item.PSIsContainer -and -not $item.LinkType) {
    try { $record = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($file)) } catch { $record = $null }
  }
  if ((Get-Key $record 'contract') -cne $FleetCompanionProfileRebuildContract -or
      [string](Get-Key $record 'sid') -cnotmatch '^S-1-5-21-\d+-\d+-\d+-\d+$' -or
      [string](Get-Key $record 'profileDirectory') -cnotmatch '^[A-Z]:\\' -or (Get-Key $record 'ghPresent') -isnot [bool]) {
    throw 'COMPANION_PROFILE_REBUILD_RECORD_REFUSED'
  }
  $record
}

# The account values the registrar's rebuild-profile guard holds (RegistrarCore.RebuildProfileGuard): the comment
# prepare-account wrote, Administrators membership, the caller, a local account. Tests stand in for this function.
function Get-FleetCompanionAccountFacts([string]$sid) {
  $user = Get-LocalUser -SID $sid -ErrorAction Stop
  $administrator = $false
  $entry = [ADSI]('WinNT://' + [Environment]::MachineName + '/' + $user.Name + ',user')
  foreach ($group in @($entry.psbase.Invoke('Groups'))) {
    $bytes = $group.GetType().InvokeMember('objectSid', 'GetProperty', $null, $group, $null)
    if ((New-Object Security.Principal.SecurityIdentifier($bytes, 0)).Value -ceq 'S-1-5-32-544') { $administrator = $true }
  }
  # Get-LocalUser answers from the local account database only: an account it finds is local.
  @{ comment = [string]$user.Description; administrator = $administrator; local = $true
    caller = ($sid -ceq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) }
}

# The prefix of the comment prepare-account writes, read from the registrar source in this package (one constant).
# B7: an account an older prepare-account made carries the registrar's old-brand prefix (LegacyPrepareCommentPrefix); given
# that account's comment, the prefix it starts with is answered, else today's prefix.
function Get-FleetCompanionPrepareCommentPrefix([string]$Comment) {
  $source = Join-Path $PSScriptRoot '..\..\windows\CompanionTaskRegistrar.cs'
  $text = [IO.File]::ReadAllText($source)
  $found = [regex]::Match($text, 'public const string PrepareCommentPrefix = "([^"]+)";')
  if (-not $found.Success) { throw 'COMPANION_PREPARE_PREFIX_UNREADABLE' }
  $legacy = [regex]::Match($text, 'public const string LegacyPrepareCommentPrefix = "([^"]+)";')
  if ($Comment -and $legacy.Success -and $Comment.StartsWith($legacy.Groups[1].Value, [StringComparison]::Ordinal)) { return $legacy.Groups[1].Value }
  $found.Groups[1].Value
}

# The companion's hive is loaded anywhere: under HKU (a logon) or any hivelist entry whose file lies in the profile.
function Test-FleetHiveLoaded([string]$sid, [string]$profile) {
  $users = [Microsoft.Win32.Registry]::Users.OpenSubKey($sid)
  if ($null -ne $users) { $users.Dispose(); return $true }
  $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\hivelist')
  if ($null -eq $key) { return $false }
  try {
    $inside = $(if ($profile.Length -gt 1 -and $profile[1] -ceq ':') { $profile.Substring(2) } else { $profile }).TrimEnd('\') + '\'
    foreach ($name in $key.GetValueNames()) {
      if ($name.StartsWith('\REGISTRY\USER\' + $sid, [StringComparison]::OrdinalIgnoreCase)) { return $true }
      $file = $key.GetValue($name) -as [string]
      if ($file -and $file.IndexOf($inside, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    }
  } finally { $key.Dispose() }
  $false
}

# Every *.vhdx anywhere in the profile. Links are not followed. Any directory that cannot be listed (access denied
# included) makes the scan incomplete: an unreadable directory is never read as "no disk there".
function Get-FleetProfileVhdxScan([string]$root) {
  $paths = [Collections.Generic.List[string]]::new()
  $complete = $true
  $longRoot = '\\?\' + $root.TrimEnd('\')
  if (-not [IO.Directory]::Exists($longRoot)) { return @{ complete = $true; paths = @() } }
  $pending = [Collections.Generic.Stack[string]]::new()
  $pending.Push($longRoot)
  while ($pending.Count) {
    $directory = $pending.Pop()
    try {
      foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
        $attributes = [IO.File]::GetAttributes($entry)
        if ($attributes -band [IO.FileAttributes]::Directory) {
          if (-not ($attributes -band [IO.FileAttributes]::ReparsePoint)) { $pending.Push($entry) }
        } elseif ($entry.EndsWith('.vhdx', [StringComparison]::OrdinalIgnoreCase)) { $paths.Add($entry.Substring(4)) }
      }
    } catch { $complete = $false }
  }
  @{ complete = $complete; paths = $paths.ToArray() }
}

# d81efffe: WSL2 leaves a paging disk swap.vhdx in a GUID directory under the launching user's %TEMP% when the virtual
# machine did not shut down cleanly. Inside the companion's own profile that shape -- name exactly swap.vhdx, a GUID
# parent, a <profile>\AppData\Local\Temp grandparent (case-insensitive; the field's are upper case) -- is a stale
# residue of the profile's temp, not a data disk: the three shape tests here decide the shape, Get-FleetProfileVhdxState
# decides stale vs in use. Any other vhdx is data and stays a refusal.
function Test-FleetStaleSwapVhdx([string]$path, [string]$profile) {
  if ((Split-Path -Leaf $path) -cne 'swap.vhdx') { return $false }
  $parent = Split-Path -Parent $path
  if ([IO.Path]::GetFileName($parent) -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') { return $false }
  $grandparent = Split-Path -Parent $parent
  [string]::Equals([IO.Path]::GetFullPath($grandparent), [IO.Path]::GetFullPath((Join-Path $profile 'AppData\Local\Temp')),
    [StringComparison]::OrdinalIgnoreCase)
}

# The exclusive-open probe, three states: 'free' when nothing holds the disk (a stale residue may go with the
# profile; opened for reading alone, so no write right and no read-only attribute matters); 'in-use' when a sharing
# or lock violation (Win32 32/33) shows a process still holds it; 'gone' when the file vanished since the scan
# (FileNotFound / DirectoryNotFound: no item, not stale); 'probe-failed' for any other error. The handle always
# closes again, in the finally.
function Get-FleetProfileVhdxState([string]$path) {
  $handle = $null
  try {
    $handle = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
    'free'
  } catch {
    # In use when the Win32 error is a sharing or lock violation (32/33); gone when the file no longer exists.
    # PowerShell 5.1 wraps a .NET method failure (MethodInvocationException) and the Win32 code is not always in
    # the IOException's HResult, so the whole exception chain is searched: the low HRESULT word and the native
    # code of every IOException, the native code of every Win32Exception. Anything else is a probe failure.
    $exception = $_.Exception; if ($null -eq $exception) { $exception = $_ }
    $state = 'probe-failed'
    $cursor = $exception
    $depth = 0
    while ($null -ne $cursor -and $depth -lt 8) {
      if ($cursor -is [IO.FileNotFoundException] -or $cursor -is [IO.DirectoryNotFoundException]) { $state = 'gone'; break }
      if ($cursor -is [IO.IOException] -and ((($cursor.HResult -band 0xFFFF) -in @(32, 33)) -or ($cursor.NativeErrorCode -in @(32, 33)))) { $state = 'in-use'; break }
      if ($cursor -is [ComponentModel.Win32Exception] -and $cursor.NativeErrorCode -in @(32, 33)) { $state = 'in-use'; break }
      $cursor = $cursor.InnerException; $depth++
    }
    $state
  } finally { if ($null -ne $handle) { $handle.Dispose() } }
}

# The companion-gh tree as opaque files: relative directories and files, no link anywhere (a link refuses).
function Get-FleetCompanionGhEntries([string]$gh) {
  $directories = [Collections.Generic.List[string]]::new()
  $files = [Collections.Generic.List[string]]::new()
  $longRoot = '\\?\' + $gh.TrimEnd('\')
  if ([IO.File]::GetAttributes($longRoot) -band [IO.FileAttributes]::ReparsePoint) { throw 'COMPANION_GH_NOT_CARRIABLE' }
  $pending = [Collections.Generic.Stack[string]]::new()
  $pending.Push($longRoot)
  while ($pending.Count) {
    $directory = $pending.Pop()
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
      $attributes = [IO.File]::GetAttributes($entry)
      if ($attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'COMPANION_GH_NOT_CARRIABLE' }
      $relative = $entry.Substring($longRoot.Length + 1)
      if ($attributes -band [IO.FileAttributes]::Directory) { $directories.Add($relative); $pending.Push($entry) }
      else { $files.Add($relative) }
    }
  }
  @{ directories = $directories.ToArray(); files = $files.ToArray() }
}

function Get-FleetSharedReadSha256([string]$path) {
  $stream = [IO.FileStream]::new($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  $hash = [Security.Cryptography.SHA256]::Create()
  try { @{ sha256 = (-join ($hash.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') })); length = $stream.Length } }
  finally { $hash.Dispose(); $stream.Dispose() }
}

# Byte copy through a shared read (the source may be open elsewhere), the target created new or replaced; the
# target's sha256 must equal the source's.
function Copy-FleetFileVerified([string]$source, [string]$target) {
  $before = Get-FleetSharedReadSha256 $source
  $in = [IO.FileStream]::new($source, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  try {
    $out = [IO.FileStream]::new($target, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None, 65536, [IO.FileOptions]::WriteThrough)
    try { $in.CopyTo($out); $out.Flush($true) } finally { $out.Dispose() }
  } finally { $in.Dispose() }
  $after = Get-FleetSharedReadSha256 $target
  if ($after.sha256 -cne $before.sha256) { throw 'COMPANION_PROFILE_COPY_READBACK_REFUSED' }
  $before
}

# The companion-gh folder can be carried whole: absent (nothing to carry), or every entry a plain directory or a
# file this process can open for reading.
function Test-FleetCompanionGhCarriage([string]$gh) {
  try {
    if (-not [IO.Directory]::Exists('\\?\' + $gh.TrimEnd('\'))) { return $true }
    $entries = Get-FleetCompanionGhEntries $gh
    foreach ($relative in $entries.files) { $null = Get-FleetSharedReadSha256 ('\\?\' + (Join-Path $gh $relative)) }
    $true
  } catch { $false }
}

# The profile directory the node profile pins for the companion: the install receipt's node.ownerProfileDirectory, but only
# while node.ownerSid is the companion's own SID (-ceq). A receipt of another SID is stale: no pin (empty). No receipt: no pin.
# An unreadable receipt throws.
function Get-FleetCompanionProfilePin([string]$sid) {
  $node = Get-Key (Read-FleetInstallReceipt (Join-Path $FleetResources.ciRoot 'resident\install\install-receipt.json')) 'node'
  if ([string](Get-Key $node 'ownerSid') -cne $sid) { return '' }
  [string](Get-Key $node 'ownerProfileDirectory')
}

# Preflight: every item that does not fit, in one answer (nothing has been stopped yet). $record is the carried
# rebuild record of a cut-off run (or null); its profile path wins over the registry, which may already be empty.
# 25282558 (PLAN-ringwalk section 3): read (Get-FleetCompanionProfileRebuildFacts, touches the system), then judge
# (Test-FleetCompanionProfileRebuildFacts, a pure function of those facts).
function Get-FleetCompanionProfileRebuildRefusals($context, [string]$sid, [string]$profile, $record) {
  # d81efffe: cleared at the top of every preflight, so a rerun of the same context carries no earlier value.
  $context['staleSwapVhdx'] = $null
  $facts = Get-FleetCompanionProfileRebuildFacts $context $sid $profile $record
  # A stale WSL swap.vhdx of the profile's own temp that is free to open goes with the profile: recorded for the evidence.
  $stale = @(@($facts.profileVhdx.entries) | Where-Object { $_ -and $_.swap -and $_.state -ceq 'free' } | ForEach-Object { $_.path })
  if ($stale.Count) { $context['staleSwapVhdx'] = $stale }
  Test-FleetCompanionProfileRebuildFacts $facts
}

# The facts the rebuild judgement reads, each {ok, ...} where a read can fail (the shapes of Get-FleetNodeFacts).
function Get-FleetCompanionProfileRebuildFacts($context, [string]$sid, [string]$profile, $record) {
  $facts = [ordered]@{ seamsMissing = @(@('rebuildCompanionProfile', 'checkCompanionGhOffline') | Where-Object { -not $context[$_] }); profile = $profile
    record = [bool]$record; rebuilt = $false; companionAccount = [ordered]@{ ok = $false }; profilePin = $null; hiveLoaded = $null; profileVhdx = $null; ghCarriable = $null }
  try {
    $account = Get-FleetCompanionAccountFacts $sid
    $facts.companionAccount = [ordered]@{ ok = $true; comment = [string]$account.comment; commentPrefix = (Get-FleetCompanionPrepareCommentPrefix ([string]$account.comment))
      administrator = [bool]$account.administrator; caller = [bool]$account.caller; local = [bool]$account.local }
  } catch { $facts.companionAccount = [ordered]@{ ok = $false } }
  if (-not $profile) { return $facts }
  # The pin is read here, before anything is stopped or moved, on first run and resume alike (the verb gets the pin).
  try { $facts.profilePin = [ordered]@{ ok = $true; profileDirectory = [string](Get-FleetCompanionProfilePin $sid) } } catch { $facts.profilePin = [ordered]@{ ok = $false } }
  $facts.rebuilt = [bool]($record -and $null -ne (Get-FleetPathItem (Join-Path (Get-FleetCompanionProfileCarry $context) 'rebuilt.json')))
  if (-not $facts.rebuilt) {
    try { $facts.hiveLoaded = [ordered]@{ ok = $true; loaded = [bool](Test-FleetHiveLoaded $sid $profile) } } catch { $facts.hiveLoaded = [ordered]@{ ok = $false } }
    $scan = Get-FleetProfileVhdxScan $profile
    # A stale swap.vhdx is probed (free, in-use, gone, or a probe error); any other vhdx is only named.
    $facts.profileVhdx = [ordered]@{ complete = [bool]$scan.complete; entries = @(@($scan.paths) | ForEach-Object {
      $swap = [bool](Test-FleetStaleSwapVhdx $_ $profile)
      [ordered]@{ path = [string]$_; swap = $swap; state = $(if ($swap) { [string](Get-FleetProfileVhdxState $_) } else { $null }) } }) }
  }
  if (-not $record) { $facts.ghCarriable = [bool](Test-FleetCompanionGhCarriage (Get-FleetCompanionGhDirectory $profile)) }
  $facts
}

# Pure: the items the rebuild refuses, in order, from Get-FleetCompanionProfileRebuildFacts' facts. No system read here.
function Test-FleetCompanionProfileRebuildFacts($facts) {
  $items = [Collections.Generic.List[string]]::new()
  foreach ($seam in @($facts.seamsMissing)) { if ($seam) { $items.Add('REBUILD_SEAM_MISSING:' + $seam) } }
  if (-not $facts.profile) { $items.Add('PROFILE_PATH_UNKNOWN') }
  $account = $facts.companionAccount
  if (-not $account.ok) { $items.Add('ACCOUNT_FACTS_UNREADABLE') } else {
    if (-not ([string]$account.comment).StartsWith([string]$account.commentPrefix, [StringComparison]::Ordinal)) { $items.Add('ACCOUNT_NOT_MADE_BY_PREPARE') }
    if ($account.administrator) { $items.Add('COMPANION_ACCOUNT_IS_ADMINISTRATOR') }
    if ($account.caller) { $items.Add('COMPANION_ACCOUNT_IS_THE_CALLER') }
    if (-not $account.local) { $items.Add('COMPANION_ACCOUNT_NOT_LOCAL') }
  }
  if ($facts.profile) {
    $pin = $facts.profilePin
    if (-not $pin.ok) { $items.Add('PROFILE_PIN_UNREADABLE') }
    elseif ($pin.profileDirectory -and -not [string]::Equals($pin.profileDirectory, $facts.profile, [StringComparison]::OrdinalIgnoreCase)) { $items.Add('PROFILE_PIN_DIFFERS') }
  }
  # Only while the verb still has to delete the profile: what it would delete must hold no disk and no live hive.
  if ($facts.profile -and -not $facts.rebuilt) {
    if (-not $facts.hiveLoaded.ok) { $items.Add('HIVE_STATE_UNREADABLE') } elseif ($facts.hiveLoaded.loaded) { $items.Add('HIVE_STILL_LOADED') }
    if (-not $facts.profileVhdx.complete) { $items.Add('PROFILE_SCAN_INCOMPLETE') }
    # A stale WSL swap.vhdx of the profile's own temp is not a refusal: free to open it goes with the profile; held open it is
    # in use and refuses with its own code; gone since the scan adds no item; any other probe error refuses with its own code.
    # Any other vhdx refuses as before.
    foreach ($entry in @($facts.profileVhdx.entries)) {
      if (-not $entry) { continue }
      if (-not $entry.swap) { $items.Add('VHDX_IN_PROFILE:' + $entry.path); continue }
      if ($entry.state -ceq 'free' -or $entry.state -ceq 'gone') { continue }
      if ($entry.state -ceq 'in-use') { $items.Add('VHDX_IN_USE:' + $entry.path) } else { $items.Add('VHDX_PROBE_FAILED:' + $entry.path) }
    }
  }
  if ($facts.profile -and -not $facts.record -and -not $facts.ghCarriable) { $items.Add('COMPANION_GH_NOT_CARRIABLE') }
  $items.ToArray()
}

# The failure code names the item codes (the part before the first ':'), once each, in order.
function Get-FleetCompanionProfileRebuildCode([string]$code, [string[]]$items) {
  $code + ':' + (@($items | ForEach-Object { ($_ -split ':', 2)[0] } | Select-Object -Unique) -join ',')
}

function Stop-FleetCompanionProfileRebuild([string]$code, [string[]]$items) {
  # The failure code names the item codes; the message also names every path (redacted where it must be).
  $stage = Get-FleetCompanionProfileRebuildCode $code $items
  $failure = [InvalidOperationException]::new($stage + ' items=' + (Protect-FleetDebugText (ConvertTo-Json -InputObject @($items) -Compress)))
  $failure.Data['StageFailureCode'] = $stage
  throw $failure
}

# Step 1: the hive files exactly as found, with their sha256 and the regf/LOG readings, in an admin-only directory
# that outlives the round. evidence.json is written last: present means the copy is whole.
function Save-FleetCompanionHiveEvidence($context, [string]$sid, [string]$profile, $factEvidence) {
  Assert-FleetJournalRoot $FleetResources.evidenceRoot
  $directory = Join-Path $FleetResources.evidenceRoot ('companion-hive-' + $context.operationId)
  Assert-FleetJournalRoot $directory
  $done = Join-Path $directory 'evidence.json'
  Assert-FleetLocalPath $done
  if ($null -ne (Get-FleetPathItem $done)) { return $directory }
  $files = @()
  foreach ($name in @('NTUSER.DAT', 'NTUSER.DAT.LOG1', 'NTUSER.DAT.LOG2')) {
    $source = Join-Path $profile $name
    Assert-FleetLocalPath $source
    if (-not [IO.File]::Exists($source)) { $files += @{ name = $name; present = $false }; continue }
    $copied = Copy-FleetFileVerified $source (Join-Path $directory $name)
    $files += @{ name = $name; present = $true; sha256 = $copied.sha256; length = $copied.length }
  }
  $evidence = [ordered]@{ contract = 'whimwren.independent-ci.companion-hive-evidence/1'; sid = $sid; profileDirectory = $profile
    files = $files; regf = (Get-FleetHiveRegfEvidence (Join-Path $directory 'NTUSER.DAT')); fact = $factEvidence
    staleSwapVhdx = @($context['staleSwapVhdx'] | Where-Object { $null -ne $_ }) }
  [IO.File]::WriteAllText($done, (ConvertTo-Json -InputObject $evidence -Compress -Depth 8))
  $directory
}

# The carried companion-profile folder holds no link and is removed whole.
function Remove-FleetCompanionProfileCarry([string]$carry) {
  Assert-FleetLocalPath $carry
  if (-not [IO.Directory]::Exists($carry)) { return }
  $null = Get-FleetCompanionGhEntries $carry
  [IO.Directory]::Delete($carry, $true)
}

# companion-gh-login.ps1 Get-CompanionGhSddl, the same text: SYSTEM, Administrators and the account, protected.
function Get-FleetCompanionGhSddl([string]$sid) { 'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;' + $sid + ')' }

# Step 4: companion-gh back into the rebuilt profile with companion-gh-login's own ACL, every file byte-identical
# to what was carried.
function Restore-FleetCompanionGh([string]$carried, [string]$gh, [string]$sid, $record) {
  Assert-FleetLocalPath $gh
  $sddl = Get-FleetCompanionGhSddl $sid
  $security = [Security.AccessControl.DirectorySecurity]::new()
  if ([IO.Directory]::Exists($gh)) {
    # A cut-off restore left the folder: set the DACL section only (as companion-gh-login does), never follow a link.
    if ([IO.File]::GetAttributes($gh) -band [IO.FileAttributes]::ReparsePoint) { throw 'COMPANION_GH_FOLDER_IS_A_LINK' }
    $security.SetSecurityDescriptorSddlForm($sddl, [Security.AccessControl.AccessControlSections]::Access)
    [IO.Directory]::SetAccessControl($gh, $security)
  } else {
    $security.SetSecurityDescriptorSddlForm($sddl)
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $gh))
    [void][IO.Directory]::CreateDirectory($gh, $security)
  }
  foreach ($relative in @($record.directories)) { [void][IO.Directory]::CreateDirectory((Join-Path $gh $relative)) }
  foreach ($file in @($record.files)) {
    $copied = Copy-FleetFileVerified (Join-Path $carried $file.path) (Join-Path $gh $file.path)
    if ($copied.sha256 -cne $file.sha256) { throw 'COMPANION_PROFILE_REBUILD_RESTORE_REFUSED' }
  }
}

# d81efffe: the two seam verbs Invoke-FleetCompanionProfileRebuild runs through the lifecycle context, and gh's path reader.
# They live here, not in bootstrap.ps1: bootstrap is the node entry asset (kept small so its release download stays short),
# and Invoke-Stage dot-sources this file, so the context's seams see them.
# The registrar's rebuild-profile verb, run straight so its own exit code is known (Invoke-CompanionRegistrar answers stdout only):
# 0 rebuilt, 2 a guard refused, 1 the delete/create failed or the path changed. Same fixed environment and directory as
# Invoke-CompanionRegistrar. Answers @{ exit; code } with code the verb's JSON code, or $null when it printed none.
function Invoke-FleetCompanionRebuildVerb([string]$exe, [string]$account, [string]$expectedProfile) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $exe; $psi.Arguments = ConvertTo-FleetCommandLine @('rebuild-profile', $account, $expectedProfile)
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.CreateNoWindow = $true
  $psi.WorkingDirectory = 'C:\Windows\System32'
  $psi.EnvironmentVariables.Clear()
  $psi.EnvironmentVariables['SystemRoot'] = 'C:\Windows'; $psi.EnvironmentVariables['windir'] = 'C:\Windows'
  $psi.EnvironmentVariables['SystemDrive'] = 'C:'; $psi.EnvironmentVariables['PATH'] = 'C:\Windows\System32'
  $proc = [Diagnostics.Process]::Start($psi)
  try { $text = $proc.StandardOutput.ReadToEnd(); $proc.WaitForExit(); $exit = [int]$proc.ExitCode } finally { $proc.Dispose() }
  $code = Get-Key (Get-LastJsonLine $text) 'code'
  @{ exit = $exit; code = $(if ($code -is [string] -and $code) { $code } else { $null }) }
}
# companion-gh-login.ps1 -Check -Offline for the companion account (-ProfileDirectory/-AccountSid, as first-install-host's
# Invoke-CompanionGhLogin runs it) with the kit's gh. Answers @{ exit; status }; status is $null when it printed none.
function Invoke-FleetCompanionGhOfflineCheck([string]$script, [string]$ghExe, [string]$profileDirectory, [string]$sid) {
  $run = Invoke-StageChild $PowerShellExe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $script,
    '-Check', '-Offline', '-ProfileDirectory', $profileDirectory, '-AccountSid', $sid, '-GhExe', $ghExe) 900
  $status = if ([string]$run.stdout -match '"status":\s*"([A-Za-z_:,-]+)"') { $Matches[1] } else { $null }
  @{ exit = $run.exit; status = $status }
}
# gh's path: the kit's companion configuration (config.companion, base64 of the companion input) ghExe, the one source.
# The same text as first-install-host.ps1's Get-KitGhExe (test-bootstrap holds them identical). Throws KIT_GH_EXE_REFUSED.
function Get-KitGhExe([string]$kitText) {
  $p = try {
    $k = (New-Object Web.Script.Serialization.JavaScriptSerializer -Property @{ MaxJsonLength = [int]::MaxValue }).DeserializeObject($kitText)
    $c = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject((New-Object Text.UTF8Encoding($false, $true)).GetString([Convert]::FromBase64String([string](Get-Key (Get-Key $k 'config') 'companion'))).TrimStart([char]0xFEFF))
    [string](Get-Key $c 'ghExe')
  } catch { '' }
  if ($p -cnotmatch '^[A-Z]:\\[^"''\r\n;]+\\gh\.exe\z') { throw 'KIT_GH_EXE_REFUSED' }
  $p
}

# d81efffe: the lifecycle seams Invoke-Stage wires onto the context: terminate (as before) plus the companion profile
# rebuild's two (without them the preflight refuses REBUILD_SEAM_MISSING). $withCompanionBuild is Invoke-Stage's shared
# block: it dot-sources companion-headless.ps1 once, builds the registrar from the package, runs the work on it and always
# removes the build. The seams resolve $stageDir, $residentTree, the two sha256 values and $protected from Invoke-Stage's
# scope, their caller chain when the cleanup runs; the verbs they run are the three above.
function Set-FleetCompanionLifecycleSeams($context, $withCompanionBuild) {
  $context.terminateCompanionDistribution = {
    param($row)
    $answer = & $withCompanionBuild { param($build) (Invoke-CompanionRegistrar $stageDir @('terminate-distribution', $row.ownerSid) $build.registrar.exe) | ConvertFrom-Json }
    if ($answer.code -cne 'COMPANION_WSL_TERMINATED') { Stop-StageWithCause 'FLEET_WSL_TERMINATE_REFUSED' $answer.code }
  }
  $context.rebuildCompanionProfile = {
    param([string]$account, [string]$expectedProfile)
    & $withCompanionBuild { param($build) Invoke-FleetCompanionRebuildVerb $build.registrar.exe $account $expectedProfile }
  }
  $context.checkCompanionGhOffline = {
    param([string]$profileDirectory, [string]$sid)
    Invoke-FleetCompanionGhOfflineCheck (Join-Path $residentTree 'windows\companion-gh-login.ps1') (Get-KitGhExe ([IO.File]::ReadAllText($protected.kit))) $profileDirectory $sid
  }
  # d81efffe C7: the companion switch's standing refusals (companion-headless.ps1's own judgement) and those prepare does not repair.
  # Without the account (no SID) only the machine's two policies are judged. Read-only: account-facts, the LSA value, net accounts.
  $context.checkCompanionSwitchStanding = {
    param([string]$sid)
    & $withCompanionBuild {
      param($build)
      $facts = $(if ($sid) { Get-CompanionAccountFacts $stageDir $sid $build.registrar.exe })
      $standing = @(Get-CompanionAccountStandingRefusals $facts (Get-CompanionDomainCredsDisabled) (Get-LockoutPolicy))
      @{ standing = $standing; refusals = @(Select-CompanionStandingNotRepaired $standing) }
    }
  }
}

function Invoke-FleetCompanionProfileRebuild($context, $plan) {
  $sid = $plan.sid
  $carry = Get-FleetCompanionProfileCarry $context
  $record = Read-FleetCompanionProfileRebuildRecord $context
  # d81efffe R1: the held-open items are judged again on a resumed run too. rebuild.json carried but rebuilt.json absent means the
  # verb still has to delete the profile: it must not run while the hive is loaded or the swap.vhdx is held, so the C5 re-judgement
  # stands before the record check; rebuilt.json is what tells a finished rebuild from a cut-off one.
  $profile = $plan.profileDirectory
  $pending = @(Get-Key $plan 'swapVhdxPending' | Where-Object { $_ })
  if ($null -eq (Get-FleetPathItem (Join-Path $carry 'rebuilt.json')) -and ($pending.Count -or (Test-FleetHiveLoaded $sid $profile))) {
    # d81efffe C5: a swap.vhdx or the hive the preflight found held open is judged only now, with the writers stopped and the
    # companion's distribution ended (the cleanup's own terminate seam), within the writers' wait; what is still held refuses
    # before the evidence and the profile are touched, all in one list.
    try { $null = & $context.terminateCompanionDistribution @{ ownerSid = $sid } } catch { }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
      $held = @($pending | Where-Object { (Get-FleetProfileVhdxState $_) -ceq 'in-use' })
      $loaded = Test-FleetHiveLoaded $sid $profile
      if ((-not $held.Count -and -not $loaded) -or $clock.Elapsed.TotalSeconds -ge $script:FleetWriterWaitSeconds) { break }
      Start-Sleep -Seconds 1
    } while ($true)
    $items = @(@($held | ForEach-Object { 'VHDX_IN_USE:' + $_ }) + @($(if ($loaded) { 'HIVE_STILL_LOADED' })))
    if ($items.Count) { Stop-FleetCompanionProfileRebuild 'COMPANION_PROFILE_REBUILD_REFUSED' $items }
    $context['staleSwapVhdx'] = @(@($context['staleSwapVhdx']) + @($pending | Where-Object { (Get-FleetProfileVhdxState $_) -ceq 'free' }) | Where-Object { $_ })
    $plan.staleSwapVhdx = $context['staleSwapVhdx']
  }
  if (-not $record) {
    $null = Save-FleetCompanionHiveEvidence $context $sid $profile $plan.evidence
    # Step 2: a partial carry of a cut-off run is dropped and carried again; rebuild.json is written last.
    Remove-FleetCompanionProfileCarry $carry
    Assert-FleetJournalRoot $carry
    $gh = Get-FleetCompanionGhDirectory $profile
    $present = [IO.Directory]::Exists($gh)
    $entries = @{ directories = @(); files = @() }
    $files = @()
    if ($present) {
      $entries = Get-FleetCompanionGhEntries $gh
      $carried = Join-Path $carry 'companion-gh'
      [void][IO.Directory]::CreateDirectory($carried)
      foreach ($relative in $entries.directories) { [void][IO.Directory]::CreateDirectory((Join-Path $carried $relative)) }
      foreach ($relative in $entries.files) {
        $copied = Copy-FleetFileVerified (Join-Path $gh $relative) (Join-Path $carried $relative)
        $files += @{ path = $relative; sha256 = $copied.sha256; length = $copied.length }
      }
    }
    Write-FleetJournalJson (Join-Path $carry 'rebuild.json') @{ contract = $FleetCompanionProfileRebuildContract; sid = $sid
      profileDirectory = $profile; ghPresent = $present; directories = @($entries.directories); files = $files }
    $record = Read-FleetCompanionProfileRebuildRecord $context
  }
  if ($record.sid -cne $sid) { throw 'COMPANION_PROFILE_REBUILD_RECORD_REFUSED' }
  $profile = $record.profileDirectory
  # Step 3: the registrar verb (through the context seam). Any exit but 0 is a failure; the code is the verb's.
  $rebuilt = Join-Path $carry 'rebuilt.json'
  if ($null -eq (Get-FleetPathItem $rebuilt)) {
    # The verb is handed the profile directory the node profile pins (the install receipt's node.ownerProfileDirectory), never a
    # value of its own. A resumed run still holds it to the path rebuild.json recorded: they differ, it is PIN_DIFFERS (the preflight already refuses this; this is the second gate). With no
    # installed receipt (or one without the pin, or of another SID) there is no pin and the recorded path is the one.
    $pinned = Get-FleetCompanionProfilePin $sid
    if (-not $pinned) { $pinned = $profile }
    if (-not [string]::Equals($pinned, [string]$profile, [StringComparison]::OrdinalIgnoreCase)) { Stop-StageWithCause 'COMPANION_PROFILE_REBUILD_PIN_DIFFERS' '' }
    $answer = & $context.rebuildCompanionProfile $FleetResources.account $pinned
    $code = [string](Get-Key $answer 'code')
    if ((Get-Key $answer 'exit') -ne 0 -or $code -cne 'PROFILE_REBUILT') {
      if ($code -ceq 'COMPANION_PROFILE_REBUILD_PATH_CHANGED') { Stop-StageWithCause 'COMPANION_PROFILE_REBUILD_PATH_CHANGED' '' }
      Stop-StageWithCause 'COMPANION_PROFILE_REBUILD_FAILED' $(if ($code) { $code } else { 'NO_ANSWER' })
    }
    $after = Get-FleetProfileDirectory $sid
    if (-not $after -or -not [string]::Equals($after, [string]$profile, [StringComparison]::OrdinalIgnoreCase)) { Stop-StageWithCause 'COMPANION_PROFILE_REBUILD_PATH_CHANGED' '' }
    Write-FleetJournalJson $rebuilt @{ sid = $sid; profileDirectory = $profile }
  }
  # Step 4: placed back, then the offline check must say READY before the carried copy may go (step 5).
  if ($record.ghPresent) {
    Restore-FleetCompanionGh (Join-Path $carry 'companion-gh') (Get-FleetCompanionGhDirectory $profile) $sid $record
    $check = & $context.checkCompanionGhOffline $profile $sid
    if ((Get-Key $check 'exit') -ne 0 -or [string](Get-Key $check 'status') -cne 'COMPANION_GH_LOGIN_READY') {
      Stop-StageWithCause 'COMPANION_PROFILE_REBUILD_GH_NOT_READY' ([string](Get-Key $check 'status'))
    }
  }
  Remove-FleetCompanionProfileCarry $carry
}

# The running debug session accepts only one compact cause segment: the unique unknown names, or the companion's
# own failure code when the companion inventory is what failed. Shared by the preflight and the step state.
function Get-FleetInventoryCause($facts) {
  $cause = (@($facts.unknown | Select-Object -Unique) -join '_')
  if ($cause -ceq 'COMPANION_WSL' -and $facts['companionWslFailure']) { $cause = $facts.companionWslFailure }
  # 25282558: the operator's own reading names its failure the same way (DESK 12-10: an owner hive that does not load).
  if ($cause -ceq 'OPERATOR_WSL' -and $facts['operatorWslFailure'] -and $facts.operatorWslFailure -cne 'COMPANION_WSL') { $cause = $facts.operatorWslFailure }
  $cause
}

# Pure (25282558, PLAN-ringwalk section 3): the causes of FLEET_LOCAL_INVENTORY_INCOMPLETE in the inventory facts, every one.
# $companionCopyRead: the companion's hive was read only through the protected copy (bootstrap state, read by the caller).
function Test-FleetCleanupInventory($facts, [bool]$companionCopyRead) {
  $causes = @()
  if (-not $facts.complete) { $causes += Get-FleetInventoryCause $facts }
  # A dedicated companion distribution read only through the protected copy means the original hive could not be
  # loaded: the cleanup write path would fail after Stop-FleetWindowsWriters, so refuse here, before anything was
  # stopped, with the same cause the write path carries.
  if ($companionCopyRead -and @($facts.wsl | Where-Object { $_.kind -ceq 'dedicated' -and $_.ownerSid -ceq $facts.companionSid }).Count) { $causes += 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE' }
  $causes
}

# Pure (25282558 PR-B, PLAN-25282558-gate-fix-20261211 section 3 (c)): every refusal of the cleanup preflight that its facts decide,
# {code, items}, in the order Invoke-FleetCleanupPreflight throws them: each cause of an incomplete inventory, then the companion
# profile rebuild ($rebuild: Get-FleetCompanionProfileRebuildFacts' facts, or null when the profile is not being rebuilt). What is only
# held open now (a swap.vhdx in use, the hive loaded) is judged again by the rebuild after the writers stop: alone, it refuses nothing.
# The node (Invoke-FleetCleanupPreflight) and the delivery gate (delivery-preflight.mjs RINGWALK_JUDGE_PS) call only this.
function Test-FleetCleanupPreflightFacts($facts, [bool]$companionCopyRead, $rebuild) {
  foreach ($cause in @(Test-FleetCleanupInventory $facts $companionCopyRead)) {
    [ordered]@{ code = $(if ($cause) { 'FLEET_LOCAL_INVENTORY_INCOMPLETE:' + $cause } else { 'FLEET_LOCAL_INVENTORY_INCOMPLETE' }); items = @() }
  }
  if ($null -ne $rebuild) {
    $items = @(Test-FleetCompanionProfileRebuildFacts $rebuild)
    if (@($items | Where-Object { $_ -cnotlike 'VHDX_IN_USE:*' -and $_ -cne 'HIVE_STILL_LOADED' }).Count) {
      [ordered]@{ code = (Get-FleetCompanionProfileRebuildCode 'COMPANION_PROFILE_REBUILD_REFUSED' $items); items = $items }
    }
  }
}

# One refusal of Test-FleetCleanupPreflightFacts thrown as the node always threw it (the same StageFailureCode and message).
function Stop-FleetCleanupPreflightRefusal($refusal) {
  $head, $rest = ([string]$refusal.code) -split ':', 2
  if ($head -ceq 'COMPANION_PROFILE_REBUILD_REFUSED') { Stop-FleetCompanionProfileRebuild $head @($refusal.items) }
  Stop-StageWithCause $head $rest
}

function Invoke-FleetCleanupPreflight($context) {
  # The guard runs on every path into the preflight: the cleanup step before the delist, Invoke-FleetCleanup before
  # Stop-FleetWindowsWriters, the install retry of Invoke-FleetStep.
  Assert-FleetNoUpgradeInFlight
  # The items that did not fit are collected on the formal path exactly as on the debug path: the failure
  # names every one of them, not only the terminal code.
  $diagnostics = [Collections.Generic.List[object]]::new()
  $context.debugInventoryFailures = $diagnostics
  $facts = Get-FleetInventory -Diagnostics $diagnostics
  # d81efffe R4: an incomplete inventory or an unavailable owner hive no longer throws first: it joins the same list as the
  # other refusals, and the items that read nothing of the inventory are still judged before anything is stopped (one item
  # left is thrown as it was, so the debug path's single cause segment is unchanged).
  $failures = [Collections.Generic.List[object]]::new()
  $companionSid = Get-Key $facts 'companionSid'
  # The companion profile rebuild's facts (25282558 PR-B: read first, judged with the inventory by Test-FleetCleanupPreflightFacts):
  # the hive does not load (the fact), or a cut-off rebuild left its carried record. Judged whenever the companion is known, an
  # incomplete inventory too (DESK 12-10: the hive refusal hid VHDX_IN_PROFILE). A read that fails is that item's own failure.
  $context.companionProfileRebuild = $null
  $context['swapVhdxPending'] = $null
  $unloadable = Get-Key $facts 'companionHiveUnloadable'
  $rebuilding = [bool]($companionSid -and $unloadable)
  $rebuildFacts = $null; $rebuildFailure = $null; $profile = $null
  if ($companionSid) {
    try {
      $rebuildRecord = Read-FleetCompanionProfileRebuildRecord $context
      $rebuilding = [bool]($companionSid -and ($unloadable -or $rebuildRecord))
      if ($rebuilding) {
        $profile = $(if ($rebuildRecord) { $rebuildRecord.profileDirectory } else { Get-FleetProfileDirectory $companionSid })
        # d81efffe: cleared at the top of every preflight, so a rerun of the same context carries no earlier value.
        $context['staleSwapVhdx'] = $null
        $rebuildFacts = Get-FleetCompanionProfileRebuildFacts $context $companionSid $profile $rebuildRecord
        # A stale WSL swap.vhdx of the profile's own temp that is free to open goes with the profile: recorded for the evidence.
        $stale = @(@($rebuildFacts.profileVhdx.entries) | Where-Object { $_ -and $_.swap -and $_.state -ceq 'free' } | ForEach-Object { $_.path })
        if ($stale.Count) { $context['staleSwapVhdx'] = $stale }
      }
    } catch { $rebuildFailure = $_ }
  }
  $judged = @(Test-FleetCleanupPreflightFacts $facts ([bool]($companionSid -and $script:FleetHiveCopyReads[$companionSid])) $rebuildFacts)
  $inventoryRefusals = @($judged | Where-Object { ([string]$_.code).StartsWith('FLEET_LOCAL_INVENTORY_INCOMPLETE', [StringComparison]::Ordinal) })
  foreach ($refusal in $inventoryRefusals) { try { Stop-FleetCleanupPreflightRefusal $refusal } catch { $failures.Add($_) } }
  $factsKnown = $inventoryRefusals.Count -eq 0
  # d81efffe: from here on every item is judged and one refusal names them all, before anything is stopped or deleted (one
  # item is thrown as it was). The items that read the inventory itself are skipped when it is not known; the rest (service
  # and firewall ownership, preflightCleanup, standing, the inherited ACE, the carriers, checkConnection) still are.
  $record = $null
  if ($factsKnown) {
    try {
      $paths = @(Get-FleetProductPaths)
      foreach ($relative in $FleetResources.distributionDirectories) {
        $directory = Join-Path $FleetResources.ciRoot $relative
        if ($paths -icontains $directory) { Assert-FleetWslCleanupPath $directory (Get-Key $facts 'companionSid') $facts.wsl }
      }
    } catch { $failures.Add($_) }
    foreach ($row in @($facts.wsl)) {
      try {
        Assert-FleetLocalPath $row.basePath
        if ($row.kind -ceq 'dedicated') { Assert-FleetLocalPath (Join-Path $row.basePath 'ext4.vhdx') }
      } catch { $failures.Add($_) }
    }
    $context.companionWsl = Get-Key $facts 'companionWsl'
    $record = $context.companionWsl
  }
  # The companion profile rebuild, judged above with the inventory: its read failure or its refusal joins the list here, in its place.
  if ($null -ne $rebuildFailure) { $failures.Add($rebuildFailure) }
  elseif ($null -ne $rebuildFacts) {
    try {
      foreach ($refusal in @($judged | Where-Object { ([string]$_.code).StartsWith('COMPANION_PROFILE_REBUILD_REFUSED:', [StringComparison]::Ordinal) })) {
        Stop-FleetCleanupPreflightRefusal $refusal
      }
      # What is only held open now (a swap.vhdx in use, the hive loaded) is judged again by the rebuild, after the writers stop and
      # the companion's distribution ends (d81efffe C5).
      $pending = @(@(Test-FleetCompanionProfileRebuildFacts $rebuildFacts) | Where-Object { $_ -clike 'VHDX_IN_USE:*' } | ForEach-Object { $_.Substring(12) })
      $context['swapVhdxPending'] = $pending
      $context.companionProfileRebuild = @{ sid = $companionSid; profileDirectory = $profile; evidence = (Get-Key $unloadable 'evidence')
        staleSwapVhdx = @($context['staleSwapVhdx'] | Where-Object { $null -ne $_ }); swapVhdxPending = $pending }
    } catch { $failures.Add($_) }
  }
  if ($factsKnown) {
    # Only a qualified record says the disk is a registered distribution this node must not leave behind;
    # moved or copied (disk there, no registration) is the normal half-finished move. Under the rebuild the zero
    # rows are the fact itself (the registration lives in the hive being rebuilt): the directory goes to the
    # cleanup entries below instead.
    try {
      if ($record -and $record.stage -ceq 'qualified' -and -not $rebuilding -and
          -not @($facts.wsl | Where-Object { $_.kind -ceq 'dedicated' -and $_.ownerSid -ceq $record.companionSid }).Count -and
          (Get-FleetPathItem $record.target)) { throw 'FLEET_DEDICATED_WSL_STILL_PRESENT' }
    } catch { $failures.Add($_) }
  }
  $owned = @()
  try { $owned = @(@(Get-FleetServices) | ForEach-Object { ,@('service', $_) }) + @(@(Get-FleetFirewallRules) | ForEach-Object { ,@('firewall', $_) }) } catch { $failures.Add($_) }
  foreach ($item in $owned) {
    try { if ($item[0] -ceq 'service') { Assert-FleetServiceOwnership $item[1] } else { Assert-FleetFirewallOwnership $item[1] } } catch { $failures.Add($_) }
  }
  if ($context['preflightCleanup']) { try { & $context.preflightCleanup $context } catch { $failures.Add($_) } }
  # d81efffe C7: what the companion switch would refuse after the install and prepare do not repair, judged before the cleanup. The
  # judgement is companion-headless.ps1's own; when it cannot be read it is not judged here (the switch judges it again).
  $context['companionSwitchStanding'] = $null
  if ($context['checkCompanionSwitchStanding']) {
    $standing = $null
    try { $standing = & $context.checkCompanionSwitchStanding ([string]$companionSid) } catch { $context['companionSwitchStanding'] = @{ error = [string]$_.Exception.Message } }
    if ($standing) {
      $context['companionSwitchStanding'] = $standing
      $left = @($standing.refusals | Where-Object { $_ })
      if ($left.Count) { $failures.Add([Management.Automation.ErrorRecord]::new([InvalidOperationException]::new('COMPANION_SWITCH_STANDING_REFUSED:' + ($left -join ',')), 'standing', 'InvalidOperation', $null)) }
    }
  }
  # d81efffe C8: an inherited resident rule cannot be removed from the CI root; refused here instead of after the distribution went.
  try { if (@(Get-FleetResidentRootAceRules | Where-Object { $_.IsInherited }).Count) { throw 'FLEET_RESIDENT_ACE_INHERITED' } } catch { $failures.Add($_) }
  $carry = $null; $carried = $false
  try { $carry = Save-FleetConnectionCarriers $context; $carried = $true } catch { $failures.Add($_) }
  if ($carried -and $context['checkConnection']) {
    try {
      $connection = & $context.checkConnection $context $carry
      if (-not $record) { $context.companionWsl = Get-Key $connection 'companionWsl' }
    } catch { $failures.Add($_) }
  }
  if ($factsKnown -and $context.companionWsl) {
    try {
      $directory = Get-FleetRecordedCompanionCleanupDirectory $context.companionWsl $facts.wsl
      $null = @(Get-FleetCompanionWslCleanupEntries $directory)
    } catch { $failures.Add($_) }
  }
  if ($failures.Count -eq 1) { throw $failures[0] }
  if ($failures.Count) {
    $codes = @(); $lines = @()
    foreach ($f in $failures) {
      $message = [string]$f.Exception.Message
      $code = [string]$f.Exception.Data['StageFailureCode']
      if (-not $code) { $code = $(if ($message -cmatch '^[A-Z][A-Z0-9_]+(?::[A-Z0-9_,:]+)?') { $Matches[0] } else { 'FLEET_CLEANUP_PREFLIGHT_ITEM_FAILED' }) }
      # d81efffe R3: the refused entries FLEET_WSL_CLEANUP_ENTRY_REFUSED carries are part of the one answer too, as
      # Get-StageFailure keeps them when the item stands alone (the first 30, redacted like every other line).
      if ($f.Exception.Data.Contains('FleetWslCleanupEntries')) {
        $message = $message + ' found=' + (ConvertTo-Json -InputObject @($f.Exception.Data['FleetWslCleanupEntries'] | Select-Object -First 30) -Compress)
      }
      $codes += $code; $lines += (Protect-FleetDebugText $message)
    }
    $code = 'FLEET_CLEANUP_PREFLIGHT_REFUSED:' + ($codes -join ';')
    $checks = @(for ($i = 0; $i -lt $codes.Count; $i++) { New-FleetRefusalCheck $codes[$i] 'cleanupPreflight' $lines[$i] $null })
    Stop-FleetRefusal ($code + ' items=' + (ConvertTo-Json -InputObject @($lines) -Compress)) $checks $code $lines
  }
  $facts
}

# Task 11c4f590 PR-2: what Stop-FleetWindowsWriters changes, read before it runs. A service's start type is the sc.exe word
# (a delayed automatic one is 'delayed-auto': Set-Service -StartupType Disabled loses that flag and Windows PowerShell 5.1 cannot set it
# again); $null for a type this cannot put back (boot, system).
function Get-FleetServiceStartMode($service) {
  $mode = $service.PSObject.Properties['StartMode']
  $delayed = $service.PSObject.Properties['DelayedAutoStart']
  switch ($(if ($mode) { [string]$mode.Value } else { '' })) {
    'Auto' { if ($delayed -and [bool]$delayed.Value) { 'delayed-auto' } else { 'auto' } }
    'Manual' { 'demand' }
    'Disabled' { 'disabled' }
    default { $null }
  }
}

function Get-FleetWritersSnapshot {
  @{
    services = @(Get-FleetServices | ForEach-Object { @{ name = [string]$_.Name; state = [string]$_.State; startMode = (Get-FleetServiceStartMode $_) } })
    tasks = @(Get-FleetTasks | ForEach-Object { @{ name = [string]$_.TaskName; state = [string]$_.State; enabled = ($_.State -ine 'Disabled') } })
  }
}

# The snapshot is logged before the stop (an aid: it never throws): the stage's console line, the debug stage log, and the context.
function Write-FleetWritersSnapshotLog($context, $snapshot) {
  try {
    $context['writersBeforeStop'] = $snapshot
    if (-not (Get-Command -Name Out-Step -CommandType Function -ErrorAction SilentlyContinue)) { return }
    $line = Out-Step 'writers-before-stop' 'ok' $null $snapshot
    [Console]::Out.WriteLine($line)
    if (Get-Key $context 'debugStageLog') { Add-ResultLine (Get-Key $context 'debugStageLog') $line }
  } catch { }
}

# Puts back what the stop changed, from the snapshot: the same way the stale reinstall fence puts back the services it stopped
# (Exit-FleetStaleReinstallFence: the upgrader first, as its start checks an empty inbox that a resident started before it could fill,
# then the resident), plus the start type the stop disabled and the tasks it disabled. Only a difference from the snapshot is
# touched, so a stop that changed nothing changes nothing here. Returns what could not be put back; never throws.
function Restore-FleetWriters($snapshot) {
  $failed = [Collections.Generic.List[string]]::new()
  $live = @{}
  try { foreach ($service in @(Get-FleetServices)) { $live[[string]$service.Name] = $service } } catch { $failed.Add('services-unreadable') }
  $upgraderName = NodeName 'WhimwrenCIUpgrader' $FleetBrand
  $residentName = NodeName 'WhimwrenCIResident' $FleetBrand
  $ordered = @(@($snapshot.services | Where-Object { $_.name -ceq $upgraderName }) + @($snapshot.services | Where-Object { $_.name -ceq $residentName }) +
    @($snapshot.services | Where-Object { $_.name -cne $upgraderName -and $_.name -cne $residentName }))
  foreach ($row in $ordered) {
    try {
      $now = $live[$row.name]
      if ($null -eq $now) { continue }
      if ($row.startMode -and (Get-FleetServiceStartMode $now) -cne $row.startMode) {
        $child = Invoke-NativeChild 'C:\Windows\System32\sc.exe' @('config', $row.name, 'start=', $row.startMode) 120
        if ($child.exit -ne 0) { throw 'FLEET_SERVICE_START_TYPE_NOT_RESTORED' }
      }
      if ($row.state -ieq 'Running' -and $now.State -ine 'Running') { Start-Service -Name $row.name -ErrorAction Stop }
    } catch { $failed.Add($row.name) }
  }
  try {
    $tasks = @(Get-FleetTasks)
    foreach ($row in @($snapshot.tasks | Where-Object { $_.enabled })) {
      try {
        $task = @($tasks | Where-Object { $_.TaskName -ieq $row.name })
        if ($task.Count -eq 1 -and $task[0].State -ieq 'Disabled') { Enable-ScheduledTask -InputObject $task[0] -ErrorAction Stop | Out-Null }
      } catch { $failed.Add($row.name) }
    }
  } catch { $failed.Add('tasks-unreadable') }
  @{ failed = @($failed) }
}

function Invoke-FleetCleanup($context) {
  Write-FleetLifecycleProgress 'cleanup' 'step-start' 'stop-writers'   # with the preflight before it
  $facts = Invoke-FleetCleanupPreflight $context
  if ($context['verifyRemovalSubject']) { & $context.verifyRemovalSubject $context }
  # Judge first, stop second (task 11c4f590 PR-2): a refusal here has stopped nothing.
  Assert-FleetWritersMayBeStopped
  $before = Get-FleetWritersSnapshot
  Write-FleetWritersSnapshotLog $context $before
  # Until the first deletion the stop is undone as a whole: a failed judgement after it puts the services, their start
  # types and the tasks back, so the node (the Broker first) is available again; the failure is the original one. That is the
  # recovery: the claim is not rewritten as a retry (the operation is spent and the target is taken, the preflight does not take
  # it again), and nothing publishes it again: the node is back with the Broker up and reports FAILED with the original code; the same
  # target is not reinstalled again (one UAC per target), a new target or the manual path is the way on (task 987c80cb). A put-back that is not complete is its own failure with the list of what is
  # still not as it was (it is not the original one: the next round must not take a half-stopped node for the state before
  # the stop). Once the deletion has begun (below) there is only forward.
  try { Stop-FleetWindowsWriters }
  catch {
    $failure = $_
    $restored = Restore-FleetWriters $before
    if (@($restored.failed).Count) {
      $incomplete = [InvalidOperationException]::new('FLEET_WRITERS_ROLLBACK_INCOMPLETE:' + (@($restored.failed) -join ','), $failure.Exception)
      $incomplete.Data['FleetWritersRestoreFailed'] = @($restored.failed)
      $incomplete.Data['FleetWritersStopFailure'] = [string]$failure.Exception.Message
      throw $incomplete
    }
    throw $failure
  }
  if ($context['afterStopWriters']) { & $context.afterStopWriters }
  Write-FleetLifecycleProgress 'cleanup' 'step-end' 'stop-writers'
  if ($context['companionProfileRebuild']) {
    Write-FleetLifecycleProgress 'cleanup' 'step-start' 'companion-profile'
    Invoke-FleetCompanionProfileRebuild $context $context.companionProfileRebuild
    Write-FleetLifecycleProgress 'cleanup' 'step-end' 'companion-profile'
  }
  Write-FleetLifecycleProgress 'cleanup' 'step-start' 'wsl'
  Clear-FleetWslScratchTasks $context.operationId
  Remove-FleetWslProducts $facts.wsl $context.operationId $context['terminateCompanionDistribution']
  if ($context.companionWsl) {
    $directory = Get-FleetRecordedCompanionCleanupDirectory $context.companionWsl
    Remove-FleetCompanionWslDirectory $directory
  }
  Write-FleetLifecycleProgress 'cleanup' 'step-end' 'wsl'
  Write-FleetLifecycleProgress 'cleanup' 'step-start' 'registrations'
  Remove-FleetWindowsRegistrations
  Remove-FleetResidentRootAce
  Write-FleetLifecycleProgress 'cleanup' 'step-end' 'registrations'
  Write-FleetLifecycleProgress 'cleanup' 'step-start' 'product-paths'
  # The server-confirmed active Binding is folded into the new immutable
  # baseline. The old mutable sidecar was anchored to the deleted identity.
  $sidecar = Join-Path $FleetResources.ciRoot $FleetResources.admissionAssets[1]
  Assert-FleetLocalPath $sidecar
  [IO.File]::Delete($sidecar)
  Remove-FleetProductPaths
  Write-FleetLifecycleProgress 'cleanup' 'step-end' 'product-paths'
}

# d81efffe K1-K9: the node's facts, read-only, each item {ok, code}; the probe of 25282558 (fleet-facts.mjs) and the elevated stage read
# the same function. Nothing here throws: an aid that fails is only not done.
function Get-FleetFactsList($value) { if ($null -eq $value) { return ,@() }; ,@($value) }
function Get-FleetFactsCode($record) { $m = [string]$record.Exception.Message; if ($m -cmatch '^[A-Z][A-Z0-9_:./-]{1,199}$') { $m } else { $record.Exception.GetType().FullName } }

function Get-FleetNodeFacts([string]$OperatorSid) {
  $facts = [ordered]@{}
  $companionSid = $null
  try {
    $inventory = Get-FleetInventory ([Collections.Generic.List[object]]::new()) -OperatorSid $OperatorSid
    $unloadable = Get-Key $inventory 'companionHiveUnloadable'
    $evidence = Get-Key $unloadable 'evidence'
    $companionSid = [string](Get-Key $inventory 'companionSid')
    $facts.inventory = [ordered]@{ ok = $true; code = $null; complete = [bool](Get-Key $inventory 'complete')
      residue = (Get-FleetFactsList (Get-Key $inventory 'residue')); unknown = (Get-FleetFactsList (Get-Key $inventory 'unknown'))
      companionWslFailure = (Get-Key $inventory 'companionWslFailure'); companionSid = $(if ($companionSid) { $companionSid } else { $null })
      companionHiveUnloadable = $(if ($unloadable) { [ordered]@{ sid = (Get-Key $unloadable 'sid'); profileDirectory = (Get-Key $unloadable 'profileDirectory')
        originalRc = (Get-Key $evidence 'originalRc'); retryRc = (Get-Key $evidence 'retryRc'); copyRc = (Get-Key $evidence 'copyRc')
        refusalClass = (Get-Key $evidence 'refusalClass') } } else { $null })
      wsl = @(@(Get-Key $inventory 'wsl') | Where-Object { $_ } | ForEach-Object { [ordered]@{ name = [string]$_.name; kind = [string]$_.kind; ownerSid = [string]$_.ownerSid; basePath = [string]$_.basePath } })
      operatorSid = (Get-Key $inventory 'operatorSid'); operatorWslFailure = (Get-Key $inventory 'operatorWslFailure') }
  } catch {
    $facts.inventory = [ordered]@{ ok = $false; code = (Get-FleetFactsCode $_); complete = $null; residue = $null; unknown = $null
      companionWslFailure = $null; companionSid = $null; companionHiveUnloadable = $null; wsl = $null; operatorSid = $null; operatorWslFailure = $null }
  }
  if (-not $companionSid) {
    try { $companionSid = [string](Get-LocalUser -Name $FleetResources.account -ErrorAction Stop).SID.Value } catch { $companionSid = $null }
  }
  $profile = $null
  if ($companionSid) { try { $profile = [string](Get-FleetProfileDirectory $companionSid) } catch { $profile = $null } }
  $facts.hive = [ordered]@{ ok = $false; code = 'NO_COMPANION_PROFILE'; sid = $companionSid; profileDirectory = $profile; rc = $null }
  if ($profile) {
    try {
      $null = Initialize-FleetHiveLoader
      $load = Invoke-FleetRegLoadAppKey (Join-Path $profile 'NTUSER.DAT') 0x20019
      if ($null -ne $load.handle) { $load.handle.Dispose() }
      $facts.hive.ok = $true; $facts.hive.code = $null; $facts.hive.rc = [int]$load.rc
    } catch { $facts.hive.code = (Get-FleetFactsCode $_) }
  }
  $facts.profileVhdx = [ordered]@{ ok = $false; code = 'NO_COMPANION_PROFILE'; complete = $null; paths = $null }
  if ($profile) {
    try { $scan = Get-FleetProfileVhdxScan $profile; $facts.profileVhdx = [ordered]@{ ok = $true; code = $null; complete = [bool]$scan.complete; paths = (Get-FleetFactsList $scan.paths) } }
    catch { $facts.profileVhdx.code = (Get-FleetFactsCode $_) }
  }
  $facts.companionAccount = [ordered]@{ ok = $false; code = 'NO_COMPANION_ACCOUNT'; comment = $null; administrator = $null; local = $null; caller = $null }
  $facts.profilePin = [ordered]@{ ok = $false; code = 'NO_COMPANION_ACCOUNT'; profileDirectory = $null }
  $facts.hiveLoaded = [ordered]@{ ok = $false; code = 'NO_COMPANION_PROFILE'; loaded = $null }
  if ($companionSid) {
    try { $a = Get-FleetCompanionAccountFacts $companionSid
      $facts.companionAccount = [ordered]@{ ok = $true; code = $null; comment = [string]$a.comment; administrator = [bool]$a.administrator; local = [bool]$a.local; caller = [bool]$a.caller } }
    catch { $facts.companionAccount.code = (Get-FleetFactsCode $_) }
    try { $facts.profilePin = [ordered]@{ ok = $true; code = $null; profileDirectory = [string](Get-FleetCompanionProfilePin $companionSid) } }
    catch { $facts.profilePin.code = (Get-FleetFactsCode $_) }
    if ($profile) {
      try { $facts.hiveLoaded = [ordered]@{ ok = $true; code = $null; loaded = [bool](Test-FleetHiveLoaded $companionSid $profile) } }
      catch { $facts.hiveLoaded.code = (Get-FleetFactsCode $_) }
    }
  }
  try { $null = Assert-FleetNoUpgradeInFlight; $facts.upgradeRefusal = [ordered]@{ ok = $true; code = $null } }
  catch { $facts.upgradeRefusal = [ordered]@{ ok = $false; code = (Get-FleetFactsCode $_) } }
  $services = @(); $firewall = @()
  try { foreach ($s in @(Get-FleetServices)) { try { $null = Assert-FleetServiceOwnership $s; $services += [ordered]@{ name = [string]$s.Name; ok = $true; code = $null } }
    catch { $services += [ordered]@{ name = [string]$s.Name; ok = $false; code = (Get-FleetFactsCode $_) } } } }
  catch { $services += [ordered]@{ name = $null; ok = $false; code = (Get-FleetFactsCode $_) } }
  try { foreach ($r in @(Get-FleetFirewallRules)) { try { $null = Assert-FleetFirewallOwnership $r; $firewall += [ordered]@{ name = [string]$r.Name; ok = $true; code = $null } }
    catch { $firewall += [ordered]@{ name = [string]$r.Name; ok = $false; code = (Get-FleetFactsCode $_) } } } }
  catch { $firewall += [ordered]@{ name = $null; ok = $false; code = (Get-FleetFactsCode $_) } }
  $facts.ownership = [ordered]@{ services = $services; firewall = $firewall }
  $facts.ciRoot = [string]$FleetResources.ciRoot
  $facts.journalRoot = [string]$FleetResources.journalRoot
  $facts
}

# The elevated stage's facts (one line in its Result file, which the operator reads without elevation): the node's facts above and
# K1 the last launch's companion-switch code, K2 the carried connection's companionWsl and rpcSite (other files by name only), K3 each
# profile swap.vhdx's state and whether vmmemWSL runs, K5 the switch's standing, K6 the resident rules on the CI root and the kept roots,
# K8 whether the companion's gh files exist. No token, key or file content beyond those two keys. Never throws.
function Get-FleetElevatedFacts($context) {
  $out = [ordered]@{ contract = 'whimwren.independent-ci.elevated-facts/1'; at = [DateTimeOffset]::UtcNow.ToString('o') }
  try { $node = Get-FleetNodeFacts } catch { $node = [ordered]@{ ok = $false; code = (Get-FleetFactsCode $_) } }
  $out.node = $node
  $sid = [string](Get-Key (Get-Key $node 'hive') 'sid')
  $profile = [string](Get-Key (Get-Key $node 'hive') 'profileDirectory')
  $out.launcher = [ordered]@{ ok = $false; code = 'NO_LAUNCH'; file = $null; status = $null; switchCode = $null }
  try {
    $file = @(Get-ChildItem -LiteralPath $FleetResources.journalRoot -Filter 'launcher-*.jsonl' -File -ErrorAction Stop | Sort-Object LastWriteTimeUtc -Descending)[0]
    if ($file) {
      $verdict = Get-LauncherVerdict $true (Read-StageResult $file.FullName).last
      $out.launcher = [ordered]@{ ok = $true; code = $null; file = $file.Name; status = $verdict.status; switchCode = $verdict['code'] }
    }
  } catch { $out.launcher.code = (Get-FleetFactsCode $_) }
  $out.connection = [ordered]@{ ok = $false; code = 'NO_CARRY'; directory = $null; companionWsl = $null; rpcSite = $null; files = $null }
  try {
    $carry = @(Get-ChildItem -LiteralPath $FleetResources.journalRoot -Filter 'connection-*' -Directory -ErrorAction Stop | Sort-Object LastWriteTimeUtc -Descending)[0]
    if ($carry) {
      $meta = Read-FleetConnectionJson (Join-Path $carry.FullName 'metadata.json')
      $out.connection = [ordered]@{ ok = $true; code = $null; directory = $carry.Name; companionWsl = (Get-Key $meta 'companionWsl'); rpcSite = (Get-Key $meta 'rpcSite')
        files = @(Get-ChildItem -LiteralPath $carry.FullName -Force -ErrorAction Stop | ForEach-Object { $_.Name }) }
    }
  } catch { $out.connection.code = (Get-FleetFactsCode $_) }
  $out.swap = [ordered]@{ ok = $false; code = 'NO_COMPANION_PROFILE'; paths = $null; vmmemWsl = $null }
  try {
    $out.swap.vmmemWsl = @(Get-Process -Name 'vmmemWSL' -ErrorAction SilentlyContinue).Count -gt 0
    if ($profile) {
      $out.swap.paths = @(@(Get-Key (Get-Key $node 'profileVhdx') 'paths') | Where-Object { $_ } | ForEach-Object { [ordered]@{ path = [string]$_; stale = [bool](Test-FleetStaleSwapVhdx $_ $profile); state = (Get-FleetProfileVhdxState $_) } })
      $out.swap.ok = $true; $out.swap.code = $null
    }
  } catch { $out.swap.code = (Get-FleetFactsCode $_) }
  $out.standing = [ordered]@{ ok = $false; code = 'NO_SEAM'; standing = $null; refusals = $null }
  if ($context -and $context['checkCompanionSwitchStanding']) {
    try { $s = & $context.checkCompanionSwitchStanding $sid; $out.standing = [ordered]@{ ok = $true; code = $null; standing = @($s.standing); refusals = @($s.refusals) } }
    catch { $out.standing.code = (Get-FleetFactsCode $_) }
  }
  $out.ace = [ordered]@{ ok = $false; code = $null; rules = $null; keptRoots = $null }
  try {
    $out.ace.rules = @(Get-FleetResidentRootAceRules | ForEach-Object { [ordered]@{ sid = $_.IdentityReference.Value; rights = [string]$_.FileSystemRights; inherited = [bool]$_.IsInherited } })
    $out.ace.keptRoots = @(Get-ChildItem -LiteralPath $FleetResources.ciRoot -Filter 'resident-uninstalled-*' -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
    $out.ace.ok = $true
  } catch { $out.ace.code = (Get-FleetFactsCode $_) }
  $out.gh = [ordered]@{ ok = $false; code = 'NO_COMPANION_PROFILE'; hostsYml = $null; gitconfig = $null }
  if ($profile) {
    try { $out.gh = [ordered]@{ ok = $true; code = $null; hostsYml = (Test-Path -LiteralPath (Join-Path $profile $FleetResources.companionLogin) -PathType Leaf)
      gitconfig = (Test-Path -LiteralPath (Join-Path (Get-FleetCompanionGhDirectory $profile) 'home\.gitconfig') -PathType Leaf) } }
    catch { $out.gh.code = (Get-FleetFactsCode $_) }
  }
  $out
}

function Get-FleetElevatedFactsLine($context) {
  try { ConvertTo-Json -InputObject (Get-FleetElevatedFacts $context) -Compress -Depth 8 }
  catch { '{"contract":"whimwren.independent-ci.elevated-facts/1","code":"ELEVATED_FACTS_UNWRITABLE"}' }
}

function Get-FleetStepState([string]$step, $context) {
  if ($step -ceq 'cleanup') {
    $context.cleanupStateCause = $null
    try {
      $facts = Get-FleetInventory
      if (-not $facts.complete) {
        # The bare 'unknown' swallowed the reason: the throw sites carry it out (FLEET_STEP_NOT_CONFIRMED:cleanup:<cause>).
        $context.cleanupStateCause = Get-FleetInventoryCause $facts
        return 'unknown'
      }
      # A hive that does not load, or a carried rebuild record, is cleanup work still to do.
      if ((Get-Key $facts 'companionHiveUnloadable') -or (Read-FleetCompanionProfileRebuildRecord $context)) { return 'pending' }
      # The CI root, controller and companion accounts and the App key are
      # routing signals, but can legitimately remain during a clean reinstall.
      if (@($facts.residue -match '^(service|task|firewall|wsl):').Count -or @(Get-FleetProductPaths).Count -or (Test-FleetResidentRootAce)) {
        return 'pending'
      }
      $record = Get-Key $facts 'companionWsl'
      if (-not $record) { $record = Get-Key $context 'companionWsl' }
      if ($record) {
        $directory = Get-FleetRecordedCompanionCleanupDirectory $record
        if ($null -ne (Get-FleetLongPathAttributes ('\\?\' + $directory))) { return 'pending' }
      }
      if ((Test-FleetOldConnectionSidecar) -or @((Get-FleetWslScratchTasks $context['operationId'])).Count) { return 'pending' }
      return Get-FleetSharedWslState $facts.wsl $context['operationId']
    } catch {
      $context.cleanupStateCause = Get-FleetWslInventoryFailureCode $_.Exception
      # The exception's details ride along where a diagnostic list exists, so the cause is not the only trace.
      $diagnostics = $context['debugInventoryFailures']
      if ($null -ne $diagnostics -and (Get-Command Get-FleetDebugErrorDetails -ErrorAction SilentlyContinue)) {
        $diagnostics.Add(@{ name = 'CLEANUP_STATE'; code = $context.cleanupStateCause; error = (Get-FleetDebugErrorDetails $_) })
      }
      return 'unknown'
    }
  }
  if ($step -cin @('install','verify')) {
    if ($context['observeInstall']) { $context.installed = & $context.observeInstall $context }
    if ($context['installed']) { return 'complete' }
    if ($step -ceq 'install') { return 'pending' }
  }
  if ($step -ceq 'return' -and $context.maintenance['restored'] -eq $true) { return 'complete' }
  'unknown'
}

function Invoke-FleetStep([string]$step, $context) {
  if ($step -ceq 'cleanup') { Invoke-FleetCleanup $context; return }
  if ($step -cne 'install' -or -not $context['install']) { throw 'FLEET_INSTALL_POSTCONDITION_UNAVAILABLE' }
  $debug = $context['debugBaseSha256']
  if ($debug) {
    $null = Read-FleetDebugDrain $context
  } elseif ($context.retryingInstall) {
    $cleanup = Get-FleetStepState 'cleanup' $context
    if ($cleanup -cnotin @('pending','complete')) { throw ('FLEET_STEP_NOT_CONFIRMED:cleanup' + $(if ($context.cleanupStateCause) { ':' + $context.cleanupStateCause })) }
    if ($cleanup -ceq 'pending') { $context.requireFreshDrain = $true }
    $null = Invoke-FleetCleanupPreflight $context
    $gate = Invoke-FleetMaintenance -Phase 'before-remove' -Context $context
    Assert-FleetRemovalGate $gate $context
    $context.maintenance = $gate
    $cleanup = Get-FleetStepState 'cleanup' $context
    if ($cleanup -ceq 'pending' -and -not $context['requireFreshDrain']) { throw 'FLEET_MAINTENANCE_STALE_DRAIN' }
    if ($cleanup -ceq 'pending') { Invoke-FleetCleanup $context }
    if ((Get-FleetStepState 'cleanup' $context) -cne 'complete') { throw ('FLEET_STEP_NOT_CONFIRMED:cleanup' + $(if ($context.cleanupStateCause) { ':' + $context.cleanupStateCause })) }
  }
  if ($context['checkConnection']) {
    $connection = & $context.checkConnection $context (Get-FleetCarryDirectory $context)
    $record = Get-Key $connection 'companionWsl'
    # Older journals may have confirmed cleanup with the target still present.
    # Repair it under the same live drain, before the launcher can own WSL.
    if ($debug -and $record -and (Get-Key $context.drainProgress 'debugCleanupComplete') -and
        -not (Get-Key $context.drainProgress 'debugLaunchStarted')) {
      $directory = Get-FleetRecordedCompanionCleanupDirectory $record
      Remove-FleetCompanionWslDirectory $directory
    }
  }
  if (Get-Key $context['drainProgress'] 'recoveryApprovalSha256') {
    # The destructive cleanup and connection preflight may have taken time.
    # Reconfirm the recorded drain before launching without submitting another delist.
    Assert-FleetRecoveryInstallDrain $context
  }
  $result = & $context.install $context
  if ($null -eq $result -or $result.sourceSha256 -cne $context.sourceSha256) { throw 'FLEET_INSTALL_POSTCONDITION_UNAVAILABLE' }
  $context.installed = $result
}

function New-FleetRetargetedReinstallProgress($context, $previous) {
  $next = New-FleetProgress $context 'Reinstall'
  $next.maintenanceOperationId = ([Guid]$next.operationId).ToString('D')
  $next.operationId = $previous.operationId
  $next
}

# The journal as written, held to its contract only; $null when there is none. Whether it belongs to this package and
# operator is Read-FleetProgress's verdict.
function Read-FleetProgressRecord([string]$file) {
  Assert-FleetLocalPath $file
  if ($null -eq (Get-FleetPathItem $file)) { return $null }
  # A recovery reader must allow the locked install stage to replace the journal.
  $stream = [IO.File]::Open($file, 'Open', 'Read', ([IO.FileShare]::Read -bor [IO.FileShare]::Delete))
  try {
    if ($stream.Length -gt 4096) { throw 'FLEET_PROGRESS_REFUSED' }
    $reader = [IO.StreamReader]::new($stream)
    try { $raw = $reader.ReadToEnd() } finally { $reader.Dispose() }
  } finally { $stream.Dispose() }
  $value = (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($raw)
  # A top-level array would pass the member checks below and be unrolled into its element on return.
  if ($value -isnot [Collections.IDictionary] -or $value.contract -cne 'whimwren.fleet.lifecycle-progress/1' -or $value.operationId -cnotmatch '^[0-9a-f]{32}$' -or
      $value.mode -cnotin @('Fresh','Reinstall','Rollback','Retire') -or
      $value.step -cnotin @('intent','cleanup','install','launcher','verify','return','complete')) { throw 'FLEET_PROGRESS_REFUSED' }
  $value
}

function Read-FleetProgress([string]$file, $context, [switch]$ArchiveStaleFresh, [switch]$RetargetReinstall,
    [switch]$ReadPreviousCompletedReinstall, [string]$PreviousDebugBase) {
  $value = Read-FleetProgressRecord $file
  if ($null -eq $value) { return $null }
  $fromDebug = Get-Key $value 'debugBaseSha256'
  $toDebug = $context['debugBaseSha256']
  # A formal reinstall takes over what another package or operation left here, of any lane or mode: a debug round's,
  # a rollback's or a retirement's journal is the past, kept only for its local cursor (PLAN-cicd-endstate-s6-s8-20261130
  # section 11). The Broker's delivery always does so under its own operation.
  $takeOver = $RetargetReinstall -and $context.action -ceq 'Install' -and -not $toDebug -and
    $value.archiveSha256 -cmatch '^[0-9a-f]{64}$' -and $value.acceptanceSha256 -cmatch '^[0-9a-f]{64}$'
  foreach ($key in @('machine','operatorSid','action')) {
    if ($value[$key] -ceq $context[$key]) { continue }
    if ($key -ceq 'action' -and $takeOver -and $value.action -cin @('Rollback','Retire')) { return New-FleetRetargetedReinstallProgress $context $value }
    # The 12-07 delivery defect wrote its journal before the preflight it then failed: the installed entry's param block had emptied
    # the stage's operator SID, so operatorSid is '' (12-07 16:57 and 21:02 rounds). An empty SID is no identity at all, and only that
    # defect could write it (the journal directory is administrator-only); under a takeover it is the past, as another lane's record is.
    # Any other difference, including another real SID, is still refused.
    if ($key -ceq 'operatorSid' -and $takeOver -and [string]$value[$key] -ceq '' -and
        [string]$context[$key] -cmatch '^S-1-5-21-\d+-\d+-\d+-\d+$') { return New-FleetRetargetedReinstallProgress $context $value }
    throw ('FLEET_PROGRESS_DIFFERS:' + $key)
  }
  if ($PreviousDebugBase -and $fromDebug) {
    if ($fromDebug -cne $PreviousDebugBase -or $toDebug -or $value.mode -cne 'Reinstall') { throw 'FLEET_DEBUG_BASE_CHANGED' }
    return $value
  }
  if ($toDebug -or $fromDebug) {
    if ($fromDebug -and $toDebug -and $fromDebug -cne $toDebug) { throw 'FLEET_DEBUG_BASE_CHANGED' }
    if (-not $RetargetReinstall -and $fromDebug -cne $toDebug) { throw 'FLEET_PROGRESS_DIFFERS:debugBaseSha256' }
    if ($RetargetReinstall -and ($fromDebug -cne $toDebug -or $value.archiveSha256 -cne $context.archiveSha256 -or
        $value.acceptanceSha256 -cne $context.acceptanceSha256)) {
      if ($takeOver -and ($value.mode -cne 'Reinstall' -or $context['reinstallOperation'])) { return New-FleetRetargetedReinstallProgress $context $value }
      if ($value.mode -cne 'Reinstall' -or ($toDebug -and -not $fromDebug -and
          ($value.archiveSha256 -cne $context.debugBaseArchiveSha256 -or $value.acceptanceSha256 -cne $toDebug))) {
        throw 'FLEET_DEBUG_PREVIOUS_OPERATION_REFUSED'
      }
      if ($toDebug -and $fromDebug -and $value.archiveSha256 -ceq $context.archiveSha256 -and
          $context['debugInstallInputsSha256'] -and (Get-Key $value 'debugInstallInputsSha256') -ceq $context.debugInstallInputsSha256) {
        $value.acceptanceSha256 = $context.acceptanceSha256
        return $value
      }
      # A fresh round rechecks residue under the same drain. A formal package
      # for a different seal must enter the normal fresh maintenance gate.
      $sameGrant = $toDebug -or ((Get-Key $value 'debugGrantId') -ceq $context.grantId)
      $next = New-FleetProgress $context 'Reinstall'
      $next.maintenanceOperationId = if ($sameGrant) { Get-FleetProgressMaintenanceId $value } else { ([Guid]$next.operationId).ToString('D') }
      $next.operationId = $value.operationId
      foreach ($name in @('bindingId','bindingGeneration')) {
        if (Get-Key $value $name) { $next[$name] = $value[$name] }
      }
      if ($sameGrant -and (Get-Key $value 'drainReceiptId')) { $next.drainReceiptId = $value.drainReceiptId }
      if ($toDebug -and $fromDebug) {
        $launch = Get-FleetDebugLaunchProgress $value
        if ($launch) {
          $next.debugPreviousArchiveSha256 = $launch.archiveSha256
          $next.debugPreviousAcceptanceSha256 = $launch.acceptanceSha256
          $next.debugPreviousStep = $launch.step
          # The old launch can still own a process, but once cleanup started
          # it can no longer be used as the companion-resume candidate.
          if ($value.step -ceq 'cleanup') { $next.step = 'cleanup' }
        }
      }
      if ($toDebug -and $fromDebug -and (Get-Key $value 'debugCleanupComplete') -and -not (Get-Key $value 'debugLaunchStarted')) {
        $next.debugCleanupComplete = $true
        $next.step = 'install'
      }
      return $next
    }
  }
  foreach ($key in @('archiveSha256','acceptanceSha256')) {
    if ($value[$key] -ceq $context[$key]) { continue }
    # Only the locked elevated bootstrap opts in after verifying the journal ACL.
    if ($ArchiveStaleFresh -and $value.mode -ceq 'Fresh' -and
        $value.archiveSha256 -cmatch '^[0-9a-f]{64}$' -and $value.acceptanceSha256 -cmatch '^[0-9a-f]{64}$') {
      $root = Split-Path -Parent $file
      $archive = $root + '.archived-' + $value.operationId
      Assert-FleetLocalPath $archive
      [IO.Directory]::Move($root, $archive)
      return $null
    }
    if ($takeOver) {
      if ($value.mode -ceq 'Reinstall' -and $value.step -ceq 'complete') {
        if ($ReadPreviousCompletedReinstall) { return $value }
        throw 'FLEET_REINSTALL_FINISH_PREVIOUS_TARGET'
      }
      # Keep the carry and the local journal directory. The server operation
      # belongs to the previous Grant, so the new package has its own UUID.
      return New-FleetRetargetedReinstallProgress $context $value
    }
    throw ('FLEET_PROGRESS_DIFFERS:' + $key)
  }
  $value
}

# The manual -From route's (bootstrap.ps1 Get-FleetManualReinstallRecovery) reading of the journal before UAC; $trust is
# bootstrap's Assert-FleetDeliveryTrust. $null when there is none or it is not this package's and operator's.
function Read-FleetManualRecoveryProgress([string]$journal, $context, [scriptblock]$trust) {
  $record = try { Assert-FleetLocalPath $journal; & $trust $journal; Read-FleetProgressRecord $journal } catch { $null }
  # An unfinished journal of the stale-reinstall lane is finished by that lane only (the elevated stage's rule); thrown outside
  # the try so that it is not swallowed.
  if ($record -and (Get-Key $record 'recoveryApprovalSha256') -and $record.step -cne 'complete') { throw 'FLEET_STALE_REINSTALL_APPROVAL_REQUIRED' }
  # Stale, not tampered: any unfinished step of this machine's and operator's previous reinstall is takeable, the elevated stage's
  # rule (Read-FleetProgress -RetargetReinstall) word for word: that stage resets a journal it takes over to intent and writes it
  # back, so a guard that refused intent would lock a node out by its own previous round. The server delist/drain/return gates and
  # the removal gate all still run inside the elevated stage. A finished one (complete), a debug round's, another machine's or
  # another real operator's still needs the Broker.
  $past = $record -and $record.mode -ceq 'Reinstall' -and $record.action -ceq 'Install' -and
    $record.step -cne 'complete' -and -not (Get-Key $record 'debugBaseSha256')
  if ($record) { try { Read-FleetProgress $journal $context -RetargetReinstall:$past } catch { $null } }
}

function Write-FleetJournalJson([string]$file, $value) {
  $tmp = $file + '.pending'
  Assert-FleetLocalPath $tmp
  if ($null -ne (Get-FleetPathItem $tmp)) { [IO.File]::Delete($tmp) }
  $bytes = [Text.Encoding]::UTF8.GetBytes(($value | ConvertTo-Json -Depth 4 -Compress))
  $stream = [IO.FileStream]::new($tmp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
  try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
  if ([IO.File]::Exists($file)) { [IO.File]::Replace($tmp, $file, [NullString]::Value) } else { [IO.File]::Move($tmp, $file) }
}

function Write-FleetProgress([string]$file, $value) {
  Write-FleetJournalJson $file $value
  if ($value.mode -cin @('Fresh','Reinstall') -and -not (Get-Key $value 'debugBaseSha256') -and
      $value.operatorSid -cmatch '^S-1-5-21-(?:[0-9]+-){3}[0-9]+$') {
    # Only this progress record is readable for same-operation recovery before UAC.
    # The journal directory and credential carry keep their administrator-only ACLs.
    $acl = [IO.File]::GetAccessControl($file)
    $sid = [Security.Principal.SecurityIdentifier]::new($value.operatorSid)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'Read', 'Allow')
    if (-not @($acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | Where-Object {
      $_.IdentityReference -eq $rule.IdentityReference -and $_.FileSystemRights -eq $rule.FileSystemRights -and
        $_.AccessControlType -eq $rule.AccessControlType
    }).Count) {
      $acl.AddAccessRule($rule)
      [IO.File]::SetAccessControl($file, $acl)
    }
  }
  $back = Read-FleetProgress $file $value
  if ($back.step -cne $value.step -or $back.operationId -cne $value.operationId -or
      (Get-Key $back 'maintenanceOperationId') -cne (Get-Key $value 'maintenanceOperationId')) { throw 'FLEET_PROGRESS_READBACK_FAILED' }
}

function Assert-FleetGateSubject($Gate, $Context, [string]$OperationId) {
  Assert-FleetGateOk $Gate
  $checks = @(
    if ($Gate.archiveSha256 -cne $Context.archiveSha256) { New-FleetRefusalCheck 'FLEET_MAINTENANCE_GATE_ARCHIVE_CHANGED' 'archiveSha256' $Gate.archiveSha256 $Context.archiveSha256 }
    if ($Gate.acceptanceSha256 -cne $Context.acceptanceSha256) { New-FleetRefusalCheck 'FLEET_MAINTENANCE_GATE_ACCEPTANCE_CHANGED' 'acceptanceSha256' $Gate.acceptanceSha256 $Context.acceptanceSha256 }
    if ($Gate.operationId -cne $OperationId) { New-FleetRefusalCheck 'FLEET_MAINTENANCE_OPERATION_CHANGED' 'operationId' $Gate.operationId $OperationId }
    if ($Gate.sealed -ne $true) { New-FleetRefusalCheck 'FLEET_MAINTENANCE_GATE_NOT_SEALED' 'sealed' $Gate.sealed $true }
  )
  if ($checks.Count) { Stop-FleetRefusal 'FLEET_MAINTENANCE_SUBJECT_REFUSED' $checks }
}

function Assert-FleetRemovalGate($gate, $context) {
  Assert-FleetGateSubject $gate $context $context.operationId
  if ($gate.ownerUac -isnot [bool] -or -not $gate.ownerUac -or $gate.drained -isnot [bool] -or -not $gate.drained -or
      $gate.hasDuty -isnot [bool] -or $gate.hasDuty -or
      ($context.mode -ceq 'Retire' -and $gate['retired'] -ne $true) -or ($context.mode -ceq 'Rollback' -and $gate['previous'] -ne $true)) {
    throw 'FLEET_MAINTENANCE_NOT_SAFE_TO_REMOVE'
  }
  if ($context['requireFreshDrain'] -and $gate['freshDrain'] -ne $true) { throw 'FLEET_MAINTENANCE_STALE_DRAIN' }
}

# The local install progress record (bootstrap.ps1's Write-InstallProgress, PLAN-install-progress-visible-20261204): each lifecycle step,
# each server gate and each cleanup part, start and end, in every mode. Only when the install stage defined the writer; never throws.
function Write-FleetLifecycleProgress([string]$stage, [string]$event, [string]$step = '') {
  try { if (Get-Command -Name Write-InstallProgress -CommandType Function -ErrorAction SilentlyContinue) { Write-InstallProgress $stage $event $step } } catch { }
}

function Set-FleetDebugLifecycleStep($context, [string]$step) {
  if (-not (Get-Key $context 'debugBaseSha256')) { return }
  $context.debugStep = $step
  Add-ResultLine (Get-Key $context 'debugStageLog') (Out-Step $step 'started' $null $null)
}

# Observe callbacks return complete only from durable postconditions. In
# particular, an unknown side effect is not a reason to run cleanup again.
# The caller executes this function only while holding the machine mutex.
function Invoke-FleetLifecycle($context, [string]$mode, [string]$file, [scriptblock]$Observe, [scriptblock]$Apply,
    $LockedProgress = (Read-FleetProgress $file $context -RetargetReinstall)) {
  $debug = $context['debugBaseSha256']
  # Reuse the cursor already read under the stage mutex, including its chosen maintenance UUID.
  $progress = $LockedProgress
  if ($debug -and $progress -and $progress.step -cne 'complete') {
    $launch = Get-FleetDebugLaunchProgress $progress
    $runningSubject = @{ operationId = $progress.operationId; archiveSha256 = $(if ($launch) { $launch.archiveSha256 } else { $progress.archiveSha256 }) }
    Assert-FleetDebugAttemptIdle $runningSubject
  }
  if ($null -eq $progress) {
    $progress = New-FleetProgress $context $mode
  } elseif (-not $debug -and $progress.Keys -ccontains 'maintenanceOperationId' -and $progress.step -ceq 'intent' -and
      $context['previewReceipt'] -cne ($context['grantId'] + '.' + $context.acceptanceSha256)) {
    throw 'FLEET_REINSTALL_REQUIRES_PREVIEW'
  }
  $mode = $progress.mode
  $context.mode = $mode
  $context.operationId = $progress.operationId
  $context.drainProgress = $progress
  $context.drainJournal = $file
  foreach ($key in @('bindingId','bindingGeneration')) {
    if ((Get-Key $progress $key) -and (Get-Key $context $key) -ne $progress[$key]) { throw 'FLEET_MAINTENANCE_BINDING_REFUSED' }
  }
  if ($progress.step -ceq 'intent' -and $context['previewReceipt']) {
    $progress['previewReceipt'] = $context.previewReceipt
  }
  foreach ($key in @('bindingId','bindingGeneration','previewReceipt','maintenanceOperationId','requireFreshDrain')) {
    if ($progress.Keys -ccontains $key) { $context[$key] = $progress[$key] }
    elseif ($context.Keys -ccontains $key) { $progress[$key] = $context[$key] }
  }
  Write-FleetProgress $file $progress
  $steps = @(if ($mode -ceq 'Retire') { 'cleanup' } elseif ($mode -ceq 'Fresh') { 'install'; 'verify' } else { 'cleanup'; 'install'; 'verify'; 'return' })
  if ($progress.step -ceq 'complete') { return @{ status = 'FLEET_LIFECYCLE_COMPLETE'; mode = $mode; operationId = $progress.operationId } }
  if ($mode -ceq 'Reinstall' -and $progress.step -cin @('verify','return') -and (& $Observe 'verify' $context) -cne 'complete') {
    # The protected journal is a cursor. A missing terminal still requires
    # fresh maintenance authorization before the retry may clean anything.
    $progress.step = 'install'
    if (-not $debug) { $context.requireFreshDrain = $progress['requireFreshDrain'] = $true }
    Write-FleetProgress $file $progress
  }
  $start = if ($progress.step -ceq 'intent') { 0 } else { [Array]::IndexOf($steps, $progress.step) }
  if ($start -lt 0) { throw 'FLEET_PROGRESS_REFUSED' }
  for ($i = $start; $i -lt $steps.Count; $i++) {
    $step = $steps[$i]
    Write-FleetLifecycleProgress $step 'start'
    if ($debug) { Set-FleetDebugLifecycleStep $context $step }
    if ($step -ceq 'return') {
      if ((& $Observe 'verify' $context) -cne 'complete') { throw 'FLEET_INSTALL_POSTCONDITION_UNAVAILABLE' }
      Resume-FleetInstallPause $context.installed (Get-Key $context 'rearmSha256') (Get-Key $context 'stageLog')
    }
    if ($step -ceq 'cleanup' -or $step -ceq 'return') {
      if ($step -ceq 'cleanup') { $null = Invoke-FleetCleanupPreflight $context }
      $phase = if ($step -ceq 'cleanup') { 'before-remove' } else { 'before-return' }
      $gateStep = if ($step -ceq 'cleanup') { 'drain' } else { 'return-wait' }   # the server's drain, and its verification before return
      Write-FleetLifecycleProgress $step 'step-start' $gateStep
      $gate = Invoke-FleetMaintenance -Phase $phase -Context $context
      Assert-FleetGateSubject $gate $context $progress.operationId
      if ($step -ceq 'cleanup') {
        Assert-FleetRemovalGate $gate $context
        foreach ($key in @('bindingId','bindingGeneration')) {
          if ($gate.Keys -ccontains $key) { $context[$key] = $progress[$key] = $gate[$key] }
        }
      }
      Write-FleetLifecycleProgress $step 'step-end' $gateStep
      $context.maintenance = $gate
    }
    $retry = $progress.step -ceq $step
    $context.retryingInstall = $retry
    $progress.step = $step
    Write-FleetProgress $file $progress
    $state = & $Observe $step $context
    if ($state -ceq 'pending' -or (-not $retry -and $state -ceq 'new')) {
      & $Apply $step $context | Out-Null
      $state = & $Observe $step $context
    }
    if ($state -cne 'complete') {
      # The cleanup reason (inventory cause or failure code) travels with the bare step code, when there is one.
      $cause = if ($step -ceq 'cleanup' -and $context.cleanupStateCause) { ':' + $context.cleanupStateCause } else { '' }
      throw ('FLEET_STEP_NOT_CONFIRMED:' + $step + $cause)
    }
    Write-FleetLifecycleProgress $step 'end'
    if ($debug) { Add-ResultLine (Get-Key $context 'debugStageLog') (Out-Step $step 'ok' $null $null) }
    if ($debug -and $step -ceq 'cleanup') {
      $progress.debugCleanupComplete = $true
      $progress.step = 'install'
      Write-FleetProgress $file $progress
    }
  }
  if ($mode -ceq 'Reinstall' -and -not $debug) {
    $receipt = Get-Key $context.installed 'receiptSha256'
    if ($receipt -cnotmatch '^[0-9a-f]{64}$' -or $context.maintenance.returnReceiptId -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
      throw 'FLEET_REINSTALL_RESULT_REFUSED'
    }
    $progress.completion = @{ grantId = $context.grantId; nodeId = $context.nodeConnection.nodeId
      sourceSha256 = $context.sourceSha256; receiptSha256 = $receipt; returnReceiptId = $context.maintenance.returnReceiptId
      localVerification = Get-Key $context.installed 'localVerification' }
  }
  $progress.step = 'complete'
  Write-FleetProgress $file $progress
  @{ status = 'FLEET_LIFECYCLE_COMPLETE'; mode = $mode; operationId = $progress.operationId }
}

# -StaleReinstall: recovery\<operation>\approval.json and assets\ for the formal lane (-StaleReinstallApproval), which
# reads and checks them. A reinstall removes whatever is installed and installs the target package, so nothing of the
# installed package (its generation, classification, Grant, source, upgrade count, journal kind) is read: only the
# target (accepted, the package in -From), this node and registration, the consent. ($listed: every sums-listed name
# with the hash the caller has checked.)
#   the directory the journal names, for this same package: returned as it is, nothing written;
#   no journal: the one completed directory for this package, for the formal lane to replay;
#   otherwise (no journal, a journal of any other kind, one bound to another package or to an approval that is gone):
#   the fields and the live check first, all that differs in one refusal (Data['FleetStaleReinstallPreflight']) before
#   anything is written; then the directory, the assets, the approval.
function New-FleetStaleReinstallApproval([string]$from, [string]$bootstrap, [string]$operator, [bool]$zeroNodeConsent, $listed,
    [string]$nodeExe, [string]$tool, [string[]]$assetNames) {
  $uuid = '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
  $tag = 'fleet-node-' + (Get-ReleaseVersion @($listed.Keys))
  $acceptFile = Join-Path $from "$tag.acceptance.json"
  $recovery = Join-Path $FleetDebugRoot 'recovery'
  $made = { param($directory) $held = Join-Path $directory 'assets'
    @{ approval = (Join-Path $directory 'approval.json'); assets = $held; bootstrap = (Join-Path $held "$tag.bootstrap.ps1") } }
  $acceptSha = try { Sha256File $acceptFile } catch { $null }
  $journalRecord = Read-FleetRecoveryEvidence (Join-Path $FleetResources.journalRoot 'operation.json') 4096 -Optional
  $journal = Get-Key $journalRecord 'value'
  $bound = Get-Key $journal 'recoveryApprovalSha256'
  $journalOperation = try { Get-FleetProgressMaintenanceId $journal } catch { $null }
  if ($bound -and $journalOperation -cmatch $uuid) {
    $directory = Join-Path $recovery $journalOperation
    $existing = try { Read-FleetRecoveryEvidence (Join-Path $directory 'approval.json') 16384 -Optional } catch { $null }
    if ($existing -and $existing.sha256 -ceq $bound -and
        (Get-Key (Get-Key $existing.value 'targetFingerprint') 'acceptance_sha256') -ceq $acceptSha) { return (& $made $directory) }
  }
  $replay = $null
  if (-not $journalRecord) {
    $found = @()
    if (Get-FleetRecoveryPathItem $recovery) {
      foreach ($item in @(Get-ChildItem -LiteralPath $recovery -Directory -Force -ErrorAction Stop | Where-Object { $_.Name -cmatch $uuid })) {
        # A directory that cannot be read is not the one; the formal lane judges the one that is returned.
        $other = try { Read-FleetRecoveryEvidence (Join-Path $item.FullName 'approval.json') 16384 -Optional } catch { $null }
        if ($other -and (Get-FleetRecoveryPathItem (Join-Path $item.FullName 'lifecycle-receipt.json')) -and
            (Get-Key (Get-Key $other.value 'targetFingerprint') 'acceptance_sha256') -ceq $acceptSha) { $found += $item.FullName }
      }
    }
    if ($found.Count -eq 1) { $replay = $found[0] }
  }
  $problems = [Collections.Generic.List[string]]::new()
  $accept = try { (New-Object Web.Script.Serialization.JavaScriptSerializer).DeserializeObject([IO.File]::ReadAllText($acceptFile)) }
    catch { $problems.Add('acceptance:unreadable'); $null }
  $hashes = @{}
  foreach ($name in @((Join-Path $from 'SHA256SUMS'), (Join-Path $from "$tag.first-install.SHA256SUMS"), $bootstrap)) {
    $hashes[$name] = try { Sha256File $name } catch { $null }
  }
  # The node and its target are read from the server once, through the node's own connection, and judged as read.
  $probe = try {
    $kitJson = New-Object Web.Script.Serialization.JavaScriptSerializer -Property @{ MaxJsonLength = [int]::MaxValue }
    $kitRecord = Get-Key ($kitJson.DeserializeObject([IO.File]::ReadAllText((Join-Path $from "$tag.first-install-kit.json")))) 'record'
    Read-FleetLiveProbe (Connect-FleetMaintenance $kitRecord $null $nodeExe $tool)
  } catch {
    $code = [string]$_.Exception.Message
    $rows = @($_.Exception.Data['FleetRefusalChecks'] | Where-Object { $null -ne $_ })
    if ($rows.Count) { foreach ($row in $rows) { $problems.Add('live:' + (Get-Key $row 'code') + ':' + (Get-Key $row 'field')) } }
    else { $problems.Add('live:' + $(if ($code -cmatch '^[A-Z][A-Z0-9_]+$') { $code } else { 'unreadable' })) }
    $null
  }
  $live = Get-Key $probe 'fleetTarget'
  $target = [ordered]@{}
  foreach ($field in @('repository','version','grant_id','receipt_id','accepted_at','request_sha256','archive_sha256','acceptance_sha256')) {
    $target[$field] = Get-Key $live $field
  }
  # The operation before this one is the server's: what it has this node under now. Its drain receipt is carried only
  # while the server still holds the node delisted under it.
  $maintenance = Get-Key $probe 'maintenance'
  # The completed directory is replayed only while that completion still holds: its install receipt in place and running,
  # the server returned under its operation with its return receipt. Otherwise it is the past: the same package is
  # reinstalled with a new approval (the server's operation is now that one, so the new approval's id differs).
  if ($replay) {
    $done = try { (Read-FleetRecoveryEvidence (Join-Path $replay 'lifecycle-receipt.json') 16384).value } catch { $null }
    $doneReceipt = Get-Key $done 'receiptSha256'
    if ($probe -and $doneReceipt -cmatch '^[a-f0-9]{64}$' -and (Get-Key $maintenance 'state') -ceq 'returned' -and
        (Get-Key $maintenance 'operationId') -ceq (Get-Key $done 'maintenanceOperationId') -and
        (Get-Key $maintenance 'receiptId') -ceq (Get-Key $done 'returnReceiptId') -and
        (Test-FleetInstalledReceipt $doneReceipt)) { return (& $made $replay) }
  }
  $previousOperation = Get-Key $live 'operation_id'
  $previousDrain = if ($previousOperation -and (Get-Key $maintenance 'state') -ceq 'delisted' -and
    (Get-Key $maintenance 'operationId') -ceq $previousOperation) { Get-Key $maintenance 'receiptId' } else { $null }
  $journalId = Get-Key $journal 'operationId'
  $approval = [ordered]@{ contract = 'whimwren.independent-ci.stale-reinstall-approval/1'; operatorSid = $operator
    journalId = $journalId; maintenanceOperationId = $null; zeroNodeConsent = $zeroNodeConsent
    nodeId = Get-Key $probe 'nodeId'; bindingId = Get-Key $probe 'bindingId'; bindingGeneration = Get-Key $probe 'bindingGeneration'
    previousOperationId = $previousOperation; previousDrainReceiptId = $previousDrain
    sourceSha256 = Get-Key $accept 'ciSourceManifestSha256'; bootstrapSha256 = Get-Key $listed "$tag.bootstrap.ps1"
    sumsSha256 = $hashes[(Join-Path $from 'SHA256SUMS')]; firstInstallSumsSha256 = $hashes[(Join-Path $from "$tag.first-install.SHA256SUMS")]
    targetFingerprint = $target }
  if ($journalRecord -and $journalId -cnotmatch '^[0-9a-f]{32}$') { $problems.Add('journalId') }
  if ($approval.bindingGeneration -isnot [int] -or $approval.bindingGeneration -lt 1) { $problems.Add('bindingGeneration') }
  foreach ($field in @('nodeId','bindingId')) { if ($approval[$field] -cnotmatch $uuid) { $problems.Add($field) } }
  foreach ($field in @('previousOperationId','previousDrainReceiptId')) {
    if ($null -ne $approval[$field] -and $approval[$field] -cnotmatch $uuid) { $problems.Add($field) }
  }
  foreach ($field in @('sourceSha256','bootstrapSha256','sumsSha256','firstInstallSumsSha256')) {
    if ($approval[$field] -cnotmatch '^[a-f0-9]{64}$') { $problems.Add($field) }
  }
  # A binding the journal records is the one the server reports, and the target the server reports is the package in -From.
  $same = [ordered]@{
    'journal.bindingId' = @((Get-Key $journal 'bindingId'), $approval.bindingId)
    'journal.bindingGeneration' = @((Get-Key $journal 'bindingGeneration'), $approval.bindingGeneration)
    'fleetTarget.version' = @($target.version, $tag.Substring(11))
    'fleetTarget.repository' = @($target.repository, (Get-Key $accept 'repository'))
    'fleetTarget.grant_id' = @($target.grant_id, (Get-Key $accept 'cluedDecision'))
    'fleetTarget.archive_sha256' = @($target.archive_sha256, (Get-Key $listed "$tag.tar"))
    'fleetTarget.acceptance_sha256' = @($target.acceptance_sha256, $acceptSha)
    'bootstrap' = @($(if ($bootstrap -ieq (Join-Path $from "$tag.bootstrap.ps1")) { $hashes[$bootstrap] }), $approval.bootstrapSha256)
  }
  foreach ($name in $same.Keys) {
    if ($name -clike 'journal.*' -and $null -eq $same[$name][0]) { continue }
    if ($null -eq $same[$name][0] -or $same[$name][0] -cne $same[$name][1]) { $problems.Add($name) }
  }
  foreach ($field in @('receipt_id','accepted_at','request_sha256')) { if (-not $target[$field]) { $problems.Add('fleetTarget.' + $field) } }
  $approval.maintenanceOperationId = Get-FleetStaleReinstallOperationId $journalId $approval.nodeId $approval.bindingId $approval.bindingGeneration $previousOperation $target.grant_id
  if (-not $journalRecord) { $approval.journalId = $approval.maintenanceOperationId.Replace('-', '') }
  if ($probe) {
    try { $null = Assert-FleetStaleReinstallProbe $probe $approval $previousOperation } catch {
      $code = [string]$_.Exception.Message
      $problems.Add($(if ($code -cmatch '^[A-Z][A-Z0-9_]+(?::[A-Za-z0-9_.,:-]*)?$') { $code } else { 'probe:unreadable' }))
    }
  }
  if (-not (Get-Key $live 'has_other_healthy') -and -not $zeroNodeConsent) { $problems.Add('FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT') }
  if ($problems.Count) {
    $only = $problems.Count -eq 1 -and $problems[0] -ceq 'FLEET_MAINTENANCE_NEEDS_SOLE_NODE_CONSENT'
    $exception = [InvalidOperationException]::new($(if ($only) { $problems[0] } else { 'FLEET_STALE_REINSTALL_PREFLIGHT_REFUSED' }))
    $exception.Data['FleetStaleReinstallPreflight'] = @($problems)
    throw $exception
  }
  # The root's own access list belongs to the debug session; one that is not there yet is made administrators-only.
  $directory = Join-Path $recovery $approval.maintenanceOperationId
  $assets = Join-Path $directory 'assets'
  if (-not (Get-FleetRecoveryPathItem $FleetDebugRoot)) { New-FleetDebugDirectory $FleetDebugRoot }
  foreach ($path in @($recovery, $directory, $assets)) { New-FleetDebugDirectory $path }
  foreach ($file in @(Get-ChildItem -LiteralPath $from -File -Force | Where-Object { @($assetNames) -ccontains $_.Name })) {
    $sha = Get-Key $listed $file.Name
    if (-not $sha) { $sha = Sha256File $file.FullName }
    $held = Join-Path $assets $file.Name
    if ([IO.File]::Exists($held)) {
      if ((Sha256File $held) -ceq $sha) { continue }
      [IO.File]::Delete($held)
    }
    $null = Copy-ToWork $file.FullName $assets $sha
  }
  # Not named by the journal yet: the same directory, the approval as the server is now.
  Write-FleetJournalJson (Join-Path $directory 'approval.json') $approval
  & $made $directory
}

# The host stage's elevation (moved from bootstrap.ps1, which the first-generation residents download under a size limit): loaded with this file by
# Invoke-Bootstrap; Invoke-Elevated is here too (7ff9b7b6), Test-UacDeclined is bootstrap's own.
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

# One elevated stage of this same file (moved from bootstrap.ps1 for its size limit, 7ff9b7b6) (-File, arguments one by one). Returns its exit, its last JSON object and the output file;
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
      $latest = Get-FleetDeliverySubject $script:ReinstallPreflight.operatorSid $ReinstallOperation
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
      Stop-Bootstrap $step $code $(if ($_.Exception.Data.Contains('problems')) { @{ problems = @($_.Exception.Data['problems']) } })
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
# One ShellExecuteEx start (verb runas): unlike Start-Process -Verb, whose error keeps only the message, a failure here keeps its
# Win32Exception (1223: the prompt declined or expired) for Test-UacDeclined. The arguments are joined with blanks, as Start-Process did.
# 048768df: the stage's window is hidden. Its lines go to the -Result file and the Owner's window shows them; a visible one could only
# be clicked into a selection that holds every write (the UAC prompt itself is shown as before).
function Start-ShellRunAs([string]$file, [string[]]$arguments, [string]$verb = 'runas') {
  $si = New-Object Diagnostics.ProcessStartInfo
  $si.FileName = $file; $si.Arguments = (@($arguments) -join ' ')
  $si.UseShellExecute = $true; $si.Verb = $verb; $si.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
  [Diagnostics.Process]::Start($si)
}
