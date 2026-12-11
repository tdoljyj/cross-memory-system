// 节点安装事实采集（任务 25282558 第 2 块；D:/w/tmp/PLAN-ringwalk-20261210.md §2「现场状态从哪来：新增上报」、§8「采集与上报」）。
// 只把已装代码里现成判定函数（package-lifecycle.ps1 的 Get-*/Test-*/Assert-*、install.mjs readNode 读的原始输入）的返回值
// 串起来，不写新判定：门（发布前环走）读这份事实，拿同一份代码去判。沿用 fleet_delivery 的「Broker（LocalSystem）观测 →
// 伴随心跳携带」：Broker 以 SYSTEM 跑 collectFleetFacts、把结果写到 <resident>\state\fleet-facts.json（FLEET_FACTS_FILE），
// 伴随进程 readFleetFacts 读它，心跳可选键 fleet_facts 带上云，服务端存 clued_private.fleet_node_facts_v1（每节点最新一行），
// 登记快照 fleet_delivery_registry_v1 的节点行带 facts。
//
// 契约（clued.independent-ci.fleet-facts/1；门按它读，改形状必须升 contract 与 collectorVersion）：
// {
//   contract: 'clued.independent-ci.fleet-facts/1', collectorVersion: 1, observedAt: ISO 时间（采集完成时刻）,
//   nodeId: uuid | null                               install-receipt.json 的 node.nodeId（读不到为 null）
//   inventory: { ok, code, complete, residue: [string], unknown: [string], companionWslFailure, companionSid,
//                companionHiveUnloadable: null | { sid, profileDirectory, originalRc, retryRc, copyRc, refusalClass } }
//                                                    Get-FleetInventory（抛错时 ok=false、code=异常消息，其余为 null）
//   hive: { ok, code, sid, profileDirectory, rc }     Invoke-FleetRegLoadAppKey(<profile>\NTUSER.DAT, KEY_READ) 只读试载，
//                                                    载上即释放句柄卸载；rc 是 RegLoadAppKey 的 Win32 返回值（0 成功，1009 坏库）
//   profileVhdx: { ok, code, complete, paths: [string] }        Get-FleetProfileVhdxScan(<companion profile>)
//   companionAccount: { ok, code, comment, administrator, local, caller }   Get-FleetCompanionAccountFacts(<companion sid>)
//   profilePin: { ok, code, profileDirectory }        Get-FleetCompanionProfilePin(<companion sid>)（'' = 收据没钉）
//   hiveLoaded: { ok, code, loaded }                  Test-FleetHiveLoaded(<companion sid>, <profile>)
//   upgrade: { ok, code, state, opId, inFlight }      upgrade\status.json 的 op 与 Assert-FleetNoUpgradeInFlight 的拒绝码
//                                                    （code=null 即不在途；inFlight=false/true，判不出为 null）
//   ownership: { services: [{ name, ok, code }], firewall: [{ name, ok, code }] }
//                                                    Get-FleetServices/Get-FleetFirewallRules 每项过 Assert-Fleet*Ownership
//   install: { listable, code, files: [{ name, size, sha256 }], records: { <name>: 解析后的 JSON | null } }
//                                                    resident\install 的清单与内容哈希；records 只收 companion-account.json、
//                                                    companion-wsl.json、backfill-manifest.json 三份小记录
//   keptRoots: { parentListable, code, named: [string], roots: [{ name, source: 'listing'|'backfill'|'both',
//                companionWsl: { exists, sha256 } }] }  readNode 找 companion-wsl.json 的同一来源：父目录清单与 backfill 名单
//   progress: { exists, sha256, size, value }         C:\ProgramData\CluedFleetLifecycle\operation.json（value 为解析结果）
//   readNode: { digest, files: [{ path, exists, sha256 }] }   readNode 读的原始输入（READ_NODE_INPUTS）的存在与内容哈希；
//                                                    digest = sha256(canonicalJson(files))
// }
// 每一项都 { ok, code } 自带结果：一项读不出只记它的码，不挡别的项（规则「辅助功能出错只能不做」）。
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, sha256, UUID } from './canonical.mjs';
import { freshDeliveryTime } from './fleet-delivery-evidence.mjs';
import { readBounded } from './store.mjs';

export const FLEET_FACTS_CONTRACT = 'clued.independent-ci.fleet-facts/1';
export const FLEET_FACTS_COLLECTOR_VERSION = 1;
// 相对 resident 根：Broker 写、伴随进程读（伴随进程读不了 broker\）。
export const FLEET_FACTS_FILE = 'state/fleet-facts.json';
// 读一份事实用同一读法、同一上限（readFleetDeliveryEvidence 的 256 KiB）。
const READ_LIMIT = 262144;
// install.mjs readNode 读的原始输入（相对 resident 根），与 rollout/fleet/ports.mjs RECORD_FILES 同序；test/fleet-facts.test.mjs 核对二者一致。
export const READ_NODE_INPUTS = Object.freeze([
  'install/install-receipt.json', 'upgrade/current.json',
  ...['record-manifest.json', 'installation.json', 'acceptance.json', 'source-manifest.json', 'signers.json'].map(n => `record/${n}`),
  'config/policy.json', 'config/companion.json', 'runtime/node.exe',
  'install/companion-account.json', 'install/companion-wsl.json', 'install/backfill-manifest.json',
  'upgrade/mailbox/responses/version-facts.json', 'upgrade/mailbox/responses/roles-public.json', 'state/PAUSED.json',
]);
const INSTALL_RECORDS = Object.freeze(['companion-account.json', 'companion-wsl.json', 'backfill-manifest.json']);
// readNode 认的保留根名（install.mjs：resident-uninstalled-<时间>-<hex>）。
const KEPT_ROOT = /^resident-uninstalled-[0-9]{8}T[0-9]{6}Z-[0-9a-f]+$/;
const KEPT_ROOT_IN_TEXT = /resident-uninstalled-[0-9]{8}T[0-9]{6}Z-[0-9a-f]+/g;

// 以 SYSTEM 跑的 PowerShell 探针：点源已装的 package-lifecycle.ps1，只调它现成的函数，每项单独 try/catch 记码。
// bootstrap.ps1 里定义、生命周期函数要用的四个小工具缺了才补（与 bootstrap.ps1 同义）。
export const FLEET_FACTS_PROBE_PS = String.raw`param([Parameter(Mandatory=$true)][string]$Lifecycle)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Web.Extensions
if (-not (Get-Command Get-Key -ErrorAction SilentlyContinue)) {
  function Get-Key($d, [string]$k) { if ($d -is [Collections.IDictionary] -and ([Collections.IDictionary]$d).Contains($k)) { $d[$k] } else { $null } }
}
if (-not (Get-Command Stop-StageWithCause -ErrorAction SilentlyContinue)) {
  function Stop-StageWithCause([string]$code, [string]$cause) { if ($cause) { $code += ':' + $cause }; throw $code }
}
if (-not (Get-Command Protect-FleetDebugText -ErrorAction SilentlyContinue)) { function Protect-FleetDebugText([string]$text) { '[redacted]' } }
if (-not (Get-Command Get-FleetDebugErrorDetails -ErrorAction SilentlyContinue)) { function Get-FleetDebugErrorDetails($record) { $null } }
. $Lifecycle
function Get-FactsList($value) { if ($null -eq $value) { return ,@() }; ,@($value) }
function Get-FactsCode($record) { $m = [string]$record.Exception.Message; if ($m -cmatch '^[A-Z][A-Z0-9_:./-]{1,199}$') { $m } else { $record.Exception.GetType().FullName } }
$facts = [ordered]@{}
$companionSid = $null
try {
  $inventory = Get-FleetInventory ([Collections.Generic.List[object]]::new())
  $unloadable = Get-Key $inventory 'companionHiveUnloadable'
  $evidence = Get-Key $unloadable 'evidence'
  $companionSid = [string](Get-Key $inventory 'companionSid')
  $facts.inventory = [ordered]@{ ok = $true; code = $null; complete = [bool](Get-Key $inventory 'complete')
    residue = (Get-FactsList (Get-Key $inventory 'residue')); unknown = (Get-FactsList (Get-Key $inventory 'unknown'))
    companionWslFailure = (Get-Key $inventory 'companionWslFailure'); companionSid = $(if ($companionSid) { $companionSid } else { $null })
    companionHiveUnloadable = $(if ($unloadable) { [ordered]@{ sid = (Get-Key $unloadable 'sid'); profileDirectory = (Get-Key $unloadable 'profileDirectory')
      originalRc = (Get-Key $evidence 'originalRc'); retryRc = (Get-Key $evidence 'retryRc'); copyRc = (Get-Key $evidence 'copyRc')
      refusalClass = (Get-Key $evidence 'refusalClass') } } else { $null }) }
} catch {
  $facts.inventory = [ordered]@{ ok = $false; code = (Get-FactsCode $_); complete = $null; residue = $null; unknown = $null
    companionWslFailure = $null; companionSid = $null; companionHiveUnloadable = $null }
}
if (-not $companionSid) {
  try { $companionSid = [string](Get-LocalUser -Name $FleetResources.account -ErrorAction Stop).SID.Value } catch { $companionSid = $null }
}
$profile = $null
if ($companionSid) { try { $profile = [string](Get-FleetProfileDirectory $companionSid) } catch { $profile = $null } }
$facts.hive = [ordered]@{ ok = $false; code = 'NO_COMPANION_PROFILE'; sid = $companionSid; profileDirectory = $profile; rc = $null }
if ($profile) {
  try {
    Initialize-FleetHiveLoader
    $load = Invoke-FleetRegLoadAppKey (Join-Path $profile 'NTUSER.DAT') 0x20019
    if ($null -ne $load.handle) { $load.handle.Dispose() }
    $facts.hive.ok = $true; $facts.hive.code = $null; $facts.hive.rc = [int]$load.rc
  } catch { $facts.hive.code = (Get-FactsCode $_) }
}
$facts.profileVhdx = [ordered]@{ ok = $false; code = 'NO_COMPANION_PROFILE'; complete = $null; paths = $null }
if ($profile) {
  try { $scan = Get-FleetProfileVhdxScan $profile; $facts.profileVhdx = [ordered]@{ ok = $true; code = $null; complete = [bool]$scan.complete; paths = (Get-FactsList $scan.paths) } }
  catch { $facts.profileVhdx.code = (Get-FactsCode $_) }
}
$facts.companionAccount = [ordered]@{ ok = $false; code = 'NO_COMPANION_ACCOUNT'; comment = $null; administrator = $null; local = $null; caller = $null }
$facts.profilePin = [ordered]@{ ok = $false; code = 'NO_COMPANION_ACCOUNT'; profileDirectory = $null }
$facts.hiveLoaded = [ordered]@{ ok = $false; code = 'NO_COMPANION_PROFILE'; loaded = $null }
if ($companionSid) {
  try { $a = Get-FleetCompanionAccountFacts $companionSid
    $facts.companionAccount = [ordered]@{ ok = $true; code = $null; comment = [string]$a.comment; administrator = [bool]$a.administrator; local = [bool]$a.local; caller = [bool]$a.caller } }
  catch { $facts.companionAccount.code = (Get-FactsCode $_) }
  try { $facts.profilePin = [ordered]@{ ok = $true; code = $null; profileDirectory = [string](Get-FleetCompanionProfilePin $companionSid) } }
  catch { $facts.profilePin.code = (Get-FactsCode $_) }
  if ($profile) {
    try { $facts.hiveLoaded = [ordered]@{ ok = $true; code = $null; loaded = [bool](Test-FleetHiveLoaded $companionSid $profile) } }
    catch { $facts.hiveLoaded.code = (Get-FactsCode $_) }
  }
}
try { Assert-FleetNoUpgradeInFlight; $facts.upgradeRefusal = [ordered]@{ ok = $true; code = $null } }
catch { $facts.upgradeRefusal = [ordered]@{ ok = $false; code = (Get-FactsCode $_) } }
$services = @(); $firewall = @()
try { foreach ($s in @(Get-FleetServices)) { try { Assert-FleetServiceOwnership $s; $services += [ordered]@{ name = [string]$s.Name; ok = $true; code = $null } }
  catch { $services += [ordered]@{ name = [string]$s.Name; ok = $false; code = (Get-FactsCode $_) } } } }
catch { $services += [ordered]@{ name = $null; ok = $false; code = (Get-FactsCode $_) } }
try { foreach ($r in @(Get-FleetFirewallRules)) { try { Assert-FleetFirewallOwnership $r; $firewall += [ordered]@{ name = [string]$r.Name; ok = $true; code = $null } }
  catch { $firewall += [ordered]@{ name = [string]$r.Name; ok = $false; code = (Get-FactsCode $_) } } } }
catch { $firewall += [ordered]@{ name = $null; ok = $false; code = (Get-FactsCode $_) } }
$facts.ownership = [ordered]@{ services = $services; firewall = $firewall }
$facts.ciRoot = [string]$FleetResources.ciRoot
$facts.journalRoot = [string]$FleetResources.journalRoot
[Console]::Out.Write((ConvertTo-Json $facts -Depth 8 -Compress))
`;

const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
// 生产的探针执行：探针脚本写成临时 .ps1 由 Windows PowerShell 5.1 跑（-File 才能带参数），stdout 是一行 JSON。
// 超时沿用 execFile 默认（不设）；Broker 每轮一次，由 Broker 的轮次节拍约束。
export function powershellProbe({ powershell = POWERSHELL, tempDir, execFileImpl = execFile } = {}) {
  return async lifecycle => {
    const dir = await fs.mkdtemp(path.join(tempDir, 'fleet-facts-'));
    const script = path.join(dir, 'probe.ps1');
    try {
      await fs.writeFile(script, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(FLEET_FACTS_PROBE_PS, 'utf8')]));
      const stdout = await new Promise((resolve, reject) => execFileImpl(powershell,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Lifecycle', lifecycle],
        { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, out) => (error ? reject(error) : resolve(out))));
      return JSON.parse(String(stdout).replace(/^\uFEFF/, ''));
    } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
  };
}

const codeOf = error => (typeof error?.code === 'string' ? error.code : Number.isInteger(error?.code) ? `EXIT_${error.code}` : error?.name ?? 'ERROR');
const parseJson = bytes => { try { return JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
async function fileFact(file, fsImpl = fs) {
  try {
    const bytes = await fsImpl.readFile(file);
    return { exists: true, sha256: sha256(bytes), size: bytes.length, bytes };
  } catch (error) {
    return { exists: false, sha256: null, size: null, bytes: null, code: error?.code === 'ENOENT' ? null : codeOf(error) };
  }
}

async function installFacts(residentRoot, fsImpl) {
  const dir = path.join(residentRoot, 'install');
  let names;
  try { names = (await fsImpl.readdir(dir, { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name).sort(); }
  catch (error) { return { listable: false, code: codeOf(error), files: [], records: {} }; }
  const files = [], records = {};
  for (const name of names) {
    const f = await fileFact(path.join(dir, name), fsImpl);
    files.push({ name, size: f.size, sha256: f.sha256 });
    if (INSTALL_RECORDS.includes(name)) records[name] = f.bytes ? parseJson(f.bytes) : null;
  }
  return { listable: true, code: null, files, records };
}

async function keptRootFacts(residentRoot, fsImpl) {
  const parent = path.dirname(residentRoot);
  let listed = [], parentListable = true, code = null;
  try { listed = (await fsImpl.readdir(parent)).filter(n => KEPT_ROOT.test(n)); }
  catch (error) { parentListable = false; code = codeOf(error); }
  const backfill = await fileFact(path.join(residentRoot, 'install', 'backfill-manifest.json'), fsImpl);
  const named = backfill.bytes ? [...new Set(backfill.bytes.toString('utf8').match(KEPT_ROOT_IN_TEXT) ?? [])].sort() : [];
  const roots = [];
  for (const name of [...new Set([...listed, ...named])].sort().reverse()) {
    const wsl = await fileFact(path.join(parent, name, 'install', 'companion-wsl.json'), fsImpl);
    roots.push({ name, source: listed.includes(name) ? (named.includes(name) ? 'both' : 'listing') : 'backfill',
      companionWsl: { exists: wsl.exists, sha256: wsl.sha256 } });
  }
  return { parentListable, code, named, roots };
}

async function upgradeFacts(residentRoot, refusal, fsImpl) {
  const status = await fileFact(path.join(residentRoot, 'upgrade', 'status.json'), fsImpl);
  const op = status.bytes ? parseJson(status.bytes)?.op : null;
  const state = typeof op?.state === 'string' ? op.state : (status.exists ? 'UNREADABLE' : null);
  const known = refusal && typeof refusal.ok === 'boolean';
  return { ok: !!known, code: known ? refusal.code ?? null : 'PROBE_MISSING',
    state, opId: typeof op?.opId === 'string' ? op.opId : null,
    inFlight: !known ? null : refusal.code === null ? false : /UPGRADE_IN_PROGRESS/.test(refusal.code) ? true : null };
}

const failed = (code, keys) => ({ ok: false, code, ...Object.fromEntries(keys.map(k => [k, null])) });
const PROBE_PARTS = Object.freeze({
  inventory: ['complete', 'residue', 'unknown', 'companionWslFailure', 'companionSid', 'companionHiveUnloadable'],
  hive: ['sid', 'profileDirectory', 'rc'], profileVhdx: ['complete', 'paths'],
  companionAccount: ['comment', 'administrator', 'local', 'caller'], profilePin: ['profileDirectory'], hiveLoaded: ['loaded'],
});

// 采集一次。ciRoot：$FleetResources.ciRoot（生产 C:\ProgramData\CluedIndependentCI）；journalRoot：operation.json 所在；
// lifecycle：已装的 package-lifecycle.ps1；runProbe(lifecycle) -> 探针 JSON（生产 powershellProbe()）；fsImpl 只供测试替换目录读取。
export async function collectFleetFacts({ ciRoot, journalRoot, lifecycle, runProbe, now = Date.now, fsImpl = fs }) {
  const residentRoot = path.join(ciRoot, 'resident');
  let probe = null, probeCode = null;
  try { probe = await runProbe(lifecycle); } catch (error) { probeCode = `PROBE_FAILED:${codeOf(error)}`; }
  const part = name => (probe && probe[name] && typeof probe[name].ok === 'boolean' ? probe[name] : failed(probeCode ?? 'PROBE_MISSING', PROBE_PARTS[name]));
  const receipt = await fileFact(path.join(residentRoot, 'install', 'install-receipt.json'), fsImpl);
  const nodeId = receipt.bytes ? parseJson(receipt.bytes)?.node?.nodeId : null;
  const progressFile = await fileFact(path.join(journalRoot, 'operation.json'), fsImpl);
  const inputs = [];
  for (const rel of READ_NODE_INPUTS) {
    const f = await fileFact(path.join(residentRoot, ...rel.split('/')), fsImpl);
    inputs.push({ path: rel, exists: f.exists, sha256: f.sha256 });
  }
  const ownership = probe?.ownership && Array.isArray(probe.ownership.services) && Array.isArray(probe.ownership.firewall)
    ? { services: probe.ownership.services, firewall: probe.ownership.firewall }
    : { services: [{ name: null, ok: false, code: probeCode ?? 'PROBE_MISSING' }], firewall: [{ name: null, ok: false, code: probeCode ?? 'PROBE_MISSING' }] };
  return {
    contract: FLEET_FACTS_CONTRACT, collectorVersion: FLEET_FACTS_COLLECTOR_VERSION,
    observedAt: new Date(now()).toISOString(),
    nodeId: typeof nodeId === 'string' && UUID.test(nodeId) ? nodeId : null,
    inventory: part('inventory'), hive: part('hive'), profileVhdx: part('profileVhdx'),
    companionAccount: part('companionAccount'), profilePin: part('profilePin'), hiveLoaded: part('hiveLoaded'),
    upgrade: await upgradeFacts(residentRoot, probe?.upgradeRefusal, fsImpl),
    ownership,
    install: await installFacts(residentRoot, fsImpl),
    keptRoots: await keptRootFacts(residentRoot, fsImpl),
    progress: { exists: progressFile.exists, sha256: progressFile.sha256, size: progressFile.size,
      value: progressFile.bytes ? parseJson(progressFile.bytes) : null },
    readNode: { digest: sha256(canonicalJson(inputs)), files: inputs },
  };
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const SECTIONS = Object.freeze(['inventory', 'hive', 'profileVhdx', 'companionAccount', 'profilePin', 'hiveLoaded', 'upgrade',
  'ownership', 'install', 'keptRoots', 'progress', 'readNode']);
// 心跳带的形状：契约名、采集器版本、采集时刻在新鲜窗口内（与交付证据同一 15 分钟）、各节都在。不合就是没有事实（null）。
export function fleetFactsPayload(value, now) {
  if (!plain(value) || value.contract !== FLEET_FACTS_CONTRACT || value.collectorVersion !== FLEET_FACTS_COLLECTOR_VERSION ||
      !freshDeliveryTime(value.observedAt, now) || !SECTIONS.every(key => plain(value[key]))) return null;
  return value;
}

// 伴随进程读 Broker 写的事实文件；读不出、不合契约或过期都是 null（心跳照发，只是不带 fleet_facts）。
export async function readFleetFacts({ root, now }) {
  try {
    const bytes = await readBounded(path.join(root, ...FLEET_FACTS_FILE.split('/')), READ_LIMIT, 'FLEET_FACTS_REFUSED');
    return fleetFactsPayload(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')), now);
  } catch {
    return null;
  }
}
