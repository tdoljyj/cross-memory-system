# B7-delta1 (task 489152fa): the installed root and the target root are two variables. Today the target root is still the old
# CI root, so every assertion here is about the code's shape (two names, both CI parents swept, both evidence prefixes taken, a
# second root refused) and not about the live value.
import hashlib
import os
import re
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
        self.assertRegex(TEMPLATE, r"(?m)^\$InstalledCiRoot = 'C:\\ProgramData\\CluedIndependentCI'")
        self.assertRegex(TEMPLATE, r"(?m)^\$TargetCiRoot = 'C:\\ProgramData\\CluedIndependentCI'")

    def test_template_installed_and_target_roots(self):
        self.assertRegex(TEMPLATE, r"(?m)^\$InstalledRoot = 'C:\\ProgramData\\CluedIndependentCI\\resident'")
        self.assertRegex(TEMPLATE, r"(?m)^\$TargetRoot = 'C:\\ProgramData\\CluedIndependentCI\\resident'")


class TestEvidencePattern(unittest.TestCase):
    def test_both_prefixes_taken_and_a_third_refused(self):
        pats = [p for p in quoted_patterns_containing(TEMPLATE, 'resident-uninstalled-') if '[0-9a-f]{12}' in p]
        self.assertTrue(pats, 'the kept-root evidence pattern is in the template')
        ok = None
        for p in pats:
            rx = re.compile(p)   # the PowerShell single-quoted text is a regular expression as it stands (\\ is one backslash)
            if rx.match('C:\\ProgramData\\CluedIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab'):
                ok = rx
        self.assertIsNotNone(ok, 'a pattern accepts the old prefix')
        self.assertTrue(ok.match('C:\\ProgramData\\WhimwrenIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab'))
        for bad in ('C:\\ProgramData\\OtherIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab',
                    'C:\\ProgramData\\CluedIndependentCI\\resident',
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
        self.assertNotIn(r"r'C:\\\\ProgramData\\\\CluedIndependentCI\\\\reinstall-linux-out-[0-9a-f]{32}'", GENERATE)

    def test_continue_install_parent_compare(self):
        self.assertRegex(CONTINUE_PS1, r'\$TargetCiRoot|C:\\\\ProgramData\\\\(?:Clued|Whimwren)IndependentCI')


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

    def test_generate_writes_both_root_pairs(self):
        # the template carries the four definitions; generate.py replaces each one when the plan names another root
        for name in ('InstalledRoot', 'TargetRoot', 'InstalledCiRoot', 'TargetCiRoot'):
            self.assertIn("('%s'" % name, GENERATE, name)
        for name in ('$InstalledRoot = ', '$TargetRoot = ', '$InstalledCiRoot = ', '$TargetCiRoot = '):
            self.assertIn(name, TEMPLATE, name)


class TestNewRootBaseline(unittest.TestCase):
    def test_template_builds_the_target_root_with_the_host_sddl(self):
        self.assertIn('Step-TargetRootBaseline', TEMPLATE)
        self.assertIn('Get-CiRootDirectories', TEMPLATE)

    def test_baseline_step_runs_before_staging(self):
        self.assertIn('$null = Step-TargetRootBaseline', TEMPLATE)
        self.assertIn('$Stage = Step-Stage $buffers $StageSddl', TEMPLATE)
        self.assertLess(TEMPLATE.find('$null = Step-TargetRootBaseline'), TEMPLATE.find('$Stage = Step-Stage $buffers $StageSddl'))


if __name__ == '__main__':
    unittest.main()
