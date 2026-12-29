"""Offline tests of the Linux privilege-boundary fixes of the independent PR-A review (MINOR-6, MINOR-7,
MINOR-8). Run on any OS: python -I -m unittest discover -s test -p "test_*.py" (from work/independent-ci-resident-v1).
Nothing on a host is touched; the installer is only sourced (its root-only main never runs)."""
import hashlib
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
R = HERE.parent
CI = R.parent / 'actions-hosted-migration' / 'independent-ci-v1'


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


tool = load('resident_linux_priv', R / 'linux' / 'bin' / 'whimwren-ci-resident-linux')
wsprep = load('prepare_workspaces_priv', CI / 'src' / 'resident-v2' / 'prepare-workspaces.py')
BATCH = '0123456789abcdef-0123456789ab'


def descriptor(**over):
    d = {'contract': 'whimwren.independent-ci.resident-batch-descriptor/3', 'batchId': BATCH, 'batchKey': BATCH[:16] + 'a' * 48,
         'repo': 'tdoljyj/cross-memory-system', 'pr': 884, 'headSha': '1' * 40, 'baseSha': '2' * 40, 'testSha': '1' * 40, 'attempt': 1,
         'ciSourceManifestSha256': 'e' * 64, 'sourceCommit': 'c' * 40, 'gitleaksTomlSha256': '9' * 64, 'createdAt': '2026-10-21T08:00:00.000Z'}
    d['linuxJobIds'] = [tool.job_id_v2(d, r) for r in tool.LINUX_ROLES]
    d.update(over)
    return d


class ArchiveDescriptor(unittest.TestCase):
    def test_job_ids_are_rederived_from_content_with_the_ws_prep_formula(self):
        d = descriptor()
        self.assertEqual(tool.LINUX_ROLES, wsprep.LINUX_ROLES)
        for r in tool.LINUX_ROLES:
            self.assertEqual(tool.job_id_v2(d, r), wsprep.job_id_v2(d, r))
        raw = json.dumps(d).encode()
        self.assertEqual(tool.descriptor_job_ids(raw, BATCH), d['linuxJobIds'])
        self.assertEqual(list(wsprep.validate_descriptor(d, BATCH).values()), d['linuxJobIds'])
        # job contract /3: the tested commit is in the id, and both tools agree on it; /2 and a missing S are refused
        other = descriptor(testSha='4' * 40)
        other['linuxJobIds'] = [tool.job_id_v2(other, r) for r in tool.LINUX_ROLES]
        self.assertNotEqual(other['linuxJobIds'], d['linuxJobIds'])
        self.assertEqual([tool.job_id_v2(other, r) for r in tool.LINUX_ROLES], [wsprep.job_id_v2(other, r) for r in tool.LINUX_ROLES])
        for bad in ({**d, 'contract': 'whimwren.independent-ci.resident-batch-descriptor/2'}, {k: v for k, v in d.items() if k != 'testSha'}):
            with self.assertRaises(tool.Refused):
                tool.descriptor_job_ids(json.dumps(bad).encode(), BATCH)

    def test_rename_transition_accepts_job_ids_under_either_job_contract_name(self):
        # Whimwren rename (B4, database contract names): a descriptor names no job contract; its ids are taken when all three are the
        # formula's under the old or under the new name. The default (what ws-prep hashes today) stays the old name.
        self.assertEqual(tool.JOB_CONTRACTS, ('whimwren.independent-ci.job/3', 'whimwren.independent-ci.job/3'))
        d = descriptor()
        self.assertEqual(d['linuxJobIds'], [tool.job_id_v2(d, r, 'whimwren.independent-ci.job/3') for r in tool.LINUX_ROLES])
        new = [tool.job_id_v2(d, r, 'whimwren.independent-ci.job/3') for r in tool.LINUX_ROLES]
        self.assertTrue(set(new).isdisjoint(d['linuxJobIds']))
        self.assertEqual(tool.descriptor_job_ids(json.dumps({**d, 'linuxJobIds': new}).encode(), BATCH), new)
        mixed = [new[0]] + d['linuxJobIds'][1:]
        with self.assertRaises(tool.Refused) as e:
            tool.descriptor_job_ids(json.dumps({**d, 'linuxJobIds': mixed}).encode(), BATCH)
        self.assertEqual(e.exception.code, 'EXACT_CONTENT_JOB_ID_REQUIRED')
        with self.assertRaises(tool.Refused):
            tool.job_id_v2(d, 'trivy', 'other.independent-ci.job/3')

    def test_chain_descriptor_4_is_archived_like_3(self):
        # ADR 0019: a batch of several PRs comes with descriptor /4; its job ids are /3's formula (S names the chain), and the archive
        # re-derives them from content exactly as for /3; the workspace preparation of the same Source takes it too.
        members = [{'pr': 884, 'headSha': '1' * 40}, {'pr': 885, 'headSha': '3' * 40}]
        d = descriptor(contract='whimwren.independent-ci.resident-batch-descriptor/4', testSha='4' * 40, testTree='5' * 40, members=members)
        d['linuxJobIds'] = [tool.job_id_v2(d, r) for r in tool.LINUX_ROLES]
        self.assertEqual(tool.DESCRIPTOR_CHAIN_CONTRACT, wsprep.DESCRIPTOR_CHAIN_CONTRACT)
        self.assertEqual(tool.descriptor_job_ids(json.dumps(d).encode(), BATCH), d['linuxJobIds'])
        self.assertEqual(list(wsprep.validate_descriptor(d, BATCH).values()), d['linuxJobIds'])
        for bad in ({**d, 'contract': 'whimwren.independent-ci.resident-batch-descriptor/5'}, {**d, 'linuxJobIds': d['linuxJobIds'][::-1]}):
            with self.assertRaises(tool.Refused):
                tool.descriptor_job_ids(json.dumps(bad).encode(), BATCH)

    def test_the_archive_reads_the_descriptor_from_the_outbox(self):
        # 3b review B1: the outbox path and the descriptor contract must never share a name; read through the real path.
        # The path is the one the Windows side writes (layout.mjs LINUX_DESCRIPTORS, review r2 n1).
        self.assertIsInstance(tool.DESCRIPTORS, str)
        # B7 delta 1s: layout.mjs derives the path from the root it is installed under; read the value, not the text.
        layout = CI / 'src' / 'resident-v2' / 'layout.mjs'
        value = subprocess.run(['node', '--input-type=module', '-e',
                                'const m = await import(process.argv[1]); process.stdout.write(m.LINUX_DESCRIPTORS);',
                                layout.as_uri()], capture_output=True, text=True, check=True).stdout
        self.assertEqual(value, tool.DESCRIPTORS)
        d = descriptor()
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as root:
            os.makedirs(os.path.join(root, BATCH))
            with open(os.path.join(root, BATCH, 'descriptor.json'), 'wb') as f:
                f.write(json.dumps(d).encode())
            saved = tool.DESCRIPTORS
            tool.DESCRIPTORS = root.replace('\\', '/')
            try:
                self.assertEqual(tool.descriptor_job_ids(tool.read_descriptor_bytes(BATCH), BATCH), d['linuxJobIds'])
            finally:
                tool.DESCRIPTORS = saved

    def test_a_list_that_disagrees_with_the_content_refuses_the_archive(self):
        # e.g. a descriptor naming another batch's (or an attacker-chosen) workspace ids
        bad = descriptor(linuxJobIds=['f' * 64] * 3)
        with self.assertRaises(tool.Refused) as e:
            tool.descriptor_job_ids(json.dumps(bad).encode(), BATCH)
        self.assertEqual(e.exception.code, 'EXACT_CONTENT_JOB_ID_REQUIRED')
        moved = descriptor(headSha='3' * 40)  # content changed, list kept
        moved['linuxJobIds'] = descriptor()['linuxJobIds']
        with self.assertRaises(tool.Refused):
            tool.descriptor_job_ids(json.dumps(moved).encode(), BATCH)
        for raw in [b'', b'not json', json.dumps(descriptor(batchId='f' * 16 + '-' + 'f' * 12)).encode(), json.dumps(descriptor(attempt=3)).encode(),
                    json.dumps(descriptor(contract='whimwren.independent-ci.resident-batch-descriptor/1')).encode()]:
            with self.assertRaises(tool.Refused):
                tool.descriptor_job_ids(raw, BATCH)

    def test_the_descriptor_is_read_through_one_no_follow_handle(self):
        text = (R / 'linux' / 'bin' / 'whimwren-ci-resident-linux').read_text(encoding='utf8')
        body = text[text.index('def read_descriptor_bytes'):text.index('def stat_regular')]
        self.assertIn("O_NOFOLLOW", body)
        self.assertIn('os.fstat(fd)', body)
        self.assertNotIn('descriptor(parsed', text, 'the archive never trusts linuxJobIds directly')


class Units(unittest.TestCase):
    def test_wsprep_and_archive_units_bound_capabilities_syscalls_and_namespaces(self):
        for name in ('whimwren-ci-wsprep@.service', 'whimwren-ci-archive@.service'):
            unit = (R / 'linux' / 'systemd' / name).read_text(encoding='utf8')
            caps = re.search(r'^CapabilityBoundingSet=(.+)$', unit, re.M).group(1).split()
            self.assertEqual(sorted(caps), ['CAP_CHOWN', 'CAP_DAC_OVERRIDE', 'CAP_DAC_READ_SEARCH', 'CAP_FOWNER'], name)
            self.assertIn('SystemCallFilter=@system-service', unit)
            self.assertRegex(unit, r'(?m)^SystemCallFilter=~.*@privileged.*@mount')
            self.assertRegex(unit, r'(?m)^RestrictNamespaces=yes$')
            self.assertRegex(unit, r'(?m)^NoNewPrivileges=yes$')

    def test_wsprep_reallows_exactly_chown_after_the_privileged_deny(self):
        # prepare-workspaces.py new_dir() chowns to root:root; @privileged contains @chown (host EPERM, 2026-10-21).
        unit = (R / 'linux' / 'systemd' / 'whimwren-ci-wsprep@.service').read_text(encoding='utf8')
        filters = re.findall(r'(?m)^SystemCallFilter=(.+)$', unit)
        self.assertEqual(filters, ['@system-service', '~@privileged @resources @mount @debug @module @reboot @swap @clock @cpu-emulation @obsolete @raw-io', '@chown'])

    def test_only_the_worker_may_write_the_trivy_cache_root_beside_the_state_root(self):
        # ProtectSystem=strict leaves only ReadWritePaths and StateDirectory writable. The trivy role takes prepare.lock and
        # stages and promotes its DB/checks generations under its cache root, a sibling of the state root: without it the
        # first resident trivy job ended EROFS before any container (2026-10-21, batch ed9dc331). The worker unit creates
        # that root itself (StateDirectory=, root:root 0700; test_trivy_cache_root.py), so it is never optional and no other
        # unit names it.
        for name, paths, state in (('whimwren-ci-worker@.service', ['/var/lib/whimwren-independent-ci'], ['whimwren-independent-ci-trivy-cache']),
                                   ('whimwren-ci-wsprep@.service', ['/var/lib/whimwren-independent-ci'], []),
                                   ('whimwren-ci-archive@.service', ['/var/lib/whimwren-independent-ci'], [])):
            unit = (R / 'linux' / 'systemd' / name).read_text(encoding='utf8')
            self.assertRegex(unit, r'(?m)^ProtectSystem=strict$', name)
            self.assertEqual(re.findall(r'(?m)^ReadWritePaths=(.+)$', unit), [' '.join(paths)], name)
            self.assertEqual(re.findall(r'(?m)^StateDirectory=(.+)$', unit), state, name)


class WsPrepCheckout(unittest.TestCase):
    def test_checkout_never_materialises_symlinks_and_modes_are_checked_first(self):
        self.assertIn('core.symlinks=false', wsprep.GIT_PREFIX)
        text = (CI / 'src' / 'resident-v2' / 'prepare-workspaces.py').read_text(encoding='utf8')
        ls = text.index("'ls-tree', '-r', '-z', '--full-tree', d['testSha']")
        checkout = text.index("'checkout', '--quiet', '--detach'")
        self.assertLess(ls, checkout, 'the tested tree modes are validated before the checkout')
        # job contract /3 (3b review m3): the candidate is checked out at S and its HEAD is checked against S, with H and T in the store
        self.assertIn("'checkout', '--quiet', '--detach', '--no-recurse-submodules', d['testSha']", text)
        self.assertIn("'rev-parse', '--verify', 'HEAD^{commit}']).strip() == d['testSha'], 'CANDIDATE_HEAD_CHANGED'", text)
        self.assertIn("for c in (d['headSha'], d['baseSha']):", text)
        self.assertNotIn("'checkout', '--quiet', '--detach', '--no-recurse-submodules', d['headSha']", text)
        with self.assertRaises(wsprep.Refused):
            wsprep.tree_modes_regular('120000 blob ' + 'a' * 40 + '\tlink\0')
        with self.assertRaises(wsprep.Refused):
            wsprep.tree_modes_regular('160000 commit ' + 'a' * 40 + '\tsub\0')


def find_bash():
    r"""A bash these tests can run scripts with. On Windows the first `bash` on PATH can be C:\Windows\System32\bash.exe,
    the WSL launcher: it runs /bin/bash of the default WSL distribution, which may have none (docker-desktop), so it is
    skipped; Git for Windows' bash is used instead, or none (the tests are then skipped, with the reason shown)."""
    if os.name != 'nt':
        return shutil.which('bash')
    system = os.path.normcase(os.path.normpath(os.environ.get('SystemRoot', r'C:\Windows')))
    for folder in os.environ.get('PATH', '').split(os.pathsep):
        norm = os.path.normcase(os.path.normpath(folder)) if folder else ''
        if not norm or norm.startswith(system + os.sep) or 'windowsapps' in norm:
            continue
        for name in ('bash.exe', 'bash'):
            if os.path.isfile(os.path.join(folder, name)):
                return os.path.join(folder, name)
    git = shutil.which('git')
    if git:
        for rel in (('..', '..', 'usr', 'bin', 'bash.exe'), ('..', 'bin', 'bash.exe')):
            cand = os.path.normpath(os.path.join(os.path.dirname(git), *rel))
            if os.path.isfile(cand):
                return cand
    return None


BASH = find_bash()


@unittest.skipIf(BASH is None, 'no usable bash (the WSL launcher in System32 is not one)')
class LinuxInstaller(unittest.TestCase):
    SCRIPT = R / 'linux' / 'install-resident-linux.sh'
    FILES = ['bin/whimwren-ci-resident-linux', 'manifest.json', 'systemd/whimwren-ci-worker@.service', 'systemd/whimwren-ci-wsprep@.service', 'systemd/whimwren-ci-archive@.service']

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.pkg = pathlib.Path(self.tmp.name) / 'pkg'
        for f in self.FILES:
            p = self.pkg / f
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text('content of ' + f)

    def tearDown(self):
        self.tmp.cleanup()

    def sourced(self, call):
        script = self.SCRIPT.as_posix()
        r = subprocess.run([BASH, '-c', f'source "$1"; {call}', 'x', script, self.pkg.as_posix()], capture_output=True, text=True, timeout=60)
        return r.returncode, r.stdout

    def test_the_plan_binds_the_script_bytes_and_every_package_file_including_the_manifest(self):
        code, plan = self.sourced('plan_text "$2"')
        self.assertEqual(code, 0)
        self.assertIn('install-script.sha256=' + hashlib.sha256(self.SCRIPT.read_bytes()).hexdigest(), plan)
        for f in self.FILES:
            # GNU coreutils prints "<sha>  <file>"; the MSYS build used offline marks binary mode "<sha> *<file>"
            self.assertRegex(plan, re.escape(hashlib.sha256(('content of ' + f).encode()).hexdigest()) + r' [ *]' + re.escape(f))
        (self.pkg / 'manifest.json').write_text('changed')
        _, again = self.sourced('plan_text "$2"')
        self.assertNotEqual(plan, again)

    def test_package_files_must_be_single_link_regular_files(self):
        self.assertEqual(self.sourced('package_files_ok "$2"')[0], 0)
        os.link(self.pkg / 'manifest.json', pathlib.Path(self.tmp.name) / 'second-link')
        self.assertNotEqual(self.sourced('package_files_ok "$2"')[0], 0)

    def test_apply_installs_from_the_staged_copy_and_never_re_executes_from_disk(self):
        text = self.SCRIPT.read_text(encoding='utf8')
        apply = text[text.index('    --apply)'):text.index('    --continue-after-boot)')]
        self.assertLess(apply.index('stage_copy'), apply.index('PLAN_CHANGED_SINCE_REVIEW'), 'plan computed from the staged copy')
        self.assertNotIn('$pkg/', apply.split('st=$(stage_copy')[1], 'nothing is read from the package after staging')
        self.assertNotIn('exec "$0"', text)
        self.assertIn('if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; exit $?; fi', text)
        r = subprocess.run([BASH, '-n', self.SCRIPT.as_posix()], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == '__main__':
    unittest.main()
