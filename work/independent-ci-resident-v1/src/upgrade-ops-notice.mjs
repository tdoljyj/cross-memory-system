// PLAN-839cd26a: the held and stuck operations of upgrade\ops, reported on every heartbeat under their own name (key
// upgrade-op:<opId>). The archive review pauses on them (upgrade-ordinal-retention.mjs) and must not name the archive for it;
// the status panel keeps its own local notice. Read afresh every step (regardless of whether archive\ exists, which the review's
// early return does not reach): a directory the reinstall deletes, or a rollback failure a later successful upgrade supersedes,
// drops out of active() by itself - the cloud pushes only what the newest beat still carries (PLAN-e1d617af 方案丙), so there is
// no separate "cleared" logic. Nothing is remembered as notified; a restart reports it again.
import { readUpgradeOps } from './upgrade-ops.mjs';
const MIN = 60_000;
export class UpgradeOpsNotice {
  constructor({ root, clock = Date.now }) { Object.assign(this, { root, clock }); this.current = []; }
  active() { return this.current; }
  async step() {
    if (this.clock() - (this.lastRead ?? -Infinity) < MIN) return;
    const out = [];
    for (const op of (await readUpgradeOps(this.root)) ?? []) {
      if (op.class !== 'held' && op.class !== 'stuck') continue;
      const failed = op.code === 'ROLLBACK_FAILED';
      out.push({ key: `upgrade-op:${op.opId}`, at: this.clock(),
        title: failed ? 'Clued：升级回滚失败，节点需重装' : 'Clued：升级操作卡住，节点需重装',
        body: `${op.code}。升级操作 ${op.opId.slice(0, 8)} ${failed ? '回滚失败' : '卡住'}，需要重装该节点；节点不会自动清理操作目录。` });
    }
    this.current = out;
    this.lastRead = this.clock();
  }
}
