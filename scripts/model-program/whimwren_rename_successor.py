#!/usr/bin/env python3
"""Check a file pinned by an approval record: either it is still the original, or it is the
successor listed in WhimwrenRenameSuccessor.v1.json and turns back into the original when the
Whimwren names are mapped back to Clued (only the names changed)."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RECORD = ROOT / 'development/contracts/model-program/m1/rename-successors/WhimwrenRenameSuccessor.v1.json'


def git_blob_sha1(data: bytes) -> str:
    return hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()


def load_record(path: Path = RECORD) -> dict:
    return json.loads(path.read_text(encoding='utf-8'))


def reverse(data: bytes, record: dict) -> bytes:
    for old, new in record['reverse_mapping']:
        data = data.replace(old.encode('utf-8'), new.encode('utf-8'))
    return data


def check(rel_path: str, original_blob: str, root: Path = ROOT, record: dict | None = None) -> str | None:
    """None when the file is the original or its verified rename successor, else the reason."""
    data = (root / rel_path).read_bytes()
    if git_blob_sha1(data) == original_blob:
        return None
    record = load_record() if record is None else record
    entries = [e for e in record.get('successors', [])
               if e.get('path') == rel_path and e.get('original_git_blob_sha1') == original_blob]
    if len(entries) != 1:
        return 'not the original and not a listed rename successor'
    entry = entries[0]
    if git_blob_sha1(data) != entry['successor_git_blob_sha1']:
        return 'successor blob drift'
    if git_blob_sha1(reverse(data, record)) != original_blob:
        return 'successor does not map back to the original'
    return None
