// 契约测试（任务 b684bc4d，PLAN-b684bc4d-return-window-20261213 §2“锁住规则”）：
// 服务端节点证据窗口（迁移 20261213150000_fleet_evidence_window_v1.sql 的 whimwren_private.fleet_evidence_max_age_v1()）
// 必须 ≥ 2 × 最慢的节点侧刷新周期。三个周期各读各的源文件：
//   broker   —— windows/SwapBroker.cs 的探测等待 TimeSpan.FromMinutes(10)
//   selfcheck —— src/selfcheck.mjs 的 SELFCHECK_REFRESH_MS
//   Linux facts —— src/upgrade-mailbox.mjs 的 VERSION_FACTS_REFRESH_MS
// 以后谁调大刷新周期或调小窗口，这里直接红。迁移文件还不存在时（修前）本测试同样红。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const WINDOW_MIGRATION = '20261213150000_fleet_evidence_window_v1.sql';
const read = relative => fs.readFile(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

test('证据窗口 ≥ 2 × 最慢的节点刷新周期', async () => {
  // broker：SwapBroker.cs 里所有 FromMinutes 周期取最大（最慢的那个才决定窗口下限）。
  const broker = await read('../../../work/independent-ci-resident-v1/windows/SwapBroker.cs');
  const brokerCycles = [...broker.matchAll(/TimeSpan\.FromMinutes\((\d+(?:\.\d+)?)\)/g)].map(m => Number(m[1]));
  assert.ok(brokerCycles.length > 0, 'SwapBroker.cs 里找不到 TimeSpan.FromMinutes(…) 刷新周期');
  const brokerMs = Math.max(...brokerCycles) * 60_000;

  // selfcheck：SELFCHECK_REFRESH_MS = <n> * 60_000。
  const selfcheck = await read('../../../work/independent-ci-resident-v1/src/selfcheck.mjs');
  const selfcheckMatch = selfcheck.match(/SELFCHECK_REFRESH_MS\s*=\s*(\d+)\s*\*\s*60_000/);
  assert.ok(selfcheckMatch, 'selfcheck.mjs 里找不到 SELFCHECK_REFRESH_MS = <n> * 60_000');
  const selfcheckMs = Number(selfcheckMatch[1]) * 60_000;

  // Linux facts：VERSION_FACTS_REFRESH_MS = <n> * MIN，MIN 在同一文件里定义；找不到就按 60_000 兜底。
  const mailbox = await read('../../../work/independent-ci-resident-v1/src/upgrade-mailbox.mjs');
  const factsMatch = mailbox.match(/VERSION_FACTS_REFRESH_MS\s*=\s*(\d+)\s*\*\s*MIN\b/);
  assert.ok(factsMatch, 'upgrade-mailbox.mjs 里找不到 VERSION_FACTS_REFRESH_MS = <n> * MIN');
  const minMatch = mailbox.match(/const\s+MIN\s*=\s*(\d[\d_]*)/);
  const minMs = minMatch ? Number(minMatch[1].replaceAll('_', '')) : 60_000;
  const factsMs = Number(factsMatch[1]) * minMs;

  // 窗口：迁移里 fleet_evidence_max_age_v1() 返回的 interval 'N minutes'。
  const migration = await read(`../supabase/migrations/${WINDOW_MIGRATION}`);
  const windowMatch = migration.match(/fleet_evidence_max_age_v1[\s\S]*?interval\s+'(\d+)\s+minutes'/);
  assert.ok(windowMatch, `${WINDOW_MIGRATION} 里找不到 fleet_evidence_max_age_v1() 的窗口值`);
  const windowMs = Number(windowMatch[1]) * 60_000;

  const slowestMs = Math.max(brokerMs, selfcheckMs, factsMs);
  const slowest = { brokerMs, selfcheckMs, factsMs, slowestMs };
  assert.ok(windowMs >= 2 * slowestMs,
    `证据窗口 ${windowMs / 60_000} 分钟必须 ≥ 2 × 最慢刷新周期 ${slowestMs / 60_000} 分钟（${JSON.stringify(slowest)}）`);
});
