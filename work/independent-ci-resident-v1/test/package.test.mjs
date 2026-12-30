import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { PACKAGE_CONTRACT, UPGRADER_CONFIG_CONTRACT, buildPackage, importClosure, upgraderCopy } from '../tools/build-package.mjs';
import * as packageTool from '../tools/build-package.mjs';
import { selectSuites } from '../../../scripts/ci/ci-required-selection.mjs';
import { installedIntegrity } from '../src/service-ports.mjs';
import { validatePolicy } from '../src/policy.mjs';
import { canonicalJson, sha256 } from '../src/canonical.mjs';
import { readBounded } from '../src/store.mjs';
import { nodeProfileSha256 } from '../src/node-profile.mjs';
import { tempRoot } from './helpers.mjs';
import { CLOUD_APP_DIRS, CLOUD_APP_OLD, cloudPathOnDisk } from '../src/cloud-app-dir.mjs';
// Test-only use of the Source v2 record assembler and bridge manifest (the resident never imports them).
import { fixtureRecord } from '../../actions-hosted-migration/independent-ci-v1/test/resident-v2-fixtures.mjs';
import { writeRecord } from '../../actions-hosted-migration/independent-ci-v1/src/resident-v2/prepare-record.mjs';
import { bridgeManifest } from '../../actions-hosted-migration/independent-ci-v1/worker/protected-job-bridge-v4/bridge-manifest.mjs';
// Test-only use of the upgrader's package reader (B1): a package this tool builds must be one the upgrader reads.
import { validatePackageManifest } from '../upgrader/src/package.mjs';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CI = path.resolve(HERE, '..', 'actions-hosted-migration', 'independent-ci-v1');
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BRIDGE = 'work/actions-hosted-migration/independent-ci-v1/worker/protected-job-bridge-v4';
// 续期合同只有服务端这一份（D2c 裁定 B1）：包构建时取它，常驻树里没有副本。
// In its old (canonical) form, as RESIDENT_EXTERNAL writes it; read from whichever app directory the checkout has (B5).
const SERVER_CONTRACT = 'apps/clued-cloud/worker/ci-connection-renew.contract.json';
const BRIDGE_FILES = ['boundary.mjs', 'formal-spool-acl.ps1', 'issue-job.mjs', 'linux-worker.mjs', 'mailbox.mjs', 'protocol.mjs', 'relay-public.ps1', 'relay-record.mjs', 'signed-result.mjs', 'windows-issuer.mjs'];

test('the install package is assembled create-only, pins every file and binds policy to both manifests and the record', async t => {
  const root = await tempRoot(t);
  const node = path.join(root, 'node.exe');
  await fs.writeFile(node, 'not really node');
  const record = path.join(root, 'record');
  const fx = fixtureRecord();
  writeRecord(record, { files: fx.files, recordManifest: fx.recordManifest });
  const out = path.join(root, 'pkg');
  const profile = JSON.parse(fx.files['acceptance.json']).node;
  const policyInput = JSON.parse(await fs.readFile(path.join(HERE, 'config', 'policy.example.json'), 'utf8'));
  policyInput.node = profile; policyInput.nodeProfileSha256 = nodeProfileSha256(profile);
  policyInput.companion.userSid = profile.ownerSid; policyInput.linux.distribution = profile.wslDistribution;
  const companionInput = JSON.parse(await fs.readFile(path.join(HERE, 'config', 'companion.example.json'), 'utf8'));
  Object.assign(companionInput.companion, { node: profile, nodeProfileSha256: nodeProfileSha256(profile), distribution: profile.wslDistribution });
  const policyFile = path.join(root, 'policy.json'), companionFile = path.join(root, 'companion.json');
  await fs.writeFile(policyFile, JSON.stringify(policyInput)); await fs.writeFile(companionFile, JSON.stringify(companionInput));
  const pins = [{ installedPath: '/var/lib/whimwren-independent-ci/toolchain-build-legacy-v1/node', sha256: 'c'.repeat(64) }];
  const sourceFiles = ['work/actions-hosted-migration/independent-ci-v1/src/resident-v2/derive-batch.mjs', ...BRIDGE_FILES.map(n => `${BRIDGE}/${n}`)];
  const r = await buildPackage({ out, policyFile, companionFile, nodeExe: node,
    recordDir: record, sourceRoot: REPO_ROOT, sourceFiles, linuxExternalPins: pins });
  assert.equal(r.ciSourceManifestSha256, fx.recordManifest.sourceManifestSha256);
  const linux = JSON.parse(await fs.readFile(path.join(out, 'linux', 'manifest.json'), 'utf8'));
  assert.ok(linux.files.every(f => f.installedPath.startsWith('/')), 'Linux pins name installed paths');
  assert.ok(linux.files.some(f => f.installedPath === '/etc/systemd/system/whimwren-ci-worker@.service'));
  assert.ok(linux.files.some(f => f.installedPath.endsWith('/node')), 'external entry points are pinned too');
  assert.ok(!linux.files.some(f => f.installedPath.endsWith('whimwren-ci-install-source-v2')), 'the one-time Source v2 installer is not a unit-guard pin');
  assert.match(r.linuxSourceV2InstallerSha256, /^[0-9a-f]{64}$/);
  assert.equal(r.linuxSourceV2InstallerSha256, sha256(await fs.readFile(path.join(out, 'linux', 'bin', 'whimwren-ci-install-source-v2'))));
  assert.equal(r.packageManifestSha256, sha256(await fs.readFile(path.join(out, 'package-manifest.json'))));
  const pkg = JSON.parse(await fs.readFile(path.join(out, 'package-manifest.json'), 'utf8'));
  const shape = /^(?:(?:resident|source)\\[0-9a-f]{64}(?:\\[A-Za-z0-9_.@-]+)+|(?:config|runtime|bin|helpers|record)\\[A-Za-z0-9_.@-]+)$/;
  for (const f of pkg.files) {
    assert.equal(sha256(await fs.readFile(path.join(out, f.path))), f.sha256, f.path);
    assert.match(f.target, shape, 'every target fits the install script allow-list');
  }
  assert.ok(pkg.files.some(f => f.target.endsWith('\\windows\\rearm-resident.ps1')), 'elevated scripts are installed into the admin-only copy');
  // PR-A (task 53326f79): executor.mjs went with the old road; the package still carries every module the slimmed resident has.
  assert.ok(pkg.files.some(f => f.target === ['resident', r.residentManifestSha256, 'src', 'pause-store.mjs'].join('\\')));
  for (const parts of [['src', 'wsl-client.mjs'], ['windows', 'wsl-client.ps1']]) {
    assert.ok(pkg.files.some(f => f.target === ['resident', r.residentManifestSha256, ...parts].join('\\')), 'the runtime and its WSL trust validator belong to the same pinned generation');
  }
  const brokerSource = pkg.files.find(f => f.target === 'bin\\SwapBroker.cs');
  const installedManifest = JSON.parse(await fs.readFile(path.join(out, 'config', 'resident-installed-manifest.json')));
  const policyFilePath='windows/ci-connection-renew.contract.json';
  const installedPolicy=installedManifest.files.filter(f=>f.path===policyFilePath);
  assert.equal(installedPolicy.length, 1, '续期合同在 Broker 所属代次的清单里有且只有一行');
  const copy=await fs.readFile(path.join(out,'resident',policyFilePath));
  assert.equal(sha256(copy),installedPolicy[0].sha256);
  assert.deepEqual(copy,await fs.readFile(path.join(REPO_ROOT,...cloudPathOnDisk(REPO_ROOT, SERVER_CONTRACT).split('/'))), '包内合同字节等于服务端文件');
  assert.equal(pkg.files.filter(f=>f.target===['resident',r.residentManifestSha256,'windows','ci-connection-renew.contract.json'].join('\\')).length, 1);
  await assert.rejects(fs.access(path.join(HERE,...policyFilePath.split('/'))), '常驻树里不存第二份续期合同');
  const compiledSource = installedManifest.files.find(f => f.path === 'windows/SwapBroker.cs');
  assert.equal(brokerSource.sha256, compiledSource.sha256);
  assert.equal(compiledSource.sha256, sha256(await fs.readFile(path.join(HERE, 'windows/SwapBroker.cs'))));
  assert.ok(!installedManifest.files.some(f => f.path.endsWith('/replace-ci-token.ps1')));
  // S5/S12: the Source sits under the record's CI Source manifest hash; the record is admin-only in record\
  assert.ok(pkg.files.some(f => f.target === ['source', r.ciSourceManifestSha256, ...sourceFiles[0].split('/')].join('\\')));
  for (const n of ['installation.json', 'acceptance.json', 'source-manifest.json', 'signers.json', 'record-manifest.json']) assert.ok(pkg.files.some(f => f.target === `record\\${n}`), n);
  assert.equal(pkg.files.some(f => f.target.startsWith('helpers\\')), false, 'no prebuilt helper: the generic helper is compiled at install');
  const policy = validatePolicy(JSON.parse(await fs.readFile(path.join(out, 'config', 'policy.json'), 'utf8')));
  assert.equal(policy.residentManifestSha256, r.residentManifestSha256);
  assert.equal(policy.sourceManifestSha256, r.sourceManifestSha256);
  assert.equal(policy.ciSourceManifestSha256, r.ciSourceManifestSha256);
  const companion = JSON.parse(await fs.readFile(path.join(out, 'config', 'companion.json'), 'utf8'));
  assert.equal(companion.status.node, profile.nodeName, 'the PR-page node name is bound to the same installed profile');
  assert.equal(companion.companion.nodeProfileSha256, fx.recordManifest.nodeProfileSha256);
  assert.ok(companion.companion.relayScript.includes(r.ciSourceManifestSha256));
  // the generated bridge manifest is the one bridge-manifest.mjs computes over the same bytes
  assert.equal(companion.companion.bridgeManifestSha256, bridgeManifest(path.join(REPO_ROOT, ...BRIDGE.split('/'))).sha256);
  assert.equal(r.bridgeManifestSha256, companion.companion.bridgeManifestSha256);
  // The service's own integrity check accepts exactly this layout.
  const integrity = await installedIntegrity({
    sourceRoot: path.join(out, 'source'), sourceManifest: path.join(out, 'config', 'source-installed-manifest.json'),
    residentRoot: path.join(out, 'resident'), residentManifest: path.join(out, 'config', 'resident-installed-manifest.json'),
  })();
  assert.deepEqual(integrity, { ok: true, sourceManifestSha256: r.sourceManifestSha256, residentManifestSha256: r.residentManifestSha256 });
  await assert.rejects(buildPackage({ out, policyFile: 'x', companionFile: 'y', nodeExe: node, recordDir: record }), { code: 'EEXIST' });
  void CI;
});

// ---- package /4 (in-place upgrade channel, Task 018da927, DESIGN §34) ----

async function inputs(t) {
  const root = await tempRoot(t);
  const node = path.join(root, 'node.exe');
  await fs.writeFile(node, 'not really node');
  const record = path.join(root, 'record');
  const fx = fixtureRecord();
  writeRecord(record, { files: fx.files, recordManifest: fx.recordManifest });
  const profile = JSON.parse(fx.files['acceptance.json']).node;
  const policyInput = JSON.parse(await fs.readFile(path.join(HERE, 'config', 'policy.example.json'), 'utf8'));
  policyInput.node = profile; policyInput.nodeProfileSha256 = nodeProfileSha256(profile);
  policyInput.companion.userSid = profile.ownerSid; policyInput.linux.distribution = profile.wslDistribution;
  const companionInput = JSON.parse(await fs.readFile(path.join(HERE, 'config', 'companion.example.json'), 'utf8'));
  Object.assign(companionInput.companion, { node: profile, nodeProfileSha256: nodeProfileSha256(profile), distribution: profile.wslDistribution });
  const policyFile = path.join(root, 'policy.json'), companionFile = path.join(root, 'companion.json');
  await fs.writeFile(policyFile, JSON.stringify(policyInput)); await fs.writeFile(companionFile, JSON.stringify(companionInput));
  const upgraderConfigFile = path.join(root, 'upgrader.json');
  await fs.writeFile(upgraderConfigFile, JSON.stringify({ contract: UPGRADER_CONFIG_CONTRACT, node: profile.nodeName, nodeProfileSha256: nodeProfileSha256(profile), ownerSid: profile.ownerSid,
    root: 'C:\\ProgramData\\WhimwrenIndependentCI\\resident', supabaseUrl: 'https://example.invalid', publishableKey: 'sb_publishable_test', confirmOrigin: 'https://example.invalid',
    tokenFile: 'C:\\ProgramData\\WhimwrenIndependentCI\\resident\\secrets\\resident-upgrade.token', timeouts: {}, keepUpgradeOrdinals: 3 }));
  const bundle = path.join(root, 'source.bundle');
  await fs.writeFile(bundle, 'a git bundle stand-in');
  return { root, node, record, profile, policyInput, policyFile, companionFile, upgraderConfigFile, bundle };
}

// Eval is the child entry point, so importing a packaged entry only links and evaluates its module.
const importGeneration = String.raw`
  import { readdirSync, realpathSync } from 'node:fs';
  import { registerHooks } from 'node:module';
  import path from 'node:path';
  import { fileURLToPath, pathToFileURL } from 'node:url';

  const root = realpathSync(process.argv[1]);
  const relative = url => path.relative(root, fileURLToPath(url));
  function requireInside(url, parent, specifier) {
    const rel = relative(url);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error('PACKAGE_IMPORT_OUTSIDE_GENERATION: ' + relative(parent) + ' -> ' + specifier);
    }
  }
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if (parent?.startsWith('file:') && (specifier.startsWith('./') || specifier.startsWith('../'))) {
        requireInside(new URL(specifier, parent), parent, specifier);
      }
      const resolved = nextResolve(specifier, context);
      if (resolved.url.startsWith('file:')) requireInside(resolved.url, parent, specifier);
      return resolved;
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url.startsWith('file:') && loaded.format === 'module') {
        // Include literal dynamic imports in functions that are deliberately not called here.
        for (const [, , specifier] of String(loaded.source).matchAll(/\bimport\s*\(\s*(['"\x60])(\.{1,2}\/[^'"\x60\\]*)\1\s*[,)]/g)) {
          requireInside(new URL(specifier, url), url, specifier);
        }
      }
      return loaded;
    },
  });

  const modules = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.mjs'))
    .map(entry => path.join(entry.parentPath, entry.name)).sort();
  for (const file of modules) {
    try {
      await import(pathToFileURL(file).href);
    } catch (error) {
      throw new Error(path.relative(root, file) + ': ' + (error.code ? error.code + ': ' : '') + error.message, { cause: error });
    }
  }
  console.log('Imported ' + modules.length + ' modules');
`;

async function checkGenerationImports(runtime, generation) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !['NODE_OPTIONS', 'NODE_PATH'].includes(key.toUpperCase())));
  const { stdout } = await promisify(execFile)(runtime, ['--input-type=module', '--eval', importGeneration, generation],
    { cwd: generation, env, windowsHide: true });
  assert.match(stdout, /^Imported [1-9][0-9]* modules\r?\n$/);
}

test('installed generations import every module with their packaged runtime', async t => {
  const i = await inputs(t);
  const out = path.join(i.root, 'pkg');
  const built = await buildPackage({ out, policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: process.execPath,
    recordDir: i.record, freshInstall: true, upgraderConfigFile: i.upgraderConfigFile });
  const pkg = JSON.parse(await fs.readFile(path.join(out, 'package-manifest.json'), 'utf8'));
  const installed = path.join(i.root, 'installed');
  for (const file of pkg.files) {
    const target = path.join(installed, ...file.target.split('\\'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(out, ...file.path.split('/')), target);
  }
  await checkGenerationImports(path.join(installed, 'runtime', 'node.exe'), path.join(installed, 'resident', built.residentManifestSha256));
  await checkGenerationImports(path.join(installed, 'upgrader', 'runtime', 'node.exe'), path.join(installed, 'upgrader', built.upgraderManifestSha256));
  // The installer also runs the fingerprint helper in a scratch directory with only the tool and Node.
  const fingerprintWork = path.join(i.root, 'fingerprint');
  await fs.mkdir(fingerprintWork);
  await fs.copyFile(path.join(out, 'resident', 'tools', 'secret-fingerprint.mjs'), path.join(fingerprintWork, 'secret-fingerprint.mjs'));
  const fingerprintNode = path.join(fingerprintWork, 'node.exe');
  await fs.copyFile(path.join(out, 'runtime', 'node.exe'), fingerprintNode);
  await checkGenerationImports(fingerprintNode, fingerprintWork);
});

test('generation import check rejects missing modules, existing outside modules and lazy relative escapes', async t => {
  const root = await tempRoot(t);
  const generation = path.join(root, 'generation');
  await fs.mkdir(generation);
  await fs.writeFile(path.join(root, 'outside.mjs'), 'export const value = 1;\n');
  const entry = path.join(generation, 'entry.mjs');
  for (const [source, error] of [
    ["import './missing.mjs';", /entry\.mjs: ERR_MODULE_NOT_FOUND/],
    ["export { value } from '../outside.mjs';", /PACKAGE_IMPORT_OUTSIDE_GENERATION: entry\.mjs -> \.\.\/outside\.mjs/],
    ["export const deferred = () => import('../outside.mjs');", /PACKAGE_IMPORT_OUTSIDE_GENERATION: entry\.mjs -> \.\.\/outside\.mjs/],
  ]) {
    await fs.writeFile(entry, source);
    await assert.rejects(checkGenerationImports(process.execPath, generation), { stderr: error });
  }
});

// 旧列车残留（task a423a4fe）：节点 policy 合同里的 train 段已删。已装节点的 policy 仍带它，通用升级把它原样交给 build-package；
// 新代码读到即丢弃，不再注入车队值。
async function v10PolicyFor(i) {
  const v10 = JSON.parse(await fs.readFile(path.join(HERE, 'config', 'policy.v10.example.json'), 'utf8'));
  Object.assign(v10, { node: i.policyInput.node, nodeProfileSha256: i.policyInput.nodeProfileSha256 });
  v10.companion.userSid = i.policyInput.companion.userSid; v10.linux.distribution = i.policyInput.linux.distribution;
  return v10;
}
const OLD_TRAIN_V7 = { enabled: 'shadow', nonFrontRuns: true, maintenanceEveryMs: 600_000, maintenanceMaxPerDay: 200 };
const OLD_TRAIN = { enabled: 'on', nonFrontRuns: true, maintenanceEveryMs: 600_000, maintenanceMaxPerDay: 200, slotHardCapMinutes: 120,
  frontBatchBudgetMs: 3_600_000, sweepFreshMs: 900_000, fullSweepMaxMs: 21_600_000, sweep: 'audit', landing: 'push' };

test('package: a policy input that carries the old train block builds a policy without train that passes validatePolicy', async t => {
  const i = await inputs(t);
  const v10 = await v10PolicyFor(i);
  const policyFile = path.join(i.root, 'policy-with-train.json'), out = path.join(i.root, 'pkg-with-train');
  await fs.writeFile(policyFile, JSON.stringify({ ...v10, train: OLD_TRAIN }));
  await buildPackage({ out, policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record });
  const built = JSON.parse(await fs.readFile(path.join(out, 'config', 'policy.json'), 'utf8'));
  assert.equal(Object.hasOwn(built, 'train'), false);
  assert.doesNotThrow(() => validatePolicy(built));
});

test('policy: a /10 policy without a train block passes validatePolicy', async t => {
  const i = await inputs(t);
  const v10 = await v10PolicyFor(i);
  assert.equal(Object.hasOwn(v10, 'train'), false, 'the example carries no train block');
  assert.doesNotThrow(() => validatePolicy(v10));
});

// Whimwren rename, round C: no node carries a policy or companion configuration of before the rename, so only the Whimwren
// contract names are read; the pre-rename names are refused like any other unknown contract.
test('policy and companion configuration: only the Whimwren contract names are read, any other is refused', async () => {
  const policy = JSON.parse(await fs.readFile(path.join(HERE, 'config', 'policy.v10.example.json'), 'utf8'));
  assert.equal(policy.contract, 'whimwren.independent-ci.resident-policy/10');
  assert.ok(validatePolicy(policy).roleProbe, 'the /10 policy keeps its roleProbe');
  assert.throws(() => validatePolicy({ ...policy, contract: 'other.independent-ci.resident-policy/10' }), { code: 'POLICY_KEYS_INVALID' });
  assert.throws(() => validatePolicy({ ...policy, contract: 'whimwren.independent-ci.resident-policy/11' }));
  const companion = JSON.parse(await fs.readFile(path.join(HERE, 'config', 'companion.example.json'), 'utf8')).companion;
  assert.equal(companion.contract, 'whimwren.independent-ci.resident-companion-config/2');
  const { validateCompanionConfig } = await import('../src/companion.mjs');
  assert.equal(validateCompanionConfig(companion).contract, 'whimwren.independent-ci.resident-companion-config/2');
  assert.throws(() => validateCompanionConfig({ ...companion, contract: 'other.independent-ci.resident-companion-config/2' }), { code: 'COMPANION_CONFIG_CONTRACT_INVALID' });
  assert.throws(() => validateCompanionConfig({ ...companion, contract: 'whimwren.independent-ci.resident-companion-config/3' }), { code: 'COMPANION_CONFIG_CONTRACT_INVALID' });
});

test('policy: an installed old policy that still carries train still passes validatePolicy (the compatibility surface is unchanged)', async t => {
  const i = await inputs(t);
  const v10 = await v10PolicyFor(i);
  for (const withTrain of [{ ...v10, train: OLD_TRAIN }, { ...i.policyInput, train: OLD_TRAIN_V7 }]) {
    assert.doesNotThrow(() => validatePolicy(withTrain));
  }
});

test('policy: validatePolicy drops the old train block from the policy it returns', async t => {
  const i = await inputs(t);
  const v10 = await v10PolicyFor(i);
  for (const withTrain of [{ ...v10, train: OLD_TRAIN }, { ...i.policyInput, train: OLD_TRAIN_V7 }]) assert.equal(Object.hasOwn(validatePolicy(withTrain), 'train'), false);
});

// DESIGN §76: every installed node's policy still carries `relay` and its companion.json `hints` (the removed hosted relay); the generic
// upgrade hands both back to build-package unchanged (rollout/fleet/install.mjs#configInputsFor), and the package leaves them out.
test('package: the legacy relay block of an installed policy and companion hints are left out, so the upgrade converges every node', async t => {
  const i = await inputs(t);
  const relay = { enabled: false, roles: ['gitleaks', 'trivy'], wait: { signalMs: 600000, queueMs: 900000, runSlackMs: 600000, totalMs: 3600000, pollMs: 60000,
    jobTimeoutMs: { gitleaks: 1500000, trivy: 1500000 } } };
  await fs.writeFile(i.policyFile, JSON.stringify({ ...i.policyInput, relay }), { flag: 'w' });
  const companionInput = JSON.parse(await fs.readFile(i.companionFile, 'utf8'));
  await fs.writeFile(i.companionFile, JSON.stringify({ ...companionInput, hints: { enabled: false, ciSourceManifestSha256: 'd'.repeat(64) } }), { flag: 'w' });
  const out = path.join(i.root, 'pkg-legacy');
  await buildPackage({ out, policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record });
  const policy = JSON.parse(await fs.readFile(path.join(out, 'config', 'policy.json'), 'utf8'));
  const companion = JSON.parse(await fs.readFile(path.join(out, 'config', 'companion.json'), 'utf8'));
  assert.equal(Object.hasOwn(policy, 'relay'), false);
  assert.equal(Object.hasOwn(companion, 'hints'), false);
  assert.equal(validatePolicy(policy).ciSourceManifestSha256, policy.ciSourceManifestSha256);
});

test('package /4: layout, state compatibility, acceptance, the Linux section with the upgrade tool, and the upgrader section without its install targets', async t => {
  const i = await inputs(t);
  const out = path.join(i.root, 'pkg');
  const roles = { gitleaks: '1'.repeat(64), trivy: '2'.repeat(64), 'contract-placement': '3'.repeat(64) };
  const r = await buildPackage({ out, policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record,
    stateCompat: { schema: 2, readableBySchemas: [1, 2] }, sourceV2: { commit: 'f'.repeat(40), bundle: i.bundle, rolesDerivedSha256: roles } });
  const bytes = await fs.readFile(path.join(out, 'package-manifest.json'));
  assert.equal(bytes.toString('utf8'), canonicalJson(JSON.parse(bytes.toString('utf8'))) + '\n', 'canonical JSON plus a newline (A1)');
  const pkg = JSON.parse(bytes.toString('utf8'));
  assert.equal(pkg.contract, PACKAGE_CONTRACT);
  assert.equal(PACKAGE_CONTRACT, 'whimwren.independent-ci.resident-package/4');
  assert.deepEqual(Object.keys(pkg).sort(), ['acceptance', 'bridgeManifestSha256', 'ciSourceManifestSha256', 'contract', 'files', 'linux', 'nodeIdentitySha256', 'nodeProfileSha256',
    'residentManifestSha256', 'sourceManifestSha256', 'stateCompat', 'upgrader', 'windowsLayout']);
  assert.equal(pkg.windowsLayout, 'whimwren.independent-ci.resident-layout/1');
  assert.deepEqual(pkg.stateCompat, { schema: 2, readableBySchemas: [1, 2] });
  assert.deepEqual(pkg.acceptance, { decisionRef: i.policyInput.ownerAcceptance.decisionRef });
  assert.equal(pkg.nodeProfileSha256, nodeProfileSha256(i.profile));
  assert.equal(r.packageManifestSha256, sha256(bytes));
  // no install target under upgrader\ in an upgrade package; every target fits the /3 allow-list
  assert.equal(pkg.files.some(f => f.target.startsWith('upgrader\\')), false);
  // the Linux section: the resident manifest's hash, the bundle named apart, every listed file with its size
  assert.equal(pkg.linux.manifestSha256, sha256(await fs.readFile(path.join(out, 'linux', 'manifest.json'))));
  assert.deepEqual(pkg.linux.sourceV2, { commit: 'f'.repeat(40), bundlePath: 'linux/source-v2/source.bundle', bundleSha256: sha256(await fs.readFile(i.bundle)), rolesDerivedSha256: roles });
  const listed = pkg.linux.files.map(f => f.path).sort();
  assert.deepEqual(listed, ['linux/bin/whimwren-ci-install-source-v2', 'linux/bin/whimwren-ci-resident-linux', 'linux/manifest.json', 'linux/systemd/whimwren-ci-archive@.service',
    'linux/systemd/whimwren-ci-worker@.service', 'linux/systemd/whimwren-ci-wsprep@.service', 'linux/upgrade-v2/bin/whimwren-ci-sign-qualification-v2.mjs',
    'linux/upgrade-v2/bin/whimwren-ci-upgrade-linux', 'linux/upgrade-v2/manifest.json']);
  for (const f of pkg.linux.files) {
    const b = await fs.readFile(path.join(out, ...f.path.split('/')));
    assert.deepEqual([sha256(b), b.length], [f.sha256, f.bytes], f.path);
  }
  // the frozen Linux upgrade tool and the signer: the repository's bytes, pinned at their installed paths
  const tool = JSON.parse(await fs.readFile(path.join(out, 'linux', 'upgrade-v2', 'manifest.json'), 'utf8'));
  assert.equal(tool.contract, 'whimwren.independent-ci.linux-upgrade-tool-manifest/1');
  assert.deepEqual(tool.files.map(f => f.installedPath).sort(), ['/opt/whimwren-independent-ci/upgrade-v2/bin/whimwren-ci-sign-qualification-v2.mjs', '/opt/whimwren-independent-ci/upgrade-v2/bin/whimwren-ci-upgrade-linux']);
  assert.equal(r.linuxSignerSha256, sha256(await fs.readFile(path.join(HERE, 'linux', 'bin', 'whimwren-ci-sign-qualification-v2.mjs'))));
  assert.equal(r.linuxUpgradeToolSha256, sha256(await fs.readFile(path.join(HERE, 'linux', 'bin', 'whimwren-ci-upgrade-linux'))));
  // the upgrader section: its manifest over the copy, the same as computed from this tree, its own code and the resident modules it imports only
  const copy = await upgraderCopy(HERE);
  assert.equal(pkg.upgrader.manifestSha256, copy.manifestSha256);
  assert.deepEqual(pkg.upgrader.files, copy.manifest.files);
  const paths = pkg.upgrader.files.map(f => f.path);
  assert.ok(paths.includes('windows/upgrade-apply.ps1') && paths.includes('src/canonical.mjs') && paths.includes('src/upgrade-mailbox.mjs'));
  assert.ok(paths.every(p => /^(?:upgrader\/src|src)\/[A-Za-z0-9_.-]+$/.test(p) || p === 'windows/upgrade-apply.ps1'), 'nothing but the copy');
  assert.equal(paths.includes('src/executor.mjs'), false, 'a resident module the upgrader does not import is not frozen with it');
  for (const f of pkg.upgrader.files) assert.equal(sha256(await fs.readFile(path.join(out, 'upgrader', ...f.path.split('/')))), f.sha256, f.path);
  // a second build of the same tree names the same upgrader (an in-place upgrade compares exactly this hash)
  const again = await buildPackage({ out: path.join(i.root, 'pkg2'), policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record });
  assert.equal(again.upgraderManifestSha256, r.upgraderManifestSha256);
  const pkg2 = JSON.parse(await fs.readFile(path.join(i.root, 'pkg2', 'package-manifest.json'), 'utf8'));
  assert.equal(pkg2.linux.sourceV2, null);
  // the upgrader's own manifest check (B1, upgrader/src/package.mjs; test-only import) takes both manifests as they are
  assert.equal(validatePackageManifest(structuredClone(pkg)).contract, PACKAGE_CONTRACT);
  assert.equal(validatePackageManifest(structuredClone(pkg2)).upgrader.manifestSha256, r.upgraderManifestSha256);
  assert.deepEqual(pkg2.stateCompat, { schema: 1, readableBySchemas: [1] }, 'the default');
});

test('package /4 for a fresh install: the upgrader copy, host source, node and config get their upgrader\\ targets; bad inputs are refused', async t => {
  const i = await inputs(t);
  const out = path.join(i.root, 'pkg');
  const r = await buildPackage({ out, policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record, freshInstall: true, upgraderConfigFile: i.upgraderConfigFile });
  const pkg = JSON.parse(await fs.readFile(path.join(out, 'package-manifest.json'), 'utf8'));
  const m = r.upgraderManifestSha256;
  const up = pkg.files.filter(f => f.target.startsWith('upgrader\\'));
  assert.equal(up.length, pkg.upgrader.files.length + 3);
  for (const f of pkg.upgrader.files) assert.ok(up.some(x => x.target === `upgrader\\${m}\\${f.path.replace(/\//g, '\\')}` && x.sha256 === f.sha256), f.path);
  for (const target of ['upgrader\\bin\\UpgraderServiceHost.cs', 'upgrader\\runtime\\node.exe', 'upgrader\\config\\upgrader.json']) assert.ok(up.some(x => x.target === target), target);
  assert.equal(up.find(x => x.target === 'upgrader\\config\\upgrader.json').sha256, sha256(await fs.readFile(i.upgraderConfigFile)));
  // B2's install allow-list (install-resident.ps1 $TargetShape) takes every target
  const shape = /^(?:(?:resident|source|upgrader)\\[0-9a-f]{64}(?:\\[A-Za-z0-9_.@-]+)+|(?:config|runtime|bin|helpers|record)\\[A-Za-z0-9_.@-]+|upgrader\\(?:config|runtime|bin)\\[A-Za-z0-9_.@-]+)$/;
  for (const f of pkg.files) {
    assert.match(f.target, shape, f.target);
    assert.equal(sha256(await fs.readFile(path.join(out, ...f.path.split('/')))), f.sha256, f.path);
  }
  assert.equal(new Set(pkg.files.map(f => f.target.toLowerCase())).size, pkg.files.length, 'no target twice');
  // refusals
  await assert.rejects(buildPackage({ out: path.join(i.root, 'x1'), policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record, freshInstall: true }), { code: 'PACKAGE_UPGRADER_CONFIG_REQUIRED' });
  await assert.rejects(buildPackage({ out: path.join(i.root, 'x2'), policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record, stateCompat: { schema: 0, readableBySchemas: [] } }), { code: 'PACKAGE_STATE_COMPAT_REFUSED' });
  await assert.rejects(buildPackage({ out: path.join(i.root, 'x3'), policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record,
    sourceV2: { commit: 'f'.repeat(40), bundle: i.bundle, rolesDerivedSha256: { gitleaks: '1'.repeat(64) } } }), { code: 'PACKAGE_SOURCE_V2_INPUT_REFUSED' });
  const badCfg = path.join(i.root, 'bad-upgrader.json');
  await fs.writeFile(badCfg, JSON.stringify({ contract: UPGRADER_CONFIG_CONTRACT, nodeProfileSha256: 'd'.repeat(64) }));
  await assert.rejects(buildPackage({ out: path.join(i.root, 'x4'), policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record, freshInstall: true, upgraderConfigFile: badCfg }), { code: 'PACKAGE_UPGRADER_CONFIG_REFUSED' });
});

// D2c 裁定 B1：续期合同的单一来源在服务端，常驻树里的同名合同会导致构建被拒。
// 外部条目按 RESIDENT_EXTERNAL 的顺序追加，各来源的变更均选中节点套件。
test('常驻包按顺序追加外部条目，变更来源即选中节点套件，重复续期合同被拒', async t => {
  const external = [
    { path: 'windows/ci-connection-renew.contract.json', source: SERVER_CONTRACT },
    { path: 'windows/fleet-file-locks.ps1', source: 'work/independent-ci-resident-v1/reinstall/tools/file-locks.ps1' },
    { path: 'rollout/fleet/delivery-assets.mjs', source: 'work/independent-ci-resident-v1/rollout/fleet/delivery-assets.mjs' },
    { path: 'rollout/fleet/fetch.mjs', source: 'work/independent-ci-resident-v1/rollout/fleet/fetch.mjs' },
    { path: 'rollout/fleet/tar.mjs', source: 'work/independent-ci-resident-v1/rollout/fleet/tar.mjs' },
    { path: 'rollout/fleet/package-lifecycle.ps1', source: 'work/independent-ci-resident-v1/rollout/fleet/package-lifecycle.ps1' },
    // cbe653ca 第 4 步卡点 A、B：Linux 槽的工具与槽档案随本代走（runner-slot.mjs 按相对路径读，WhimwrenRunnerSlots --operator-wsl 读档案）
    { path: 'linux/bin/whimwren-runner-slots', source: 'work/independent-ci-resident-v1/linux/bin/whimwren-runner-slots' },
    { path: 'scripts/ci/self-hosted/node-profiles.json', source: 'scripts/ci/self-hosted/node-profiles.json' },
  ];
  assert.deepEqual(packageTool.RESIDENT_EXTERNAL, external);
  for (const e of packageTool.RESIDENT_EXTERNAL) assert.ok(selectSuites('ci-suites', [e.source]).suites.includes('resident-node'), e.source);
  const i = await inputs(t);
  // B5: the tree holds the cloud app under either directory (a commit before or after the move); the tree's own build-package.mjs
  // takes the contract from the one it has. Each layout once, in its own tree.
  for (const appDir of CLOUD_APP_DIRS) await t.test(`应用目录 ${appDir}`, async () => {
    const at = file => file.startsWith(CLOUD_APP_OLD + '/') ? appDir + file.slice(CLOUD_APP_OLD.length) : file;
    // 与通用包冻结树相同的布局：仓库相对路径，节点上用树里的 build-package.mjs 组包。
    const tree = path.join(i.root, `tree-${path.basename(appDir)}`);
    const res = path.join(tree, 'work', 'independent-ci-resident-v1');
    for (const d of ['src', 'tools', 'windows', 'linux', 'upgrader']) await fs.cp(path.join(HERE, d), path.join(res, d), { recursive: true });
    const server = path.join(tree, ...at(SERVER_CONTRACT).split('/'));
    const externalRows = [];
    for (const e of external) {
      const dest = path.join(tree, ...at(e.source).split('/'));
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(path.join(REPO_ROOT, ...cloudPathOnDisk(REPO_ROOT, e.source).split('/')), dest);
      const bytes = await fs.readFile(dest);
      externalRows.push({ path: e.path, sha256: sha256(bytes), bytes: bytes.length });
    }
    const copied = await import(pathToFileURL(path.join(res, 'tools', 'build-package.mjs')).href);
    const build = name => copied.buildPackage({ out: path.join(i.root, `${name}-${path.basename(appDir)}`), policyFile: i.policyFile, companionFile: i.companionFile, nodeExe: i.node, recordDir: i.record });
    const built = await build('pkg-tree');
    const manifest = JSON.parse(await fs.readFile(path.join(i.root, `pkg-tree-${path.basename(appDir)}`, 'config', 'resident-installed-manifest.json'), 'utf8'));
    const rows = manifest.files.filter(f => f.path === 'windows/ci-connection-renew.contract.json');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sha256, sha256(await fs.readFile(server)), '树里的服务端文件就是包内合同');
    assert.deepEqual(manifest.files.slice(-external.length), externalRows, '外部条目按表中顺序追加');
    // runner-slot.mjs 读的两个相对路径（工具、槽档案）在打出的包里都有，且就是本代的源文件
    const entry = await fs.readFile(path.join(HERE, 'src', 'runner-slot.mjs'), 'utf8');
    const wanted = [...entry.matchAll(/own\('\.\.\/([^']+)'/g)].map(m => m[1]);
    assert.deepEqual(wanted, ['linux/bin/whimwren-runner-slots', 'scripts/ci/self-hosted/node-profiles.json']);
    for (const p of wanted) {
      const row = manifest.files.find(f => f.path === p);
      assert.ok(row, `包内有 ${p}`);
      assert.equal(row.sha256, sha256(await fs.readFile(path.join(tree, ...at(external.find(e => e.path === p).source).split('/')))), p);
    }
    assert.match(built.residentManifestSha256, /^[0-9a-f]{64}$/);
    await fs.copyFile(server, path.join(res, 'windows', 'ci-connection-renew.contract.json'));
    await assert.rejects(build('pkg-duplicate'), { code: 'PACKAGE_RESIDENT_DUPLICATE' });
  });
});

test('升级器副本与节点本机升级序号改名后的冻结通道（命名 PR-C，task b886f783；旧值 5e3589e4…是第 19、20 代节点现装的；归档回收 task 0c51fb42，上一值 d894cfc6…）一致', async () => {
  const { manifestSha256 } = await upgraderCopy();
  // 改这个值等于改冻结通道，节点只能重装，必须走规划。
  // f3333ba4：readBounded 改为按文件实际大小分配（store.mjs 在冻结闭包里），随命名 PR-C 同一次重装上线；上一个值 d894cfc6…（PR-C 的）。
  // 0c51fb42：升级器自行回收升级序号归档（upgrade-ordinals.mjs、machine.mjs 在闭包里），同一次重装；上一个值 736c3e2f…（f3333ba4 合入后）。
  // B7-4b：冻结通道只按 PLAN 2.2“Windows 冻结通道”改 upgrade-apply.ps1 与 upgrader/src/plan.mjs（generated slots 按根品牌推出），
  // machine.mjs 等其余闭包文件不动；随重装上线，上一个值 bced58a1…。
  // B7-4b γ r3：upgrade-apply.ps1 的 Get-CompanionLaunchFacts / Invoke-RestartCompanion 取任务文件夹改按品牌推出
  //（GetFolder('\' + (NodeName 'Whimwren' $Brand))，旧根逐字仍是 '\Whimwren'）；上一个值 bcb3eed3…。
  // B7 常驻程序合约名改 whimwren.independent-ci.*：闭包里的合约名随之改，现无节点装着常驻程序（12-25 核过），随重装上线；上一个值 c7cc4bdb…。
  // B7 已发布版本里的 8 个合约名新写 whimwren、读时新旧都认（闭包里只有 upgrade-apply.ps1 的节点档案读取改成新旧都认），同样随重装上线；上一个值 01b2822a…。
  // B7 常驻程序目录改名（服务、任务、日志、环境变量名改 Whimwren；安装根和包内 Linux 布局名不动），现无节点装着常驻程序，随重装上线；上一个值 c9126dcf…；upgrade-apply.ps1 里的 C:\ProgramData\WhimwrenControl 随安装根留旧名后又重算一次。
  // B7 改名第三轮：安装根改 WhimwrenIndependentCI、删掉旧根迁移和旧名兜底（现无节点装着常驻程序），随重装上线；上一个值 2e2c9385…。
  // B4 改名：闭包里的合约名只剩 whimwren（现无节点装着常驻程序），随重装上线；上一个值 a8643b38…。
  assert.equal(manifestSha256, 'b6180c60385a19d577e95380c79cd6879db9014121bdeb0d792babce55cacf42');
});

// f3333ba4: store.mjs is in the frozen upgrader copy, so this lands with the reinstall of naming PR-C. readBounded allocates the file's own
// size + 1, never the bound + 1 (a reinstall's tar is read with a 512 MiB bound); every refusal keeps its code and reason.
test('readBounded allocates by the actual size of the file, not by the bound, and keeps every refusal', async t => {
  const dir = await tempRoot(t);
  const write = async (name, bytes) => { const file = path.join(dir, name); await fs.writeFile(file, bytes); return file; };
  const small = await write('small.bin', Buffer.from('hello'));
  const grown = await write('grown.bin', Buffer.alloc(100, 7));
  const alloc = t.mock.method(Buffer, 'alloc');
  const bytes = await readBounded(small, 512 * 1024 * 1024, 'T_REFUSED');
  const sizes = alloc.mock.calls.map(call => call.arguments[0]);
  alloc.mock.restore();
  assert.deepEqual([...bytes], [...Buffer.from('hello')]);
  assert.ok(sizes.every(n => n <= 6), `allocations ${sizes}`);
  const refused = async (file, maximum, detail) => {
    const error = await readBounded(file, maximum, 'T_REFUSED').then(() => null, e => e);
    assert.deepEqual([error?.code, error?.detail], ['T_REFUSED', detail]);
  };
  assert.equal((await readBounded(small, 5, 'T_REFUSED')).length, 5, 'size equal to the bound is read');
  await refused(small, 4, 'size');
  await refused(await write('empty.bin', ''), 100, 'empty');
  await refused(dir, 100, 'type');
  // The file grows between the open and the read (a file still being written): the same refusal as before, 'size-changed'.
  const real = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await real(...args);
    const read = handle.read.bind(handle);
    handle.read = async (...a) => { await fs.appendFile(grown, 'more'); return read(...a); };
    return handle;
  });
  await refused(grown, 1000, 'size-changed');
});

test('the upgrader copy follows relative imports only inside src/ and upgrader/src/', async t => {
  const base = await tempRoot(t);
  await fs.mkdir(path.join(base, 'upgrader', 'src'), { recursive: true }); await fs.mkdir(path.join(base, 'src')); await fs.mkdir(path.join(base, 'windows'));
  await fs.writeFile(path.join(base, 'upgrader', 'src', 'a.mjs'), "import { b } from '../../src/b.mjs';\nimport x from './c.mjs';\n");
  await fs.writeFile(path.join(base, 'upgrader', 'src', 'c.mjs'), 'export default 1;\n');
  await fs.writeFile(path.join(base, 'src', 'b.mjs'), "export { d as b } from './d.mjs';\nconst t = new URL('./t.json', import.meta.url);\n");
  await fs.writeFile(path.join(base, 'src', 'd.mjs'), "import fs from 'node:fs';\nexport const d = 1;\n");
  await fs.writeFile(path.join(base, 'src', 't.json'), '{}');
  await fs.writeFile(path.join(base, 'src', 'unused.mjs'), 'export const u = 1;\n');
  await fs.writeFile(path.join(base, 'windows', 'upgrade-apply.ps1'), '# apply\n');
  const c = await upgraderCopy(base);
  assert.deepEqual(c.manifest.files.map(f => f.path), ['src/b.mjs', 'src/d.mjs', 'src/t.json', 'upgrader/src/a.mjs', 'upgrader/src/c.mjs', 'windows/upgrade-apply.ps1']);
  await fs.writeFile(path.join(base, 'upgrader', 'src', 'c.mjs'), "import '../../tools/x.mjs';\n");
  await assert.rejects(upgraderCopy(base), { code: 'PACKAGE_UPGRADER_IMPORT_REFUSED' });
  assert.deepEqual(await importClosure(base, ['src/d.mjs']), ['src/d.mjs']);
});

test('package: the panel trigger is on unless switched off, and only for the panel\'s own repository (a configuration that names another repository is refused)', async t => {
  const i = await inputs(t);
  const roles = { gitleaks: '1'.repeat(64), trivy: '2'.repeat(64), 'contract-placement': '3'.repeat(64) };
  const build = async (name, change) => {
    const companion = JSON.parse(await fs.readFile(i.companionFile, 'utf8'));
    change(companion);
    const file = path.join(i.root, `companion-${name}.json`);
    await fs.writeFile(file, JSON.stringify(companion));
    return buildPackage({ out: path.join(i.root, `pkg-${name}`), policyFile: i.policyFile, companionFile: file, nodeExe: i.node, recordDir: i.record,
      stateCompat: { schema: 2, readableBySchemas: [1, 2] }, sourceV2: { commit: 'f'.repeat(40), bundle: i.bundle, rolesDerivedSha256: roles } });
  };
  await build('default', () => {});
  await assert.rejects(build('other-repo', c => { c.repo = 'tdoljyj/other-repo'; }), { code: 'PACKAGE_PANEL_DISPATCH_REPO_MISMATCH' });
  await assert.rejects(build('bad-key', c => { c.panelDispatch = { workflow: 'x.yml' }; }), { code: 'COMPANION_PANEL_DISPATCH_CONFIG_INVALID' });
  await build('off-other-repo', c => { c.repo = 'tdoljyj/other-repo'; c.panelDispatch = { enabled: false }; });
  const kept = JSON.parse(await fs.readFile(path.join(i.root, 'pkg-off-other-repo', 'config', 'companion.json'), 'utf8'));
  assert.deepEqual(kept.panelDispatch, { enabled: false });
});

// Naming PR-C: the node-local upgrade ordinal rename changes the frozen upgrader copy, so a node installed with the copy of before the
// rename meets UPGRADE_CHANNEL_CHANGE_NEEDS_REINSTALL (rollout/fleet/upgrade.mjs, precheck.mjs) and is moved by a full reinstall.
test('package: the upgrader copy after the upgrade-ordinal rename differs from the pinned old copy (old nodes need a reinstall) and carries the new names only', async () => {
  const OLD_UPGRADER_MANIFEST_SHA256 = '5e3589e46e647836053bc6cbbba270d3495204393edf7c46159dfe3c173669c7';
  const copy = await upgraderCopy(HERE);
  assert.notEqual(copy.manifestSha256, OLD_UPGRADER_MANIFEST_SHA256, 'the frozen copy changed, so installed old copies cannot be upgraded in place');
  const paths = copy.manifest.files.map(f => f.path);
  assert.ok(paths.includes('upgrader/src/upgrade-ordinals.mjs'), 'upgrade-ordinals.mjs is in the frozen copy');
});
