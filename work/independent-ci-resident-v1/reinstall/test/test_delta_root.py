# B7-delta1 (task 489152fa): the installed root and the target root are two variables. Today the target root is still the old
# CI root, so every assertion here is about the code's shape (two names, both CI parents swept, both evidence prefixes taken, a
# second root refused) and not about the live value.
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
R = os.path.dirname(os.path.dirname(HERE))          # work/independent-ci-resident-v1
LAUNCHER = os.path.join(R, 'reinstall', 'launcher')


def read(*parts):
    with open(os.path.join(*parts), encoding='utf-8') as f:
        return f.read()


TEMPLATE = read(LAUNCHER, 'template.ps1')
GENERATE = read(LAUNCHER, 'generate.py')
CONTINUE = read(LAUNCHER, 'continue.py')
CONTINUE_PS1 = read(LAUNCHER, 'continue-install.ps1')
TEMPLATE_PATH = os.path.join(LAUNCHER, 'template.ps1')
TOOL_PATH = os.path.join(R, 'reinstall', 'tools', 'export-role-image.ps1')


def powershell_exe():
    """Windows PowerShell 5.1 (what the product runs) first, then PowerShell 7; None when the machine has neither."""
    win = os.environ.get('SystemRoot', r'C:\Windows')
    for cand in (os.path.join(win, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), shutil.which('pwsh')):
        if cand and os.path.isfile(cand):
            return cand
    return None


def run_powershell(script):
    """One driver in a temporary file; each stdout line is one JSON answer (the entry bounds the whole command). No PowerShell: skip."""
    if os.name != 'nt':
        # The drivers use Windows-only pieces (drive C:, WindowsIdentity, ACLs); pwsh on Linux cannot run them.
        raise unittest.SkipTest('Windows-only: the PowerShell drivers need drive C:, WindowsIdentity and NTFS ACLs')
    exe = powershell_exe()
    if not exe:
        raise unittest.SkipTest('no PowerShell on this machine (neither Windows PowerShell 5.1 nor pwsh)')
    work = tempfile.mkdtemp(prefix='delta-root-ps-')
    try:
        path = os.path.join(work, 'driver.ps1')
        with open(path, 'w', encoding='utf-8') as f:
            f.write(script)
        r = subprocess.run([exe, '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path],
                           capture_output=True, text=True)
        if r.returncode != 0:
            raise AssertionError('powershell exit %s\n--- stdout ---\n%s\n--- stderr ---\n%s' % (r.returncode, r.stdout, r.stderr))
        lines = [l for l in r.stdout.splitlines() if l.strip()]
        assert lines, 'powershell wrote nothing: %s' % r.stderr
        return [json.loads(l) for l in lines]   # every line is one JSON answer
    finally:
        shutil.rmtree(work, ignore_errors=True)


# The real functions of the template, taken by their AST node and dot-sourced as the tools do (never a copy of their text).
PS_LOAD = r'''
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile(__TEMPLATE__, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ('TEMPLATE_PARSE_ERRORS:' + $errors[0].Message) }
$fn = { param($name)
  $nodes = @($ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -ceq $name }, $true))
  if ($nodes.Count -ne 1) { throw ('FUNCTION_NOT_ONE:' + $name + ':' + $nodes.Count) }
  $nodes[0] }
function Stop-Launch([string]$code, $detail) { throw ($code + ' ' + ($detail | ConvertTo-Json -Compress -Depth 4)) }
'''


def ps_prefix():
    return PS_LOAD.replace('__TEMPLATE__', "'" + TEMPLATE_PATH.replace("'", "''") + "'")


def quoted_patterns_containing(text, needle):
    out = []
    for m in re.finditer(r"'([^'\n]*" + re.escape(needle) + r"[^'\n]*)'", text):
        out.append(m.group(1))
    return out


class TestTemplateRoots(unittest.TestCase):
    def test_template_has_four_root_variables(self):
        for name in ('$InstalledRoot', '$TargetRoot', '$InstalledCiRoot', '$TargetCiRoot'):
            self.assertTrue(name + ' = ' in TEMPLATE, name)
        self.assertEqual(TEMPLATE.count('$ResidentRoot'), 0, 'the single resident root variable is gone')

    def test_template_declares_both_ci_parents(self):
        self.assertRegex(TEMPLATE, r"(?m)^\$InstalledCiRoot = 'C:\\ProgramData\\WhimwrenIndependentCI'")
        self.assertRegex(TEMPLATE, r"(?m)^\$TargetCiRoot = 'C:\\ProgramData\\WhimwrenIndependentCI'")

    def test_template_installed_and_target_roots(self):
        self.assertRegex(TEMPLATE, r"(?m)^\$InstalledRoot = 'C:\\ProgramData\\WhimwrenIndependentCI\\resident'")
        self.assertRegex(TEMPLATE, r"(?m)^\$TargetRoot = 'C:\\ProgramData\\WhimwrenIndependentCI\\resident'")


class TestEvidencePattern(unittest.TestCase):
    def test_both_prefixes_taken_and_a_third_refused(self):
        pats = [p for p in quoted_patterns_containing(TEMPLATE, 'resident-uninstalled-') if '[0-9a-f]{12}' in p]
        self.assertTrue(pats, 'the kept-root evidence pattern is in the template')
        ok = None
        for p in pats:
            rx = re.compile(p)   # the PowerShell single-quoted text is a regular expression as it stands (\\ is one backslash)
            if rx.match('C:\\ProgramData\\WhimwrenIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab'):
                ok = rx
        self.assertIsNotNone(ok, 'a pattern accepts the old prefix')
        self.assertTrue(ok.match('C:\\ProgramData\\WhimwrenIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab'))
        for bad in ('C:\\ProgramData\\OtherIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab',
                    'C:\\ProgramData\\WhimwrenIndependentCI\\resident',
                    'C:\\ProgramData\\WhimwrenIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789a'):
            self.assertIsNone(ok.match(bad), bad)


class TestSweepBothParents(unittest.TestCase):
    def test_four_sweeps_iterate_both_ci_roots(self):
        # every GetDirectories over the carry parent goes through the two-parent list
        self.assertIn('$CiSweepParents', TEMPLATE, 'the sweep parent list is defined')
        for leaf in ("'reinstall-carry-*'", "'reinstall-linux-out-*'", "'linux-run-*'", "'reinstall-progress-*'"):
            self.assertRegex(TEMPLATE, r'GetDirectories\(\$[A-Za-z]+, ' + re.escape(leaf) + r'\)', leaf)
        self.assertNotIn('GetDirectories($CarryParent', TEMPLATE)
        self.assertNotIn('GetDirectories($InstalledCiRoot', TEMPLATE)
        self.assertNotIn('GetDirectories($TargetCiRoot', TEMPLATE)

    def test_sweep_parents_are_exactly_the_two_ci_roots(self):
        m = re.search(r'\$CiSweepParents = ([^\n]+)', TEMPLATE)
        self.assertIsNotNone(m)
        self.assertIn('$InstalledCiRoot', m.group(1))
        self.assertIn('$TargetCiRoot', m.group(1))


class TestLinuxOutUnderTargetRoot(unittest.TestCase):
    def test_template_compares_against_target_ci_root(self):
        self.assertIn("(Split-Path -Parent $FleetOutDir) -cne $TargetCiRoot", TEMPLATE)

    def test_generate_out_dir_pattern(self):
        self.assertIn('reinstall-linux-out-[0-9a-f]{32}', GENERATE)
        self.assertNotIn(r"r'C:\\\\ProgramData\\\\WhimwrenIndependentCI\\\\reinstall-linux-out-[0-9a-f]{32}'", GENERATE)

    def test_continue_install_parent_compare(self):
        self.assertRegex(CONTINUE_PS1, r'\$TargetCiRoot|C:\\\\ProgramData\\\\WhimwrenIndependentCI')


class TestSpoolBaselineRoots(unittest.TestCase):
    """Get-SpoolBaseline has one caller (Step-Preflight, after the uninstall: the NEW node's baseline) and it is given the target CI
    root; the spool the INSTALLED node is read from before the uninstall is the installed CI root's own."""

    def test_one_caller_and_it_passes_the_target_ci_root(self):
        calls = re.findall(r'Get-SpoolBaseline[ \t]*\(?[^\n]*', TEMPLATE)
        self.assertEqual(len([c for c in calls if not c.startswith('Get-SpoolBaseline([string]')]), 1, calls)
        self.assertIn("Get-SpoolBaseline (Join-Path $Stage 'acl-model.json') $TargetCiRoot", TEMPLATE)
        # and that call sits in Step-Preflight, not in the pre-uninstall preflight
        preflight = TEMPLATE[TEMPLATE.index('function Step-Preflight'):TEMPLATE.index('function Step-Archive')]
        self.assertIn("Get-SpoolBaseline (Join-Path $Stage 'acl-model.json') $TargetCiRoot", preflight)

    def test_installed_spool_is_under_the_installed_ci_root(self):
        self.assertRegex(TEMPLATE, r"(?m)^\$InstalledSpool = Join-Path \$InstalledCiRoot 'formal-spool'$")
        self.assertRegex(TEMPLATE, r"(?m)^\$Spool = Join-Path \$TargetCiRoot 'formal-spool'$")
        before = TEMPLATE[TEMPLATE.index('function Step-UninstallPreflight'):TEMPLATE.index('function Step-Uninstall {')]
        self.assertIn('Get-SpoolLeftovers $InstalledSpool', before)
        self.assertIn('Get-SpoolRemainder $InstalledSpool $found', before)
        self.assertNotIn('Get-SpoolLeftovers $Spool', before)


class TestPins(unittest.TestCase):
    def test_template_sha_matches_template(self):
        m = re.search(r"(?m)^TEMPLATE_SHA = '([0-9a-f]{64})'", GENERATE)
        self.assertIsNotNone(m)
        want = hashlib.sha256(open(os.path.join(LAUNCHER, 'template.ps1'), 'rb').read()).hexdigest()
        self.assertEqual(want, m.group(1), 'generate.py TEMPLATE_SHA is the template\'s sha256')

    def test_continue_pins_match_fragments(self):
        for const, name in (('CONTINUE_FRAGMENT_SHA', 'continue-install.ps1'), ('FINISH_FRAGMENT_SHA', 'finish-uninstall.ps1')):
            m = re.search(r"(?m)^" + const + r" = '([0-9a-f]{64})'", CONTINUE)
            self.assertIsNotNone(m, const)
            want = hashlib.sha256(open(os.path.join(LAUNCHER, name), 'rb').read()).hexdigest()
            self.assertEqual(want, m.group(1), const)


class TestCarryCiAdmission(unittest.TestCase):
    def test_template_carries_ci_admission_only_across_roots(self):
        self.assertIn("'secrets\\ci-admission.token'", TEMPLATE)
        self.assertIn("'secrets\\ci-admission.connection.json'", TEMPLATE)
        body = TEMPLATE
        # the cross-root guard names both roots and compares them
        self.assertRegex(body, r'\$InstalledRoot -cne \$TargetRoot|\$InstalledCiRoot -cne \$TargetCiRoot')

    def test_generate_refuses_another_root_and_the_template_names_the_four(self):
        # Whimwren rename, round C: one root; generate.py refuses a plan naming another, the template carries the four definitions
        self.assertIn("assert INSTALLED_ROOT == LIVE_ROOT and TARGET_ROOT == LIVE_ROOT, ('FLEET_PLAN_ROOTS_REFUSED'", GENERATE)
        for name in ('$InstalledRoot = ', '$TargetRoot = ', '$InstalledCiRoot = ', '$TargetCiRoot = '):
            self.assertIn(name, TEMPLATE, name)


class TestNewRootBaseline(unittest.TestCase):
    def test_template_builds_the_target_root_with_the_host_sddl(self):
        # delta1 r5: not a name that only a comment mentions (the old assertion passed on the word Get-CiRootDirectories in a comment):
        # the template defines the baseline SDDL function, the binary ACE helper and the refusal decision itself
        for definition in ('function Step-TargetRootBaseline', 'function Get-CiRootBaselineSddl',
                           'function Get-CiRootAceKeys', 'function Get-CiRootBaselineCodes'):
            self.assertIn(definition, TEMPLATE, definition)
        self.assertIn('GetBinaryForm', TEMPLATE, 'the ACEs are compared in their binary form')
        step = TEMPLATE[TEMPLATE.index('function Step-TargetRootBaseline'):TEMPLATE.index('function Step-Output')]
        self.assertNotIn("Split('(')", step, 'no SDDL text comparison')
        self.assertNotIn('GetSecurityDescriptorSddlForm(\'Access\').Split', step)
        self.assertIn('$r.codes += @(Get-CiRootBaselineCodes $existed $path $missing)', step, 'the refusal is the decision function\'s')
        self.assertIn('-not $existed', TEMPLATE[TEMPLATE.index('function Get-CiRootBaselineCodes'):TEMPLATE.index('function Step-TargetRootBaseline')])

    def test_baseline_step_runs_before_staging(self):
        self.assertIn('$null = Step-TargetRootBaseline', TEMPLATE)
        self.assertIn('$Stage = Step-Stage $buffers $StageSddl', TEMPLATE)
        self.assertLess(TEMPLATE.find('$null = Step-TargetRootBaseline'), TEMPLATE.find('$Stage = Step-Stage $buffers $StageSddl'))


OLD_CI = 'C:\\ProgramData\\WhimwrenIndependentCI'
NEW_CI = 'C:\\ProgramData\\WhimwrenIndependentCI'
APP_KEY = 'C:\\ProgramData\\WhimwrenControl\\trusted\\controller-checks-app.pem'
FIRST_INSTALL_DIR = 'C:\\ProgramData\\WhimwrenIndependentCIFirstInstall'


class TestRunParentAndCarryTokenSource(unittest.TestCase):
    """delta1 r5 (review finding 4, case 1): Get-FleetRunParent and the token-source assignment of Step-CarryTokens are extracted from the
    template and evaluated under Windows PowerShell with the two value sets: installed root = target root (today's node) and installed
    root different from the target root."""

    DRIVER = r'''
. ([scriptblock]::Create((& $fn 'Get-FleetRunParent').Extent.Text))
$step = & $fn 'Step-CarryTokens'
$srcNode = @($step.FindAll({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ceq '$src' }, $true))
if ($srcNode.Count -ne 1) { throw ('SRC_ASSIGNMENT_NOT_ONE:' + $srcNode.Count) }
$srcText = $srcNode[0].Extent.Text
$OLD = 'C:\ProgramData\WhimwrenIndependentCI'; $NEW = 'C:\ProgramData\WhimwrenIndependentCI'
$APPKEY = 'C:\ProgramData\WhimwrenControl\trusted\controller-checks-app.pem'
$FIRST = 'C:\ProgramData\WhimwrenIndependentCIFirstInstall'
$cases = @(
  @{ name = 'same-root'; installed = ($OLD + '\resident'); target = ($OLD + '\resident'); targetCi = $OLD; first = $false },
  @{ name = 'other-root'; installed = ($OLD + '\resident'); target = ($NEW + '\resident'); targetCi = $NEW; first = $false },
  @{ name = 'first-install'; installed = ($OLD + '\resident'); target = ($NEW + '\resident'); targetCi = $NEW; first = $true }
)
foreach ($c in $cases) {
  $InstalledRoot = $c.installed; $InstalledCiRoot = $OLD; $TargetCiRoot = $c.targetCi; $TargetRoot = $c.target
  $FleetFirstInstall = $c.first; $FleetFirstInstallDirectory = $FIRST
  $res = [ordered]@{ name = $c.name; runParent = (Get-FleetRunParent) }
  $rows = @()
  $rows += , @('upgradeToken', ($TargetRoot + '\secrets\resident-upgrade.token'), 'ci-token', ('a' * 64), 'resident-upgrade.token')
  $rows += , @('appKey', $APPKEY, 'ci-token', ('a' * 64), 'controller-checks-app.pem')
  foreach ($w in $rows) {
    $src = $null
    . ([scriptblock]::Create($srcText))
    $res[$w[0]] = $src
  }
  ConvertTo-Json -InputObject $res -Compress
}
'''

    def test_run_parent_and_token_source_for_both_value_sets(self):
        got = {c['name']: c for c in run_powershell(ps_prefix() + self.DRIVER)}   # one JSON object per case
        self.assertEqual(sorted(got), ['first-install', 'other-root', 'same-root'])
        # today's node: installed root = target root = the old CI root; nothing differs from before
        self.assertEqual(got['same-root']['runParent'], OLD_CI + '\\resident\\install')
        self.assertEqual(got['same-root']['upgradeToken'], OLD_CI + '\\resident\\secrets\\resident-upgrade.token')
        self.assertEqual(got['same-root']['appKey'], APP_KEY, 'a target outside the target root is its own source')
        # the two roots differ: the run directories and the token read stay under the installed root, the copy goes to the target path
        self.assertEqual(got['other-root']['runParent'], OLD_CI + '\\resident\\install', 'a reinstall makes its run directories under the installed root')
        self.assertEqual(got['other-root']['upgradeToken'], OLD_CI + '\\resident\\secrets\\resident-upgrade.token',
                         'the installed token is read from the installed root, never from the root that does not exist yet')
        self.assertEqual(got['other-root']['appKey'], APP_KEY)
        # a first install: no installed root at all; the run directories are under the target CI root, the tokens are the host preparation's
        self.assertEqual(got['first-install']['runParent'], NEW_CI, 'a first install makes its run directories under the target CI root')
        self.assertEqual(got['first-install']['upgradeToken'], FIRST_INSTALL_DIR + '\\resident-upgrade.token')
        self.assertEqual(got['first-install']['appKey'], FIRST_INSTALL_DIR + '\\controller-checks-app.pem')


class TestTargetRootBaselineReadback(unittest.TestCase):
    """delta1 r5 (review findings 2 and 4, case 2): Step-TargetRootBaseline, extracted from the template and run under Windows PowerShell on
    real directories. Today's node: the target CI root already exists, its spool folders carry the companion account's ACE in the operator's
    place, the root carries an ACE of the installed node's own and one baseline ACE is absent: nothing is stopped, the missing ACE is only
    reported. A target CI root that did not exist is created with the host preparation's SDDLs and read back clean; when such an ACE were
    missing, the decision function refuses it."""

    OPERATOR = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
    CONTROLLER = 'S-1-5-21-1111111111-2222222222-3333333333-1002'
    COMPANION = 'S-1-5-21-1111111111-2222222222-3333333333-1003'

    DRIVER = r'''
. ([scriptblock]::Create((& $fn 'Get-CiRootBaselineSddl').Extent.Text))
. ([scriptblock]::Create((& $fn 'Get-CiRootAceKeys').Extent.Text))
. ([scriptblock]::Create((& $fn 'Get-CiRootBaselineCodes').Extent.Text))
. ([scriptblock]::Create((& $fn 'Step-TargetRootBaseline').Extent.Text))
$script:wrote = @()
function Write-Json([string]$name, $obj) { $script:wrote += , @($name, $obj) }
$Done = New-Object Collections.ObjectModel.ObservableCollection[string]
# the node profile's Owner is the account that runs this (the operator): its own SID, as on a node
$OperatorSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ControllerSid = '__CONTROLLER__'; $CompanionSid = '__COMPANION__'
$Own = '(A;OICI;FA;;;' + $OperatorSid + ')'   # the installed node's own appended ACE (this process must reach the fixture it made)
function Set-Dacl([string]$path, [string]$plain) {
  $sec = New-Object Security.AccessControl.DirectorySecurity
  $sec.SetSecurityDescriptorSddlForm($plain, [Security.AccessControl.AccessControlSections]::Access)
  [IO.Directory]::SetAccessControl($path, $sec)
}
function Get-DaclOnly([string]$sddl) { $sddl.Substring($sddl.IndexOf('D:')) }
$elevated = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
# a fixture of an earlier run that this process could not delete (its SDDLs are SYSTEM and Administrators only) is released here, while
# this process still owns it
foreach ($stale in @(Get-ChildItem -LiteralPath ([IO.Path]::GetTempPath()) -Directory -Filter 'delta-baseline-*' -ErrorAction SilentlyContinue)) {
  try {
    foreach ($d in @([IO.Directory]::GetDirectories($stale.FullName, '*', [IO.SearchOption]::AllDirectories))) { Set-Dacl $d 'D:P(A;OICI;FA;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)' }
    Set-Dacl $stale.FullName 'D:P(A;OICI;FA;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
    [IO.Directory]::Delete($stale.FullName, $true)
  } catch { }
}
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('delta-baseline-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($tmp)
try {
  $s = Get-CiRootBaselineSddl $OperatorSid $ControllerSid
  # today's node: the target CI root and its folders exist; its ACLs are the installed node's
  $root = Join-Path $tmp 'WhimwrenIndependentCI'
  [void][IO.Directory]::CreateDirectory($root)
  foreach ($rel in @('formal-spool', 'formal-spool\outgoing', 'formal-spool\incoming', 'secrets')) { [void][IO.Directory]::CreateDirectory((Join-Path $root $rel)) }
  Set-Dacl $root ((Get-DaclOnly ([string]$s['root'])) + $Own + '(A;;0x120080;;;' + $CompanionSid + ')')
  Set-Dacl (Join-Path $root 'formal-spool') ((Get-DaclOnly ([string]$s['spool'])) + $Own)
  $outgoing = ([string]$s['outgoing']).Replace('(A;OICI;0x1200a9;;;' + $OperatorSid + ')', '(A;OICI;0x1200a9;;;' + $CompanionSid + ')')
  $incoming = ([string]$s['incoming']).Replace('(A;OICI;0x1301bf;;;' + $OperatorSid + ')', '(A;OICI;0x1301bf;;;' + $CompanionSid + ')')
  Set-Dacl (Join-Path $root 'formal-spool\outgoing') ((Get-DaclOnly $outgoing) + $Own)
  Set-Dacl (Join-Path $root 'formal-spool\incoming') ((Get-DaclOnly $incoming) + $Own)
  Set-Dacl (Join-Path $root 'secrets') ('D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)' + $Own)
  $TargetCiRoot = $root
  $r = $null; $stopped = $null
  try { $r = Step-TargetRootBaseline } catch { $stopped = $_.Exception.Message }
  if ($null -eq $r) { $r = [ordered]@{ existed = $null; created = @(); readback = @(); missing = @(); codes = @() } }
  [ordered]@{ case = 'existed'; stopped = $stopped
    existed = $r.existed; created = @($r.created).Count; readback = @($r.readback).Count
    missing = @($r.missing); codes = @($r.codes); steps = @($Done); wrote = @($script:wrote | ForEach-Object { $_[0] })
    report = $(if (@($script:wrote).Count) { $script:wrote[0][1] } else { $null }) } | ConvertTo-Json -Depth 6 -Compress
  # the fixture's ACLs go back to a permissive one while this process still owns them (the launcher's SDDLs leave only SYSTEM and
  # Administrators in it)
  foreach ($p in @($root, (Join-Path $root 'formal-spool'), (Join-Path $root 'formal-spool\outgoing'), (Join-Path $root 'formal-spool\incoming'), (Join-Path $root 'secrets'))) {
    Set-Dacl $p 'D:P(A;OICI;FA;;;WD)(A;OICI;FA;;;WD)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
  }
  # a target CI root that does not exist yet: made with the same SDDLs, read back clean. Only an elevated process can make and remove
  # these directories (their DACL is SYSTEM and Administrators only, as on a node, where the launcher runs elevated).
  $script:wrote = @()
  $TargetCiRoot = Join-Path $tmp 'WhimwrenIndependentCI'
  $r2 = $null; $stopped2 = $null
  if ($elevated) { try { $r2 = Step-TargetRootBaseline } catch { $stopped2 = $_.Exception.Message } }
  if ($null -eq $r2) { $r2 = [ordered]@{ existed = $null; created = @(); readback = @(); missing = @(); codes = @() } }
  [ordered]@{ case = 'fresh'; elevated = $elevated; stopped = $stopped2
    existed = $r2.existed; created = @($r2.created).Count; readback = @($r2.readback).Count
    missing = @($r2.missing); codes = @($r2.codes); wrote = @($script:wrote | ForEach-Object { $_[0] })
    rootExists = [IO.Directory]::Exists($TargetCiRoot) } | ConvertTo-Json -Depth 6 -Compress
  # the refusal decision itself: a root this run created refuses a missing ACE, one that already existed does not
  [ordered]@{ case = 'decision'; elevated = $elevated
    newMissing = @(Get-CiRootBaselineCodes $false 'C:\X' @('ace'))
    existedMissing = @(Get-CiRootBaselineCodes $true 'C:\X' @('ace'))
    newClean = @(Get-CiRootBaselineCodes $false 'C:\X' @()) } | ConvertTo-Json -Depth 6 -Compress
} finally { try { if ([IO.Directory]::Exists($tmp)) { [IO.Directory]::Delete($tmp, $true) } } catch { } }
'''

    @classmethod
    def answers(cls):
        if not hasattr(cls, '_cache'):
            driver = cls.DRIVER.replace('__OPERATOR__', cls.OPERATOR).replace('__CONTROLLER__', cls.CONTROLLER).replace('__COMPANION__', cls.COMPANION)
            cls._cache = {a['case']: a for a in run_powershell(ps_prefix() + driver)}
        return cls._cache

    def test_an_existing_target_root_with_a_missing_ace_is_only_reported(self):
        a = self.answers()['existed']
        self.assertIsNone(a['stopped'], 'today\'s node is never stopped by the baseline step')
        self.assertEqual(a['existed'], True)
        self.assertEqual(a['created'], 0, 'nothing is created under a root that is already there')
        self.assertEqual(a['readback'], 5)
        self.assertEqual(a['codes'], [])
        self.assertIn('target-root-baseline', a['steps'])
        # the missing controller ACE on secrets (one) is in the report; the operator ACEs the companion account took over are not
        self.assertEqual(len(a['missing']), 1, a['missing'])
        self.assertIn('secrets', a['missing'][0])
        self.assertIn(self.CONTROLLER, a['missing'][0])
        self.assertFalse(any('formal-spool' in m for m in a['missing']), a['missing'])
        # and the report is on disk, with that code list empty
        self.assertIn('target-root-baseline-report.json', a['wrote'])
        self.assertEqual(a['report']['codes'], [])
        self.assertEqual(len(a['report']['missing']), 1)

    def test_a_new_target_root_is_created_with_the_host_sddl_and_read_back_clean(self):
        a = self.answers()['fresh']
        if not a['elevated']:
            self.skipTest('this process is not elevated: a target CI root is SYSTEM and Administrators only, as on a node where the launcher runs elevated')
        self.assertIsNone(a['stopped'], a['stopped'])
        self.assertEqual(a['existed'], False)
        self.assertEqual(a['created'], 5, 'root, formal-spool, outgoing, incoming, secrets')
        self.assertEqual(a['readback'], 5)
        self.assertEqual(a['missing'], [])
        self.assertEqual(a['codes'], [])
        self.assertEqual(a['rootExists'], True)

    def test_a_created_root_with_a_missing_ace_is_refused_an_existing_one_is_not(self):
        a = self.answers()['decision']
        self.assertEqual(a['newMissing'], ['TARGET_ROOT_BASELINE_ACL_UNCONFIRMED:C:\\X'])
        self.assertEqual(a['existedMissing'], [], 'an existing root is never refused for a baseline ACE')
        self.assertEqual(a['newClean'], [])


class TestExportRoleImageLinuxDirectories(unittest.TestCase):
    """delta1 r5 (review findings 1 and 4, case 3): the top-level root assignments of reinstall/tools/export-role-image.ps1 and the template's
    Set-FleetLinuxDirectories, extracted and run under Windows PowerShell. The tool exports for the node installed under the old CI root: its
    target root is that carry parent, so the out directory it makes under there is accepted (the parent check passes) while a directory under
    any other parent is refused with LINUX_OUT_DIRECTORY_NOT_UNDER_THE_CI_ROOT."""

    DRIVER = r'''
$tokens2 = $null; $errors2 = $null
$tast = [Management.Automation.Language.Parser]::ParseFile('__TOOL__', [ref]$tokens2, [ref]$errors2)
if ($errors2.Count) { throw ('TOOL_PARSE_ERRORS:' + $errors2[0].Message) }
$names = @('$CarryParent', '$ResidentRoot', '$InstalledRoot', '$InstalledCiRoot', '$TargetCiRoot', '$CiSweepParents', '$InstalledSpool', '$FleetFirstInstall')
$nodes = @($tast.EndBlock.Statements | Where-Object { $_ -is [Management.Automation.Language.AssignmentStatementAst] } | Where-Object { $names -ccontains $_.Left.Extent.Text })
if ($nodes.Count -ne $names.Count) { throw ('TOOL_ASSIGNMENTS_NOT_ALL:' + $nodes.Count) }
foreach ($n in $nodes) { . ([scriptblock]::Create($n.Extent.Text)) }
. ([scriptblock]::Create((& $fn 'Get-ProtectedDirAclRefusals').Extent.Text))
. ([scriptblock]::Create((& $fn 'Set-FleetLinuxDirectories').Extent.Text))
$real = [ordered]@{ target = $TargetCiRoot; carry = $CarryParent; installed = $InstalledRoot; resident = $ResidentRoot
  installedCi = $InstalledCiRoot; sweeps = @($CiSweepParents); spool = $InstalledSpool; first = [bool]$FleetFirstInstall }
$elevated = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
# the same relation, on directories this process can make: the tool's target CI root IS its carry parent
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('delta-out-' + [Guid]::NewGuid().ToString('N'))
$base = Join-Path $tmp 'WhimwrenIndependentCI'
[void][IO.Directory]::CreateDirectory($base)
$TargetCiRoot = $base; $InstalledCiRoot = $base; $CarryParent = $base
$FleetCompanionAccount = $false; $OwnerSid = $null
$FleetInDir = Join-Path $tmp 'in'; [void][IO.Directory]::CreateDirectory($FleetInDir)
$FleetOutDir = Join-Path $base ('reinstall-linux-out-' + [Guid]::NewGuid().ToString('N'))
$positive = 'PASSED'; $made = $false
try { Set-FleetLinuxDirectories; $made = [IO.Directory]::Exists($FleetOutDir) } catch { $positive = $_.Exception.Message }
$other = Join-Path $tmp 'OtherParent'; [void][IO.Directory]::CreateDirectory($other)
$FleetOutDir = Join-Path $other ('reinstall-linux-out-' + [Guid]::NewGuid().ToString('N'))
$negative = 'PASSED'
try { Set-FleetLinuxDirectories } catch { $negative = $_.Exception.Message }
$otherMade = [IO.Directory]::Exists($FleetOutDir)
try { [IO.Directory]::Delete($tmp, $true) } catch { }
[ordered]@{ elevated = $elevated; real = $real; positive = $positive; made = $made; negative = $negative; otherMade = $otherMade } | ConvertTo-Json -Depth 6 -Compress
'''

    @classmethod
    def answer(cls):
        if not hasattr(cls, '_cache'):
            driver = cls.DRIVER.replace('__TOOL__', TOOL_PATH.replace("'", "''"))   # the driver quotes it
            cls._cache = run_powershell(ps_prefix() + driver)[0]
        return cls._cache

    def test_the_tool_gives_the_template_functions_the_installed_root_as_target(self):
        a = self.answer()
        self.assertEqual(a['real']['target'], OLD_CI, 'the target CI root is the old CI root the node is installed under')
        self.assertEqual(a['real']['carry'], OLD_CI)
        self.assertEqual(a['real']['installedCi'], OLD_CI)
        self.assertEqual(a['real']['installed'], OLD_CI + '\\resident')
        self.assertEqual(a['real']['resident'], OLD_CI + '\\resident')
        self.assertEqual(a['real']['sweeps'], [OLD_CI])
        self.assertEqual(a['real']['spool'], OLD_CI + '\\formal-spool')
        self.assertEqual(a['real']['first'], False)
        self.assertEqual(a['real']['target'], a['real']['carry'], 'the target root the template compares is the carry parent the out directory is under')

    def test_the_out_directory_under_the_tools_carry_parent_is_accepted_and_another_parent_is_refused(self):
        a = self.answer()
        self.assertEqual(a['negative'].split(' ')[0], 'LINUX_OUT_DIRECTORY_NOT_UNDER_THE_CI_ROOT', a['negative'])
        self.assertEqual(a['otherMade'], False, 'nothing is made under a parent that is not the target CI root')
        for bad in ('LINUX_OUT_DIRECTORY_NOT_UNDER_THE_CI_ROOT', 'LINUX_OUT_DIRECTORY_EXISTS'):
            self.assertNotIn(bad, a['positive'], 'the out directory under the target CI root is never refused: ' + a['positive'])
        if not a['elevated']:
            self.skipTest('not elevated: the out directory is SYSTEM and Administrators only, so only the parent check ran here (%s)' % a['positive'])
        self.assertEqual(a['positive'], 'PASSED', a['positive'])
        self.assertEqual(a['made'], True)


if __name__ == '__main__':
    unittest.main()
