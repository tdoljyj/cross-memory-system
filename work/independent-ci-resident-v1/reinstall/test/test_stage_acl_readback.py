"""The launcher's protected-directory ACL read-back (Step-Stage's existing staging parent, the Linux out directory, the carry directory, and
the continuation's check of the prior launch's out directory): an ACL Windows rewrote (D:P read back as D:PAI, the same ACEs) is stale, not
tampered, and passes; another owner, an unprotected DACL, an ACE added or missing, a reparse point is refused, every difference listed in
one go (Get-ProtectedDirAclRefusals). The functions run for real in Windows PowerShell 5.1 on a real directory under a temporary directory;
nothing is elevated and nothing outside the temporary directory is written."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / 'launcher' / 'template.ps1'
FRAGMENT = ROOT / 'launcher' / 'continue-install.ps1'
POWERSHELL = Path(os.environ.get('SystemRoot', r'C:\Windows')) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
FUNCTION = 'Get-ProtectedDirAclRefusals'

# Shared by the three test files that need an existing protected directory with a stale ACL (D:PAI). $me: this user's SID.
# New-StaleAclDirectory makes <root>\<leaf> with the given SDDL (a protected DACL), then rewrites the DACL of <root> the way a
# change of the CI root's DACL is (an inheritable ACE added); the read-back of the child must then show D:PAI. If this host's
# Windows leaves the protected child alone on such a write (the precondition below), the child's DACL is rewritten with the
# auto-inherited control flag itself: the same descriptor Windows writes. Returns the path and what made the AI.
STALE_AI_PS = r'''
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function Load-TemplateFunctions([string]$file, [string[]]$names, [string[]]$optional) {
  $errors = $null; $tokens = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
  if ($errors.Count) { throw 'PARSE_FAILED' }
  $texts = [ordered]@{}
  foreach ($name in @($names) + @($optional)) {
    $nodes = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $false))
    if ($nodes.Count -eq 0 -and $optional -contains $name) { continue }
    if ($nodes.Count -ne 1) { throw ('FUNCTION_MISSING_OR_DUPLICATED:' + $name) }
    $texts[$name] = $nodes[0].Extent.Text
  }
  $texts
}
function New-StaleAclDirectory([string]$root, [string]$leaf, [string]$sddl) {
  $ds = New-Object Security.AccessControl.DirectorySecurity; $ds.SetSecurityDescriptorSddlForm($sddl)
  $dir = Join-Path $root $leaf
  [void][IO.Directory]::CreateDirectory($dir, $ds)
  $acl = [IO.Directory]::GetAccessControl($root)
  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')), [Security.AccessControl.FileSystemRights]::ReadAndExecute,
    ([Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'), [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)))
  [IO.Directory]::SetAccessControl($root, $acl)
  $via = 'root-dacl-write'
  if (-not [IO.Directory]::GetAccessControl($dir).GetSecurityDescriptorSddlForm('All').Contains('D:PAI')) {
    $via = 'child-dacl-rewritten-with-ai'
    $s = [IO.Directory]::GetAccessControl($dir); $a = $s.GetSecurityDescriptorSddlForm('Access')
    $s.SetSecurityDescriptorSddlForm($a.Replace('D:P(', 'D:PAI('), 'Access'); [IO.Directory]::SetAccessControl($dir, $s)
  }
  [ordered]@{ path = $dir; via = $via; pre = [IO.Directory]::GetAccessControl($dir).GetSecurityDescriptorSddlForm('All') }
}
function Grant-OwnerFullControl([string]$dir) {   # the directory's DACL names no one but SYSTEM and Administrators: its owner gives itself access back, so the test can delete it
  $a = [IO.Directory]::GetAccessControl($dir)
  $a.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($me)), [Security.AccessControl.FileSystemRights]::FullControl,
    ([Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'), [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)))
  [IO.Directory]::SetAccessControl($dir, $a)
}
function Add-ExtraAce([string]$dir) {
  $a = [IO.Directory]::GetAccessControl($dir)
  $a.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-1-0')), [Security.AccessControl.FileSystemRights]::FullControl,
    [Security.AccessControl.InheritanceFlags]::None, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)))
  [IO.Directory]::SetAccessControl($dir, $a)
}
function Remove-Protection([string]$dir) { $a = [IO.Directory]::GetAccessControl($dir); $a.SetAccessRuleProtection($false, $true); [IO.Directory]::SetAccessControl($dir, $a) }
function Get-Mutated([string]$dir, $mutations) {
  foreach ($m in @($mutations)) { if ($m -ceq 'extra-ace') { Add-ExtraAce $dir } elseif ($m -ceq 'unprotect') { Remove-Protection $dir } }
}
'''

STAGE_DRIVER = r'''
param([string]$Template, [string]$Case, [string]$Work)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
''' + STALE_AI_PS + r'''
$c = Get-Content -LiteralPath $Case -Raw -Encoding UTF8 | ConvertFrom-Json
$texts = Load-TemplateFunctions $Template @('Sha256Bytes', 'Write-New', 'Step-Stage') @('Get-ProtectedDirAclRefusals')
foreach ($t in $texts.Values) { . ([scriptblock]::Create($t)) }
$root = Join-Path $Work 'ci'; [void][IO.Directory]::CreateDirectory($root)
$made = New-StaleAclDirectory $root 'resident-launch-test' ('O:' + $me + 'G:' + $me + 'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;' + $me + ')')
Get-Mutated $made.path $c.mutations
$ownerSid = $(if ($c.otherOwner) { 'S-1-5-32-544' } else { $me })
$sddl = 'O:' + $ownerSid + 'G:' + $ownerSid + 'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;' + $me + ')'
$StageParent = $made.path; $Done = New-Object Collections.Generic.List[string]; $ChildEnv = @{}; $Staged = @{}
function Stop-Launch([string]$code, $detail) { $script:stopped = $code; $script:detail = $detail; throw ('STOP_LAUNCH:' + $code) }
$script:stopped = $null; $script:detail = $null; $dir = $null
try { $dir = Step-Stage @{} $sddl } catch { if (-not $script:stopped) { throw } }
[ordered]@{ stopped = $script:stopped; detail = $script:detail; via = $made.via; pre = $made.pre; me = $me; done = @($Done); childMade = [bool]($dir -and [IO.Directory]::Exists([string]$dir)) } | ConvertTo-Json -Compress -Depth 8
'''


# The Linux out directory (Set-FleetLinuxDirectories, a debug retry meets the one an earlier run of the same launch made) and the continuation's
# check of the prior launch's (Test-ContinueLinuxOutDirectory): the real function, from the given file, on a real existing directory. A
# non-elevated test cannot make an Administrators-owned directory, so the function's own text is run with this user in place of Administrators
# (owner and group in its SDDL, and the owner it reads back); the ACE set, the protection and the stale auto-inherited flag are the real ones.
OUT_DIRECTORY_DRIVER = r"""
param([string]$Template, [string]$Case, [string]$Work)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
""" + STALE_AI_PS + r"""
$c = Get-Content -LiteralPath $Case -Raw -Encoding UTF8 | ConvertFrom-Json
$texts = Load-TemplateFunctions $c.file @([string]$c.function) @('Get-ProtectedDirAclRefusals')
$text = $texts[[string]$c.function]
$mine = $text.Replace('O:BAG:BAD:P', 'O:' + $me + 'G:' + $me + 'D:P').Replace("'S-1-5-32-544'", "'" + $me + "'")
if ($mine -ceq $text) { throw 'THE_FUNCTION_NO_LONGER_NAMES_ADMINISTRATORS_AS_ITS_OWNER' }
foreach ($t in @($texts.Values | Where-Object { $_ -cne $text })) { . ([scriptblock]::Create($t)) }
. ([scriptblock]::Create($mine))
$InstalledCiRoot = Join-Path $Work 'ci'; [void][IO.Directory]::CreateDirectory($InstalledCiRoot); $TargetCiRoot = $InstalledCiRoot
$FleetInDir = Join-Path $Work 'in'; [void][IO.Directory]::CreateDirectory($FleetInDir)
$FleetOutDir = Join-Path $InstalledCiRoot ('reinstall-linux-out-' + ('0123456789abcdef' * 2))
$FleetCompanionAccount = $false; $OwnerSid = $me; $DebugRetry = $true
$made = New-StaleAclDirectory $InstalledCiRoot (Split-Path -Leaf $FleetOutDir) ('O:' + $me + 'G:' + $me + 'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
Get-Mutated $made.path $c.mutations
function Stop-Launch([string]$code, $detail) { $script:stopped = $code; $script:detail = $detail; throw ('STOP_LAUNCH:' + $code) }
$script:stopped = $null; $script:detail = $null
try { & ([string]$c.function) } catch { if (-not $script:stopped) { throw } }
finally { Grant-OwnerFullControl $made.path }
[ordered]@{ stopped = $script:stopped; detail = $script:detail; via = $made.via; pre = $made.pre; me = $me } | ConvertTo-Json -Compress -Depth 8
"""


def run_out_directory(test, file, function, *mutations):
    r = run_driver(test, OUT_DIRECTORY_DRIVER, file, file=str(file), function=function, mutations=list(mutations))
    test.assertIn('D:PAI', r['pre'], r)   # the precondition: the directory reads back as Windows rewrote it
    return r


def run_driver(test, driver, template, **case):
    with tempfile.TemporaryDirectory(prefix='stage-acl-') as directory:
        base = Path(directory)
        (base / 'driver.ps1').write_text(driver, encoding='utf-8-sig')
        (base / 'case.json').write_text(json.dumps(case), encoding='utf-8')
        (base / 'work').mkdir()
        result = subprocess.run([str(POWERSHELL), '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', str(base / 'driver.ps1'), str(template), str(base / 'case.json'), str(base / 'work')],
                                capture_output=True, text=True, encoding='utf-8')
        test.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return json.loads(result.stdout.strip().splitlines()[-1])


def refusals_of(test, r):
    """The list of differences the terminal carries (a bare read-back text is the old, all-or-nothing report)."""
    test.assertIsInstance(r['detail'], dict, r)
    return r['detail']['refusals']


def function_text(path, name):
    """The one definition of the function in the file (its whole text, from `function` to the closing brace)."""
    text = Path(path).read_text(encoding='utf-8')
    found = list(re.finditer(r'(?m)^function ' + re.escape(name) + r'\b', text))
    if len(found) != 1:
        return None
    start, depth, i = found[0].start(), 0, text.index('{', found[0].start())
    while True:
        depth += {'{': 1, '}': -1}.get(text[i], 0)
        i += 1
        if depth == 0:
            return text[start:i]


@unittest.skipUnless(POWERSHELL.is_file(), 'Windows PowerShell 5.1 required')
class StagingParentAclReadback(unittest.TestCase):
    def drive(self, *mutations, other_owner=False):
        r = run_driver(self, STAGE_DRIVER, TEMPLATE, mutations=list(mutations), otherOwner=other_owner)
        self.assertIn('D:PAI', r['pre'], r)   # the precondition: the existing parent reads back as Windows rewrote it (auto-inherited flag, same ACEs)
        return r

    def test_an_existing_parent_whose_dacl_windows_rewrote_passes(self):
        r = self.drive()
        self.assertIsNone(r['stopped'], r)
        self.assertEqual(r['done'], ['stage'])
        self.assertTrue(r['childMade'])

    def test_an_added_ace_is_refused_and_named(self):
        r = self.drive('extra-ace')
        self.assertEqual(r['stopped'], 'STAGING_ACL_READBACK_MISMATCH', r)
        self.assertEqual(refusals_of(self, r), ['ace-extra:(A;;FA;;;WD)'], r)
        self.assertFalse(r['childMade'])

    def test_a_parent_without_protection_is_refused(self):
        r = self.drive('unprotect')
        self.assertEqual(r['stopped'], 'STAGING_ACL_READBACK_MISMATCH', r)
        self.assertIn('dacl-not-protected', refusals_of(self, r), r)

    def test_another_owner_is_refused(self):
        r = self.drive(other_owner=True)
        self.assertEqual(r['stopped'], 'STAGING_ACL_READBACK_MISMATCH', r)
        self.assertEqual(refusals_of(self, r), ['owner:' + r['me']], r)

    def test_every_difference_is_reported_at_once(self):
        r = self.drive('extra-ace', 'unprotect', other_owner=True)
        self.assertEqual(r['stopped'], 'STAGING_ACL_READBACK_MISMATCH', r)
        found = refusals_of(self, r)
        self.assertIn('owner:' + r['me'], found, r)
        self.assertIn('dacl-not-protected', found, r)
        self.assertIn('ace-extra:(A;;FA;;;WD)', found, r)
        self.assertIn('D:', r['detail']['sddl'])    # the read-back and the wanted text stay in the terminal
        self.assertIn('D:P(', r['detail']['want'])


class TheTwoCopiesAreOne(unittest.TestCase):
    def test_the_template_and_the_continuation_fragment_carry_the_same_function_text(self):
        # the continuation is injected into a prior launcher that does not have the template's new function: the fragment carries its own copy
        a, b = function_text(TEMPLATE, FUNCTION), function_text(FRAGMENT, FUNCTION)
        self.assertIsNotNone(a, 'template.ps1 has no ' + FUNCTION)
        self.assertIsNotNone(b, 'continue-install.ps1 has no ' + FUNCTION)
        self.assertEqual(a, b)

    def test_the_four_checks_of_a_directory_that_may_be_there_already_use_it(self):
        for path, name in ((TEMPLATE, 'Step-Stage'), (TEMPLATE, 'Set-FleetLinuxDirectories'), (TEMPLATE, 'Step-CarryTokens'), (FRAGMENT, 'Test-ContinueLinuxOutDirectory')):
            text = function_text(path, name)
            self.assertIsNotNone(text, name)
            self.assertIn(FUNCTION, text, name)
            self.assertNotIn("GetSecurityDescriptorSddlForm('Access') -cne", text, name)   # not the SDDL text, which Windows rewrites
            self.assertNotIn("$back -cne", text, name)


if __name__ == '__main__':
    unittest.main()
