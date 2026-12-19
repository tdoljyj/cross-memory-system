#!/usr/bin/env python3
"""Validate the append-only V17 correction against unchanged original bytes."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import zipfile
from pathlib import Path, PurePosixPath

ERRATUM = 'docs/execution-plans/kernel-phase2-closeout-20260908/V17-ReferenceErratum.json'
# B8-A1 过渡：这 14 个位置的封存材料逐段挪进 archive/（旧路径 X -> archive/X，逐文件判断）。以下位置
# 新旧两个位置都认：先找 archive/X，不存在再用 X。
ARCHIVED_LOCATIONS = (
    'artifacts/README.md',
    'artifacts/clued-validation/',
    'artifacts/v17-audit-inputs-20260904/',
    'docs/clued-two-level-views/',
    'docs/execution-plans/',
    'docs/history/',
    'docs/maintenance/beamingface-branding.md',
    'docs/maintenance/kooyumi-ci-check-cutover.md',
    'docs/r3-gate0/',
    'docs/r3-gate1/',
    'docs/r3-gate3/',
    'docs/r5-kernel/',
    'docs/r5.1/',
    'scripts/phase2-qualification/',
)


# B8-A2/A3 过渡：legacy/local-memory-engine-vnext2/**、work/** 里除三个仍被 CI 引用的工作目录以外的全部子目录、
# development/authority-index/**、development/projections/**（multitrack 不挪）、development/contracts/**/evidence/**
# 也逐段挪进 archive/（逐文件判断）。下面的 covered 判定照 #1840 同一写法扩到这几棵树。
STAYING_WORK = ('work/independent-ci-resident-v1/', 'work/actions-hosted-migration/', 'work/ci-required-tests-v1/')


def archived_location(bare: str) -> bool:
    if any(bare.startswith(place) if place.endswith('/') else bare == place for place in ARCHIVED_LOCATIONS):
        return True
    if bare.startswith('legacy/local-memory-engine-vnext2/'):
        return True
    if bare.startswith('work/') and not any(bare.startswith(place) for place in STAYING_WORK):
        return True
    if bare.startswith('development/authority-index/'):
        return True
    if bare.startswith('development/projections/') and not bare.startswith('development/projections/multitrack/'):
        return True
    return bare.startswith('development/contracts/') and '/evidence/' in bare


def resolve_archived(repo: Path, raw_path: str) -> Path:
    """Return the path of `raw_path` or its archive/ mirror, whichever exists (archive first)."""
    bare = raw_path[len('archive/'):] if raw_path.startswith('archive/') else raw_path
    covered = archived_location(bare)
    candidates = [Path('archive') / bare, Path(bare)] if covered else [Path(raw_path)]
    root = repo.resolve()
    for candidate in candidates:
        resolved = (repo / candidate).resolve()
        if resolved.is_relative_to(root) and resolved.exists():
            return resolved
    return (repo / Path(raw_path)).resolve()


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def verify(repo: Path, correction: dict) -> dict:
    def require(condition: bool, reason: str) -> None:
        if not condition:
            raise ValueError(reason)

    require(correction['schema_version'] == 'clued.v17.reference-erratum/1', 'wrong erratum schema')
    source = correction['original_zip']
    archive_path = resolve_archived(repo, source['path'])
    require(archive_path.is_relative_to(repo.resolve()), 'archive path outside repository')
    raw = archive_path.read_bytes()
    require(len(raw) == source['bytes'] and digest(raw) == source['sha256'], 'original archive changed')
    with zipfile.ZipFile(archive_path) as archive:
        members = archive.namelist()
        require(len(members) == len(set(members)), 'duplicate archive member')
        prefix = 'Clued-Kernel-Next-V17-Local-RC-20260903/'
        require(all(n.startswith(prefix) for n in members), 'unexpected archive root')
        payloads = {}
        for name in members:
            relative = name[len(prefix):]
            require(not PurePosixPath(relative).is_absolute() and '..' not in PurePosixPath(relative).parts, 'unsafe archive member')
            if not name.endswith('/'):
                payloads[relative] = archive.read(name)
    checked = 0
    for line in payloads['SHA256SUMS.txt'].decode('utf-8-sig').splitlines():
        if not line.strip():
            continue
        expected, relative = re.split(r'\s+', line, maxsplit=1)
        require(digest(payloads[relative]) == expected, 'manifest mismatch: ' + relative)
        checked += 1
    receipt_spec = correction['original_receipt']
    receipt_bytes = payloads[receipt_spec['member']]
    require(digest(receipt_bytes) == receipt_spec['sha256'], 'original receipt changed')
    receipt = json.loads(receipt_bytes)
    patch = correction['correction']
    require(patch['json_pointer'] == '/acceptance_chain/final_rebind_index_sha256', 'unexpected correction pointer')
    require(receipt['acceptance_chain']['final_rebind_index_sha256'] == patch['original_value'], 'original value mismatch')
    require(re.fullmatch(r'sha256:[0-9a-f]{64}', patch['corrected_value']) is not None, 'corrected digest must contain 64 hexadecimal digits')
    actual = 'sha256:' + digest(payloads[patch['target_member']])
    require(actual == patch['corrected_value'], 'corrected target digest mismatch')
    require(patch['corrected_value'] == patch['original_value'] + '5', 'not the recorded single-digit correction')
    hashes = {digest(value) for value in payloads.values()}
    reference_count = 0
    for key, value in receipt['acceptance_chain'].items():
        if not key.endswith('_sha256'):
            continue
        effective = patch['corrected_value'] if key == 'final_rebind_index_sha256' else value
        require(re.fullmatch(r'sha256:[0-9a-f]{64}', effective) is not None, 'malformed evidence reference: ' + key)
        require(effective.removeprefix('sha256:') in hashes, 'unresolved evidence reference: ' + key)
        reference_count += 1
    index = json.loads(payloads[patch['target_member']])
    require(index['stage_count'] == 20 and index['ready_count'] == 20 and not index['pending'], 'stage index is not closed')
    require(index['source']['commit_sha1'] == correction['accepted_candidate'] == receipt['candidate']['commit_sha1'], 'candidate binding mismatch')
    require(all(value is False for value in correction['preservation'].values()), 'historical evidence rewrite claimed')
    require(correction['production_effect'] == 'NONE' and correction['business_authority_effect'] == 'NONE', 'erratum expands authority')
    return {
        'status': 'PASS_REFERENCE_CORRECTION',
        'manifest_files_verified': checked,
        'acceptance_references_verified': reference_count,
        'stage_count': index['stage_count'],
        'original_zip_sha256': digest(raw),
        'original_receipt_sha256': digest(receipt_bytes),
        'corrected_target_sha256': actual,
        'scope': 'append-only reference correction; no new stage or production acceptance',
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--erratum', type=Path)
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    path = args.erratum or resolve_archived(args.repo, ERRATUM)
    try:
        result = verify(args.repo, json.loads(path.read_text(encoding='utf-8')))
        result['erratum_sha256'] = digest(path.read_bytes())
        code = 0
    except (ValueError, KeyError, OSError, zipfile.BadZipFile) as error:
        result, code = {'status': 'FAIL', 'reason': str(error)}, 1
    text = json.dumps(result, indent=2, ensure_ascii=False) + '\n'
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text, encoding='utf-8')
    print(text, end='')
    return code


if __name__ == '__main__':
    raise SystemExit(main())
