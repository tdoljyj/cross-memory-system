// 节点安装事实（任务 25282558 第 2 块）：采集器在 DESK 12-10 现场形状上给出对的事实，心跳可选键 fleet_facts 往返。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { CompanionHeartbeat, HEARTBEAT_INPUT_KEYS, heartbeatPayload } from '../src/companion-heartbeat.mjs';
import { FLEET_FACTS_CONTRACT, FLEET_FACTS_COLLECTOR_VERSION, FLEET_FACTS_FILE, FLEET_FACTS_PROBE_PS, READ_NODE_INPUTS,
  collectFleetFacts, fleetFactsPayload, powershellProbe, readFleetFacts } from '../src/fleet-facts.mjs';
import { RECORD_FILES } from '../rollout/fleet/ports.mjs';
import { RES, load, skip, tempDir } from './first-install-fixture.mjs';

const LIFECYCLE = path.join(RES, 'rollout', 'fleet', 'package-lifecycle.ps1');
const INSTALL = path.join(RES, 'rollout', 'fleet', 'install.mjs');
const COMPANION = 'S-1-5-21-858977881-4031698862-3006450925-1008';
const OPERATOR = 'S-1-5-21-858977881-4031698862-3006450925-1000';
const NODE = '0a1b2c3d-0000-4000-8000-0000000000aa';
const NOW = Date.parse('2026-12-10T12:00:00Z');
const psq = v => `'${String(v).replaceAll("'", "''")}'`;

// 头块完好（regf 签名、两个序号相等、校验和对）而 hive bin 全是垃圾：RegLoadAppKey 判坏库 ERROR_BADDB（1009）。
// 纯垃圾文件（没有 regf 头）给的是 1017，不是现场值。
function corruptHive() {
  const b = Buffer.alloc(8192, 0);
  b.write('regf', 0, 'ascii');
  for (const [offset, value] of [[4, 1], [8, 1], [0x14, 1], [0x18, 5], [0x20, 1], [0x24, 0x20], [0x28, 4096], [0x2c, 1]]) b.writeUInt32LE(value, offset);
  let x = 0;
  for (let i = 0; i < 508; i += 4) x ^= b.readUInt32LE(i);
  x >>>= 0;
  b.writeUInt32LE(x === 0xffffffff ? 0xfffffffe : x === 0 ? 1 : x, 0x1fc);
  b.fill(0x5a, 4096);
  return b;
}

// DESK 12-10 现场（C:\ProgramData\WhimwrenIndependentCI\resident\install 只剩三份；父目录本进程列不了）。
function siteOf(t) {
  const root = tempDir(t, 'fleet-facts-');
  const ciRoot = path.join(root, 'ci'), journalRoot = path.join(root, 'journal'), profile = path.join(root, 'Users', 'whimwren-companion');
  const install = path.join(ciRoot, 'resident', 'install');
  fs.mkdirSync(install, { recursive: true });
  fs.mkdirSync(journalRoot, { recursive: true });
  fs.mkdirSync(path.join(profile, 'AppData', 'Local', 'wsl', 'data'), { recursive: true });
  fs.writeFileSync(path.join(install, 'backfill-manifest.json'), '{"contract":"whimwren.independent-ci.resident-backfill-manifest/1","sources":[]}');
  fs.writeFileSync(path.join(install, 'companion-account.json'), JSON.stringify({ contract: 'whimwren.independent-ci.companion-account/1', companionSid: COMPANION, operatorSid: OPERATOR }));
  fs.writeFileSync(path.join(install, 'install-receipt.json'), JSON.stringify({ node: { nodeId: NODE, ownerSid: COMPANION, ownerProfileDirectory: profile } }));
  // 坏的 NTUSER.DAT（头块完好、hive bin 是垃圾）：真实的 RegLoadAppKey 只读试载给 1009；配置目录里留着一个数据盘 .vhdx。
  fs.writeFileSync(path.join(profile, 'NTUSER.DAT'), corruptHive());
  fs.writeFileSync(path.join(profile, 'AppData', 'Local', 'wsl', 'data', 'ext4.vhdx'), 'x');
  // 父目录（ci 根）不可列：生产里非提权进程读 C:\ProgramData\WhimwrenIndependentCI 被拒。
  const fsImpl = { ...fsp, readdir: async (dir, ...rest) => {
    if (path.resolve(dir) === path.resolve(ciRoot)) { const e = new Error('EPERM: operation not permitted, scandir'); e.code = 'EPERM'; throw e; }
    return fsp.readdir(dir, ...rest);
  } };
  return { root, ciRoot, journalRoot, profile, install, fsImpl };
}

// 已装 package-lifecycle.ps1 的替身：Get-FleetNodeFacts、试载、扫盘、装载器用真函数（按 AST 从已装文件取出），只把要现场账户与服务的几项换成固定值。
function lifecycleStandIn(site) {
  const file = path.join(site.root, 'package-lifecycle.ps1');
  fs.writeFileSync(file, `\ufeff$FleetResources = [ordered]@{ ciRoot = ${psq(site.ciRoot)}; journalRoot = ${psq(site.journalRoot)}; account = 'whimwren-companion'
  services = @('WhimwrenCIResident'); firewallRules = @('WhimwrenCIResident-BlockOutbound') }
${load(LIFECYCLE, ['Initialize-FleetHiveLoader', 'Invoke-FleetRegLoadAppKey', 'Get-FleetProfileVhdxScan', 'Get-FleetFactsList', 'Get-FleetFactsCode', 'Get-FleetNodeFacts'])}
function Get-FleetInventory($Diagnostics, $OperatorSid) {
  # 现场：伴随账户的库原件与副本都 1009，Get-FleetInventory 记成 companionHiveUnloadable；操作者的库同样 1009（PR-B (a)：读的是传入的 operatorSid）。
  @{ complete = $false; residue = @('account:whimwren-companion'); unknown = @('OPERATOR_WSL'); companionWslFailure = $null; companionWsl = $null
    operatorSid = $OperatorSid; operatorWslFailure = $(if ($OperatorSid) { 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE' } else { 'FLEET_WSL_OWNER_SID_REFUSED' })
    companionSid = ${psq(COMPANION)}; wsl = @(); companionHiveUnloadable = @{ sid = ${psq(COMPANION)}; profileDirectory = ${psq(site.profile)}
      evidence = [ordered]@{ originalRc = 1009; retryRc = 1009; copyRc = 1009; refusalClass = 'HIVE_CORRUPT' } } }
}
function Get-FleetProfileDirectory([string]$sid) { if ($sid -cne ${psq(COMPANION)}) { throw 'WRONG_SID' }; ${psq(site.profile)} }
function Get-FleetCompanionAccountFacts([string]$sid) { @{ comment = 'Whimwren Independent CI companion'; administrator = $false; local = $true; caller = $false } }
function Get-FleetCompanionProfilePin([string]$sid) { ${psq(site.profile)} }
function Test-FleetHiveLoaded([string]$sid, [string]$profile) { $false }
function Assert-FleetNoUpgradeInFlight { }
function Get-FleetServices { @([pscustomobject]@{ Name = 'WhimwrenCIResident' }, [pscustomobject]@{ Name = 'WhimwrenCISwapBroker' }) }
function Assert-FleetServiceOwnership($service) { if ($service.Name -ceq 'WhimwrenCISwapBroker') { throw 'FLEET_SERVICE_IMAGE_REFUSED' } }
function Get-FleetFirewallRules { @([pscustomobject]@{ Name = 'WhimwrenCIResident-BlockOutbound' }) }
function Assert-FleetFirewallOwnership($rule) { }
`);
  return file;
}

test('采集器：12-10 现场形状（库 1009、配置目录里有 .vhdx、install 只剩三份且 backfill 空、父目录不可列）给出对的事实', { skip }, async t => {
  const site = siteOf(t);
  const lifecycle = lifecycleStandIn(site);
  const tmp = tempDir(t, 'fleet-facts-probe-');
  const facts = await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle,
    runProbe: powershellProbe({ tempDir: tmp }), now: () => NOW, fsImpl: site.fsImpl });
  assert.equal(facts.contract, FLEET_FACTS_CONTRACT);
  assert.equal(facts.collectorVersion, FLEET_FACTS_COLLECTOR_VERSION);
  assert.equal(facts.observedAt, new Date(NOW).toISOString());
  assert.equal(facts.nodeId, NODE);
  // 只读试载：真实 RegLoadAppKey 对坏库的返回值
  assert.deepEqual({ ...facts.hive }, { ok: true, code: null, sid: COMPANION, profileDirectory: site.profile, rc: 1009 }, JSON.stringify(facts.hive));
  assert.deepEqual(facts.inventory.companionHiveUnloadable, { sid: COMPANION, profileDirectory: site.profile, originalRc: 1009, retryRc: 1009, copyRc: 1009, refusalClass: 'HIVE_CORRUPT' });
  assert.deepEqual([facts.inventory.ok, facts.inventory.companionSid, facts.inventory.residue], [true, COMPANION, ['account:whimwren-companion']]);
  // PR-B (a)：Broker 以 SYSTEM 跑，探针读安装记的操作者（companion-account.json 的 operatorSid），不是自己的 S-1-5-18
  assert.deepEqual([facts.inventory.operatorSid, facts.inventory.operatorWslFailure, facts.inventory.unknown],
    [OPERATOR, 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE', ['OPERATOR_WSL']], JSON.stringify(facts.inventory));
  assert.deepEqual(facts.profileVhdx, { ok: true, code: null, complete: true, paths: [path.join(site.profile, 'AppData', 'Local', 'wsl', 'data', 'ext4.vhdx')] });
  assert.deepEqual(facts.companionAccount, { ok: true, code: null, comment: 'Whimwren Independent CI companion', administrator: false, local: true, caller: false });
  assert.deepEqual(facts.profilePin, { ok: true, code: null, profileDirectory: site.profile });
  assert.deepEqual(facts.hiveLoaded, { ok: true, code: null, loaded: false });
  assert.deepEqual(facts.ownership, { services: [{ name: 'WhimwrenCIResident', ok: true, code: null }, { name: 'WhimwrenCISwapBroker', ok: false, code: 'FLEET_SERVICE_IMAGE_REFUSED' }],
    firewall: [{ name: 'WhimwrenCIResident-BlockOutbound', ok: true, code: null }] });
  assert.deepEqual(facts.upgrade, { ok: true, code: null, state: null, opId: null, inFlight: false });
  // install 只剩三份，带内容哈希；backfill 的 sources 是空的
  assert.deepEqual(facts.install.files.map(f => f.name), ['backfill-manifest.json', 'companion-account.json', 'install-receipt.json']);
  assert.ok(facts.install.files.every(f => /^[0-9a-f]{64}$/.test(f.sha256) && f.size > 0));
  assert.deepEqual(facts.install.records['backfill-manifest.json'].sources, []);
  assert.equal(facts.install.records['companion-account.json'].companionSid, COMPANION);
  assert.equal(Object.hasOwn(facts.install.records, 'companion-wsl.json'), false);
  // 父目录不可列、backfill 不点名：readNode 找不到任何保留根
  assert.deepEqual(facts.keptRoots, { parentListable: false, code: 'EPERM', named: [], roots: [] });
  assert.deepEqual(facts.progress, { exists: false, sha256: null, size: null, value: null });
  const present = Object.fromEntries(facts.readNode.files.map(f => [f.path, f.exists]));
  assert.deepEqual(Object.keys(present).filter(k => present[k]).sort(), ['install/backfill-manifest.json', 'install/companion-account.json', 'install/install-receipt.json']);
  assert.match(facts.readNode.digest, /^[0-9a-f]{64}$/);
  assert.equal(fleetFactsPayload(facts, NOW), facts, '采集结果本身就合心跳契约');
});

test('采集器：探针收到 companion-account.json 的 operatorSid；读不到或不是 S-1-5-21 就传空，由门标未演算', async t => {
  const seen = [];
  const runProbe = async (lifecycle, options) => { seen.push(options?.operatorSid); return { probeError: 'X' }; };
  const site = siteOf(t);
  await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle: 'x.ps1', runProbe, now: () => NOW, fsImpl: site.fsImpl });
  fs.writeFileSync(path.join(site.install, 'companion-account.json'), JSON.stringify({ operatorSid: 'S-1-5-18' }));
  await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle: 'x.ps1', runProbe, now: () => NOW, fsImpl: site.fsImpl });
  fs.rmSync(path.join(site.install, 'companion-account.json'));
  await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle: 'x.ps1', runProbe, now: () => NOW, fsImpl: site.fsImpl });
  assert.deepEqual(seen, [OPERATOR, '', '']);
  // 探针命令行：有 SID 才带 -OperatorSid，空就不带（探针里缺省为空串，Get-FleetInventory 回落到探针自己的 S-1-5-18，门见不是 S-1-5-21 记 OPERATOR_WSL 未演算）
  const calls = [];
  const execFileImpl = (file, args, options, done) => { calls.push(args); done(null, '{}'); };
  const probe = powershellProbe({ tempDir: tempDir(t, 'fleet-facts-probe-'), execFileImpl });
  await probe('L.ps1', { operatorSid: OPERATOR });
  await probe('L.ps1', { operatorSid: '' });
  assert.deepEqual(calls.map(a => a.slice(a.indexOf('-Lifecycle'))), [['-Lifecycle', 'L.ps1', '-OperatorSid', OPERATOR], ['-Lifecycle', 'L.ps1']]);
  assert.match(FLEET_FACTS_PROBE_PS, /Get-FleetNodeFacts -OperatorSid \$OperatorSid/);
  assert.equal(FLEET_FACTS_COLLECTOR_VERSION, 2, 'inventory 多了 operatorSid、operatorWslFailure：采集器 v2');
});

test('采集器：inventory.operatorSidSource 说明 operatorSid 从哪来（record 记录值 / missing 没记 / malformed 记了但不是 S-1-5-21），探针失败时也带', async t => {
  const site = siteOf(t);
  const account = path.join(site.install, 'companion-account.json');
  const ok = async runProbe => collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle: 'x.ps1', runProbe, now: () => NOW, fsImpl: site.fsImpl });
  const seen = [];
  const probe = async (lifecycle, options) => { seen.push(options.operatorSid); return { inventory: { ok: true, code: null, complete: true } }; };
  const sources = [];
  sources.push((await ok(probe)).inventory.operatorSidSource);
  fs.writeFileSync(account, JSON.stringify({ operatorSid: 'S-1-5-18' }));
  sources.push((await ok(probe)).inventory.operatorSidSource);
  fs.writeFileSync(account, JSON.stringify({ companionSid: COMPANION }));
  sources.push((await ok(probe)).inventory.operatorSidSource);
  fs.rmSync(account);
  sources.push((await ok(probe)).inventory.operatorSidSource);
  assert.deepEqual(sources, ['record', 'malformed', 'missing', 'missing']);
  assert.deepEqual(seen, [OPERATOR, '', '', ''], '非法值不传给探针');
  fs.writeFileSync(account, JSON.stringify({ operatorSid: 'S-1-5-18' }));
  const failed = await ok(async () => { throw new Error('boom'); });
  assert.equal(failed.inventory.ok, false);
  assert.equal(failed.inventory.operatorSidSource, 'malformed', '探针失败也留下 operatorSid 来源');
});

test('采集器：探针跑不起来只记码，文件事实照采', async t => {
  const site = siteOf(t);
  fs.writeFileSync(path.join(site.journalRoot, 'operation.json'), '{"opId":"x","phase":"install"}');
  const facts = await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle: 'missing.ps1',
    runProbe: async () => { const e = new Error('spawn'); e.code = 'ENOENT'; throw e; }, now: () => NOW, fsImpl: site.fsImpl });
  for (const key of ['inventory', 'hive', 'profileVhdx', 'companionAccount', 'profilePin', 'hiveLoaded']) {
    assert.deepEqual([facts[key].ok, facts[key].code], [false, 'PROBE_FAILED:ENOENT'], key);
  }
  assert.deepEqual([facts.upgrade.ok, facts.upgrade.inFlight], [false, null]);
  assert.equal(facts.install.files.length, 3);
  assert.deepEqual(facts.progress.value, { opId: 'x', phase: 'install' });
  assert.equal(fleetFactsPayload(facts, NOW), facts);
});

// 探针结果被 PowerShell 管道里的杂散输出污染（结果塌成数组/标量/空）：采集器记带形状的 PROBE_FAILED 码，不是不带码的 PROBE_MISSING。
test('采集器：探针结果不是对象（数组、标量、空）记 PROBE_FAILED:ARRAY/SCALAR/NULL，各节带码', async t => {
  const site = siteOf(t);
  for (const [label, reply, code] of [['数组', [{ ok: true }], 'PROBE_FAILED:ARRAY'], ['标量', 42, 'PROBE_FAILED:SCALAR'], ['空', null, 'PROBE_FAILED:NULL']]) {
    const facts = await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle: 'x.ps1',
      runProbe: async () => reply, now: () => NOW, fsImpl: site.fsImpl });
    for (const key of ['inventory', 'hive', 'profileVhdx', 'companionAccount', 'profilePin', 'hiveLoaded']) {
      assert.deepEqual([facts[key].ok, facts[key].code], [false, code], `${label}：${key}`);
    }
    // upgrade 节拿不到探针的 upgradeRefusal 时记自己的 PROBE_MISSING（与探针跑不起来的既有用例一致）
    assert.deepEqual([facts.upgrade.ok, facts.upgrade.code, facts.upgrade.inFlight], [false, 'PROBE_MISSING', null], label);
    assert.deepEqual(facts.ownership.services, [{ name: null, ok: false, code }], label);
    assert.equal(facts.install.files.length, 3, '文件事实照采');
    assert.equal(fleetFactsPayload(facts, NOW), facts);
  }
});

// inventory.wsl 单元素、有内容：PowerShell 单元素数组转 JSON 会塌成对象，采集器必须仍是长度 1 的数组、字段完整。
test('采集器：inventory.wsl 单元素有内容时仍是长度 1 的数组，字段完整', { skip }, async t => {
  const site = siteOf(t);
  const file = path.join(site.root, 'package-lifecycle.ps1');
  fs.writeFileSync(file, `\ufeff$FleetResources = [ordered]@{ ciRoot = ${psq(site.ciRoot)}; journalRoot = ${psq(site.journalRoot)}; account = 'whimwren-companion'
  services = @('WhimwrenCIResident'); firewallRules = @('WhimwrenCIResident-BlockOutbound') }
${load(LIFECYCLE, ['Initialize-FleetHiveLoader', 'Invoke-FleetRegLoadAppKey', 'Get-FleetProfileVhdxScan', 'Get-FleetFactsList', 'Get-FleetFactsCode', 'Get-FleetNodeFacts'])}
function Get-FleetInventory($Diagnostics, $OperatorSid) {
  # 现场有一份伴随 WSL：单元素、有内容（单元素数组塌成对象的防线就在这）。
  @{ complete = $true; residue = @(); unknown = @(); companionWslFailure = $null; companionWsl = $null
    operatorSid = $OperatorSid; operatorWslFailure = $null
    companionSid = ${psq(COMPANION)}; wsl = @(@{ name = 'whimwren-ci'; kind = 'wsl2'; ownerSid = ${psq(COMPANION)}; basePath = ${psq(site.profile)} })
    companionHiveUnloadable = $null }
}
function Get-FleetProfileDirectory([string]$sid) { if ($sid -cne ${psq(COMPANION)}) { throw 'WRONG_SID' }; ${psq(site.profile)} }
function Get-FleetCompanionAccountFacts([string]$sid) { @{ comment = 'x'; administrator = $false; local = $true; caller = $false } }
function Get-FleetCompanionProfilePin([string]$sid) { ${psq(site.profile)} }
function Test-FleetHiveLoaded([string]$sid, [string]$profile) { $false }
function Assert-FleetNoUpgradeInFlight { }
function Get-FleetServices { @() }
function Get-FleetFirewallRules { @() }
`);
  const facts = await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle: file,
    runProbe: powershellProbe({ tempDir: tempDir(t, 'fleet-facts-probe-') }), now: () => NOW, fsImpl: site.fsImpl });
  assert.ok(Array.isArray(facts.inventory.wsl), `wsl 必须是数组，实得 ${JSON.stringify(facts.inventory.wsl)}`);
  assert.equal(facts.inventory.wsl.length, 1);
  assert.deepEqual(facts.inventory.wsl[0], { name: 'whimwren-ci', kind: 'wsl2', ownerSid: COMPANION, basePath: site.profile });
});

// 已装 package-lifecycle.ps1 只定义 Get-FleetNodeFacts（返回固定的哨兵值）：探针各节必须带出它的事实。
function nodeFactsOnlyLifecycle(site, body) {
  const file = path.join(site.root, 'package-lifecycle.ps1');
  fs.writeFileSync(file, `\ufeff${body}\n`);
  return file;
}
const SENTINEL_PS = `function Get-FleetNodeFacts {
  [ordered]@{
    inventory = [ordered]@{ ok = $true; code = $null; complete = $true; residue = @('sentinel-residue'); unknown = @(); companionWslFailure = $null
      companionSid = 'S-1-5-21-1-2-3-1008'; companionHiveUnloadable = $null; wsl = @([ordered]@{ name = 'wsl-a'; kind = 'k'; ownerSid = 'S-1-5-18'; basePath = 'C:\\x' }) }
    hive = [ordered]@{ ok = $true; code = $null; sid = 'S-1-5-21-1-2-3-1008'; profileDirectory = 'C:\\Users\\sentinel'; rc = 4242 }
    profileVhdx = [ordered]@{ ok = $true; code = $null; complete = $true; paths = @() }
    companionAccount = [ordered]@{ ok = $true; code = $null; comment = 'sentinel'; administrator = $false; local = $true; caller = $false }
    profilePin = [ordered]@{ ok = $true; code = $null; profileDirectory = 'C:\\Users\\sentinel' }
    hiveLoaded = [ordered]@{ ok = $true; code = $null; loaded = $false }
    upgradeRefusal = [ordered]@{ ok = $false; code = 'FLEET_UPGRADE_IN_PROGRESS' }
    ownership = [ordered]@{ services = @([ordered]@{ name = 'svc'; ok = $true; code = $null }); firewall = @() }
    ciRoot = 'C:\\sentinel'; journalRoot = 'C:\\sentinel-journal'
  }
}`;

test('探针各节带出已装 Get-FleetNodeFacts 的事实，不是 PROBE_FAILED:LIFECYCLE_NOT_INSTALLED 或探针自己拼的', { skip }, async t => {
  const site = siteOf(t);
  const lifecycle = nodeFactsOnlyLifecycle(site, SENTINEL_PS);
  const facts = await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle,
    runProbe: powershellProbe({ tempDir: tempDir(t, 'fleet-facts-probe-') }), now: () => NOW, fsImpl: site.fsImpl });
  assert.equal(facts.hive.rc, 4242, JSON.stringify(facts.hive));
  assert.deepEqual(facts.inventory.residue, ['sentinel-residue']);
  assert.deepEqual(facts.inventory.wsl, [{ name: 'wsl-a', kind: 'k', ownerSid: 'S-1-5-18', basePath: 'C:\\x' }]);
  assert.equal(facts.companionAccount.comment, 'sentinel');
  assert.deepEqual(facts.ownership.services, [{ name: 'svc', ok: true, code: null }]);
  assert.deepEqual([facts.upgrade.ok, facts.upgrade.code, facts.upgrade.inFlight], [true, 'FLEET_UPGRADE_IN_PROGRESS', true]);
  assert.equal(fleetFactsPayload(facts, NOW), facts);
});

test('探针：已装脚本没有 Get-FleetNodeFacts 或点源即抛，只记码，不挡文件事实', { skip }, async t => {
  for (const body of ['# 没有任何函数', 'throw "FLEET_FIXTURE_DOTSOURCE_REFUSED"']) {
    const site = siteOf(t);
    const facts = await collectFleetFacts({ ciRoot: site.ciRoot, journalRoot: site.journalRoot, lifecycle: nodeFactsOnlyLifecycle(site, body),
      runProbe: powershellProbe({ tempDir: tempDir(t, 'fleet-facts-probe-') }), now: () => NOW, fsImpl: site.fsImpl });
    for (const key of ['inventory', 'hive', 'profileVhdx', 'companionAccount', 'profilePin', 'hiveLoaded']) {
      assert.equal(facts[key].ok, false, key);
      assert.match(facts[key].code, /^PROBE_FAILED:(System\.Management\.Automation\.CommandNotFoundException|FLEET_FIXTURE_DOTSOURCE_REFUSED)$/, key);
    }
    assert.equal(facts.install.files.length, 3, '文件事实照采');
    assert.equal(fleetFactsPayload(facts, NOW), facts);
  }
});

test('探针只调已装 package-lifecycle.ps1 现成的 Get-FleetNodeFacts；readNode 原始输入清单与 install.mjs 一致', () => {
  const lifecycle = fs.readFileSync(LIFECYCLE, 'utf8');
  // 探针自己垫的帮手（只在 bootstrap.ps1 没先定义时才垫）不算 package-lifecycle.ps1 的函数。
  const shims = new Set([...FLEET_FACTS_PROBE_PS.matchAll(/\bfunction ([A-Za-z-]+)/g)].map(m => m[1]));
  const called = [...new Set(FLEET_FACTS_PROBE_PS.match(/\b(?:Get|Test|Assert|Invoke|Initialize)-Fleet[A-Za-z]+\b/g))].filter(n => !shims.has(n)).sort();
  assert.deepEqual(called, ['Get-FleetNodeFacts'], '探针不另写判定，只调这一个现成函数');
  for (const name of called) {
    const defined = lifecycle.match(new RegExp(`^function ${name}\\b`, 'gm')) ?? [];
    assert.equal(defined.length, 1, `${name} 在 package-lifecycle.ps1 里定义 ${defined.length} 次`);
  }
  const body = fs.readFileSync(INSTALL, 'utf8').match(/^export async function readNode\b[\s\S]*?^}$/m)[0];
  const literal = s => [...s.matchAll(/'([^']+)'/g)].map(m => m[1]);
  const read = new Set();
  for (const [, args] of body.matchAll(/\bat\(([^)]*)\)/g)) if (!/\bn\b/.test(args) && !args.includes("'responses'")) read.add(literal(args).join('/'));
  for (const [, args] of body.matchAll(/path\.join\(responses, ([^)]*)\)/g)) read.add(['upgrade', 'mailbox', 'responses', ...literal(args)].join('/'));
  for (const n of RECORD_FILES) read.add(`record/${n}`);
  assert.deepEqual([...read].sort(), [...READ_NODE_INPUTS].sort());
});

const facts = (o = {}) => ({ contract: FLEET_FACTS_CONTRACT, collectorVersion: FLEET_FACTS_COLLECTOR_VERSION, observedAt: new Date(NOW - 60_000).toISOString(),
  nodeId: NODE, inventory: { ok: true }, hive: { ok: true, rc: 1009 }, profileVhdx: { ok: true }, companionAccount: { ok: true }, profilePin: { ok: true },
  hiveLoaded: { ok: true }, upgrade: { ok: true }, ownership: { services: [], firewall: [] }, install: { files: [] }, keptRoots: { roots: [] },
  progress: { exists: false }, readNode: { files: [] }, ...o });
const status = () => ({ writtenAt: NOW - 10_000, executor: { state: 'IDLE' }, halt: null, paused: false, intakePause: null, current: null,
  node: { name: 'node-a', mode: 'ACTIVE', probe: { at: NOW, result: 'held' } }, versions: { windows: { ciSourceManifestSha256: 'c'.repeat(64) } } });

test('心跳可选键 fleet_facts：服务端键表里有，合契约的事实原样带上，过期、不合契约、读不出都不带，指纹不随它变', async t => {
  assert.ok(HEARTBEAT_INPUT_KEYS.includes('fleet_facts'));
  const value = facts();
  const p = heartbeatPayload({ nodeName: 'node-a', status: status(), serviceRunning: true, now: NOW, facts: value });
  assert.deepEqual(p.fleet_facts, value);
  assert.ok(Object.keys(p).every(k => HEARTBEAT_INPUT_KEYS.includes(k)));
  assert.deepEqual(JSON.parse(JSON.stringify(p)).fleet_facts, value, '线上 JSON 往返不变');
  // 快照读不出（UNKNOWN）照样带：坏掉的节点最需要上报事实
  assert.deepEqual(heartbeatPayload({ nodeName: 'node-a', status: null, statusError: true, now: NOW, facts: value }).fleet_facts, value);
  for (const bad of [facts({ observedAt: new Date(NOW - 16 * 60_000).toISOString() }), facts({ contract: 'x' }), facts({ collectorVersion: FLEET_FACTS_COLLECTOR_VERSION - 1 }), facts({ hive: null }), null, 'x']) {
    assert.equal(Object.hasOwn(heartbeatPayload({ nodeName: 'node-a', status: status(), serviceRunning: true, now: NOW, facts: bad }), 'fleet_facts'), false, JSON.stringify(bad));
  }
  // 伴随进程从 state/fleet-facts.json 读
  const root = tempDir(t, 'fleet-facts-read-');
  fs.mkdirSync(path.join(root, 'state'));
  assert.equal(await readFleetFacts({ root, now: NOW }), null);
  fs.writeFileSync(path.join(root, ...FLEET_FACTS_FILE.split('/')), JSON.stringify(value));
  assert.deepEqual(await readFleetFacts({ root, now: NOW }), value);
  // step()：端口 readFleetFacts 读到的事实随这一拍发出
  const sent = [];
  const hb = new CompanionHeartbeat({ nodeName: 'node-a', scope: 'global', clock: () => NOW, readToken: async () => 'whimwren_hbt_FixtureHeartbeatToken0123456789abcdefghijkl',
    readStatus: async () => status(), serviceRunning: async () => true, readFleetFacts: ({ now }) => readFleetFacts({ root, now }),
    transport: async msg => { sent.push(msg.payload); return { ok: true, tokenRefused: false, notRegistered: false, autoHandovers: [], watchdogTickAt: NOW, watchdogStale: false }; },
    memory: { get: async () => 0, set: async () => {} } });
  await hb.step();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].fleet_facts, value);
});

// 采集器 v2 (b)（PLAN-25282558-gate-fix-20261211 三 (b)）：伴随 WSL 记录只一份纯判定（rollout/fleet/companion-wsl-record.mjs），install.mjs
// judgeNode 调它，门从候选提交 import 它。DESK 12-10 的 facts 判出 NODE_COMPANION_WSL_RECORD_REFUSED（节点 readNode 对同一份文件的码，
// fixtures DESK_INSTALL_CODES）；judgeNode 的 NODE_COMPANION_* 与它对同一输入逐项相同；facts 判不了的记 notEvaluated，不拒。
// 放在本文件：install.test.mjs 不在任何必需套件里（ci-uncovered-tests.json），修前红挡不住合入。
test('伴随 WSL 记录：judgeNode 与门同一份纯判定；DESK facts 判出 NODE_COMPANION_WSL_RECORD_REFUSED，判不了的记未演算', async t => {
  const { judgeCompanionWslRecord, judgeCompanionWslRecordFacts } = await import('../rollout/fleet/companion-wsl-record.mjs');
  const { DESK_INSTALL_CODES, deskFacts } = await import('../rollout/fleet/test/fixtures/ringwalk-desk-20261210.mjs');
  const { judgeNode, readNode } = await import('../rollout/fleet/install.mjs');
  const { fleetFacts, nodeSite } = await import('../rollout/fleet/test/fleet-fixtures.mjs');
  const desk = judgeCompanionWslRecordFacts(await deskFacts(tempDir(t, 'fleetdesk'), NOW));
  assert.deepEqual(desk.refusals.map(r => r.code), [...DESK_INSTALL_CODES]);
  // facts 不带记录里的 profile（ownerSid），也不带 policy 的 distribution：点名未演算，不猜
  assert.ok(desk.notEvaluated.includes('COMPANION_ACCOUNT_OWNER_SID'), JSON.stringify(desk));
  const b = await nodeSite(t, 'b', fleetFacts(), { companionAccount: true, now: NOW });
  const same = async (label, recordState, record) => {
    const f = await readNode({ root: b.root, now: NOW, factsOnly: true });
    const fromNode = judgeNode(f, { now: NOW }).needs.filter(n => n.code.startsWith('NODE_COMPANION_')).map(n => [n.code, n.detail]);
    const pure = judgeCompanionWslRecord({ account: JSON.parse(f.caBytes.toString('utf8')), ownerSid: b.profile.ownerSid, recordState, record,
      distribution: b.profile.wslDistribution });
    assert.deepEqual(fromNode, pure.refusals.map(r => [r.code, r.detail]), label);
    return pure;
  };
  const live = path.join(b.root, 'install', 'companion-wsl.json');
  const qualified = JSON.parse(fs.readFileSync(live, 'utf8'));
  assert.deepEqual((await same('合格的记录', 'found', qualified)).refusals, []);
  await fsp.writeFile(live, JSON.stringify({ ...qualified, stage: 'imported' }));
  assert.deepEqual((await same('还没 qualified 的记录', 'found', { ...qualified, stage: 'imported' })).refusals.map(r => r.items), [['stage']]);
  await fsp.rm(live);
  assert.deepEqual((await same('活的、保留根里都没有', 'none')).refusals.map(r => r.code), ['NODE_COMPANION_WSL_RECORD_REFUSED']);
  // 判不了的：只在 SYSTEM 列父目录时看到的保留根、保留根里记录的内容、policy 的 distribution
  const account = { contract: 'whimwren.independent-ci.companion-account/1', companionSid: b.profile.ownerSid, operatorSid: OPERATOR };
  const noKept = { parentListable: true, code: null, named: [], roots: [] };
  const kept = source => ({ install: { listable: true, code: null, files: [{ name: 'companion-account.json' }], records: { 'companion-account.json': account } },
    keptRoots: { ...noKept, roots: [{ name: 'resident-uninstalled-20261201T000000Z-ab', source, companionWsl: { exists: true, sha256: 'a'.repeat(64) } }] } });
  for (const [source, item] of [['listing', 'COMPANION_WSL_RECORD_KEPT_LISTING_ONLY'], ['backfill', 'COMPANION_WSL_RECORD_CONTENT']]) {
    const r = judgeCompanionWslRecordFacts(kept(source));
    assert.deepEqual([r.refusals, r.notEvaluated.includes(item)], [[], true], source);
  }
  const r = judgeCompanionWslRecordFacts({ install: { listable: true, code: null, files: [{ name: 'companion-account.json' }, { name: 'companion-wsl.json' }],
    records: { 'companion-account.json': account, 'companion-wsl.json': { ...qualified, stage: 'imported' } } }, keptRoots: noKept });
  assert.deepEqual([r.refusals.map(x => x.items), r.notEvaluated.includes('COMPANION_WSL_RECORD_DISTRIBUTION')], [[['stage']], true]);
  assert.deepEqual(judgeCompanionWslRecordFacts({ install: { listable: true, code: null, files: [], records: {} }, keptRoots: noKept }),
    { refusals: [], notEvaluated: [] }, '不是伴随账户节点：不判');
});
