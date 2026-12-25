"""B7 delta 1s (FABLE revision 41): the Source v2 files that cannot import layout.mjs derive the same root rule themselves.

Offline, pure: prepare-workspaces.py's module constants are evaluated for a path under the legacy root, under the Whimwren
root and under a development tree (the rule is its own __file__); acl-model.json must name no root at all.

  python -m unittest discover -s test -p "test_dual_root_layout.py"
"""
import json
import pathlib
import unittest

HERE = pathlib.Path(__file__).resolve().parent
CI = HERE.parent
PREPARE = CI / 'src' / 'resident-v2' / 'prepare-workspaces.py'
ACL_MODEL = CI / 'src' / 'resident-v2' / 'acl-model.json'
MIGRATE_ACL = CI / 'src' / 'resident-v2' / 'migrate-acl.ps1'

LEGACY = {
    'STATE': '/var/lib/clued-independent-ci',
    'WS': '/var/lib/clued-independent-ci/workspaces',
    'RUNS': '/var/lib/clued-independent-ci/runs',
    'SPOOL': '/var/lib/clued-independent-ci/formal-spool',
    'ROLE_LOCK': '/var/lib/clued-independent-ci/formal-role.lock',
    'WINDOWS': '/mnt/c/ProgramData/CluedIndependentCI/resident',
    'SOURCE_MANIFEST': '/etc/clued-independent-ci/formal-source-manifest-v2.json',
    'ROLE_DIR': '/etc/clued-independent-ci/roles-v3',
    'TRUSTED': '/opt/clued-independent-ci/source-v2',
    'NODE': '/var/lib/clued-independent-ci/toolchain-build-legacy-v1/node',
}
WHIMWREN = {
    'STATE': '/var/lib/whimwren-independent-ci',
    'WS': '/var/lib/whimwren-independent-ci/workspaces',
    'RUNS': '/var/lib/whimwren-independent-ci/runs',
    'SPOOL': '/var/lib/whimwren-independent-ci/formal-spool',
    'ROLE_LOCK': '/var/lib/whimwren-independent-ci/formal-role.lock',
    'WINDOWS': '/mnt/c/ProgramData/WhimwrenIndependentCI/resident',
    'SOURCE_MANIFEST': '/etc/whimwren-independent-ci/formal-source-manifest-v2.json',
    'ROLE_DIR': '/etc/whimwren-independent-ci/roles-v3',
    'TRUSTED': '/opt/whimwren-independent-ci/source-v2',
    'NODE': '/var/lib/whimwren-independent-ci/toolchain-build-legacy-v1/node',
}


def load_prepare(own_path):
    """Evaluate prepare-workspaces.py's module level with __file__ = own_path (nothing else runs)."""
    ns = {'__name__': 'prepare_workspaces_under_test', '__file__': str(own_path)}
    exec(compile(PREPARE.read_text(encoding='utf-8'), str(PREPARE), 'exec'), ns)
    return ns


class PrepareWorkspacesRoot(unittest.TestCase):
    def values(self, own_path):
        ns = load_prepare(own_path)
        return {k: ns[k] for k in LEGACY}

    def test_own_brand_rule(self):
        ns = load_prepare(PREPARE)
        self.assertEqual(ns['own_brand']('/opt/whimwren-independent-ci/source-v2/work/actions-hosted-migration/independent-ci-v1/src/resident-v2/prepare-workspaces.py'), 'whimwren')
        self.assertEqual(ns['own_brand'](r'C:\ProgramData\WhimwrenIndependentCI\resident\source\abc\prepare-workspaces.py'), 'whimwren')
        self.assertEqual(ns['own_brand']('/opt/clued-independent-ci/source-v2/work/actions-hosted-migration/independent-ci-v1/src/resident-v2/prepare-workspaces.py'), 'clued')
        self.assertEqual(ns['own_brand'](str(PREPARE)), 'clued')
        self.assertEqual(ns['own_brand'](''), 'clued')

    def test_a_copy_in_the_whimwren_root_derives_every_path_of_that_root(self):
        self.assertEqual(self.values('/opt/whimwren-independent-ci/source-v2/work/actions-hosted-migration/independent-ci-v1/src/resident-v2/prepare-workspaces.py'), WHIMWREN)

    def test_a_copy_in_the_legacy_root_derives_exactly_the_paths_it_derived_before(self):
        self.assertEqual(self.values('/opt/clued-independent-ci/source-v2/work/actions-hosted-migration/independent-ci-v1/src/resident-v2/prepare-workspaces.py'), LEGACY)

    def test_a_development_tree_keeps_the_legacy_root(self):
        self.assertEqual(self.values(PREPARE), LEGACY)
        self.assertEqual(self.values('/home/runner/work/cross-memory-system/actions-hosted-migration/independent-ci-v1/src/resident-v2/prepare-workspaces.py'), LEGACY)


class AclModelIsRootRelative(unittest.TestCase):
    """The model keeps its one model prefix (the legacy root) and migrate-acl.ps1 maps it onto the root the Source sits in."""

    def test_every_model_path_is_under_the_one_model_prefix(self):
        model = json.loads(ACL_MODEL.read_text(encoding='utf-8'))
        rows = list(model['add']) + list(model['addControllerRead']) + list(model['create'])
        self.assertEqual(len(rows), 16)
        for p in [r['path'] for r in rows] + list(model['neverTouched']):
            self.assertTrue(p.startswith('C:\\ProgramData\\CluedIndependentCI\\') or p == r'C:\ProgramData\WhimwrenControl', p)
            self.assertNotIn('Whimwren', p)

    def test_migrate_acl_maps_the_model_prefix_onto_either_root(self):
        text = MIGRATE_ACL.read_text(encoding='utf-8')
        self.assertIn(r"$ModelPrefix='C:\ProgramData\CluedIndependentCI'", text)
        self.assertIn(r"'C:\ProgramData\WhimwrenIndependentCI'", text)
        self.assertIn("$OwnRoot=if($PSScriptRoot -match '(?i)WhimwrenIndependentCI')", text)
        # the legacy root is still byte-identical: Map returns the model path itself when the Source sits in the legacy root
        self.assertIn('if($script:Root -ceq $script:ModelPrefix){return $p}', text)


if __name__ == '__main__':
    unittest.main()
