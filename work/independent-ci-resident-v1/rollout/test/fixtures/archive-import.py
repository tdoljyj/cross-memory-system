"""在 Windows 的临时目录重放首装、文件级交接和注册程序的导入后命令。"""
import ast
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
from unittest.mock import patch


def find_git_bash(git_core, program_files):
    git_roots = [Path(git_core).parents[2]]
    if program_files:
        git_roots.append(Path(program_files) / 'Git')
    # 只检查 Git 安装目录，避开 PATH 上可能出现的 System32 WSL 启动器。
    candidates = [root / name for root in git_roots for name in ('usr/bin/bash.exe', 'bin/bash.exe')]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    checked = ', '.join(map(str, candidates))
    raise FileNotFoundError(f'归档导入夹具找不到 Git for Windows 的 bash.exe，已检查 {checked}')


if sys.argv[1:2] == ['--find-git-bash']:
    print(find_git_bash(*sys.argv[2:]))
    sys.exit(0)


resident = Path(__file__).resolve().parents[3]
work, package, windows = map(Path, sys.argv[1:4])
command = json.loads(sys.argv[4])
loader = importlib.machinery.SourceFileLoader('upgrade_linux', str(resident / 'linux/bin/whimwren-ci-upgrade-linux'))
tool = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(tool)
host = type('FixtureHost', (), {'as_root': False, 'now': lambda self: '2026-11-01T08:00:00Z'})()
win = json.loads((windows / 'upgrade/current.json').read_bytes())
source = tool.paths(str(work / 'operator'))
target = tool.paths(str(work / 'companion'))
commit = 'a' * 40


def write(path, data):
    file = Path(path)
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_bytes(data)


def complete_linux_b():
    # 执行生成器用于舰队首装的 B 收尾片段。所有 Linux 路径都指向临时目录。
    tree = ast.parse((resident / 'reinstall/linux/first-install.py').read_text(encoding='utf-8'))
    form, = (a.value for n in tree.body if isinstance(n, ast.If) and isinstance(n.test, ast.Name) and n.test.id == 'FLEET'
             for a in n.body if isinstance(a, ast.Assign) and isinstance(a.targets[0], ast.Name) and a.targets[0].id == 'FORM')
    tail = next(ast.literal_eval(v) for k, v in zip(form.keys, form.values) if k.value == 'B_DONE')
    tail = tail.replace('/var/lib/whimwren-independent-ci/resident/upgrade/o1.json', '"$SOURCE/var/lib/whimwren-independent-ci/resident/upgrade/o1.json"')
    tail = tail.replace('/etc/whimwren-independent-ci/formal-source-manifest-v2.json', '"$SOURCE/etc/whimwren-independent-ci/formal-source-manifest-v2.json"')
    base = Path(source['prefix']) / 'root' / ('whimwren-ci-first-install-' + commit[:8])
    base.mkdir(parents=True)
    git_core = subprocess.check_output(['git', '--exec-path'], text=True).strip()
    bash = find_git_bash(git_core, os.environ.get('ProgramFiles'))
    env = {**os.environ, 'PATH': str(bash.parent) + os.pathsep + os.environ['PATH'], 'SOURCE': Path(source['prefix']).as_posix(),
           'BASE': base.as_posix(), 'T': work.as_posix(), 'O': work.as_posix(), 'VF': 'fixture', 'PKG_SHA': win['packageManifestSha256']}
    subprocess.run([str(bash), '--noprofile', '--norc', '-c', 'set -eu\ndate() { echo 20261101T080000Z; }\n' + tail],
                   env=env, check=True, stdout=subprocess.DEVNULL)


write(source['source'] + '/.git/HEAD', (commit + '\n').encode())
write(source['manifest'], (package / 'record/source-manifest.json').read_bytes())
write(source['resident'] + '/manifest.json', (package / 'linux/manifest.json').read_bytes())
write(source['prefix'] + '/opt/x', (package / 'linux/bin/whimwren-ci-resident-linux').read_bytes())
for unit in tool.UNITS:
    write(source['units'] + '/' + unit, unit.encode())
for role in tool.ROLES:
    for suffix in ('.json', '.qualification.json'):
        write(source['roles'] + '/' + role + suffix, b'{}\n')
pins = []
for name in (tool.TOOL_NAME, tool.SIGNER_NAME):
    path = source['upgrade'] + '/bin/' + name
    write(path, (package / 'linux/upgrade-v2/bin' / name).read_bytes())
    pins.append({'installedPath': tool.PRODUCTION['upgrade'] + '/bin/' + name, 'sha256': tool.sha_file(path)})
write(source['upgrade'] + '/manifest.json', tool.canonical_bytes({'contract': tool.UPGRADE_TOOL_MANIFEST_CONTRACT, 'files': pins}))

# Windows 本机可以观测复制产生的新 inode。两个 ext4 文件系统的 fsid 由夹具提供。
with patch.object(tool, 'fs_id', return_value='1111'):
    tool.adopt(source, host, 1, win['packageManifestSha256'])
    assert tool.version_facts(source, host)['liveMatchesCurrent'] is True
    complete_linux_b()
shutil.copytree(source['prefix'], target['prefix'])
with patch.object(tool, 'fs_id', return_value='2222'):
    before = tool.version_facts(target, host)
    assert before['pinsOk'] and before['liveMatchesCurrent'] is False
    if command != ['--distribution', 'WhimwrenResident-Linux', '--exec', '/bin/true']:
        args = ['--distribution', 'WhimwrenResident-Linux', '--user', 'root', '--exec', '/usr/bin/python3.12', '-I', '-B']
        assert command[:-1] == args, command
        rel = Path(command[-1]).relative_to('/opt/whimwren-independent-ci/source-v2/work/independent-ci-resident-v1')
        finish = runpy.run_path(str(resident / rel))['finish_import']
        def refused(windows_current):
            record = Path(tool.ordinal_record_path(target, 1))
            saved = record.read_bytes()
            try:
                finish(tool, target, host, windows_current)
            except (ValueError, tool.Refused):
                assert record.read_bytes() == saved
            else:
                raise AssertionError('不应登记此目标')

        refused({**win, 'packageManifestSha256': 'f' * 64})
        refused({**win, 'upgradeOrdinal': 2})
        unit = Path(target['units']) / tool.UNITS[0]
        contents = unit.read_bytes()
        unit.write_bytes(b'changed')
        refused(win)
        unit.write_bytes(contents)
        staged = Path(target['opt']) / ('.next-' + 'a' * 36)
        staged.mkdir()
        refused(win)
        staged.rmdir()
        finish(tool, target, host, win)
        published = Path(tool.ordinal_record_path(target, 1)).read_bytes()
        finish(tool, target, host, win)
        assert Path(tool.ordinal_record_path(target, 1)).read_bytes() == published
        # 交接之后，同盘上即使替换件字节一致，重试也不能给它登记新身份。
        parked = unit.with_suffix('.parked')
        unit.rename(parked)
        unit.write_bytes(contents)
        refused(win)
        unit.unlink()
        parked.rename(unit)
    after = tool.version_facts(target, host)
print(json.dumps({'before': before, 'after': after}))
