// B7 delta 1s (FABLE revision 41): Source v2 derives its fixed layout from the root the Source itself sits in.
// Both roots are legal; a path under neither (a development tree, a test runner) keeps the legacy root, so every
// constant a node installed in the legacy root derives stays byte-identical to the pre-change literals.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as layout from '../src/resident-v2/layout.mjs';
import * as protectedFiles from '../runtime/protected-files.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEV = path.join(HERE, '..', 'src', 'resident-v2', 'layout.mjs');

const OLD_WIN = 'C:\\ProgramData\\CluedIndependentCI';
const NEW_WIN = 'C:\\ProgramData\\WhimwrenIndependentCI';

// The pre-change literals (layout.mjs at HEAD before B7 delta 1s). Every one must be reproduced exactly when the
// Source is read from the legacy root, or from a development tree.
const LEGACY = Object.freeze({
  brand: 'clued',
  winRoot: OLD_WIN,
  winResident: `${OLD_WIN}\\resident`,
  winRecord: `${OLD_WIN}\\resident\\record`,
  winStage: `${OLD_WIN}\\resident\\stage`,
  winHelpers: `${OLD_WIN}\\resident\\helpers`,
  winSpool: `${OLD_WIN}\\formal-spool`,
  winStateV2: `${OLD_WIN}\\state\\v2`,
  nodeExe: `${OLD_WIN}\\resident\\runtime\\node.exe`,
  linuxRoot: '/opt/clued-independent-ci',
  linuxEtc: '/etc/clued-independent-ci',
  linuxState: '/var/lib/clued-independent-ci',
  linuxSpool: '/var/lib/clued-independent-ci/formal-spool',
  linuxSourceV2: '/opt/clued-independent-ci/source-v2',
  linuxNode: '/var/lib/clued-independent-ci/toolchain-build-legacy-v1/node',
  linuxPolicyDir: '/etc/clued-independent-ci/roles-v3',
  linuxLauncherConfig: '/etc/clued-independent-ci/launcher.json',
  linuxDescriptors: '/mnt/c/ProgramData/CluedIndependentCI/resident/outbox',
});

const WHIMWREN = Object.freeze({
  brand: 'whimwren',
  winRoot: NEW_WIN,
  winResident: `${NEW_WIN}\\resident`,
  winRecord: `${NEW_WIN}\\resident\\record`,
  winStage: `${NEW_WIN}\\resident\\stage`,
  winHelpers: `${NEW_WIN}\\resident\\helpers`,
  winSpool: `${NEW_WIN}\\formal-spool`,
  winStateV2: `${NEW_WIN}\\state\\v2`,
  nodeExe: `${NEW_WIN}\\resident\\runtime\\node.exe`,
  linuxRoot: '/opt/whimwren-independent-ci',
  linuxEtc: '/etc/whimwren-independent-ci',
  linuxState: '/var/lib/whimwren-independent-ci',
  linuxSpool: '/var/lib/whimwren-independent-ci/formal-spool',
  linuxSourceV2: '/opt/whimwren-independent-ci/source-v2',
  linuxNode: '/var/lib/whimwren-independent-ci/toolchain-build-legacy-v1/node',
  linuxPolicyDir: '/etc/whimwren-independent-ci/roles-v3',
  linuxLauncherConfig: '/etc/whimwren-independent-ci/launcher.json',
  linuxDescriptors: '/mnt/c/ProgramData/WhimwrenIndependentCI/resident/outbox',
});

test('brandOfPath: newNode wins, legacy root and any third location (development tree, tests) keep the legacy brand', () => {
  assert.equal(typeof layout.brandOfPath, 'function', 'layout.mjs must export brandOfPath');
  // Windows new root, either separator style and any case
  assert.equal(layout.brandOfPath('C:\\ProgramData\\WhimwrenIndependentCI\\src\\resident-v2\\layout.mjs'), 'whimwren');
  assert.equal(layout.brandOfPath('C:/ProgramData/WhimwrenIndependentCI/runtime/protected-files.mjs'), 'whimwren');
  assert.equal(layout.brandOfPath('c:\\programdata\\whimwrenindependentci\\runtime\\protected-files.mjs'), 'whimwren');
  // Linux new roots
  assert.equal(layout.brandOfPath('/opt/whimwren-independent-ci/source-v2/src/resident-v2/layout.mjs'), 'whimwren');
  assert.equal(layout.brandOfPath('/var/lib/whimwren-independent-ci/x'), 'whimwren');
  assert.equal(layout.brandOfPath('/etc/whimwren-independent-ci/roles-v3'), 'whimwren');
  // Legacy root
  assert.equal(layout.brandOfPath('C:\\ProgramData\\CluedIndependentCI\\src\\resident-v2\\layout.mjs'), 'clued');
  assert.equal(layout.brandOfPath('/opt/clued-independent-ci/source-v2/src/resident-v2/layout.mjs'), 'clued');
  // Third location: the development tree / test runner / arbitrary paths keep the legacy root
  assert.equal(layout.brandOfPath(DEV), 'clued');
  assert.equal(layout.brandOfPath('/home/runner/work/cross-memory-system/actions-hosted-migration/independent-ci-v1/src/resident-v2/layout.mjs'), 'clued');
  assert.equal(layout.brandOfPath('C:\\ProgramData\\ThirdIndependentCI\\src\\layout.mjs'), 'clued');
  assert.equal(layout.brandOfPath(''), 'clued');
  assert.equal(layout.brandOfPath(undefined), 'clued');
  assert.equal(layout.brandOfPath(null), 'clued');
});

test('installRootOf: the root record is a pure function of the source path', () => {
  assert.equal(typeof layout.installRootOf, 'function', 'layout.mjs must export installRootOf');
  assert.deepEqual({ ...layout.installRootOf('C:\\ProgramData\\WhimwrenIndependentCI\\src\\resident-v2\\layout.mjs') }, {
    brand: 'whimwren',
    winRoot: NEW_WIN,
    linuxRoot: '/opt/whimwren-independent-ci',
    linuxState: '/var/lib/whimwren-independent-ci',
    linuxEtc: '/etc/whimwren-independent-ci',
  });
  assert.deepEqual({ ...layout.installRootOf(DEV) }, {
    brand: 'clued',
    winRoot: OLD_WIN,
    linuxRoot: '/opt/clued-independent-ci',
    linuxState: '/var/lib/clued-independent-ci',
    linuxEtc: '/etc/clued-independent-ci',
  });
  assert.ok(Object.isFrozen(layout.installRootOf(DEV)), 'installRootOf returns a frozen record');
});

test('residentLayout: a Source in the legacy root derives every path exactly as before the change', () => {
  assert.equal(typeof layout.residentLayout, 'function', 'layout.mjs must export residentLayout');
  const fromLegacy = layout.residentLayout('C:\\ProgramData\\CluedIndependentCI\\src\\resident-v2\\layout.mjs');
  assert.deepEqual({ ...fromLegacy }, LEGACY);
  // Development tree, test runner and an unrelated location: same legacy result.
  assert.deepEqual({ ...layout.residentLayout(DEV) }, LEGACY);
  assert.deepEqual({ ...layout.residentLayout('/home/runner/work/x/independent-ci-v1/src/resident-v2/layout.mjs') }, LEGACY);
  assert.deepEqual({ ...layout.residentLayout('') }, LEGACY);
});

test('residentLayout: a Source in the Whimwren root derives the Whimwren layout', () => {
  assert.deepEqual({ ...layout.residentLayout('C:\\ProgramData\\WhimwrenIndependentCI\\src\\resident-v2\\layout.mjs') }, WHIMWREN);
  assert.deepEqual({ ...layout.residentLayout('/opt/whimwren-independent-ci/source-v2/src/resident-v2/layout.mjs') }, WHIMWREN);
});

test('the module constants equal the legacy literals when loaded from a development tree', () => {
  assert.equal(layout.ROOT_BRAND, 'clued');
  assert.equal(layout.WIN_ROOT, LEGACY.winRoot);
  assert.equal(layout.WIN_RESIDENT, LEGACY.winResident);
  assert.equal(layout.WIN_RECORD, LEGACY.winRecord);
  assert.equal(layout.WIN_STAGE, LEGACY.winStage);
  assert.equal(layout.WIN_HELPERS, LEGACY.winHelpers);
  assert.equal(layout.WIN_SPOOL, LEGACY.winSpool);
  assert.equal(layout.WIN_STATE_V2, LEGACY.winStateV2);
  assert.equal(layout.NODE_EXE, LEGACY.nodeExe);
  assert.equal(layout.LINUX_STATE, LEGACY.linuxState);
  assert.equal(layout.LINUX_SPOOL, LEGACY.linuxSpool);
  assert.equal(layout.LINUX_SOURCE_V2, LEGACY.linuxSourceV2);
  assert.equal(layout.LINUX_NODE, LEGACY.linuxNode);
  assert.equal(layout.LINUX_POLICY_DIR, LEGACY.linuxPolicyDir);
  assert.equal(layout.LINUX_LAUNCHER_CONFIG, LEGACY.linuxLauncherConfig);
  assert.equal(layout.LINUX_DESCRIPTORS, LEGACY.linuxDescriptors);
  // derived members keep the same shape
  assert.equal(layout.STATE_V2.receipts, `${OLD_WIN}\\state\\v2\\receipts`);
  assert.equal(layout.STATE_V2.trainSweep, `${OLD_WIN}\\state\\v2\\train-sweep`);
  assert.equal(layout.outcomeFile('abc'), `${OLD_WIN}\\state\\v2\\receipts\\outcome-abc.json`);
  assert.equal(layout.LINUX_WSPREP('n1'), '/var/lib/clued-independent-ci/ws-prep-n1');
  // the module's own location decides: this test file is under a development tree, so whimwren
  assert.equal(layout.brandOfPath(fileURLToPath(import.meta.url)), 'clued');
});

test('protected-files: both install roots are accepted as protected, a third root is refused', () => {
  assert.equal(typeof protectedFiles.isProtectedInstallRoot, 'function', 'protected-files.mjs must export isProtectedInstallRoot');
  assert.deepEqual([...protectedFiles.PROTECTED_INSTALL_ROOTS].map(p => p.replace(/\\/g, '/').toLowerCase()).sort(), [
    '/etc/clued-independent-ci',
    '/etc/whimwren-independent-ci',
    'c:/programdata/cluedindependentci',
    'c:/programdata/whimwrenindependentci',
  ]);
  for (const p of [
    'C:\\ProgramData\\CluedIndependentCI',
    'C:\\ProgramData\\WhimwrenIndependentCI',
    'C:\\ProgramData\\WhimwrenIndependentCI\\',
    'c:\\programdata\\whimwrenindependentci',
    'C:/ProgramData/WhimwrenIndependentCI',
    '/etc/clued-independent-ci',
    '/etc/clued-independent-ci/',
    '/etc/whimwren-independent-ci',
  ]) assert.equal(protectedFiles.isProtectedInstallRoot(p), true, `accepted: ${p}`);
  for (const p of [
    'C:\\ProgramData\\ThirdIndependentCI',
    'C:\\ProgramData\\ThirdIndependentCI\\resident',
    '/opt/whimwren-independent-ci',
    '/opt/clued-independent-ci',
    '/etc/whimwren-ci',
    '/home/runner/work/cross-memory-system',
    '',
    undefined,
    null,
  ]) assert.equal(protectedFiles.isProtectedInstallRoot(p), false, `refused: ${p}`);
});

test('protected-files: INSTALL_ROOT is derived from the root this Source sits in (legacy here, development tree)', () => {
  const expected = process.platform === 'win32' ? OLD_WIN : '/etc/clued-independent-ci';
  assert.equal(protectedFiles.INSTALL_ROOT, expected);
  // the derivation is the layout helper's, not a second literal table
  const own = layout.residentLayout(path.join(HERE, '..', 'runtime', 'protected-files.mjs'));
  assert.equal(protectedFiles.INSTALL_ROOT, process.platform === 'win32' ? own.winRoot : own.linuxEtc);
  assert.equal(protectedFiles.INSTALL_ROOT, layout.brandOfPath(fileURLToPath(import.meta.url)) === 'whimwren'
    ? (process.platform === 'win32' ? NEW_WIN : '/etc/whimwren-independent-ci') : expected);
});
