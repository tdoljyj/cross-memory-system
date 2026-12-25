# The low-privilege task has a fixed action, delivery root and bootstrap arguments.
param([switch]$VerifyInstalledEntry, [string]$ExpectedOperatorSid, [string]$ExpectedEntrySha256)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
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
$FleetDeliveryRoot = 'C:\ProgramData\WhimwrenFleetDelivery'
$FleetResidentRoot = NodeName 'C:\ProgramData\WhimwrenIndependentCI\resident' $Brand
$FleetReinstallTask = NodeName 'WhimwrenCIFleetReinstall' $Brand
$FleetReinstallFolder = NodeName 'Whimwren' $Brand
$FleetDeliveryPowerShell = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$FleetReinstallExecutable = 'C:\Windows\System32\conhost.exe'
$FleetReinstallArguments = '--headless ' + $FleetDeliveryPowerShell + ' -NoProfile -ExecutionPolicy Bypass -File ' + (Join-Path $FleetDeliveryRoot 'interactive.ps1')
$FleetDeliveryResidentSid = 'S-1-5-80-692288205-3332018704-1695520346-2980220175-3625982629'

function Get-FleetDeliveryAcl([string]$operator, [bool]$claims) {
  $opMask = if ($claims) { '0x1301bf' } else { '0x1200a9' }
  'O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)' +
    "(A;OICI;0x1200a9;;;$FleetDeliveryResidentSid)(A;OICI;$opMask;;;$operator)"
}

function Assert-FleetDeliveryAcl([string]$dir, [string]$operator, [bool]$claims) {
  $entry = Get-Item -LiteralPath $dir -Force
  $actual = Get-Acl -LiteralPath $dir
  $expected = [Security.AccessControl.DirectorySecurity]::new()
  $expected.SetSecurityDescriptorSddlForm((Get-FleetDeliveryAcl $operator $claims))
  $sid = [Security.Principal.SecurityIdentifier]
  $access = { param($acl) @($acl.GetAccessRules($true, $true, $sid)) | ForEach-Object {
    "$($_.IdentityReference)|$($_.FileSystemRights)|$($_.AccessControlType)|$($_.InheritanceFlags)|$($_.PropagationFlags)|$($_.IsInherited)"
  } | Sort-Object }
  if (-not $entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      -not $actual.AreAccessRulesProtected -or $actual.GetOwner($sid).Value -cnotin @('S-1-5-18','S-1-5-32-544') -or
      ((& $access $actual) -join ',') -cne ((& $access $expected) -join ',')) {
    throw 'FLEET_REINSTALL_ROOT_REFUSED'
  }
}

function Get-FleetReinstallTaskSddl([string]$operator) {
  "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;$operator)"
}

function Test-FleetReinstallTaskDefinition($task, [string]$operator, [bool]$allowDisabled = $false) {
  # allowDisabled excuses only the Enabled flag: a stale reinstall's own stop-writers step leaves this task disabled.
  if (-not $task -or (-not $task.Enabled -and -not $allowDisabled)) { return $false }
  $def = $task.Definition
  if ($def.Principal.RunLevel -ne 0 -or $def.Principal.LogonType -ne 3 -or $def.Settings.MultipleInstances -ne 2 -or
      $def.Actions.Count -ne 1 -or $def.Triggers.Count -ne 3) { return $false }
  $id = [string]$def.Principal.UserId
  if ($id -notlike 'S-1-*') { $id = ([Security.Principal.NTAccount]::new($id)).Translate([Security.Principal.SecurityIdentifier]).Value }
  $action = $def.Actions.Item(1)
  if ($id -cne $operator -or $action.Path -cne $FleetReinstallExecutable -or $action.Arguments -cne $FleetReinstallArguments) { return $false }
  $logon = $def.Triggers.Item(1); $unlock = $def.Triggers.Item(2); $periodic = $def.Triggers.Item(3)
  if ($logon.Type -ne 9 -or $unlock.Type -ne 11 -or $unlock.StateChange -ne 8 -or $periodic.Type -ne 1 -or
      $periodic.Repetition.Interval -cne 'PT1M' -or -not ($logon.Enabled -and $unlock.Enabled -and $periodic.Enabled)) { return $false }
  $sddl = [Security.AccessControl.RawSecurityDescriptor]::new((Get-FleetReinstallTaskSddl $operator))
  $actual = [Security.AccessControl.RawSecurityDescriptor]::new($task.GetSecurityDescriptor(4))
  # Task Scheduler adds the auto-inherited control flag when storing a protected DACL.
  if (-not ($actual.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) -or
      -not $actual.DiscretionaryAcl) { return $false }
  $expected = [byte[]]::new($sddl.DiscretionaryAcl.BinaryLength)
  $stored = [byte[]]::new($actual.DiscretionaryAcl.BinaryLength)
  $sddl.DiscretionaryAcl.GetBinaryForm($expected, 0)
  $actual.DiscretionaryAcl.GetBinaryForm($stored, 0)
  [Convert]::ToBase64String($expected) -ceq [Convert]::ToBase64String($stored)
}

function Get-FleetReinstallScheduledTask {
  $scheduler = New-Object -ComObject 'Schedule.Service'; $scheduler.Connect()
  $scheduler.GetFolder('\' + $FleetReinstallFolder).GetTask($FleetReinstallTask)
}

function Assert-FleetReinstallEntry([string]$operator, [string]$expectedSha256, [switch]$AllowDisabledTask) {
  if ($operator -cnotmatch '^S-1-5-21-(?:[0-9]+-){3}[0-9]+$') { throw 'FLEET_REINSTALL_OPERATOR_REFUSED' }
  try {
    Assert-FleetDeliveryAcl $FleetDeliveryRoot $operator $false
    Assert-FleetDeliveryAcl (Join-Path $FleetDeliveryRoot 'claims') $operator $true
  } catch { throw 'FLEET_REINSTALL_ROOT_REFUSED' }
  try {
    $entry = Get-Item -LiteralPath (Join-Path $FleetDeliveryRoot 'interactive.ps1') -Force
    if ($entry.PSIsContainer -or $entry.LinkType -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $expectedSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        (Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expectedSha256) {
      throw 'FLEET_REINSTALL_ENTRY_CHANGED'
    }
    $acl = Get-Acl -LiteralPath $entry.FullName
    $sid = [Security.Principal.SecurityIdentifier]
    $rules = @($acl.GetAccessRules($true, $true, $sid))
    if ($acl.GetOwner($sid).Value -cnotin @('S-1-5-18','S-1-5-32-544') -or
        @($rules | Where-Object {
          $_.AccessControlType -ne 'Allow' -or ($_.IdentityReference.Value -cnotin @('S-1-5-18','S-1-5-32-544') -and
            ([int]$_.FileSystemRights -band 0x500d0156))
        }).Count -or -not @($rules | Where-Object {
          $_.IdentityReference.Value -ceq $operator -and ([int]$_.FileSystemRights -band 0x120089) -eq 0x120089
        }).Count) { throw 'FLEET_REINSTALL_ENTRY_CHANGED' }
  } catch { throw 'FLEET_REINSTALL_ENTRY_CHANGED' }
  try {
    if (-not (Test-FleetReinstallTaskDefinition (Get-FleetReinstallScheduledTask) $operator ([bool]$AllowDisabledTask))) {
      throw 'FLEET_REINSTALL_TASK_READBACK_MISMATCH'
    }
  } catch { throw 'FLEET_REINSTALL_TASK_READBACK_MISMATCH' }
}

function Install-FleetReinstallEntry([string]$operator, [string]$scriptPath) {
  if ($env:WHIMWREN_UNDER_TEST -or $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT -or $operator -cnotmatch '^S-1-5-21-(?:[0-9]+-){3}[0-9]+$') {
    throw 'FLEET_REINSTALL_INSTALL_REFUSED'
  }
  $claims = Join-Path $FleetDeliveryRoot 'claims'
  foreach ($dir in @($FleetDeliveryRoot, $claims)) {
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetSecurityDescriptorSddlForm((Get-FleetDeliveryAcl $operator ($dir -ceq $claims)))
    [void][IO.Directory]::CreateDirectory($dir, $security)
    Assert-FleetDeliveryAcl $dir $operator ($dir -ceq $claims)
  }
  $entry = Join-Path $FleetDeliveryRoot 'interactive.ps1'
  $temp = $entry + '.' + [Guid]::NewGuid().ToString('N')
  [IO.File]::Copy($scriptPath, $temp, $false)
  if ([IO.File]::Exists($entry)) {
    if ((Get-Item -LiteralPath $entry -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'FLEET_REINSTALL_ENTRY_CHANGED' }
    [IO.File]::Replace($temp, $entry, [NullString]::Value)
  } else { [IO.File]::Move($temp, $entry) }
  $service = New-Object -ComObject 'Schedule.Service'; $service.Connect()
  $folder = $service.GetFolder('\' + $FleetReinstallFolder)
  $def = $service.NewTask(0)
  $def.Principal.UserId = $operator; $def.Principal.LogonType = 3; $def.Principal.RunLevel = 0
  $def.Settings.MultipleInstances = 2; $def.Settings.ExecutionTimeLimit = 'PT0S'
  $def.Settings.DisallowStartIfOnBatteries = $false; $def.Settings.StopIfGoingOnBatteries = $false
  $logon = $def.Triggers.Create(9); $logon.UserId = $operator
  $unlock = $def.Triggers.Create(11); $unlock.UserId = $operator; $unlock.StateChange = 8
  $periodic = $def.Triggers.Create(1); $periodic.StartBoundary = [DateTime]::Now.ToString('s'); $periodic.Repetition.Interval = 'PT1M'
  $action = $def.Actions.Create(0); $action.Path = $FleetReinstallExecutable; $action.Arguments = $FleetReinstallArguments
  # TASK_CREATE_OR_UPDATE | TASK_DONT_ADD_PRINCIPAL_ACE
  $null = $folder.RegisterTaskDefinition($FleetReinstallTask, $def, 22, $null, $null, 3, (Get-FleetReinstallTaskSddl $operator))
  $hash = (Get-FileHash -LiteralPath $scriptPath -Algorithm SHA256).Hash.ToLowerInvariant()
  Assert-FleetReinstallEntry $operator $hash
  $hash
}

function Read-FleetDeliveryJson([string]$file, [long]$limit = 262144) {
  $entry = Get-Item -LiteralPath $file -Force
  if ($entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $entry.Length -lt 1 -or $entry.Length -gt $limit) {
    throw 'FLEET_REINSTALL_RECORD_REFUSED'
  }
  [IO.File]::ReadAllText($file) | ConvertFrom-Json
}

# The node's own hold-after-install (same rule as src/install-hold.mjs; T8 pins it to install.mjs reasonsOf): the current
# receipt's installedPackage.version gives the hold-after-install reason, and state\PAUSED.json carries it as source.reason.
# An install that died before its return step leaves it behind: it is stale, so the reinstall goes ahead and its cleanup
# removes it. A version over 80 characters or not in version form does not count (refused as before).
function Get-FleetInstallHoldReason([string]$version) {
  if ([string]::IsNullOrEmpty($version) -or $version.Length -gt 80 -or $version -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._+-]*$') { return $null }
  'fleet-node-reinstall-' + ($version.ToLowerInvariant() -creplace '[^a-z0-9-]', '-') + '-hold-after-install'
}

function Test-FleetInstallHoldAfterInstall([string]$root) {
  try {
    $current = Read-FleetDeliveryJson (Join-Path $root 'upgrade\current.json') 65536
    $hash = [string]$current.installReceiptSha256
    if ($hash -cnotmatch '^[0-9a-f]{64}$') { return $false }
    $bytes = [IO.File]::ReadAllBytes((Join-Path $root 'install\install-receipt.json'))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $actual = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) } finally { $sha.Dispose() }
    if ($actual -cne $hash) { return $false }
    $receipt = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
    $reason = Get-FleetInstallHoldReason ([string]$receipt.installedPackage.version)
    $hold = Read-FleetDeliveryJson (Join-Path $root 'state\PAUSED.json') 65536
    return ($null -ne $reason -and $null -ne $hold.source -and ([string]$hold.source.reason) -ceq $reason)
  } catch { return $false }
}

# 281ec901: the upgrader's own pause of an operation that is the current ROLLBACK_FAILED is the node's own too: the reinstall deletes
# the whole resident with it. Same rule as src/install-hold.mjs (pause-kind.mjs 'upgrade' kind: reason "resident-upgrade <opId> <seq>"
# and requestSha256 = the digest of its canonical request bytes; src/upgrade-ops.mjs: the terminal of <opId> is ROLLBACK_FAILED and no
# other operation has a later SUCCEEDED / SUCCEEDED_STILL_PAUSED terminal). T8 pins the three copies to one table.
function Get-FleetOpTerminal([string]$dir) {
  try {
    $terminal = Read-FleetDeliveryJson (Join-Path $dir '900-terminal.json') 65536
    if ($terminal -is [psobject] -and ([string]$terminal.kind) -ceq 'terminal') { return $terminal }
  } catch { }
  $null
}
function Get-FleetOpTime($terminal) {
  $value = $terminal.at
  if ($value -is [DateTime]) { return [DateTimeOffset]$value.ToUniversalTime() }
  $parsed = [DateTimeOffset]::MinValue
  if ([DateTimeOffset]::TryParse([string]$value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$parsed)) { return $parsed }
  $null
}
function Test-FleetRollbackFailedHold([string]$root) {
  try {
    $hold = Read-FleetDeliveryJson (Join-Path $root 'state\PAUSED.json') 65536
    $reason = [string]$hold.source.reason
    $match = [regex]::Match($reason, '\Aresident-upgrade ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) [1-9][0-9]{0,2}\z')
    if (-not $match.Success) { return $false }
    $canonical = '{"contract":"whimwren.independent-ci.resident-pause/1","reason":"' + $reason + '"}' + [char]10
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $digest = -join ($sha.ComputeHash((New-Object Text.UTF8Encoding($false)).GetBytes($canonical)) | ForEach-Object { $_.ToString('x2') }) } finally { $sha.Dispose() }
    if (([string]$hold.source.requestSha256) -cne $digest) { return $false }
    $opId = $match.Groups[1].Value
    $ops = Join-Path $root 'upgrade\ops'
    foreach ($path in @($root, $ops, (Join-Path $ops $opId))) {
      $entry = Get-Item -LiteralPath $path -Force
      if (-not $entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
    }
    $failed = Get-FleetOpTerminal (Join-Path $ops $opId)
    if ($null -eq $failed -or ([string]$failed.outcome) -cne 'ROLLBACK_FAILED') { return $false }
    $failedAt = Get-FleetOpTime $failed
    if ($null -eq $failedAt) { return $true }   # no usable time: any doubt keeps the current fault
    foreach ($other in @(Get-ChildItem -LiteralPath $ops -Directory -Force)) {
      if ($other.Name -ceq $opId) { continue }
      $terminal = Get-FleetOpTerminal $other.FullName
      if ($null -eq $terminal -or (@('SUCCEEDED', 'SUCCEEDED_STILL_PAUSED') -cnotcontains ([string]$terminal.outcome))) { continue }
      $when = Get-FleetOpTime $terminal
      if ($null -ne $when -and $when -gt $failedAt) { return $false }
    }
    return $true
  } catch { return $false }
}

function Test-FleetOwnInstallHold([string]$root) {
  (Test-FleetInstallHoldAfterInstall $root) -or (Test-FleetRollbackFailedHold $root)
}

function Add-FleetInteractiveDesktopType {
  if ('WhimwrenFleetInteractiveDesktop' -as [type]) { return }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WhimwrenFleetInteractiveDesktop {
    [DllImport("wtsapi32.dll", SetLastError=true)]
    static extern bool WTSQuerySessionInformationW(IntPtr server, int session, int type, out IntPtr data, out int bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(int flags, bool inherit, int access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern bool GetUserObjectInformation(IntPtr desktop, int type, StringBuilder name, int bytes, out int needed);
    [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint Size; public uint Time; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("kernel32.dll")] static extern uint GetTickCount();
    public static bool Active(int session) {
        IntPtr data; int bytes;
        if (session <= 0 || !WTSQuerySessionInformationW(IntPtr.Zero,session,8,out data,out bytes)) return false;
        try { if (bytes < 4 || Marshal.ReadInt32(data) != 0) return false; }
        finally { WTSFreeMemory(data); }
        IntPtr desktop=OpenInputDesktop(0,false,1);
        if (desktop==IntPtr.Zero) return false;
        try {
            var name=new StringBuilder(256);
            return GetUserObjectInformation(desktop,2,name,512,out bytes) && name.ToString()=="Default";
        } finally { CloseDesktop(desktop); }
    }
    // Milliseconds since this session's last input; the uint subtraction wraps with the tick count exactly as Windows does.
    public static long LastInputMilliseconds() {
        var info=new LastInput(); info.Size=(uint)Marshal.SizeOf(typeof(LastInput));
        if (!GetLastInputInfo(ref info)) return -1;
        return unchecked((uint)(GetTickCount()-info.Time));
    }
}
'@
}

function Test-FleetInteractiveDesktop {
  Add-FleetInteractiveDesktopType
  [WhimwrenFleetInteractiveDesktop]::Active([Diagnostics.Process]::GetCurrentProcess().SessionId)
}

# The last input in this session as a UTC time, or $null when Windows cannot say: a guess never becomes an away/return mark.
function Get-FleetLastInputAt {
  Add-FleetInteractiveDesktopType
  try {
    $ms = [WhimwrenFleetInteractiveDesktop]::LastInputMilliseconds()
    if ($ms -lt 0) { return $null }
    [DateTimeOffset]::UtcNow.AddMilliseconds(-[double]$ms)
  } catch { return $null }
}

function Get-FleetReinstallDelivery([string]$operatorSid, [string]$operationId) {
  # The node and its fleet target are checked against the server by the elevated bootstrap itself, not here against the
  # Broker's cached projection. 7ff9b7b6: every mismatch is named at once (Data['problems']); an expired delivery is stale, not
  # changed: expiry alone is FLEET_REINSTALL_DELIVERY_EXPIRED (the Broker renews it, the preflight is retried).
  $p = Read-FleetDeliveryJson (Join-Path $FleetDeliveryRoot 'pending.json') 16384
  $c = Read-FleetDeliveryJson (Join-Path $FleetResidentRoot 'upgrade\current.json')
  $now = [DateTimeOffset]::UtcNow
  $problems = New-Object Collections.Generic.List[string]
  foreach ($t in @(@('contract', { $p.contract -ceq 'whimwren.independent-ci.fleet-reinstall/1' }), @('operatorSid', { $p.operatorSid -ceq $operatorSid }),
      @('operationId', { $p.operationId -cmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -and (-not $operationId -or $p.operationId -ceq $operationId) }),
      @('requestSha256', { $p.requestSha256 -cmatch '^[0-9a-f]{64}$' }),
      @('version', { $p.targetFingerprint.version -cmatch '^[A-Za-z0-9][A-Za-z0-9._+-]*$' }),
      @('upgradeOrdinal', { $co = $c.PSObject.Properties['upgradeOrdinal']; $po = $p.PSObject.Properties['upgradeOrdinal']; $co -and $po -and $co.Value -eq $po.Value }), @('installReceiptSha256', { $c.installReceiptSha256 -ceq $p.installReceiptSha256 }),
      @('paused', { -not [IO.File]::Exists((Join-Path $FleetResidentRoot 'state\PAUSED.json')) -or (Test-FleetOwnInstallHold $FleetResidentRoot) }),
      @('upgrade', { $u = Read-FleetDeliveryJson (Join-Path $FleetResidentRoot 'upgrade\status.json'); -not $u.op -or $u.op.state -cin @('SUCCEEDED',
        'SUCCEEDED_STILL_PAUSED','REFUSED','GRANT_REJECTED','GRANT_EXPIRED','CANCELLED','STALE','ROLLED_BACK_PAUSED') }),
      @('expiresAt', { ([DateTimeOffset]$p.expiresAt) -gt $now }))) {
    if (-not $(try { [bool](& $t[1]) } catch { $false })) { $problems.Add($t[0]) }
  }
  if ($problems.Count) {
    $e = New-Object InvalidOperationException($(if (@($problems | Where-Object { $_ -cnotin @('paused','upgrade','expiresAt') }).Count) {
        'FLEET_REINSTALL_SUBJECT_CHANGED' } elseif ($problems.Contains('paused')) { 'FLEET_REINSTALL_PAUSED' }
      elseif ($problems.Contains('upgrade')) { 'FLEET_REINSTALL_UPGRADE_IN_PROGRESS' } else { 'FLEET_REINSTALL_DELIVERY_EXPIRED' }))
    $e.Data['problems'] = @($problems)
    throw $e
  }
  $p
}

function Get-FleetReinstallAssetDirectory($delivery) {
  Join-Path $FleetDeliveryRoot ($delivery.requestSha256 + '\' + $delivery.operationId + '\assets')
}

function Write-FleetOperatorRecord([string]$file, $value, [switch]$Create) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($value | ConvertTo-Json -Compress))
  $temp = $file + '.' + [Guid]::NewGuid().ToString('N')
  try {
    $stream = [IO.FileStream]::new($temp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    if (-not $Create -and [IO.File]::Exists($file)) { [IO.File]::Replace($temp, $file, [NullString]::Value) }
    else { [IO.File]::Move($temp, $file) }
  } finally { [IO.File]::Delete($temp) }
}

function Get-FleetPreflightState([string]$operationId, [string]$code, [DateTimeOffset]$now) {
  $retry = $code -cin @('PREREQ_DOWNLOAD_RETRY_EXHAUSTED','FLEET_WAITING_FOR_IDLE','FLEET_WAITING_FOR_OWNER_SESSION','RENEW_BUSY',
    'FLEET_REINSTALL_PERMIT_TIMEOUT','FLEET_REINSTALL_PERMIT_EXPIRED','FLEET_REINSTALL_DELIVERY_EXPIRED',
    'FLEET_REINSTALL_DISK_FULL','FLEET_REINSTALL_BROKER_UNAVAILABLE')
  @{
    operationId = $operationId; phase = $(if ($retry) { 'RETRY_PREFLIGHT' } elseif ($code) { 'FAILED' } else { 'PREFLIGHT' })
    code = $code; pid = $PID; at = $now.ToString('o'); retryAt = $(if ($retry) { $now.AddMinutes(1).ToString('o') } else { $null })
  }
}

function Test-FleetPreflightDue([string]$operationId) {
  $claim = Join-Path $FleetDeliveryRoot ('claims\' + $operationId)
  if ([IO.File]::Exists($claim + '.spent.json') -or [IO.File]::Exists($claim + '.launched.json')) { return $false }
  $file = $claim + '.json'
  if (-not [IO.File]::Exists($file)) { return $true }
  $state = Read-FleetDeliveryJson $file 4096
  $state.operationId -ceq $operationId -and ($state.phase -ceq 'PREFLIGHT' -or
    ($state.phase -ceq 'RETRY_PREFLIGHT' -and [DateTimeOffset]$state.retryAt -le [DateTimeOffset]::UtcNow))
}

# A declined launch (Win32 1223: ShellExecuteEx created no process, so no elevated run happened) leaves this operation used up.
# These marks only measure the owner's absence: away once the owner is gone, return once the owner is back, each written once.
function Test-FleetDeclinedLaunch([string]$operationId) {
  $claim = Join-Path $FleetDeliveryRoot ('claims\' + $operationId)
  if (-not [IO.File]::Exists($claim + '.declined.json') -or -not [IO.File]::Exists($claim + '.spent.json')) { return $false }
  try {
    $declined = Read-FleetDeliveryJson ($claim + '.declined.json') 4096
    $spent = Read-FleetDeliveryJson ($claim + '.spent.json') 4096
    return ($declined.operationId -ceq $operationId -and $spent.operationId -ceq $operationId -and $declined.nonce -ceq $spent.nonce)
  } catch { return $false }
}

# The one rule for "the owner left and came back" after a declined prompt (entry A's markers here, entry B's window in bootstrap).
# Before an away mark: 'away' when the desktop is not interactive, the session changed, or the last input is no later than the decline;
# otherwise 'declined'. After it: 'back' once the desktop is interactive with input later than the away mark; otherwise 'away'.
function Get-FleetOwnerReturnState($declined, $away, [bool]$interactive, [int]$session, $lastInput) {
  if ($null -eq $away) {
    if (-not $interactive -or [int]$declined.sessionId -ne $session -or
        ($null -ne $lastInput -and [DateTimeOffset]$lastInput -le [DateTimeOffset]$declined.at)) { return 'away' }
    return 'declined'
  }
  if ($interactive -and $null -ne $lastInput -and [DateTimeOffset]$lastInput -gt [DateTimeOffset]$away) { return 'back' }
  'away'
}

# $true for an operation that already has a declined marker (its launch stays used up; only a new operation is launched).
function Update-FleetOwnerReturn {
  $operationId = ''
  try { $operationId = [string](Read-FleetDeliveryJson (Join-Path $FleetDeliveryRoot 'pending.json') 16384).operationId } catch { return $false }
  if ($operationId -cnotmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$' -or -not (Test-FleetDeclinedLaunch $operationId)) { return $false }
  $claim = Join-Path $FleetDeliveryRoot ('claims\' + $operationId)
  $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
  $at = [DateTimeOffset]::UtcNow.ToString('o')
  if (-not [IO.File]::Exists($claim + '.away.json')) {
    $declined = $null
    try { $declined = Read-FleetDeliveryJson ($claim + '.declined.json') 4096 } catch { return $true }
    $left = (Get-FleetOwnerReturnState $declined $null (Test-FleetInteractiveDesktop) $session (Get-FleetLastInputAt)) -ceq 'away'
    # Only a new file: the owner is asked once per decline, never once per run of this task.
    if ($left) { try { Write-FleetOperatorRecord ($claim + '.away.json') @{ operationId = $operationId; sessionId = $session; at = $at } -Create } catch { } }
    return $true
  }
  if (-not [IO.File]::Exists($claim + '.return.json')) {
    $away = $null
    try { $away = Read-FleetDeliveryJson ($claim + '.away.json') 4096 } catch { return $true }
    if ($null -ne $away -and (Get-FleetOwnerReturnState $null ([DateTimeOffset]$away.at) (Test-FleetInteractiveDesktop) $session (Get-FleetLastInputAt)) -ceq 'back') {
      try { Write-FleetOperatorRecord ($claim + '.return.json') @{ operationId = $operationId; sessionId = $session; at = $at } -Create } catch { }
    }
  }
  return $true
}

function Write-FleetReinstallClaim([string]$operationId, [string]$phase, [string]$code, [switch]$Create) {
  $file = Join-Path $FleetDeliveryRoot ('claims\' + $operationId + '.json')
  $value = Get-FleetPreflightState $operationId $code ([DateTimeOffset]::UtcNow)
  if ($phase -cne 'PREFLIGHT') { $value.phase = $phase }
  Write-FleetOperatorRecord $file $value -Create:$Create
}

function Request-FleetReinstallLaunchPermit($delivery) {
  $id = $delivery.operationId
  $nonce = [Guid]::NewGuid().ToString('D')
  $assets = Split-Path -Parent (Get-FleetReinstallAssetDirectory $delivery)
  $response = Join-Path $assets 'launch-response.json'
  $permit = Join-Path $assets 'launch-permit.json'
  $claim = Join-Path $FleetDeliveryRoot ('claims\' + $id)
  if ([IO.File]::Exists($claim + '.spent.json') -or [IO.File]::Exists($claim + '.launched.json')) { throw 'FLEET_REINSTALL_ALREADY_CLAIMED' }
  Write-FleetOperatorRecord ($claim + '.launch.json') @{
    operationId = $id; nonce = $nonce; at = [DateTimeOffset]::UtcNow.ToString('o')
  }
  $watch = [Diagnostics.Stopwatch]::StartNew()
  while ($watch.Elapsed.TotalMinutes -lt 2) {
    if ([IO.File]::Exists($permit)) {
      $candidate = Read-FleetDeliveryJson $permit 4096
      if ($candidate.operationId -ceq $id -and $candidate.nonce -ceq $nonce) { return @{ path = $permit; nonce = $nonce } }
    }
    if ([IO.File]::Exists($response)) {
      $answer = Read-FleetDeliveryJson $response 4096
      if ($answer.operationId -ceq $id -and $answer.nonce -ceq $nonce) { throw $answer.code }
    }
    Start-Sleep -Milliseconds 200
  }
  throw 'FLEET_REINSTALL_PERMIT_TIMEOUT'
}

function Assert-FleetReinstallLaunchPermit($delivery, $request, [DateTimeOffset]$now = [DateTimeOffset]::UtcNow) {
  $permit = Read-FleetDeliveryJson $request.path 4096
  if ($permit.contract -cne 'whimwren.independent-ci.fleet-reinstall-launch/1' -or $permit.nonce -cne $request.nonce -or
      $permit.operationId -cne $delivery.operationId -or $permit.requestSha256 -cne $delivery.requestSha256 -or
      $permit.bindingId -cne $delivery.bindingId -or $permit.bindingGeneration -ne $delivery.bindingGeneration -or
      $permit.installReceiptSha256 -cne $delivery.installReceiptSha256 -or $permit.hasPeer -ne $delivery.hasPeer) {
    throw 'FLEET_REINSTALL_PERMIT_REFUSED'
  }
  if ([DateTimeOffset]$permit.expiresAt -le $now) { throw 'FLEET_REINSTALL_PERMIT_EXPIRED' }
}

function Invoke-FleetInteractiveReinstall {
  if ($env:WHIMWREN_UNDER_TEST -or $env:CLUED_UNDER_TEST -or $env:NODE_TEST_CONTEXT) { return }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  if ((New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { return }
  if (-not [IO.File]::Exists((Join-Path $FleetDeliveryRoot 'pending.json'))) { return }
  $pending = Read-FleetDeliveryJson (Join-Path $FleetDeliveryRoot 'pending.json') 16384
  if ($pending.operatorSid -cne $identity.User.Value) { return }
  # A declined launch is never launched again by itself: only the owner leaving and coming back earns one new operation.
  if (Update-FleetOwnerReturn) { return }
  $delivery = Get-FleetReinstallDelivery $identity.User.Value ''
  if (-not (Test-FleetPreflightDue $delivery.operationId) -or
      -not (Test-FleetInteractiveDesktop)) { return }
  $assets = Get-FleetReinstallAssetDirectory $delivery
  $bootstrap = Join-Path $assets ('fleet-node-' + $delivery.targetFingerprint.version + '.bootstrap.ps1')
  if ((Get-FileHash -LiteralPath $bootstrap -Algorithm SHA256).Hash.ToLowerInvariant() -cne $delivery.bootstrapSha256) { throw 'FLEET_REINSTALL_ENTRY_CHANGED' }
  # Preflight stays unprivileged. Bootstrap claims the operation before requesting UAC.
  $child = Start-Process -FilePath $FleetDeliveryPowerShell -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',
    $bootstrap,'-From',$assets,'-ReinstallOperation',$delivery.operationId) -PassThru -WindowStyle Normal
  $child.WaitForExit()
}

if ($MyInvocation.InvocationName -ne '.') {
  if ($VerifyInstalledEntry) {
    try {
      Assert-FleetReinstallEntry $ExpectedOperatorSid $ExpectedEntrySha256
      'OK'
      exit 0
    } catch {
      [string]$_.Exception.Message
      exit 1
    }
  }
  try { Invoke-FleetInteractiveReinstall } catch { Write-Verbose ([string]$_.Exception.Message) }
}
