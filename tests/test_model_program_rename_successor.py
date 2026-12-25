"""The Whimwren rename successor record: renamed files that approval records pin by hash.

Each listed successor must turn back into the exact original bytes when the Whimwren names are
mapped back to Clued, so the only change is the name. The 19 approval-record originals stay
byte-for-byte as they were.
"""
from __future__ import annotations

import hashlib
import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    'whimwren_rename_successor', ROOT / 'scripts/model-program/whimwren_rename_successor.py')
succ = importlib.util.module_from_spec(spec)
spec.loader.exec_module(succ)


def git_object_exists(sha: str) -> bool:
    try:
        return subprocess.run(['git', 'cat-file', '-e', sha], cwd=ROOT, capture_output=True).returncode == 0
    except OSError:
        return False


class RenameSuccessorTest(unittest.TestCase):
    def setUp(self):
        self.record = succ.load_record()

    def test_record_shape(self):
        self.assertEqual(self.record['schema_version'], 'whimwren.model-rename-successor/1')
        self.assertEqual(self.record['authority_effect'], 'NONE')
        self.assertEqual(len(self.record['owner_approvals']), 2)
        covered = {p for a in self.record['owner_approvals'] for p in a['covers']}
        self.assertEqual(covered, {e['path'] for e in self.record['successors']})
        self.assertEqual(len(self.record['successors']), 4)
        self.assertEqual(len(self.record['unchanged_originals']), 19)

    def test_successors_map_back_to_originals(self):
        for entry in self.record['successors']:
            with self.subTest(path=entry['path']):
                data = (ROOT / entry['path']).read_bytes()
                self.assertEqual(succ.git_blob_sha1(data), entry['successor_git_blob_sha1'])
                self.assertNotIn(b'clued', data.lower())
                self.assertEqual(succ.git_blob_sha1(succ.reverse(data, self.record)),
                                 entry['original_git_blob_sha1'])
                self.assertIsNone(succ.check(entry['path'], entry['original_git_blob_sha1']))

    def test_original_commit_holds_original_blob(self):
        for entry in self.record['successors']:
            commit = entry['original_commit']
            if not git_object_exists(commit):
                self.skipTest('original commit not in this clone')
            with self.subTest(path=entry['path']):
                out = subprocess.run(['git', 'rev-parse', f"{commit}:{entry['path']}"], cwd=ROOT,
                                     capture_output=True, text=True, check=True).stdout.strip()
                self.assertEqual(out, entry['original_git_blob_sha1'])

    def test_approval_originals_unchanged(self):
        for entry in self.record['unchanged_originals']:
            with self.subTest(path=entry['path']):
                data = (ROOT / entry['path']).read_bytes()
                self.assertEqual(hashlib.sha256(data).hexdigest(), entry['sha256'])
                self.assertEqual(succ.git_blob_sha1(data), entry['git_blob_sha1'])

    def test_tampered_successor_fails(self):
        entry = self.record['successors'][0]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / entry['path']
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((ROOT / entry['path']).read_bytes() + b'\n')
            self.assertEqual(succ.check(entry['path'], entry['original_git_blob_sha1'], root=root,
                                        record=self.record), 'successor blob drift')
            other = dict(self.record, successors=[])
            self.assertEqual(succ.check(entry['path'], entry['original_git_blob_sha1'], root=root,
                                        record=other),
                             'not the original and not a listed rename successor')

if __name__ == '__main__':
    unittest.main()
