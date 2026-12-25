// Second half of fleet-self-pull.test.mjs, split by run time (task 09841669, PR-D); the shared fixtures are fleet-self-pull-fixtures.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { until } from '../../../../scripts/ci/test-clock-guard.mjs';
import { acceptanceBytes } from '../../src/fleet-acceptance.mjs';
import { serviceLoop } from '../../src/service-main.mjs';
import { reasonsOf } from '../fleet/install.mjs';
import { installHoldReason, ownInstallHold } from '../../src/install-hold.mjs';
import { canonicalJson } from '../../src/canonical.mjs';
import { PAUSE_CONTRACT } from '../../src/pause-kind.mjs';
import { acceptanceOf, REQUEST_CONTRACT } from '../fleet/publish.mjs';
import { CHECKOUT, RES, brokerFixture, fixtureRepo, fleetFacts, git, nodeSite, sha, tempDir } from '../fleet/test/fleet-fixtures.mjs';
import { sha256File } from '../fleet/fetch.mjs';
import { repository, now, json, read, exec, release, sealReinstallAssets, lanes, fixtureLanes, source, current, uploadAcceptance, companionSid, drive, entryRelease, pullReinstall, HOLDS, installHoldFixture, holdTime, sealedTarget } from './fleet-self-pull-fixtures.mjs';

test('封存轮换时旧当班等待、后备不投递，Broker 得到服务端摘牌回执后只升一次', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const release27 = await release(t, fleet, repo, commit, 'g000027');
  const target = uploadAcceptance(release27);
  const node = await nodeSite(t, 'q', fleet, { now });
  const broker = await brokerFixture(t);
  const lane = await fixtureLanes({ node, release: release27, broker });
  const sealed = maintenance => ({ ...target, holder_package: { classification:'previous', maintenance },
    has_other_healthy:true, install_ready:maintenance === 'delisted', operation_id:randomUUID() });
  await lane.probe(sealed('available'),{active:true,otherSources:[null]});
  await drive(lane,3);
  assert.equal((await lane.state()).phase,'WAITING_FOR_HANDOVER');
  await lane.probe(sealed('reserve'));
  await drive(lane,2);
  assert.equal((await lane.state()).phase,'RESERVE');
  assert.equal(lane.submitted.length,0);
  const receipt = sealed('delisted');
  await fs.writeFile(path.join(node.root,'broker','delist.fixture.json'),json(receipt));
  await lane.probe(receipt);
  await drive(lane,8);
  assert.equal(lane.posted.length,1,JSON.stringify(lane.answers));
  assert.equal((await current(node)).upgradeOrdinal,2);
});

test('冻结通道不变，supervisor 必须换代时自动补齐封存重装资产', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const broker = await brokerFixture(t);
  const candidate = await release(t, fleet, repo, commit, 'g000028');
  const target = sealReinstallAssets(candidate);
  async function start(letter, { taskEnabled = true, entryInstalled = true, loadLanes = lanes } = {}) {
    const node = await nodeSite(t, letter, fleet, { now });
    const file = path.join(node.root, 'install', 'install-receipt.json');
    const receipt = await read(file);
    receipt.companionSupervisorSourceSha256 = '1'.repeat(64);
    if (entryInstalled) receipt.fleetReinstallEntrySha256 = sha(Buffer.from('# fixture'));
    const bytes = json(receipt);
    await fs.writeFile(file, bytes);
    const currentFile = path.join(node.root, 'upgrade', 'current.json');
    await fs.writeFile(currentFile, json({ ...await read(currentFile), installReceiptSha256: sha(bytes) }));
    const deliveryRoot = path.join(node.root, 'fleet-delivery');
    if (entryInstalled) {
      await fs.mkdir(deliveryRoot);
      await fs.writeFile(path.join(deliveryRoot, 'interactive.ps1'), '# fixture');
      if (taskEnabled !== null) await fs.writeFile(path.join(deliveryRoot, 'task.fixture.json'), json({ enabled: taskEnabled }));
    }
    await fs.writeFile(path.join(node.root, 'install', 'companion-account.json'), json({
      contract: 'whimwren.independent-ci.companion-account/1',
      companionSid: 'S-1-5-21-1-2-3-2001', operatorSid: 'S-1-5-21-1-2-3-3001',
    }));
    const lane = await fixtureLanes({ node, release: candidate, broker, deliveryRoot, loadLanes });
    await lane.probe({ ...target, holder_package: { classification: 'previous', maintenance: 'available' },
      has_other_healthy: true, reinstall_eligible: true, reinstall_busy: false });
    await drive(lane, 8);
    return { node, deliveryRoot, lane, currentFile };
  }
  const { node, deliveryRoot, lane, currentFile } = await start('s');
  assert.equal(lane.answers[0]?.code, 'COMPANION_SUPERVISOR_NEEDS_REINSTALL');
  assert.deepEqual(await fs.readdir(path.join(node.root, 'upgrade', 'inbox')), []);
  const { byTarget } = await lanes();
  const bundle = byTarget(node.root, target);
  assert.ok(await fs.stat(path.join(bundle, 'reinstall', `${candidate.tag}.bootstrap.ps1`)).catch(() => null),
    '同一封存目标判定需重装后应自动补拉 bootstrap');
  assert.equal(lane.answers[1]?.status, 'FLEET_REINSTALL_PUBLISHED', JSON.stringify(lane.answers));
  const pending = await read(path.join(deliveryRoot, 'pending.json'));
  const installedAssets = path.join(deliveryRoot, pending.requestSha256, pending.operationId, 'assets');
  assert.equal(pending.operatorSid, 'S-1-5-21-1-2-3-3001');
  assert.deepEqual(await fs.readFile(path.join(installedAssets, `${candidate.tag}.bootstrap.ps1`)), candidate.assets.get(`${candidate.tag}.bootstrap.ps1`));
  assert.deepEqual((await fs.readdir(installedAssets)).sort(), [...candidate.assets.keys()]
    .filter(name => !/\.(?:acceptance-request\.json|candidate\.SHA256SUMS)$/.test(name)).sort());
  assert.equal((await lane.state()).reinstall.phase, 'WAITING_FOR_OWNER_SESSION');
  await drive(lane, 3);
  assert.equal(lane.answers.length, 2);

  // 63e31283：Owner 没点到 UAC（Win32 1223）时，同一 target 要在 Owner 离开再回来后自动再问一次。
  const uac = await start('w');
  assert.equal(uac.lane.answers[1]?.status, 'FLEET_REINSTALL_PUBLISHED', JSON.stringify(uac.lane.answers));
  const first = await read(path.join(uac.deliveryRoot, 'pending.json'));
  const claims = path.join(uac.deliveryRoot, 'claims');
  const nonce = randomUUID();
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  await fs.mkdir(claims, { recursive: true });
  await fs.writeFile(path.join(claims, `${first.operationId}.spent.json`), json({ operationId: first.operationId, nonce }));
  await fs.writeFile(path.join(claims, `${first.operationId}.launched.json`), json({ operationId: first.operationId, nonce }));
  await fs.writeFile(path.join(claims, `${first.operationId}.json`),
    json({ operationId: first.operationId, phase: 'PENDING_UAC', code: '', pid: dead, at: new Date(now).toISOString() }));
  await drive(uac.lane, 2);
  assert.equal((await uac.lane.state()).reinstall.phase, 'FAILED', JSON.stringify(await uac.lane.state()));
  assert.equal((await uac.lane.state()).reinstall.code, 'FLEET_REINSTALL_ATTEMPT_INTERRUPTED');
  assert.equal(uac.lane.answers.length, 2, '不明中断仍是终态，不重试');
  await fs.writeFile(path.join(claims, `${first.operationId}.declined.json`),
    json({ operationId: first.operationId, nonce, sessionId: 1, at: new Date(now).toISOString() }));
  await drive(uac.lane, 2);
  assert.equal((await uac.lane.state()).reinstall.phase, 'WAITING_FOR_OWNER_RETURN', JSON.stringify(await uac.lane.state()));
  assert.equal((await uac.lane.state()).reinstall.code, 'UAC_DECLINED');
  assert.equal(uac.lane.answers.length, 2, 'Owner 回来之前不提交新操作');
  const spentBefore = await fs.readFile(path.join(claims, `${first.operationId}.spent.json`));
  const launchedBefore = await fs.readFile(path.join(claims, `${first.operationId}.launched.json`));
  await fs.writeFile(path.join(claims, `${first.operationId}.return.json`),
    json({ operationId: first.operationId, sessionId: 1, at: new Date(now).toISOString() }));
  await drive(uac.lane, 4);
  assert.equal(uac.lane.answers[2]?.status, 'FLEET_REINSTALL_PUBLISHED', JSON.stringify(uac.lane.answers));
  const second = await read(path.join(uac.deliveryRoot, 'pending.json'));
  assert.notEqual(second.operationId, first.operationId, '重试是一个新操作、新 nonce');
  assert.ok(await fs.stat(path.join(uac.deliveryRoot, second.requestSha256, second.operationId, 'assets')).catch(() => null),
    '新操作自带重装资产');
  assert.deepEqual(await fs.readFile(path.join(claims, `${first.operationId}.spent.json`)), spentBefore, '旧操作的 spent 一字不动');
  assert.deepEqual(await fs.readFile(path.join(claims, `${first.operationId}.launched.json`)), launchedBefore, '旧操作的 launched 一字不动');

  // A protected lifecycle terminal still needs this upgrade ordinal's two-sided facts.
  const { operationId, grantId, requestSha256, sourceSha256, nodeId, bindingGeneration } = pending;
  const observedAt = new Date(now).toISOString();
  const receiptSha256 = '9'.repeat(64);
  const next = { ...await read(currentFile), ciSourceManifestSha256: sourceSha256, installReceiptSha256: receiptSha256 };
  await fs.writeFile(currentFile, json(next));
  // d81efffe：真实值——装包脚本已把目标版本写进已装包标记。VERIFYING 不得只凭它收口 CURRENT：还缺 Windows 读回、回归回执与 Linux 实况。
  await fs.mkdir(path.join(node.root, 'config'), { recursive: true });
  await fs.writeFile(path.join(node.root, 'config', 'installed-version.json'),
    json({ installedVersion: { version: 'g000028' }, packageManifestSha256: '0'.repeat(64), installReceiptSha256: '0'.repeat(64) }));
  const resultFile = path.join(path.dirname(installedAssets), 'result.json');
  const result = {
    contract: 'whimwren.independent-ci.fleet-reinstall-result/1', operationId, grantId, requestSha256, sourceSha256,
    nodeId, bindingGeneration, phase: 'COMPLETE', receiptSha256, returnReceiptId: randomUUID(), at: observedAt,
  };
  await fs.writeFile(resultFile, json(result));
  await drive(lane, 1);
  assert.equal((await lane.state()).reinstall.phase, 'VERIFYING', '缺 Windows 读回');
  const probeFile = path.join(node.root, 'broker', 'renew-ci.json');
  await fs.writeFile(probeFile, json({ ...await read(probeFile), delivery: {
    nodeId, bindingGeneration, installReceiptSha256: receiptSha256, upgradeOrdinal: next.upgradeOrdinal,
    windowsSourceSha256: sourceSha256, observedAt,
  } }));
  await drive(lane, 1);
  assert.equal((await lane.state()).reinstall.phase, 'VERIFYING');
  const linuxFile = path.join(node.root, 'upgrade', 'mailbox', 'responses', 'version-facts.json');
  const linuxFacts = {
    contract: 'whimwren.independent-ci.linux-version-facts/2', ciSourceManifestSha256: sourceSha256, upgradeOrdinal: next.linux.upgradeOrdinal,
    staged: null, pinsOk: true, observedAt,
  };
  for (const live of [{ liveMatchesCurrent: null }, {}]) {
    await t.test('项 6：Linux 实况' + (Object.keys(live).length ? '为 null' : '缺字段'), async () => {
      await fs.writeFile(linuxFile, json({ ...linuxFacts, ...live }));
      await drive(lane, 1);
      assert.equal((await lane.state()).reinstall?.phase, 'VERIFYING');
    });
  }
  await fs.writeFile(linuxFile, json({ ...linuxFacts, liveMatchesCurrent: true }));
  await fs.writeFile(resultFile, json({ ...result, returnReceiptId: null }));
  await drive(lane, 1);
  assert.equal((await lane.state()).reinstall.phase, 'VERIFYING', '缺同操作回归回执');
  await fs.writeFile(resultFile, json(result));
  await drive(lane, 1);
  assert.equal((await lane.state()).phase, 'CURRENT');

  await t.test('脚本与安装回执合格，固定任务禁用时不得发布交付', async () => {
    const disabled = await start('v', { taskEnabled: false });
    assert.equal(disabled.lane.answers[1]?.code, 'FLEET_REINSTALL_TASK_READBACK_MISMATCH',
      JSON.stringify(disabled.lane.answers));
    assert.equal((await disabled.lane.state()).reinstall.phase, 'FAILED');
    assert.deepEqual((await fs.readdir(disabled.deliveryRoot)).sort(), ['interactive.ps1', 'task.fixture.json']);
  });
  await t.test('有入口回执时，删除固定任务不得降级为首次接入', async () => {
    const deleted = await start('u', { taskEnabled: null });
    assert.equal(deleted.lane.answers[1]?.code, 'FLEET_REINSTALL_TASK_READBACK_MISMATCH', JSON.stringify(deleted.lane.answers));
    assert.equal((await deleted.lane.state()).reinstall.phase, 'FAILED');
    assert.deepEqual(await fs.readdir(deleted.deliveryRoot), ['interactive.ps1']);
  });
  await t.test('旧代安装回执未登记入口时给出首次接入状态', async () => {
    const legacy = await start('w', { entryInstalled: false, taskEnabled: null });
    assert.equal(legacy.lane.answers[1]?.code, 'FLEET_REINSTALL_ENTRY_NOT_INSTALLED', JSON.stringify(legacy.lane.answers));
    assert.equal((await legacy.lane.state()).reinstall.phase, 'FAILED');
    await assert.rejects(fs.stat(legacy.deliveryRoot), { code: 'ENOENT' });
  });
  await t.test('g29 的自拉实现收到同一封存目标后止于升级拒绝', async t => {
    const commit = '5d6e535b8faf2fc0320e219d455c45d4ef1fb866';
    const module = 'work/independent-ci-resident-v1/src/fleet-self-pull.mjs';
    try { git(CHECKOUT, 'cat-file', '-e', commit); }
    catch { t.skip('浅检出没有 g29 历史对象'); return; }
    const original = pathToFileURL(path.join(CHECKOUT, module));
    // b886f783 PR-B：selfcheck.mjs 已把旧模块 import 的那个版本序号函数换成 versionOrderOf（BigInt 比较键）。
    // 旧模块只拿它做 `>= 25` 与 `!== null` 两处比较，换成新符号后语义一致（BigInt 与数字可比较）；按 package…Of 的形状认，旧名不在这里再写。
    const source = git(CHECKOUT, 'show', commit + ':' + module).toString()
      .replace(/^(import .* from )'(\.{1,2}\/[^']+)';$/gm, (_, prefix, name) => prefix + JSON.stringify(new URL(name, original).href) + ';')
      .replace(/\bpackage\w*Of\b/g, 'versionOrderOf');
    const loadLanes = () => import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    const old = await start('x', { entryInstalled: false, taskEnabled: null, loadLanes });
    assert.equal((await old.lane.state()).phase, 'NEEDS_REINSTALL');
    assert.equal(old.lane.answers.length, 1);
    assert.equal(old.lane.answers[0].code, 'COMPANION_SUPERVISOR_NEEDS_REINSTALL');
    await assert.rejects(fs.stat(path.join(byTarget(old.node.root, target), 'reinstall', candidate.tag + '.bootstrap.ps1')), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(old.deliveryRoot, 'pending.json')), { code: 'ENOENT' });
  });

  const image = [...candidate.assets.keys()].find(name => name.startsWith('role-image-'));
  const imageBytes = candidate.assets.get(image);
  const stored = `sha256-${sha(imageBytes)}.tar.gz`;
  await t.test('镜像只在共享件里：按摘要取到 reinstall 下原名，交付照常发布', async () => {
    candidate.assets.delete(image);
    candidate.store.set(stored, imageBytes);
    try {
      const shared = await start('y');
      assert.equal(shared.lane.answers[1]?.status, 'FLEET_REINSTALL_PUBLISHED', JSON.stringify(shared.lane.answers));
      const staged = path.join(byTarget(shared.node.root, target), 'reinstall', image);
      assert.equal(await sha256File(staged), sha(imageBytes));
      assert.equal((await fs.lstat(staged)).isFile(), true);
      const sharedPending = await read(path.join(shared.deliveryRoot, 'pending.json'));
      const delivered = path.join(shared.deliveryRoot, sharedPending.requestSha256, sharedPending.operationId, 'assets', image);
      assert.deepEqual(await fs.readFile(delivered), imageBytes);
    } finally { candidate.store.clear(); candidate.assets.set(image, imageBytes); }
  });
  await t.test('共享件字节不对即拒，不退回该版 Release', async () => {
    candidate.store.set(stored, Buffer.from('tampered'));
    try {
      const wrong = await start('z');
      assert.equal((await wrong.lane.state()).reinstall.code, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
      assert.equal(wrong.lane.answers.length, 1);
      assert.deepEqual((await fs.readdir(wrong.deliveryRoot)).sort(), ['interactive.ps1', 'task.fixture.json']);
    } finally { candidate.store.clear(); }
  });

  candidate.assets.set(image, Buffer.from('tampered'));
  const changed = await start('t');
  assert.equal((await changed.lane.state()).reinstall.code, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
  assert.equal(changed.lane.answers.length, 1);
  assert.deepEqual((await fs.readdir(changed.deliveryRoot)).sort(), ['interactive.ps1', 'task.fixture.json']);
});

// d81efffe：修前必红。常驻和伴随都不在时，摘牌节点应当由 Broker 自己发起重装。这一轮只搭架子，
// 现码一轮探询只投影 probe.json，所以断言先红在 pending.json 不存在。
test('d81efffe：常驻、伴随都不在时，摘牌节点由 Broker 自己发布重装', { skip: process.platform !== 'win32' }, async t => {
  const fleet = fleetFacts();
  const { repo, commit } = await fixtureRepo(t);
  const broker = await brokerFixture(t);
  const candidate = await release(t, fleet, repo, commit, 'g000028');
  const target = sealReinstallAssets(candidate);
  const node = await nodeSite(t, 'r', fleet, { now });
  // d81efffe 3.4：Broker 的子进程运行现码（连同它相对引用的 rollout/fleet），而不是包装里的假源码。
  const residentRoot = path.join(node.root, 'resident', node.pkg.residentSha);
  await fs.cp(path.join(RES, 'src'), path.join(residentRoot, 'src'), { recursive: true });
  await fs.cp(path.join(RES, 'rollout', 'fleet'), path.join(residentRoot, 'rollout', 'fleet'), { recursive: true });
  const file = path.join(node.root, 'install', 'install-receipt.json');
  const receipt = await read(file);
  receipt.companionSupervisorSourceSha256 = '1'.repeat(64);
  receipt.fleetReinstallEntrySha256 = sha(Buffer.from('# fixture'));
  const receiptBytes = json(receipt);
  await fs.writeFile(file, receiptBytes);
  const currentFile = path.join(node.root, 'upgrade', 'current.json');
  await fs.writeFile(currentFile, json({ ...await read(currentFile), installReceiptSha256: sha(receiptBytes) }));
  const deliveryRoot = path.join(node.root, 'fleet-delivery');
  await fs.mkdir(deliveryRoot, { recursive: true });
  await fs.writeFile(path.join(deliveryRoot, 'interactive.ps1'), '# fixture');
  await fs.writeFile(path.join(deliveryRoot, 'task.fixture.json'), json({ enabled: true }));
  await fs.writeFile(path.join(node.root, 'install', 'companion-account.json'), json({
    contract: 'whimwren.independent-ci.companion-account/1',
    companionSid: 'S-1-5-21-1-2-3-2001', operatorSid: 'S-1-5-21-1-2-3-3001',
  }));
  const fleetTarget = { ...target, other_sources: [], holder_package: { classification: 'previous', maintenance: 'delisted' },
    has_other_healthy: true, reinstall_eligible: true, reinstall_busy: false };
  // 常驻、伴随都不在：没有 state\fleet-pull.json、没有 bundles\fleet-pull、没有 broker\requests。
  for (const gone of [['state', 'fleet-pull.json'], ['bundles', 'fleet-pull'], ['broker', 'requests']])
    await fs.rm(path.join(node.root, ...gone), { recursive: true, force: true });
  await fs.mkdir(path.join(node.root, 'broker'), { recursive: true });
  await fs.writeFile(path.join(node.root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget }));
  for (const gone of [['state', 'fleet-pull.json'], ['bundles', 'fleet-pull'], ['broker', 'requests']])
    await assert.rejects(fs.stat(path.join(node.root, ...gone)), { code: 'ENOENT' }, gone.join('/'));
  // d81efffe 3.2：上一个目标留下的下载缓存（每目标约 520 MB）必须在本次观测后被清掉，只留当前目标。
  const staleCache = path.join(node.root, 'broker', 'fleet-pull', 'cache', '0'.repeat(64));
  await fs.mkdir(staleCache, { recursive: true });
  await fs.writeFile(path.join(staleCache, 'stale.bin'), Buffer.from('stale'));
  const { stdout } = await exec(broker, ['--fleet-probe-cycle-fixture', node.root, new Date(now).toISOString(),
    process.execPath, candidate.url], { windowsHide: true });
  assert.equal(stdout.trim(), 'OK');
  const pending = await read(path.join(deliveryRoot, 'pending.json'));   // 现码红在这一句（ENOENT）
  assert.equal(pending.requestSha256, target.request_sha256);
  // d81efffe 3.2：旧目标的缓存目录已删，当前目标的缓存目录存在。
  await assert.rejects(fs.stat(staleCache), { code: 'ENOENT' }, '旧目标的缓存必须清空');
  assert.equal((await fs.stat(path.join(node.root, 'broker', 'fleet-pull', 'cache', target.request_sha256))).isDirectory(), true);
  assert.equal(pending.operatorSid, 'S-1-5-21-1-2-3-3001');
  assert.equal(pending.sourceSha256, candidate.request.ciSourceManifestSha256);
  const installedAssets = path.join(deliveryRoot, pending.requestSha256, pending.operationId, 'assets');
  assert.equal(pending.bootstrapSha256, sha(candidate.assets.get(`${candidate.tag}.bootstrap.ps1`)));
  assert.deepEqual((await fs.readdir(installedAssets)).sort(), [...candidate.assets.keys()]
    .filter(name => !/\.(?:acceptance-request\.json|candidate\.SHA256SUMS)$/.test(name)).sort());
  for (const name of await fs.readdir(installedAssets))
    assert.equal(sha(await fs.readFile(path.join(installedAssets, name))), sha(candidate.assets.get(name)), name);

  const runCycle = async () => (await exec(broker, ['--fleet-probe-cycle-fixture', node.root,
    new Date(now).toISOString(), process.execPath, candidate.url], { windowsHide: true })).stdout.trim();
  const observe = fleetTarget => fs.writeFile(path.join(node.root, 'broker', 'renew-ci.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget }));
  const selfOutcome = () => read(path.join(node.root, 'broker', 'responses', 'reinstall-self.json'));
  const taken = path.join(node.root, 'broker', 'taken', `reinstall-${target.request_sha256}`);
  const claims = path.join(deliveryRoot, 'claims');

  // 1. 再跑一轮：复用同一个 operationId，不新建。
  assert.equal(await runCycle(), 'OK');
  const again = await read(path.join(deliveryRoot, 'pending.json'));
  assert.equal(again.operationId, pending.operationId, '复用同一个操作');
  assert.equal(again.requestSha256, target.request_sha256);

  // 7ff9b7b6 T3：同一目标的交付过期了、但没人点过（无认领，或预检因过期退回 RETRY_PREFLIGHT）：
  // 观测一轮就续期同一个 operationId，不卡在 FLEET_REINSTALL_PENDING 上让入口每分钟重试到天荒地老。
  for (const claim of [null, 'RETRY_PREFLIGHT']) {
    await fs.rm(claims, { recursive: true, force: true });
    await fs.mkdir(claims, { recursive: true });   // 认领目录本身一直在（安装时建好）
    if (claim) {
      await fs.writeFile(path.join(claims, `${pending.operationId}.json`), json({ operationId: pending.operationId, phase: claim,
        code: 'FLEET_REINSTALL_DELIVERY_EXPIRED', pid: 1, at: new Date(now - 120_000).toISOString(),
        retryAt: new Date(now - 60_000).toISOString() }));
    }
    await fs.writeFile(path.join(deliveryRoot, 'pending.json'), json({ ...again, expiresAt: new Date(now - 60_000).toISOString() }));
    // 生产的观测（SwapBroker 写 renew-ci.json 处）带 nodeId/bindingId/bindingGeneration；同一绑定、同一目标即“交付没关”，应续期而非新发。
    await fs.writeFile(path.join(node.root, 'broker', 'renew-ci.json'), json({ at: new Date(now).toISOString(), code: null,
      onDuty: false, nodeId: again.nodeId, bindingId: again.bindingId, bindingGeneration: again.bindingGeneration, fleetTarget }));
    assert.equal(await runCycle(), 'OK');
    const renewed = await read(path.join(deliveryRoot, 'pending.json'));
    assert.equal(renewed.operationId, pending.operationId, `续期不换操作（认领：${claim}）`);
    assert.ok(Date.parse(renewed.expiresAt) > now, `过期交付须续期（认领：${claim}），现为 ${renewed.expiresAt}；本轮结论 ${JSON.stringify(await selfOutcome())}`);
    assert.equal((await selfOutcome()).status, 'FLEET_REINSTALL_PUBLISHED', `认领：${claim}`);
  }
  await fs.rm(claims, { recursive: true, force: true });

  // 2. 已启动（taken）标记 + pending 过期：不重发，这是防 UAC 循环的那条。
  await fs.mkdir(claims, { recursive: true });
  await fs.mkdir(path.dirname(taken), { recursive: true });
  await fs.writeFile(taken, Buffer.from([1]));
  await fs.writeFile(path.join(claims, `${pending.operationId}.launched.json`),
    json({ operationId: pending.operationId, nonce: randomUUID() }));
  await fs.writeFile(path.join(deliveryRoot, 'pending.json'),
    json({ ...again, expiresAt: new Date(now - 60_000).toISOString() }));
  assert.equal(await runCycle(), 'OK');
  assert.equal((await selfOutcome()).code, 'FLEET_REINSTALL_ALREADY_TAKEN');
  assert.equal((await read(path.join(deliveryRoot, 'pending.json'))).operationId, pending.operationId, '不得换操作');

  // 3. Release 上一个资产改一个字节：报 FLEET_DELIVERY_RELEASE_ASSET_CHANGED，不写 pending。
  const assetName = `${candidate.tag}.release.json`;
  const originalAsset = candidate.assets.get(assetName);
  await fs.rm(taken, { force: true });
  await fs.rm(path.join(deliveryRoot, 'pending.json'), { force: true });
  await fs.rm(path.join(node.root, 'broker', 'fleet-pull', 'cache'), { recursive: true, force: true });
  candidate.assets.set(assetName, Buffer.from(originalAsset.toString('utf8').replace('}', ' }')));
  try {
    await observe(fleetTarget);
    assert.equal(await runCycle(), 'OK');
    assert.equal((await selfOutcome()).code, 'FLEET_DELIVERY_RELEASE_ASSET_CHANGED');
    await assert.rejects(fs.stat(path.join(deliveryRoot, 'pending.json')), { code: 'ENOENT' });
  } finally { candidate.assets.set(assetName, originalAsset); }

  // 4. holder 不是 delisted：不发布。
  await fs.rm(path.join(node.root, 'broker', 'fleet-pull', 'cache'), { recursive: true, force: true });
  await observe({ ...fleetTarget, holder_package: { classification: 'current', maintenance: 'available' } });
  assert.equal(await runCycle(), 'OK');
  assert.equal((await selfOutcome()).code, 'FLEET_REINSTALL_NOT_DELISTED');
  await assert.rejects(fs.stat(path.join(deliveryRoot, 'pending.json')), { code: 'ENOENT' });

  // 5. current 的 source 与目标相同：判 ALREADY_CURRENT，不发布。
  const installedSource = (await read(currentFile)).ciSourceManifestSha256;
  await fs.writeFile(currentFile, json({ ...(await read(currentFile)), ciSourceManifestSha256: candidate.request.ciSourceManifestSha256 }));
  await observe(fleetTarget);
  assert.equal(await runCycle(), 'OK');
  assert.equal((await selfOutcome()).code, 'FLEET_NODE_ALREADY_AT_THIS_PACKAGE');
  await assert.rejects(fs.stat(path.join(deliveryRoot, 'pending.json')), { code: 'ENOENT' });
  await fs.writeFile(currentFile, json({ ...(await read(currentFile)), ciSourceManifestSha256: installedSource }));

  // 6. 现场 TURING 形态（classification=outside、has_other_healthy=false、install_ready=false）照样发布。
  await fs.rm(taken, { force: true });
  const turing = { ...fleetTarget, holder_package: { classification: 'outside', maintenance: 'delisted' },
    has_other_healthy: false, install_ready: false };
  await observe(turing);
  assert.equal(await runCycle(), 'OK');
  const turingPending = await read(path.join(deliveryRoot, 'pending.json'));
  assert.equal(turingPending.requestSha256, target.request_sha256);
  assert.equal(turingPending.operatorSid, 'S-1-5-21-1-2-3-3001');
  assert.equal(turingPending.sourceSha256, candidate.request.ciSourceManifestSha256);
  assert.equal(turingPending.bootstrapSha256, sha(candidate.assets.get(`${candidate.tag}.bootstrap.ps1`)));
  assert.equal((await selfOutcome()).status, 'FLEET_REINSTALL_PUBLISHED');
});

test('T1、T2：bootstrap.ps1 超过 256 KiB 时，新常驻自拉重装资产，Broker 侧照常核过', async t => {
  const built = await entryRelease(t, { pad: 300 * 1024 });
  const { candidate, target, entry, listed } = built;
  const bootstrap = `${candidate.tag}.bootstrap.ps1`;
  assert.ok(entry('bootstrap.ps1').length > 256 * 1024, String(entry('bootstrap.ps1').length));

  await t.test('T1：companion 补拉重装资产，reinstall.json 就绪', async t => {
    const { state, reinstall } = await pullReinstall(t, built, 'entry-limit-t1');
    assert.deepEqual(state, { targetFingerprint: state.targetFingerprint, ready: true });
    assert.equal(await sha256File(path.join(reinstall, bootstrap)), listed.get(bootstrap));
  });

  await t.test('T2：fleet-assemble-main 重装分支核过超 256 KiB 的 bootstrap', async t => {
    const { byTarget, names } = await lanes();
    const root = await fs.realpath(await tempDir(t, 'entry-limit-t2'));
    const files = names(target);
    const bundle = byTarget(root, target);
    const downloads = path.join(bundle, 'reinstall');
    await fs.mkdir(downloads, { recursive: true });
    // Where the companion lane leaves them: tar, seal and SHA256SUMS in the bundle, the rest under reinstall\.
    for (const [name, bytes] of candidate.assets) {
      const inBundle = [files.tar, files.request, files.acceptance, 'SHA256SUMS'].includes(name);
      await fs.writeFile(path.join(inBundle ? bundle : downloads, name), bytes);
    }
    const run = path.join(root, 'broker', 'fleet-pull', '0123456789abcdef');
    await fs.mkdir(run, { recursive: true });
    await fs.writeFile(path.join(run, 'target.json'),
      json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: target, reinstall: true }));
    // No time limit of its own: the Broker's deadline is set beyond any clock; the test entry bounds the whole command.
    const child = exec(process.execPath, [path.join(RES, 'src', 'fleet-assemble-main.mjs'), '--root', root, '--run', run],
      { windowsHide: true, env: { ...process.env, FLEET_UPGRADE_DEADLINE_MS: String(Number.MAX_SAFE_INTEGER) } });
    child.child.stdin.end('assemble\n');
    const answer = JSON.parse((await child).stdout.trim());
    assert.deepEqual(answer, { status: 'FLEET_REINSTALL_VERIFIED', bootstrapSha256: sha(entry('bootstrap.ps1')),
      sourceSha256: candidate.request.ciSourceManifestSha256 });
    assert.deepEqual(await fs.readFile(path.join(run, 'assets', bootstrap)), entry('bootstrap.ps1'));
  });
});

test('T5：Release 上的 bootstrap 比 tar 条目多 1 字节即终止，不写盘', async t => {
  const built = await entryRelease(t);
  const { candidate, entry } = built;
  const bootstrap = `${candidate.tag}.bootstrap.ps1`;
  assert.ok(entry('bootstrap.ps1').length < 256 * 1024);
  candidate.assets.set(bootstrap, Buffer.concat([entry('bootstrap.ps1'), Buffer.from('\n')]));
  const { state, reinstall } = await pullReinstall(t, built, 'entry-limit-t5');
  assert.deepEqual([state.code, state.terminal], ['FETCH_ASSET_TOO_LARGE', true], JSON.stringify(state));
  for (const name of [bootstrap, `${bootstrap}.part`]) await assert.rejects(fs.stat(path.join(reinstall, name)), { code: 'ENOENT' });
});

test('T6：重装验证按文件实际字节分配，不按 512 MiB 上限', async t => {
  const built = await entryRelease(t);
  const sizes = new Set([...built.candidate.assets.values()].map(bytes => bytes.length));
  const alloc = t.mock.method(Buffer, 'alloc');
  const { state } = await pullReinstall(t, built, 'entry-limit-t6');
  const calls = alloc.mock.calls.map(call => call.arguments[0]);
  alloc.mock.restore();
  assert.equal(state.ready, true, JSON.stringify(state));
  // 256 KiB + 1 is the local state files' read(); anything larger is one Release asset's own size + 1.
  const oversized = calls.filter(n => !(n <= 262145 || sizes.has(n - 1)));
  assert.deepEqual(oversized, []);
});

test('T8：acceptance-request.json 超过 256 KiB 时重装拉取与重装验证都按元数据上限读到', async t => {
  const built = await entryRelease(t, { requestPad: 300 * 1024 });
  const { candidate, target, entry } = built;
  const requestName = `${candidate.tag}.acceptance-request.json`;
  assert.ok(candidate.assets.get(requestName).length > 262144);
  const { bundle, state } = await pullReinstall(t, built, 'entry-limit-t8');
  assert.deepEqual(state, { targetFingerprint: state.targetFingerprint, ready: true });
  assert.ok((await fs.stat(path.join(bundle, requestName))).size > 262144);
  const { byTarget, names } = await lanes();
  const root = await fs.realpath(await tempDir(t, 'entry-limit-t8-assemble'));
  const files = names(target);
  const dir = byTarget(root, target);
  const downloads = path.join(dir, 'reinstall');
  await fs.mkdir(downloads, { recursive: true });
  for (const [name, bytes] of candidate.assets) {
    const inBundle = [files.tar, files.request, files.acceptance, 'SHA256SUMS'].includes(name);
    await fs.writeFile(path.join(inBundle ? dir : downloads, name), bytes);
  }
  const run = path.join(root, 'broker', 'fleet-pull', '0123456789abcdef');
  await fs.mkdir(run, { recursive: true });
  await fs.writeFile(path.join(run, 'target.json'),
    json({ at: new Date(now).toISOString(), code: null, onDuty: false, fleetTarget: target, reinstall: true }));
  const child = exec(process.execPath, [path.join(RES, 'src', 'fleet-assemble-main.mjs'), '--root', root, '--run', run],
    { windowsHide: true, env: { ...process.env, FLEET_UPGRADE_DEADLINE_MS: String(Number.MAX_SAFE_INTEGER) } });
  child.child.stdin.end('assemble\n');
  const answer = JSON.parse((await child).stdout.trim());
  assert.equal(answer.status, 'FLEET_REINSTALL_VERIFIED');
  assert.deepEqual(await fs.readFile(path.join(run, 'assets', `${candidate.tag}.bootstrap.ps1`)), entry('bootstrap.ps1'));
});

test('T7：SHA256SUMS 超过 256 KiB 时升级路径与重装路径都按元数据上限取到', async t => {
  const built = await entryRelease(t, { sumsPad: 300 * 1024 });
  assert.ok(built.candidate.assets.get('SHA256SUMS').length > 262144);
  const { bundle, state } = await pullReinstall(t, built, 'entry-limit-t7');
  assert.ok((await fs.stat(path.join(bundle, 'SHA256SUMS'))).size > 262144);
  assert.deepEqual(state, { targetFingerprint: state.targetFingerprint, ready: true });
});

test('DESK 补发重装资格后为已有 g000033 台账重取 Broker 拒绝凭据', async t => {
  const { residentSelfPull, targetFingerprint, byTarget, names } = await lanes();
  const root = await tempDir(t, 'legacy-reinstall-qualification');
  const time = Date.parse('2026-11-29T09:38:03.163Z');
  const grant = { decision: '44e3032d-8288-402c-b7de-1050ea6f7745',
    receipt: 'e869cc57-eda0-4f3a-96a5-c38377176383', acceptedAt: '2026-11-29T08:49:15Z' };
  const request = { contract: REQUEST_CONTRACT, repository, version: 'g000033',
    commit: 'aedd6ecff64fe4b77e9ccba09dc5ff0b4b7a6954',
    archive_sha256: '424e7d49bee0434637be605268997757a83843dcd99cb487605ec9a8118174bd',
    ciSourceManifestSha256: '820b249e29577223e9f2949c58fd20c73d5151796d5458ddf274a7175c2c8bb8',
    firstInstallKitSha256: '684780a4833fade2e4669641d2a221eed53720119f3f17c4e317d19ca7d00e8b',
    fleetRefs: { ...fleetFacts(), ownerAuthorizationRef: randomUUID(), publisherQualificationRef: randomUUID(),
      ownerPackageAcceptanceRef: randomUUID() } };
  const requestBytes = json(request);
  const target = { repository, version: request.version, grant_id: grant.decision, receipt_id: grant.receipt,
    accepted_at: '2026-11-29T08:49:15.410524+00:00', archive_sha256: request.archive_sha256,
    request_sha256: sha(requestBytes), acceptance_sha256: sha(acceptanceBytes(acceptanceOf(request, grant))), other_sources: [] };
  const fingerprint = targetFingerprint(target);
  const bundle = byTarget(root, target);
  async function put(file, bytes) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  }
  const state = path.join(root, 'state', 'fleet-pull.json');
  const probe = path.join(root, 'broker', 'renew-ci.json');
  const observe = fleetTarget => put(probe, json({ at: new Date(time).toISOString(), onDuty: false, code: null, fleetTarget }));
  const code = 'LINUX_LIVE_NOT_THE_CURRENT_UPGRADE_ORDINAL';
  await put(state, json({ targetVersion: target.version, grantId: grant.decision, phase: 'NEEDS_REINSTALL', code,
    requestId: null, targetFingerprint: fingerprint, reinstall: { repository, archiveSha256: target.archive_sha256,
      requestSha256: target.request_sha256, acceptanceSha256: target.acceptance_sha256 } }));
  await put(path.join(bundle, names(target).request), requestBytes);
  await put(path.join(bundle, 'ready.json'), json({ grantId: grant.decision }));
  await put(path.join(bundle, 'reinstall.json'), json({ targetFingerprint: fingerprint, ready: true }));
  const submissions = [];
  const resident = residentSelfPull({ root, repository, clock: () => time, deliveryRoot: null,
    submit: async (id, payload) => {
      await put(path.join(root, 'broker', 'requests', `${id}.json`), json(payload));
      submissions.push({ id, payload });
    } });
  const idle = { queueEmpty: true };
  await observe(target);
  await resident.tick(idle);
  assert.deepEqual(submissions, [], '缺服务端资格时继续等待');

  const eligible = { ...target, holder_package: { classification: 'legacy', maintenance: 'delisted' },
    operation_id: '4064c82b-0000-4000-8000-000000000000', has_other_healthy: false, install_ready: false,
    reinstall_eligible: true, reinstall_busy: false };
  await observe({ ...eligible, reinstall_eligible: false });
  await resident.tick(idle);
  assert.deepEqual(submissions, [], '资格明确为否时保持原台账');
  await observe(eligible);
  await resident.tick(idle);
  assert.deepEqual(submissions.map(({ payload }) => payload), [{ kind: 'fleet-pull', grantId: grant.decision }]);
  const refusalId = submissions[0].id;
  await put(path.join(root, 'broker', 'responses', `${refusalId}.json`), json({ requestId: refusalId,
    grantId: grant.decision, status: 'FLEET_NODE_UPGRADE_NEEDS_REINSTALL', delivered: false, code, targetFingerprint: fingerprint }));
  await resident.tick(idle);
  await resident.tick(idle);
  assert.deepEqual(submissions[1]?.payload, { kind: 'fleet-reinstall', grantId: grant.decision, refusalId });
  assert.equal((await read(state)).reinstall.phase, 'PREPARING');
  await resident.tick(idle);
  assert.equal(submissions.length, 2, '同一拒绝凭据只提交一次');
});

// B7 改名：改名前封存的版本，接受文件带 clued 旧名，按封存哈希认出；序号 25 之前未封存的旧版本按旧名重建；新封存的用 whimwren。
test('B7 改名：接受文件新旧两个合约名都能从台账目标重建', async () => {
  const { acceptanceFromTarget } = await lanes();
  const grant = { decision: '44e3032d-8288-402c-b7de-1050ea6f7745', receipt: 'e869cc57-eda0-4f3a-96a5-c38377176383', acceptedAt: '2026-11-29T08:49:15Z' };
  const requestOf = version => ({ contract: REQUEST_CONTRACT, repository, version, commit: 'aedd6ecff64fe4b77e9ccba09dc5ff0b4b7a6954',
    archive_sha256: '424e7d49bee0434637be605268997757a83843dcd99cb487605ec9a8118174bd',
    ciSourceManifestSha256: '820b249e29577223e9f2949c58fd20c73d5151796d5458ddf274a7175c2c8bb8',
    firstInstallKitSha256: '684780a4833fade2e4669641d2a221eed53720119f3f17c4e317d19ca7d00e8b',
    fleetRefs: { ...fleetFacts(), ownerAuthorizationRef: randomUUID(), publisherQualificationRef: randomUUID(), ownerPackageAcceptanceRef: randomUUID() } });
  const targetOf = (request, acceptance_sha256) => ({ repository, version: request.version, grant_id: grant.decision, receipt_id: grant.receipt,
    accepted_at: '2026-11-29T08:49:15.410524+00:00', archive_sha256: request.archive_sha256, request_sha256: sha(json(request)), acceptance_sha256, other_sources: [] });
  const OLD = 'clued.independent-ci.fleet-node-acceptance/1', NEW = 'whimwren.independent-ci.fleet-node-acceptance/1';
  const sealed = requestOf('g000033');
  const legacy = acceptanceOf(sealed, grant, OLD), current = acceptanceOf(sealed, grant);
  assert.equal(current.contract, NEW);
  assert.deepEqual(acceptanceFromTarget(targetOf(sealed, sha(acceptanceBytes(legacy))), json(sealed)), legacy);
  assert.deepEqual(acceptanceFromTarget(targetOf(sealed, sha(acceptanceBytes(current))), json(sealed)), current);
  assert.throws(() => acceptanceFromTarget(targetOf(sealed, 'c'.repeat(64)), json(sealed)), { code: 'FLEET_ACCEPTANCE_SEAL_MISMATCH' });
  const unsealed = requestOf('g000020');
  assert.equal(acceptanceFromTarget(targetOf(unsealed, null), json(unsealed)).contract, OLD);
});

test('DESK 待命且仅有排队工作时能确认重装启动空闲', async t => {
  const { residentSelfPull, targetFingerprint } = await lanes();
  const time = Date.parse('2026-11-29T09:39:58.633Z');
  const target = { repository, version: 'g000033', grant_id: '44e3032d-8288-402c-b7de-1050ea6f7745',
    receipt_id: 'e869cc57-eda0-4f3a-96a5-c38377176383', accepted_at: '2026-11-29T08:49:15.410524+00:00',
    request_sha256: 'a6b6d7bc5ce1792c1304e275d3b2a5d15caba5d7a7bd1c160460d564465a7b3b',
    archive_sha256: '424e7d49bee0434637be605268997757a83843dcd99cb487605ec9a8118174bd',
    acceptance_sha256: '3edf7a3e4ddb323027556dfca74a2c57192ff9e3a9c8718ab801aac0416d327d',
    other_sources: [], holder_package: { classification: 'legacy', maintenance: 'delisted' }, reinstall_eligible: true };
  const fingerprint = targetFingerprint(target);
  for (const scenario of [
    { name: '仅排队', queue: { queueEmpty: false }, expected: true },
    { name: '本机忙碌', queue: null, expected: false },
    // 重装不分当班（PR-丙 G1/G4 的 Broker 启动面）：当班节点仅有排队工作也确认重装启动空闲。
    { name: '已当班', queue: { queueEmpty: false }, onDuty: true, expected: true },
    { name: '目标变动', queue: { queueEmpty: false }, differentTarget: true, expected: false },
  ]) await t.test(scenario.name, async t => {
    const root = await tempDir(t, 'legacy-reinstall-idle');
    async function put(file, value) {
      const full = path.join(root, file);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, json(value));
    }
    const requestId = randomUUID(), expiresAt = time + 30_000;
    await put('broker/renew-ci.json', { at: new Date(time).toISOString(), code: null, onDuty: scenario.onDuty ?? false,
      fleetTarget: scenario.differentTarget ? { ...target, grant_id: randomUUID() } : target });
    await put('broker/responses/reinstall-idle.json', { requestId, operationId: randomUUID(), expiresAt });
    await put(`broker/responses/${requestId}.idle`, { requestId, nonce: randomUUID(), expiresAt, targetFingerprint: fingerprint });
    await Promise.all([fs.mkdir(path.join(root, 'broker', 'requests')), fs.mkdir(path.join(root, 'state'))]);
    const resident = residentSelfPull({ root, repository, clock: () => time, deliveryRoot: null });
    await resident.confirmIdle(scenario.queue);
    assert.equal((await read(path.join(root, 'broker', 'requests', `${requestId}.idle`))).idle, scenario.expected);
    assert.equal(await resident.holdingIdle(), scenario.expected);
  });
});

test('重装维护资格和中断投递均按同一封存目标恢复', async t => {
  const { residentSelfPull, targetFingerprint, byTarget } = await lanes();
  for (const scenario of ['handover', 'restart', 'unknown']) await t.test(scenario, async t => {
    const root = await tempDir(t, 'reinstall-resume');
    const put = async (file, value) => {
      const full = path.join(root, file);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, json(value));
    };
    const target = { repository, version: 'g000028', grant_id: randomUUID(), receipt_id: randomUUID(),
      accepted_at: new Date(now - 1000).toISOString(), request_sha256: 'a'.repeat(64),
      archive_sha256: 'b'.repeat(64), acceptance_sha256: 'c'.repeat(64), other_sources: [], has_other_healthy: true };
    const fp = targetFingerprint(target);
    const refusalId = randomUUID(), brokerId = randomUUID();
    const state = path.join(root, 'state', 'fleet-pull.json');
    const submissions = [];
    let time = now;
    const resident = residentSelfPull({ root, repository, clock: () => time, deliveryRoot: null,
      submit: async (id, payload) => { submissions.push({ id, payload }); } });
    const observe = (maintenance, eligible, onDuty = false) => put('broker/renew-ci.json', {
      at: new Date(time).toISOString(), code: null, onDuty,
      fleetTarget: { ...target, holder_package: { maintenance }, reinstall_eligible: eligible },
    });
    await put(path.relative(root, path.join(byTarget(root, target), 'reinstall.json')), { targetFingerprint: fp, ready: true });
    const idle = { queueEmpty: true };
    await put('state/fleet-pull.json', { phase: 'NEEDS_REINSTALL', code: 'COMPANION_SUPERVISOR_NEEDS_REINSTALL',
      targetFingerprint: fp, reinstall: { refusalId, ...(scenario === 'handover' ? { phase: 'DOWNLOADING' } : {
        phase: 'PREPARING', brokerId, requestedAt: now,
      }) } });
    if (scenario === 'handover') {
      for (const [state, eligible, duty] of [['reserve', false, false], ['repair', false, false], ['delisted', false, false]]) {
        await observe(state, eligible, duty);
        await resident.tick(idle);
        assert.equal(submissions.length, 0, state);
      }
      // 重装不等交接：当班且有健康同伴时照样投递。
      await observe('available', true, true);
      await resident.tick(idle);
      assert.equal(submissions[0]?.payload.kind, 'fleet-reinstall', '当班节点不等交接即投递重装');
      return;
    }
    if (scenario === 'unknown') {
      await put(`broker/responses/${brokerId}.taken`, {});
      time += 31 * 60_000;
    }
    await observe('available', true);
    await resident.tick(idle);
    if (scenario === 'restart') assert.equal(submissions[0]?.id, brokerId, '重启补投原 ID');
    else {
      assert.equal(submissions.length, 0, '已有受保护认领，不重复投递');
      assert.equal((await read(state)).reinstall?.code, 'FLEET_REINSTALL_BROKER_UNCONFIRMED');
    }
  });
});

test('Broker 重装夹具复核启动、重建终态并回收失效交付', { skip: process.platform !== 'win32' }, async t => {
  const broker = await brokerFixture(t);
  const { residentSelfPull } = await lanes();
  for (const scenario of ['withdrawn', 'replacement', 'binding', 'busy', 'reserve', 'consent', 'task-disabled', 'launch', 'on-duty',
    'renew-expired', 'renew-binding', 'spent-without-ack', 'recover', 'sweep', 'own-install-hold', 'other-pause', 'many']) {
    await t.test(scenario, async t => {
      const root = await tempDir(t, 'broker-reinstall');
      const operationId = randomUUID(), requestSha256 = 'a'.repeat(64);
      const grantId = randomUUID(), nodeId = randomUUID(), bindingId = randomUUID();
      const sourceSha256 = 'b'.repeat(64);
      const entry = '# fixture';
      // efe16194 T3：own-install-hold 是本节点上次安装（g000027）留下的装后暂停，other-pause 是更早一代（g000026）的；回执是现行回执。
      const hold = { 'own-install-hold': 'g000027', 'other-pause': 'g000026' }[scenario];
      const receipt = { fleetReinstallEntrySha256: sha(Buffer.from(entry)), ...(hold ? { installedPackage: { version: 'g000027' } } : {}) };
      const installReceiptSha256 = sha(json(receipt));
      const targetFingerprint = { repository, version: 'g000028', grant_id: grantId, receipt_id: randomUUID(),
        accepted_at: new Date(now - 1000).toISOString(), request_sha256: requestSha256,
        archive_sha256: 'd'.repeat(64), acceptance_sha256: 'e'.repeat(64) };
      const pending = { contract: 'whimwren.independent-ci.fleet-reinstall/1', requestSha256, operationId, grantId, nodeId,
        bindingId, bindingGeneration: 1, upgradeOrdinal: 1, installReceiptSha256, sourceSha256, targetFingerprint,
        operatorSid: 'S-1-5-21-1-2-3-3001', onDuty: scenario === 'on-duty', hasPeer: true, expiresAt: new Date(now + 60_000).toISOString() };
      // on-duty：当班且有健康同伴的节点重装启动不等交接（重装不分当班）。
      const observe = { nodeId, bindingId, bindingGeneration: 1, onDuty: scenario === 'on-duty', code: null, at: new Date(now).toISOString(),
        fleetTarget: { ...targetFingerprint, holder_package: { maintenance: 'delisted' }, other_sources: [],
          has_other_healthy: true, reinstall_eligible: true, reinstall_busy: false } };
      const put = async (file, value) => {
        const full = path.join(root, file);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, json(value));
        return full;
      };
      const launchNonce = randomUUID();
      const claims = 'fleet-delivery/claims';
      const opDir = `fleet-delivery/${requestSha256}/${operationId}`;
      const permit = path.join(root, opDir, 'launch-permit.json');
      const run = mode => exec(broker, ['--fleet-reinstall-fixture', root, new Date(now).toISOString(), mode], { windowsHide: true });
      await put('fleet-delivery/pending.json', pending);
      await fs.writeFile(path.join(root, 'fleet-delivery', 'interactive.ps1'), entry);
      await put('fleet-delivery/task.fixture.json', { enabled: scenario !== 'task-disabled' });
      await put('install/install-receipt.json', receipt);
      await put('upgrade/current.json', { upgradeOrdinal: 1, installReceiptSha256 });
      if (hold) await put('state/PAUSED.json', { source: { reason: `fleet-node-reinstall-${hold}-hold-after-install`,
        requestSha256: 'f'.repeat(64) }, at: new Date(now - 60_000).toISOString() });
      await put(`${opDir}/assets/fixture.json`, {});
      await put(`${claims}/${operationId}.launch.json`, { operationId, nonce: launchNonce, at: observe.at });
      const oldNonce = randomUUID();
      if (scenario.startsWith('renew-') || scenario === 'spent-without-ack') {
        await put(`${opDir}/launch-permit.json`, { contract: 'whimwren.independent-ci.fleet-reinstall-launch/1', operationId,
          nonce: oldNonce, requestSha256, bindingId, bindingGeneration: 1, installReceiptSha256, hasPeer: true,
          expiresAt: new Date(now - 1000).toISOString() });
      }
      if (scenario === 'spent-without-ack') {
        await put(`${claims}/${operationId}.spent.json`, { operationId, nonce: oldNonce });
        assert.equal((await run('launch')).stdout.trim(), 'NO_REQUEST');
        assert.equal((await read(permit)).nonce, oldNonce);
        return;
      }
      if (scenario === 'recover') {
        const receiptSha256 = 'f'.repeat(64), returnReceiptId = randomUUID();
        const progress = { contract: 'clued.fleet.lifecycle-progress/1', step: 'complete', mode: 'Reinstall', bindingId,
          bindingGeneration: 1, operationId: operationId.replaceAll('-', ''), archiveSha256: targetFingerprint.archive_sha256,
          acceptanceSha256: targetFingerprint.acceptance_sha256, operatorSid: pending.operatorSid,
          completion: { grantId: randomUUID(), nodeId, sourceSha256, receiptSha256, returnReceiptId } };
        const result = path.join(root, opDir, 'result.json');
        await put('upgrade/current.json', { ciSourceManifestSha256: sourceSha256, installReceiptSha256: receiptSha256 });
        await put('journal.fixture.json', progress);
        await run('recover');
        await assert.rejects(fs.stat(result), { code: 'ENOENT' });
        progress.completion.grantId = grantId;
        await put('journal.fixture.json', progress);
        await run('recover');
        assert.equal((await read(result)).returnReceiptId, returnReceiptId);
        assert.equal((await read(result)).receiptSha256, receiptSha256);
        return;
      }
      if (scenario === 'sweep') {
        const idle = randomUUID(), active = randomUUID(), journal = randomUUID();
        for (const id of [idle, active, journal]) await put(`fleet-delivery/${requestSha256}/${id}/assets/fixture.json`, {});
        await put(`fleet-delivery/${requestSha256}/${active}/result.json`, { phase: 'INSTALLING', pid: process.pid,
          at: '2099-01-01T00:00:00.000Z' });
        await put('journal.fixture.json', { operationId: journal.replaceAll('-', '') });
        await run('sweep');
        await assert.rejects(fs.stat(path.join(root, `fleet-delivery/${requestSha256}/${idle}/assets`)), { code: 'ENOENT' });
        for (const id of [active, journal, operationId]) await fs.access(path.join(root, `fleet-delivery/${requestSha256}/${id}/assets`));
        await put('fleet-delivery/pending.json', { ...pending, expiresAt: new Date(now - 1000).toISOString() });
        await put(`${claims}/${operationId}.json`, { operationId, phase: 'FAILED' });
        await run('sweep');
        await assert.rejects(fs.stat(path.join(root, opDir, 'assets')), { code: 'ENOENT' });
        // 63e31283：交付过期、认领还停在 PENDING_UAC，但有 declined 标记（nonce 与 spent 一致）也算已关闭。
        const declined = randomUUID(), spentOnly = randomUUID();
        await put(`fleet-delivery/${requestSha256}/${declined}/assets/fixture.json`, {});
        await put('fleet-delivery/pending.json', { ...pending, operationId: declined, expiresAt: new Date(now - 1000).toISOString() });
        await put(`${claims}/${declined}.json`, { operationId: declined, phase: 'PENDING_UAC', pid: process.pid, at: observe.at });
        await put(`${claims}/${declined}.spent.json`, { operationId: declined, nonce: launchNonce });
        await put(`${claims}/${declined}.declined.json`, { operationId: declined, nonce: launchNonce, sessionId: 1, at: observe.at });
        await run('sweep');
        await assert.rejects(fs.stat(path.join(root, `fleet-delivery/${requestSha256}/${declined}/assets`)), { code: 'ENOENT' });
        // 只有 spent、没有 declined 的仍是未关闭：资产保留。
        await put(`fleet-delivery/${requestSha256}/${spentOnly}/assets/fixture.json`, {});
        await put('fleet-delivery/pending.json', { ...pending, operationId: spentOnly, expiresAt: new Date(now - 1000).toISOString() });
        await put(`${claims}/${spentOnly}.json`, { operationId: spentOnly, phase: 'PENDING_UAC', pid: process.pid, at: observe.at });
        await put(`${claims}/${spentOnly}.spent.json`, { operationId: spentOnly, nonce: launchNonce });
        await run('sweep');
        await fs.access(path.join(root, `fleet-delivery/${requestSha256}/${spentOnly}/assets`));
        return;
      }
      const later = structuredClone(observe);
      const expected = {
        withdrawn: 'FLEET_TARGET_CHANGED', replacement: 'FLEET_TARGET_CHANGED', binding: 'FLEET_REINSTALL_BINDING_CHANGED',
        busy: 'FLEET_WAITING_FOR_IDLE', reserve: 'FLEET_MAINTENANCE_BLOCKED', consent: 'FLEET_REINSTALL_PREVIEW_CHANGED', launch: 'OK',
        'on-duty': 'OK',
        'task-disabled': 'FLEET_REINSTALL_TASK_READBACK_MISMATCH',
        'renew-expired': 'OK', 'renew-binding': 'FLEET_REINSTALL_BINDING_CHANGED',
        'own-install-hold': 'OK',
      };
      if (scenario === 'withdrawn') later.fleetTarget = null;
      if (scenario === 'replacement') later.fleetTarget.grant_id = randomUUID();
      if (scenario === 'binding' || scenario === 'renew-binding') later.bindingGeneration++;
      if (scenario === 'busy') later.fleetTarget.reinstall_busy = true;
      if (scenario === 'reserve') later.fleetTarget.reinstall_eligible = false;
      if (scenario === 'consent') later.fleetTarget.has_other_healthy = false;
      await put('broker/renew-ci.json', observe);
      await put('broker/renew-ci-recheck.fixture.json', later);
      await fs.mkdir(path.join(root, 'broker', 'responses'));
      await fs.mkdir(path.join(root, 'broker', 'requests'));
      await fs.mkdir(path.join(root, 'state'), { recursive: true });
      if (scenario === 'many') {
        // 7ff9b7b6 T3：绑定代次变了、同伴不在了、交付也过期了：一次报全三项（launch-response 与 stderr），不在第一项就停。
        await put('fleet-delivery/pending.json', { ...pending, expiresAt: new Date(now - 60_000).toISOString() });
        await put('broker/renew-ci.json', { ...observe, bindingGeneration: 2,
          fleetTarget: { ...observe.fleetTarget, has_other_healthy: false } });
        const { stdout, stderr } = await run('launch');
        assert.equal(stdout.trim(), 'FLEET_REINSTALL_BINDING_CHANGED');
        const all = ['FLEET_REINSTALL_BINDING_CHANGED', 'FLEET_REINSTALL_PREVIEW_CHANGED', 'FLEET_REINSTALL_DELIVERY_EXPIRED'];
        assert.equal(stderr.trim(), `problems:${all.join(',')}`);
        const response = await read(path.join(root, opDir, 'launch-response.json'));
        assert.equal(response.code, all[0]);
        assert.deepEqual(response.problems, all);
        await assert.rejects(fs.stat(permit), { code: 'ENOENT' });
        return;
      }
      if (scenario === 'other-pause') {
        // 别人的暂停：Broker 第一次复核即拒，不发空闲询问，不发许可。
        assert.equal((await run('launch')).stdout.trim(), 'FLEET_WAITING_FOR_IDLE');
        await assert.rejects(fs.stat(permit), { code: 'ENOENT' });
        return;
      }
      const resident = residentSelfPull({ root, repository, clock: () => now, deliveryRoot: path.join(root, 'fleet-delivery') });
      const running = run('launch');
      let stopped = false;
      running.then(() => { stopped = true; }, () => { stopped = true; });
      await until(async () => {
        await resident.confirmIdle({ queueEmpty: true });
        return stopped || await resident.holdingIdle();
      }, '启动前常驻保留空闲');
      assert.equal(stopped, false, 'Broker 应在收到空闲确认后复核');
      if (['launch', 'on-duty', 'renew-expired', 'own-install-hold'].includes(scenario)) {
        await until(() => read(permit).then(value => value.nonce === launchNonce, () => false), 'Broker 许可已发布');
        assert.equal(await resident.holdingIdle(), true, '发布许可仍保持空闲');
        assert.equal((await read(permit)).nonce, launchNonce);
        await put(`${claims}/${operationId}.launched.json`, { operationId, nonce: launchNonce });
      }
      assert.equal((await running).stdout.trim(), expected[scenario]);
      if (['launch', 'on-duty', 'renew-expired', 'own-install-hold'].includes(scenario)) assert.equal((await run('launch')).stdout.trim(), 'NO_REQUEST');
      else if (scenario === 'renew-binding') assert.equal((await read(permit)).nonce, oldNonce);
      else await assert.rejects(fs.stat(permit), { code: 'ENOENT' });
      if (scenario === 'launch') {
        // 63e31283：指针改指重试发布的新操作后，旧操作自己的 launch.json 再也得不到许可。
        const retried = randomUUID();
        await put(`fleet-delivery/${requestSha256}/${retried}/assets/fixture.json`, {});
        await put('fleet-delivery/pending.json', { ...pending, operationId: retried });
        assert.equal((await run('launch')).stdout.trim(), 'NO_REQUEST', '重试发布后旧操作不再启动');
      }
    });
  }
});

test('T1：本节点自己的装后暂停时自拉提交 fleet-pull；Owner 暂停、旧代装后暂停、非现行回执都不提交', async t => {
  const { residentSelfPull, byTarget, names } = await lanes();
  for (const hold of HOLDS) await t.test(hold.name, async t => {
    const root = await tempDir(t, 'install-hold-pull');
    await installHoldFixture(root, hold);
    const { target, requestBytes } = sealedTarget('g000037');
    const put = async (file, bytes) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
    };
    const bundle = byTarget(root, target);
    await put(path.join(bundle, names(target).request), requestBytes);
    await put(path.join(bundle, 'ready.json'), json({ grantId: target.grant_id }));
    await put(path.join(root, 'broker', 'renew-ci.json'), json({ at: new Date(holdTime).toISOString(), onDuty: false, code: null,
      fleetTarget: target }));
    const submissions = [];
    const resident = residentSelfPull({ root, repository, clock: () => holdTime, deliveryRoot: null,
      submit: async (id, payload) => { submissions.push({ id, payload }); } });
    await resident.tick({ queueEmpty: true });
    assert.deepEqual(submissions.map(({ payload }) => payload),
      hold.own ? [{ kind: 'fleet-pull', grantId: target.grant_id }] : []);
  });
});

test('T2：台账为 NEEDS_REINSTALL 且有拒绝凭据时，本节点自己的装后暂停下提交 fleet-reinstall 并确认启动空闲；别人的暂停不提交、不确认', async t => {
  const { residentSelfPull, targetFingerprint, byTarget } = await lanes();
  for (const hold of HOLDS) await t.test(hold.name, async t => {
    const root = await tempDir(t, 'install-hold-reinstall');
    await installHoldFixture(root, hold);
    const { target } = sealedTarget('g000037');
    const fp = targetFingerprint(target);
    const put = async (file, value) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, json(value));
    };
    const refusalId = randomUUID();
    await put(path.join(root, 'state', 'fleet-pull.json'), { targetVersion: target.version, grantId: target.grant_id,
      phase: 'NEEDS_REINSTALL', code: 'NODE_INSTALL_HOLD_NOT_RETURNED', requestId: null, targetFingerprint: fp,
      reinstall: { repository, archiveSha256: target.archive_sha256, requestSha256: target.request_sha256,
        acceptanceSha256: target.acceptance_sha256, refusalId, phase: 'DOWNLOADING' } });
    await put(path.join(byTarget(root, target), 'reinstall.json'), { targetFingerprint: fp, ready: true });
    await put(path.join(root, 'broker', 'renew-ci.json'), { at: new Date(holdTime).toISOString(), onDuty: false, code: null,
      fleetTarget: target });
    const submissions = [];
    const resident = residentSelfPull({ root, repository, clock: () => holdTime, deliveryRoot: null,
      submit: async (id, payload) => { submissions.push({ id, payload }); } });
    await resident.tick({ queueEmpty: true });
    assert.deepEqual(submissions.map(({ payload }) => payload),
      hold.own ? [{ kind: 'fleet-reinstall', grantId: target.grant_id, refusalId }] : []);
    // Broker 启动前的空闲询问（AuthorizeReinstallLaunch）：自己的装后暂停下执行器不接活，确认空闲。
    const requestId = randomUUID(), expiresAt = holdTime + 30_000;
    await put(path.join(root, 'broker', 'responses', 'reinstall-idle.json'), { requestId, operationId: randomUUID(), expiresAt });
    await put(path.join(root, 'broker', 'responses', `${requestId}.idle`), { requestId, nonce: randomUUID(), expiresAt,
      targetFingerprint: fp });
    await fs.mkdir(path.join(root, 'broker', 'requests'), { recursive: true });
    await resident.confirmIdle({ queueEmpty: true });
    assert.equal((await read(path.join(root, 'broker', 'requests', `${requestId}.idle`))).idle, hold.own);
  });
});

test('T4：执行器因本节点自己的装后暂停处于 PAUSED 时，常驻循环把空闲交给自拉；别人的暂停仍交 null', async t => {
  for (const hold of HOLDS) await t.test(hold.name, async t => {
    const root = await tempDir(t, 'install-hold-loop');
    await installHoldFixture(root, hold);
    const seen = [];
    let ticks = 0;
    await serviceLoop({ exec: { tick: async () => { ticks += 1; return { state: 'PAUSED' }; } }, lock: { touch: async () => {} },
      sleep: async () => {}, stopRequested: async () => ticks >= 1, acknowledgeStop: async () => {},
      onLoopException: error => { throw error; }, betweenBatches: async () => {},
      selfPull: { holdingIdle: async () => false, tick: idle => { seen.push(idle); }, confirmIdle: async idle => { seen.push(idle); }, stop() {} },
      upgradeIdle: async () => ({ queueEmpty: true }), installHold: () => ownInstallHold(root) });
    assert.deepEqual(seen, hold.own ? [{ queueEmpty: true }, { queueEmpty: true }] : [null, null]);
  });
});

test('T4b：本节点自己的装后暂停下，批间步骤在跑时常驻循环不交空闲（与不暂停时的 BETWEEN_BATCHES_RUNNING 一致）', async t => {
  const root = await tempDir(t, 'install-hold-between');
  await installHoldFixture(root, HOLDS[0]);
  const seen = [];
  let ticks = 0, finish;
  const step = new Promise(resolve => { finish = resolve; });
  await serviceLoop({ exec: { tick: async () => { ticks += 1; return { state: 'PAUSED' }; } }, lock: { touch: async () => {} },
    sleep: async () => {}, stopRequested: async () => ticks >= 2, acknowledgeStop: async () => {},
    onLoopException: error => { throw error; }, betweenBatches: () => step, abandonBetweenBatches: () => finish(),
    selfPull: { holdingIdle: async () => false, tick: idle => { seen.push(idle); }, confirmIdle: async idle => { seen.push(idle); }, stop() {} },
    upgradeIdle: async () => ({ queueEmpty: true }), installHold: () => ownInstallHold(root) });
  // 第一拍批间步骤尚未开始，交空闲；第一拍后批间步骤开跑，第二拍不交。
  assert.deepEqual(seen, [{ queueEmpty: true }, { queueEmpty: true }, null, null]);
});

test('T8：装后暂停 reason 三语言一致：src、C#、PS 与 install.mjs reasonsOf 同表同值', async t => {
  // 80 字符以内、合乎版本名的：src、C#、PS 与 install.mjs 相同。其余（超长、含空格、空串）：src、C#、PS 都给 null，ownInstallHold
  // 即使 PAUSED.json 的 reason 正是 install.mjs 为该版本给的 pause 也判“不是自己的”（照旧拒）。
  const inside = ['g000036', 'g000037', 'G000040', 'g000041-rc.1', 'v1.2.3+build_7', 'x'.repeat(80)];
  const outside = [`g${'0'.repeat(80)}`, 'g000036 x', ''];
  const all = [...inside, ...outside];
  const expected = all.map(version => inside.includes(version) ? reasonsOf(version).pause : null);
  await t.test('src/install-hold.mjs', () => {
    assert.deepEqual(all.map(installHoldReason), expected);
  });
  await t.test('src/install-hold.mjs ownInstallHold', async t => {
    for (const version of all) {
      const root = await tempDir(t, 'install-hold-reason');
      const receipt = json({ installedPackage: { version } });
      await fs.mkdir(path.join(root, 'install'), { recursive: true });
      await fs.mkdir(path.join(root, 'upgrade'), { recursive: true });
      await fs.mkdir(path.join(root, 'state'), { recursive: true });
      await fs.writeFile(path.join(root, 'install', 'install-receipt.json'), receipt);
      await fs.writeFile(path.join(root, 'upgrade', 'current.json'), json({ upgradeOrdinal: 1, installReceiptSha256: sha(receipt) }));
      await fs.writeFile(path.join(root, 'state', 'PAUSED.json'), json({ source: { reason: reasonsOf(version).pause,
        requestSha256: 'f'.repeat(64) }, at: '2026-12-04T14:34:00.000Z' }));
      assert.deepEqual(await ownInstallHold(root), { paused: true, own: inside.includes(version) }, JSON.stringify(version));
    }
  });
  await t.test('windows/SwapBroker.cs', { skip: process.platform !== 'win32' }, async t => {
    const broker = await brokerFixture(t);
    const { stdout } = await exec(broker, ['--install-hold-reason', ...all], { windowsHide: true });
    assert.deepEqual(JSON.parse(stdout), expected, stdout);
  });
  await t.test('windows/fleet-reinstall-interactive.ps1', { skip: process.platform !== 'win32' }, async () => {
    const entry = path.join(RES, 'windows', 'fleet-reinstall-interactive.ps1').replaceAll("'", "''");
    const script = `. '${entry}'; $out = New-Object System.Collections.ArrayList; `
      + '$list = $env:CLUED_HOLD_VERSIONS | ConvertFrom-Json; foreach ($v in $list) { [void]$out.Add((Get-FleetInstallHoldReason ([string]$v))) }; '
      + 'ConvertTo-Json -Compress -InputObject $out.ToArray()';
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, env: { ...process.env, CLUED_HOLD_VERSIONS: JSON.stringify(all) } });
    assert.deepEqual(JSON.parse(stdout), expected, stdout);
  });
  // 281ec901：升级器自己的暂停（reason `resident-upgrade <opId> <seq>`，摘要为其规范字节）在其操作是当前 ROLLBACK_FAILED 时，
  // 重装会把它连 resident 一起删掉，不算别人的暂停；被更晚成功取代的历史、别的操作的暂停、摘要不对的都照旧拒。三份实现同表同值。
  const OP_A = '0f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6b', OP_B = '1f3a5c2e-6b1d-4e8f-9a7b-1c2d3e4f5a6c';
  const upgradeHold = (reason, requestSha256) => json({ source: { reason, requestSha256: requestSha256
    ?? sha(Buffer.from(canonicalJson({ contract: PAUSE_CONTRACT, reason }) + '\n')) }, at: '2026-12-13T00:00:00.000Z' });
  const failed = [[OP_A, 'ROLLBACK_FAILED', '2026-12-13T00:00:10.000Z']];
  const rollbackScenarios = [
    ['当前 ROLLBACK_FAILED 的升级类暂停', failed, upgradeHold(`resident-upgrade ${OP_A} 3`), true],
    ['被更晚成功取代', [...failed, [OP_B, 'SUCCEEDED', '2026-12-13T00:00:20.000Z']], upgradeHold(`resident-upgrade ${OP_A} 3`), false],
    ['暂停属于别的操作', [...failed, [OP_B, 'REFUSED', '2026-12-13T00:00:05.000Z']], upgradeHold(`resident-upgrade ${OP_B} 3`), false],
    ['操作是 ROLLED_BACK_PAUSED', [[OP_A, 'ROLLED_BACK_PAUSED', '2026-12-13T00:00:10.000Z']], upgradeHold(`resident-upgrade ${OP_A} 3`), false],
    ['摘要不是升级器的规范字节', failed, upgradeHold(`resident-upgrade ${OP_A} 3`, 'f'.repeat(64)), false],
    ['Owner 暂停', failed, upgradeHold('owner-maintenance'), false],
  ];
  const rollbackRoot = async (t, ops, pause) => {
    const root = await tempDir(t, 'rollback-hold');
    for (const [opId, outcome, at] of ops) {
      await fs.mkdir(path.join(root, 'upgrade', 'ops', opId), { recursive: true });
      await fs.writeFile(path.join(root, 'upgrade', 'ops', opId, '000-request.json'), json({ opId }));
      await fs.writeFile(path.join(root, 'upgrade', 'ops', opId, '900-terminal.json'), json({ kind: 'terminal', outcome, at }));
    }
    await fs.mkdir(path.join(root, 'state'), { recursive: true });
    await fs.writeFile(path.join(root, 'state', 'PAUSED.json'), pause);
    return root;
  };
  await t.test('回滚失败的升级类暂停 src/install-hold.mjs', async t => {
    for (const [name, ops, pause, own] of rollbackScenarios)
      assert.deepEqual(await ownInstallHold(await rollbackRoot(t, ops, pause)), { paused: true, own }, name);
  });
  await t.test('回滚失败的升级类暂停 windows/SwapBroker.cs', { skip: process.platform !== 'win32' }, async t => {
    const broker = await brokerFixture(t);
    for (const [name, ops, pause, own] of rollbackScenarios) {
      const { stdout } = await exec(broker, ['--own-install-hold', await rollbackRoot(t, ops, pause)], { windowsHide: true });
      assert.equal(JSON.parse(stdout), own, `${name}: ${stdout}`);
    }
  });
  await t.test('回滚失败的升级类暂停 windows/fleet-reinstall-interactive.ps1', { skip: process.platform !== 'win32' }, async t => {
    const entry = path.join(RES, 'windows', 'fleet-reinstall-interactive.ps1').replaceAll("'", "''");
    for (const [name, ops, pause, own] of rollbackScenarios) {
      const root = await rollbackRoot(t, ops, pause);
      const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `. '${entry}'; if (Test-FleetOwnInstallHold $env:CLUED_HOLD_ROOT) { 'true' } else { 'false' }`],
        { windowsHide: true, env: { ...process.env, CLUED_HOLD_ROOT: root } });
      assert.equal(stdout.trim(), String(own), name);
    }
  });
});

test('def82806：observationOf 原样带出锁检查拒绝明细 deliveryRefusals', async () => {
  const { observationOf } = await lanes();
  const at = new Date(now - 60_000).toISOString();
  const fleetTarget = { repository, version: 'g000039', archive_sha256: 'a'.repeat(64), request_sha256: 'b'.repeat(64),
    acceptance_sha256: 'c'.repeat(64), grant_id: randomUUID(), receipt_id: randomUUID(), accepted_at: at, other_sources: [] };
  const refusals = [
    { pid: 700, startedFileTime: 134460962710000000, image: 'C:\\ProgramData\\CluedIndependentCI\\resident\\runtime\\node.exe',
      ownerSid: 'S-1-5-21-1-2-3-1001', reasons: ['OWNER_NOT_NODE_ACCOUNT'] },
    { pid: 701, startedFileTime: 134460962715000000, image: null, ownerSid: null, reasons: ['OWNER_UNREADABLE'] },
  ];
  const probe = { at, code: null, onDuty: false, fleetTarget, delivery: { processClearance: false },
    deliveryCode: 'LOCKS_EXTERNAL', deliveryRefusals: refusals };
  const seen = observationOf(probe, repository, now);
  assert.deepEqual(seen.deliveryRefusals, refusals);
  assert.equal(seen.deliveryCode, 'LOCKS_EXTERNAL');
  assert.equal(observationOf({ ...probe, deliveryRefusals: undefined }, repository, now).deliveryRefusals, null);
  assert.equal(observationOf({ ...probe, deliveryRefusals: { pid: 700 } }, repository, now).deliveryRefusals, null);
});

test('a678486c：Broker 回执里的服务端原因码进 fleet-pull 台账，多项一次带全', async t => {
  const { residentSelfPull, byTarget, names } = await lanes();
  const root = await tempDir(t, 'refused-detail');
  const { target, requestBytes } = sealedTarget('g000037');
  const put = async (file, bytes) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  const bundle = byTarget(root, target);
  await put(path.join(bundle, names(target).request), requestBytes);
  await put(path.join(bundle, 'ready.json'), json({ grantId: target.grant_id }));
  await put(path.join(root, 'broker', 'renew-ci.json'), json({ at: new Date(holdTime).toISOString(), onDuty: false, code: null,
    fleetTarget: target }));
  const submissions = [];
  const resident = residentSelfPull({ root, repository, clock: () => holdTime, deliveryRoot: null,
    submit: async (id, payload) => { submissions.push({ id, payload }); } });
  await fs.mkdir(path.join(root, 'state'), { recursive: true });
  await resident.tick({ queueEmpty: true });
  assert.equal(submissions.length, 1);
  const id = submissions[0].id;
  const codes = ['FLEET_MAINTENANCE_LAST_NODE', 'FLEET_IN_PLACE_CAPABILITY_UNVERIFIED'];
  await put(path.join(root, 'broker', 'responses', `${id}.json`), json({ requestId: id, grantId: target.grant_id, ok: false,
    code: codes[0], codes, status: null, targetFingerprint: null, delivered: false }));
  await resident.tick({ queueEmpty: true });
  const ledger = await read(path.join(root, 'state', 'fleet-pull.json'));
  assert.equal(ledger.phase, 'PREPARE_FAILED');
  assert.equal(ledger.code, codes[0]);
  assert.deepEqual(ledger.codes, codes);
});
test('c2c9b2eb：服务端拒绝摘牌后等下一次探询再投，Broker 本地原因仍按 60 秒重投', async t => {
  const { residentSelfPull, byTarget, names } = await lanes();
  const root = await tempDir(t, 'refused-wait');
  const { target, requestBytes } = sealedTarget('g000037');
  const put = async (file, bytes) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  const bundle = byTarget(root, target);
  await put(path.join(bundle, names(target).request), requestBytes);
  await put(path.join(bundle, 'ready.json'), json({ grantId: target.grant_id }));
  let time = holdTime;
  const observe = () => put(path.join(root, 'broker', 'renew-ci.json'), json({ at: new Date(time).toISOString(), onDuty: false,
    code: null, fleetTarget: target }));
  await observe();
  const submissions = [];
  const resident = residentSelfPull({ root, repository, clock: () => time, deliveryRoot: null,
    submit: async id => { submissions.push(id); } });
  const answer = (code, codes) => put(path.join(root, 'broker', 'responses', `${submissions.at(-1)}.json`), json({
    requestId: submissions.at(-1), grantId: target.grant_id, ok: false, code, ...(codes ? { codes } : {}),
    status: null, targetFingerprint: null, delivered: false }));
  const pass = async () => { time += 61_000; await resident.tick({ queueEmpty: true }); };
  await fs.mkdir(path.join(root, 'state'), { recursive: true });
  await resident.tick({ queueEmpty: true });
  assert.equal(submissions.length, 1);
  await answer('FLEET_MAINTENANCE_LAST_NODE', ['FLEET_MAINTENANCE_LAST_NODE']);
  await pass(); // 读到回执
  for (let i = 0; i < 5; i += 1) await pass();
  assert.equal(submissions.length, 1, '同一次探询下不重投');
  assert.equal((await read(path.join(root, 'state', 'fleet-pull.json'))).code, 'FLEET_MAINTENANCE_LAST_NODE');
  await observe(); // Broker 的下一次探询
  await pass();
  assert.equal(submissions.length, 2, '新探询到了就重投');
  await answer('RENEW_BUSY');
  await pass(); // 读到回执
  await pass();
  assert.equal(submissions.length, 3, 'Broker 本地原因仍按 60 秒重投');
});
