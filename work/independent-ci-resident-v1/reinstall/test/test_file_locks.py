"""Native read-only Restart Manager against a disposable held file, never installed state."""
import hashlib
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
PS = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
HOLDER = r'''
param([string]$File, [string]$Ready)
$h = [IO.File]::Open($File, 'Open', 'Read', 'Read')
try { [IO.File]::WriteAllText($Ready, 'ready'); $null = [Console]::ReadLine() } finally { $h.Dispose() }
'''
PROBE = r'''
param([string]$Library, [string]$File, [string]$Directory, [uint32]$Holder)
$ErrorActionPreference = 'Stop'
. $Library -LibraryOnly
$items = @([WhimwrenRehearsalLocks.Query]::Files(@($File)))
$item = @($items | Where-Object { $_.Process.Pid -eq $Holder })
if ($item.Count -ne 1) { throw 'DISPOSABLE_HOLDER_NOT_OBSERVED' }
$rmStart = [WhimwrenRehearsalLocks.Query]::Start($item[0])
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
# Production identity reads against a genuinely held disposable file: one handle gives start, image and owner.
$native = Read-NativeProcessFacts $Holder
$facts = Get-ProcessFacts $Holder
$directoryRefused = $false
try { $null = [WhimwrenRehearsalLocks.Query]::Files(@($Directory)) } catch { $directoryRefused = $true }
[ordered]@{ nativeOneHandle = ($native.Error -eq 0 -and $native.Started -eq $rmStart -and $native.Owner -ceq $me -and $native.Image -like '*\powershell.exe')
  factsMatchRm = ($null -ne $facts -and $facts.startedFileTime -eq $rmStart -and $facts.precisionTicks -eq 1 -and $facts.ownerSid -ceq $me)
  foreignOwnerRefused = ((@(Get-RefusalReasons $facts @()) -join ',') -ceq 'OWNER_NOT_NODE_ACCOUNT')
  nodeOwnerAccepted = (@(Get-RefusalReasons $facts @($me)).Count -eq 0)
  goneProcessDropped = ((Read-NativeProcessFacts 0).Error -eq 87 -and $null -eq (Get-ProcessFacts 0))
  directoryRefused = $directoryRefused; infoSize = [Runtime.InteropServices.Marshal]::SizeOf([type][WhimwrenRehearsalLocks.Info])
  identitySize = [Runtime.InteropServices.Marshal]::SizeOf([type][WhimwrenRehearsalLocks.Identity])
  emptyCount = @([WhimwrenRehearsalLocks.Query]::Files(@())).Count } | ConvertTo-Json -Compress
'''


RM_RETRY_PROBE = r'''
param([string]$Library)
$ErrorActionPreference = 'Stop'
$source = [IO.File]::ReadAllText($Library)
$cs = [regex]::Match($source, '(?ms)^using System;.*?(?=^''@)').Value
$imports = '(?ms)^    \[DllImport\("rstrtmgr.dll"[^\]]*\)\] static extern uint Rm.*?;(?=\r?$)'
if ([regex]::Matches($cs, $imports).Count -ne 4) { throw 'RM_IMPORTS_NOT_FOUND' }
$stubs = @'
    public static uint Sessions, Closed, Registered;
    public static bool PersistentFailure;
    public static int FirstCapacity, GrownCapacity, CallDuration;
    static uint RmStartSession(out uint handle, uint flags, StringBuilder key) { handle = ++Sessions; return 0; }
    static uint RmRegisterResources(uint handle, uint count, string[] paths, uint apps, Identity[] processes, uint services, string[] names) {
      Registered += count; return 0;
    }
    static uint RmGetList(uint handle, out uint needed, ref uint count, Info[] list, ref uint reasons) {
      RetryClock.Now += CallDuration;
      needed = 181;
      if (PersistentFailure) return 6;
      if (handle == 1 && count < needed) { FirstCapacity = (int)count; return 234; }
      if (handle == 1) { GrownCapacity = (int)count; return 6; }
      if (count < needed) throw new InvalidOperationException("RETRY_LOST_BUFFER_CAPACITY");
      list[0].Process.Pid = 123;
      count = 1;
      return 0;
    }
    static uint RmEndSession(uint handle) { Closed++; return 0; }
'@
$match = [regex]::Match($cs, $imports)
$cs = ([regex]::Replace($cs, $imports, '')).Insert($match.Index, $stubs)
$cs = $cs.Replace('using System.Diagnostics;', 'using Stopwatch = WhimwrenRehearsalLocks.RetryClock;')
$cs = $cs.Replace('using System.Threading;', 'using Thread = WhimwrenRehearsalLocks.RetryClock;')
$cs += @'

namespace WhimwrenRehearsalLocks {
  public sealed class RetryClock {
    public static long Now;
    readonly long started = Now;
    public long ElapsedMilliseconds { get { return Now - started; } }
    public static RetryClock StartNew() { return new RetryClock(); }
    public static void Sleep(int ms) { Now += ms; }
  }
}
'@
Add-Type -TypeDefinition $cs
$items = @([WhimwrenRehearsalLocks.Query]::Files(@('fixture.exe')))
if ($items.Count -ne 1 -or $items[0].Process.Pid -ne 123 -or
    [WhimwrenRehearsalLocks.Query]::FirstCapacity -le 0 -or [WhimwrenRehearsalLocks.Query]::GrownCapacity -le 181 -or
    [WhimwrenRehearsalLocks.Query]::Sessions -ne 2 -or [WhimwrenRehearsalLocks.Query]::Closed -ne 2 -or
    [WhimwrenRehearsalLocks.Query]::Registered -ne 2) { throw 'RM_RETRY_DID_NOT_RECOVER_COMPLETE_LIST' }
[WhimwrenRehearsalLocks.Query]::PersistentFailure = $true
function Assert-PersistentFailure($expectedSessions) {
  try { $null = [WhimwrenRehearsalLocks.Query]::Files(@('fixture.exe')); throw 'RM_ERROR_RETURNED_AS_LIST' }
  catch {
    $cause = $_.Exception.InnerException
    if ($cause -isnot [ComponentModel.Win32Exception] -or $cause.NativeErrorCode -ne 6) { throw }
  }
  if ([WhimwrenRehearsalLocks.Query]::Sessions -ne $expectedSessions -or
      [WhimwrenRehearsalLocks.Query]::Closed -ne $expectedSessions) { throw 'RM_RETRY_NOT_BOUNDED' }
}
Assert-PersistentFailure 8
[WhimwrenRehearsalLocks.Query]::CallDuration = 12000
Assert-PersistentFailure 9
'''


WINDOW_PROBE = r'''
param([string]$Library, [string]$FixtureRoot, [string]$ScenarioFile)
$ErrorActionPreference = 'Stop'
. $Library -LibraryOnly
$Root = $FixtureRoot
$scenario = [IO.File]::ReadAllText($ScenarioFile) | ConvertFrom-Json
$ExpectedInstallReceiptSha256 = (Get-FileHash (Join-Path $Root 'install\install-receipt.json')).Hash.ToLowerInvariant()
$CompanionSid = [string]$scenario.companionSid
$ControllerSid = [string]$scenario.controllerSid
$script:rows = @{}; $script:starts = @{}; $script:owners = @{}
foreach ($p in $scenario.processes) {
  $id = [uint32]$p.pid; $start = [long]$p.start
  $script:rows[$id] = [pscustomobject]@{ ProcessId = $id; ParentProcessId = [uint32]$p.ppid
    CreationDate = [DateTime]::FromFileTimeUtc($start - ($start % 10)); ExecutablePath = [string]$p.image
    CommandLine = ('"' + $p.image + '" "' + $Root + '\') }
  $script:starts[$id] = $start; $script:owners[$id] = $p.owner
}
$script:denied = @($scenario.nativeDenied | ForEach-Object { [uint32]$_ })
$script:serviceReads = 0
# Only OS reads are substituted. The process table changes at the RM call itself.
function Get-CimInstance {
  [CmdletBinding()] param([string]$ClassName, [string]$Filter)
  if ($ClassName -eq 'Win32_Service') {
    $script:serviceReads++
    $services = $(if ($script:serviceReads -eq 1) { $scenario.servicesBefore } else { $scenario.servicesAfter })
    return @($services | ForEach-Object { [pscustomobject]@{ Name = $_.name; State = $_.state; ProcessId = [uint32]$_.pid } })
  }
  if ($ClassName -ne 'Win32_Process') { throw 'UNEXPECTED_QUERY' }
  if (-not $Filter) { return $script:rows.Values }
  if ($Filter -notmatch '^ProcessId=(\d+)$') { throw 'UNEXPECTED_FILTER' }
  $id = [uint32]$Matches[1]
  if ($script:rows.ContainsKey($id)) { return $script:rows[$id] }
}
function Get-LiveProcessStarted([uint32]$pidValue) {
  if (-not $script:rows.ContainsKey($pidValue) -or $script:denied -contains $pidValue) { throw 'FIXTURE_NATIVE_DENIED' }
  return $script:starts[$pidValue]
}
function Get-LiveProcessImage([uint32]$pidValue) { throw 'FIXTURE_NATIVE_DENIED' }
function Read-NativeProcessFacts([uint32]$pidValue) {
  if (-not $script:rows.ContainsKey($pidValue)) { return [pscustomobject]@{ Error = 87; Started = [long]0; Image = $null; Owner = $null } }
  if ($script:denied -contains $pidValue) { return [pscustomobject]@{ Error = 5; Started = [long]0; Image = $null; Owner = $null } }
  return [pscustomobject]@{ Error = 0; Started = [long]$script:starts[$pidValue]; Image = $script:rows[$pidValue].ExecutablePath
    Owner = $script:owners[$pidValue] }
}
function Invoke-CimMethod {
  [CmdletBinding()] param($InputObject, [string]$MethodName)
  if ($MethodName -ne 'GetOwnerSid') { throw 'UNEXPECTED_METHOD' }
  $owner = $script:owners[[uint32]$InputObject.ProcessId]
  if ($owner) { return [pscustomobject]@{ ReturnValue = 0; Sid = $owner } }
  return [pscustomobject]@{ ReturnValue = 2; Sid = $null }
}
function Get-ServiceAccountSid([string]$name) {
  $account = $scenario.accounts.PSObject.Properties[$name]
  if ($null -eq $account) { return $null }
  return [string]$account.Value
}
function Get-CompanionTaskObservations { }
function Get-WindowLockers {
  $items = @()
  foreach ($locker in $scenario.lockers) {
    $id = [uint32]$locker
    $rm = $scenario.rmStart.PSObject.Properties[[string]$locker]
    $start = $(if ($null -ne $rm) { [long]$rm.Value } else { [long]$script:starts[$id] })
    $bytes = [BitConverter]::GetBytes($start)
    $started = New-Object Runtime.InteropServices.ComTypes.FILETIME
    $started.dwLowDateTime = [BitConverter]::ToInt32($bytes, 0)
    $started.dwHighDateTime = [BitConverter]::ToInt32($bytes, 4)
    $identity = New-Object WhimwrenRehearsalLocks.Identity
    $identity.Pid = $id; $identity.Started = $started
    $item = New-Object WhimwrenRehearsalLocks.Info
    $item.Process = $identity
    $items += $item
  }
  foreach ($gone in $scenario.exitAtRm) { $script:rows.Remove([uint32]$gone) }
  return $items
}
# Run the production receipt check and classification on disposable inputs.
$source = [IO.File]::ReadAllText($Library)
$body = $source.Substring($source.IndexOf('$processes = New-Object'))
$rm = '[WhimwrenRehearsalLocks.Query]::Files($files.ToArray())'
if (-not $body.Contains($rm)) { throw 'PRODUCTION_RM_CALL_NOT_FOUND' }
. ([scriptblock]::Create($body.Replace($rm, 'Get-WindowLockers')))
'''


BEIJING = timezone(timedelta(hours=8))
FILETIME_EPOCH = datetime(1601, 1, 1, tzinfo=timezone.utc)
SYSTEM = 'S-1-5-18'
RESIDENT = 'S-1-5-80-692288205-3332018704-1695520346-2980220175-3625982629'
COMPANION = 'S-1-5-21-1-2-3-1017'
CONTROLLER = 'S-1-5-21-1-2-3-1016'
OPERATOR = 'S-1-5-21-1-2-3-1001'
SYSTEM32 = 'C:\\Windows\\System32\\'
DESK_LOCKERS = [42936, 39060, 51632, 50952, 14576]


def filetime(clock):
    """Beijing wall clock on 2026-12-06 -> FILETIME ticks (100 ns)."""
    moment = datetime.strptime('2026-12-06 ' + clock, '%Y-%m-%d %H:%M:%S.%f').replace(tzinfo=BEIJING)
    return (moment - FILETIME_EPOCH) // timedelta(microseconds=1) * 10


def service(name, pid, state):
    return {'name': name, 'pid': pid, 'state': state}


RUNNING = [service('WhimwrenCIResident', 39060, 'Running'), service('WhimwrenCISwapBroker', 42936, 'Running'),
           service('WhimwrenCIUpgrader', 5000, 'Running')]
PENDING = [service('WhimwrenCIResident', 39060, 'Start Pending'), service('WhimwrenCISwapBroker', 42936, 'Start Pending'),
           service('WhimwrenCIUpgrader', 5000, 'Running')]
PREVIOUS = [service('WhimwrenCIResident', 61001, 'Running'), service('WhimwrenCISwapBroker', 61002, 'Running'),
            service('WhimwrenCIUpgrader', 5000, 'Running')]


def desk_2104(root, before=RUNNING, extra=(), drop=(), lockers=DESK_LOCKERS, rm_start=None, exit_at_rm=(), native_denied=()):
    """DESK 2026-12-06 21:04: services and their node started 1-3 s before the probe; the companion
    supervisor (not restarted by the package swap) started its node 1.3 s before the probe."""
    def proc(pid, ppid, clock, image, owner):
        return {'pid': pid, 'ppid': ppid, 'start': filetime(clock), 'image': image, 'owner': owner}
    rows = [
        proc(1816, 1748, '08:00:01.000', SYSTEM32 + 'services.exe', SYSTEM),
        proc(2892, 1816, '08:00:02.000', SYSTEM32 + 'svchost.exe', SYSTEM),
        proc(42936, 1816, '21:04:30.523', root + '\\bin\\SwapBroker.exe', SYSTEM),
        proc(39060, 1816, '21:04:30.704', root + '\\bin\\ResidentServiceHost.exe', RESIDENT),
        proc(51632, 39060, '21:04:30.845', root + '\\runtime\\node.exe', RESIDENT),
        proc(39648, 51632, '21:04:30.855', SYSTEM32 + 'conhost.exe', RESIDENT),
        proc(50952, 2892, '20:05:43.620', root + '\\bin\\WhimwrenCompanionSupervisor.exe', COMPANION),
        proc(14576, 50952, '21:04:32.334', root + '\\runtime\\node.exe', COMPANION),
        proc(32468, 14576, '21:04:32.400', SYSTEM32 + 'conhost.exe', COMPANION),
        proc(21964, 14576, '21:04:32.844', SYSTEM32 + 'wsl.exe', COMPANION),
        proc(38160, 21964, '21:04:32.885', SYSTEM32 + 'wslhost.exe', COMPANION),
    ] + [proc(*row) for row in extra]
    return {'companionSid': COMPANION, 'controllerSid': CONTROLLER,
            'accounts': {'WhimwrenCIResident': RESIDENT, 'WhimwrenCISwapBroker': SYSTEM, 'WhimwrenCIUpgrader': SYSTEM},
            'processes': [row for row in rows if row['pid'] not in drop], 'lockers': list(lockers),
            'servicesBefore': list(before), 'servicesAfter': RUNNING,
            'rmStart': {str(pid): ticks for pid, ticks in (rm_start or {}).items()},
            'exitAtRm': list(exit_at_rm), 'nativeDenied': list(native_denied)}


@unittest.skipUnless(PS.is_file(), 'Windows PowerShell 5.1 required')
class FileLocks(unittest.TestCase):
    def test_rm_grows_list_and_restarts_invalid_sessions_with_a_bound(self):
        with tempfile.TemporaryDirectory() as directory:
            script = Path(directory) / 'rm-retry.ps1'
            script.write_text(RM_RETRY_PROBE, encoding='ascii')
            result = subprocess.run([str(PS), '-NoProfile', '-NonInteractive', '-File', str(script),
                                     str(ROOT / 'tools/file-locks.ps1')], capture_output=True,
                                    text=True, encoding='utf-8')
            self.assertEqual(result.returncode, 0, result.stderr)

    def classify(self, build):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'bin').mkdir()
            image = b'fixture supervisor'
            (root / 'bin/WhimwrenCompanionSupervisor.exe').write_bytes(image)
            (root / 'install').mkdir()
            receipt = {'companionSupervisorSha256': hashlib.sha256(image).hexdigest()}
            (root / 'install/install-receipt.json').write_text(json.dumps(receipt), encoding='ascii')
            (root / 'scenario.json').write_text(json.dumps(build(str(root))), encoding='ascii')
            script = root / 'window.ps1'
            script.write_text(WINDOW_PROBE, encoding='ascii')
            result = subprocess.run([str(PS), '-NoProfile', '-NonInteractive', '-File', str(script),
                                     str(ROOT / 'tools/file-locks.ps1'), str(root), str(root / 'scenario.json')],
                                    capture_output=True, text=True, encoding='utf-8', timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

    def assert_desk_2104_passes(self, report):
        self.assertEqual([p['pid'] for p in report['external']], [])
        self.assertEqual(report['unknownProcesses'], [])
        self.assertEqual([(p['pid'], p['expected']) for p in report['lockers']], [(pid, True) for pid in DESK_LOCKERS])
        self.assertCountEqual([p['pid'] for p in report['rootProcesses']], DESK_LOCKERS)
        self.assertCountEqual(report['nodeAccounts'], [RESIDENT, SYSTEM, COMPANION, CONTROLLER])

    def test_desk_2104_services_start_pending_are_node_owned(self):
        self.assert_desk_2104_passes(self.classify(lambda root: desk_2104(root, before=PENDING)))

    def test_desk_2104_service_pid_changed_between_samples_is_node_owned(self):
        self.assert_desk_2104_passes(self.classify(lambda root: desk_2104(root, before=PREVIOUS)))

    def test_orphan_companion_child_is_node_owned(self):
        report = self.classify(lambda root: desk_2104(root, drop=(50952,), lockers=[42936, 39060, 51632, 14576]))
        self.assertEqual([p['pid'] for p in report['external']], [])
        self.assertEqual(report['unknownProcesses'], [])

    def test_every_refusal_is_reported_with_its_process_and_reasons(self):
        report = self.classify(lambda root: desk_2104(root, extra=[
            (700, 1, '21:04:31.000', root + '\\runtime\\node.exe', OPERATOR),
            (701, 1, '21:04:31.500', root + '\\runtime\\node.exe', None)],
            lockers=[700, 701, 14576], native_denied=(701,)))
        self.assertEqual([(p['pid'], p['ownerSid'], p['reasons']) for p in report['external']],
                         [(700, OPERATOR, ['OWNER_NOT_NODE_ACCOUNT']), (701, None, ['OWNER_UNREADABLE'])])
        self.assertTrue(all(p['image'].endswith('\\runtime\\node.exe') for p in report['external']))
        self.assertEqual(sorted((p['pid'], p['reasons']) for p in report['unknownProcesses']),
                         [(700, ['OWNER_NOT_NODE_ACCOUNT']), (701, ['OWNER_UNREADABLE'])])
        self.assertEqual([p['pid'] for p in report['lockers'] if p['expected']], [14576])

    def test_locker_gone_or_pid_reused_after_rm_is_dropped(self):
        report = self.classify(lambda root: desk_2104(root, extra=[
            (800, 50952, '21:04:33.000', root + '\\runtime\\node.exe', COMPANION),
            (801, 50952, '21:04:33.100', root + '\\runtime\\node.exe', COMPANION)],
            lockers=[14576, 800, 801], exit_at_rm=(800,), rm_start={801: filetime('21:04:32.100')}))
        self.assertEqual(report['external'], [])
        self.assertEqual([p['pid'] for p in report['lockers']], [14576])

    def test_hardened_service_owner_and_start_read_through_cim(self):
        report = self.classify(lambda root: desk_2104(root, lockers=[39060], native_denied=(39060,),
                                                      rm_start={39060: filetime('21:04:30.704') + 3}))
        self.assertEqual(report['external'], [])
        self.assertEqual([(p['pid'], p['expected'], p['identityPrecisionTicks']) for p in report['lockers']],
                         [(39060, True, 10)])

    def run_isolated_stage_probe(self, stage_files):
        """The launcher's shape: file-locks.ps1 (and whatever else Read-VerifiedResidentLocks stages) copied into an
        isolated directory with no rollout sibling, dot-sourced from there so $PSScriptRoot is that directory; the
        production body then runs with the receipt pin, exactly as the elevated child does."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'bin').mkdir()
            image = b'fixture supervisor'
            (root / 'bin/WhimwrenCompanionSupervisor.exe').write_bytes(image)
            (root / 'install').mkdir()
            receipt = {'companionSupervisorSha256': hashlib.sha256(image).hexdigest()}
            (root / 'install/install-receipt.json').write_text(json.dumps(receipt), encoding='ascii')
            # pid 900: its image is elsewhere but its command line mentions the product's root (information, never blocks).
            scenario = desk_2104(str(root), extra=[(900, 1, '21:04:31.000', 'C:\\elsewhere\\editor.exe', SYSTEM)])
            (root / 'scenario.json').write_text(json.dumps(scenario), encoding='ascii')
            stage = root / 'stage'
            stage.mkdir()
            for name, source in stage_files:
                (stage / name).write_bytes((ROOT / source).read_bytes())
            script = root / 'window.ps1'
            script.write_text(WINDOW_PROBE, encoding='ascii')
            return subprocess.run([str(PS), '-NoProfile', '-NonInteractive', '-File', str(script),
                                   str(stage / 'file-locks.ps1'), str(root), str(root / 'scenario.json')],
                                  capture_output=True, text=True, encoding='utf-8', errors='replace')

    def test_probe_clearance_from_isolated_stage_copy(self):
        """Task 11c4f590: the launcher stages file-locks.ps1 AND package-lifecycle.ps1 into $Stage, so the probe run from
        the isolated copy finds Get-FleetProcessClearance beside itself and the clearance verdict comes out."""
        result = self.run_isolated_stage_probe([('file-locks.ps1', 'tools/file-locks.ps1'),
                                                ('package-lifecycle.ps1', os.path.join('..', 'rollout', 'fleet', 'package-lifecycle.ps1'))])
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        by_pid = {int(row['pid']): row for row in report['clearance']}
        self.assertIn(900, by_pid)
        self.assertEqual(by_pid[900]['reason'], 'command-line')
        self.assertEqual(by_pid[900]['blocks'], False)
        self.assertIn(50952, by_pid)

    def test_probe_clearance_requires_staged_lifecycle_copy(self):
        """The fail-closed contract: file-locks.ps1 alone in the isolated directory refuses (nonzero, the named code);
        the launcher must stage package-lifecycle.ps1 beside it."""
        result = self.run_isolated_stage_probe([('file-locks.ps1', 'tools/file-locks.ps1')])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('FLEET_PROCESS_CLEARANCE_SOURCE_MISSING', result.stderr)

    def test_native_facts_from_one_handle_bind_rm_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            target = root / 'held.bin'
            original = b'disposable fixture, no secret'
            target.write_bytes(original)
            (root / 'holder.ps1').write_text(HOLDER, encoding='utf-8')
            (root / 'probe.ps1').write_text(PROBE, encoding='utf-8')
            child = subprocess.Popen([str(PS), '-NoProfile', '-NonInteractive', '-File', str(root / 'holder.ps1'),
                                      str(target), str(root / 'ready')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                until = time.monotonic() + 10
                while not (root / 'ready').exists() and time.monotonic() < until:
                    if child.poll() is not None:
                        self.fail('fixture holder exited: ' + child.stderr.read().decode('utf-8', 'replace'))
                    time.sleep(0.05)
                self.assertTrue((root / 'ready').exists())
                result = subprocess.run([str(PS), '-NoProfile', '-NonInteractive', '-File', str(root / 'probe.ps1'),
                                         str(ROOT / 'tools/file-locks.ps1'), str(target), directory, str(child.pid)],
                                        capture_output=True, text=True, encoding='utf-8', timeout=30)
                self.assertEqual(result.returncode, 0, result.stderr)
                data = json.loads(result.stdout)
                self.assertEqual(data, {'nativeOneHandle': True, 'factsMatchRm': True, 'foreignOwnerRefused': True,
                                        'nodeOwnerAccepted': True, 'goneProcessDropped': True, 'directoryRefused': True,
                                        'infoSize': 668, 'identitySize': 12, 'emptyCount': 0})
                self.assertIsNone(child.poll(), 'observation must not stop the holder')
                self.assertEqual(target.read_bytes(), original)
            finally:
                child.communicate(b'\n', timeout=10)


if __name__ == '__main__':
    unittest.main()
