// B7-delta1 (task 489152fa): the installed root and the target root are two separate answers. The target root is still the old CI root
// (DEFAULT_ROOT / CI_ROOT unchanged), so every case here is about the split itself: which root a node was found under, that a plan names
// both, that the launcher's sweeps and evidence checks take both roots, that the ci-admission credentials are carried only when the two
// roots differ, and that the equality-checking tools take the new root and refuse any third one.
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CI_ROOT, DEFAULT_ROOT, INSTALLED_ROOT_CANDIDATES, NEW_ROOT, planRootsOf, resolveInstalledRoot } from '../install.mjs';
import { WINDOWS_SOURCE_MANIFESTS, WINDOWS_SOURCE_MANIFEST_NEW, WINDOWS_SOURCE_MANIFEST_OLD, pickInstalledManifest, resolveWindowsSourceManifest } from '../../../registration/export-node-registration.mjs';

const R = path.resolve(import.meta.dirname, '../../..');   // work/independent-ci-resident-v1
const TEMPLATE = fsSync.readFileSync(path.join(R, 'reinstall', 'launcher', 'template.ps1'), 'utf8');
const OLD_CI = 'C:\\ProgramData\\CluedIndependentCI';
const NEW_CI = 'C:\\ProgramData\\WhimwrenIndependentCI';
const RECEIPT = 'install\\install-receipt.json';

test('the target root is still the old root: DEFAULT_ROOT and CI_ROOT keep their values', () => {
  assert.equal(DEFAULT_ROOT, `${OLD_CI}\\resident`);
  assert.equal(CI_ROOT, OLD_CI);
  assert.deepEqual([...INSTALLED_ROOT_CANDIDATES], [`${NEW_CI}\\resident`, DEFAULT_ROOT]);
});

test('resolveInstalledRoot: new root with a receipt, else old root with one, else null (first install)', () => {
  const receiptAt = (...roots) => file => roots.some(r => path.join(r, RECEIPT) === file);
  assert.equal(resolveInstalledRoot(receiptAt(NEW_ROOT)), NEW_ROOT, 'a receipt under the new root: the new root, whatever the old holds');
  assert.equal(resolveInstalledRoot(receiptAt(NEW_ROOT, DEFAULT_ROOT)), NEW_ROOT, 'both receipts: the new root wins');
  assert.equal(resolveInstalledRoot(receiptAt(DEFAULT_ROOT)), DEFAULT_ROOT, 'only the old root has one: the old root (today\'s answer)');
  assert.equal(resolveInstalledRoot(receiptAt()), null, 'neither: first install');
  // a receipt under any third root is not a resident of either root
  assert.equal(resolveInstalledRoot(receiptAt(`${OLD_CI}-something\\resident`)), null);
});

test('resolveInstalledRoot reads the real filesystem by default and asks only about the two fixed receipts', () => {
  // the existence question: exactly the two candidates, in order, nothing else (the order is the rule of section 2 item 1)
  const asked = [];
  assert.equal(resolveInstalledRoot(file => { asked.push(file); return false; }), null);
  assert.deepEqual(asked, INSTALLED_ROOT_CANDIDATES.map(r => path.join(r, RECEIPT)));
  // no callback at all: the default is the real filesystem, so a receipt standing in a temporary directory counts for neither root
  const dir = fsSync.mkdtempSync(path.join(process.env.TEMP ?? '/tmp', 'delta-root-'));
  try {
    fsSync.mkdirSync(path.join(dir, 'install'));
    fsSync.writeFileSync(path.join(dir, RECEIPT), '{}');
    const onDisk = INSTALLED_ROOT_CANDIDATES.find(r => fsSync.existsSync(path.join(r, RECEIPT))) ?? null;
    assert.equal(resolveInstalledRoot(), onDisk, 'called with no arguments it answers what the two receipts on disk say');
    assert.notEqual(resolveInstalledRoot(), dir, 'a receipt in any third directory is not a resident of either root');
  } finally { fsSync.rmSync(dir, { recursive: true, force: true }); }
});

test('planRootsOf: a plan names both roots, today the same one; a third root is refused', () => {
  const today = planRootsOf({ installedRoot: DEFAULT_ROOT, targetRoot: DEFAULT_ROOT });
  assert.deepEqual(today, { installedRoot: DEFAULT_ROOT, targetRoot: DEFAULT_ROOT });
  assert.deepEqual(planRootsOf({ installedRoot: NEW_ROOT, targetRoot: DEFAULT_ROOT }), { installedRoot: NEW_ROOT, targetRoot: DEFAULT_ROOT });
  assert.deepEqual(planRootsOf({ installedRoot: null, targetRoot: DEFAULT_ROOT }), { installedRoot: null, targetRoot: DEFAULT_ROOT });
  assert.throws(() => planRootsOf({ installedRoot: 'C:\\ProgramData\\OtherIndependentCI\\resident', targetRoot: DEFAULT_ROOT }), e => e.code === 'PLAN_INSTALLED_ROOT_REFUSED');
  assert.throws(() => planRootsOf({ installedRoot: null, targetRoot: `${NEW_CI}\\resident` }), e => e.code === 'PLAN_TARGET_ROOT_REFUSED');
});

test('the launcher takes both CI parents and both resident roots', () => {
  assert.match(TEMPLATE, /^\$InstalledRoot = 'C:\\ProgramData\\CluedIndependentCI\\resident'$/m);
  assert.match(TEMPLATE, /^\$TargetRoot = 'C:\\ProgramData\\CluedIndependentCI\\resident'$/m);
  assert.match(TEMPLATE, /^\$InstalledCiRoot = 'C:\\ProgramData\\CluedIndependentCI'$/m);
  assert.match(TEMPLATE, /^\$TargetCiRoot = 'C:\\ProgramData\\CluedIndependentCI'$/m);
  assert.equal(/\$ResidentRoot/.test(TEMPLATE), false, 'the single root variable is gone');
});

test('the four sweep loops walk both CI parents (installed and target)', () => {
  const m = /\$CiSweepParents = ([^\n]+)/.exec(TEMPLATE);
  assert.ok(m, 'the sweep parent list exists');
  assert.match(m[1], /\$InstalledCiRoot/);
  assert.match(m[1], /\$TargetCiRoot/);
  for (const leaf of ['reinstall-carry-*', 'reinstall-linux-out-*', 'linux-run-*', 'reinstall-progress-*']) {
    assert.match(TEMPLATE, new RegExp(`GetDirectories\\(\\$[A-Za-z]+, '${leaf.replace(/[-*]/g, '\\$&')}'\\)`), leaf);
  }
  assert.equal(/GetDirectories\(\$(?:CarryParent|InstalledCiRoot|TargetCiRoot)/.test(TEMPLATE), false);
});

test('the kept-root evidence pattern takes both CI prefixes and refuses any other', () => {
  const lines = TEMPLATE.split(/\r?\n/).filter(l => l.includes('resident-uninstalled-') && l.includes('[0-9a-f]{12}'));
  assert.ok(lines.length >= 1, 'the template has the evidence pattern');
  const quoted = lines.flatMap(l => [...l.matchAll(/'([^']*resident-uninstalled-[^']*)'/g)].map(m => m[1]));
  const accepts = quoted.map(p => new RegExp(p)).filter(r => r.test('C:\\ProgramData\\CluedIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab'));
  assert.ok(accepts.length >= 1, 'a pattern takes the old prefix');
  const rx = accepts[0];
  assert.equal(rx.test('C:\\ProgramData\\WhimwrenIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab'), true);
  for (const bad of ['C:\\ProgramData\\ThirdIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789ab',
    'C:\\ProgramData\\CluedIndependentCI\\resident',
    'C:\\ProgramData\\WhimwrenIndependentCI\\resident-uninstalled-20261219T010203Z-0123456789abx']) assert.equal(rx.test(bad), false, bad);
});

test('ci-admission is carried only when the two roots differ, create-only, SDDL and pin checked', () => {
  const step = /function Step-CarryCiAdmission[\s\S]*?\n}/.exec(TEMPLATE);
  assert.ok(step, 'Step-CarryCiAdmission exists');
  const body = step[0];
  assert.match(body, /\$InstalledRoot -cne \$TargetRoot|\$InstalledCiRoot -cne \$TargetCiRoot/, 'guarded by the two roots being different');
  assert.match(body, /'secrets\\ci-admission\.token'/);
  assert.match(body, /'secrets\\ci-admission\.connection\.json'/);
  assert.match(body, /Get-SecretDirectorySddl|Get-SecretFileSddl/, 'the SDDL comes from the installer\'s own functions');
  assert.match(body, /Get-CiAdmissionTokenPin|tokenPinSha256/, 'the pin is checked');
});

test('the new root baseline runs before staging and reuses the host preparation\'s directories', () => {
  assert.ok(TEMPLATE.includes('Step-TargetRootBaseline'));
  assert.ok(TEMPLATE.includes('Get-CiRootDirectories'));
  assert.ok(TEMPLATE.indexOf('$null = Step-TargetRootBaseline') > 0);
  assert.ok(TEMPLATE.indexOf('$null = Step-TargetRootBaseline') < TEMPLATE.indexOf('$Stage = Step-Stage $buffers $StageSddl'), 'baseline before staging');
});

test('registration tools dual-accept the two roots and never guess a third', () => {
  assert.deepEqual([...WINDOWS_SOURCE_MANIFESTS], [WINDOWS_SOURCE_MANIFEST_NEW, WINDOWS_SOURCE_MANIFEST_OLD]);
  assert.equal(WINDOWS_SOURCE_MANIFEST_NEW, `${NEW_CI}\\resident\\record\\source-manifest.json`);
  assert.equal(WINDOWS_SOURCE_MANIFEST_OLD, `${OLD_CI}\\resident\\record\\source-manifest.json`);
  assert.equal(resolveWindowsSourceManifest(f => f === WINDOWS_SOURCE_MANIFEST_NEW), WINDOWS_SOURCE_MANIFEST_NEW);
  assert.equal(resolveWindowsSourceManifest(f => f === WINDOWS_SOURCE_MANIFEST_OLD), WINDOWS_SOURCE_MANIFEST_OLD);
  assert.equal(resolveWindowsSourceManifest(f => f.includes('ThirdIndependentCI')), null);
  assert.equal(pickInstalledManifest([WINDOWS_SOURCE_MANIFEST_NEW, WINDOWS_SOURCE_MANIFEST_OLD], () => false), null);
});

test('the equality tools take the new root beside the old one and refuse a third', () => {
  const tools = {
    'reinstall/tools/file-locks.ps1': fsSync.readFileSync(path.join(R, 'reinstall', 'tools', 'file-locks.ps1'), 'utf8'),
    'reinstall/tools/upgrader-config.py': fsSync.readFileSync(path.join(R, 'reinstall', 'tools', 'upgrader-config.py'), 'utf8'),
    'reinstall/tools/pause-old-resident.py': fsSync.readFileSync(path.join(R, 'reinstall', 'tools', 'pause-old-resident.py'), 'utf8'),
    'reinstall/tools/export-role-image.ps1': fsSync.readFileSync(path.join(R, 'reinstall', 'tools', 'export-role-image.ps1'), 'utf8'),
    'reinstall/rehearse.py': fsSync.readFileSync(path.join(R, 'reinstall', 'rehearse.py'), 'utf8'),
    'reinstall/linux/tools/check-reinstall-history.py': fsSync.readFileSync(path.join(R, 'reinstall', 'linux', 'tools', 'check-reinstall-history.py'), 'utf8'),
    'reinstall/linux/finish-archive-import.py': fsSync.readFileSync(path.join(R, 'reinstall', 'linux', 'finish-archive-import.py'), 'utf8'),
    'reinstall/launcher/expected-plan.ps1': fsSync.readFileSync(path.join(R, 'reinstall', 'launcher', 'expected-plan.ps1'), 'utf8'),
    'reinstall/launcher/finish-uninstall.ps1': fsSync.readFileSync(path.join(R, 'reinstall', 'launcher', 'finish-uninstall.ps1'), 'utf8'),
    'registration/export-node-registration.ps1': fsSync.readFileSync(path.join(R, 'registration', 'export-node-registration.ps1'), 'utf8'),
    'registration/export-node-registration.mjs': fsSync.readFileSync(path.join(R, 'registration', 'export-node-registration.mjs'), 'utf8')
  };
  for (const [name, text] of Object.entries(tools)) {
    assert.ok(text.includes('WhimwrenIndependentCI'), `${name} knows the new root`);
    assert.ok(text.includes('CluedIndependentCI'), `${name} still knows the old root`);
    assert.equal(/OtherIndependentCI|ThirdIndependentCI/.test(text), false, `${name} names no third root`);
  }
});
