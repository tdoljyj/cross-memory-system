# Read-only Restart Manager observation of installed public binaries. No shutdown/restart API is imported.
# API contracts: https://learn.microsoft.com/windows/win32/api/restartmanager/nf-restartmanager-rmgetlist
# Directories cannot be registered; this does not prove that a directory has no open handles.
[CmdletBinding()]
param([string]$Root = 'C:\ProgramData\CluedIndependentCI\resident', [switch]$LibraryOnly,
  [ValidatePattern('^[0-9a-f]{64}$')][string]$ExpectedInstallReceiptSha256, [string]$CompanionSid, [string]$ControllerSid)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
if (-not ('WhimwrenRehearsalLocks.Query' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
namespace WhimwrenRehearsalLocks {
  [StructLayout(LayoutKind.Sequential)] public struct Identity { public uint Pid; public System.Runtime.InteropServices.ComTypes.FILETIME Started; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct Info {
    public Identity Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Application;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
    public uint Type, Status, Session;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  public static class Query {
    // Query-only handles work for standard-user observations of service processes;
    // System.Diagnostics.Process on .NET Framework can ask for broader rights.
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr handle,
      out System.Runtime.InteropServices.ComTypes.FILETIME created, out System.Runtime.InteropServices.ComTypes.FILETIME exited,
      out System.Runtime.InteropServices.ComTypes.FILETIME kernel, out System.Runtime.InteropServices.ComTypes.FILETIME user);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageName(IntPtr handle, uint flags, StringBuilder path, ref uint size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr buffer, int length, out int needed);
    public sealed class Facts { public uint Pid; public long Started; public string Image; public string Owner; public int Error; }
    // Creation time, image and token owner come from ONE handle, so they describe the same process instance.
    public static Facts ReadFacts(uint pid) {
      Facts facts = new Facts(); facts.Pid = pid;
      IntPtr handle = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION only
      if (handle == IntPtr.Zero) { facts.Error = Marshal.GetLastWin32Error(); return facts; }
      try {
        System.Runtime.InteropServices.ComTypes.FILETIME created, exited, kernel, user;
        if (GetProcessTimes(handle, out created, out exited, out kernel, out user))
          facts.Started = ((long)(uint)created.dwHighDateTime << 32) | (uint)created.dwLowDateTime;
        StringBuilder path = new StringBuilder(32768); uint size = 32768;
        if (QueryFullProcessImageName(handle, 0, path, ref size)) facts.Image = path.ToString();
        IntPtr token;
        if (OpenProcessToken(handle, 0x0008, out token)) { // TOKEN_QUERY
          try {
            int needed;
            GetTokenInformation(token, 1, IntPtr.Zero, 0, out needed); // TokenUser: size only
            if (needed > 0) {
              IntPtr buffer = Marshal.AllocHGlobal(needed);
              try {
                if (GetTokenInformation(token, 1, buffer, needed, out needed))
                  facts.Owner = new System.Security.Principal.SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value;
              } finally { Marshal.FreeHGlobal(buffer); }
            }
          } finally { CloseHandle(token); }
        }
      } finally { CloseHandle(handle); }
      return facts;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern uint RmStartSession(out uint handle, uint flags, StringBuilder key);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern uint RmRegisterResources(uint handle, uint count,
      [MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.LPWStr)] string[] files, uint apps, Identity[] processes, uint services, string[] names);
    [DllImport("rstrtmgr.dll")] static extern uint RmGetList(uint handle, out uint needed, ref uint count, [In, Out] Info[] list, ref uint reasons);
    [DllImport("rstrtmgr.dll")] static extern uint RmEndSession(uint handle);
    public static long Start(Info value) { return ((long)(uint)value.Process.Started.dwHighDateTime << 32) | (uint)value.Process.Started.dwLowDateTime; }
    const uint InvalidHandle = 6, MoreData = 234;
    const int MaxLockers = 10000, MaxSessions = 6, RetryBudgetMs = 12000;
    public static Info[] Files(string[] files) {
      if (files == null || files.Length > 200000) throw new ArgumentException("RESOURCE_LIST_INVALID");
      if (files.Length == 0) return new Info[0];
      // A nonempty buffer can get the list in one call, without a count/list race.
      // Keep the increased capacity on a fresh session if the previous one failed.
      int capacity = 32;
      uint code = MoreData;
      Stopwatch budget = Stopwatch.StartNew();
      for (int session = 0; session < MaxSessions; session++) {
        Info[] list = ReadSession(files, ref capacity, out code, budget);
        if (list != null) return list;
        if ((code != InvalidHandle && code != MoreData) || session + 1 == MaxSessions || budget.ElapsedMilliseconds + 250 >= RetryBudgetMs) break;
        Thread.Sleep(250);
        if (budget.ElapsedMilliseconds >= RetryBudgetMs) break;
      }
      throw new Win32Exception((int)code, "RM_GET_LIST:" + code);
    }
    static Info[] ReadSession(string[] files, ref int capacity, out uint code, Stopwatch budget) {
      uint handle;
      code = RmStartSession(out handle, 0, new StringBuilder(33));
      if (code != 0) throw new Win32Exception((int)code, "RM_START:" + code);
      try {
        for (int offset = 0; offset < files.Length; offset += 512) {
          int length = Math.Min(512, files.Length - offset); string[] batch = new string[length]; Array.Copy(files, offset, batch, 0, length);
          code = RmRegisterResources(handle, (uint)length, batch, 0, null, 0, null);
          if (code != 0) throw new Win32Exception((int)code, "RM_REGISTER:" + code);
        }
        for (int attempt = 0; attempt < 4; attempt++) {
          uint needed, count = (uint)capacity, reasons = 0;
          Info[] list = new Info[capacity];
          code = RmGetList(handle, out needed, ref count, list, ref reasons);
          if (code == 0) {
            if (count > capacity) throw new InvalidOperationException("LOCKER_LIST_COUNT_INVALID");
            Array.Resize(ref list, (int)count);
            return list;
          }
          if (code != MoreData) break;
          if (needed > MaxLockers) throw new InvalidOperationException("LOCKER_LIST_TOO_LARGE");
          // More processes can enter between calls. Grow even if RM repeats the same size.
          int next = Math.Min(MaxLockers, Math.Max(capacity * 2, (int)needed + 32));
          if (next == capacity) break;
          capacity = next;
          if (budget.ElapsedMilliseconds >= RetryBudgetMs) break;
        }
        return null; // No complete list; the caller retries or throws with the native code.
      } finally { RmEndSession(handle); }
    }
  }
}
'@
}
function Read-NativeProcessFacts([uint32]$pidValue) { return [WhimwrenRehearsalLocks.Query]::ReadFacts($pidValue) }
# One process's identity: creation time, image and token owner from one native handle. WMI fills only what a hardened
# DACL denies (its creation time has microsecond precision). $null: the process is gone, or its PID now names another process.
function Get-ProcessFacts([uint32]$pidValue) {
  $native = Read-NativeProcessFacts $pidValue
  if ($native.Error -eq 87) { return $null } # ERROR_INVALID_PARAMETER: no such process
  $facts = [pscustomobject]@{ pid = $pidValue; startedFileTime = [long]$native.Started; precisionTicks = 1
    image = $(if ($native.Image) { [string]$native.Image } else { $null }); ownerSid = $(if ($native.Owner) { [string]$native.Owner } else { $null }) }
  if ($facts.startedFileTime -gt 0 -and $facts.ownerSid -and $facts.image) { return $facts }
  try { $rows = @(Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId=" + $pidValue) -ErrorAction Stop) } catch { return $facts }
  if ($rows.Count -ne 1) { return $null }
  $row = $rows[0]
  if ($null -ne $row.CreationDate) {
    $cimStarted = $row.CreationDate.ToUniversalTime().ToFileTimeUtc()
    if ($facts.startedFileTime -le 0) { $facts.startedFileTime = $cimStarted; $facts.precisionTicks = 10 }
    elseif ($cimStarted -ne ($facts.startedFileTime - ($facts.startedFileTime % 10))) { return $null }
  }
  if (-not $facts.image -and $row.ExecutablePath) { $facts.image = [string]$row.ExecutablePath }
  if (-not $facts.ownerSid) {
    try {
      $owner = Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid -ErrorAction Stop
      if ($owner.ReturnValue -eq 0 -and $owner.Sid) { $facts.ownerSid = [string]$owner.Sid }
    } catch { }
  }
  return $facts
}
function Get-ServiceAccountSid([string]$name) {
  $key = Get-ItemProperty -LiteralPath ('HKLM:\SYSTEM\CurrentControlSet\Services\' + $name) -ErrorAction SilentlyContinue
  if ($null -eq $key -or -not $key.PSObject.Properties['ObjectName']) { return $null }
  $account = [string]$key.ObjectName
  if ($account -ieq 'LocalSystem') { return 'S-1-5-18' }
  try { return ([Security.Principal.NTAccount]$account).Translate([Security.Principal.SecurityIdentifier]).Value } catch { return $null }
}
# The node's accounts, read from the node itself: the three services' logon accounts plus the companion and controller
# accounts the caller pins. The operator's interactive account is never one of them.
function Get-NodeAccountSids {
  $sids = @(foreach ($name in @('WhimwrenCIResident', 'WhimwrenCISwapBroker', 'WhimwrenCIUpgrader')) { Get-ServiceAccountSid $name })
  foreach ($sid in @($CompanionSid, $ControllerSid)) { if ($sid -match '^S-1-5-21-\d+-\d+-\d+-\d+$') { $sids += $sid } }
  return @($sids | Where-Object { $_ } | Sort-Object -Unique)
}
# Every condition that fails is reported, not only the first.
function Get-RefusalReasons($facts, [string[]]$accounts) {
  $reasons = @()
  if ($facts.startedFileTime -le 0) { $reasons += 'START_UNREADABLE' }
  if (-not $facts.ownerSid) { $reasons += 'OWNER_UNREADABLE' }
  elseif (@($accounts) -cnotcontains $facts.ownerSid) { $reasons += 'OWNER_NOT_NODE_ACCOUNT' }
  return $reasons
}
function Test-UnderRoot([string]$image, [string]$residentRoot) {
  return [bool]($image -and $image.StartsWith($residentRoot + '\', [StringComparison]::OrdinalIgnoreCase))
}
# The one judgment of which processes are in the way, shared with the cleanup after the elevation: Get-FleetProcessClearance in
# rollout/fleet/package-lifecycle.ps1 (task 11c4f590). Its text is taken from that file by AST, from the launcher's stage
# (package-lifecycle.ps1 staged beside file-locks.ps1), from the installed tree (windows\ beside rollout\fleet\) or from the
# repository (reinstall\tools\ under the work directory), and never copied here.
# $Snapshot: rows @{ pid; parent; image; command; created }. Nothing is stopped yet, so only what will not end and the lock
# holders block; a command line that mentions the product's path is reported and never blocks.
function Get-FleetProbeClearance([object[]]$Snapshot, [string]$Root, [int[]]$LockedIds = @(), [int[]]$UnendableIds = @(), [string]$RunnerRoot = 'C:\ProgramData\WhimwrenControl\runner') {
  $source = $null
  foreach ($candidate in @((Join-Path $PSScriptRoot 'package-lifecycle.ps1'), (Join-Path $PSScriptRoot '..\rollout\fleet\package-lifecycle.ps1'), (Join-Path $PSScriptRoot '..\..\rollout\fleet\package-lifecycle.ps1'))) {
    if ([IO.File]::Exists($candidate)) { $source = $candidate; break }
  }
  if (-not $source) { throw 'FLEET_PROCESS_CLEARANCE_SOURCE_MISSING' }
  $parsed = [Management.Automation.Language.Parser]::ParseFile($source, [ref]$null, [ref]$null)
  $definition = @($parsed.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq 'Get-FleetProcessClearance' }, $true))
  if ($definition.Count -ne 1) { throw 'FLEET_PROCESS_CLEARANCE_SOURCE_MISSING' }
  . ([scriptblock]::Create($definition[0].Extent.Text))
  return @(Get-FleetProcessClearance $Snapshot $Root $RunnerRoot $false @() $LockedIds $UnendableIds)
}
if ($LibraryOnly) { return }
# B7-delta1 (task 489152fa): the installed resident root is one of the two CI roots (new, or old); a third root is refused, never guessed.
if ($Root -cne 'C:\ProgramData\CluedIndependentCI\resident' -and $Root -cne 'C:\ProgramData\WhimwrenIndependentCI\resident') { throw 'RESIDENT_ROOT_NOT_THE_FIXED_TARGET' }
$ancestors = @('C:\ProgramData', (Split-Path -Parent $Root), $Root)
foreach ($directory in $ancestors) {
  if (-not [IO.Directory]::Exists($directory) -or (([IO.File]::GetAttributes($directory) -band [IO.FileAttributes]::ReparsePoint) -ne 0)) { throw 'RESIDENT_PARENT_NOT_PLAIN' }
}
$processes = New-Object 'Collections.Generic.Dictionary[uint32,object]'
$files = New-Object 'Collections.Generic.List[string]'
# Never enumerate the protected secrets, trusted, journal, work or archive directories.
foreach ($relative in @('bin', 'runtime', 'broker\bin', 'upgrader\runtime')) {
  $directory = Join-Path $Root $relative
  if (-not [IO.Directory]::Exists($directory)) { continue }
  $ancestor = $Root
  foreach ($part in $relative.Split('\')) {
    $ancestor = Join-Path $ancestor $part
    if (([IO.File]::GetAttributes($ancestor) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'PUBLIC_BINARY_DIRECTORY_REPARSE' }
  }
  foreach ($path in [IO.Directory]::GetFiles($directory)) {
    if (([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'PUBLIC_BINARY_REPARSE' }
    if ([IO.Path]::GetExtension($path) -in @('.exe', '.dll')) { $files.Add($path) }
  }
}
if ($files.Count -eq 0) { throw 'INSTALLED_PUBLIC_BINARIES_NOT_FOUND' }
$supervisorImage = Join-Path $Root 'bin\WhimwrenCompanionSupervisor.exe'
if ($ExpectedInstallReceiptSha256) {
  $receiptBytes = [IO.File]::ReadAllBytes((Join-Path $Root 'install\install-receipt.json'))
  $hash = [Security.Cryptography.SHA256]::Create()
  try { $actual = [BitConverter]::ToString($hash.ComputeHash($receiptBytes)).Replace('-','').ToLowerInvariant() } finally { $hash.Dispose() }
  if ($actual -cne $ExpectedInstallReceiptSha256) { throw 'INSTALLED_RECEIPT_CHANGED' }
  $receipt = [Text.Encoding]::UTF8.GetString($receiptBytes) | ConvertFrom-Json
  if ($CompanionSid -notmatch '^S-1-5-21-\d+-\d+-\d+-\d+$' -or
      $receipt.companionSupervisorSha256 -cnotmatch '^[0-9a-f]{64}$' -or
      (Get-FileHash -LiteralPath $supervisorImage -Algorithm SHA256).Hash -ine $receipt.companionSupervisorSha256) { throw 'SUPERVISOR_IMAGE_NOT_AS_INSTALLED' }
}
$accounts = @(Get-NodeAccountSids)
try { $observed = @([WhimwrenRehearsalLocks.Query]::Files($files.ToArray())) }
catch {
  $cause = $_.Exception.InnerException
  if ($cause -is [ComponentModel.Win32Exception] -and $cause.Message -cmatch '^RM_(?:START|REGISTER|GET_LIST):[0-9]{1,10}$') {
    # Stable stderr for the rehearsal. Other errors (e.g. reparse or receipt checks) are not RM failures.
    [Console]::Error.WriteLine($cause.Message)
    exit 1
  }
  throw
}
# A locker is the node's own when its token owner is a node account and RM's PID and start time are the live process's.
# A locker that exited, or whose PID now names a newer process, no longer holds the file: it is dropped, not refused.
$lockers = @(); $external = @()
foreach ($item in $observed) {
  $pidValue = [uint32]$item.Process.Pid
  if (-not $processes.ContainsKey($pidValue)) { $processes[$pidValue] = Get-ProcessFacts $pidValue }
  $facts = $processes[$pidValue]
  $rmStart = [WhimwrenRehearsalLocks.Query]::Start($item)
  if ($null -eq $facts -or ($facts.startedFileTime -gt 0 -and ($rmStart - ($rmStart % $facts.precisionTicks)) -ne $facts.startedFileTime)) { continue }
  $reasons = @(Get-RefusalReasons $facts $accounts)
  $identity = [ordered]@{ pid = $item.Process.Pid; startedFileTime = $rmStart; application = $item.Application; service = $item.Service
    expected = ($reasons.Count -eq 0); identityPrecisionTicks = $null; image = $facts.image; ownerSid = $facts.ownerSid; reasons = $reasons }
  if ($identity['expected']) { $identity['identityPrecisionTicks'] = $facts.precisionTicks }
  $lockers += $identity
  if (-not $identity['expected']) { $external += $identity }
}
$rootProcesses = @(); $unknownProcesses = @(); $snapshot = @()
if ($ExpectedInstallReceiptSha256) {
  foreach ($row in @(Get-CimInstance -ClassName Win32_Process)) {
    $pidValue = [uint32]$row.ProcessId
    if ($pidValue -eq 0) { continue }
    $path = [string]$row.ExecutablePath
    $entry = @{ pid = [int]$pidValue; parent = [int]$row.ParentProcessId; image = $path; command = [string]$row.CommandLine; created = $row.CreationDate }
    $snapshot += $entry
    if ($path -and -not (Test-UnderRoot $path $Root)) { continue }
    if (-not $processes.ContainsKey($pidValue)) { $processes[$pidValue] = Get-ProcessFacts $pidValue }
    $facts = $processes[$pidValue]
    if ($null -ne $facts -and $facts.image) { $entry['image'] = [string]$facts.image }
    if ($null -eq $facts -or -not (Test-UnderRoot $facts.image $Root)) { continue }
    $reasons = @(Get-RefusalReasons $facts $accounts)
    if ($reasons.Count -eq 0) { $rootProcesses += [ordered]@{ pid = [int]$pidValue; startedFileTime = $facts.startedFileTime; precisionTicks = $facts.precisionTicks } }
    else { $unknownProcesses += [ordered]@{ pid = [int]$pidValue; startedFileTime = $facts.startedFileTime; image = $facts.image; ownerSid = $facts.ownerSid; reasons = $reasons } }
  }
}
# The verdict: every classified process with its reason and whether it blocks. A process of another owner that sits under the
# root cannot be ended; a locker that is not the node's own still holds a file. Both block, with the reason.
$clearance = @()
if ($ExpectedInstallReceiptSha256) {
  $clearance = @(Get-FleetProbeClearance $snapshot $Root @($external | ForEach-Object { [int]$_['pid'] }) @($unknownProcesses | ForEach-Object { [int]$_['pid'] }) |
    ForEach-Object { [ordered]@{ pid = $_.pid; image = $_.image; reason = $_.reason; willEnd = $_.willEnd; blocks = $_.blocks } })
}
[ordered]@{ contract = 'whimwren.independent-ci.rehearsal-file-locks/1'; status = 'OBSERVED'; rootProcesses = $rootProcesses
  unknownProcesses = $unknownProcesses; clearance = $clearance; coverage = 'installed-public-binaries-only'
  directoryHandlesCovered = $false; secretsEnumerated = $false; fileCount = $files.Count; lockers = $lockers; external = $external
  nodeAccounts = $accounts } | ConvertTo-Json -Depth 5 -Compress
