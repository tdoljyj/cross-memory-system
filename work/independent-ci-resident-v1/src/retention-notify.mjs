// Read-only receipt consumer in the companion. The service cannot write the Owner's profile.
// What needs the Owner now, for every heartbeat (active(); companion-heartbeat.mjs): each archive alert and the size reminder the
// service receipted within the last 24 hours (the newest per key), and the old-upgrade ordinal review's code. Nothing is remembered as
// notified: the cloud pushes the first report and reminds once a day while it is still reported (PLAN-d324c74e-alerts-remind-20261210
// 方案丙). A failed step keeps the last answer; so does a review skipped while an upgrade is in progress (e1d617af).
import { CODE } from './canonical.mjs';
import { ALERT_RECEIPT, REMINDER_RECEIPT } from './retention.mjs';
const DAY = 86400000;
export class RetentionNotifier {
  constructor({ receipts, reviewUpgradeOrdinals, clock = Date.now }) { Object.assign(this, { receipts, reviewUpgradeOrdinals, clock }); this.current = []; this.review = null; }
  active() { return this.current; }
  async step() {
    if (this.clock() - (this.lastRead ?? -Infinity) < 60000) return;
    const out = new Map();
    const rows = await this.receipts.latest([ALERT_RECEIPT, REMINDER_RECEIPT], 64);
    for (const row of rows.reverse()) {
      const v = row.value, at = Date.parse(v?.at), b = v?.body;
      if (!Number.isFinite(at) || at > this.clock() || this.clock() - at > DAY || !b) continue;
      const alert = v.type === ALERT_RECEIPT && ['windows', 'linux', 'upgrade-ordinals', 'settings', 'disk'].includes(b.spool) && CODE.test(b.code ?? '');
      const size = v.type === REMINDER_RECEIPT && Number.isSafeInteger(b.totalBytes) && b.totalBytes >= 0;
      if (!alert && !size) continue;
      const key = alert ? `retention:${b.spool}:${b.code}` : 'retention:size';
      out.set(key, { key, at, title: alert ? 'Whimwren：归档保留需要检查' : 'Whimwren：归档空间需要检查', body: alert
        ? `${b.spool}: ${b.code}。请检查归档保留配置；未自动放宽清理条件。`
        : `归档共 ${Math.floor(b.totalBytes / 1024 ** 3)} GiB，请检查归档保留设置。` });
    }
    if (typeof this.reviewUpgradeOrdinals === 'function') {
      const result = await this.reviewUpgradeOrdinals();
      if (result?.code && CODE.test(result.code)) {
        const key = `retention:upgrade-ordinals:${result.code}`;
        this.review = { key, at: this.current.find(a => a.key === key)?.at ?? this.clock(), title: 'Whimwren：旧升级归档需要检查',
          body: `${result.code}。请检查旧升级归档；清理需要已授权的维护身份，不会自动提权。` };
      } else if (!result?.skipped) this.review = null;
      // Skipped (an upgrade in progress, e1d617af): no new answer, so the last one stands as it was; none is added.
      if (this.review) out.set(this.review.key, this.review);
    }
    this.current = [...out.values()];
    this.lastRead = this.clock();
  }
}
