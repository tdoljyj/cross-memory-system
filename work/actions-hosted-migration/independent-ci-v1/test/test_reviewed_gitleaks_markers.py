"""Whimwren rename B7-1g: the reviewed-finding helper reads old, renamed and mixed markers."""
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
CURRENT_SHA256 = 'f8f822256f746bb621e99038b616e2b00b4f59c7bb2eb636fb66eeb6b9394d82'
RENAMED_SHA256 = '7848f42cfb1520c2258a6188bf88f002ad322e0c969c6e9b6962127ec2fce108'


def renamed(text, mode='all'):
    """Rename the title and markers of every line ('all') or of every other line ('mixed')."""
    out = []
    for i, line in enumerate(text.split('\n')):
        if mode == 'mixed' and i % 2:
            out.append(line)
            continue
        if line == OLD_TITLE:
            out.append(NEW_TITLE if mode == 'all' else line)
            continue
        for old, new in zip(OLD, NEW):
            if line.startswith(old):
                line = new + line[len(old):]
                break
        out.append(line)
    return '\n'.join(out)


class ReviewedMarkerRenameTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.config = (ROOT / '.gitleaks.toml').read_text(encoding='utf-8')

    def test_accepted_versions_are_the_current_and_the_renamed_bytes(self):
        self.assertEqual(hashlib.sha256(self.config.encode()).hexdigest(), CURRENT_SHA256)
        self.assertEqual(hashlib.sha256(renamed(self.config).encode()).hexdigest(), RENAMED_SHA256)

    def test_old_renamed_and_mixed_markers_give_the_same_records(self):
        records = reviewed.parse_records(self.config)
        self.assertEqual(len(records), reviewed.EXPECTED_COUNT)
        for mode in ('all', 'mixed'):
            variant = renamed(self.config, mode)
            self.assertNotEqual(variant, self.config)
            self.assertEqual(reviewed.parse_records(variant), records, mode)
        mixed = renamed(self.config, 'mixed')
        self.assertIn(OLD[0], mixed)
        self.assertIn(NEW[0], mixed)

    def test_canonical_lines_keep_every_pinned_record_digest(self):
        rows = reviewed.record_lines(renamed(self.config))
        self.assertTrue(all(row.startswith(reviewed.PREFIX) for row in rows))
        self.assertEqual(rows, reviewed.record_lines(self.config))
        self.assertEqual(reviewed.count_lines(renamed(self.config)), [reviewed.COUNT_PREFIX + '737'])
        self.assertEqual(hashlib.sha256(('\n'.join(rows[:734]) + '\n').encode()).hexdigest(),
                         reviewed.ORIGINAL_734_RECORD_LINES_SHA256)

    def test_other_titles_marker_names_and_double_counts_are_refused(self):
        first = next(line for line in self.config.splitlines() if line.startswith(OLD[0]))
        for bad in [
            self.config.replace(OLD_TITLE, 'title = "Other Gitleaks configuration"'),
            self.config.replace(OLD_TITLE, ''),
            self.config.replace(OLD[1] + '737', '# other-reviewed-count: 737'),
            self.config.replace(OLD[1] + '737', OLD[1] + '737\n' + NEW[1] + '737'),
            self.config.replace(OLD[0], '# Whimwren-reviewed-finding: ', 1),
            self.config.replace(OLD[1] + '737', OLD[1] + '738') + NEW[0] + first[len(OLD[0]):] + '\n',
        ]:
            with self.assertRaises(ValueError):
                reviewed.parse_records(bad)


if __name__ == '__main__':
    unittest.main()
