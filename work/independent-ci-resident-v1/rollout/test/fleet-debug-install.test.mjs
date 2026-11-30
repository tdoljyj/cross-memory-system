import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../src/canonical.mjs';
import { acceptanceOf } from '../fleet/publish.mjs';
import { releaseAssets } from '../fleet/test/delivery-release-fixture.mjs';
import { git, tempDir } from '../fleet/test/fleet-fixtures.mjs';
import { readTar } from '../fleet/tar.mjs';
import { buildUniversal } from '../fleet/universal.mjs';

const resident = 'work/independent-ci-resident-v1';
const fixture = fileURLToPath(new URL('../fleet/test/test-debug-install.ps1', import.meta.url));
const debugModule = new URL('../fleet/debug-install.mjs', import.meta.url);
const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

test('调试投递使用提交字节，打包后能进调试安装检查，正式入口拒绝调试身份和被改过的包', async t => {
  const now = Date.parse('2026-11-01T00:00:00Z');
  const w = await releaseAssets(t, now);
  const { repo } = w.sourceRepo;
  const request = JSON.parse(await fs.readFile(w.prepared.request, 'utf8'));
  const acceptance = acceptanceOf(request, { decision: randomUUID(), receipt: randomUUID(), acceptedAt: new Date(now).toISOString() });
  const base = await tempDir(t, 'debugbase-');
  for (const { name } of w.assets()) {
    if ((!name.endsWith('.acceptance-request.json') && !name.endsWith('.transport-gzip.json') && !name.endsWith('.tar.gz')) ||
        name.startsWith('role-image-')) await fs.writeFile(path.join(base, name), w.asset(name));
  }
  await fs.writeFile(path.join(base, w.acceptanceName), JSON.stringify(acceptance));

  const payload = `${resident}/rollout/fleet/bootstrap.ps1`;
  await fs.appendFile(path.join(repo, payload), '\n# fixture commit one\n');
  git(repo, '-c', 'core.autocrlf=false', 'add', payload);
  git(repo, 'commit', '-qm', 'update the bootstrap in a second commit');
  const commit = git(repo, 'rev-parse', 'HEAD').toString().trim();
  const committed = await fs.readFile(path.join(repo, payload));
  await fs.appendFile(path.join(repo, payload), '# uncommitted bytes\n');

  const { deliver, comparePayload, readResult } = await import(debugModule.href);
  const target = await tempDir(t, 'debugdrop-');
  await fs.mkdir(path.join(target, 'results'));
  const delivery = await deliver({ repo, commit, base, to: target, out: path.join(base, 'out') });
  assert.equal(delivery.commit, commit);
  const round = delivery.directory;
  assert.deepEqual((await fs.readdir(path.join(target, 'inbox'))).sort(), ['assets', delivery.round]);
  assert.equal((await readResult({ to: target, round: delivery.round })).status, 'FLEET_DEBUG_RESULT_PENDING');
  assert.deepEqual(await fs.readFile(path.join(round, `fleet-node-${delivery.version}.bootstrap.ps1`)), committed);
  const artifact = path.join(round, `fleet-node-${delivery.version}.tar`);
  assert.deepEqual(await fs.readFile(artifact), await fs.readFile(delivery.debugTar));
  const entries = readTar(await fs.readFile(artifact));
  assert.deepEqual(entries.find(e => e.path === `tree/${payload}`).data, committed);

  const installFile = fileURLToPath(new URL('../fleet/install.mjs', import.meta.url));
  const call = (artifactPath, sha, input, from, debug = false) => {
    const run = spawnSync(process.execPath, [installFile, 'first-install-check', '--artifact', artifactPath,
      '--artifact-sha', sha, '--acceptance', input, '--from', from, ...(debug ? ['--debug'] : [])], { encoding: 'utf8' });
    return { exit: run.status, result: JSON.parse(run.stdout) };
  };
  const input = path.join(round, `fleet-node-${delivery.version}.debug.json`);
  assert.equal(Object.hasOwn(JSON.parse(await fs.readFile(input, 'utf8')), 'zeroNodeConsent'), false);
  const consented = spawnSync(process.execPath, [fileURLToPath(debugModule), 'deliver', '--repo', repo, '--commit', commit,
    '--base', base, '--to', target, '--out', path.join(base, 'out'), '--zero-node-consent'], { encoding: 'utf8' });
  assert.equal(consented.status, 0, consented.stdout + consented.stderr);
  const consentDelivery = JSON.parse(consented.stdout);
  const inputName = path.basename(input);
  const consentBytes = await fs.readFile(path.join(consentDelivery.directory, inputName));
  assert.equal(JSON.parse(consentBytes).zeroNodeConsent, true);
  const debugSums = (await fs.readFile(path.join(consentDelivery.directory, 'DEBUGSUMS'), 'utf8')).trimEnd().split(/\r?\n/);
  assert.ok(debugSums.includes(`${sha256(consentBytes)}  ${inputName}`));
  assert.equal(consentDelivery.archiveSha256, delivery.archiveSha256);
  assert.equal(consentDelivery.ciSourceManifestSha256, delivery.ciSourceManifestSha256);
  const snapshot = await tempDir(t, 'debugsnapshot-');
  if (process.platform === 'win32') {
    const run = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fixture, '-Work', snapshot,
      '-Incoming', consentDelivery.directory], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(await fs.readFile(path.join(snapshot, inputName)), consentBytes);
  } else {
    await fs.cp(round, snapshot, { recursive: true });
    const sums = await fs.readFile(path.join(round, `fleet-node-${delivery.version}.first-install.SHA256SUMS`), 'utf8');
    for (const line of sums.trimEnd().split('\n')) await fs.copyFile(path.join(target, 'inbox', 'assets', line.slice(0, 64)), path.join(snapshot, line.slice(66)));
  }
  assert.equal(call(artifact, delivery.archiveSha256, input, snapshot, true).result.status, 'FIRST_INSTALL_INPUTS_ACCEPTED');
  const consentInput = path.join(consentDelivery.directory, inputName);
  assert.equal(call(artifact, delivery.archiveSha256, consentInput, snapshot, true).result.status, 'FIRST_INSTALL_INPUTS_ACCEPTED');
  const invalidConsent = path.join(target, 'invalid-consent.json');
  await fs.writeFile(invalidConsent, JSON.stringify({ ...JSON.parse(consentBytes), zeroNodeConsent: 'true' }));
  assert.equal(call(artifact, delivery.archiveSha256, invalidConsent, snapshot, true).result.code, 'FLEET_DEBUG_INPUT_REFUSED');
  const formalWithConsent = path.join(target, 'formal-with-consent.json');
  await fs.writeFile(formalWithConsent, JSON.stringify({ ...acceptance, zeroNodeConsent: true }));
  assert.equal(call(artifact, delivery.archiveSha256, formalWithConsent, snapshot).result.code, 'FLEET_ACCEPTANCE_REFUSED');
  assert.equal(call(artifact, delivery.archiveSha256, input, round).result.code, 'FLEET_ACCEPTANCE_REFUSED');
  const tampered = path.join(base, `${w.tag}.tar`);
  await fs.appendFile(tampered, 'tampered');
  const refused = call(tampered, acceptance.archive_sha256, path.join(base, w.acceptanceName), base);
  assert.equal(refused.exit, 1);
  assert.equal(refused.result.code, 'FLEET_ARTIFACT_SHA_MISMATCH');
  if (process.platform === 'win32') {
    const run = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fixture,
      '-Work', snapshot, '-TamperedAssets', base], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stderr);
    const result = JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1));
    assert.equal(result.code, 'ASSET_HASH_MISMATCH', JSON.stringify(result));
    assert.equal(result.detail, path.basename(tampered));
  }

  const formal = await buildUniversal({ repo, commit, version: 'g000027', out: path.join(base, 'formal') });
  const installed = { status: 'FLEET_DEBUG_INSTALLED', commit, archiveSha256: delivery.archiveSha256 };
  const parity = await comparePayload(delivery.debugTar, formal.tar, installed);
  assert.equal(parity.status, 'FLEET_DEBUG_PAYLOAD_MATCH');
  assert.deepEqual(parity.metadata.map(e => e.path), ['universal-manifest.json']);
  await assert.rejects(comparePayload(delivery.debugTar, formal.tar, { ...installed, archiveSha256: '0'.repeat(64) }),
    { code: 'FLEET_DEBUG_COMPARE_RESULT_MISMATCH' });
  await assert.rejects(comparePayload(delivery.debugTar, formal.tar, { ...installed, evidenceDirectory: 'verified-prior-install' }),
    { code: 'FLEET_DEBUG_COMPARE_RESUMED_INSTALL' });
  await assert.rejects(comparePayload(artifact, w.build.tar), { code: 'FLEET_DEBUG_PAYLOAD_CHANGED' });
});

test('管理员循环只消费完整投递一次，失败后还能消费下一轮', { skip: process.platform !== 'win32' }, async t => {
  const dir = await tempDir(t, 'debugloop-');
  const fixture = fileURLToPath(new URL('../fleet/test/test-debug-install.ps1', import.meta.url));
  const run = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fixture, '-Work', dir], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /DEBUG_ROUNDS_VERIFIED/);
  const { readResult } = await import(debugModule.href);
  const result = await readResult({ to: dir, round: 'round-' + '2'.repeat(32) });
  assert.equal(result.status, 'FLEET_DEBUG_INSTALLED');
  assert.equal(result.commit, 'a'.repeat(40));
});

test('重装准备按伴随账户记录检查外部 VHDX 目录', { skip: process.platform !== 'win32' }, async t => {
  const dir = await tempDir(t, 'debugtarget-');
  const fixture = fileURLToPath(new URL('../fleet/test/test-debug-install.ps1', import.meta.url));
  const run = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fixture, '-Work', dir, '-HostTarget'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

for (const [name, mode] of [
  ['交付证据 T5a：正式与调试重装共用回岗步骤和失败收口', '-SharedReturn'],
  ['交付证据 T5b：步骤表 AST 只按生命周期模式选择步骤', '-SharedStepsAst'],
  ['伴随账户专用 WSL 清理无需 S4U，并校验磁盘和注销续跑', '-CompanionCleanup'],
  ['已完成清理的调试轮补删旧 VHDX 目录并拒绝共享路径和未知内容', '-CleanupCompleteResume'],
  ['调试清单仅在本轮显式同意时允许零节点摘牌，已经确认的同一次排空可续跑', '-ZeroNodeConsentRound'],
  ['同一包只变更停摆同意时沿用清理和验证进度', '-ConsentResume'],
  ['调试失败明细可经既有会话回传，包含异常位置和过滤后的日志尾部', '-FailureDetails'],
  ['调试子进程提前退出或抛错仍向旧会话返回步骤、拒绝码和证据', '-ChildExit'],
  ['更换常驻代码时重新清点失败回落后已导入的伴随发行版', '-ImportedReinstall'],
  ['伴随切换重投保留原安装身份和暂停证据，只续跑未通过的切换', '-CompanionResume'],
  ['重装修复受信产品目录的旧 ACL 并复核，首次安装继续拒绝', '-HostAcl'],
  ['清理前和续跑时均拒绝损坏的伴随发行版暂存记录', '-CarryShape'],
]) {
  test(name, { skip: process.platform !== 'win32' }, async t => {
    const dir = await tempDir(t, 'debug-diag-');
    const fixture = fileURLToPath(new URL('../fleet/test/test-debug-install.ps1', import.meta.url));
    const run = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fixture, '-Work', dir, mode], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
}

for (const [mode, name] of [
  ['classify', '正式升级使旧伴随续跑过时，同归档和新归档都退回重装入口'],
  ['refuse', '伴随续跑拒绝篡改并报告所有可验证的字段差异'],
  ['handoff', '受保护的正式后继重装交接沿用本地进度并独立排空'],
  ['generate', '过时重装生成入口：预检一次报全，生成的批准文件与资产走完未改的正式路径，绑定后原样复用'],
]) {
  test(name, { skip: process.platform !== 'win32' }, async t => {
    const dir = await tempDir(t, 'debug-stale-');
    const fixture = fileURLToPath(new URL('../fleet/test/test-debug-install.ps1', import.meta.url));
    const run = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fixture, '-Work', dir, '-StaleResume', mode], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
}
