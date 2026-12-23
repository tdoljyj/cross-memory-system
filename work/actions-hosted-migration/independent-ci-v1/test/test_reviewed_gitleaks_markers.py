"""Whimwren rename B7-1g: the reviewed-finding helper reads old, renamed and mixed markers.

B8: .gitleaks.toml on disk is now the renamed version; the old-name bytes are rebuilt from it
by renaming the title and both marker prefixes back, and must hash to the first accepted pin.
"""
import hashlib
import importlib.util
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
spec = importlib.util.spec_from_file_location('reviewed_gitleaks_markers', ROOT / 'scripts/ci/reviewed_gitleaks.py')
reviewed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reviewed)

OLD_TITLE = 'title = "Clued Gitleaks configuration"'
NEW_TITLE = 'title = "Whimwren Gitleaks configuration"'
OLD = ('# clued-reviewed-finding: ', '# clued-reviewed-count: ')
NEW = ('# whimwren-reviewed-finding: ', '# whimwren-reviewed-count: ')
OLD_NAME_SHA256 = 'f8f822256f746bb621e99038b616e2b00b4f59c7bb2eb636fb66eeb6b9394d82'
RENAMED_SHA256 = '7848f42cfb1520c2258a6188bf88f002ad322e0c969c6e9b6962127ec2fce108'


def swapped(text, source, target, mode):
    """Swap title and markers from one name to the other on every line ('all') or every other line ('mixed')."""
    (from_title, from_markers), (to_title, to_markers) = source, target
    out = []
    for i, line in enumerate(text.split('\n')):
        if mode == 'mixed' and i % 2:
            out.append(line)
            continue
        if line == from_title:
            out.append(to_title if mode == 'all' else line)
            continue
        for old, new in zip(from_markers, to_markers):
            if line.startswith(old):
                line = new + line[len(old):]
                break
        out.append(line)
    return '\n'.join(out)


def renamed(text, mode='all'):
    return swapped(text, (OLD_TITLE, OLD), (NEW_TITLE, NEW), mode)


def old_named(text, mode='all'):
    return swapped(text, (NEW_TITLE, NEW), (OLD_TITLE, OLD), mode)


class ReviewedMarkerRenameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.on_disk = (ROOT / '.gitleaks.toml').read_text(encoding='utf-8')
        # The old-name version, rebuilt from the renamed file on disk.
        cls.config = old_named(cls.on_disk)

    def test_accepted_versions_are_the_old_name_and_the_renamed_bytes(self):
        self.assertEqual(hashlib.sha256(self.on_disk.encode()).hexdigest(), RENAMED_SHA256)
        self.assertNotIn(OLD_TITLE, self.on_disk)
        for old in OLD:
            self.assertNotIn(old, self.on_disk)
        self.assertEqual(hashlib.sha256(self.config.encode()).hexdigest(), OLD_NAME_SHA256)
        self.assertEqual(renamed(self.config), self.on_disk)

    def test_old_renamed_and_mixed_markers_give_the_same_records(self):
        records = reviewed.parse_records(self.config)
        self.assertEqual(len(records), reviewed.EXPECTED_COUNT)
        self.assertEqual(reviewed.parse_records(self.on_disk), records, 'renamed file on disk')
        for mode in ('all', 'mixed'):
            variant = renamed(self.config, mode)
            self.assertNotEqual(variant, self.config)
            self.assertEqual(reviewed.parse_records(variant), records, mode)
        mixed = renamed(self.config, 'mixed')
        self.assertIn(OLD[0], mixed)
        self.assertIn(NEW[0], mixed)

    def test_canonical_lines_keep_every_pinned_record_digest(self):
        rows = reviewed.record_lines(self.on_disk)
        self.assertTrue(all(row.startswith(reviewed.PREFIX) for row in rows))
        self.assertEqual(rows, reviewed.record_lines(self.config))
        self.assertEqual(reviewed.count_lines(self.on_disk), [reviewed.COUNT_PREFIX + '737'])
        self.assertEqual(hashlib.sha256(('\n'.join(rows[:734]) + '\n').encode()).hexdigest(),
                         reviewed.ORIGINAL_734_RECORD_LINES_SHA256)

    def test_other_titles_marker_names_and_double_counts_are_refused(self):
        # Under either name: the old-name bytes and the renamed file on disk.
        for label, text, title, own, other in [('old name', self.config, OLD_TITLE, OLD, NEW),
                                               ('renamed', self.on_disk, NEW_TITLE, NEW, OLD)]:
            first = next(line for line in text.splitlines() if line.startswith(own[0]))
            for bad in [
                text.replace(title, 'title = "Other Gitleaks configuration"'),
                text.replace(title, ''),
                text.replace(own[1] + '737', '# other-reviewed-count: 737'),
                text.replace(own[1] + '737', own[1] + '737\n' + other[1] + '737'),
                text.replace(own[0], '# Whimwren-reviewed-finding: ', 1),
                text.replace(own[1] + '737', own[1] + '738') + other[0] + first[len(own[0]):] + '\n',
            ]:
                self.assertNotEqual(bad, text, label)
                with self.subTest(label=label), self.assertRaises(ValueError):
                    reviewed.parse_records(bad)


if __name__ == '__main__':
    unittest.main()
