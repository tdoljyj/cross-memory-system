"""The Linux runner slots (cbe653ca step 4; PLAN-cbe653ca-jit-runner-20261211 §2.2 Linux, §2.3, §2.5 items 2-3, §三 row 4;
PLAN-cbe653ca-s4-blockers-20261211 items 3, 4, 7, 8, 9): linux/bin/whimwren-runner-slots, sent by the Windows side on stdin to a fixed
loader (src/runner-slot.mjs LINUX_LOADER) that checks its sha256 and keeps it as <state>/tool-<sha256>, run as root in the slot's
distribution with its input on stdin, runs one JIT runner per job in a systemd-run transient unit as runner-<slot>, rootless dockerd
(Ubuntu's rootlesskit, the distribution's own dockerd) first.

Offline, any OS (nothing on a host is touched; every command goes through a recording fake):
  - the transient unit's properties (KillMode, ProtectSystem, ProtectHome, PrivateTmp, ReadWritePaths = the job root only);
  - the job user is refused when it is in the docker or sudo group, and is created in neither;
  - after the job the job root (with the home, the docker data-root and the npm upper layer in it) is gone, also when the unit failed;
  - the JIT config reaches the unit only through a root-only credential file (LoadCredential), never a command line argument,
    and only the runner's environment holds it (not rootless dockerd's);
  - the launch refuses what the Windows supervisor did not set; the old service: off -> nothing, on -> disabled, off again -> back;
  - the registry pull-through mirror (docker.io) on a fixed private address, in its own transient unit; the npm overlay;
  - the loader, the host packages (pinned .debs, dpkg -i when an executable is missing), the hook key and node inside the job root,
    the hook variables in the runner's .env, the subordinate ids.

Node-only (NodeProbe below; real systemd, rootless docker and root, on linux-01 with WHIMWREN_RUNNER_SLOTS_NODE_PROBE=1):
  job 1 leaves a `docker run -d` marker container and a `nohup sleep`, job 2 sees neither; /var/run/docker.sock is refused to the job.
"""
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
R = HERE.parent
REPO = R.parent.parent
TOOL = R / 'linux' / 'bin' / 'whimwren-runner-slots'


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


slots = load('whimwren_runner_slots', TOOL)
TOOL_SHA256 = hashlib.sha256(TOOL.read_bytes()).hexdigest()

SLOT = 'whimwren-ci-company-linux-01'
USER = 'runner-' + SLOT[len('whimwren-'):]   # runner-ci-company-linux-01: useradd's 32 leaves no room for the brand
PROBE_SLOT = 'whimwren-ci-probe-linux-99'   # the node probe's own: never a real slot's user, unit or runtime directory
JIT = 'eyJqaXQiOiJ0aGlzLWlzLXRoZS1zZWNyZXQtY29uZmlnIn0='
HOOKS = {'ACTIONS_RUNNER_HOOK_JOB_STARTED': '/opt/whimwren-runner-hook/whimwren-runner-job-started.sh', 'WHIMWREN_RUNNER_HOOK_ENFORCE': '1'}


def props(argv):
    """The --property=K=V (or -p K=V) settings of a systemd-run argv, before its '--'."""
    out, i = {}, 0
    head = argv[:argv.index('--')] if '--' in argv else argv
    while i < len(head):
        a = head[i]
        if a.startswith('--property='):
            k, v = a[len('--property='):].split('=', 1); out.setdefault(k, []).append(v)
        elif a in ('-p', '--property'):
            k, v = head[i + 1].split('=', 1); out.setdefault(k, []).append(v); i += 1
        i += 1
    return out


class FakeSystem:
    """Records every command; answers id, systemctl and the credential file as a node would."""

    def __init__(self, groups=('runner-x',), user_exists=True, unit_rc=0, active_after_stop='inactive', subuid='entry',
                 useradd_ranges=True, executables=None):
        self.calls, self.inputs = [], []
        self.groups = list(groups)
        self.user_exists = user_exists
        self.unit_rc = unit_rc
        self.active_after_stop = active_after_stop
        # subuid: 'entry' (the user has its range), 'none' (the files, no line of the user), 'missing' (no /etc/subuid, /etc/subgid)
        line = (USER + ':165536:65536\n') if subuid == 'entry' else 'other:100000:65536\n'
        self.files = {} if subuid == 'missing' else {'/etc/subuid': line, '/etc/subgid': line}
        self.useradd_ranges = useradd_ranges
        self.executables = set(getattr(slots, 'HOST_EXECUTABLES', ()) if executables is None else executables)
        self.texts = {}
        self.dpkg_files = None
        self.key_seen = None
        self.mounts = set()
        self.credential_seen = None
        self.units = {}
        self.cgroup = []

    def run(self, argv, input=None):
        self.calls.append(list(argv)); self.inputs.append(input)
        name = os.path.basename(argv[0])
        if name == 'id':
            return (0, ' '.join(self.groups) + '\n') if self.user_exists else (1, '')
        if name == 'useradd':
            # useradd(8): a new user gets a subordinate range in /etc/subuid and /etc/subgid when those files exist
            self.user_exists = True; self.groups = [argv[-1]]
            for f in self.files if self.useradd_ranges else ():
                self.files[f] += argv[-1] + ':200000:65536\n'
            return 0, ''
        if name == 'userdel':
            self.user_exists = False
            for f in self.files:
                self.files[f] = ''.join(l + '\n' for l in self.files[f].splitlines() if l.split(':')[0] != argv[-1])
            return 0, ''
        if name == 'install' and '/dev/null' in argv:
            self.files[argv[-1]] = ''; return 0, ''
        if name == 'dpkg':
            self.dpkg_files = [open(f, 'rb').read() for f in argv[2:]]
            self.executables |= set(getattr(slots, 'HOST_EXECUTABLES', ())); return 0, ''
        if name == 'mount':
            self.mounts.add(argv[-1]); return 0, ''
        if name == 'umount':
            self.mounts.discard(argv[-1]); return 0, ''
        if name == 'systemctl' and argv[1] == 'show':
            unit = argv[2]
            if unit in self.units: return 0, self.units[unit]
            if any(a.startswith('--value') for a in argv): return 0, self.active_after_stop + '\n'
            return 0, 'LoadState=not-found\nActiveState=inactive\n'
        return 0, ''

    def run_unit(self, argv, unit):
        self.calls.append(list(argv)); self.inputs.append(None)
        cred = props(argv)['LoadCredential'][0].split(':', 1)[1]
        with open(cred, encoding='utf-8') as f: self.credential_seen = json.load(f)
        self.credential_mode = os.stat(cred).st_mode & 0o777
        key = self.credential_seen['environment'].get('WHIMWREN_RUNNER_HOOK_APP_KEY_FILE')
        if key and os.path.exists(key):
            with open(key, 'rb') as f: self.key_seen = (key, f.read(), os.stat(key).st_mode & 0o777)
        return self.unit_rc

    def is_mount(self, path):
        return path in self.mounts

    def read_text(self, path):
        if path in ('/etc/subuid', '/etc/subgid'):
            if path not in self.files: raise FileNotFoundError(path)
            return self.files[path]
        if path in self.texts:
            return self.texts[path]
        raise FileNotFoundError(path)

    def exists(self, path):
        return path in self.executables

    def cgroup_commands(self, cgroup):
        return list(self.cgroup)


class Scratch(unittest.TestCase):
    def setUp(self):
        self.state = tempfile.mkdtemp(prefix='whimwren-slots-').replace('\\', '/')
        self.addCleanup(shutil.rmtree, self.state, True)
        self.body = slots.body_dir(self.state)
        os.makedirs(self.body + '/bin')
        with open(self.body + '/bin/Runner.Listener', 'w') as f: f.write('runner')
        with open(self.body + '/' + slots.BODY_COMPLETE, 'w') as f: f.write('ok')

    def spec(self, sequence=1, **over):
        lay = slots.job_layout(SLOT, sequence, self.state)
        env = dict(HOOKS, TEMP=lay['tmp'], TMP=lay['tmp'], RUNNER_TOOL_CACHE=lay['toolCache'], npm_config_cache=lay['npmCache'])
        env[slots.JIT_VARIABLE] = JIT
        s = {'contract': slots.LAUNCH_CONTRACT, 'slot': SLOT, 'sequence': sequence, 'body': self.body, 'environment': env}
        s.update(over)
        return s

    def launch(self, system, spec=None):
        return slots.launch(json.dumps(spec or self.spec()), system, state=self.state)


class TransientUnit(Scratch):
    def test_unit_properties_bound_the_job_to_its_own_cgroup_and_root(self):
        system = FakeSystem(groups=[USER])
        report = self.launch(system)
        self.assertTrue(report['ok'], report)
        lay = slots.job_layout(SLOT, 1, self.state)
        units = [c for c in system.calls if os.path.basename(c[0]) == 'systemd-run' and '--unit=' + lay['unit'] in c]
        self.assertEqual(len(units), 1)
        p = props(units[0])
        self.assertEqual(p['KillMode'], ['control-group'])
        self.assertEqual(p['ProtectSystem'], ['strict'])
        self.assertEqual(p['ProtectHome'], ['tmpfs'])
        self.assertEqual(p['PrivateTmp'], ['yes'])
        self.assertEqual(p['ReadWritePaths'], [lay['jobRoot']])
        self.assertNotIn('Delegate', p)
        self.assertNotIn('NoNewPrivileges', p)   # newuidmap/newgidmap are setuid: rootless docker needs them
        argv = units[0]
        self.assertIn('--uid=' + USER, argv)
        self.assertIn('--wait', argv)
        # the unit runs the copy the loader kept, by its own digest: no installed /opt path (the generation has none)
        self.assertEqual(argv[argv.index('--') + 1:], [slots.PYTHON, '-I', slots.STATE + '/tool-' + TOOL_SHA256, '--unit-main'])
        self.assertEqual(slots.tool_path(), slots.STATE + '/tool-' + TOOL_SHA256)
        self.assertFalse(any('/opt/whimwren-independent-ci' in a for a in argv))
        # home, docker data-root, npm upper layer and TEMP all inside the one writable path
        for key in ('home', 'docker', 'npmUpper', 'npmWork', 'npmCache', 'tmp', 'work', 'diag'):
            self.assertTrue(lay[key].startswith(lay['jobRoot'] + '/'), key)
        # the runtime dir (the sockets) is systemd's own for the unit, gone with it: under the job root a socket path would pass
        # the 108 bytes of a unix socket address
        self.assertEqual(p['RuntimeDirectory'], [lay['runtimeDirectory']])
        self.assertEqual(lay['run'], '/run/' + lay['runtimeDirectory'])
        self.assertLess(len(slots.job_layout(SLOT, 999999)['run'] + '/docker/containerd/containerd-debug.sock'), 108)

    def test_rootless_dockerd_starts_before_the_runner_with_its_data_root_in_the_job_root(self):
        lay = slots.job_layout(SLOT, 3, self.state)
        argv = slots.dockerd_argv(lay)
        # Ubuntu's rootlesskit (docker.io ships no dockerd-rootless.sh), its child this tool, which clears the parent's /run/docker
        # and execs the distribution's dockerd
        self.assertEqual(argv[:6], ['/usr/bin/rootlesskit', '--net=slirp4netns', '--copy-up=/etc', '--copy-up=/run', '--propagation=rslave',
                                    '--disable-host-loopback'])
        self.assertFalse(any('dockerd-rootless' in a for a in argv))
        child = argv.index('--rootless-child')
        self.assertEqual(argv[child - 3:child], [slots.PYTHON, '-I', slots.tool_path()])
        self.assertIn('--data-root=' + lay['docker'], argv[child:])
        self.assertIn('--state-dir=' + lay['run'] + '/rootlesskit', argv[:child])
        self.assertEqual(slots.ROOTLESS_CHILD_REMOVES, ('/run/docker', '/run/containerd', '/run/xtables.lock'))
        self.assertEqual(slots.DOCKERD, '/usr/bin/dockerd')
        denv = slots.dockerd_environment(lay)
        self.assertEqual(denv['XDG_RUNTIME_DIR'], lay['run'])
        self.assertEqual(denv['HOME'], lay['home'])
        self.assertNotIn(slots.JIT_VARIABLE, denv)
        renv = slots.runner_process_environment(lay, self.spec(3)['environment'])
        self.assertEqual(renv[slots.JIT_VARIABLE], JIT)
        self.assertEqual(renv['DOCKER_HOST'], 'unix://' + lay['run'] + '/docker.sock')
        self.assertEqual(slots.runner_argv(lay), [lay['jobRoot'] + '/bin/Runner.Listener', 'run'])
        # the job's dockerd pulls docker.io through the node's mirror on its fixed private address (198.18.0.0/15, a dummy link the
        # mirror's unit makes): the host loopback stays out of the job's reach (rootlesskit's --disable-host-loopback, its default)
        config = slots.rootless_daemon_config()
        self.assertEqual(config, {'registry-mirrors': ['http://198.18.0.1:5000'], 'insecure-registries': ['198.18.0.1:5000']})
        self.assertNotIn('10.0.2.2', json.dumps(config))
        self.assertNotIn('127.0.0.1', json.dumps(config))
        self.assertFalse(any('DISABLE_HOST_LOOPBACK' in k for k in denv), denv)
        self.assertNotIn('--disable-host-loopback=false', argv)


class JobUser(Scratch):
    def test_a_user_in_docker_or_sudo_is_refused_before_anything_runs(self):
        for group in ('docker', 'sudo'):
            system = FakeSystem(groups=[USER, group])
            report = self.launch(system)
            self.assertFalse(report['ok'])
            self.assertEqual(report['code'], 'RUNNER_SLOT_USER_PRIVILEGED')
            self.assertFalse([c for c in system.calls if os.path.basename(c[0]) == 'systemd-run'])
            self.assertFalse(os.path.exists(slots.job_layout(SLOT, 1, self.state)['jobRoot']))

    def test_a_missing_user_is_created_in_its_own_group_only(self):
        system = FakeSystem(user_exists=False)
        report = self.launch(system)
        self.assertTrue(report['ok'], report)
        add = [c for c in system.calls if os.path.basename(c[0]) == 'useradd']
        self.assertEqual(len(add), 1)
        self.assertEqual(add[0][-1], USER)
        self.assertNotIn('-G', add[0]); self.assertNotIn('--groups', add[0])
        self.assertIn('--user-group', add[0])

    def test_missing_subordinate_id_files_are_made_before_the_user_so_useradd_gives_it_a_range(self):
        system = FakeSystem(user_exists=False, subuid='missing')
        report = self.launch(system)
        self.assertTrue(report['ok'], report)
        names = [os.path.basename(c[0]) for c in system.calls]
        made = [c for c in system.calls if os.path.basename(c[0]) == 'install']
        self.assertEqual([c[-1] for c in made], ['/etc/subuid', '/etc/subgid'])
        for c in made:
            self.assertEqual(c, ['/usr/bin/install', '-m', '0644', '-o', 'root', '-g', 'root', '/dev/null', c[-1]])
        self.assertLess(max(i for i, n in enumerate(names) if n == 'install'), names.index('useradd'))

    def test_a_user_without_a_range_is_deleted_and_made_again_not_refused(self):
        system = FakeSystem(groups=[USER], subuid='none')
        report = self.launch(system)
        self.assertTrue(report['ok'], report)
        names = [os.path.basename(c[0]) for c in system.calls]
        self.assertIn(['/usr/sbin/userdel', USER], system.calls)
        self.assertLess(names.index('userdel'), names.index('useradd'))
        self.assertNotIn('install', names)

    def test_still_no_range_after_useradd_is_refused(self):
        report = self.launch(FakeSystem(groups=[USER], subuid='none', useradd_ranges=False))
        self.assertEqual(report['code'], 'RUNNER_SLOT_SUBUID_MISSING')

    def test_user_name_is_runner_slot(self):
        self.assertEqual(slots.slot_user(SLOT), USER)
        with self.assertRaises(slots.Refusal):
            slots.slot_user('whimwren-ci-company-win-01')


class Cleanup(Scratch):
    def test_job_root_home_and_npm_layer_are_deleted_after_the_job(self):
        system = FakeSystem(groups=[USER])
        lay = slots.job_layout(SLOT, 1, self.state)
        report = self.launch(system)
        self.assertTrue(report['ok'], report)
        self.assertTrue(report['rootRemoved'] and report['treeZero'])
        self.assertFalse(os.path.exists(lay['jobRoot']))
        self.assertFalse(system.mounts)
        stop = [c for c in system.calls if os.path.basename(c[0]) == 'systemctl' and c[1] == 'stop']
        self.assertEqual(stop, [['/usr/bin/systemctl', 'stop', lay['unit']]])
        # the body the job root was linked from stays
        self.assertTrue(os.path.exists(self.body + '/bin/Runner.Listener'))

    def test_a_failed_unit_is_cleaned_up_too(self):
        system = FakeSystem(groups=[USER], unit_rc=3)
        report = self.launch(system)
        self.assertFalse(report['ok'])
        self.assertEqual(report['exitCode'], 3)
        self.assertFalse(os.path.exists(slots.job_layout(SLOT, 1, self.state)['jobRoot']))

    def test_a_unit_still_running_after_stop_keeps_its_root_and_says_so(self):
        system = FakeSystem(groups=[USER], active_after_stop='deactivating')
        report = self.launch(system)
        self.assertFalse(report['ok'])
        self.assertEqual(report['code'], 'RUNNER_SLOT_TREE_NOT_ZERO')
        self.assertFalse(report['treeZero'])

    def test_a_stale_root_of_the_same_job_is_removed_first(self):
        lay = slots.job_layout(SLOT, 1, self.state)
        os.makedirs(lay['work'] + '/left-behind')
        system = FakeSystem(groups=[USER])
        self.assertTrue(self.launch(system)['ok'])
        self.assertFalse(os.path.exists(lay['jobRoot']))

    def test_npm_overlay_lower_is_shared_upper_in_the_job_root(self):
        system = FakeSystem(groups=[USER])
        self.launch(system)
        lay = slots.job_layout(SLOT, 1, self.state)
        mount = [c for c in system.calls if os.path.basename(c[0]) == 'mount'][0]
        self.assertEqual(mount[-1], lay['npmCache'])
        opts = mount[mount.index('-o') + 1]
        self.assertIn('lowerdir=' + self.state + '/cache/npm', opts)
        self.assertIn('upperdir=' + lay['npmUpper'], opts)
        self.assertIn('workdir=' + lay['npmWork'], opts)


class JitConfig(Scratch):
    def test_the_config_is_never_a_command_line_argument(self):
        system = FakeSystem(groups=[USER])
        self.assertTrue(self.launch(system)['ok'])
        for argv in system.calls:
            self.assertFalse(any(JIT in a for a in argv), argv)
        # it went through a root-only credential file the unit loads, gone after the start
        self.assertEqual(system.credential_seen['environment'][slots.JIT_VARIABLE], JIT)
        if os.name == 'posix':
            self.assertEqual(system.credential_mode, 0o600)
        self.assertFalse(os.path.exists(slots.job_layout(SLOT, 1, self.state)['credential']))

    def test_the_launch_refuses_what_the_supervisor_did_not_set(self):
        lay = slots.job_layout(SLOT, 1, self.state)
        bad = [
            self.spec(contract='x'),
            self.spec(slot='whimwren-ci-company-win-01'),
            self.spec(sequence=0),
            self.spec(body=self.state + '/elsewhere'),
            self.spec(environment=dict(self.spec()['environment'], LD_PRELOAD='/x.so')),
            self.spec(environment=dict(self.spec()['environment'], TEMP='/tmp')),
            self.spec(environment={k: v for k, v in self.spec()['environment'].items() if k != slots.JIT_VARIABLE}),
            dict(self.spec(), extra=1),
        ]
        for spec in bad:
            system = FakeSystem(groups=[USER])
            report = self.launch(system, spec)
            self.assertFalse(report['ok'], spec)
            self.assertRegex(report['code'], r'^RUNNER_SLOT_LAUNCH_[A-Z_]+$', spec)
            self.assertFalse(system.calls, spec)
        self.assertFalse(os.path.exists(lay['jobRoot']))

    def test_the_windows_side_hands_the_config_on_stdin_after_the_tool(self):
        node = shutil.which('node')
        if node is None:
            self.skipTest('node not available')
        script = ("import('" + (R / 'src' / 'runner-slot.mjs').as_uri() + "').then(async m => {"
                  "const seen = []; const p = m.linuxPorts({ root: 'C:\\\\r', slot: { name: '" + SLOT + "', distro: 'WhimwrenCI-Linux' }, "
                  "tool: Buffer.from('tool'), exec: async (exe, args, input, head) => { seen.push({ exe, args, input, head: head.toString('hex') }); return { ok: true }; } });"
                  "await p.launch({ contract: m.LAUNCH_CONTRACT, environment: { " + slots.JIT_VARIABLE + ": '" + JIT + "' } });"
                  "process.stdout.write(JSON.stringify(seen)); })")
        out = subprocess.run([node, '--input-type=module', '-e', script], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        seen = json.loads(out.stdout)
        self.assertEqual(len(seen), 1)
        self.assertTrue(seen[0]['exe'].lower().endswith('whimwrenrunnerslots.exe'))
        self.assertEqual(seen[0]['args'][2:6], ['--distribution', 'WhimwrenCI-Linux', '--user', 'root'])
        self.assertIn('--launch', seen[0]['args'])
        self.assertFalse(any(JIT in a for a in seen[0]['args']))
        self.assertEqual(seen[0]['input']['environment'][slots.JIT_VARIABLE], JIT)
        self.assertEqual(bytes.fromhex(seen[0]['head']), (4).to_bytes(8, 'big') + b'tool')


class Loader(unittest.TestCase):
    """The fixed loader the Windows side runs with `python3.12 -I -c`: the tool's bytes come first on stdin (an 8-byte big-endian
    length, then the bytes), their sha256 must be the digest in argv, kept as <state>/tool-<sha256> (root's, not writable), then run
    with the verb and the rest of stdin."""

    def setUp(self):
        text = (R / 'src' / 'runner-slot.mjs').read_text(encoding='utf-8')
        m = re.search(r'^export const LINUX_LOADER = `([^`]*)`;$', text, re.M)
        self.assertIsNotNone(m, 'LINUX_LOADER in src/runner-slot.mjs')
        self.loader = m.group(1)
        self.assertNotIn('"', self.loader); self.assertNotIn('\n', self.loader); self.assertNotIn('\\', self.loader)
        self.assertIn("'" + slots.STATE + "'", self.loader)
        self.state = tempfile.mkdtemp(prefix='whimwren-loader-').replace('\\', '/')
        self.addCleanup(slots.rmtree, self.state)   # the kept tool is read-only

    def run_loader(self, tool, digest, verb, rest=b''):
        code = self.loader.replace("'" + slots.STATE + "'", repr(self.state))
        frame = len(tool).to_bytes(8, 'big') + tool
        return subprocess.run([sys.executable, '-I', '-c', code, digest, verb, 'x'], input=frame + rest, capture_output=True)

    def test_a_digest_mismatch_is_refused_and_nothing_is_kept(self):
        tool = b'import sys\nprint("ran")\n'
        out = self.run_loader(tool, hashlib.sha256(b'other').hexdigest(), '--slots')
        self.assertNotEqual(out.returncode, 0)
        self.assertEqual(json.loads(out.stdout.decode().strip().splitlines()[-1])['code'], 'RUNNER_SLOT_TOOL_DIGEST')
        self.assertEqual(os.listdir(self.state), [])

    def test_a_short_stream_is_refused(self):
        tool = b'print(1)\n'
        code = self.loader.replace("'" + slots.STATE + "'", repr(self.state))
        out = subprocess.run([sys.executable, '-I', '-c', code, hashlib.sha256(tool).hexdigest(), '--slots'],
                             input=(100).to_bytes(8, 'big') + tool, capture_output=True)
        self.assertNotEqual(out.returncode, 0)
        self.assertEqual(os.listdir(self.state), [])

    def test_the_tool_is_kept_by_its_digest_and_runs_with_the_verb_and_the_rest_of_stdin(self):
        tool = b'import json, sys\nprint(json.dumps({"argv": sys.argv, "file": __file__, "stdin": sys.stdin.read()}))\n'
        digest = hashlib.sha256(tool).hexdigest()
        for _ in range(2):   # the second time the kept copy is the same bytes
            out = self.run_loader(tool, digest, '--launch', b'{"contract":"c"}')
            self.assertEqual(out.returncode, 0, out.stderr)
            seen = json.loads(out.stdout.decode().strip().splitlines()[-1])
            kept = self.state + '/tool-' + digest
            self.assertEqual(seen['argv'], [kept, '--launch', 'x'])
            self.assertEqual(seen['file'], kept)
            self.assertEqual(seen['stdin'], '{"contract":"c"}')
            with open(kept, 'rb') as f: self.assertEqual(f.read(), tool)
            if os.name == 'posix':
                self.assertEqual(os.stat(kept).st_mode & 0o777, 0o555)
        self.assertEqual(sorted(os.listdir(self.state)), ['tool-' + digest])

    def test_the_real_tool_knows_its_own_kept_path(self):
        # the unit's ExecStart (tool_path) is the loader's file name for these bytes
        self.assertEqual(slots.TOOL_SHA256, TOOL_SHA256)


class OldService(Scratch):
    SERVICE = slots.SERVICE_PREFIX + SLOT + '.service'

    def system(self, active='active', enabled='enabled', env=''):
        s = FakeSystem(groups=[USER])
        s.units[self.SERVICE] = (f'LoadState=loaded\nActiveState={active}\nUnitFileState={enabled}\nControlGroup=/system.slice/{self.SERVICE}\n'
                                 f'Environment={env}\nWorkingDirectory=/home/runner/actions-runner\n')
        return s

    def test_read_maps_systemd_to_the_supervisor_shape_with_hooks_only(self):
        env = 'ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/whimwren-runner-hook/whimwren-runner-job-started.sh HOME=/home/runner WHIMWREN_RUNNER_HOOK_ENFORCE=1'
        s = self.system(env=env)
        s.cgroup = ['Runner.Listener', 'Runner.Worker']
        a = slots.old_service(SLOT, s, self.state)
        self.assertEqual((a['ok'], a['slot'], a['service'], a['state'], a['startType'], a['busy'], a['disabledBySupervisor']),
                         (True, SLOT, self.SERVICE, 'running', 'auto', True, False))
        self.assertEqual(sorted(a['environment']), sorted(['ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/whimwren-runner-hook/whimwren-runner-job-started.sh',
                                                           'WHIMWREN_RUNNER_HOOK_ENFORCE=1']))

    def test_the_hook_variables_in_the_runners_env_file_are_read_too(self):
        # scripts/runner/README.md step 3 puts them in the runner directory's .env, not in a drop-in
        s = self.system(env='WHIMWREN_RUNNER_HOOK_ENFORCE=0')
        s.texts['/home/runner/actions-runner/.env'] = ('LANG=C.UTF-8\n'
                                                       'ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/whimwren-runner-hook/whimwren-runner-job-started.sh\n'
                                                       'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE=/opt/whimwren-runner-hook/app.pem\n'
                                                       'WHIMWREN_RUNNER_HOOK_ENFORCE=1\n'
                                                       'WHIMWREN_RUNNER_HOOK_NODE=/home/runner/actions-runner/externals/node20/bin/node\n')
        a = slots.old_service(SLOT, s, self.state)
        self.assertEqual(sorted(a['environment']), sorted([
            'ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/whimwren-runner-hook/whimwren-runner-job-started.sh',
            'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE=/opt/whimwren-runner-hook/app.pem',
            'WHIMWREN_RUNNER_HOOK_ENFORCE=1',
            'WHIMWREN_RUNNER_HOOK_NODE=/home/runner/actions-runner/externals/node20/bin/node']))

    def test_the_new_whimwren_hook_names_are_read_beside_the_old_ones(self):
        # Whimwren rename B4: a runner switched to the new names (or setting both) keeps its hook settings
        s = self.system(env='WHIMWREN_RUNNER_HOOK_APP_ID=4242 WHIMWREN_RUNNER_HOOK_APP_ID=4242')
        s.texts['/home/runner/actions-runner/.env'] = ('WHIMWREN_RUNNER_HOOK_APP_KEY_FILE=/opt/whimwren-runner-hook/app.pem\n'
                                                       'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE=/opt/whimwren-runner-hook/app.pem\n'
                                                       'WHIMWREN_RUNNER_HOOKX=1\n')
        a = slots.old_service(SLOT, s, self.state)
        self.assertEqual(sorted(a['environment']), sorted([
            'WHIMWREN_RUNNER_HOOK_APP_ID=4242', 'WHIMWREN_RUNNER_HOOK_APP_ID=4242',
            'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE=/opt/whimwren-runner-hook/app.pem',
            'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE=/opt/whimwren-runner-hook/app.pem']))

    def test_disable_then_restore_puts_the_old_service_back_as_it_was(self):
        s = self.system()
        a = slots.old_service_disable(json.dumps({'service': self.SERVICE}), s, self.state)
        self.assertTrue(a['ok'], a)
        self.assertIn(['/usr/bin/systemctl', 'disable', self.SERVICE], s.calls)
        self.assertIn(['/usr/bin/systemctl', 'stop', self.SERVICE], s.calls)
        s.units[self.SERVICE] = s.units[self.SERVICE].replace('ActiveState=active', 'ActiveState=inactive').replace('UnitFileState=enabled', 'UnitFileState=disabled')
        self.assertTrue(slots.old_service(SLOT, s, self.state)['disabledBySupervisor'])
        s.calls.clear()
        b = slots.old_service_restore(json.dumps({'service': self.SERVICE}), s, self.state)
        self.assertTrue(b['ok'], b)
        self.assertEqual([c for c in s.calls if c[1] != 'show'], [['/usr/bin/systemctl', 'enable', self.SERVICE], ['/usr/bin/systemctl', 'start', self.SERVICE]])
        self.assertFalse(slots.old_service(SLOT, s, self.state)['disabledBySupervisor'])

    def test_a_busy_old_service_is_disabled_but_not_stopped(self):
        s = self.system()
        s.cgroup = ['Runner.Listener', 'Runner.Worker']
        a = slots.old_service_disable(json.dumps({'service': self.SERVICE}), s, self.state)
        self.assertEqual((a['ok'], a['code']), (False, 'RUNNER_SLOT_OLD_SERVICE_BUSY'))
        self.assertNotIn(['/usr/bin/systemctl', 'stop', self.SERVICE], s.calls)

    def test_restore_refuses_a_service_this_tool_never_disabled(self):
        a = slots.old_service_restore(json.dumps({'service': self.SERVICE}), self.system(), self.state)
        self.assertEqual(a['code'], 'RUNNER_SLOT_NOT_DISABLED_BY_SUPERVISOR')

    def test_no_other_service_is_touched(self):
        s = self.system()
        for verb in (slots.old_service_disable, slots.old_service_restore):
            a = verb(json.dumps({'service': 'docker.service'}), s, self.state)
            self.assertFalse(a['ok'])
        self.assertFalse([c for c in s.calls if c[1] in ('disable', 'enable', 'start', 'stop')])

    def test_slots_are_the_old_linux_runner_services(self):
        s = FakeSystem()
        listing = (f'{slots.SERVICE_PREFIX}whimwren-ci-company-linux-01.service enabled enabled\n'
                   f'{slots.SERVICE_PREFIX}whimwren-ci-company-linux-02.service disabled enabled\n'
                   f'{slots.SERVICE_PREFIX}whimwren-ci-company-win-01.service enabled enabled\n')
        s.run = lambda argv, input=None: (0, listing)
        self.assertEqual(slots.list_slots(s)['slots'], ['whimwren-ci-company-linux-01', 'whimwren-ci-company-linux-02'])


class Hook(Scratch):
    """The old runner's hook reads its App key (640 root:runner) and runs its node from the runner directory under /home: neither is
    in the job's reach (its own group; ProtectHome=tmpfs). The launch copies the key into the job root and points the node there."""

    def setUp(self):
        super().setUp()
        self.key = self.state + '/app.pem'
        with open(self.key, 'wb') as f: f.write(b'-----BEGIN RSA PRIVATE KEY-----\nk\n-----END RSA PRIVATE KEY-----\n')
        os.chmod(self.key, 0o640)

    def hooked(self, **extra):
        spec = self.spec()
        spec['environment'].update({'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE': self.key,
                                    'WHIMWREN_RUNNER_HOOK_NODE': '/home/runner/actions-runner/externals/node20/bin/node'}, **extra)
        return spec

    def test_the_key_is_copied_into_the_job_root_for_the_job_user_only(self):
        system = FakeSystem(groups=[USER])
        report = self.launch(system, self.hooked())
        self.assertTrue(report['ok'], report)
        lay = slots.job_layout(SLOT, 1, self.state)
        env = system.credential_seen['environment']
        self.assertEqual(env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE'], lay['jobRoot'] + '/_hook/app.pem')
        # Whimwren rename B4: the new name too, so the hook (new name first) and the installed loader (old name only) agree
        self.assertEqual(env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE'], lay['jobRoot'] + '/_hook/app.pem')
        path, data, mode = system.key_seen
        with open(self.key, 'rb') as f: self.assertEqual(data, f.read())
        if os.name == 'posix':
            self.assertEqual(mode, 0o400)
        self.assertIn(['/usr/bin/chown', '--no-dereference', f'{USER}:{USER}', '--', lay['jobRoot'] + '/_hook', path], system.calls)
        # gone with the job root; the original stays
        self.assertFalse(os.path.exists(lay['jobRoot']))
        self.assertTrue(os.path.exists(self.key))

    def test_the_hook_node_is_the_job_roots_own(self):
        system = FakeSystem(groups=[USER])
        self.assertTrue(self.launch(system, self.hooked())['ok'])
        lay = slots.job_layout(SLOT, 1, self.state)
        node = system.credential_seen['environment']['WHIMWREN_RUNNER_HOOK_NODE']
        self.assertEqual(node, lay['jobRoot'] + '/externals/node20/bin/node')
        self.assertFalse(node.startswith('/home/runner/actions-runner/'))
        self.assertNotEqual(node, '/home/runner/actions-runner/externals/node20/bin/node')
        # Whimwren rename B4 (loader 1.3.0): the node goes to the job under both names too
        self.assertEqual(system.credential_seen['environment']['WHIMWREN_RUNNER_HOOK_NODE'], node)

    def test_the_hook_node_under_the_new_name_alone_or_first(self):
        own = '/home/runner/actions-runner/externals/node20/bin/node'
        for environment in ({'WHIMWREN_RUNNER_HOOK_NODE': own},
                            {'WHIMWREN_RUNNER_HOOK_NODE': own, 'WHIMWREN_RUNNER_HOOK_NODE': '/home/runner/elsewhere/node'},
                            {'WHIMWREN_RUNNER_HOOK_NODE': ' ', 'WHIMWREN_RUNNER_HOOK_NODE': own}):
            with self.subTest(environment=environment):
                self.setUp()
                system = FakeSystem(groups=[USER])
                spec = self.spec()
                spec['environment'].update(environment)
                self.assertTrue(self.launch(system, spec)['ok'])
                env = system.credential_seen['environment']
                expected = slots.job_layout(SLOT, 1, self.state)['jobRoot'] + '/externals/node20/bin/node'
                self.assertEqual((env['WHIMWREN_RUNNER_HOOK_NODE'], env['WHIMWREN_RUNNER_HOOK_NODE']), (expected, expected))

    # Whimwren rename B4: the App's id and key file are read under the new name first, the old name when the new is unset or blank,
    # and go to the job under both names (the installed loader reads only the old names).
    def launched_environment(self, environment):
        system = FakeSystem(groups=[USER])
        spec = self.spec()
        spec['environment'].update(environment)
        report = self.launch(system, spec)
        self.assertTrue(report['ok'], report)
        return system, system.credential_seen['environment'], slots.job_layout(SLOT, 1, self.state)['jobRoot'] + '/_hook/app.pem'

    def other_key(self):
        other = self.state + '/other.pem'
        with open(other, 'wb') as f: f.write(b'-----BEGIN RSA PRIVATE KEY-----\nold\n-----END RSA PRIVATE KEY-----\n')
        return other

    def test_the_old_names_alone_reach_the_job_under_both_names(self):
        system, env, copy = self.launched_environment({'WHIMWREN_RUNNER_HOOK_APP_ID': '4242', 'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE': self.key})
        self.assertEqual((env['WHIMWREN_RUNNER_HOOK_APP_ID'], env['WHIMWREN_RUNNER_HOOK_APP_ID']), ('4242', '4242'))
        self.assertEqual((env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE'], env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE']), (copy, copy))
        with open(self.key, 'rb') as f: self.assertEqual(system.key_seen[1], f.read())

    def test_the_new_names_alone_reach_the_job_under_both_names(self):
        system, env, copy = self.launched_environment({'WHIMWREN_RUNNER_HOOK_APP_ID': '4242', 'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE': self.key})
        self.assertEqual((env['WHIMWREN_RUNNER_HOOK_APP_ID'], env['WHIMWREN_RUNNER_HOOK_APP_ID']), ('4242', '4242'))
        self.assertEqual((env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE'], env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE']), (copy, copy))
        with open(self.key, 'rb') as f: self.assertEqual(system.key_seen[1], f.read())

    def test_the_new_names_win_over_the_old_ones(self):
        other = self.other_key()
        system, env, copy = self.launched_environment({'WHIMWREN_RUNNER_HOOK_APP_ID': '4242', 'WHIMWREN_RUNNER_HOOK_APP_ID': '1717',
                                                       'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE': self.key, 'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE': other})
        self.assertEqual((env['WHIMWREN_RUNNER_HOOK_APP_ID'], env['WHIMWREN_RUNNER_HOOK_APP_ID']), ('4242', '4242'))
        self.assertEqual((env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE'], env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE']), (copy, copy))
        with open(self.key, 'rb') as f: self.assertEqual(system.key_seen[1], f.read())

    def test_a_blank_new_name_falls_back_to_the_old_one(self):
        other = self.other_key()
        system, env, copy = self.launched_environment({'WHIMWREN_RUNNER_HOOK_APP_ID': ' ', 'WHIMWREN_RUNNER_HOOK_APP_ID': '1717',
                                                       'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE': '', 'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE': other})
        self.assertEqual((env['WHIMWREN_RUNNER_HOOK_APP_ID'], env['WHIMWREN_RUNNER_HOOK_APP_ID']), ('1717', '1717'))
        self.assertEqual((env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE'], env['WHIMWREN_RUNNER_HOOK_APP_KEY_FILE']), (copy, copy))
        with open(other, 'rb') as f: self.assertEqual(system.key_seen[1], f.read())

    def test_without_an_app_neither_name_is_added(self):
        system, env, copy = self.launched_environment({})
        for name in slots.HOOK_APP_ID + slots.HOOK_KEY:
            self.assertNotIn(name, env)

    def test_a_hook_path_the_job_cannot_reach_is_refused(self):
        lay = slots.job_layout(SLOT, 1, self.state)
        for extra in ({'WHIMWREN_RUNNER_HOOK_APP_KEY_FILE': self.state + '/no-such.pem'},
                      {'WHIMWREN_RUNNER_HOOK_NODE': '/home/runner/node'}):
            system = FakeSystem(groups=[USER])
            report = self.launch(system, self.hooked(**extra))
            self.assertFalse(report['ok'], extra)
            self.assertRegex(report['code'], r'^RUNNER_SLOT_HOOK_[A-Z_]+$')
            self.assertFalse([c for c in system.calls if '--unit=' + lay['unit'] in c])
            self.assertFalse(os.path.exists(lay['jobRoot']))


class Mirrors(Scratch):
    def test_one_pull_through_mirror_on_a_fixed_private_address_not_the_loopback(self):
        argv = slots.mirror_argv('/var/lib/whimwren-runner-slots')
        self.assertEqual(argv[:3], ['/usr/bin/docker', 'run', '--rm'])
        self.assertIn('REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io', argv)
        publish = argv[argv.index('--publish') + 1]
        self.assertEqual(publish, '198.18.0.1:5000:5000')
        self.assertFalse(any('127.0.0.1' in a for a in argv))
        self.assertFalse(any('ghcr' in a for a in argv))
        self.assertRegex(argv[-1], r'^registry:2\.[0-9.]+@sha256:[0-9a-f]{64}$')
        self.assertFalse(hasattr(slots, 'MIRRORS'))
        self.assertEqual(slots.mirror_link_argvs(), [
            ['/usr/sbin/ip', 'link', 'add', 'whimwren-mirror0', 'type', 'dummy'],
            ['/usr/sbin/ip', 'addr', 'replace', '198.18.0.1/32', 'dev', 'whimwren-mirror0'],
            ['/usr/sbin/ip', 'link', 'set', 'whimwren-mirror0', 'up']])

    def test_the_launch_starts_the_mirror_in_a_transient_unit_when_it_is_not_running(self):
        system = FakeSystem(groups=[USER])
        self.assertTrue(self.launch(system)['ok'])
        mirror = [c for c in system.calls if os.path.basename(c[0]) == 'systemd-run' and '--unit=whimwren-ci-registry-mirror.service' in c]
        self.assertEqual(len(mirror), 1)
        argv = mirror[0]
        p = props(argv)
        self.assertEqual(p['Requires'], ['docker.service']); self.assertEqual(p['After'], ['docker.service'])
        self.assertEqual(p['ExecStopPost'], ['/usr/sbin/ip link delete whimwren-mirror0'])
        self.assertNotIn('--wait', argv)
        self.assertEqual(argv[argv.index('--') + 1:], [slots.PYTHON, '-I', slots.tool_path(), '--mirror'])
        # running already: left alone
        system = FakeSystem(groups=[USER])
        system.units['whimwren-ci-registry-mirror.service'] = 'active\n'
        self.assertTrue(self.launch(system)['ok'])
        self.assertFalse([c for c in system.calls if '--unit=whimwren-ci-registry-mirror.service' in c])

    def test_no_installed_units(self):
        for unit in ('whimwren-ci-registry-mirror@.service', 'whimwren-runner-slots.service'):
            self.assertFalse((R / 'linux' / 'systemd' / unit).exists(), unit)
        self.assertFalse(hasattr(slots, 'SLOTS_SERVICE'))


class PrepareHost(unittest.TestCase):
    """The host packages rootless docker needs (uidmap, slirp4netns, rootlesskit and their libraries), installed into the slot's
    distribution by the tool from .debs the Windows side sends on stdin, each pinned by sha256 (the manifest's runner-host debs)."""

    def setUp(self):
        self.state = tempfile.mkdtemp(prefix='whimwren-host-').replace('\\', '/')
        self.addCleanup(shutil.rmtree, self.state, True)

    def frames(self, *items):
        return io.BytesIO(b''.join(len(b).to_bytes(8, 'big') + b for b in items))

    def test_all_there_nothing_installed(self):
        system = FakeSystem()
        a = slots.prepare_host(io.BytesIO(b''), system, self.state)
        self.assertTrue(a['ok'], a)
        self.assertFalse([c for c in system.calls if os.path.basename(c[0]) == 'dpkg'])

    def test_a_missing_newuidmap_asks_for_the_pinned_debs(self):
        system = FakeSystem(executables=[e for e in slots.HOST_EXECUTABLES if e != '/usr/bin/newuidmap'])
        a = slots.prepare_host(io.BytesIO(b''), system, self.state)
        self.assertEqual((a['ok'], a['code']), (False, 'RUNNER_SLOT_HOST_PACKAGES_MISSING'))
        self.assertEqual(a['debs'], [{'fileName': d['fileName'], 'sha256': d['sha256'], 'bytes': d['bytes']} for d in slots.RUNNER_HOST_DEBS])
        self.assertFalse([c for c in system.calls if os.path.basename(c[0]) == 'dpkg'])

    def test_the_sent_debs_are_checked_then_dpkg_installed_first(self):
        fake = [b'deb-' + d['package'].encode() for d in slots.RUNNER_HOST_DEBS]
        pins = [dict(d, sha256=hashlib.sha256(b).hexdigest(), bytes=len(b)) for d, b in zip(slots.RUNNER_HOST_DEBS, fake)]
        system = FakeSystem(executables=[e for e in slots.HOST_EXECUTABLES if e != '/usr/bin/newuidmap'])
        a = slots.prepare_host(self.frames(*fake), system, self.state, pins=pins)
        self.assertTrue(a['ok'], a)
        dpkg = [c for c in system.calls if os.path.basename(c[0]) == 'dpkg']
        self.assertEqual(len(dpkg), 1)
        self.assertEqual(dpkg[0][:2], ['/usr/bin/dpkg', '-i'])
        self.assertEqual(system.dpkg_files, fake)
        # a wrong file: nothing installed
        system = FakeSystem(executables=[])
        a = slots.prepare_host(self.frames(b'evil', *fake[1:]), system, self.state, pins=pins)
        self.assertEqual((a['ok'], a['code']), (False, 'RUNNER_SLOT_HOST_DEB_PIN'))
        self.assertFalse([c for c in system.calls if os.path.basename(c[0]) == 'dpkg'])

    def test_still_missing_after_dpkg_is_refused(self):
        fake = [b'x' + d['package'].encode() for d in slots.RUNNER_HOST_DEBS]
        pins = [dict(d, sha256=hashlib.sha256(b).hexdigest(), bytes=len(b)) for d, b in zip(slots.RUNNER_HOST_DEBS, fake)]
        system = FakeSystem(executables=[])
        system.run = lambda argv, input=None: (system.calls.append(list(argv)), (0, ''))[1]
        a = slots.prepare_host(self.frames(*fake), system, self.state, pins=pins)
        self.assertEqual((a['ok'], a['code']), (False, 'RUNNER_SLOT_HOST_PACKAGES_NOT_INSTALLED'))

    def test_the_executables_are_the_rootless_ones(self):
        self.assertEqual(slots.HOST_EXECUTABLES, ('/usr/bin/newuidmap', '/usr/bin/newgidmap', '/usr/bin/slirp4netns', '/usr/bin/rootlesskit'))


class Pins(unittest.TestCase):
    def test_runner_archive_pin_is_node_profiles_own(self):
        profiles = json.loads((REPO / 'scripts' / 'ci' / 'self-hosted' / 'node-profiles.json').read_text(encoding='utf-8'))
        pkg = profiles['runner_package']
        self.assertEqual(slots.RUNNER_ARCHIVE_SHA256, pkg['linux_x64_sha256'])
        self.assertEqual(slots.RUNNER_ARCHIVE, f"actions-runner-linux-x64-{pkg['version']}.tar.gz")

    def test_manifest_windows_runner_pin_is_node_profiles_own(self):
        profiles = json.loads((REPO / 'scripts' / 'ci' / 'self-hosted' / 'node-profiles.json').read_text(encoding='utf-8'))
        pkg = profiles['runner_package']
        m = json.loads((R / 'rollout' / 'fleet' / 'prereq-manifest.json').read_text(encoding='utf-8'))
        item = next(i for i in m['items'] if i['name'] == 'actions-runner')
        version = pkg['version']
        self.assertEqual(item['url'], 'https://github.com/actions/runner/releases/download/'
                         f'v{version}/actions-runner-win-x64-{version}.zip')
        self.assertEqual(item['sha256'], pkg['windows_x64_sha256'])

    def test_rootless_host_packages_are_the_manifests_runner_host_debs(self):
        # Ubuntu's rootlesskit at the same snapshot.ubuntu.com timestamp as every prerequisite .deb (docker-ce-rootless-extras is on
        # download.docker.com); installed into the slot's distribution by --prepare-host, not by first-host-prep (the resident's)
        m = json.loads((R / 'rollout' / 'fleet' / 'prereq-manifest.json').read_text(encoding='utf-8'))
        host = [d for d in m['debs'] if d.get('target') == 'runner-host']
        self.assertEqual(sorted(d['package'] for d in host), ['libslirp0', 'libsubid4', 'rootlesskit', 'slirp4netns', 'uidmap'])
        self.assertEqual([{k: d[k] for k in ('package', 'fileName', 'sha256', 'bytes')} for d in sorted(host, key=lambda d: d['package'])],
                         [{k: d[k] for k in ('package', 'fileName', 'sha256', 'bytes')} for d in slots.RUNNER_HOST_DEBS])
        rootlesskit = next(d for d in host if d['package'] == 'rootlesskit')
        self.assertTrue(rootlesskit['url'].startswith('https://snapshot.ubuntu.com/ubuntu/20261121T000000Z/pool/universe/r/rootlesskit/'))
        prep = (R / 'linux' / 'first-host-prep.sh').read_text(encoding='utf-8')
        for exe in ('/usr/bin/newuidmap', '/usr/bin/newgidmap', '/usr/bin/slirp4netns'):
            self.assertNotIn(exe, prep)


def _node_probe_ready():
    return (sys.platform.startswith('linux') and os.environ.get('WHIMWREN_RUNNER_SLOTS_NODE_PROBE') == '1' and hasattr(os, 'geteuid')
            and os.geteuid() == 0 and os.path.exists(slots.tool_path()) and open('/proc/1/comm').read().strip() == 'systemd')


@unittest.skipUnless(_node_probe_ready(), 'node only: root in WhimwrenCI-Linux with systemd, rootless docker and the loader-kept tool '
                     '(WHIMWREN_RUNNER_SLOTS_NODE_PROBE=1); the isolation probe workflow checks the same on linux-01')
class NodeProbe(unittest.TestCase):
    """Two jobs in a row through the real tool, with a stand-in runner body (no GitHub): job 1 leaves a detached container and a
    nohup sleep, job 2 sees neither; the job cannot reach the root docker socket."""

    def job(self, sequence, script):
        state = tempfile.mkdtemp(prefix='whimwren-slots-probe-', dir='/var/lib')
        body = slots.body_dir(state)
        os.makedirs(body + '/bin')
        with open(body + '/bin/Runner.Listener', 'w') as f:
            f.write('#!/bin/sh\n' + script + '\n')
        os.chmod(body + '/bin/Runner.Listener', 0o755)
        open(body + '/' + slots.BODY_COMPLETE, 'w').close()
        lay = slots.job_layout(PROBE_SLOT, sequence, state)
        env = dict(HOOKS, TEMP=lay['tmp'], TMP=lay['tmp'], RUNNER_TOOL_CACHE=lay['toolCache'], npm_config_cache=lay['npmCache'])
        env[slots.JIT_VARIABLE] = JIT
        spec = {'contract': slots.LAUNCH_CONTRACT, 'slot': PROBE_SLOT, 'sequence': sequence, 'body': body, 'environment': env}
        return slots.launch(json.dumps(spec), slots.System(), state=state), state

    def test_job_two_sees_nothing_of_job_one_and_no_root_docker(self):
        one, _ = self.job(1, 'docker run -d --name whimwren-probe-marker busybox sleep 3600 && (nohup sleep 3600 >/dev/null 2>&1 &) && exit 0')
        self.assertTrue(one['ok'] and one['treeZero'] and one['rootRemoved'], one)
        two, _ = self.job(2, 'docker ps -a --format "{{.Names}}" | grep -q whimwren-probe-marker && exit 10; '
                             'pgrep -u ' + slots.slot_user(PROBE_SLOT) + ' -x sleep && exit 11; '
                             'DOCKER_HOST=unix:///var/run/docker.sock docker ps && exit 12; exit 0')
        self.assertTrue(two['ok'], two)
        self.assertEqual(two['exitCode'], 0)


if __name__ == '__main__':
    unittest.main()
