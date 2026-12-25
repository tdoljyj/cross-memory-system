// PLAN-839cd26a: the held and stuck operations of upgrade\ops, reported on every heartbeat under their own name (key
// upgrade-op:<opId>). The archive review pauses on them (upgrade-ordinal-retention.mjs) and must not name the archive for it;
// the status panel keeps its own local notice. Read afresh every step (regardless of whether archive\ exists, which the review's
// early return does not reach): a directory the reinstall deletes, or a rollback failure a later successful upgrade supersedes,
// drops out of active() by itself - the cloud pushes only what the newest beat still carries (PLAN-e1d617af 方案丙), so there is
// no separate "cleared" logic. Nothing is remembered as notified; a restart reports it again.
import { readUpgradeOps } from './upgrade-ops.mjs';
const MIN = 60_000;
export class UpgradeOpsNotice {
  // node: 告警里写的节点名。yieldTo: 返回非空数组表示同节点的重装告警（reinstall-notice.mjs）已在场，本告警让位（281ec901：每台节点同时只有一条）。
  constructor({ root, node = null, clock = Date.now }) { Object.assign(this, { root, node, clock }); this.current = []; this.failed = false; this.yieldTo = null; }
  active() { return (this.yieldTo?.() ?? []).length ? [] : this.current; }
  // 上一次读到的日志里是否有当前的 ROLLBACK_FAILED（重装告警据此写“原因：回滚失败”）。
  rollbackFailed() { return this.failed; }
  async step() {
    if (this.clock() - (this.lastRead ?? -Infinity) < MIN) return;
    const out = [];
    let failedNow = false;
    for (const op of (await readUpgradeOps(this.root)) ?? []) {
      if (op.class !== 'held' && op.class !== 'stuck') continue;
      const failed = op.code === 'ROLLBACK_FAILED';
      if (failed) failedNow = true;
      out.push({ key: `upgrade-op:${op.opId}`, at: this.clock(),
        title: failed ? 'Whimwren：升级回滚失败，系统将自动重装' : 'Whimwren：升级操作卡住，节点需重装',
        body: failed
          ? `${op.code}。${this.node ? `节点 ${this.node} 的` : ''}升级操作 ${op.opId.slice(0, 8)} 回滚失败，系统将自动重装该节点；弹 UAC 前会再通知，到时请回到电脑前点“是”。`
          : `${op.code}。升级操作 ${op.opId.slice(0, 8)} 卡住，需要重装该节点；节点不会自动清理操作目录。` });
    }
    this.failed = failedNow;
    this.current = out;
    this.lastRead = this.clock();
  }
}
