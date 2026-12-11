// 重装要弹 UAC 之前的告警写者（任务 01c80946；D:/w/tmp/PLAN-01c80946-uac-owner-notice-20261211.md 第三节）。
// 只读状态快照里已有的 versions.fleetPull.reinstall.phase（resident 的 fleet-self-pull 投影），不碰投递根目录。
// 在“等桌面、预检、等 UAC、被拒后等回来”这几步报一条 fleet-reinstall；进入 INSTALLING、VERIFYING、COMPLETE、FAILED 或 fleetPull 消失就清掉。
// key 只按重装目标（requestSha256），阶段推进时 key 不变，云端按 (节点, kind, key) 去重；文字随步骤变。
// 辅助功能：读不到快照只是这一拍不带，从不影响心跳。
const HEX64 = /^[0-9a-f]{64}$/;
const STEPS = Object.freeze({
  WAITING_FOR_OWNER_SESSION: '等你的桌面处于解锁可用状态；一旦可用，约 1 分钟内开始预检，预检通过后弹 UAC',
  PREFLIGHT: '正在预检；预检通过后马上弹 UAC，预计数十秒到数分钟',
  RETRY_PREFLIGHT: '正在重新预检；预检通过后马上弹 UAC，预计数十秒到数分钟',
  PENDING_UAC: 'UAC 已弹出或马上弹出，请回到电脑前点“是”；它不会自行过期，会一直等你',
  WAITING_FOR_OWNER_RETURN: '上一次 UAC 被拒；你离开再回到电脑前后会再弹一次，不会无限重复',
});
export class ReinstallNotice {
  constructor({ readStatus, clock = Date.now, node = null }) { Object.assign(this, { readStatus, clock, node }); this.current = []; this.seen = new Map(); }
  active() { return this.current; }
  async step() {
    let status;
    try { status = await this.readStatus(); } catch { this.current = []; return; }
    const pull = status?.versions?.fleetPull, r = pull?.reinstall;
    const text = r && pull.phase === 'NEEDS_REINSTALL' && HEX64.test(r.requestSha256 ?? '') ? STEPS[r.phase] : null;
    if (!text) { this.current = []; this.seen.clear(); return; }
    const key = `fleet-reinstall:${r.requestSha256}`;
    if (!this.seen.has(key)) { this.seen.clear(); this.seen.set(key, this.clock()); }
    this.current = [{ key, at: this.seen.get(key), title: `Clued：${this.node ? `${this.node} ` : ''}节点要重装，将弹 UAC`,
      body: `目标版本 ${pull.targetVersion}。${text}。` }];
  }
}
