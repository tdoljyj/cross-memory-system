// 块 V1（任务 ab7ceb75，D:/w/tmp/PLAN-train-verdict-on-pr-20261203.md §2）：列车状态检查 whimwren-train-status（原 kooyumi-train-status）的内容。
// 纯函数：服务端状态（本拍末读到的队列与未结批）＋本拍里看到的结清事件（落地、退队、回队、对分）＋S 上检查的证据 → 每个成员
// 该挂在其 PR head 上的那一条检查（status / conclusion / title / summary / text）。读写都在入口（whimwren-train-hosted.mjs
// #reconcileTrainStatus），这里不碰网络。它是结论的显示，不是门：不进规则集，不进上车门（§2.5）。
import { TRAIN_STAGING_WORKFLOWS } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-landing.mjs';

// Whimwren rename B7 step 2: the name the train posts (github.mjs#TRAIN_STATUS_CHECK_NAME), formerly kooyumi-train-status.
export const TRAIN_STATUS_CHECK = 'whimwren-train-status';
// 十个状态（§2.2）：状态 → [GitHub 检查的 status, conclusion]。
export const TRAIN_STATUS_STATES = Object.freeze({
  queued: Object.freeze(['queued', null]),
  boarding_wait: Object.freeze(['queued', null]),
  boarding_failed: Object.freeze(['completed', 'failure']),
  in_batch: Object.freeze(['in_progress', null]),
  retrying: Object.freeze(['in_progress', null]),
  bisecting: Object.freeze(['in_progress', null]),
  unjudged: Object.freeze(['in_progress', null]),
  requeued: Object.freeze(['queued', null]),
  landed: Object.freeze(['completed', 'success']),
  released: Object.freeze(['completed', 'failure']),
});
// 运行都结束、列车却没出裁决而本拍又没带原因码时的原因码。
export const TRAIN_VERDICT_PENDING = 'TRAIN_VERDICT_PENDING';
// 被挡的成员退队的原因（服务端 merge_slot_return 它，其余成员留队）；PR_NOT_OPEN_OR_CHANGED：head 已换或 PR 已关，不往旧 head 补写（§2.4）。
const BLOCKED_RELEASES = Object.freeze(['FRONT_NEEDS_MAIN_MERGE', 'OWNER_REVIEW_REQUIRED']);
const HEAD_GONE = 'PR_NOT_OPEN_OR_CHANGED';
// 上车门确定性红（caa4e357，PLAN-gate-red-train-verdict-20261204 §2.1）：成员仍留队，结论写 completed/failure（boarding_failed）。
const BOARDING_CHECK_FAILED = 'BOARDING_CHECK_FAILED';
const FAILURES_MAX = 20;

const SHA = /^[0-9a-f]{40}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const short = value => (typeof value === 'string' ? value.slice(0, 12) : '');
const bj = s => new Date(Date.parse(s) + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
const keyOf = ({ pr, headSha }) => `${pr}@${headSha}`;

// 任务 86ff3f0b（D:/w/tmp/PLAN-86ff3f0b-train-card-20261226.md §2）：摘要开头两行给持有者看——一句通俗话说现在怎样、要不要动手，一行最后更新
// 时间。未完成的检查内容不变也隔这么久重写一次（心跳），超过 STALE 没更新就是卡住了。
export const TRAIN_STATUS_HEARTBEAT_MS = 10 * 60_000;
export const TRAIN_STATUS_STALE_MS = 30 * 60_000;
const UPDATED = '**最后更新**';
const HEADLINE = Object.freeze({
  boarding_failed: '上车前的检查红了，还留在队里。要你动手：修好后推新提交；与本 PR 无关的失败，重跑失败作业。',
  retrying: '这批测试没过，列车正在自动重跑一次。不用动手。',
  bisecting: '这批测试没过，列车正在分两半找是哪个 PR 的问题。不用动手。',
  unjudged: '测试跑完了，列车还没给结论，下一拍会接着判。不用动手。',
  requeued: '这批作废了，已自动回到队里等下一班。不用动手。',
  landed: '已合入 main。不用动手。',
});
const HEADLINE_RELEASED = Object.freeze({
  TRAIN_LANDING_CHECK_FAILED: '已退出队列：测试确认没过。要你动手：修好后推新提交，会自动重新排队。',
  TRAIN_CHECK_UNDETERMINED_REPEATED: '已退出队列：测试连续两次没跑出结果。要你动手：修好后推新提交，或重跑准入。',
  FRONT_NEEDS_MAIN_MERGE: '已退出队列：和 main 或同批 PR 有冲突。要你动手：合入最新 main 后推新提交。',
  OWNER_REVIEW_REQUIRED: '已退出队列：改到受保护的文件，还没有 Owner 确认。要你动手：请 Owner 点确认链接，再重跑准入。',
});
const mergedByTrain = bringUp => bringUp.result === 'merged' && SHA.test(bringUp.mergedHeadSha ?? '');
export function headlineOf({ state, reason = null, position = null, batch = null, lines = [], held = false, bringUp = null, green = false }) {
  if (state === 'queued') return `正在排队，第 ${position ?? '?'} 位，等下一班车。不用动手。`;
  if (state === 'boarding_wait') {
    if (held) return '在队里，但认领快到期，列车不会带它。要你动手：重新认领并授权，再重跑准入。';
    return lines.some(line => String(line).includes('未通过')) ? '在队里，但准入没通过，上不了车。要你动手：看下面的“下一步”。'
      : '在队里，上车前的检查还没齐，齐了自动上车。不用动手。';
  }
  if (state === 'in_batch') return !SHA.test(batch?.testSha ?? '') ? '已上车，正在和同批 PR 合到一起。不用动手。'
    : green ? '测试全过，马上合入 main。不用动手。' : '已上车，正在跑合入前的测试。不用动手。';
  if (state === 'released') {
    if (reason === 'FRONT_NEEDS_MAIN_MERGE' && bringUp && typeof bringUp === 'object')
      return mergedByTrain(bringUp) ? '列车已自动合入最新 main，新提交会自动重新排队。不用动手。'
        : bringUp.result === 'unconfirmed' ? '正在自动合入最新 main，但新提交还没确认。要你动手：新提交出现后，给它授权。'
          : '已退出队列：自动合入最新 main 没成功。要你动手：自己合入 main 后推新提交。';
    return HEADLINE_RELEASED[reason] ?? '已退出队列。要你动手：看下面的“下一步”。';
  }
  return HEADLINE[state];
}
export function timeLine(state, at) {
  const tail = state === 'landed' || state === 'released' ? '这是最终结果，不再定时更新。'
    : state === 'boarding_failed' ? '检查转绿后会自动更新。' : `超过 ${TRAIN_STATUS_STALE_MS / 60_000} 分钟没更新就是卡住了。`;
  return `${UPDATED}：${bj(at)}（北京时间）。${tail}`;
}
const memberOf = row => {
  const headSha = row?.headSha ?? row?.head_sha;
  return positive(row?.pr) && SHA.test(headSha ?? '') ? { pr: row.pr, headSha } : null;
};
const membersOf = batch => (Array.isArray(batch?.members) ? batch.members.map(memberOf).filter(Boolean) : []);

// 作者下一步（§2.3）。
const NEXT_RELEASED = Object.freeze({
  TRAIN_LANDING_CHECK_FAILED: '本 PR 单独成批仍红（作业内已整条再跑确认）。修好后推新提交，新 head 自动重新准入入队。认为是不稳用例：在本 head 上重跑准入工作流即可重新入队。',
  TRAIN_CHECK_UNDETERMINED_REPEATED: '连续两批检查无结论，已退队；修好推新提交，或在本 head 重跑准入',
  FRONT_NEEDS_MAIN_MERGE: '与 main 或同批前序成员冲突（或受保护文件在 main 上被改过）。合入 main 后推新提交。',
  OWNER_REVIEW_REQUIRED: '受保护层改动缺 Grant。门开出确认链接后由 Owner 确认，再重跑准入。',
});
// 块 A（PLAN-train-drift-automerge-20261203 §2）：合成后受保护文件漂移退回由列车同一拍带起（update-branch＋whimwren-main-merge 证明）；
// 块 C 之后结论不写 PR 评论，写在这里（退回成员旧 head 的下一步）。叠批块 1 的合成前漂移预判退回同样带起；合成冲突不带起，照上面的
// 通用下一步。块 A 独审返修 4：unconfirmed（update-branch 已答 202，只是 60 秒内没读到新 head）时 main 已在合入，新 head 上没有证明，
// 持有者要做的是对新 head 授权，不是自己再合 main。
const nextBroughtUp = bringUp => mergedByTrain(bringUp)
  ? `列车已自动把 main 合入本 PR：新 head ${short(bringUp.mergedHeadSha)}。授权沿用、准入与入队自动进行，无需动作。`
  : bringUp.result === 'unconfirmed'
    ? 'GitHub 已受理合入 main（update-branch），正在合入；新 head 出现后上面没有合入证明，对新 head 授权即可重新入队。'
    : `自动合入 main 未成：${String(bringUp.reason ?? bringUp.result ?? 'error').slice(0, 400)}。请合入 main 后推新提交重新入队。`;
const NEXT_HELD = '重新认领并授权本提交，再重跑准入。';
const NEXT_BOARDING = '以上各项满足后下一拍自动上车。有未通过项：修好推新提交，或在本 head 上把该检查重跑转绿。';
// boarding_failed 的下一步（caa4e357）：留队、不重新准入；测试红推新提交，无关失败在本 head 重跑该运行的失败作业。
const NEXT_BOARDING_FAILED = '仍在队里，不用重新准入。测试红：修好推新提交。与本 PR 无关的失败：在本 head 上重跑该运行的失败作业，转绿后下一拍自动上车。';
const NEXT_NONE = '无需动作，列车自动推进。';
const NEXT_REQUEUED = '无需动作，列车下一拍重组。';
function nextOf({ state, reason, files = [], held = false, bringUp = null }) {
  if (state === 'released') {
    const base = reason === 'FRONT_NEEDS_MAIN_MERGE' && bringUp && typeof bringUp === 'object' ? nextBroughtUp(bringUp)
      : NEXT_RELEASED[reason] ?? '已离开列车队列。修好后推新提交，新 head 自动重新准入入队。';
    return files.length ? `${base}（main 上被改过的受保护文件：${files.join('、')}）` : base;
  }
  if (state === 'boarding_wait') return held ? NEXT_HELD : NEXT_BOARDING;
  if (state === 'boarding_failed') return NEXT_BOARDING_FAILED;
  if (state === 'requeued') return NEXT_REQUEUED;
  return NEXT_NONE;
}

// S 的运行与失败作业（§2.2 runs）：按批登记的必需运行（requiredRuns）分组，每个运行取最新一次尝试；evidence.failed 是 S 上红的那几条
// 检查（入口读出）。对不上任何已登记运行的失败作业单列一组（runId 为空）。
function runsOf({ repository, batch, evidence }) {
  const failed = Array.isArray(evidence?.failed) ? evidence.failed : [];
  const byRun = new Map();
  for (const row of Array.isArray(batch?.requiredRuns) ? batch.requiredRuns : []) {
    if (!positive(row?.runId) || !positive(row?.attempt)) continue;
    const run = byRun.get(row.runId) ?? { platform: row.platform, attempt: row.attempt, checks: new Set(), workflow: null };
    // B4 批三 PR-α（双认）：登记行带观测到的 workflow（新名或旧名）就用它，没带回落规范路径。
    if (!run.workflow && typeof row.workflow === 'string') run.workflow = row.workflow;
    run.attempt = Math.max(run.attempt, row.attempt);
    run.checks.add(row.checkName);
    byRun.set(row.runId, run);
  }
  const job = ({ name, url }) => ({ name, url });
  const runs = [...byRun].sort(([a], [b]) => a - b).map(([runId, run]) => ({ workflow: run.workflow ?? TRAIN_STAGING_WORKFLOWS[run.platform] ?? null, runId,
    attempt: run.attempt, url: `https://github.com/${repository}/actions/runs/${runId}/attempts/${run.attempt}`,
    failedJobs: failed.filter(j => run.checks.has(j.name)).map(job) }));
  const orphan = failed.filter(j => !runs.some(run => run.failedJobs.some(f => f.name === j.name)));
  if (orphan.length) runs.push({ workflow: null, runId: null, attempt: null, url: null, failedJobs: orphan.map(job) });
  return runs;
}
const failuresOf = evidence => (Array.isArray(evidence?.failures) ? evidence.failures.slice(0, FAILURES_MAX) : []);
const hasFailedJobs = runs => runs.some(run => run.failedJobs.length > 0);

// 一个成员的检查内容。entry: { member, state, reason, position, batch, parentBatchId, mainSha, lines, files, held, runs, failures }.
function render({ repository, at }, entry) {
  const { member, state, reason = null, position = null, batch = null, lines = [], files = [], held = false, bringUp = null } = entry;
  const runs = entry.runs ?? [], failures = entry.failures ?? [];
  const testSha = SHA.test(batch?.testSha ?? '') ? batch.testSha : null;
  let title;
  switch (state) {
    case 'queued': title = `排队第 ${position ?? '?'} 位，等组批`; break;
    case 'boarding_wait': title = `等上车门：缺 ${lines.join('、')}`; break;
    case 'boarding_failed': title = `上车门红（仍在队）：${lines.join('、')}`; break;
    case 'in_batch': title = !testSha ? '在批：合成中' : entry.green ? `在批：S=${short(testSha)}，必需检查已绿，等落地`
      : `在批：S=${short(testSha)}，必需检查在跑`; break;
    case 'retrying': title = '批红，重跑一次中'; break;
    case 'bisecting': title = `批红，对分中：本 PR 在${batch?.isPrefix === true ? '前' : '后'}半（${membersOf(batch).map(m => `#${m.pr}`).join(' ')}）`; break;
    case 'unjudged': title = `S 的检查已结束，列车未出裁决（${reason}）`; break;
    case 'requeued': title = `已回队：${reason}，下一拍重组`; break;
    case 'landed': title = `已随批落地 main ${short(entry.mainSha)}`; break;
    case 'released': title = `已退队：${reason}`; break;
    default: throw new Error(`train_status_state_unknown:${state}`);
  }
  title = title.slice(0, 200);
  const next = nextOf({ state, reason, files, held, bringUp });
  const failedRun = runs.find(run => run.failedJobs.length);
  const inBatch = ['in_batch', 'retrying', 'bisecting', 'unjudged'].includes(state);
  // 详情链接只由状态决定（任务 86ff3f0b §2.5），同一状态隔拍不变：失败的运行 → 本批的运行 → 落地的提交 → PR → PR 检查页 → 列车工作流页。
  const web = `https://github.com/${repository}`;
  const ownUrl = failedRun ? failedRun.url ?? failedRun.failedJobs[0].url
    : (inBatch || state === 'released') && runs[0]?.url ? runs[0].url : null;
  const detailsUrl = ownUrl
    ?? (state === 'landed' && SHA.test(entry.mainSha ?? '') ? `${web}/commit/${entry.mainSha}`
      : state === 'landed' || (state === 'released' && reason === 'FRONT_NEEDS_MAIN_MERGE') ? `${web}/pull/${member.pr}`
        : ['boarding_wait', 'boarding_failed', 'released'].includes(state) ? `${web}/pull/${member.pr}/checks`
          : `${web}/actions/workflows/whimwren-train-hosted.yml`);
  const json = { v: 1, pr: member.pr, head: member.headSha, state, reason, position, batchId: batch?.batchId ?? null,
    parentBatchId: entry.parentBatchId ?? batch?.parentBatchId ?? null, baseSha: batch?.baseSha ?? null, testSha,
    members: membersOf(batch).map(m => m.pr), runs, failures, next, at };
  const jobLines = runs.flatMap(run => run.failedJobs.map(j => `- [${j.name}](${j.url})${run.runId ? `（运行 ${run.runId} 第 ${run.attempt} 次）` : ''}`));
  const now = [title, ...lines.map(line => `- ${line}`), ...(files.length ? ['受保护文件：', ...files.map(file => `- ${file}`)] : [])];
  const headline = headlineOf(entry);
  const summary = [`**${headline}**`, timeLine(state, at), '', `**现在**：${now[0]}`, ...now.slice(1), '', '**失败作业**', ...(jobLines.length ? jobLines : ['（无）']), '',
    '**失败用例**', ...(failures.length ? failures.map(f => `- ${f}`) : ['（无）']), '', `**下一步**：${next}`].join('\n');
  const [status, conclusion] = TRAIN_STATUS_STATES[state];
  return { pr: member.pr, headSha: member.headSha, state, reason, status, conclusion, title, summary, text: JSON.stringify(json),
    detailsUrl, headline, json };
}

// 一个未结批里成员的状态（§2.2）：重跑已登记 → retrying；S 的检查都已结束（有不绿的）而批还开着 → unjudged；子批 → bisecting；
// 其余 in_batch。对分的失败作业取父批的（本拍对分时读出的，或上一条检查里沿用的）。
function batchEntry({ repository, batch, evidence, parents, reason }) {
  const own = SHA.test(batch.testSha ?? '') ? evidence[batch.testSha] : null;
  const recovering = (Array.isArray(batch.requiredRunRecovery) ? batch.requiredRunRecovery : []).some(r => r?.state !== 'settled');
  const waiting = batch.state === 'waiting_checks';
  const runs = runsOf({ repository, batch, evidence: own });
  const parentBatchId = typeof batch.parentBatchId === 'string' && batch.parentBatchId ? batch.parentBatchId : null;
  if (waiting && recovering) return { state: 'retrying', batch, runs, failures: failuresOf(own), carry: prev => prev?.state === 'retrying'
    && prev.batchId === batch.batchId };
  if (waiting && own?.finished === true && own.green !== true)
    return { state: 'unjudged', batch, runs, failures: failuresOf(own), reason: reason ?? TRAIN_VERDICT_PENDING };
  if (parentBatchId) {
    const parent = parents.get(parentBatchId);
    const parentEvidence = SHA.test(parent?.testSha ?? '') ? evidence[parent.testSha] : null;
    return { state: 'bisecting', batch, parentBatchId, runs: parent ? runsOf({ repository, batch: parent, evidence: parentEvidence }) : [],
      failures: failuresOf(parentEvidence), carry: prev => prev?.state === 'bisecting' && prev.parentBatchId === parentBatchId };
  }
  return { state: 'in_batch', batch, runs, failures: [], green: waiting && own?.green === true };
}

// 本拍末每个成员该有的检查。输入（都可缺省）：
//   queue: [{ pr, headSha, position }]（work_pending 的队列）；held: [{ pr, headSha, hardDeadlineAt }]（认领将到硬期限）；
//   gates: [{ pr, headSha, lines, red }]（本拍判过的上车门，lines 是未满足项；red 非空是确定性红，写 boarding_failed）；batches: 本拍末读到的未结批（batch_read 的视图）；
//   events: 本拍里的结清 [{ kind: 'landed', members, mainSha } | { kind: 'cleanup', reason, batch, blocked, files } | { kind: 'bisected', batch }]；
//   evidence: { [testSha]: { finished, green, failed: [{ name, url }], failures: [string] } }（入口读 S 的检查得出）；
//   previous: { ['pr@head']: 上一条检查 text 解析出的 JSON }；reason: 本拍的原因码（unjudged 用）。
// 优先级：本拍末仍在批 > 本拍落地 > 本拍退队 > 上车门未过 > 本拍回队 > 在队。只在队里、本拍没判门、上一条是 boarding_wait 的不改写
// （门只在组新批时判，开着批的拍不判）；本拍判过门且已过门（gates 里 lines 为空）的照写 queued。-> [render(...)]，按 PR 号排序。
export function trainStatusPlan({ repository, at, queue = [], held = [], gates = [], batches = [], events = [], evidence = {},
  previous = {}, reason = null }) {
  const context = { repository, at };
  const entries = new Map();
  const put = (member, entry, rank) => {
    if (!member) return;
    const key = keyOf(member), current = entries.get(key);
    if (current && current.rank > rank) return;
    entries.set(key, { member, rank, ...entry });
  };
  for (const row of queue) put(memberOf(row), { state: 'queued', position: Number.isSafeInteger(row?.position) ? row.position : null, queueOnly: true }, 0);
  for (const event of events) {
    if (event?.kind !== 'cleanup') continue;
    const blocked = memberOf(event.blocked);
    for (const member of membersOf(event.batch)) {
      if (blocked && keyOf(blocked) === keyOf(member)) continue;
      if (['TRAIN_LANDING_CHECK_FAILED', 'TRAIN_CHECK_UNDETERMINED_REPEATED'].includes(event.reason)) continue;
      put(member, { state: 'requeued', reason: event.reason, batch: event.batch }, 1);
    }
  }
  for (const row of held) {
    const member = memberOf(row);
    if (member) put(member, { state: 'boarding_wait', held: true,
      lines: [`认领将在 ${Number.isFinite(Date.parse(row.hardDeadlineAt ?? '')) ? bj(row.hardDeadlineAt) : '?'} 到硬期限（不足 120 分钟），列车不开批`] }, 2);
  }
  for (const gate of gates) {
    const member = memberOf(gate);
    if (!(member && Array.isArray(gate.lines) && gate.lines.length)) continue;
    const red = Array.isArray(gate.red) ? gate.red.filter(row => row && typeof row === 'object') : [];
    // caa4e357：判红（red 非空）写 boarding_failed，runs 由 red 组成（形状同 runsOf 的产物）；red 空照旧 boarding_wait。
    if (!red.length) { put(member, { state: 'boarding_wait', lines: [...gate.lines] }, 2); continue; }
    put(member, { state: 'boarding_failed', reason: BOARDING_CHECK_FAILED, lines: [...gate.lines],
      runs: red.map(row => ({ workflow: row.workflow ?? null, runId: row.runId ?? null, attempt: row.attempt ?? null,
        url: positive(row?.runId) && positive(row?.attempt)
          ? `https://github.com/${repository}/actions/runs/${row.runId}/attempts/${row.attempt}` : null,
        failedJobs: (Array.isArray(row.jobs) ? row.jobs : []).map(({ name, url }) => ({ name, url })) })) }, 2);
  }
  for (const event of events) {
    if (event?.kind !== 'cleanup') continue;
    const blocked = memberOf(event.blocked);
    if (['TRAIN_LANDING_CHECK_FAILED', 'TRAIN_CHECK_UNDETERMINED_REPEATED'].includes(event.reason)) {
      const own = SHA.test(event.batch?.testSha ?? '') ? evidence[event.batch.testSha] : null;
      for (const member of membersOf(event.batch)) put(member, { state: 'released', reason: event.reason, batch: event.batch,
        runs: runsOf({ repository, batch: event.batch, evidence: own }), failures: failuresOf(own) }, 3);
    } else if (blocked && event.reason !== HEAD_GONE && BLOCKED_RELEASES.includes(event.reason)) {
      put(blocked, { state: 'released', reason: event.reason, batch: event.batch,
        files: Array.isArray(event.files) ? event.files.filter(f => typeof f === 'string') : [],
        ...(event.bringUp && typeof event.bringUp === 'object' ? { bringUp: event.bringUp } : {}) }, 3);
    }
  }
  for (const event of events) if (event?.kind === 'landed')
    for (const member of (event.members ?? []).map(memberOf).filter(Boolean)) put(member, { state: 'landed', mainSha: event.mainSha }, 4);
  const parents = new Map(events.filter(e => e?.kind === 'bisected' && typeof e.batch?.batchId === 'string').map(e => [e.batch.batchId, e.batch]));
  for (const batch of batches) {
    const entry = batchEntry({ repository, batch, evidence, parents, reason });
    for (const member of membersOf(batch)) put(member, entry, 5);
  }
  // 任务 92483ad3（PLAN-train-head-rank-stall-20261203 §3.3）：本拍判过门且已过门（lines 为空）的不跳过，旧的 boarding_wait 刷成 queued。
  const passed = new Set(gates.filter(gate => memberOf(gate) && Array.isArray(gate.lines) && !gate.lines.length).map(keyOf));
  const out = [];
  for (const [key, entry] of entries) {
    const prev = previous[key] ?? null;
    if (entry.queueOnly && ['boarding_wait', 'boarding_failed'].includes(prev?.state) && !passed.has(key)) continue;
    let { runs, failures } = entry;
    if (typeof entry.carry === 'function' && entry.carry(prev) && !hasFailedJobs(runs ?? []) && Array.isArray(prev.runs)) {
      runs = prev.runs;
      failures = Array.isArray(prev.failures) ? prev.failures : [];
    }
    out.push(render(context, { ...entry, runs, failures }));
  }
  return out.sort((a, b) => a.pr - b.pr);
}

// 现有那条（端口读回的 { status, conclusion, title, summary, text, detailsUrl }）与要写的是否相同：text 里的 at 和摘要里的“最后更新”行
// 不算（它们每拍都变；隔多久重写归 trainStatusStale）。
export function sameTrainStatus(current, desired) {
  if (!current || !desired) return false;
  const bare = text => {
    try { const { at, ...rest } = JSON.parse(text); return JSON.stringify(rest); } catch { return null; }
  };
  const a = bare(current.text), b = bare(desired.text);
  const timeless = summary => String(summary ?? '').split('\n').filter(line => !line.startsWith(UPDATED)).join('\n');
  return a !== null && a === b && current.status === desired.status && (current.conclusion ?? null) === (desired.conclusion ?? null)
    && current.title === desired.title && timeless(current.summary) === timeless(desired.summary)
    && (current.detailsUrl ?? null) === (desired.detailsUrl ?? null);
}

const parsedText = current => {
  try { return JSON.parse(current.text); } catch { return null; }
};
// 心跳到点：未完成的检查，上次写入（text.at）已过 HEARTBEAT。completed 永不（重写会新建一条）；读不懂 text 的不算。
export function trainStatusStale(current, at) {
  if (!current || current.status === 'completed') return false;
  return Date.parse(at) - Date.parse(parsedText(current)?.at) >= TRAIN_STATUS_HEARTBEAT_MS;
}
// 本拍没给出这个成员的内容时（在队、本拍没判门）只换时间：“最后更新”行和 text.at，其余逐字保留；旧格式没有时间行就插在首行之后。
export function refreshTrainStatus(current, at) {
  const text = parsedText(current), line = timeLine(text?.state, at), lines = String(current.summary ?? '').split('\n');
  const index = lines.findIndex(row => row.startsWith(UPDATED));
  lines.splice(index < 0 ? 1 : index, index < 0 ? 0 : 1, line);
  return { status: current.status, conclusion: current.conclusion ?? null, title: current.title, summary: lines.join('\n'),
    text: JSON.stringify({ ...text, at }), detailsUrl: current.detailsUrl ?? null };
}
