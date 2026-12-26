// 25282558 出包前逐环演算（D:/w/tmp/PLAN-ringwalk-20261210.md §6 A、D）共用的 DESK 12-10 现场 fixture。
// DESK_PROBE 是 ringwalk-node.ps1 在同一组替身（test-debug-install.ps1 用例 B）下 Get-FleetNodeFacts 的原样输出（账户名、配置目录、
// prepare 注释和两个根都由替身按 $FleetResources 与注册器前缀给出，改名第三轮后是新名）：两个库都 1009
// （操作者库让清单不完整，伴随库是重建事实）、伴随配置目录里一个 .vhdx、收据没钉配置目录；inventory.operatorSid 是 companion-account.json
// 记的操作者（采集器 v2 按它读库，ringwalk-node.ps1 不传、读跑测试的账户，用例 D 比对前换成这个）。用例 D 核对节点现跑出来的探针与它一致。
// 文件一侧：resident\install 只剩三份（companion-account.json、install-receipt.json、backfill-manifest.json，后者 sources 空），
// 没有 companion-wsl.json；保留根的父目录本进程列不了（EACCES），backfill 也不点名。
import fs from 'node:fs/promises';
import path from 'node:path';
import { collectFleetFacts, fleetFactsPayload } from '../../../../src/fleet-facts.mjs';
import { sha256, canonicalJson } from '../../../../src/canonical.mjs';

export const DESK_NODE_ID = '0a1b2c3d-0000-4000-8000-0000000012a0';
export const DESK_COMPANION_SID = 'S-1-5-21-1-2-3-1002';
const PROFILE = 'C:\\Users\\whimwren-companion';
export const DESK_VHDX = `${PROFILE}\\AppData\\Local\\Packages\\CanonicalGroupLimited.Ubuntu\\LocalState\\ext4.vhdx`;
// 交付时节点上的包：最后一个不带采集器的代（delivery-preflight.mjs ringwalkEnforced 的界）。
export const DESK_PACKAGE = 'g20261211130659';

export const DESK_PROBE = Object.freeze({
  inventory: { ok: true, code: null, complete: false, residue: ['account:whimwren-companion'], unknown: ['OPERATOR_WSL'], companionWslFailure: null,
    companionSid: DESK_COMPANION_SID,
    companionHiveUnloadable: { sid: DESK_COMPANION_SID, profileDirectory: PROFILE, originalRc: 1009, retryRc: 1009, copyRc: 1009, refusalClass: 'REG_LOAD_APP_KEY_1009' },
    wsl: [], operatorSid: 'S-1-5-21-1-2-3-1000', operatorWslFailure: 'FLEET_WSL_OWNER_HIVE_UNAVAILABLE' },
  hive: { ok: true, code: null, sid: DESK_COMPANION_SID, profileDirectory: PROFILE, rc: 1009 },
  profileVhdx: { ok: true, code: null, complete: true, paths: [DESK_VHDX] },
  companionAccount: { ok: true, code: null, comment: 'Whimwren CI resident companion (ADR 0023) fixture', administrator: false, local: true, caller: false },
  profilePin: { ok: true, code: null, profileDirectory: '' },
  hiveLoaded: { ok: true, code: null, loaded: false },
  upgradeRefusal: { ok: true, code: null },
  ownership: { services: [], firewall: [] },
  ciRoot: 'C:\\ProgramData\\WhimwrenIndependentCI', journalRoot: 'C:\\ProgramData\\WhimwrenFleetLifecycle',
});

// 节点本地判定（ringwalk-node.ps1 在同一组替身下跑 Invoke-FleetCleanupPreflight 收齐的拒绝码，原样）。没有 Windows PowerShell 5.1 的
// 机器（whimwren-cloud 套件在 Linux 跑）拿它当节点一侧；有的机器现跑一次核它没变。
export const DESK_NODE_CODES = Object.freeze(['FLEET_LOCAL_INVENTORY_INCOMPLETE:FLEET_WSL_OWNER_HIVE_UNAVAILABLE',
  'COMPANION_PROFILE_REBUILD_REFUSED:VHDX_IN_PROFILE']);
// install.mjs readNode 对同一份文件的判定里伴随 WSL 记录一项（活的、保留根里的都没有 companion-wsl.json）；test/fleet-facts.test.mjs 核
// companion-wsl-record.mjs 对 deskFacts 判出的与 judgeNode 对同一输入判出的都是它。
export const DESK_INSTALL_CODES = Object.freeze(['NODE_COMPANION_WSL_RECORD_REFUSED']);

// 现场文件写进 dir（测试的临时目录），父目录列不了；probe 缺省用 DESK_PROBE（用例 D 传节点现跑出来的那份）。
// collectorVersion 缺省 2：门只演算 v2 及以后的采集器（v1 读的是 SYSTEM 的 hive，结果不可信）；传 1 造 v1 采集器的事实。
export async function deskFacts(dir, now, probe = DESK_PROBE, collectorVersion = 2) {
  const ciRoot = path.join(dir, 'ci'), journalRoot = path.join(dir, 'journal');
  const install = path.join(ciRoot, 'resident', 'install');
  await fs.mkdir(install, { recursive: true });
  await fs.mkdir(journalRoot, { recursive: true });
  await fs.writeFile(path.join(install, 'backfill-manifest.json'), '{"contract":"whimwren.independent-ci.resident-backfill-manifest/1","sources":[]}');
  await fs.writeFile(path.join(install, 'companion-account.json'), JSON.stringify({ contract: 'whimwren.independent-ci.companion-account/1',
    companionSid: DESK_COMPANION_SID, operatorSid: 'S-1-5-21-1-2-3-1000' }));
  await fs.writeFile(path.join(install, 'install-receipt.json'), JSON.stringify({ node: { nodeId: DESK_NODE_ID, ownerSid: DESK_COMPANION_SID } }));
  const fsImpl = { ...fs, readdir: async (target, ...rest) => {
    if (path.resolve(target) === path.resolve(ciRoot)) { const e = new Error('EACCES: permission denied, scandir'); e.code = 'EACCES'; throw e; }
    return fs.readdir(target, ...rest);
  } };
  const value = await collectFleetFacts({ ciRoot, journalRoot, lifecycle: 'package-lifecycle.ps1', runProbe: async () => structuredClone(probe),
    now: () => now, fsImpl });
  // 心跳只带合契约的事实（伴随进程 readFleetFacts 同一道）；服务端原样存、名册行原样带出。
  const payload = fleetFactsPayload(value, now);
  if (!payload) throw new Error('DESK_FACTS_NOT_A_PAYLOAD');
  return { ...JSON.parse(JSON.stringify(payload)), collectorVersion };
}

// 名册节点行（fleet_delivery_resident_rows_v1 的形状）：facts 来自最新一拍（currentHeartbeat），收到时刻 receivedAt；
// lastHeartbeatAt 是该节点最后一次心跳的时刻（ci_node_liveness_v1.last_heartbeat_at，库时钟），缺省取 receivedAt。
export function deskRow(value, { receivedAt, currentHeartbeat = true, heartbeatSequence = 7, lastHeartbeatAt = receivedAt ?? null, packageVersion = DESK_PACKAGE } = {}) {
  return {
    id: DESK_NODE_ID, name: 'DESK', state: 'active', registrationVersion: 1, bindingGeneration: 1, identityFingerprint: 'd'.repeat(64),
    bindingLive: true, rebindPending: false, recipientExclusion: null, residentSeen: true, packageVersion, lastHeartbeatAt,
    facts: value === null ? null : { value, observedAt: value.observedAt, receivedAt, heartbeatSequence,
      factsSha256: sha256(canonicalJson(value)), currentHeartbeat },
  };
}
