"""Task d8cca54f: the generic package's name is g + six digits (old) or g + year + MMDDHHMMSS (Beijing time, new, no upper
limit). generate.py reads the plan's version and its installedPackage with the same grammar as src/selfcheck.mjs; the generation is
the number after the g, a JSON number below 10^15 and a decimal string above. The plan's own statements are
cut out of generate.py by AST and run with a plan, so this needs neither the host nor PowerShell."""
import ast
import base64
import json
from pathlib import Path
import re
import unittest

GENERATE = Path(__file__).resolve().parents[1] / 'launcher' / 'generate.py'


def statements():
    tree = ast.parse(GENERATE.read_text(encoding='utf-8'))
    picked = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in ('_version', '_generation') for t in node.targets):
            picked.append(node)
        elif isinstance(node, ast.If) and isinstance(node.test, ast.Name) and node.test.id == '_generation':
            picked.append(node)
    picked.sort(key=lambda n: n.lineno)
    assert [type(n).__name__ for n in picked] == ['Assign', 'Assign', 'If'], picked
    return compile(ast.Module(body=picked, type_ignores=[]), 'generate.py', 'exec')


def plan(version, generation=None, installed=True):
    p = {'version': version, 'commit': 'a' * 40, 'archive_sha256': 'b' * 64, 'ciSourceManifestSha256': 'c' * 64}
    if installed:
        n = int(version[1:]) if version[1:].isdigit() else 0
        p['installedPackage'] = {'packageGeneration': (n if n < 10 ** 15 else str(n)) if generation is None else generation, 'version': version,
                                 'releaseTag': 'fleet-node-' + version, 'commit': p['commit'], 'archiveSha256': p['archive_sha256'],
                                 'ciSourceManifestSha256': p['ciSourceManifestSha256']}
    return p


def run(p):
    env = {'re': re, 'json': json, 'base64': base64, 'PLAN': p, 'INSTALLED_PACKAGE_B64': None}
    exec(statements(), env)
    return env['INSTALLED_PACKAGE_B64']


HUGE = 'g1' + '0' * 90 + '0101000000'


class PackageVersionSpelling(unittest.TestCase):
    def test_old_and_new_versions_carry_their_identity(self):
        for version in ('g000023', 'g000037', 'g999999', 'g20261205000900', 'g99991231235959', 'g100000101000000', 'g1000000101000000', HUGE):
            carried = run(plan(version))
            self.assertEqual(json.loads(base64.b64decode(carried))['version'], version, version)

    def test_the_generation_is_a_number_below_1e15_and_a_string_above(self):
        self.assertEqual(json.loads(base64.b64decode(run(plan('g20261205000900'))))['packageGeneration'], 20261205000900)
        self.assertEqual(json.loads(base64.b64decode(run(plan('g1000000101000000'))))['packageGeneration'], '1000000101000000')
        with self.assertRaises(AssertionError):
            run(plan('g1000000101000000', 1000000101000000))

    def test_a_wrong_number_for_the_version_is_refused(self):
        for version, generation in (('g20261205000900', 20261205000901), ('g000037', 36), ('g000037', '37')):
            with self.assertRaises(AssertionError, msg=version) as caught:
                run(plan(version, generation))
            self.assertEqual(str(caught.exception), 'FLEET_PLAN_INSTALLED_PACKAGE')

    def test_a_version_that_is_not_a_package_name_carries_no_identity(self):
        for version in ('g000000', 'g1234567', 'g20261305000000', 'g020261205000900', 'g20261205240000', 'debug-0123456789ab', '2026.11.26-5444c2ac'):
            self.assertIsNone(run(plan(version, installed=False)), version)
            with self.assertRaises(AssertionError, msg=version) as caught:
                run(plan(version))
            self.assertEqual(str(caught.exception), 'FLEET_PLAN_INSTALLED_PACKAGE')


if __name__ == '__main__':
    unittest.main()
