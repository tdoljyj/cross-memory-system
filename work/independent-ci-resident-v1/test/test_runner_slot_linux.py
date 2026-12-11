"""The Linux runner slots (cbe653ca step 4; PLAN-cbe653ca-jit-runner-20261211 §2.2 Linux, §2.3, §2.5 items 2-3, §三 row 4):
linux/bin/clued-runner-slots, run as root in CluedCI-Linux through `wsl.exe --user root` with its input on stdin, runs one JIT runner
per job in a systemd-run transient unit as runner-<slot>, rootless dockerd first.

Offline, any OS (nothing on a host is touched; every command goes through a recording fake):
  - the transient unit's properties (KillMode, ProtectSystem, ProtectHome, PrivateTmp, ReadWritePaths = the job root only);
  - the job user is refused when it is in the docker or sudo group, and is created in neither;
  - after the job the job root (with the home, the docker data-root and the npm upper layer in it) is gone, also when the unit failed;
  - the JIT config reaches the unit only through a root-only credential file (LoadCredential), never a command line argument,
    and only the runner's environment holds it (not rootless dockerd's);
  - the launch refuses what the Windows supervisor did not set; the old service: off -> nothing, on -> disabled, off again -> back;
  - the registry pull-through mirrors (docker.io, ghcr.io) and the npm overlay.

Node-only (NodeProbe below; real systemd, rootless docker and root, on linux-01 with CLUED_RUNNER_SLOTS_NODE_PROBE=1):
  job 1 leaves a `docker run -d` marker container and a `nohup sleep`, job 2 sees neither; /var/run/docker.sock is refused to the job.
"""
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
R = HERE.parent
REPO = R.parent.parent
TOOL = R / 'linux' / 'bin' / 'clued-runner-slots'


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


slots = load('clued_runner_slots', TOOL)

SLOT = 'clued-ci-company-linux-01'
USER = 'runner-' + SLOT
PROBE_SLOT = 'clued-ci-probe-linux-99'   # the node probe's own: never a real slot's user, unit or runtime directory
JIT = 'eyJqaXQiOiJ0aGlzLWlzLXRoZS1zZWNyZXQtY29uZmlnIn0='
HOOKS = {'ACTIONS_RUNNER_HOOK_JOB_STARTED': '/opt/clued-runner-hook/clued-runner-job-started.sh', 'CLUED_RUNNER_HOOK_ENFORCE': '1'}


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

    def __init__(self, groups=('runner-x',), user_exists=True, unit_rc=0, active_after_stop='inactive', subuid=True):
        self.calls, self.inputs = [], []
        self.groups = list(groups)
        self.user_exists = user_exists
        self.unit_rc = unit_rc
        self.active_after_stop = active_after_stop
        self.subuid = subuid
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
            self.user_exists = True; self.groups = [argv[-1]]; return 0, ''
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
        return self.unit_rc

    def is_mount(self, path):
        return path in self.mounts

    def read_text(self, path):
        if path in ('/etc/subuid', '/etc/subgid'):
            return (USER + ':165536:65536\n') if self.subuid else 'other:100000:65536\n'
        raise FileNotFoundError(path)

    def cgroup_commands(self, cgroup):
        return list(self.cgroup)


class Scratch(unittest.TestCase):
    def setUp(self):
        self.state = tempfile.mkdtemp(prefix='clued-slots-').replace('\\', '/')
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
        units = [c for c in system.calls if os.path.basename(c[0]) == 'systemd-run']
        self.assertEqual(len(units), 1)
        p = props(units[0])
        lay = slots.job_layout(SLOT, 1, self.state)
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
        self.assertEqual(argv[argv.index('--') + 1:], [slots.PYTHON, '-I', slots.TOOL, '--unit-main'])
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
        self.assertEqual(argv[0], '/usr/bin/dockerd-rootless.sh')
        self.assertIn('--data-root=' + lay['docker'], argv)
        denv = slots.dockerd_environment(lay)
        self.assertEqual(denv['XDG_RUNTIME_DIR'], lay['run'])
        self.assertEqual(denv['HOME'], lay['home'])
        self.assertNotIn(slots.JIT_VARIABLE, denv)
        renv = slots.runner_process_environment(lay, self.spec(3)['environment'])
        self.assertEqual(renv[slots.JIT_VARIABLE], JIT)
        self.assertEqual(renv['DOCKER_HOST'], 'unix://' + lay['run'] + '/docker.sock')
        self.assertEqual(slots.runner_argv(lay), [lay['jobRoot'] + '/bin/Runner.Listener', 'run'])
        # the job's dockerd pulls docker.io through the node's mirror (the host loopback as slirp4netns shows it)
        self.assertEqual(slots.rootless_daemon_config()['registry-mirrors'], ['http://10.0.2.2:5000'])
        self.assertEqual(denv['DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK'], 'false')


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

    def test_without_subordinate_ids_rootless_docker_cannot_start_refused(self):
        report = self.launch(FakeSystem(groups=[USER], subuid=False))
        self.assertEqual(report['code'], 'RUNNER_SLOT_SUBUID_MISSING')

    def test_user_name_is_runner_slot(self):
        self.assertEqual(slots.slot_user(SLOT), USER)
        with self.assertRaises(slots.Refusal):
            slots.slot_user('clued-ci-company-win-01')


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
            self.spec(slot='clued-ci-company-win-01'),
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

    def test_the_windows_side_hands_the_config_on_stdin(self):
        node = shutil.which('node')
        if node is None:
            self.skipTest('node not available')
        script = ("import('" + (R / 'src' / 'runner-slot.mjs').as_uri() + "').then(async m => {"
                  "const seen = []; const p = m.linuxPorts({ root: 'C:\\\\r', slot: '" + SLOT + "', exec: async (exe, args, input) => { seen.push({ exe, args, input }); return { ok: true }; } });"
                  "await p.launch({ contract: m.LAUNCH_CONTRACT, environment: { " + slots.JIT_VARIABLE + ": '" + JIT + "' } });"
                  "process.stdout.write(JSON.stringify(seen)); })")
        out = subprocess.run([node, '--input-type=module', '-e', script], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        seen = json.loads(out.stdout)
        self.assertEqual(len(seen), 1)
        self.assertTrue(seen[0]['exe'].lower().endswith('wsl.exe'))
        self.assertEqual(seen[0]['args'][:4], ['--distribution', 'CluedCI-Linux', '--user', 'root'])
        self.assertIn('--launch', seen[0]['args'])
        self.assertFalse(any(JIT in a for a in seen[0]['args']))
        self.assertEqual(seen[0]['input']['environment'][slots.JIT_VARIABLE], JIT)


class OldService(Scratch):
    SERVICE = slots.SERVICE_PREFIX + SLOT + '.service'

    def system(self, active='active', enabled='enabled', env=''):
        s = FakeSystem(groups=[USER])
        s.units[self.SERVICE] = (f'LoadState=loaded\nActiveState={active}\nUnitFileState={enabled}\nControlGroup=/system.slice/{self.SERVICE}\n'
                                 f'Environment={env}\nWorkingDirectory=/home/runner/actions-runner\n')
        return s

    def test_read_maps_systemd_to_the_supervisor_shape_with_hooks_only(self):
        env = 'ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/clued-runner-hook/clued-runner-job-started.sh HOME=/home/runner CLUED_RUNNER_HOOK_ENFORCE=1'
        s = self.system(env=env)
        s.cgroup = ['Runner.Listener', 'Runner.Worker']
        a = slots.old_service(SLOT, s, self.state)
        self.assertEqual((a['ok'], a['slot'], a['service'], a['state'], a['startType'], a['busy'], a['disabledBySupervisor']),
                         (True, SLOT, self.SERVICE, 'running', 'auto', True, False))
        self.assertEqual(sorted(a['environment']), sorted(['ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/clued-runner-hook/clued-runner-job-started.sh',
                                                           'CLUED_RUNNER_HOOK_ENFORCE=1']))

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
        listing = (f'{slots.SERVICE_PREFIX}clued-ci-company-linux-01.service enabled enabled\n'
                   f'{slots.SERVICE_PREFIX}clued-ci-company-linux-02.service disabled enabled\n'
                   f'{slots.SERVICE_PREFIX}clued-ci-company-win-01.service enabled enabled\n')
        s.run = lambda argv, input=None: (0, listing)
        self.assertEqual(slots.list_slots(s)['slots'], ['clued-ci-company-linux-01', 'clued-ci-company-linux-02'])


class Mirrors(unittest.TestCase):
    def test_two_pull_through_mirrors_on_loopback_run_by_root_docker(self):
        for name, remote, port in (('docker.io', 'https://registry-1.docker.io', '5000'), ('ghcr.io', 'https://ghcr.io', '5001')):
            argv = slots.mirror_argv(name, '/var/lib/clued-runner-slots')
            self.assertEqual(argv[:3], ['/usr/bin/docker', 'run', '--rm'])
            self.assertIn('REGISTRY_PROXY_REMOTEURL=' + remote, argv)
            self.assertIn('127.0.0.1:' + port + ':5000', argv)
            self.assertRegex(argv[-1], r'^registry:2\.[0-9.]+@sha256:[0-9a-f]{64}$')
        with self.assertRaises(slots.Refusal):
            slots.mirror_argv('quay.io', '/var/lib/clued-runner-slots')

    def test_units_are_in_the_package_tree(self):
        unit = (R / 'linux' / 'systemd' / 'clued-ci-registry-mirror@.service').read_text(encoding='utf-8')
        self.assertIn('--mirror %i', unit)
        self.assertIn('Requires=docker.service', unit)
        main = (R / 'linux' / 'systemd' / 'clued-runner-slots.service').read_text(encoding='utf-8')
        self.assertIn('clued-ci-registry-mirror@docker.io.service', main)
        self.assertIn('clued-ci-registry-mirror@ghcr.io.service', main)


class Pins(unittest.TestCase):
    def test_runner_archive_pin_is_node_profiles_own(self):
        profiles = json.loads((REPO / 'scripts' / 'ci' / 'self-hosted' / 'node-profiles.json').read_text(encoding='utf-8'))
        pkg = profiles['runner_package']
        self.assertEqual(slots.RUNNER_ARCHIVE_SHA256, pkg['linux_x64_sha256'])
        self.assertEqual(slots.RUNNER_ARCHIVE, f"actions-runner-linux-x64-{pkg['version']}.tar.gz")

    def test_rootless_host_packages_are_pinned_debs(self):
        # docker-ce-rootless-extras (dockerd-rootless.sh, rootlesskit) is not among them: its file is on download.docker.com and the
        # prerequisite rule (rollout/fleet/candidate-preflight.mjs) pins every .deb to one snapshot.ubuntu.com timestamp
        m = json.loads((R / 'rollout' / 'fleet' / 'prereq-manifest.json').read_text(encoding='utf-8'))
        have = {d['package'] for d in m['debs']}
        for p in ('uidmap', 'libsubid4', 'slirp4netns', 'libslirp0'):
            self.assertIn(p, have)
        prep = (R / 'linux' / 'first-host-prep.sh').read_text(encoding='utf-8')
        for exe in ('/usr/bin/newuidmap', '/usr/bin/newgidmap', '/usr/bin/slirp4netns'):
            self.assertIn(exe, prep)


def _node_probe_ready():
    return (sys.platform.startswith('linux') and os.environ.get('CLUED_RUNNER_SLOTS_NODE_PROBE') == '1' and hasattr(os, 'geteuid')
            and os.geteuid() == 0 and os.path.exists(slots.TOOL) and open('/proc/1/comm').read().strip() == 'systemd')


@unittest.skipUnless(_node_probe_ready(), 'node only: root in CluedCI-Linux with systemd, rootless docker and the installed tool '
                     '(CLUED_RUNNER_SLOTS_NODE_PROBE=1); the isolation probe workflow checks the same on linux-01')
class NodeProbe(unittest.TestCase):
    """Two jobs in a row through the real tool, with a stand-in runner body (no GitHub): job 1 leaves a detached container and a
    nohup sleep, job 2 sees neither; the job cannot reach the root docker socket."""

    def job(self, sequence, script):
        state = tempfile.mkdtemp(prefix='clued-slots-probe-', dir='/var/lib')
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
        one, _ = self.job(1, 'docker run -d --name clued-probe-marker busybox sleep 3600 && (nohup sleep 3600 >/dev/null 2>&1 &) && exit 0')
        self.assertTrue(one['ok'] and one['treeZero'] and one['rootRemoved'], one)
        two, _ = self.job(2, 'docker ps -a --format "{{.Names}}" | grep -q clued-probe-marker && exit 10; '
                             'pgrep -u ' + slots.slot_user(PROBE_SLOT) + ' -x sleep && exit 11; '
                             'DOCKER_HOST=unix:///var/run/docker.sock docker ps && exit 12; exit 0')
        self.assertTrue(two['ok'], two)
        self.assertEqual(two['exitCode'], 0)


if __name__ == '__main__':
    unittest.main()
