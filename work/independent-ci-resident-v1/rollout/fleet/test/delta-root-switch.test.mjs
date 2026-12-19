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

test('the new root baseline runs before staging and builds the host preparation\'s directories', () => {
  assert.ok(TEMPLATE.includes('function Step-TargetRootBaseline'));
  // delta1 r5: the SDDLs are the host preparation's (Get-CiRootSddl, Get-SecretDirectorySddl) and the read-back compares the ACEs in
  // their binary form, never the SDDL text or its D: flag section
  assert.ok(TEMPLATE.includes('function Get-CiRootBaselineSddl'));
  assert.ok(TEMPLATE.includes('function Get-CiRootAceKeys'));
  assert.ok(TEMPLATE.includes('GetBinaryForm'));
  const step = /function Step-TargetRootBaseline[\s\S]*?\n}/.exec(TEMPLATE);
  assert.ok(step, 'Step-TargetRootBaseline exists');
  assert.equal(step[0].includes("Split('('"), false, 'no SDDL text comparison');
  assert.ok(step[0].includes('$have -notcontains $_.key'), 'the baseline ACEs are compared in their binary form');
  assert.ok(step[0].includes('$r.codes += @(Get-CiRootBaselineCodes $existed $path $missing)'), 'only a target root this run created is refused');
  const decide = /function Get-CiRootBaselineCodes[\s\S]*?\n}/.exec(TEMPLATE);
  assert.ok(decide && decide[0].includes('-not $existed'), 'the refusal decision names the two cases');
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
    'reinstall/linux/finish-archive-import.py': fsSync.readFileSync(path.join(R, 'reinstall', 'linux', 'finish-archive-import.py'), 'utf8'),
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

// delta1 r5 (review finding 3): the tools that name the old CI root only. Their "installed node under either CI root" constants were read
// by nothing (the comparison stayed the old root alone); the constants are gone and each file says that the new root is left to delta2.
// The export tool is in this list on purpose: it exports for the node installed under the old CI root and hands the template functions it
// dot-sources that same root, so the target root it compares is the installed one.
test('the tools that take the old CI root only say so and carry no second root that nothing reads', () => {
  const tools = {
    'reinstall/tools/pause-old-resident.py': { dead: /^ROOTS\s*=/m },
    'reinstall/rehearse.py': { dead: /^ROOTS\s*=/m },
    'reinstall/linux/tools/check-reinstall-history.py': { dead: /^WINDOWS_ROOTS\s*=/m },
    'reinstall/launcher/expected-plan.ps1': { dead: /^\$roots\s*=/m },
    'rollout/fleet/package-lifecycle.ps1': { dead: /^\$FleetCiRootCandidates\s*=/m },
    'rollout/fleet/install.mjs': { dead: /\bKEPT_ROOT_PATH\b/ }
  };
  for (const [name, { dead }] of Object.entries(tools)) {
    const text = fsSync.readFileSync(path.join(R, name), 'utf8');
    assert.ok(text.includes('CluedIndependentCI'), `${name} knows the old root`);
    assert.match(text, /delta2/, `${name} says that the new root is left to delta2`);
    assert.equal(dead.test(text), false, `${name} carries no constant of a second root that nothing reads`);
    assert.equal(/OtherIndependentCI|ThirdIndependentCI/.test(text), false, `${name} names no third root`);
  }
  // the export tool's target root is its carry parent: the Linux out directory it makes under there passes Set-FleetLinuxDirectories
  const tool = fsSync.readFileSync(path.join(R, 'reinstall', 'tools', 'export-role-image.ps1'), 'utf8');
  assert.equal(/WhimwrenIndependentCI/.test(tool), false, 'the export tool names one root only');
  assert.equal(/^\$CiRoots\s*=/m.test(tool), false, 'no constant of a second root that nothing reads');
  assert.ok(tool.includes('$InstalledRoot = $ResidentRoot; $InstalledCiRoot = $CarryParent; $TargetCiRoot = $CarryParent'), 'the template functions\' target root is the installed one');
  assert.ok(tool.includes('$FleetFirstInstall = $false') && tool.includes('$CiSweepParents = @($InstalledCiRoot)') && tool.includes("$InstalledSpool = Join-Path $InstalledCiRoot 'formal-spool'"));
});
