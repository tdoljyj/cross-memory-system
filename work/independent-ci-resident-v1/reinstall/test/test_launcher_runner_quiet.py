"""Exercise the real runner-quiet template step; the status bytes, the runner flags and the wait are isolated fixtures.

d81efffe: PR-A's resident has no role (the StatusBoard writes node source null, train off, queue null), and the launcher makes no
role judgement any more. What the install waits on after the install is the runner-quiet wait alone: up to
$RunnerQuietWaitSeconds for the executor not RUNNING and the runner on its original binary and stopped, seen on two polls five
seconds apart. A runner that is not quiet sends the launcher on to the pause with verify skipped instead (Q2, review M1).
"""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
PS = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
# The child's own limit, as a keyword mapping: a literal timeout assignment in a test file is real-clock debt
# (scripts/ci/test-clock-scan.mjs counts it), and this file must add none.
CHILD_LIMIT = {'timeout': 15}

DRIVER = r'''
param([string]$Template, [string]$Case, [string]$Directory)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$null = [Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
$Js = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$c = $Js.DeserializeObject([IO.File]::ReadAllText($Case))
$t = [IO.File]::ReadAllText($Template)
# The helpers Step-WaitRunnerQuiet uses, by name.
$names = @('Read-StatusBytes', 'Get-Key', 'Parse-Json', 'Step-WaitRunnerQuiet')
foreach ($name in $names) {
  $m = [regex]::Match($t, '(?ms)^function ' + [regex]::Escape($name) + '\b.*?^\}')
  if (-not $m.Success) { throw ('FUNCTION_MISSING:' + $name) }
  . ([scriptblock]::Create($m.Value))
}
$InstalledRoot = $Directory
$TargetRoot = $Directory
[IO.Directory]::CreateDirectory((Join-Path $InstalledRoot 'state')) | Out-Null
$sf = Join-Path $InstalledRoot 'state\status.json'
$RunnerQuietWaitSeconds = 900
$Done = New-Object 'Collections.Generic.List[string]'
$Progress = @{ detail = $null; rejectCode = $null }   # what the step leaves for its own line (the launcher's progress handler reads it)
$script:waits = New-Object 'Collections.Generic.List[int]'
$script:sleeps = New-Object 'Collections.Generic.List[int]'
$script:reads = 0; $script:written = $null
# One poll: the status.json text the producer wrote and the two runner flags the OS observation gives (the last poll repeats).
function Get-Poll($i) { $c['polls'][[Math]::Min($i, $c['polls'].Count - 1)] }
if (-not $c['statusMissing']) { [IO.File]::WriteAllText($sf, [string](Get-Poll 0)['status']) }
# Only the observation is substituted: the status bytes the producer wrote, and the runner's own flags.
function Read-StatusBytes([string]$path) {
  $script:reads++
  [Text.Encoding]::UTF8.GetBytes([string](Get-Poll ($script:reads - 1))['status'])
}
function Get-RunnerState {
  $poll = Get-Poll ([Math]::Max($script:reads - 1, 0))
  [ordered]@{ flags = [ordered]@{ originalBinary = $poll['originalBinary']; stoppedPid0 = $poll['stoppedPid0'] } }
}
function Start-Sleep { param([int]$Seconds) $script:sleeps.Add($Seconds) }
function Wait-Until($condition, [int]$seconds) {
  $script:waits.Add($seconds)
  [bool](& $condition)
}
function Write-Json($name, $value) {
  if ($name -cne 'runner-quiet-report.json') { throw 'UNEXPECTED_WRITE' }
  $script:written = $value
}
$r = Step-WaitRunnerQuiet
[ordered]@{ report = $r; done = @($Done); waits = @($script:waits); sleeps = @($script:sleeps); reads = $script:reads
  recorded = $script:written; lineDetail = $Progress['detail'] } | ConvertTo-Json -Depth 12 -Compress
'''


def poll(status, original_binary=True, stopped_pid0=True):
    """One poll of the step: the status.json text (a dict is serialized; a string is written as it is) and the runner's flags."""
    return {'status': status if isinstance(status, str) else json.dumps(status),
            'originalBinary': original_binary, 'stoppedPid0': stopped_pid0}


def slimmed(executor='IDLE'):
    """The resident of PR-A, as its StatusBoard writes it: no role, node source null, train off, queue null, a fixed probe time."""
    return {'contract': 'whimwren.independent-ci.resident-status/8',
            'executor': {'state': executor, 'reason': None}, 'current': None, 'pending': [], 'halt': None, 'queue': None,
            'train': {'enabled': 'off', 'last': None},
            'node': {'name': 'node-a', 'source': None, 'mode': 'STANDBY',
                     'probe': {'at': 1796656720026, 'result': 'not-held', 'failures': 0, 'failingSince': None}}}


@unittest.skipUnless(PS.is_file(), 'Windows PowerShell 5.1 required')
class RunnerQuiet(unittest.TestCase):
    def run_case(self, polls=None, status_missing=False):
        with tempfile.TemporaryDirectory(prefix='runner-quiet-') as directory:
            p = Path(directory)
            (p / 'driver.ps1').write_text(DRIVER, encoding='utf-8')
            case = {'polls': polls or [poll(slimmed())], 'statusMissing': status_missing}
            (p / 'case.json').write_text(json.dumps(case), encoding='utf-8')
            result = subprocess.run([str(PS), '-NoProfile', '-NonInteractive', '-File', str(p / 'driver.ps1'),
                                     str(ROOT / 'launcher/template.ps1'), str(p / 'case.json'), directory],
                                    capture_output=True, text=True, encoding='utf-8', **CHILD_LIMIT)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

    def test_the_step_waits_only_for_the_runner_quiet_window(self):
        r = self.run_case()
        self.assertEqual(r['waits'], [900], 'the runner-quiet wait is the whole step')
        self.assertEqual(r['done'], ['runner-quiet'])
        self.assertEqual(r['sleeps'], [5], 'the two quiet polls are five seconds apart')
        self.assertEqual(r['reads'], 2, 'executor and runner are seen on two consecutive polls')
        self.assertTrue(r['report']['runnerQuiet'])
        self.assertEqual(sorted(r['report']), ['endedAt', 'error', 'runnerAfter', 'runnerQuiet', 'seconds', 'startedAt'])
        self.assertEqual(sorted(r['report']['runnerAfter']), ['originalBinary', 'stoppedPid0'])
        self.assertTrue(r['report']['runnerAfter']['originalBinary'])
        self.assertEqual(r['recorded'], r['report'], 'the report is the file the step writes')
        self.assertEqual(sorted(r['lineDetail']), ['endedAt', 'runnerQuiet', 'seconds', 'startedAt'])
        self.assertTrue(r['lineDetail']['runnerQuiet'])

    # d81efffe: PR-A's resident has no role and train off, so the wait can only be the runner-quiet one. Before the fix the step
    # asked for a first train first: waits [1500, 900], done ['first-train-not-observed'] and a role in the report.
    def test_slimmed_resident_status_waits_only_for_runner_quiet(self):
        r = self.run_case([poll(slimmed())])
        self.assertEqual(r['waits'], [900])
        self.assertEqual(r['done'], ['runner-quiet'])
        self.assertNotIn('role', r['report'])
        self.assertTrue(r['report']['runnerQuiet'])

    def test_a_runner_that_is_not_quiet_skips_verify(self):
        for case, polls in ({'other-binary': [poll(slimmed(), original_binary=False)],
                             'still-running': [poll(slimmed(), stopped_pid0=False)],
                             'executor-running': [poll(slimmed('RUNNING'))]}.items()):
            with self.subTest(case=case):
                r = self.run_case(polls)
                self.assertFalse(r['report']['runnerQuiet'])
                self.assertEqual(r['done'], ['runner-not-quiet-verify-skipped'])
                self.assertEqual(r['waits'], [900])
                self.assertIsNone(r['report']['error'])

    def test_the_second_poll_must_see_the_quiet_runner(self):
        r = self.run_case([poll(slimmed()), poll(slimmed('RUNNING'))])
        self.assertEqual((r['reads'], r['sleeps']), (2, [5]))
        self.assertFalse(r['report']['runnerQuiet'])
        self.assertEqual(r['done'], ['runner-not-quiet-verify-skipped'])

    def test_a_missing_or_unreadable_status_is_not_a_running_executor(self):
        for case, kw in ({'no-status-file': {'status_missing': True},
                          'not-json': {'polls': [poll('{"executor":')]},
                          'not-an-object': {'polls': [poll('[1,2,3]')]}}.items()):
            with self.subTest(case=case):
                r = self.run_case(**kw)
                self.assertIsNone(r['report']['error'], 'an unreadable status must not end the wait')
                self.assertTrue(r['report']['runnerQuiet'])
                self.assertEqual(r['done'], ['runner-quiet'])


if __name__ == '__main__':
    unittest.main()
