"""Root-side read-only checks of the history an accepted uninstaller moves intact.

No historical file contents are scanned: lstat identities/modes/sizes/mtime bind
the complete tree before/after its same-filesystem move. Public current upgrade ordinal
JSON and Windows operation status are the only file contents read. The history is
judged by the Linux side's own records (its facts, current.json, o<N>.json); what the
Windows record says the Linux upgrade ordinal is plays no part (DESIGN section 73: after a
launch that stopped past phase B the two sides name different packages). Both layouts are read for good (a node installed before the upgrade-ordinal rename keeps
upgrade-v1, generations and g<N>.json; the facts and current.json then name the ordinal 'generation'). No mutation
except create-only capture of the public metadata snapshot named by phase A.
"""
import contextlib
import datetime
import hashlib
import json
import os
import re
import stat
import sys

OPT = '/opt/whimwren-independent-ci'
STATE = '/var/lib/whimwren-independent-ci/resident'
WINDOWS = '/mnt/c/ProgramData/WhimwrenIndependentCI/resident/upgrade'
# B7-delta1 (task 489152fa): this tool still reads one Windows root only (WINDOWS, the default of --windows). Dual acceptance of the new
# root (the installed resident under either CI root) is left to delta2; no second root is looked at here yet.
GROUPS = {'upgrade-v2': (OPT + '/upgrade-v2', 'upgrade-v2'),
          'upgrade-ordinals': (OPT + '/upgrade-ordinals', 'upgrade-ordinals'),
          'upgrade-v1': (OPT + '/upgrade-v1', 'upgrade-v1'),            # permanent: legacy-reinstall-history-reader
          'generations': (OPT + '/generations', 'generations'),         # permanent: legacy-reinstall-history-reader

          'archive': (OPT + '/archive', 'opt-archive'),
          'upgrade-state': (STATE + '/upgrade', 'upgrade-state'),
          'install-plan': (STATE + '/install-plan.json', 'install-plan.json'),
          'upgrade-plan': (STATE + '/upgrade-v2-install-plan.json', 'upgrade-v2-install-plan.json'),
          'upgrade-plan-v1': (STATE + '/upgrade-v1-install-plan.json', 'upgrade-v1-install-plan.json')}   # LEGACY transition entry


def need(value, reason):
    if not value:
        raise ValueError(reason)


# The snapshot of the kept history is the one large file: DESK (2026-11-08, 29 upgrades, g1-g26 archived) has about
# 300 000 history entries, so the snapshot is tens of MB. Every other JSON read here stays bounded at 4 MB.
MAX_ENTRIES = 1000000
MAX_SNAPSHOT_BYTES = 256 << 20


def read_json(path, limit=4 << 20):
    st = os.lstat(path)
    need(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and 0 < st.st_size <= limit, 'HISTORY_JSON_NOT_REGULAR')
    with open(path, encoding='utf-8-sig') as f:
        return json.load(f)


def tree(path):
    if not os.path.lexists(path):
        return None
    result = {}

    def visit(p, rel):
        s = os.lstat(p)
        need(stat.S_ISDIR(s.st_mode) or stat.S_ISREG(s.st_mode), 'HISTORY_LINK_OR_SPECIAL_FILE')
        need(len(result) < MAX_ENTRIES, 'HISTORY_TREE_TOO_LARGE')
        result[rel] = [s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns]
        if stat.S_ISDIR(s.st_mode):
            for n in sorted(os.listdir(p)):
                visit(os.path.join(p, n), rel + '/' + n if rel else n)
    visit(path, '')
    return result


def parse_plan(text):
    lines = text.strip().splitlines()
    need(bool(lines), 'UNINSTALL_PLAN_EMPTY')
    last = json.loads(lines.pop())
    need(last.get('status') == 'DRY_RUN_PLAN_ONLY_NOTHING_WRITTEN', 'UNINSTALL_PLAN_REFUSED')
    need(last.get('planSha256') == hashlib.sha256('\n'.join(lines).encode()).hexdigest(), 'UNINSTALL_PLAN_HASH_MISMATCH')
    fields = {}
    for line in lines:
        k, sep, v = line.partition('=')
        need(sep and k not in fields, 'UNINSTALL_PLAN_FIELD_INVALID')
        fields[k] = v
    base = {'active', 'opt', 'units', 'saved-wsl-conf', 'upgrade-v2', 'upgrade-ordinals', 'archive', 'staging', 'upgrade-state', 'saved-plans'}
    # Permanent: a plan printed by an uninstaller of an older package still carries the two old-layout fields (both or neither).
    need(set(fields) in (base, base | {'upgrade-v1', 'generations'}), 'UNINSTALL_PLAN_FIELDS_CHANGED')
    fields.setdefault('upgrade-v1', '')
    fields.setdefault('generations', '')
    need(fields['active'] == '' and fields['opt'] == 'yes' and 'yes' in (fields['upgrade-v2'], fields['upgrade-v1']), 'UNINSTALL_PLAN_HOST_NOT_QUIET')
    need(fields['staging'] == '', 'UPGRADE_STAGING_PRESENT')
    need(fields['archive'] in ('', 'yes'), 'HISTORY_ARCHIVE_SHAPE')
    ords = fields['upgrade-ordinals'].split()
    need(len(ords) == len(set(ords)) and all(re.fullmatch(r'o[1-9][0-9]{0,8}', n) for n in ords), 'HISTORY_UPGRADE_ORDINALS_SHAPE')
    gens = fields['generations'].split()   # LEGACY transition entry: g<N> of a node installed before the rename
    need(len(gens) == len(set(gens)) and all(re.fullmatch(r'g[1-9][0-9]{0,8}', n) for n in gens), 'HISTORY_GENERATIONS_SHAPE')
    names = fields['upgrade-state'].split()
    need(len(names) == len(set(names)) and 'current.json' in names and
         all(n in ('current.json', 'given-up') or re.fullmatch(r'[go][1-9][0-9]{0,8}\.json', n) for n in names), 'HISTORY_STATE_SHAPE')
    return fields


def windows_idle(windows):
    ws = read_json(os.path.join(windows, 'status.json'))
    need(ws.get('contract') in ('whimwren.independent-ci.resident-upgrade-status/1', 'whimwren.independent-ci.resident-upgrade-status/2') and 'op' in ws and ws['op'] is None, 'WINDOWS_UPGRADE_OPERATION_PRESENT_OR_UNKNOWN')
    written = datetime.datetime.fromisoformat(str(ws.get('writtenAt', '')).replace('Z', '+00:00'))
    need(written.tzinfo is not None and abs((datetime.datetime.now(datetime.timezone.utc) - written).total_seconds()) <= 300, 'WINDOWS_UPGRADE_STATUS_STALE')


@contextlib.contextmanager
def idle_tool_lock(state):
    """The installed tool retains this hidden file; never create or unlink it."""
    path = os.path.join(state, '.tool.lock')
    if not os.path.lexists(path):
        yield
        return
    before = os.lstat(path)
    need(stat.S_ISREG(before.st_mode), 'HISTORY_TOOL_LOCK_NOT_REGULAR')
    try:
        import fcntl
    except ImportError:
        raise ValueError('HISTORY_TOOL_LOCK_PROBE_UNAVAILABLE')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        need((opened.st_dev, opened.st_ino) == (before.st_dev, before.st_ino), 'HISTORY_TOOL_LOCK_CHANGED')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise ValueError('HISTORY_UPGRADE_TOOL_BUSY')
        yield
    finally:
        os.close(fd)


def capture(plan_text, facts, groups=GROUPS, windows=WINDOWS):
    with idle_tool_lock(groups['upgrade-state'][0]):
        return capture_locked(plan_text, facts, groups, windows)


def capture_locked(plan_text, facts, groups, windows):
    fields = parse_plan(plan_text)
    # The ordinal is named 'upgradeOrdinal' by the facts /2 and current /2, 'generation' by the facts /1 and current /1 of a node installed
    # before the rename (LEGACY transition entry, read for good): the contract says which, never both.
    legacy = facts.get('contract') == 'whimwren.independent-ci.linux-version-facts/1'
    key = 'generation' if legacy else 'upgradeOrdinal'
    need(facts.get('contract') in ('whimwren.independent-ci.linux-version-facts/1', 'whimwren.independent-ci.linux-version-facts/2') and
         type(facts.get(key)) is int and facts[key] > 0 and
         'staged' in facts and facts['staged'] is None and facts.get('pinsOk') is True, 'HISTORY_FACTS_NOT_SETTLED')
    ordinal = facts[key]
    state = groups['upgrade-state'][0]
    cur = read_json(os.path.join(state, 'current.json'))
    need(cur.get('contract') == ('whimwren.independent-ci.linux-upgrade-current/1' if legacy else 'whimwren.independent-ci.linux-upgrade-current/2') and
         type(cur.get(key)) is int and cur.get(key) == ordinal and
         cur.get('sourceCommit') == facts['sourceCommit'] and
         cur.get('ciSourceManifestSha256') == facts['ciSourceManifestSha256'] and
         cur.get('linuxManifestSha256') == facts['manifestSha256'], 'HISTORY_CURRENT_NOT_THE_FACTS')
    record = read_json(os.path.join(state, ('g%d.json' if legacy else 'o%d.json') % ordinal))
    need(record.get('contract') == ('whimwren.independent-ci.linux-upgrade-generation/1' if legacy else 'whimwren.independent-ci.linux-upgrade-ordinal/1') and
         type(record.get(key)) is int and record.get(key) == cur[key] and
         all(record.get(k) == cur.get(k) for k in ('sourceCommit', 'ciSourceManifestSha256', 'linuxManifestSha256', 'packageManifestSha256')), 'HISTORY_CURRENT_RECORD_MISMATCH')
    # A retained current.opId is historical, not proof of an ongoing operation.
    # The live Windows upgrader status plus the empty Linux .next/staged gates
    # distinguish it from a transaction which is still in progress.
    windows_idle(windows)
    for gkey, field in (('upgrade-ordinals', 'upgrade-ordinals'), ('generations', 'generations'), ('upgrade-state', 'upgrade-state')):
        p = groups[gkey][0]
        names = sorted(os.listdir(p)) if os.path.isdir(p) else []
        # uninstall --plan uses ls -1 (no hidden entries). Only the protocol's
        # retained lock is expected; its identity remains in the full snapshot.
        if gkey == 'upgrade-state' and '.tool.lock' in names:
            names.remove('.tool.lock')
        need(names == sorted(fields[field].split()), 'HISTORY_PLAN_NOT_LIVE')
    need(bool(os.path.lexists(groups['archive'][0])) == (fields['archive'] == 'yes'), 'HISTORY_ARCHIVE_NOT_LIVE')
    return {'contract': 'whimwren.independent-ci.reinstall-history/2', 'upgradeOrdinal': ordinal, 'facts': facts,
            'groups': {key: {'source': src, 'kept': kept, 'entries': tree(src)} for key, (src, kept) in groups.items()}}


def verify(snapshot, kept=None, windows=WINDOWS):
    need(snapshot.get('contract') == 'whimwren.independent-ci.reinstall-history/2', 'HISTORY_SNAPSHOT_CONTRACT')
    group = snapshot['groups']['upgrade-state']
    state = os.path.join(kept, group['kept']) if kept else group['source']
    with idle_tool_lock(state):
        verify_locked(snapshot, kept, windows)


def verify_locked(snapshot, kept, windows):
    if kept is None:
        windows_idle(windows)
    for value in snapshot['groups'].values():
        path = os.path.join(kept, value['kept']) if kept else value['source']
        need(tree(path) == value['entries'], 'KEPT_HISTORY_CHANGED_OR_INCOMPLETE' if kept else 'HISTORY_CHANGED_SINCE_PHASE_A')


def main(argv):
    need(len(argv) in (2, 3, 4), 'HISTORY_USAGE')
    if argv[0] == 'capture' and len(argv) == 4:
        result = capture(open(argv[1], encoding='utf-8').read(), read_json(argv[2]))
        data = json.dumps(result, sort_keys=True, separators=(',', ':')) + '\n'
        need(len(data.encode('utf-8')) <= MAX_SNAPSHOT_BYTES, 'HISTORY_SNAPSHOT_TOO_LARGE')
        with open(argv[3], 'x', encoding='utf-8', newline='\n') as f:
            f.write(data)
    elif argv[0] in ('verify-live', 'verify-kept'):
        kept = argv[2] if len(argv) == 3 else None
        need((argv[0] == 'verify-live' and kept is None) or
             (argv[0] == 'verify-kept' and kept is not None and re.fullmatch(r'/var/lib/whimwren-independent-ci/resident-uninstalled-[0-9TZ]+', kept)), 'HISTORY_KEPT_PATH')
        verify(read_json(argv[1], MAX_SNAPSHOT_BYTES), kept)
    else:
        raise ValueError('HISTORY_USAGE')
    print(json.dumps({'status': 'REINSTALL_HISTORY_VERIFIED', 'mode': argv[0],
                      'historyPayloadContentsRead': False, 'publicUpgradeOrdinalMetadataRead': True}))


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        print(json.dumps({'status': 'REFUSED', 'code': str(error) if isinstance(error, ValueError) else 'HISTORY_UNREADABLE'}))
        sys.exit(1)
