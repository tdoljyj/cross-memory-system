// 块 V1（任务 ab7ceb75，D:/w/tmp/PLAN-train-verdict-on-pr-20261203.md §2）：纯函数“服务端状态 → 每个成员的检查内容”。
// 修前红：模块不存在，导入即失败。入口级的六条（①–⑥）在 train-hosted-entry.test.mjs 的“V1”用例里。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as statusModule from './whimwren-train-status.mjs';

const { TRAIN_STATUS_CHECK, TRAIN_STATUS_STATES, sameTrainStatus, trainStatusPlan } = statusModule;

const REPO = 'owner/repo', AT = '2026-12-03T04:00:00.000Z', RUN_URL = `https://github.com/${REPO}/actions/runs/9/attempts/1`;
const h = n => String(n).repeat(40).slice(0, 40);
const A = { pr: 41, headSha: h('a') }, B = { pr: 42, headSha: h('b') };
const S = h('5'), BASE = h('0'), PARENT = 'p'.repeat(64), BATCH = 'c'.repeat(64);
const runs = [{ checkName: 'ci-suites', platform: 'linux', runId: 1001, attempt: 2, checkRunId: 7 },
  { checkName: 'ci-suites-windows', platform: 'windows', runId: 2001, attempt: 1, checkRunId: 8 }];
const redEvidence = { finished: true, green: false, failed: [{ name: 'ci-suites', url: `https://github.com/${REPO}/runs/7`, checkRunId: 7 }],
  failures: ['a.test.mjs > case 1 (new failure)'] };
const plan = input => trainStatusPlan({ repository: REPO, at: AT, runUrl: RUN_URL, ...input });
const one = (input, pr = A.pr) => plan(input).find(entry => entry.pr === pr);
const WORKFLOW_URL = `https://github.com/${REPO}/actions/workflows/whimwren-train-hosted.yml`;
const PR_URL = `https://github.com/${REPO}/pull/${A.pr}`;
const asCurrent = entry => ({ status: entry.status, conclusion: entry.conclusion, title: entry.title, summary: entry.summary,
  text: entry.text, detailsUrl: entry.detailsUrl });
const KEYS = ['v', 'pr', 'head', 'state', 'reason', 'position', 'batchId', 'parentBatchId', 'baseSha', 'testSha', 'members', 'runs',
  'failures', 'next', 'at'];

test('检查名与十个状态', () => {
  assert.equal(TRAIN_STATUS_CHECK, 'whimwren-train-status');
  assert.deepEqual(Object.keys(TRAIN_STATUS_STATES), ['queued', 'boarding_wait', 'boarding_failed', 'in_batch', 'retrying', 'bisecting',
    'unjudged', 'requeued', 'landed', 'released']);
  assert.deepEqual([...TRAIN_STATUS_STATES.boarding_failed], ['completed', 'failure']);
});

test('在队：queued，标题写位次，JSON 字段齐全且按固定顺序', () => {
  const entry = one({ queue: [{ ...A, position: 2 }] });
  assert.deepEqual([entry.state, entry.status, entry.conclusion, entry.title], ['queued', 'queued', null, '排队第 2 位，等组批']);
  const json = JSON.parse(entry.text);
  assert.deepEqual(Object.keys(json), KEYS);
  assert.deepEqual([json.v, json.pr, json.head, json.position, json.at], [1, A.pr, A.headSha, 2, AT]);
  assert.equal(entry.detailsUrl, WORKFLOW_URL, '在队：指向列车工作流页');
  assert.match(entry.summary, /无需动作/);
});

test('上车门未过：boarding_wait 缺项一次列全；只在队里、本拍没判门且上一条是 boarding_wait 的不改写', () => {
  const entry = one({ queue: [{ ...A, position: 1 }], gates: [{ ...A, lines: ['gitleaks 未通过', 'trivy 缺失'] }] });
  assert.deepEqual([entry.state, entry.status], ['boarding_wait', 'queued']);
  assert.equal(entry.title, '等上车门：缺 gitleaks 未通过、trivy 缺失');
  assert.match(entry.summary, /- gitleaks 未通过\n- trivy 缺失/);
  const kept = plan({ queue: [{ ...A, position: 1 }], previous: { [`${A.pr}@${A.headSha}`]: { state: 'boarding_wait' } } });
  assert.deepEqual(kept, []);
  const held = one({ queue: [{ ...A, position: 1 }], held: [{ ...A, hardDeadlineAt: '2026-12-03T05:00:00.000Z' }] });
  assert.equal(held.state, 'boarding_wait');
  assert.match(held.title, /认领将在 2026-12-03 13:00 到硬期限/);
  assert.match(held.json.next, /重新认领并授权本提交，再重跑准入/);
});

// 任务 92483ad3（PLAN-train-head-rank-stall-20261203 §3.3、§4.3）。修前红：只在队、上一条 boarding_wait 的成员一律被跳过，
// 本拍判过门且已过门（lines 为空）的也不刷新，状态停在旧的 boarding_wait。
test('上一条 boarding_wait、本拍判过门且已过门：刷成 queued；本拍没判门的仍不改写', () => {
  const previous = { [`${A.pr}@${A.headSha}`]: { state: 'boarding_wait' }, [`${B.pr}@${B.headSha}`]: { state: 'boarding_wait' } };
  const out = plan({ queue: [{ ...A, position: 1 }, { ...B, position: 2 }], gates: [{ ...B, lines: [] }], previous });
  assert.deepEqual(out.map(entry => [entry.pr, entry.state, entry.status]), [[B.pr, 'queued', 'queued']], JSON.stringify(out));
  assert.equal(JSON.parse(out[0].text).position, 2);
});

test('在批：in_batch 指向 S 的运行；重跑登记了：retrying；运行都结束而列车没动：unjudged', () => {
  const batch = { batchId: BATCH, members: [A], baseSha: BASE, testSha: S, state: 'waiting_checks', stagingState: 'settled',
    parentBatchId: null, requiredRuns: runs, requiredRunRecovery: [] };
  const running = one({ batches: [batch], evidence: { [S]: { finished: false, green: false, failed: [], failures: [] } } });
  assert.deepEqual([running.state, running.status, running.title], ['in_batch', 'in_progress', `在批：S=${S.slice(0, 12)}，必需检查在跑`]);
  assert.equal(running.detailsUrl, `https://github.com/${REPO}/actions/runs/1001/attempts/2`);
  assert.deepEqual(running.json.members, [A.pr]);
  const retry = one({ batches: [{ ...batch, requiredRunRecovery: [{ runId: 1001, attempt: 2, state: 'sent' }] }], evidence: { [S]: redEvidence } });
  assert.deepEqual([retry.state, retry.title], ['retrying', '批红，重跑一次中']);
  const stuck = one({ batches: [batch], evidence: { [S]: redEvidence }, reason: 'TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING' });
  assert.deepEqual([stuck.state, stuck.status, stuck.reason], ['unjudged', 'in_progress', 'TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING']);
  assert.equal(stuck.title, 'S 的检查已结束，列车未出裁决（TRAIN_CHECK_UNDETERMINED_CLOCK_MISSING）');
  assert.equal(one({ batches: [batch], evidence: { [S]: redEvidence } }).reason, 'TRAIN_VERDICT_PENDING');
  assert.deepEqual(stuck.json.failures, redEvidence.failures);
  assert.equal(stuck.detailsUrl, `https://github.com/${REPO}/actions/runs/1001/attempts/2`, '有失败运行：指向它');
});

test('对分：两个子批成员都是 bisecting，带父批的失败作业；之后的拍没有父批证据就沿用上一条的', () => {
  const parent = { batchId: PARENT, members: [A, B], testSha: S, requiredRuns: runs, requiredRunRecovery: [] };
  const child = (m, isPrefix) => ({ batchId: (isPrefix ? 'd' : 'e').repeat(64), members: [m], baseSha: BASE, testSha: null,
    state: 'forming', parentBatchId: PARENT, isPrefix, requiredRuns: [], requiredRunRecovery: [] });
  const out = plan({ batches: [child(A, true), child(B, false)], events: [{ kind: 'bisected', batch: parent }], evidence: { [S]: redEvidence } });
  assert.deepEqual(out.map(e => [e.pr, e.state]), [[41, 'bisecting'], [42, 'bisecting']]);
  assert.equal(out[0].title, '批红，对分中：本 PR 在前半（#41）');
  assert.equal(out[1].title, '批红，对分中：本 PR 在后半（#42）');
  for (const entry of out) {
    assert.equal(entry.json.parentBatchId, PARENT);
    assert.deepEqual(entry.json.runs.flatMap(r => r.failedJobs.map(j => j.name)), ['ci-suites']);
  }
  const later = one({ batches: [child(A, true)], previous: { [`${A.pr}@${A.headSha}`]: out[0].json } });
  assert.deepEqual(later.json.runs, out[0].json.runs);
  assert.deepEqual(later.json.failures, out[0].json.failures);
  assert.ok(sameTrainStatus({ status: out[0].status, conclusion: null, title: out[0].title, summary: out[0].summary, text: out[0].text,
    detailsUrl: out[0].detailsUrl }, { ...later, text: later.text.replace(AT, '2026-12-03T05:00:00.000Z') }), '只差 at：不重写');
});

test('结清：landed 完成/成功；单成员确认红 released 完成/失败、带失败作业与下一步；冲突退回列出受保护文件；同批其余成员 requeued', () => {
  const landed = one({ events: [{ kind: 'landed', members: [A], mainSha: S }] });
  assert.deepEqual([landed.state, landed.status, landed.conclusion, landed.title], ['landed', 'completed', 'success', `已随批落地 main ${S.slice(0, 12)}`]);
  const batch = { batchId: BATCH, members: [A], testSha: S, requiredRuns: runs, requiredRunRecovery: [] };
  const kicked = one({ events: [{ kind: 'cleanup', reason: 'TRAIN_LANDING_CHECK_FAILED', batch }], evidence: { [S]: redEvidence } });
  assert.deepEqual([kicked.state, kicked.status, kicked.conclusion, kicked.title], ['released', 'completed', 'failure', '已退队：TRAIN_LANDING_CHECK_FAILED']);
  assert.equal(kicked.detailsUrl, `https://github.com/${REPO}/actions/runs/1001/attempts/2`);
  assert.deepEqual(kicked.json.runs[0], { workflow: '.github/workflows/whimwren-required-tests.yml', runId: 1001, attempt: 2,
    url: `https://github.com/${REPO}/actions/runs/1001/attempts/2`, failedJobs: [{ name: 'ci-suites', url: `https://github.com/${REPO}/runs/7` }] });
  assert.match(kicked.summary, /\[ci-suites\]\(https:\/\/github\.com\/owner\/repo\/runs\/7\)/);
  assert.match(kicked.summary, /a\.test\.mjs > case 1 \(new failure\)/);
  assert.match(kicked.json.next, /修好后推新提交.*重跑准入工作流即可重新入队/);
  const two = { batchId: BATCH, members: [A, B], testSha: null, requiredRuns: [], requiredRunRecovery: [] };
  const out = plan({ events: [{ kind: 'cleanup', reason: 'FRONT_NEEDS_MAIN_MERGE', batch: two, blocked: B, files: ['scripts/ci/x.mjs'] }],
    queue: [{ ...A, position: 1 }] });
  const back = out.find(e => e.pr === B.pr), stay = out.find(e => e.pr === A.pr);
  assert.deepEqual([back.state, back.reason], ['released', 'FRONT_NEEDS_MAIN_MERGE']);
  assert.match(back.json.next, /合入 main 后推新提交/);
  assert.match(back.summary, /scripts\/ci\/x\.mjs/);
  assert.deepEqual([stay.state, stay.status, stay.reason], ['requeued', 'queued', 'FRONT_NEEDS_MAIN_MERGE']);
  const gone = plan({ events: [{ kind: 'cleanup', reason: 'PR_NOT_OPEN_OR_CHANGED', batch: two, blocked: B }] });
  assert.deepEqual(gone.map(e => [e.pr, e.state]), [[A.pr, 'requeued']], 'head 已换的成员不写');
});

test('未定作废：requeued，排队状态，无需动作', () => {
  const batch = { batchId: BATCH, members: [A], testSha: S, requiredRuns: runs, requiredRunRecovery: [] };
  const entry = one({ events: [{ kind: 'cleanup', reason: 'TRAIN_CHECK_UNDETERMINED', batch }] });
  assert.deepEqual([entry.state, entry.status, entry.conclusion, entry.title], ['requeued', 'queued', null, '已回队：TRAIN_CHECK_UNDETERMINED，下一拍重组']);
  assert.match(entry.json.next, /无需动作/);
});

// 块 C（PLAN-train-missing-file-undetermined-20261203 §3，用例 5）：新原因 TRAIN_CHECK_UNDETERMINED_REPEATED（连续两批无结论被
// 踢出）显示为已退队、结论 failure、文案“连续两批检查无结论，已退队；修好推新提交，或在本 head 重跑准入”。修前红：两处判断
// 不认新原因，落到“同批其余成员 requeued”（164 行）或无人处理（180 行），state 是 requeued 而不是 released。
test('连续两批无结论退队：released、completed/failure、文案正确，不冒充测试红', () => {
  const batch = { batchId: BATCH, members: [A], testSha: S, requiredRuns: runs, requiredRunRecovery: [] };
  const entry = one({ events: [{ kind: 'cleanup', reason: 'TRAIN_CHECK_UNDETERMINED_REPEATED', batch }] });
  assert.deepEqual([entry.state, entry.status, entry.conclusion, entry.title],
    ['released', 'completed', 'failure', '已退队：TRAIN_CHECK_UNDETERMINED_REPEATED']);
  assert.equal(entry.json.reason, 'TRAIN_CHECK_UNDETERMINED_REPEATED');
  assert.equal(entry.json.next, '连续两批检查无结论，已退队；修好推新提交，或在本 head 重跑准入');
  assert.ok(entry.summary.includes(entry.json.next), entry.summary);
});

test('sameTrainStatus：标题、正文、状态、结论、链接或 JSON（at 除外）任一不同即重写', () => {
  const entry = one({ queue: [{ ...A, position: 1 }] });
  const current = { status: entry.status, conclusion: entry.conclusion, title: entry.title, summary: entry.summary, text: entry.text,
    detailsUrl: entry.detailsUrl };
  assert.equal(sameTrainStatus(current, entry), true);
  assert.equal(sameTrainStatus(null, entry), false);
  assert.equal(sameTrainStatus({ ...current, title: 'x' }, entry), false);
  assert.equal(sameTrainStatus({ ...current, status: 'in_progress' }, entry), false);
  assert.equal(sameTrainStatus({ ...current, text: current.text.replace('"position":1', '"position":2') }, entry), false);
  assert.equal(sameTrainStatus({ ...current, text: '{bad' }, entry), false);
  // 任务 86ff3f0b：链接只由状态决定、不随拍变化（runUrl 不再用），所以链接总要比较。
  const nextBeat = trainStatusPlan({ repository: REPO, at: AT, runUrl: `https://github.com/${REPO}/actions/runs/10/attempts/1`,
    queue: [{ ...A, position: 1 }] }).find(e => e.pr === A.pr);
  assert.equal(nextBeat.detailsUrl, entry.detailsUrl);
  assert.equal(sameTrainStatus(current, nextBeat), true);
  assert.equal(sameTrainStatus({ ...current, detailsUrl: RUN_URL }, nextBeat), false);
  const batch = { batchId: BATCH, members: [A], baseSha: BASE, testSha: S, state: 'waiting_checks', stagingState: 'settled',
    parentBatchId: null, requiredRuns: runs, requiredRunRecovery: [] };
  const running = one({ batches: [batch], evidence: { [S]: { finished: false, green: false, failed: [], failures: [] } } });
  assert.equal(sameTrainStatus({ status: running.status, conclusion: null, title: running.title, summary: running.summary, text: running.text,
    detailsUrl: `https://github.com/${REPO}/actions/runs/1001/attempts/1` }, running), false);
});

// 块 A 独审返修 4：带起结论的下一步。merged：自动合入、无需动作；unconfirmed（update-branch 已受理、新 head 未确认）：GitHub 正在合入，
// 新 head 出现后对其授权即可，不写“合入 main 后推新提交”；其余（refused 等）：未成，请合入 main 后推新提交。
test('块 A 带起结论：merged 无需动作；unconfirmed 写“GitHub 正在合入、对新 head 授权”；refused 写“合入 main 后推新提交”', () => {
  const next = bringUp => one({ events: [{ kind: 'cleanup', reason: 'FRONT_NEEDS_MAIN_MERGE', batch: { batchId: null, members: [A] }, blocked: A,
    files: ['scripts/ci/x.mjs'], bringUp: { pr: A.pr, headSha: A.headSha, ...bringUp } }] }).json.next;
  const merged = next({ result: 'merged', mergedHeadSha: h('d') });
  assert.match(merged, new RegExp(`已自动把 main 合入本 PR：新 head ${h('d').slice(0, 12)}`));
  assert.doesNotMatch(merged, /合入 main 后推新提交/);
  const unconfirmed = next({ result: 'unconfirmed', reason: 'update-branch 已受理，但新 head 没有出现' });
  assert.match(unconfirmed, /GitHub 已受理合入 main/);
  assert.match(unconfirmed, /对新 head 授权即可重新入队/);
  assert.doesNotMatch(unconfirmed, /合入 main 后推新提交/);
  assert.match(unconfirmed, /scripts\/ci\/x\.mjs/);
  const refused = next({ result: 'refused', reason: 'update-branch 返回 HTTP 422：merge conflict' });
  assert.match(refused, /自动合入 main 未成：update-branch 返回 HTTP 422/);
  assert.match(refused, /请合入 main 后推新提交重新入队/);
});

// 块 caa4e357（D:/w/tmp/PLAN-gate-red-train-verdict-20261204.md §3.1 T1–T4）：上车门确定性红写成列车结论 boarding_failed
// （completed/failure，成员仍留队），runs 由 gate.red 组成（形状同 runsOf 的产物）。修前红：没有这个状态，红照旧写 boarding_wait。
const BOARDING_WF = '.github/workflows/whimwren-boarding.yml';
const RUN_ID = 47323013285, RUN_URL_RED = `https://github.com/${REPO}/actions/runs/${RUN_ID}/attempts/1`;
const redOf = (check, job, url = `https://github.com/${REPO}/runs/71`) =>
  [{ check, workflow: BOARDING_WF, runId: RUN_ID, attempt: 1, conclusion: 'failure', jobs: [{ name: job, url }] }];

test('T1 上车门判红：boarding_failed、completed/failure，runs 指该运行，失败作业带链接，detailsUrl 指该运行', () => {
  const entry = one({ queue: [{ ...A, position: 1 }],
    gates: [{ ...A, lines: ['affected-tests 未通过（failure）'], red: redOf('affected-tests', 'affected-tests') }] });
  assert.deepEqual([entry.state, entry.status, entry.conclusion, entry.reason],
    ['boarding_failed', 'completed', 'failure', 'BOARDING_CHECK_FAILED']);
  assert.equal(entry.title, '上车门红（仍在队）：affected-tests 未通过（failure）');
  assert.deepEqual(entry.json.runs, [{ workflow: BOARDING_WF, runId: RUN_ID, attempt: 1, url: RUN_URL_RED,
    failedJobs: [{ name: 'affected-tests', url: `https://github.com/${REPO}/runs/71` }] }]);
  assert.equal(entry.detailsUrl, RUN_URL_RED);
  assert.match(entry.summary, /\[affected-tests\]\(https:\/\/github\.com\/owner\/repo\/runs\/71\)/);
  assert.match(entry.json.next, /仍在队里，不用重新准入/);
});

test('T2 上一条 boarding_failed、本拍只在队没判门：不产出条目', () => {
  const out = plan({ queue: [{ ...A, position: 1 }], previous: { [`${A.pr}@${A.headSha}`]: { state: 'boarding_failed' } } });
  assert.deepEqual(out, []);
});

test('T3 上一条 boarding_failed：本拍“未完成”写 boarding_wait，lines 空写 queued', () => {
  const previous = { [`${A.pr}@${A.headSha}`]: { state: 'boarding_failed' } };
  const waiting = one({ queue: [{ ...A, position: 1 }], gates: [{ ...A, lines: ['affected-tests 未完成'], red: [] }], previous });
  assert.deepEqual([waiting.state, waiting.status, waiting.title], ['boarding_wait', 'queued', '等上车门：缺 affected-tests 未完成']);
  const passed = one({ queue: [{ ...A, position: 1 }], gates: [{ ...A, lines: [], red: [] }], previous });
  assert.deepEqual([passed.state, passed.status], ['queued', 'queued']);
});

test('T4 gitleaks 红 + affected-tests 未完成：boarding_failed，lines 两项，失败作业只有 gitleaks', () => {
  const entry = one({ queue: [{ ...A, position: 1 }], gates: [{ ...A, lines: ['gitleaks 未通过（failure）', 'affected-tests 未完成'],
    red: redOf('gitleaks', 'gitleaks', `https://github.com/${REPO}/runs/72`) }] });
  assert.deepEqual([entry.state, entry.status, entry.conclusion], ['boarding_failed', 'completed', 'failure']);
  assert.equal(entry.title, '上车门红（仍在队）：gitleaks 未通过（failure）、affected-tests 未完成');
  assert.deepEqual(entry.json.runs.flatMap(run => run.failedJobs.map(job => job.name)), ['gitleaks']);
  assert.deepEqual(entry.json.runs.map(run => [run.runId, run.attempt]), [[RUN_ID, 1]]);
});

// 任务 86ff3f0b（列车进度牌一眼看懂，D:/w/tmp/PLAN-86ff3f0b-train-card-20261226.md §2）。修前红：摘要首行是“**现在**：…”，没有时间行，
// 无运行时链接指向本拍运行。
const batchOf = (extra = {}) => ({ batchId: BATCH, members: [A], baseSha: BASE, testSha: S, state: 'waiting_checks', stagingState: 'settled',
  parentBatchId: null, requiredRuns: runs, requiredRunRecovery: [], ...extra });
const cleanup = (reason, extra = {}) => ({ events: [{ kind: 'cleanup', reason, batch: { batchId: BATCH, members: [A] }, blocked: A, files: [], ...extra }] });
const brought = (result, extra = {}) => cleanup('FRONT_NEEDS_MAIN_MERGE', { bringUp: { pr: A.pr, headSha: A.headSha, result, ...extra } });
const running = { [S]: { finished: false, green: false, failed: [], failures: [] } };
const CASES = [
  ['queued', { queue: [{ ...A, position: 3 }] }, '正在排队，第 3 位，等下一班车。不用动手。'],
  ['boarding_wait 检查没齐', { gates: [{ ...A, lines: ['trivy 缺失'] }] }, '在队里，上车前的检查还没齐，齐了自动上车。不用动手。'],
  ['boarding_wait 准入没过', { gates: [{ ...A, lines: ['whimwren-admission-verified 未通过'] }] },
    '在队里，但准入没通过，上不了车。要你动手：看下面的“下一步”。'],
  ['boarding_wait 认领快到期', { held: [{ ...A, hardDeadlineAt: '2026-12-03T05:00:00.000Z' }] },
    '在队里，但认领快到期，列车不会带它。要你动手：重新认领并授权，再重跑准入。'],
  ['boarding_failed', { gates: [{ ...A, lines: ['gitleaks 未通过（failure）'], red: redOf('gitleaks', 'gitleaks') }] },
    '上车前的检查红了，还留在队里。要你动手：修好后推新提交；与本 PR 无关的失败，重跑失败作业。'],
  ['in_batch 合成中', { batches: [batchOf({ testSha: null, state: 'forming', requiredRuns: [] })] }, '已上车，正在和同批 PR 合到一起。不用动手。'],
  ['in_batch 在跑', { batches: [batchOf()], evidence: running }, '已上车，正在跑合入前的测试。不用动手。'],
  ['in_batch 已绿', { batches: [batchOf()], evidence: { [S]: { finished: true, green: true, failed: [], failures: [] } } },
    '测试全过，马上合入 main。不用动手。'],
  ['retrying', { batches: [batchOf({ requiredRunRecovery: [{ runId: 1001, attempt: 2, state: 'sent' }] })], evidence: { [S]: redEvidence } },
    '这批测试没过，列车正在自动重跑一次。不用动手。'],
  ['bisecting', { batches: [batchOf({ parentBatchId: PARENT, testSha: null, state: 'forming', requiredRuns: [] })] },
    '这批测试没过，列车正在分两半找是哪个 PR 的问题。不用动手。'],
  ['unjudged', { batches: [batchOf()], evidence: { [S]: redEvidence } }, '测试跑完了，列车还没给结论，下一拍会接着判。不用动手。'],
  ['requeued', { events: [{ kind: 'cleanup', reason: 'TRAIN_CHECK_UNDETERMINED', batch: batchOf() }] }, '这批作废了，已自动回到队里等下一班。不用动手。'],
  ['landed', { events: [{ kind: 'landed', members: [A], mainSha: S }] }, '已合入 main。不用动手。'],
  ['released 测试红', cleanup('TRAIN_LANDING_CHECK_FAILED'), '已退出队列：测试确认没过。要你动手：修好后推新提交，会自动重新排队。'],
  ['released 连续无结论', cleanup('TRAIN_CHECK_UNDETERMINED_REPEATED'),
    '已退出队列：测试连续两次没跑出结果。要你动手：修好后推新提交，或重跑准入。'],
  ['released 冲突', cleanup('FRONT_NEEDS_MAIN_MERGE'), '已退出队列：和 main 或同批 PR 有冲突。要你动手：合入最新 main 后推新提交。'],
  ['released 已自动合好', brought('merged', { mergedHeadSha: h('d') }), '列车已自动合入最新 main，新提交会自动重新排队。不用动手。'],
  ['released 未确认', brought('unconfirmed'), '正在自动合入最新 main，但新提交还没确认。要你动手：新提交出现后，给它授权。'],
  ['released 自动合入没成', brought('refused', { reason: 'HTTP 422' }), '已退出队列：自动合入最新 main 没成功。要你动手：自己合入 main 后推新提交。'],
  ['released Owner 确认', cleanup('OWNER_REVIEW_REQUIRED'),
    '已退出队列：改到受保护的文件，还没有 Owner 确认。要你动手：请 Owner 点确认链接，再重跑准入。'],
];

test('摘要首行是通俗首句，逐字照规划 2.4 表；原有“现在”与“下一步”保留', () => {
  for (const [name, input, headline] of CASES) {
    const entry = one(input);
    assert.ok(entry, name);
    const lines = entry.summary.split('\n');
    assert.equal(lines[0], `**${headline}**`, name);
    assert.equal(lines[2], '', name);
    assert.equal(lines[3], `**现在**：${entry.title}`, name);
    assert.ok(entry.summary.endsWith(`**下一步**：${entry.json.next}`), name);
    assert.equal(entry.headline, headline, name);
  }
  assert.equal(statusModule.headlineOf({ state: 'released', reason: 'SOMETHING_ELSE' }), '已退出队列。要你动手：看下面的“下一步”。');
});

test('第二行是北京时间的最后更新：未完成的写 30 分钟卡住，已合入与已退队写最终结果，上车门红写转绿自动更新', () => {
  assert.equal(statusModule.TRAIN_STATUS_HEARTBEAT_MS, 600_000);
  assert.equal(statusModule.TRAIN_STATUS_STALE_MS, 1_800_000);
  for (const [name, input] of CASES) {
    const entry = one(input);
    const tail = ['landed', 'released'].includes(entry.state) ? '这是最终结果，不再定时更新。'
      : entry.state === 'boarding_failed' ? '检查转绿后会自动更新。' : '超过 30 分钟没更新就是卡住了。';
    assert.equal(entry.summary.split('\n')[1], `**最后更新**：2026-12-03 12:00（北京时间）。${tail}`, name);
  }
});

test('详情链接按状态取第一个成立的，同一输入隔拍不变', () => {
  const commit = `https://github.com/${REPO}/commit/${S}`;
  const wants = {
    queued: WORKFLOW_URL, 'boarding_wait 检查没齐': `${PR_URL}/checks`, 'boarding_wait 准入没过': `${PR_URL}/checks`,
    'boarding_wait 认领快到期': `${PR_URL}/checks`, boarding_failed: RUN_URL_RED, 'in_batch 合成中': WORKFLOW_URL,
    'in_batch 在跑': `https://github.com/${REPO}/actions/runs/1001/attempts/2`, requeued: WORKFLOW_URL, landed: commit,
    'released 测试红': `${PR_URL}/checks`, 'released 冲突': PR_URL, 'released 已自动合好': PR_URL, 'released Owner 确认': `${PR_URL}/checks`,
  };
  for (const [name, input] of CASES) {
    if (wants[name]) assert.equal(one(input).detailsUrl, wants[name], name);
    const later = trainStatusPlan({ repository: REPO, at: '2026-12-03T05:00:00.000Z', runUrl: `https://github.com/${REPO}/actions/runs/10`,
      ...input }).find(entry => entry.pr === A.pr);
    assert.equal(later.detailsUrl, one(input).detailsUrl, name);
  }
  const released = one({ events: [{ kind: 'cleanup', reason: 'TRAIN_LANDING_CHECK_FAILED', batch: batchOf() }] });
  assert.equal(released.detailsUrl, `https://github.com/${REPO}/actions/runs/1001/attempts/2`, '退队时带着运行');
});

test('sameTrainStatus：只有“最后更新”不同算相同；链接不同算不同', () => {
  const entry = one({ queue: [{ ...A, position: 1 }] });
  const later = trainStatusPlan({ repository: REPO, at: '2026-12-03T04:05:00.000Z', queue: [{ ...A, position: 1 }] })[0];
  assert.notEqual(later.summary, entry.summary);
  assert.equal(sameTrainStatus(asCurrent(entry), later), true);
  assert.equal(sameTrainStatus({ ...asCurrent(entry), detailsUrl: RUN_URL }, later), false);
});

test('心跳：未完成满 10 分钟才算陈旧，completed 永不；刷新只换时间，旧格式补时间行、其余逐字不变', () => {
  const at = minutes => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
  const entry = one({ queue: [{ ...A, position: 1 }] });
  assert.equal(statusModule.trainStatusStale(asCurrent(entry), at(9)), false);
  assert.equal(statusModule.trainStatusStale(asCurrent(entry), at(10)), true);
  assert.equal(statusModule.trainStatusStale({ ...asCurrent(entry), text: '{bad' }, at(60)), false);
  const landed = one({ events: [{ kind: 'landed', members: [A], mainSha: S }] });
  assert.equal(statusModule.trainStatusStale(asCurrent(landed), at(60)), false);

  const fresh = statusModule.refreshTrainStatus(asCurrent(entry), at(10));
  assert.deepEqual([fresh.status, fresh.conclusion, fresh.title, fresh.detailsUrl], [entry.status, null, entry.title, entry.detailsUrl]);
  assert.equal(fresh.summary, entry.summary.replace('12:00', '12:10'));
  assert.equal(fresh.text, entry.text.replace(AT, at(10)));

  const old = { ...asCurrent(entry), summary: '**现在**：旧标题\n- 缺项\n\n**下一步**：旧下一步', detailsUrl: RUN_URL };
  const refreshed = statusModule.refreshTrainStatus(old, at(10));
  assert.equal(refreshed.summary,
    '**现在**：旧标题\n**最后更新**：2026-12-03 12:10（北京时间）。超过 30 分钟没更新就是卡住了。\n- 缺项\n\n**下一步**：旧下一步');
  assert.equal(refreshed.detailsUrl, RUN_URL);
  assert.equal(statusModule.refreshTrainStatus(refreshed, at(20)).summary, refreshed.summary.replace('12:10', '12:20'));
});
