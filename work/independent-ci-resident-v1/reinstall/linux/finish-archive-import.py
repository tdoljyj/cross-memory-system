"""首装 tar 交接：用同一个 adopt 登记目标 ext4，把阶段 B 已核验的每个条目与目标对照。"""
import importlib.machinery
import importlib.util
import os
from pathlib import Path
import tempfile


def installation_contents(record):
    # st_dev 会在同一磁盘重新附加时改变。与物理位置无关的全部字段都必须相等。
    items = {name: {key: value for key, value in item.items() if key not in ('dev', 'ino', 'igen', 'fsid')}
             for name, item in record['items'].items()}
    return {**record, 'stagedAt': None, 'items': items}


def finish_import(tool, paths, host, windows):
    def require(condition, code):
        if not condition:
            raise ValueError(code)

    with tool.Lock(paths, host.as_root):
        current = tool.read_current(paths)
        commit = current['sourceCommit']
        package = current['packageManifestSha256']
        linux = windows['linux']
        require(windows.get('contract') == 'whimwren.independent-ci.resident-upgrade-ordinal/1'
                and windows['upgradeOrdinal'] == current['upgradeOrdinal'] == 1
                and windows['opId'] is None and current['opId'] is None and current['rolledBackFrom'] is None
                and tool.HEX64.fullmatch(package) and windows['packageManifestSha256'] == package
                and linux['upgradeOrdinal'] == 1 and linux['manifestSha256'] == current['linuxManifestSha256']
                and linux['ciSourceManifestSha256'] == windows['ciSourceManifestSha256'] == current['ciSourceManifestSha256']
                and tool.HEX40.fullmatch(commit), 'FIRST_INSTALL_IMPORT_SUBJECT_CHANGED')
        require(not tool.stale_upgrade_state(paths) and not any(Path(paths['opt']).glob('.next-*')),
                'FIRST_INSTALL_IMPORT_UPGRADE_IN_PROGRESS')
        tool.same_device(paths)
        require(tool.pins_ok(paths), 'FIRST_INSTALL_IMPORT_PINS_CHANGED')

        # 此副本在源端 verify-resident-linux 成功之后写入，随已核验的 tar 一起到达。
        base = Path(paths['prefix'] + '/root/whimwren-ci-first-install-' + commit[:8])
        original = tool.read_json(str(base / 'transfer-o1.json'), 'FIRST_INSTALL_IMPORT_PROOF_MISSING')
        issued = tool.read_ordinal(paths, 1)
        for key in ('sourceCommit', 'packageManifestSha256', 'linuxManifestSha256', 'ciSourceManifestSha256', 'opId', 'upgradeOrdinal'):
            require(original[key] == issued[key] == current[key], 'FIRST_INSTALL_IMPORT_SUBJECT_CHANGED')

        require(installation_contents(issued) == installation_contents(original), 'FIRST_INSTALL_IMPORT_RECORD_CHANGED')
        if not tool.live_mismatches(paths, issued):
            return  # 上次已发布，重试保留记录的原字节。
        require(issued == original, 'FIRST_INSTALL_IMPORT_RECORD_CHANGED')
        target_fsid = tool.fs_id(paths['opt'])
        source_fsids = {item['fsid'] for item in original['items'].values()}
        require(len(source_fsids) == 1 and None not in source_fsids and target_fsid and target_fsid not in source_fsids,
                'FIRST_INSTALL_IMPORT_EXPECTED_NEW_FILESYSTEM')

        # 在同卷私有目录用正式安装器的冻结写入端采集完整记录。逐项保留所有
        # 内容、类型、角色和提交的约束，只允许物理身份随文件系统改变。
        with tempfile.TemporaryDirectory(dir=paths['state']) as directory:
            candidate_paths = {**paths, 'state': directory}
            tool.adopt(candidate_paths, host, 1, package)
            candidate = tool.read_ordinal(candidate_paths, 1)
            require(all(item['fsid'] == target_fsid for item in candidate['items'].values()),
                    'FIRST_INSTALL_IMPORT_EXPECTED_NEW_FILESYSTEM')
            require(installation_contents(candidate) == installation_contents(original), 'FIRST_INSTALL_IMPORT_CONTENT_CHANGED')
            # current.json 只绑定代号与内容。唯一需发布的是 o1，替换前两侧均完整。
            os.replace(tool.ordinal_record_path(candidate_paths, 1), tool.ordinal_record_path(paths, 1))


if __name__ == '__main__':
    loader = importlib.machinery.SourceFileLoader(
        'upgrade_linux', '/opt/clued-independent-ci/upgrade-v2/bin/clued-ci-upgrade-linux')
    tool = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
    loader.exec_module(tool)
    tool.need(tool.is_root_linux(), 'ROOT_LINUX_REQUIRED')
    paths = tool.paths()
    # B7-delta1 (task 489152fa): the installed node's upgrade record is under the new CI root when one is installed there, else the old one.
    _win_candidates = ['/mnt/c/ProgramData/WhimwrenIndependentCI/resident/upgrade/current.json',
                       '/mnt/c/ProgramData/CluedIndependentCI/resident/upgrade/current.json']
    _win = next((_p for _p in _win_candidates if os.path.isfile(_p)), _win_candidates[-1])
    windows = tool.read_json(_win, 'FIRST_INSTALL_WINDOWS_UPGRADE_ORDINAL_UNREADABLE')
    finish_import(tool, paths, tool.RealHost(paths), windows)
