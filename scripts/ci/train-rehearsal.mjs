// 永久列车演练器（PLAN-train-v3-20261202.md §7 块 E；设计 §5.3、附录 B）：缩放时钟跑真实列车代码。
//
// 服务端与 GitHub 用 work/actions-hosted-migration/independent-ci-v1/test/train-world.mjs 的内存假实现（与
// train-hosted-entry.test.mjs 同一份夹具），Date.now 覆写为虚拟时钟，按真实到达序列逐拍驱动真实入口
// （scripts/ci/whimwren-train-hosted.mjs 的 hostedTick）：拍、组批、作废、落地全是生产代码，不设演练专用分支。
//   node scripts/ci/train-rehearsal.mjs [--arrivals 13,56,...] [--ticks cron|self5|event|real] [--scenario base|drift|loss] [--seed 7] [--scale 0] [--trace 0] [--json]
//     --arrivals  到达分钟序列（默认 12-01 的 29 个，§5.1）
//     --ticks     拍的来源：cron（现行 cron */10，漏 36%）、self5（固定 5 分钟自续）、event（事件 + 同拍循环 + 截止唤醒）
//                 ——附录 B 的 cron/self5/smart；new 情形是带桩的新设计，演练器只跑真实代码，不实现
//                 real（收敛版）：事件拍 + 同拍循环（与 event 相同）+ cron */10 命中 29/45 且可被 dead 窗口挖掉；不排截止唤醒
//     --scenario  场景（默认 base）：drift 造真实代码漂移（30%）并让作者重推；loss 连丢 35 分钟的拍 + 丢事件 1/281。
//                 drift 与 loss 都把 ticks 强制成 real
//     --seed      随机种子（默认 7）
//     --scale     时钟缩放：0 = 纯虚拟时钟（默认）；60 = 墙钟 1 秒代表 1 分钟，每推进一个虚拟分钟真实等待
//                 1000/60*60 毫秒（即 1 秒），用 setTimeout 的 promise；n = 每虚拟 1 分钟等待 1000*n/60 毫秒
//     --trace n   只打印前 n 条每拍决定（附录 B 的 notable 过滤：有动作的拍与 cron/wake 拍）
//     --json      只输出一行 JSON 汇总（判据不过的条目写到 stderr）
//   输出：每拍决定表（时刻、触发来源、拍的返回 code、本拍动作、队、批）与一行 JSON 汇总（附录 B 的全部字段，另加
//   §6.4 叠批触发条件要的 mergesPerDay 与 waitingPrevBatchShare，V3 的 statusMissing/statusMissingPrs、redReruns 与
//   unjudgedMaxMin）；判据不过打印哪几条没过并 process.exitCode = 1。
//   每拍都带列车状态检查端口（夹具的 statusPort，生产的拍末对账 reconcileTrainStatus 照样跑），终态读成员 head 上的那一条。
//
//   import { rehearse, judge } from './train-rehearsal.mjs';
//     await rehearse(options)  跑一场演练，返回汇总对象（options 同命令行，另可给 onRow(row) 收每拍决定）
//     judge(summary)           纯函数：{ ok, failed: [没过的判据名] }（notLanded、noProgress3、p90、mainStall、trainStatus、redRerun 等）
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
export const TICK_MODES = Object.freeze(['cron', 'self5', 'event', 'real']);
export const SCENARIOS = Object.freeze(['base', 'drift', 'loss']);

// 一场演练：到达、拍、检查完成都按虚拟时钟排队，逐个事件驱动真实 hostedTick。返回附录 B 的汇总 + 两个叠批触发数。
export async function rehearse({ arrivals = DEFAULT_ARRIVALS, ticks = 'cron', seed = 7, scale = 0, trace = 0, onRow = null,
  scenario = 'base' } = {}) {
  const arr = [...arrivals].map(Number);
  if (arr.length === 0 || arr.some((m) => !Number.isFinite(m) || m < 0)) throw new Error('--arrivals：非负的到达分钟序列');
  if (!TICK_MODES.includes(ticks)) throw new Error(`--ticks：只支持 ${TICK_MODES.join('|')}（演练器只跑真实代码）`);
  if (!SCENARIOS.includes(scenario)) throw new Error(`--scenario：只支持 ${SCENARIOS.join('|')}`);
  if (!Number.isFinite(Number(seed)) || !Number.isFinite(Number(scale)) || Number(scale) < 0) throw new Error('--seed/--scale：数字');
  // 场景：drift/loss 都跑收敛版的拍（real）；base 用调用者给的 ticks。丢拍率只在 loss 非零，漂移率只在 drift 非零。
  const mode = scenario === 'base' ? ticks : 'real', scaleValue = Number(scale);
  const EVLOSS = scenario === 'loss' ? 1 / 281 : 0, DRIFT = scenario === 'drift' ? 0.3 : 0;
  // loss 的连丢窗口（分钟起点:长度）：七个 35 分钟的窗口内不排 cron 拍。
  const DEAD = scenario === 'loss' ? [[60, 35], [260, 35], [460, 35], [660, 35], [860, 35], [1060, 35], [1260, 35]] : [];
  // 虚拟时钟：整个演练期间 Date.now 只回答 vnow（安全整数毫秒，publisher 要求），跑完还原。
  let vnow = START;
  const realNow = Date.now;
  Date.now = () => vnow;
  try {
    let state = Number(seed) >>> 0;
    const rnd = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const tri = (lo, p50, p90, max) => { const u = rnd(); return u < .5 ? lo + (p50 - lo) * u / .5 : u < .9 ? p50 + (p90 - p50) * (u - .5) / .4 : p90 + (max - p90) * (u - .9) / .1; };
    // real 与 event 同样带同拍循环；截止唤醒只在 event 排（收敛版不要它）。
    const SMART = mode === 'event' || mode === 'real', WAKES = mode === 'event', TIMER = mode === 'cron' || mode === 'self5';
    // 暂存作业的耗时分布：base 是 §5.1 的整套单作业（分片前，卡死 7/11）；drift/loss 是分片＋按时长装箱后
    // （块 0 12-02 23:16 落地、块 G 已落地；规划附录 C 的 PACK=1 分布，卡死 0.02），块 E 的判据按这个口径定。
    const PACKED = scenario !== 'base';
    const model = (name) => (PACKED
      ? { 'ci-suites': () => tri(7.4, 8.8, 10.6, 17), 'whimwren-cloud-tests': () => tri(5.5, 6.5, 7.3, 8.6),
        'migration-verify': () => tri(8.8, 10.4, 12.5, 20), 'ci-suites-windows': () => tri(7.4, 8.7, 10.5, 19) }
      : { 'ci-suites': () => tri(18, 20.6, 24, 26.6), 'whimwren-cloud-tests': () => tri(9, 9.5, 9.9, 10),
        'migration-verify': () => tri(20, 22.4, 24, 26), 'ci-suites-windows': () => tri(40, 49, 51, 57) })[name]();
    const P_HANG = PACKED ? 0.02 : 7 / 11, P_FLAKY = 0.03, P_BAD = 0.03, HANG_AT = 30.3;
    const members = [];
    // 漂移要的两个夹具入参：paths[pr] 是 PR 改的文件，headFiles[pr][file] 是该 PR head 上的 blob。
    const paths = {}, headFiles = {};
    const w = world({ app: EXECUTOR, members, parallel: true, paths, headFiles });
    const bad = new Set(), arrivedAt = new Map(), landedAt = new Map(), kickedAt = new Map();
    // 漂移链：origin[重推 PR] = 原 PR；driftOf[漂移 PR] = 它改了谁的文件；returnedAt/commentsOk 记退回与 head 上写明退回（块 C：
    // 不再写评论，作者从 whimwren-train-status 的 released 看到）。
    const origin = new Map(), driftOf = new Map(), returnedAt = new Map(), authorDue = new Set();
    let commentsOk = 0, lostEv = 0, redReruns = 0;
    // 事件表：arrive / check / wake / tick，按虚拟时刻取最早。
    const Q = [];
    const push = (t, kind, data = {}) => { Q.push({ t: Math.round(t), kind, ...data }); Q.sort((a, b) => a.t - b.t); };
    arr.forEach((m, i) => push(START + m * MIN, 'arrive', { pr: 1000 + i }));
    let tickCount = 0;
    let tickPlanned = [];
    // 事件触发的拍：一分钟后，同一原因在 15 秒到一分钟内已排过就不重复排（附录 B 的去重）。
    // 丢拍（附录 C 的 EVLOSS）：原因不以 wake 开头且命中即丢弃；只在 drift/loss 场景消耗这一随机数。
    const wantTick = (t, why) => {
      if (scenario !== 'base' && !why.startsWith('wake') && rnd() < EVLOSS) { lostEv++; return; }
      t = Math.round(t); const at = t + MIN; if (tickPlanned.some((x) => x >= t + 15_000 && x <= at)) return; tickPlanned.push(at); push(at, 'tick', { why });
    };
    if (TIMER) {
      for (let s = START; s < START + HORIZON; s += 10 * MIN) if (rnd() < 29 / 45) push(s + (3 + 6 * rnd()) * MIN, 'tick', { why: 'cron' });
    } else if (mode === 'event') {
      for (let s = START; s < START + HORIZON; s += 60 * MIN) push(s, 'tick', { why: 'cron-cold' });
    } else {
      // real 的 cron */10：命中 29/45，延迟 3–9 分钟，落在 dead 窗口（分钟起点:长度）内的那一格不排。
      for (let s = START; s < START + HORIZON; s += 10 * MIN) {
        const m = (s - START) / MIN;
        if (rnd() < 29 / 45 && !DEAD.some(([a, n]) => m >= a && m < a + n)) push(s + (3 + 6 * rnd()) * MIN, 'tick', { why: 'cron' });
      }
    }
    let runnerMin = 0;
    // 推到暂存的 S：四个整套单作业陆续完成（migration-verify 可能卡死到 30.3 分判 cancelled）。ci-suites 的偶发（P_FLAKY）由作业内
    // 整条再跑消化，S 上记绿（PLAN-train-fail-fast-20261203 R4：列车不再为终结红做批级重跑）；坏 PR 仍是带终结步骤的红。
    const decide = (testSha) => {
      const list = w.checks.get(testSha) ?? [];
      const hasBad = (w.stagedMembers.at(-1) ?? []).some((pr) => bad.has(pr));
      for (const c of list) {
        const wait = Math.min(3, -Math.log(1 - rnd()) * .5);
        let dur = model(c.name), concl = 'success';
        if (c.name === 'migration-verify' && rnd() < P_HANG) { dur = HANG_AT; concl = 'cancelled'; }
        else if (c.name === 'ci-suites' && (hasBad || rnd() < P_FLAKY)) {
          // 作业内整条再跑一遍确认：坏 PR 再跑仍红（终结红），偶发再跑转绿；两种都多花一遍的时长。
          dur *= 2;
          concl = hasBad ? 'failure' : 'success';
        }
        runnerMin += dur;
        push(vnow + (wait + dur) * MIN, 'check', { sha: testSha, id: c.id, concl });
      }
    };
    const finishCheck = (ev) => {
      const c = (w.checks.get(ev.sha) ?? []).find((x) => x.id === ev.id);
      if (!c || c.status === 'completed') return;
      const red = ev.concl === 'failure';
      Object.assign(c, { status: 'completed', conclusion: red ? 'failure' : ev.concl, completed_at: iso(vnow),
        steps: red ? [{ name: 'Confirm merge train test failure', status: 'completed', conclusion: 'success' }] : [] });
      const sameRun = w.checks.get(ev.sha).filter((x) => (x.platform === 'windows') === (c.platform === 'windows'));
      // 一个平台的运行全结束：workflow_run 事件触发一拍（块 F 起红没有宽限，当拍处理）。
      if (sameRun.every((x) => x.status === 'completed')) {
        wantTick(vnow + 5000, 'workflow_run:' + (c.platform === 'windows' ? 'windows' : 'linux'));
      }
    };
    // 重跑失败作业（只剩无结论的那些会被重跑，如卡死判 cancelled）：那一次 attempt 的失败/取消检查重新在跑，按模型再排一次完成
    // （卡死的按 P_HANG 重掷）。
    const origRerun = w.github.rerunTrainRun, origReadRun = w.github.readTrainRun;
    // redReruns（V3；PLAN-train-fail-fast-20261203 第 4 节）：被重跑的作业里有终结红（带终结步骤的 failure）就记一次——红应当拍
    // 踢出或对分，不做批级重跑。
    const terminalRed = (c) => c.conclusion === 'failure' && (c.steps ?? []).some((s) => s.name === 'Confirm merge train test failure');
    w.github.rerunTrainRun = async (a) => {
      const before = [...w.checks.values()].flat().filter((c) => ['failure', 'cancelled', 'timed_out'].includes(c.conclusion)).map((c) => c.id);
      const red = [...w.checks.values()].flat().filter(terminalRed).map((c) => c.id);
      const r = await origRerun(a);
      if ([...w.checks.values()].flat().some((c) => red.includes(c.id) && c.status === 'in_progress')) redReruns++;
      for (const [testSha, list] of w.checks) for (const c of list) if (before.includes(c.id) && c.status === 'in_progress') {
        const d = model(c.name);
        runnerMin += d;
        const concl = c.name === 'migration-verify' ? (rnd() < P_HANG ? 'cancelled' : 'success') : 'failure';
        push(vnow + d * MIN, 'check', { sha: testSha, id: c.id, concl });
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
    // 漂移 PR 的路径分层（附录 C 的 layerByPath）：scripts/ci/ 下是受保护层。
    const layerByPath = (ps) => (ps.some((p) => p.startsWith('scripts/ci/')) ? 'protected' : 'code');
    // 退回后作者重推（附录 C 的 authorLag/authorBack）：tri(1,5,15,30)+20 分钟后以新 PR 号到达（from 记原 PR）。
    const authorLag = () => tri(1, 5, 15, 30) + 20;
    const authorBack = (pr, lag) => { if (authorDue.has(pr)) return; authorDue.add(pr); push(vnow + lag * MIN, 'arrive', { pr: pr + 5000, from: pr }); };
    let returned0 = 0;
    const oneTick = async () => {
      const rpc = [];
      const c0 = w.effects.cleanups.length, m0 = w.effects.main.length, s0 = w.effects.staging.length, b0 = w.effects.bisects, r0 = w.effects.reruns;
      let res;
      try { res = await hostedTick(w, rpc, { full: true, strictLog: false, status: w.statusPort, ...(DRIFT ? { layerOfPaths: layerByPath } : {}) }); }
      catch (e) { res = { stage10: 'THROW', reason: String(e?.message ?? e).slice(0, 200) }; }
      for (const b of [w.batch, w.sibling]) if (b && !b.checksStartedAt && b.state === 'waiting_checks') b.checksStartedAt = iso(vnow);
      const what = [w.effects.main.length > m0 ? '落地' : '', w.effects.bisects > b0 ? '二分' : '', w.effects.reruns > r0 ? '重跑失败作业' : '',
        w.effects.cleanups.slice(c0).map((c) => '作废:' + c[0]).join(','), w.effects.staging.length > s0 ? '组批推暂存' : ''].filter(Boolean).join('+') || '等待';
      for (const testSha of w.effects.staging.slice(s0)) decide(testSha);
      // 退回（附录 C）：记退回时刻，退回当刻 head 上的 whimwren-train-status 是 released 就算 withComment，drift 场景叫作者重推。
      for (const pr of w.effects.returned.slice(returned0)) {
        returnedAt.set(pr, vnow);
        if (w.statusOf(pr, sha('head ' + pr))?.json.state === 'released') commentsOk++;
        if (DRIFT) authorBack(pr, authorLag());
      }
      returned0 = w.effects.returned.length;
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
    let prevT = START, tChecks = 0, tIdleWork = 0, queueMs = 0, waitingMs = 0, idleCur = 0, idleMax = 0;
    // 最长无结论时间（V3）：一个在等检查的 S，从可出结论（必需检查都已结束，或已有一项终结红）到列车动手（落地、踢出、对分、
    // 作废，或发起重跑使检查重新在跑）的最长间隔。每个事件处理完记一次；跑完仍没动手的算到最后时刻。
    const unjudgedSince = new Map();
    let unjudgedMax = 0;
    const closeUnjudged = (s) => { unjudgedMax = Math.max(unjudgedMax, vnow - unjudgedSince.get(s)); unjudgedSince.delete(s); };
    const trackUnjudged = () => {
      const open = new Set([w.batch, w.sibling].filter((b) => b?.state === 'waiting_checks' && b.testSha).map((b) => b.testSha));
      for (const s of open) {
        const list = w.checks.get(s) ?? [];
        const due = list.length > 0 && (list.every((c) => c.status === 'completed') || list.some(terminalRed));
        if (due && !unjudgedSince.has(s)) unjudgedSince.set(s, vnow);
        else if (!due && unjudgedSince.has(s)) closeUnjudged(s);
      }
      for (const s of [...unjudgedSince.keys()]) if (!open.has(s)) closeUnjudged(s);
    };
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
      // 最长无声（附录 C）：有活且没有检查在跑的连续时长最大值。
      if (work() && !inFlight()) { idleCur += dt; if (idleCur > idleMax) idleMax = idleCur; } else idleCur = 0;
      if (scaleValue > 0) {
        const waitMs = Math.round((dt / MIN) * (1000 * scaleValue / 60));
        if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      prevT = ev.t;
      vnow = ev.t;
      if (ev.kind === 'arrive') {
        const pr = ev.pr, headSha = sha('head ' + pr);
        const m = { pr, headSha, claimId: String(pr).padStart(8, '0') + '-2222-4333-8444-555555555555', fence: 3, epoch: 1 };
        if (ev.from) {
          // 作者重推（附录 C）：旧 PR 已落地不收；旧的还在未结批里就跳过（撤回这次重推）；否则从队里摘掉旧的。
          origin.set(pr, ev.from);
          const at = w.queued.findIndex((x) => x.pr === ev.from);
          const inBatch = [w.batch, w.sibling].some((b) => b && !['completed', 'invalidated'].includes(b.state) && b.members?.some((x) => x.pr === ev.from));
          if (landedAt.has(ev.from)) continue;
          if (at >= 0 && !inBatch) w.queued.splice(at, 1);
          else if (at >= 0) { authorDue.delete(ev.from); continue; }
        } else {
          arrivedAt.set(pr, vnow);
          if (rnd() < P_BAD) bad.add(pr);
          // 漂移到达（附录 C；项 A，PLAN-train-f-leftovers-20261203）：漂移目标是前面第一个未落地的 PR；前面没有（队空）就取最近
          // 一个已落地的 PR——它改的文件已在 main 上。目标改一个 scripts/ci/ 文件，本 PR 改同一个文件的不同 blob，构成真实漂移。
          // 漂移率按到达算，不随列车快慢漏掉（R4 去掉批级重跑后队更浅，只认未落地目标时固定种子下抽中的漂移常落在队空时）。
          if (DRIFT) {
            const ahead = w.queued.find((x) => !landedAt.has(x.pr));
            const lastLanded = [...landedAt].reduce((p, c) => (p && p[1] > c[1] ? p : c), null);
            const a = ahead?.pr ?? lastLanded?.[0];
            if (rnd() < DRIFT && a !== undefined) {
              const f = 'scripts/ci/f' + pr + '.mjs';
              headFiles[a] = { ...(headFiles[a] ?? {}), [f]: 'blob a' + a };
              headFiles[pr] = { [f]: 'blob b' + pr };
              paths[pr] = [f];
              driftOf.set(pr, a);
            }
          }
        }
        members.push(m);
        w.queued.push(m);
        w.boarding.set(headSha, { runs: [boardingRun()], checks: [{ id: 90000 + pr, name: 'whimwren-admission-verified', head_sha: headSha,
          app: { id: EXECUTOR }, status: 'completed', conclusion: 'success' }] });
        wantTick(vnow + 5000, 'workflow_run:admission');
        wantTick(vnow + 13 * MIN, 'workflow_run:whimwren-boarding(PR)');
      } else if (ev.kind === 'check') finishCheck(ev);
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
        if (WAKES && work()) { const at = Math.round(inFlight() ? vnow + 31 * MIN : vnow + 5 * MIN); wakeAt = at; push(at, 'wake', {}); }
      }
      trackUnjudged();
      if (landedAt.size + kickedAt.size === arr.length && !work()) break;
    }
    for (const s of [...unjudgedSince.keys()]) closeUnjudged(s);
    // main 最长停滞：有 PR 在等期间，两次落地之间（或等到跑完）的最大间隔（§5.2 的口径）。
    const lands = [...new Set(landedAt.values())].sort((a, b) => a - b);
    let ms = 0;
    for (const [pr, a] of arrivedAt) {
      const prevLand = Math.max(START, ...lands.filter((t) => t <= a));
      const next = lands.find((t) => t > a) ?? vnow;
      ms = Math.max(ms, next - Math.max(a, prevLand));
    }
    // V3（PLAN-train-verdict-on-pr-20261203 §4）：每个成员的终态在它的 head 上都有一条对应的 whimwren-train-status（取最新一条）：
    // 落地 completed/success、landed；踢出与退回 completed/failure、released。
    const terminals = [...[...landedAt.keys()].map((pr) => [pr, 'landed', 'success']),
      ...[...kickedAt.keys()].map((pr) => [pr, 'released', 'failure']), ...[...returnedAt.keys()].map((pr) => [pr, 'released', 'failure'])];
    const statusMissingPrs = terminals.filter(([pr, state, conclusion]) => {
      const m = members.find((x) => x.pr === pr);
      const st = m ? w.statusOf(pr, m.headSha) : null;
      return !(st?.status === 'completed' && st.conclusion === conclusion && st.json?.state === state);
    }).map(([pr]) => pr);
    // 落地时间按原始 PR 算（附录 C 的 fin）：重推链落地即算原 PR 落地；漂移 PR 的延迟进 driftLat。
    const fin = (pr) => { for (const [r, o] of origin) if (o === pr && landedAt.has(r)) return landedAt.get(r); return landedAt.get(pr); };
    const done = [], driftLat = [];
    let notLanded = 0;
    for (const [pr, a] of arrivedAt) {
      const t = fin(pr);
      if (t) {
        done.push((t - a) / MIN);
        if (driftOf.has(pr) && (returnedAt.has(pr) || authorDue.has(pr))) driftLat.push(Math.round((t - a) / MIN));
      } else if (!kickedAt.has(pr) && ![...origin].some(([r, o]) => o === pr && kickedAt.has(r))) notLanded++;
    }
    done.sort((a, b) => a - b);
    const sortedDrift = [...driftLat].sort((a, b) => a - b);
    const driftP90 = sortedDrift.length ? sortedDrift[Math.min(sortedDrift.length - 1, Math.floor(sortedDrift.length * .9))] : null;
    const pct = (p) => (done.length ? Math.round(done[Math.min(done.length - 1, Math.floor(done.length * p))]) : null);
    const dec = rows.reduce((a, r) => { for (const k of r.action.split('+')) { const key = k.split(':')[0] + (k.startsWith('作废') ? ':' + k.split(':')[1] : ''); a[key] = (a[key] ?? 0) + 1; } return a; }, {});
    const by = rows.reduce((a, r) => { const k = r.why.split(':')[0]; a[k] = (a[k] ?? 0) + 1; return a; }, {});
    // §6.4 的两个数：日均合入（按跑的虚拟天数折算）与“等前一批”占比。
    const virtualDays = Math.max((vnow - START) / DAY, 1 / 1440);
    return {
      scen: mode, scenario, seed: Number(seed), n: arr.length, landed: done.length, kicked: kickedAt.size,
      notLanded,
      drift: driftOf.size, returned: returnedAt.size, withComment: commentsOk, driftP90,
      lostEv, idleMaxMin: Math.round(idleMax / MIN),
      p50: pct(.5), p90: pct(.9), max: Math.round(done.at(-1) ?? 0), mainStall: Math.round(ms / MIN),
      ticks: tickCount, calls: rows.length, src: by, dec,
      staged: w.effects.staging.length, runnerMin: Math.round(runnerMin), checksRunning: Math.round(tChecks / MIN),
      workNothingRunning: Math.round(tIdleWork / MIN), noProgress3: stalls.length,
      mergesPerDay: Math.round((done.length / virtualDays) * 100) / 100,
      waitingPrevBatchShare: queueMs > 0 ? Math.round((waitingMs / queueMs) * 10000) / 10000 : 0,
      statusMissing: statusMissingPrs.length, statusMissingPrs: statusMissingPrs.slice(0, 10), redReruns,
      unjudgedMaxMin: Math.round(unjudgedMax / MIN),
    };
  } finally {
    Date.now = realNow;
  }
}

// 判据（块 E 入口）：按 summary.scenario 判（缺省按 base），多项不符一次列全。
//   base ：全部落地或按规则踢出、零次无声停住、P90 不超过 30 分、main 最长停滞不超过 75 分（P90 为 null 算不过）。
//   drift：notLanded；每次退回 head 上都写明 released 且至少退回一次（driftComment）；漂移 PR 的 P90 不超过 80 分（driftP90）。
//   loss ：notLanded；最长无声不超过 35 分（silence）。
//   三个场景都判（V3）：每个终态成员都有对应的列车状态检查（trainStatus，statusMissing 为 0）；红不做批级重跑、当拍踢出或对分
//   （redRerun，redReruns 为 0；PLAN-train-fail-fast-20261203 第 4 节改 converged 的“红：重跑失败作业一次”）。缺字段算不过。
//   最长无结论时间（unjudgedMaxMin）只输出，不设门槛。
export function judge(summary) {
  const scenario = SCENARIOS.includes(summary?.scenario) ? summary.scenario : 'base';
  const failed = [];
  if (summary.notLanded !== 0) failed.push('notLanded');
  if (scenario === 'drift') {
    if (summary.withComment !== summary.returned || summary.returned === 0) failed.push('driftComment');
    if (!(Number.isFinite(summary.driftP90) && summary.driftP90 <= 80)) failed.push('driftP90');
  } else if (scenario === 'loss') {
    if (!(Number.isFinite(summary.idleMaxMin) && summary.idleMaxMin <= 35)) failed.push('silence');
  } else {
    if (summary.noProgress3 !== 0) failed.push('noProgress3');
    if (!(Number.isFinite(summary.p90) && summary.p90 <= 30)) failed.push('p90');
    if (!(Number.isFinite(summary.mainStall) && summary.mainStall <= 75)) failed.push('mainStall');
  }
  if (summary.statusMissing !== 0) failed.push('trainStatus');
  if (summary.redReruns !== 0) failed.push('redRerun');
  return { ok: failed.length === 0, failed };
}

function parseArgs(argv) {
  const options = { arrivals: [...DEFAULT_ARRIVALS], ticks: 'cron', seed: 7, scale: 0, trace: 0, json: false, scenario: 'base' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => { const v = argv[i + 1]; if (v === undefined) throw new Error(`${arg} 需要一个值`); i += 1; return v; };
    if (arg === '--arrivals') {
      const list = value().split(',').map((s) => Number(s.trim()));
      if (list.some((m) => !Number.isFinite(m) || m < 0)) throw new Error('--arrivals：逗号分隔的到达分钟');
      options.arrivals = list;
    } else if (arg === '--ticks') options.ticks = value();
    else if (arg === '--scenario') options.scenario = value();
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
    trace: options.trace, scenario: options.scenario, onRow: (row) => rows.push(row) });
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
