// 本节点自己的装后暂停（efe16194）。安装的启动器在 verify 后写下装后暂停（reinstall/launcher/template.ps1 Step-PauseAfterInstall），
// 由 return 步凭本次安装的证明解除（package-lifecycle.ps1 Resume-FleetInstallPause）。安装进程在两者之间死掉，暂停就留下来，
// 它保护的那次安装已不在跑：这是过时的暂停，不是别人的暂停。自拉、Broker 启动检查、交互入口和目标包的 upgrade.mjs 见到它
// 都退回主路径（删净重装：cleanup 删掉它，新的安装写自己的暂停，再由 return 解除）；别人的暂停（Owner 暂停、别的 reason、
// 别的版本留下的装后暂停）照旧拒。
//
// 281ec901：升级器自己的暂停也算自己的，条件是它所属的升级操作是当前的 ROLLBACK_FAILED（readUpgradeOps 判为 held 且码 ROLLBACK_FAILED：
// 没有更晚的成功升级取代它）。回滚失败的节点要走通用重装，重装删净整个 resident（含这个暂停与 upgrade\ops），所以这个暂停不该挡自拉、
// Broker 的启动检查、交互入口和目标包的 upgrade.mjs；被取代的历史、别的操作的暂停、摘要不是升级器规范字节的暂停都照旧拒
// （pause-kind.mjs 的 'upgrade' 类才算）。C# 与 PS 同一规则，T8 钉住。
//
// 判定规则（JS 只此一处；C# 在 windows/SwapBroker.cs FleetPull.OwnInstallHold，PS 在 windows/fleet-reinstall-interactive.ps1
// Test-FleetOwnInstallHold，三者由 rollout/test/fleet-self-pull.test.mjs 的 T8 钉住与 install.mjs reasonsOf 一致），三条都成立才算：
//   1. state\PAUSED.json 能解析；
//   2. install\install-receipt.json 的 sha256 等于 upgrade\current.json 的 installReceiptSha256（现行回执）；
//   3. 回执 installedPackage.version 不超过 80 字符且合版本格式 ^[A-Za-z0-9][A-Za-z0-9._+-]*$，PAUSED.json 的 source.reason
//      等于 installHoldReason(该版本)。
// 三个值都从节点自身的文件上读。读不到、解析不了、对不上、版本不合格，一律不算自己的（照旧拒，安全一侧）。
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pauseKind } from './pause-kind.mjs';
import { readUpgradeOps } from './upgrade-ops.mjs';

// 合格版本（不超过 80 字符、合版本格式）的 install.mjs reasonsOf(version).pause；不合格给 null（不算自己的）。与 C#、PS 同一前置。
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
export const installHoldReason = version => typeof version === 'string' && version.length <= 80 && VERSION.test(version)
  ? `fleet-node-reinstall-${version.toLowerCase().replace(/[^a-z0-9-]/g, '-')}-hold-after-install` : null;

const parse = bytes => {
  try { return JSON.parse(bytes.toString('utf8')); } catch { return null; }
};
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 升级器自己的暂停，且其操作（reason 里的 opId）是当前的 ROLLBACK_FAILED：重装会把它连 resident 一起删掉。
async function rollbackFailedHold(root, hold) {
  if (!record(hold) || pauseKind(hold.source) !== 'upgrade') return false;
  const opId = hold.source.reason.split(' ')[1];
  const ops = await readUpgradeOps(root).catch(() => null);
  return Array.isArray(ops) && ops.some(op => op.opId === opId && op.class === 'held' && op.code === 'ROLLBACK_FAILED');
}

// { paused, own }：paused 为“有暂停文件”（读不清也按有暂停算，与原先各门的 fs.access 判法相同）；own 为上面的三条规则。
export async function ownInstallHold(root) {
  const read = (...parts) => fs.readFile(path.join(root, ...parts)).catch(() => null);
  const pausedBytes = await read('state', 'PAUSED.json');
  const paused = pausedBytes !== null || await fs.access(path.join(root, 'state', 'PAUSED.json'))
    .then(() => true, error => error.code !== 'ENOENT');
  if (pausedBytes === null) return { paused, own: false };
  const [currentBytes, receiptBytes] = await Promise.all([read('upgrade', 'current.json'), read('install', 'install-receipt.json')]);
  const hold = parse(pausedBytes), current = currentBytes && parse(currentBytes), receipt = receiptBytes && parse(receiptBytes);
  const version = record(receipt) && record(receipt.installedPackage) ? receipt.installedPackage.version : null;
  const installHold = record(hold) && record(hold.source) && record(current) && typeof current.installReceiptSha256 === 'string'
    && createHash('sha256').update(receiptBytes).digest('hex') === current.installReceiptSha256
    && installHoldReason(version) !== null && hold.source.reason === installHoldReason(version);
  return { paused, own: installHold || await rollbackFailedHold(root, hold) };
}
