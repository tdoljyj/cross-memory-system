// 永久列车演练器（PLAN-train-v3-20261202.md §7 块 E；设计 §5.3、附录 B）：缩放时钟跑真实列车代码。
//
// 服务端与 GitHub 用 work/actions-hosted-migration/independent-ci-v1/test/train-world.mjs 的内存假实现（与
// train-hosted-entry.test.mjs 同一份夹具），Date.now 覆写为虚拟时钟，按真实到达序列逐拍驱动真实入口
// （scripts/ci/clued-train-hosted.mjs 的 hostedTick）：拍、组批、作废、落地全是生产代码，不设演练专用分支。
//   node scripts/ci/train-rehearsal.mjs [--arrivals 13,56,...] [--ticks cron|self5|event] [--seed 7] [--scale 0] [--trace 0] [--json]
//     --arrivals  到达分钟序列（默认 12-01 的 29 个，§5.1）
//     --ticks     拍的来源：cron（现行 cron */10，漏 36%）、self5（固定 5 分钟自续）、event（事件 + 同拍循环 + 截止唤醒）
//                 ——附录 B 的 cron/self5/smart；new 情形是带桩的新设计，演练器只跑真实代码，不实现
//     --seed      随机种子（默认 7）
//     --scale     时钟缩放：0 = 纯虚拟时钟（默认）；60 = 墙钟 1 秒代表 1 分钟，每推进一个虚拟分钟真实等待
//                 1000/60*60 毫秒（即 1 秒），用 setTimeout 的 promise；n = 每虚拟 1 分钟等待 1000*n/60 毫秒
//     --trace n   只打印前 n 条每拍决定（附录 B 的 notable 过滤：有动作的拍与 cron/wake 拍）
//     --json      只输出一行 JSON 汇总（判据不过的条目写到 stderr）
//   输出：每拍决定表（时刻、触发来源、拍的返回 code、本拍动作、队、批）与一行 JSON 汇总（附录 B 的全部字段，另加
//   §6.4 叠批触发条件要的 mergesPerDay 与 waitingPrevBatchShare）；判据不过打印哪几条没过并 process.exitCode = 1。
//
//   import { rehearse, judge } from './train-rehearsal.mjs';
//     await rehearse(options)  跑一场演练，返回汇总对象（options 同命令行，另可给 onRow(row) 收每拍决定）
//     judge(summary)           纯函数：{ ok, failed: [没过的判据名] }（notLanded、noProgress3、p90、mainStall）
//
// 假服务端只支持一个顶层批（叠批只在 parallel 的二分里出现一个 sibling），叠批的收益仍只在蒙特卡洛里评估（§5.3）。
import { boardingRun, EXECUTOR, hostedTick, iso, sha, world } from '../../work/actions-hosted-migration/independent-ci-v1/test/train-world.mjs';

const MIN = 60_000, DAY = 24 * 60 * MIN;
// 12-01 16:00Z 起跑（附录 B 的 START）：到达分钟相对它。
const START = Date.parse('2026-12-01T16:00:00.000Z');
// 事件表的上限（附录 B）：跑满一天多，够一天序列收尾。
const HORIZON = 40 * 60 * MIN;
export const DEFAULT_ARRIVALS = Object.freeze([13, 56, 95, 121, 155, 193, 208, 277, 290, 293, 300, 438, 455, 472, 479, 599, 617,
  645, 686, 725, 751, 827, 878, 913, 969, 992, 1171, 1236, 1391]);
export const TICK_MODES = Object.freeze(['cron', 'self5', 'event']);

// 一场演练：到达、拍、检查完成都按虚拟时钟排队，逐个事件驱动真实 hostedTick。返回附录 B 的汇总 + 两个叠批触发数。
export async function rehearse({ arrivals = DEFAULT_ARRIVALS, ticks = 'cron', seed = 7, scale = 0, trace = 0, onRow = null } = {}) {
  const arr = [...arrivals].map(Number);
  if (arr.length === 0 || arr.some((m) => !Number.isFinite(m) || m < 0)) throw new Error('--arrivals：非负的到达分钟序列');
  if (!TICK_MODES.includes(ticks)) throw new Error(`--ticks：只支持 ${TICK_MODES.join('|')}（演练器只跑真实代码）`);
  if (!Number.isFinite(Number(seed)) || !Number.isFinite(Number(scale)) || Number(scale) < 0) throw new Error('--seed/--scale：数字');
  const mode = ticks, scaleValue = Number(scale);
  // 虚拟时钟：整个演练期间 Date.now 只回答 vnow（安全整数毫秒，publisher 要求），跑完还原。
  let vnow = START;
  const realNow = Date.now;
  Date.now = () => vnow;
  try {
    let state = Number(seed) >>> 0;
    const rnd = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const tri = (lo, p50, p90, max) => { const u = rnd(); return u < .5 ? lo + (p50 - lo) * u / .5 : u < .9 ? p50 + (p90 - p50) * (u - .5) / .4 : p90 + (max - p90) * (u - .9) / .1; };
    const SMART = mode === 'event', TIMER = mode === 'cron' || mode === 'self5';
    // 暂存整套单作业的耗时分布（§5.1）：现行代码 = 整套单作业，不是分片后的。
    const model = (name) => ({ 'ci-suites': () => tri(18, 20.6, 24, 26.6), 'clued-cloud-tests': () => tri(9, 9.5, 9.9, 10),
      'migration-verify': () => tri(20, 22.4, 24, 26), 'ci-suites-windows': () => tri(40, 49, 51, 57) })[name]();
    const P_HANG = 7 / 11, P_FLAKY = 0.03, P_BAD = 0.03, HANG_AT = 30.3;
    const members = [];
    const w = world({ app: EXECUTOR, members, parallel: true });
    const bad = new Set(), arrivedAt = new Map(), landedAt = new Map(), kickedAt = new Map();
    // 事件表：arrive / check / grace / wake / tick，按虚拟时刻取最早。
    const Q = [];
    const push = (t, kind, data = {}) => { Q.push({ t: Math.round(t), kind, ...data }); Q.sort((a, b) => a.t - b.t); };
    arr.forEach((m, i) => push(START + m * MIN, 'arrive', { pr: 1000 + i }));
    let tickCount = 0;
    let tickPlanned = [];
    // 事件触发的拍：一分钟后，同一原因在 15 秒到一分钟内已排过就不重复排（附录 B 的去重）。
    const wantTick = (t, why) => { t = Math.round(t); const at = t + MIN; if (tickPlanned.some((x) => x >= t + 15_000 && x <= at)) return; tickPlanned.push(at); push(at, 'tick', { why }); };
    if (TIMER) {
      for (let s = START; s < START + HORIZON; s += 10 * MIN) if (rnd() < 29 / 45) push(s + (3 + 6 * rnd()) * MIN, 'tick', { why: 'cron' });
    } else {
      for (let s = START; s < START + HORIZON; s += 60 * MIN) push(s, 'tick', { why: 'cron-cold' });
    }
    let runnerMin = 0;
    // 推到暂存的 S：四个整套单作业陆续完成（migration-verify 可能卡死到 30.3 分判 cancelled，ci-suites 可能抖红）。
    const decide = (testSha) => {
      const list = w.checks.get(testSha) ?? [];
      const hasBad = (w.stagedMembers.at(-1) ?? []).some((pr) => bad.has(pr));
      for (const c of list) {
        const wait = Math.min(3, -Math.log(1 - rnd()) * .5);
        let dur = model(c.name), concl = 'success';
        if (c.name === 'migration-verify' && rnd() < P_HANG) { dur = HANG_AT; concl = 'cancelled'; }
        else if (c.name === 'ci-suites' && (hasBad || rnd() < P_FLAKY)) concl = hasBad ? 'failure' : 'flaky';
        runnerMin += dur;
        push(vnow + (wait + dur) * MIN, 'check', { sha: testSha, id: c.id, concl });
      }
    };
    const finishCheck = (ev) => {
      const c = (w.checks.get(ev.sha) ?? []).find((x) => x.id === ev.id);
      if (!c || c.status === 'completed') return;
      const red = ev.concl === 'failure' || ev.concl === 'flaky';
      Object.assign(c, { status: 'completed', conclusion: red ? 'failure' : ev.concl, completed_at: iso(vnow),
        steps: red ? [{ name: 'Confirm merge train test failure', status: 'completed', conclusion: 'success' }] : [] });
      c._flaky = ev.concl === 'flaky';
      const sameRun = w.checks.get(ev.sha).filter((x) => (x.platform === 'windows') === (c.platform === 'windows'));
      // 一个平台的运行全结束：workflow_run 事件触发一拍；红的再给 5 分钟宽限（宽限是模块内常量，靠事件模拟）。
      if (sameRun.every((x) => x.status === 'completed')) {
        wantTick(vnow + 5000, 'workflow_run:' + (c.platform === 'windows' ? 'windows' : 'linux'));
        if (red) push(vnow + 5 * MIN + 1000, 'grace', {});
      }
    };
    // 重跑失败作业：那一次 attempt 的失败检查重新在跑，按模型再排一次完成（flaky 的这次跑绿）。
    const origRerun = w.github.rerunTrainRun, origReadRun = w.github.readTrainRun;
    w.github.rerunTrainRun = async (a) => {
      const before = [...w.checks.values()].flat().filter((c) => c.conclusion === 'failure').map((c) => c.id);
      const r = await origRerun(a);
      for (const [testSha, list] of w.checks) for (const c of list) if (before.includes(c.id) && c.status === 'in_progress') {
        const d = model(c.name);
        runnerMin += d;
        push(vnow + d * MIN, 'check', { sha: testSha, id: c.id, concl: c._flaky ? 'success' : 'failure' });
      }
      return r;
    };
    // 有作业在跑的运行不算 settled（observeRequiredRuns 只在作业齐了才 observe）。
    w.github.readTrainRun = async (a) => {
      const r = await origReadRun(a);
      const live = (w.checks.get(a.testSha) ?? []).some((c) => r.jobs.some((j) => j.checkRunId === c.id) && c.status !== 'completed');
      return live ? { ...r, status: 'in_progress' } : r;
    };
    const rows = [];
    let stall = 0;
    const stalls = [];
    let wakeAt = null;
    const oneTick = async () => {
      const rpc = [];
      const c0 = w.effects.cleanups.length, m0 = w.effects.main.length, s0 = w.effects.staging.length, b0 = w.effects.bisects, r0 = w.effects.reruns;
      let res;
      try { res = await hostedTick(w, rpc, { full: true, strictLog: false }); }
      catch (e) { res = { stage10: 'THROW', reason: String(e?.message ?? e).slice(0, 200) }; }
      for (const b of [w.batch, w.sibling]) if (b && !b.checksStartedAt && b.state === 'waiting_checks') b.checksStartedAt = iso(vnow);
      const what = [w.effects.main.length > m0 ? '落地' : '', w.effects.bisects > b0 ? '二分' : '', w.effects.reruns > r0 ? '重跑失败作业' : '',
        w.effects.cleanups.slice(c0).map((c) => '作废:' + c[0]).join(','), w.effects.staging.length > s0 ? '组批推暂存' : ''].filter(Boolean).join('+') || '等待';
      for (const testSha of w.effects.staging.slice(s0)) decide(testSha);
      for (const testSha of w.effects.main.slice(m0)) {
        let c = w.commits.get(testSha);
        while (c && c.parents.length === 2) {
          const m = members.find((x) => x.headSha === c.parents[1]);
          if (m && !landedAt.has(m.pr)) landedAt.set(m.pr, vnow);
          c = w.commits.get(c.parents[0]);
        }
        wantTick(vnow + 5000, 'push:main');
        wantTick(vnow + 70_000, 'workflow_run:main-reuse');
      }
      for (const pr of w.effects.kicked) if (!kickedAt.has(pr)) kickedAt.set(pr, vnow);
      return { res, what };
    };
    const hhmm = (t) => { const m = Math.round((t - START) / MIN); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
    const work = () => w.queued.length > 0 || w.openBatchCount() > 0;
    const inFlight = () => [...w.checks.values()].flat().some((c) => c.status !== 'completed');
    let prevT = START, tChecks = 0, tIdleWork = 0, queueMs = 0, waitingMs = 0;
    while (Q.length) {
      const ev = Q.shift();
      if (ev.t > START + HORIZON) break;
      // 上一段虚拟时间按“成员在队”的状态记账：在跑检查 / 有活没在跑 / 等前一批（§6.4 的第二个数）。
      const dt = ev.t - prevT;
      if (dt > 0 && w.queued.length > 0) {
        const open = [w.batch, w.sibling].filter(Boolean).map((b) => new Set(b.members.map((m) => m.pr)));
        for (const m of w.queued) {
          queueMs += dt;
          if (open.length > 0 && !open.some((set) => set.has(m.pr))) waitingMs += dt;
        }
      }
      if (work()) { if (inFlight()) tChecks += dt; else tIdleWork += dt; }
      if (scaleValue > 0) {
        const waitMs = Math.round((dt / MIN) * (1000 * scaleValue / 60));
        if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      prevT = ev.t;
      vnow = ev.t;
      if (ev.kind === 'arrive') {
        const pr = ev.pr, headSha = sha('head ' + pr);
        const m = { pr, headSha, claimId: String(pr).padStart(8, '0') + '-2222-4333-8444-555555555555', fence: 3, epoch: 1 };
        members.push(m);
        w.queued.push(m);
        if (rnd() < P_BAD) bad.add(pr);
        arrivedAt.set(pr, vnow);
        w.boarding.set(headSha, { runs: [boardingRun()], checks: [{ id: 90000 + pr, name: 'kooyumi-admission-verified', head_sha: headSha,
          app: { id: EXECUTOR }, status: 'completed', conclusion: 'success' }] });
        wantTick(vnow + 5000, 'workflow_run:admission');
        wantTick(vnow + 13 * MIN, 'workflow_run:hosted-required(PR)');
      } else if (ev.kind === 'check') finishCheck(ev);
      else if (ev.kind === 'grace') { if (SMART) wantTick(vnow, 'wake:grace'); }
      else if (ev.kind === 'wake') { if (wakeAt === ev.t) wantTick(vnow, 'wake:deadline'); }
      else if (ev.kind === 'tick') {
        tickPlanned = tickPlanned.filter((x) => x !== ev.t);
        tickCount++;
        let loops = 0, r;
        const wr0 = w.writes;
        do {
          r = await oneTick();
          const row = { at: hhmm(vnow), why: ev.why, code: r.res.stage10 + (r.res.stage8 ? '/' + r.res.stage8 : '') + (r.res.reason ? ':' + r.res.reason : ''),
            action: r.what, queued: w.queued.length, batches: w.openBatchCount() };
          rows.push(row);
          onRow?.(row);
          loops++;
        } while (SMART && r.what !== '等待' && loops < 8);
        // 无声停住：有活、这一拍没前进、也没有任何在跑检查（从第三拍起每一拍记一次）。
        const progressed = w.writes !== wr0;
        if (work() && !progressed && !inFlight()) {
          stall++;
          if (stall >= 3) stalls.push([rows.at(-1).at, rows.at(-1).why, rows.at(-1).code, rows.at(-1).action, '队' + rows.at(-1).queued, '批' + rows.at(-1).batches].join(' | '));
        } else stall = 0;
        if (mode === 'self5' && work()) wantTick(vnow + 4 * MIN, 'self-5min');
        if (SMART && work()) { const at = Math.round(inFlight() ? vnow + 31 * MIN : vnow + 5 * MIN); wakeAt = at; push(at, 'wake', {}); }
      }
      if (landedAt.size + kickedAt.size === arr.length && !work()) break;
    }
    // main 最长停滞：有 PR 在等期间，两次落地之间（或等到跑完）的最大间隔（§5.2 的口径）。
    const lands = [...new Set(landedAt.values())].sort((a, b) => a - b);
    let ms = 0;
    for (const [pr, a] of arrivedAt) {
      const prevLand = Math.max(START, ...lands.filter((t) => t <= a));
      const next = lands.find((t) => t > a) ?? vnow;
      ms = Math.max(ms, next - Math.max(a, prevLand));
    }
    const done = [...landedAt].map(([pr, t]) => (t - arrivedAt.get(pr)) / MIN).sort((a, b) => a - b);
    const pct = (p) => (done.length ? Math.round(done[Math.min(done.length - 1, Math.floor(done.length * p))]) : null);
    const dec = rows.reduce((a, r) => { for (const k of r.action.split('+')) { const key = k.split(':')[0] + (k.startsWith('作废') ? ':' + k.split(':')[1] : ''); a[key] = (a[key] ?? 0) + 1; } return a; }, {});
    const by = rows.reduce((a, r) => { const k = r.why.split(':')[0]; a[k] = (a[k] ?? 0) + 1; return a; }, {});
    // §6.4 的两个数：日均合入（按跑的虚拟天数折算）与“等前一批”占比。
    const virtualDays = Math.max((vnow - START) / DAY, 1 / 1440);
    return {
      scen: mode, seed: Number(seed), n: arr.length, landed: done.length, kicked: kickedAt.size,
      notLanded: arr.length - done.length - kickedAt.size,
      p50: pct(.5), p90: pct(.9), max: Math.round(done.at(-1) ?? 0), mainStall: Math.round(ms / MIN),
      ticks: tickCount, calls: rows.length, src: by, dec,
      staged: w.effects.staging.length, runnerMin: Math.round(runnerMin), checksRunning: Math.round(tChecks / MIN),
      workNothingRunning: Math.round(tIdleWork / MIN), noProgress3: stalls.length,
      mergesPerDay: Math.round((done.length / virtualDays) * 100) / 100,
      waitingPrevBatchShare: queueMs > 0 ? Math.round((waitingMs / queueMs) * 10000) / 10000 : 0,
    };
  } finally {
    Date.now = realNow;
  }
}

// 判据（块 E 入口）：全部落地或按规则踢出、零次无声停住、P90 不超过 30 分、main 最长停滞不超过 75 分。
// P90 为 null（一个都没落地）算不过：拿不出 P90 不超过 30 分的证据。
export function judge(summary) {
  const failed = [];
  if (summary.notLanded !== 0) failed.push('notLanded');
  if (summary.noProgress3 !== 0) failed.push('noProgress3');
  if (!(Number.isFinite(summary.p90) && summary.p90 <= 30)) failed.push('p90');
  if (!(Number.isFinite(summary.mainStall) && summary.mainStall <= 75)) failed.push('mainStall');
  return { ok: failed.length === 0, failed };
}

function parseArgs(argv) {
  const options = { arrivals: [...DEFAULT_ARRIVALS], ticks: 'cron', seed: 7, scale: 0, trace: 0, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => { const v = argv[i + 1]; if (v === undefined) throw new Error(`${arg} 需要一个值`); i += 1; return v; };
    if (arg === '--arrivals') {
      const list = value().split(',').map((s) => Number(s.trim()));
      if (list.some((m) => !Number.isFinite(m) || m < 0)) throw new Error('--arrivals：逗号分隔的到达分钟');
      options.arrivals = list;
    } else if (arg === '--ticks') options.ticks = value();
    else if (arg === '--seed') options.seed = Number(value());
    else if (arg === '--scale') options.scale = Number(value());
    else if (arg === '--trace') options.trace = Number(value());
    else if (arg === '--json') options.json = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  const rows = [];
  const summary = await rehearse({ arrivals: options.arrivals, ticks: options.ticks, seed: options.seed, scale: options.scale,
    trace: options.trace, onRow: (row) => rows.push(row) });
  const verdict = judge(summary);
  if (options.json) {
    console.log(JSON.stringify(summary));
    if (!verdict.ok) console.error(`判据不过：${verdict.failed.join('、')}`);
  } else {
    const notable = rows.filter((r) => r.action !== '等待' || /wake|cron/.test(r.why));
    for (const r of options.trace > 0 ? notable.slice(0, options.trace) : rows) {
      console.log([r.at, r.why, r.code, r.action, '队' + r.queued, '批' + r.batches].join(' | '));
    }
    console.log(JSON.stringify(summary));
    console.log(verdict.ok ? '判据全过' : `判据不过：${verdict.failed.join('、')}`);
  }
  if (!verdict.ok) process.exitCode = 1;
}
