// 任务 889bc340（PLAN-cebb0699 方案 B）：hostedBeat 每一步之后把 {step, action, reason, batch, members} 追加写进 GITHUB_STEP_SUMMARY，
// “拍成功但没组批”（#1620 空等 15 分钟）能从摘要直接读到原因。写失败只跳过，不改拍的结论；没设 GITHUB_STEP_SUMMARY 不写。
// 修前：hostedBeat 不写摘要，第一条用例红；护栏两条修前修后都绿。
// 补缺口（#1652 合入后首拍 48724145928：check-run 的 output 为空，步骤摘要只有网页能看，经 API 读不到）：拍末经 log 输出恰好一条
// ::notice title=列车拍每步结论::，各步同一行 JSON 以 %0A 连接（工作流命令转义），check-run annotations 能读到。修前这两条红。
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as hostedEntry from './whimwren-train-hosted.mjs';
import { runTrain } from '../../work/actions-hosted-migration/independent-ci-v1/src/independent-control-checks-v2/train-maintenance.mjs';
import { TRAIN_PROTOCOL_VERSION } from '../../work/actions-hosted-migration/independent-ci-v1/src/merge-train-v2-contract.mjs';
import { openHostedTransport } from './whimwren-train-hosted.mjs';
import { REPO, REPOSITORY_ID, SOURCE, EXECUTOR, NOW, MEMBERS, boardingRun, world, trainJob, clock }
  from '../../work/actions-hosted-migration/independent-ci-v1/test/train-world.mjs';

// 有候选（队里一个成员）但上车门没过（gitleaks 红）：本拍不组批，停在 NO_FRONT。
async function waitingBeat(env, log = () => {}) {
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure' })];
  const rpc = async (name, input) => {
    if (input.action === 'ci_flaky_pending') return { status: 'ok', pending: [] };
    return w.server(input.command);
  };
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  return hostedEntry.hostedBeat({ transport, github: w.github, landing: w.landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
    clock, executorAppId: EXECUTOR, actions: w.flakyActions, rpc, repository: REPO, log, env });
}
// B4 批三 PR-α（双认）：hosted 列车按 name 触发的名单加三个新名（GitHub 允许列出暂不存在的工作流 name）。
// 修前红：HOSTED_TRAIN_TRIGGERS 只有旧名。
test('B4 批三双认：HOSTED_TRAIN_TRIGGERS 含 whimwren-boarding 与两条 whimwren-required-tests', () => {
  for (const name of ['whimwren-boarding', 'whimwren-required-tests', 'whimwren-required-tests-windows'])
    assert.ok(hostedEntry.HOSTED_TRAIN_TRIGGERS.includes(name), name);
  for (const name of ['whimwren-work-admission', 'whimwren-boarding', 'whimwren-required-tests', 'whimwren-required-tests-windows'])
    assert.ok(hostedEntry.HOSTED_TRAIN_TRIGGERS.includes(name), name);
});

const tmp = () => fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'beat-summary-'));

test('一拍 waiting（有候选没组批）：步骤摘要含该步的 step、action、reason、batch、members', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const file = path.join(tmp(), 'summary.md');
  const result = await waitingBeat({ GITHUB_STEP_SUMMARY: file });
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /"step":1/, text);
  for (const key of ['action', 'reason', 'batch', 'members']) assert.match(text, new RegExp(`"${key}"`), text);
  assert.match(text, new RegExp(JSON.stringify(result.stage10)), text);
  assert.equal(text.trim().split('\n').length, result.steps.length, '一步一行');
});

test('摘要文件不可写（路径是目录）：拍的结论不变，不抛', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const dir = tmp();
  const bad = await waitingBeat({ GITHUB_STEP_SUMMARY: dir });
  const none = await waitingBeat({});
  assert.deepEqual([bad.stage10, bad.stage8, bad.reason ?? null], [none.stage10, none.stage8, none.reason ?? null]);
});

test('没设 GITHUB_STEP_SUMMARY：不写任何文件', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const dir = tmp();
  await waitingBeat({});
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('一拍 waiting：拍末经 log 输出恰好一条每步结论 notice，含该步 reason，与摘要同一行 JSON', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const file = path.join(tmp(), 'summary.md');
  const lines = [];
  const result = await waitingBeat({ GITHUB_STEP_SUMMARY: file }, line => lines.push(String(line)));
  const prefix = '::notice title=列车拍每步结论::';
  const notices = lines.filter(line => line.startsWith(prefix));
  assert.equal(notices.length, 1, lines.join('\n'));
  assert.equal(lines.filter(line => line.startsWith('::notice')).length, 1, '只有一条 notice');
  const message = notices[0].slice(prefix.length);
  for (const step of result.steps) {
    assert.ok(message.includes(`"reason":${JSON.stringify(step.reason)}`), message);
    assert.ok(message.includes(`"stage10":${JSON.stringify(step.stage10)}`), message);
  }
  // 没组批的原因在 facts.wait（本场景 reason 为 null）：每步那一行带上它，摘要与 notice 同一行。
  // R2：上车门红（gitleaks）= QUEUE_GATE_RED，red 为该 PR；notice 里不再有 wouldDo。
  const last = JSON.parse(message.split('%0A').at(-1).replaceAll('%25', '%'));
  assert.equal(last.wait?.code, 'QUEUE_GATE_RED', message);
  assert.deepEqual(last.wait?.red, [MEMBERS[0].pr], message);
  assert.ok(!message.includes('wouldDo'), message);
  const summary = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => line.replace(/^- /, ''));
  assert.deepEqual(message.split('%0A').map(part => part.replaceAll('%25', '%')), summary, '与摘要同一行 JSON，一步一段');
});

test('notice 消息按工作流命令规则转义：% -> %25，回车 -> %0D，换行 -> %0A；没有步骤不输出', () => {
  assert.equal(typeof hostedEntry.beatNotice, 'function');
  assert.equal(hostedEntry.beatNotice([]), null);
  const line = hostedEntry.beatNotice(['{"step":1,"reason":"100% 等"}', 'a\r\nb%0Ac']);
  assert.equal(line, '::notice title=列车拍每步结论::{"step":1,"reason":"100%25 等"}%0Aa%0D%0Ab%250Ac');
  assert.ok(!line.includes('\n') && !line.includes('\r'), '一条命令就是一行');
});

// 独审返修问题 1：runner 把注解消息截到 4096 字符（actions/runner _maxIssueMessageLength），截掉的是尾部即最后一步。
// 转义前按未转义长度控在 4096 内：从最前面的步骤开始丢，用一行“前 N 步略（见步骤摘要）”代替，最后一步完整保留。
test('notice 超 4096：从最前面的步骤丢，首段是“前 N 步略”，最后一步完整，反转义后不超过 4096', () => {
  const held = Array.from({ length: 20 }, (_, i) => ({ pr: 1700 + i, headSha: String(i % 10).repeat(40),
    hardDeadlineAt: '2026-12-11T12:00:00.000Z' }));
  const lines = Array.from({ length: 8 }, (_, i) => JSON.stringify({ step: i + 1, action: ['work_pending'], reason: null,
    wouldDo: 'NO_FRONT', batch: null, members: [], stage10: 'TRAIN_FRONT_BATCH_RUNNING', stage8: null, held }));
  const prefix = '::notice title=列车拍每步结论::';
  const line = hostedEntry.beatNotice(lines);
  assert.ok(line.startsWith(prefix));
  const decode = text => text.replace(/%(25|0D|0A)/g, (_, code) => ({ 25: '%', '0D': '\r', '0A': '\n' })[code]);
  const escaped = line.slice(prefix.length);
  assert.ok(decode(escaped).length <= 4096, String(decode(escaped).length));
  const parts = escaped.split('%0A').map(decode);
  assert.equal(parts.at(-1), lines.at(-1), '最后一步完整');
  assert.match(parts[0], /^前 \d+ 步略（见步骤摘要）$/);
  const skipped = Number(parts[0].match(/\d+/)[0]);
  assert.deepEqual(parts.slice(1), lines.slice(skipped), '留下的各行与摘要逐行一致');
});

// 任务 889bc340（PLAN-889bc340-train-wait-reason）：每拍 notice 写真实等待原因 wait，而不是常量 wouldDo。
async function beatOf(w, { log = () => {}, rpcWrap = null, env = {} } = {}) {
  const rpc = async (name, input) => {
    if (input.action === 'ci_flaky_pending') return { status: 'ok', pending: [] };
    const reply = rpcWrap ? await rpcWrap(input.command) : undefined;
    return reply === undefined ? w.server(input.command) : reply;
  };
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  return hostedEntry.hostedBeat({ transport, github: w.github, landing: w.landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
    clock, executorAppId: EXECUTOR, actions: w.flakyActions, rpc, repository: REPO, log, env });
}
const lastStepLine = lines => {
  const prefix = '::notice title=列车拍每步结论::';
  const notice = lines.find(line => line.startsWith(prefix));
  assert.ok(notice, lines.join('\n'));
  return JSON.parse(notice.slice(prefix.length).split('%0A').at(-1).replaceAll('%25', '%'));
};

test('R1 队里一个成员、上车门 affected-tests 还在跑：notice 报 QUEUE_BOARDING 带该 PR，stage10 TRAIN_QUEUE_WAITING，无 wouldDo，拍不红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ 'affected-tests': 'pending' })];
  const lines = [];
  const result = await beatOf(w, { log: line => lines.push(String(line)) });
  const line = lastStepLine(lines);
  assert.equal(line.wait?.code, 'QUEUE_BOARDING', JSON.stringify(line));
  assert.deepEqual(line.wait.prs, [MEMBERS[0].pr]);
  assert.equal(line.stage10, 'TRAIN_QUEUE_WAITING');
  assert.equal(result.stage10, 'TRAIN_QUEUE_WAITING');
  assert.ok(!('wouldDo' in line), JSON.stringify(line));
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// 新让拍规则（PLAN-fad5fe9b-train-batching-20261213 §3，修订 18 第 4 条）：组批时 holding（在跑的非红上车门）里有已跑 ≥3 分钟的，
// 且已就绪成员里最早的就绪时刻（该成员上车门各检查 completed_at 的最大值）距今不足 5 分钟，则本拍不组批（QUEUE_BOARDING）；
// 就绪满 5 分钟（防卡死）、门开跑不足 3 分钟（白等）、或成员已红（红的不等），都照旧组批。
// H2 按新语义改写（有意的变更）；H5–H9 修前红：现行代码在 H5（已跑 7 分钟、就绪 1 分钟）照常组批、H6（就绪恰 5 分钟）照旧让拍、
// H7（开跑 1 分钟不足 3 分钟下限）照旧让拍、H9（02:45:36 那一拍）照常组批。
const holdRun = (w, pr, verdicts, startedMinutesAgo, at = NOW) => {
  const member = MEMBERS.find(m => m.pr === pr);
  w.boarding.get(member.headSha).runs = [boardingRun(verdicts)];
  if (startedMinutesAgo !== null)
    w.boarding.get(member.headSha).runs[0].jobs.find(j => j.name === 'affected-tests').startedAt =
      new Date(at - startedMinutesAgo * 60_000).toISOString();
};
// 该成员“最早就绪者”的就绪时刻：它的上车门各检查 completed_at 的最大值（hostedBoardMember 的 ready 分支带出）。
// 就绪时刻经 readChecks 从 boarding.get(headSha).checks 读回（轻检查作业本身不带 completed_at）。
const holdReady = (w, pr, minutesAgo, at = NOW) => {
  const member = MEMBERS.find(m => m.pr === pr);
  const stamp = new Date(at - minutesAgo * 60_000).toISOString();
  const entry = w.boarding.get(member.headSha);
  for (const name of ['gitleaks', 'trivy', 'contract-placement'])
    entry.checks.push({ id: 4_000 + entry.checks.length + 1, name, head_sha: member.headSha,
      app: { id: 15368 }, status: 'completed', conclusion: 'success', completed_at: stamp });
};

test('H1 41 轻检查在跑且开跑 4 分钟前（≥3 分钟下限）、42 刚就绪（1 分钟前）：本拍让拍不组批，QUEUE_BOARDING 带 41，TRAIN_QUEUE_WAITING，拍不红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  holdRun(w, MEMBERS[0].pr, { 'affected-tests': 'pending' }, 4);
  holdReady(w, MEMBERS[1].pr, 1);
  const lines = [];
  const result = await beatOf(w, { log: line => lines.push(String(line)) });
  assert.ok(!w.batch?.batchId, `本拍不应组批：${JSON.stringify(w.effects.batches)}`);
  const line = lastStepLine(lines);
  assert.equal(line.wait?.code, 'QUEUE_BOARDING', JSON.stringify(line));
  assert.deepEqual(line.wait.prs, [MEMBERS[0].pr]);
  assert.equal(result.stage10, 'TRAIN_QUEUE_WAITING');
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

test('H2 41 在跑（已跑 ≥3 分钟）但 42 的最早就绪者已就绪 ≥5 分钟：不再等，照旧组批 [42]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const ready of [5, 6]) {
    const w = world({ app: EXECUTOR });
    holdRun(w, MEMBERS[0].pr, { 'affected-tests': 'pending' }, 7);
    holdReady(w, MEMBERS[1].pr, ready);
    const result = await beatOf(w);
    assert.ok(w.batch?.batchId, `就绪已 ${ready} 分钟应照旧组批：${JSON.stringify(w.effects.batches)}`);
    assert.deepEqual(w.batch.members.map(m => m.pr), [MEMBERS[1].pr]);
    assert.equal(hostedEntry.hostedTickFailure(result), null);
  }
});

test('H3 41 在跑但作业没有 startedAt：没有开跑时刻就不让，照旧组批 [42]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  holdRun(w, MEMBERS[0].pr, { 'affected-tests': 'pending' }, null);
  const result = await beatOf(w);
  assert.ok(w.batch?.batchId);
  assert.deepEqual(w.batch.members.map(m => m.pr), [MEMBERS[1].pr]);
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

test('H4 41 已红（gitleaks 红、affected-tests 在跑带 7 分钟前 startedAt）：红的不等，照旧组批 [42]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  holdRun(w, MEMBERS[0].pr, { gitleaks: 'failure', 'affected-tests': 'pending' }, 7);
  holdReady(w, MEMBERS[1].pr, 1);
  const result = await beatOf(w);
  assert.ok(w.batch?.batchId);
  assert.deepEqual(w.batch.members.map(m => m.pr), [MEMBERS[1].pr]);
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// H5（#1708/#1709 的真实形态）：41 的 affected-tests 已跑 7 分钟仍在跑，而 41 上车门其余检查 1 分钟前就已全绿（最早就绪者就绪
// 不足 5 分钟）。新规则让拍；现行代码（只按开跑 ≥6 分钟让拍）会照常只载 42 组批——修前红。
test('H5 41 门已跑 7 分钟、42 最早就绪者 1 分钟前就绪：本拍让拍不组批，QUEUE_BOARDING 带 41，拍不红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  holdRun(w, MEMBERS[0].pr, { 'affected-tests': 'pending' }, 7);
  holdReady(w, MEMBERS[1].pr, 1);
  const lines = [];
  const result = await beatOf(w, { log: line => lines.push(String(line)) });
  assert.ok(!w.batch?.batchId, `本拍不应组批：${JSON.stringify(w.effects.batches)}`);
  const line = lastStepLine(lines);
  assert.equal(line.wait?.code, 'QUEUE_BOARDING', JSON.stringify(line));
  assert.deepEqual(line.wait.prs, [MEMBERS[0].pr]);
  assert.equal(result.stage10, 'TRAIN_QUEUE_WAITING');
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// H6：41 的门已跑 4 分钟（≥3 分钟下限、<旧规则 M=6），42 依据的最早就绪检查恰 5 分钟前完成（含等，满 5 分钟不再等）。
// 现行代码因 41 开跑不足 6 分钟让拍，修前红；新规则下最早就绪者已满 5 分钟，防卡死照旧组批。
test('H6 41 门已跑 4 分钟、42 最早就绪者就绪恰 5 分钟：防卡死照旧组批 [42]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  holdRun(w, MEMBERS[0].pr, { 'affected-tests': 'pending' }, 4);
  holdReady(w, MEMBERS[1].pr, 5);
  const result = await beatOf(w);
  assert.ok(w.batch?.batchId, `就绪满 5 分钟应照旧组批：${JSON.stringify(w.effects.batches)}`);
  assert.deepEqual(w.batch.members.map(m => m.pr), [MEMBERS[1].pr]);
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// H7：41 的门刚开跑 1 分钟，不足已跑 3 分钟下限（刚开跑的门离结束还远，等它是白等）——照旧组批。
// 现行代码（M=6）让拍，修前红。
test('H7 41 的 affected-tests 刚开跑 1 分钟（不足已跑 3 分钟下限）：不让拍，照旧组批 [42]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  holdRun(w, MEMBERS[0].pr, { 'affected-tests': 'pending' }, 1);
  holdReady(w, MEMBERS[1].pr, 1);
  const result = await beatOf(w);
  assert.ok(w.batch?.batchId);
  assert.deepEqual(w.batch.members.map(m => m.pr), [MEMBERS[1].pr]);
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// H8：41 已红（gitleaks 红），红的不等，照旧组批（现行代码同样组批，护栏语义不变）。
test('H8 41 已红（gitleaks 红、affected-tests 在跑 7 分钟前开跑）：红的不等，照旧组批 [42]', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  holdRun(w, MEMBERS[0].pr, { gitleaks: 'failure', 'affected-tests': 'pending' }, 7);
  holdReady(w, MEMBERS[1].pr, 1);
  const result = await beatOf(w);
  assert.ok(w.batch?.batchId);
  assert.deepEqual(w.batch.members.map(m => m.pr), [MEMBERS[1].pr]);
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// H9（重放 12-12 #1704/#1705，2 分钟一拍）：#1705 的门 02:38:51 开跑、02:47:51 完成；#1704 最早就绪者 02:43:32。
// 02:45:36 那一拍：41（#1705）的门已跑 6 分 45 秒（≥3 分钟），42（#1704）最早就绪者就绪 2 分 04 秒（不足 5 分钟）——
// 让拍（现行代码照常组批，修前红）。02:47:51 之后那一拍：门已跑完（不在跑），42 就绪已 4 分 19 秒但已无在跑门——
// 组批 [1704, 1705]。
const TICK_BASE = Date.parse('2026-12-11T18:41:00.000Z'); // 本地 12-12 02:41 起（世界时钟即时钟，模拟整场用北京时间）。
test('H9 重放 #1704/#1705：02:45:36 那一拍让拍，02:47:51 之后那一拍组批 [1704, 1705]', async t => {
  const at45 = TICK_BASE + 4 * 60_000 + 36_000; // 02:45:36
  const after = TICK_BASE + 9 * 60_000; // 02:50:00
  // 第一拍：41（#1705）门在跑（02:38:51 开跑），41 其余检查 02:43:32 全绿完（最早就绪者）。
  {
    t.mock.timers.enable({ apis: ['Date'], now: at45 });
    const w = world({ app: EXECUTOR });
    holdRun(w, MEMBERS[0].pr, { 'affected-tests': 'pending' }, 6.75, at45); // 02:45:36 - 02:38:51 = 6 分 45 秒
    holdReady(w, MEMBERS[1].pr, 2 + 4 / 60, at45); // 02:45:36 - 02:43:32 = 2 分 04 秒
    const result = await beatOf(w);
    assert.ok(!w.batch?.batchId, `02:45:36 那一拍应让拍：${JSON.stringify(w.effects.batches)}`);
    assert.equal(result.facts.wait?.code, 'QUEUE_BOARDING', JSON.stringify(result.facts.wait));
    assert.equal(hostedEntry.hostedTickFailure(result), null);
  // 第二拍：门已跑完（全绿），5 分多前就绪的 41 照旧入批。
    t.mock.timers.setTime(after);
    w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun()]; // affected-tests 已完成
    const next = await beatOf(w);
    assert.ok(w.batch?.batchId, `02:47:51 之后应组批：${JSON.stringify(w.effects.batches)}`);
    assert.deepEqual(w.batch.members.map(m => m.pr), [MEMBERS[0].pr, MEMBERS[1].pr]);
    assert.equal(hostedEntry.hostedTickFailure(next), null);
  }
});

test('R3 两个成员上车门都绿，第一拍组批推暂存，第二拍 S 的检查还在跑：ACTIVE_BATCH，那一行的 batch 与 members 是真的', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  await beatOf(w);
  const batchId = w.batch.batchId;
  assert.ok(batchId);
  const lines = [];
  const result = await beatOf(w, { log: line => lines.push(String(line)) });
  const line = lastStepLine(lines);
  assert.equal(result.stage10, 'TRAIN_FRONT_BATCH_RUNNING');
  assert.equal(line.wait?.code, 'ACTIVE_BATCH', JSON.stringify(line));
  assert.equal(line.batch, batchId);
  assert.deepEqual(line.members, MEMBERS.slice(0, 2).map(m => m.pr));
});

test('R4 hostedTickFailure：TRAIN_QUEUE_WAITING 且 stage8 为空是在等，不判红', () => {
  assert.equal(hostedEntry.hostedTickFailure({ stage10: 'TRAIN_QUEUE_WAITING', stage8: null }), null);
});

// 返修 1（889bc340 审查）：A 被上车门跳过（门红），B 未就绪（PR 的 base.sha 不是合法提交，eligibleBindingPull 不过）。
// 报码仍按被跳过的成员报 QUEUE_GATE_RED，但 wait.notReady 带 B 的号，读的人不会以为队里只剩门红的成员。
// 修前红：wait 里没有 notReady（B 和它真正的等待原因被漏报）。
test('返修 1 A 门红 B 未就绪：QUEUE_GATE_RED 带被跳过 PR，wait.notReady 带未就绪 PR，拍不红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, memberBaseSha: 'not-a-sha' });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure' })];
  const lines = [];
  const result = await beatOf(w, { log: line => lines.push(String(line)) });
  const line = lastStepLine(lines);
  assert.equal(line.wait?.code, 'QUEUE_GATE_RED', JSON.stringify(line));
  assert.deepEqual(line.wait.prs, [MEMBERS[0].pr]);
  assert.deepEqual(line.wait.red, [MEMBERS[0].pr]);
  assert.equal(result.facts.wait?.notReady, MEMBERS[1].pr, JSON.stringify(result.facts.wait));
  assert.equal(result.stage10, 'TRAIN_QUEUE_WAITING');
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// 返修 2（889bc340 审查）：成员被退回（mergeable false -> FRONT_NEEDS_MAIN_MERGE），wait 带该 PR 号和退回原因（固定码）。
// 修前红：wait 只有 code 和 prs，没有 reason。notice 一行仍只有固定码，不带自由文本。
test('返修 2 成员被退回（mergeable false）：QUEUE_RETURNED 带 PR 号与固定码原因', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [a] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a] });
  const read = w.github.readPullRequest;
  w.github.readPullRequest = async pr => ({ ...await read(pr), ...(pr === a.pr ? { mergeable: false } : {}) });
  const lines = [];
  const result = await beatOf(w, { log: line => lines.push(String(line)) });
  const line = lastStepLine(lines);
  assert.equal(line.wait?.code, 'QUEUE_RETURNED', JSON.stringify(line));
  assert.deepEqual(line.wait.prs, [a.pr]);
  assert.equal(result.facts.wait?.reason, 'FRONT_NEEDS_MAIN_MERGE', JSON.stringify(result.facts.wait));
  assert.ok(w.effects.returned.includes(a.pr), JSON.stringify(w.effects));
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// 护栏（修前修后都绿）：组批被拒且不是 ci_head_lease_held，这一拍照旧红；队空且无事可做照旧 NO_FRONT。
test('护栏：batch_reserve 被拒（非 ci_head_lease_held）这一拍照旧判红', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR });
  const result = await beatOf(w, { rpcWrap: async command => command.action === 'batch_reserve'
    ? { status: 'rejected', error_code: 'ci_work_lease_stale', reason: 'ci_work_lease_stale' } : undefined });
  assert.match(String(hostedEntry.hostedTickFailure(result)), /TRAIN_BATCH_RESERVE_REJECTED:ci_work_lease_stale/);
});

test('护栏：队空且无事可做仍是 NO_FRONT', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [] });
  const result = await beatOf(w);
  assert.equal(result.stage10, 'NO_FRONT');
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// C11（任务 8cc0bb57，PLAN-8cc0bb57-c11-20261212）：成员在 waiting_checks 期间被撤回准入（work_claim_head_authorizations_v1.revoked_at）。
// 服务端对这批除豁免命令（batch_acquire、batch_release、batch_cleanup 等）外一律答 ci_work_lease_stale，批清理放行；
// 成团前的队列视图则把被撤回的成员滤掉。期望：这一拍自己发 batch_cleanup 清批、不判红，下一拍剩下的成员重新成团。
// 修前红：不发 cleanup，landing_prepare 被拒这一拍 hostedTickFailure 是 BLOCKED:LEASE_STALE，下一拍批仍占着、不重组。
test('C11 waiting_checks 里一个成员被撤回准入：S 全绿后落地被拒 ci_work_lease_stale，这一拍清批不判红，下一拍剩下的成员重新成团', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [revoked, kept] = MEMBERS;
  const w = world({ app: EXECUTOR });
  await beatOf(w);
  const firstBatch = w.batch.batchId;
  assert.ok(firstBatch);
  assert.deepEqual(w.batch.members.map(m => m.pr), [revoked.pr, kept.pr]);
  w.finish(w.refs.staging, 'green');
  // 服务端：被撤回的成员除豁免命令外一律 ci_work_lease_stale；队列视图（成团前）把被撤回的成员滤掉。
  const exempt = ['batch_acquire', 'landing_reconcile', 'landing_invalidate', 'batch_release', 'batch_cleanup', 'staging_publish'];
  // 服务端按批成员判：只拒携带 firstBatch batchId 的非豁免命令，或 members 含被撤回成员的非豁免命令；
  // 清批后同拍给剩下成员重新成团的 batch_reserve 不能被拒（否则拍内永远重组不了，护栏之外的判红只是测试自己造的）。
  const rpcWrap = async command => {
    if (command.action === 'work_pending') {
      const reply = await w.server(command);
      // 服务端的队列视图（20261202120000_train_hosted_queue_v1.sql）里被撤回准入的成员根本不入视图，剩下的在视图内连续编号；
      // 把原名次挖空（首位 position=2）会被客户端当成 POSITION_GAP（train-maintenance.mjs:424 要求首位 position===1），
      // 那是替身造出来的假等待，不是产品行为。
      const queue = reply.queue.filter(m => m.pr !== revoked.pr).map((m, i) => ({ ...m, position: i + 1 }));
      return { ...reply, queue };
    }
    const batchCommand = /^(batch_|staging_|landing_|required_run)/.test(command.action) && !exempt.includes(command.action)
      && command.action !== 'batch_read';
    const carriesRevoked = batchCommand
      && (command.batchId === firstBatch || command.members?.some(m => m.pr === revoked.pr) === true);
    if (carriesRevoked) return { status: 'rejected', error_code: 'ci_work_lease_stale', reason: 'ci_work_lease_stale' };
  };
  const cleanupsBefore = w.effects.cleanups.length;
  const stale = await beatOf(w, { rpcWrap });
  assert.equal(w.effects.cleanups.length, cleanupsBefore + 1, `本拍应发一次 batch_cleanup：${JSON.stringify(w.effects.cleanups)} ${JSON.stringify(stale)}`);
  assert.ok(!['FRONT_NEEDS_MAIN_MERGE', 'OWNER_REVIEW_REQUIRED'].includes(w.effects.cleanups.at(-1)[0]), JSON.stringify(w.effects.cleanups));
  assert.equal(hostedEntry.hostedTickFailure(stale), null, String(hostedEntry.hostedTickFailure(stale)));
  assert.deepEqual(w.effects.main, [], 'main 不动');
  const next = await beatOf(w, { rpcWrap });
  assert.deepEqual(w.effects.batches.at(-1), [kept.pr], `下一拍剩下的成员重新成团：${JSON.stringify(w.effects.batches)}`);
  assert.notEqual(w.batch?.batchId, firstBatch);
  assert.equal(hostedEntry.hostedTickFailure(next), null, String(hostedEntry.hostedTickFailure(next)));
  assert.deepEqual(w.effects.main, [], 'main 不动');
});

// 任务 5fb01d08（PLAN-5fb01d08-queue-page-20261213）：拍末报告带 members:[{pr,state,title}]，取自 trainStatusPlan 同一产物（也就是写到 PR 上
// whimwren-train-status 检查里的那条 title），页面“待上车”一行一行读它，不另算。修前 beatReport 没有 members，三例红。
const statusReader = { profiles: () => ({}), visibility: async () => 'private', runners: async () => ({ runners: null, reason: 'runners_unread' }) };
const reportOf = result => hostedEntry.beatReport({ env: {}, fetchImpl: null, actions: null, repository: REPO, repositoryId: REPOSITORY_ID,
  appId: EXECUTOR, key: null, installationId: 1, clock, fleet: [], result, error: null, reader: statusReader });
async function statusBeat(w) {
  const rpc = async (name, input) => (input.action === 'ci_flaky_pending' ? { status: 'ok', pending: [] } : w.server(input.command));
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  return hostedEntry.hostedBeat({ transport, github: w.github, landing: w.landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
    clock, executorAppId: EXECUTOR, actions: w.flakyActions, rpc, repository: REPO, log: () => {}, env: {}, status: w.statusPort });
}

test('beatReport 带 members：每个成员 {pr,state,title}，来自本拍写到 PR 检查里的同一条计划产物', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure', trivy: 'failure' })];
  const result = await statusBeat(w);
  const written = w.statusOf(MEMBERS[0].pr, MEMBERS[0].headSha);
  assert.ok(written, '本拍把状态写到了 PR 检查上');
  const report = await reportOf(result);
  assert.deepEqual(report.members, [{ pr: MEMBERS[0].pr, state: written.json.state, title: written.output.title }], JSON.stringify(report.members));
  assert.match(report.members[0].title, /gitleaks 未通过/);
  assert.match(report.members[0].title, /trivy 未通过/);
});

test('对账读不出服务端状态（整拍失败）或拍没有对账：members 为 null，不是空数组', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  const noStatus = await waitingBeat({});
  assert.equal((await reportOf(noStatus)).members, null, '没有对账端口：没读，不报');
  const rpc = async (name, input) => (input.action === 'ci_flaky_pending' ? { status: 'ok', pending: [] }
    : input.command?.action === 'work_pending' ? { status: 'rejected', error_code: 'x' } : w.server(input.command));
  const failures = await hostedEntry.reconcileTrainStatus({ transport: { command: async fields => rpc('x', { command: fields }) },
    github: w.github, status: w.statusPort, repository: REPO, clock });
  assert.equal(failures.members, null);
  assert.equal(failures.failures.length, 1);
});

test('reconcileTrainStatus：在队、本拍没判门、上一条是 boarding_wait 的成员计划不改写，members 仍报它检查上现有的那条 title', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const head = 'a'.repeat(40);
  const existing = { status: 'queued', conclusion: null, title: '等上车门：缺 contract-placement、affected-tests', summary: 's',
    text: JSON.stringify({ v: 1, pr: 1684, head, state: 'boarding_wait', reason: null }), detailsUrl: null };
  const writes = [];
  const out = await hostedEntry.reconcileTrainStatus({
    transport: { command: async () => ({ status: 'ok', queue: [{ pr: 1684, headSha: head, position: 1 }], active_batch_ids: [] }) },
    github: {}, status: { readTrainStatus: async () => existing, upsertTrainStatus: async row => writes.push(row) },
    repository: REPO, clock });
  assert.deepEqual(writes, [], '计划没有改写它');
  assert.deepEqual(out.failures, []);
  assert.deepEqual(out.members, [{ pr: 1684, state: 'boarding_wait', title: existing.title }]);
});

// 任务 5a93b325：服务端辅助统计没取到（settled 为 null）时，这一拍记一条 train_settled_unread，成员照常报、结论不变；
// 真的没有（[]）不记。修前：null 与 [] 一样被当空，无记录。
for (const [settled, expected, label] of [[null, [{ pr: null, reason: 'train_settled_unread' }], '没取到（null）'], [[], [], '真的没有（[]）']]) {
  test(`reconcileTrainStatus：settled 为 ${label} 时 failures ${expected.length ? '恰一条 train_settled_unread' : '为空'}，members 照常`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const head = 'b'.repeat(40);
    const existing = { status: 'queued', conclusion: null, title: '等上车门：缺 contract-placement、affected-tests', summary: 's',
      text: JSON.stringify({ v: 1, pr: 1684, head, state: 'boarding_wait', reason: null }), detailsUrl: null };
    const writes = [];
    const out = await hostedEntry.reconcileTrainStatus({
      transport: { command: async () => ({ status: 'ok', queue: [{ pr: 1684, headSha: head, position: 1 }], active_batch_ids: [], settled }) },
      github: {}, status: { readTrainStatus: async () => existing, upsertTrainStatus: async row => writes.push(row) },
      repository: REPO, clock });
    assert.deepEqual(writes, [], '计划没有改写它');
    assert.deepEqual(out.failures, expected, JSON.stringify(out.failures));
    assert.deepEqual(out.members, [{ pr: 1684, state: 'boarding_wait', title: existing.title }]);
  });
}

// 任务 15ffb256：列车 tick 调 hosted_train_command 碰到 500/57014 只发一次就判红。role_probe、work_pending 瞬时错误重放，其余只发一次。
// 修前：hostedRpcPort、HOSTED_REPLAYABLE 都不存在，T1–T6 全红。
const rpcEnv = { WHIMWREN_SUPABASE_URL: 'https://x.example', WHIMWREN_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test', WHIMWREN_CONTEXT_READ_TOKEN: 't' };
const reply = (status, body) => ({ status, text: async () => JSON.stringify(body), headers: new Headers() });
const portOf = replies => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body).p_input); return replies[Math.min(calls.length - 1, replies.length - 1)](calls); };
  const rpc = hostedEntry.hostedRpcPort({ fetchImpl, env: rpcEnv, workspace: null, sleep: async () => {}, log: () => {} });
  return { rpc, calls };
};
const cmd = action => ({ action: 'hosted_train_command', command: { action } });
const err500 = () => reply(500, { code: '57014', message: 'canceling statement due to statement timeout' });

for (const [n, action] of [['T1', 'work_pending'], ['T2', 'role_probe']]) {
  test(`${n} ${action} 先回 500 再回 200：返回 200 的 body，fetch 恰好 2 次`, async () => {
    const { rpc, calls } = portOf([err500, () => reply(200, { status: 'ok', n: 1 })]);
    assert.deepEqual(await rpc('ci_hosted_train_v1', cmd(action)), { status: 'ok', n: 1 });
    assert.equal(calls.length, 2);
  });
}

test('T3 work_pending 连续 3 次 500：fetch 恰好 3 次，抛 hosted_train_rpc_500', async () => {
  const { rpc, calls } = portOf([err500]);
  await assert.rejects(rpc('ci_hosted_train_v1', cmd('work_pending')), { code: 'hosted_train_rpc_500' });
  assert.equal(calls.length, 3);
});

test('T4 护栏：写命令回 500 只发 1 次，仍抛错', async () => {
  for (const action of ['batch_seal', 'batch_reserve', 'staging_send', 'staging_publish', 'landing_send', 'landing_prepare',
    'claim_adopt', 'beat_report', 'merge_slot_return', 'work_release']) {
    const { rpc, calls } = portOf([err500]);
    await assert.rejects(rpc('ci_hosted_train_v1', cmd(action)), { code: 'hosted_train_rpc_500' }, action);
    assert.equal(calls.length, 1, action);
  }
});

test('T5 HOSTED_REPLAYABLE 恰好是 role_probe、work_pending', () => {
  assert.deepEqual([...hostedEntry.HOSTED_REPLAYABLE], ['role_probe', 'work_pending']);
});

test('T5b 重放停顿基数读 WHIMWREN_RPC_RETRY_BASE_MS', async () => {
  const pausesWith = async (extra) => {
    const slept = [];
    let calls = 0;
    const fetchImpl = async () => (++calls === 1 ? err500() : reply(200, { status: 'ok' }));
    const rpc = hostedEntry.hostedRpcPort({ fetchImpl, env: { ...rpcEnv, ...extra }, workspace: null,
      sleep: async (ms) => { slept.push(ms); }, log: () => {} });
    await rpc('ci_hosted_train_v1', cmd('work_pending'));
    return slept;
  };
  const unset = await pausesWith({});
  assert.ok(unset.length === 1 && unset[0] > 0, JSON.stringify(unset));
  assert.deepEqual(await pausesWith({ WHIMWREN_RPC_RETRY_BASE_MS: '0' }), [0]);
});

test('T6 拍级：首个 work_pending 失败一次后恢复，这一拍正常结论，hostedTickFailure 为 null', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ 'affected-tests': 'pending' })];
  let failed = false, pendingCalls = 0;
  const fetchImpl = async (url, init) => {
    const input = JSON.parse(init.body).p_input;
    if (input.action === 'ci_flaky_pending') return reply(200, { status: 'ok', pending: [] });
    if (input.command.action === 'work_pending') { pendingCalls += 1; if (!failed) { failed = true; return err500(); } }
    return reply(200, await w.server(input.command));
  };
  const rpc = hostedEntry.hostedRpcPort({ fetchImpl, env: rpcEnv, workspace: null, sleep: async () => {}, log: () => {} });
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  const result = await hostedEntry.hostedBeat({ transport, github: w.github, landing: w.landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
    clock, executorAppId: EXECUTOR, actions: w.flakyActions, rpc, repository: REPO, log: () => {}, env: {} });
  assert.ok(failed && pendingCalls >= 2);
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

// 托管列车确认 S 运行时按 github.mjs 的 HOSTED_TRAIN_ACTOR_LOGINS 认 App 5164952 的登录名，不另写死一份。
test('App 登录名：托管入口把 HOSTED_TRAIN_ACTOR_LOGINS 交给列车端口，不写死单个登录名', () => {
  const source = fs.readFileSync(new URL('./whimwren-train-hosted.mjs', import.meta.url), 'utf8');
  assert.match(source, /trainActorLogin: HOSTED_TRAIN_ACTOR_LOGINS \}\);/);
  assert.doesNotMatch(source, /trainActorLogin: '[^']*'/);
});

// 任务 54bf0ccd：单个 PR 读不出改动清单（PR 1923：pr_files_page_limit），只跳过它、留在队里并写明原因，后面的照常上车。
// 修前红：组批循环遇到它就停，整队不组批，错误码丢掉。
const unreadablePaths = (w, ...prs) => {
  const read = w.github.readChangedPaths;
  w.github.readChangedPaths = async job => {
    if (prs.includes(job.pr)) throw Object.assign(new Error('pr_files_page_limit'), { code: 'pr_files_page_limit' });
    return read(job);
  };
};

test('队首读改动清单抛 pr_files_page_limit：第二名照常进批，队首留在队里', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [front, second] = MEMBERS;
  const w = world({ app: EXECUTOR });
  unreadablePaths(w, front.pr);
  const result = await beatOf(w);
  assert.deepEqual(w.effects.batches, [[second.pr]], JSON.stringify(result.facts.wait));
  assert.deepEqual(w.effects.returned, []);
  assert.ok(w.queued.some(m => m.pr === front.pr));
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

test('全队读不出：wait.reason = PR_FILES_PAGE_LIMIT，成员不退回，拍末 notice 带该码', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const prs = MEMBERS.map(m => m.pr);
  const w = world({ app: EXECUTOR });
  unreadablePaths(w, ...prs);
  const lines = [];
  const result = await beatOf(w, { log: line => lines.push(String(line)) });
  assert.equal(result.facts.wait?.code, 'QUEUE_NOT_READY', JSON.stringify(result.facts.wait));
  assert.equal(result.facts.wait.reason, 'PR_FILES_PAGE_LIMIT', JSON.stringify(result.facts.wait));
  assert.deepEqual(result.facts.wait.prs, prs);
  assert.equal(lastStepLine(lines).wait?.reason, 'PR_FILES_PAGE_LIMIT', lines.join('\n'));
  assert.deepEqual(w.effects.batches, []);
  assert.deepEqual(w.effects.returned, []);
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

test('被跳过的队首：它的列车状态检查写出错误码', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const [front] = MEMBERS;
  const w = world({ app: EXECUTOR });
  unreadablePaths(w, front.pr);
  await statusBeat(w);
  const written = w.statusOf(front.pr, front.headSha);
  assert.ok(written, '本拍应给队首写状态检查');
  assert.match(written.output.title, /成员改动清单读不全（PR_FILES_PAGE_LIMIT）/, JSON.stringify(written));
});

// The boarding gate reads the head's admission check under its exact name; another check's name never stands in.
// The train also wakes on the admission workflow.
test('上车门的准入检查只认 whimwren-admission-verified；触发名单含 whimwren-work-admission', () => {
  const sha = 'a'.repeat(40), pull = { head: { sha }, state: 'open', draft: false };
  const admission = (id, name, conclusion = 'success') => ({ id, name, app: { id: 77 }, head_sha: sha, status: 'completed', conclusion });
  const verdict = checks => hostedEntry.boardingVerdict({ boarding: [], runs: {}, checks, pull, executorAppId: 77 });
  assert.deepEqual(verdict([admission(1, 'whimwren-admission-verified')]), { lines: [], failed: false, red: [] });
  assert.equal(verdict([admission(1, 'whimwren-admission-verified'), admission(2, 'whimwren-admission-verified', 'failure')]).failed, true);
  assert.match(verdict([admission(1, 'whimwren-merge-slot')]).lines[0], /缺失/);
  assert.match(verdict([admission(1, 'other-admission-verified')]).lines[0], /缺失/);
  assert.ok(hostedEntry.HOSTED_TRAIN_TRIGGERS.includes('whimwren-work-admission'));
});

// 任务 12758e2a（ComponentVersioning v0.5 §2）：撞车退回时另派一次只记录的试算；退回本身不变。
async function mechanicalBeat({ mechanical, titles = [] }) {
  const [a] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a] });
  const read = w.github.readPullRequest;
  w.github.readPullRequest = async pr => ({ ...await read(pr), ...(pr === a.pr ? { mergeable: false } : {}) });
  const posts = [], lines = [];
  const actions = {
    ...w.flakyActions,
    async getJson(route) {
      if (route.startsWith('/actions/workflows/whimwren-train-mechanical.yml/runs'))
        return { workflow_runs: titles.map(display_title => ({ display_title })) };
      return w.flakyActions.getJson(route);
    },
    async post(route, body) { posts.push({ route, body }); return { status: 204 }; },
  };
  const rpc = async (name, input) => (input.action === 'ci_flaky_pending' ? { status: 'ok', pending: [] } : w.server(input.command));
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  await hostedEntry.hostedBeat({ transport, github: w.github, landing: w.landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
    clock, executorAppId: EXECUTOR, actions, rpc, repository: REPO, log: line => lines.push(String(line)), env: {}, mechanical });
  return { w, a, lines, dispatches: posts.filter(p => p.route.endsWith('/dispatches')) };
}

test('撞车退回（log 档）：照旧退回，另派一次试算，输入是该 PR、它的 head 和当时的 base', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { w, a, lines, dispatches } = await mechanicalBeat({ mechanical: { mode: 'log', maxAttemptsPerPr: 3 } });
  assert.ok(w.effects.returned.includes(a.pr), JSON.stringify(w.effects));
  assert.equal(dispatches.length, 1, lines.join('\n'));
  assert.equal(dispatches[0].body.ref, 'main');
  const { inputs } = dispatches[0].body;
  assert.deepEqual([inputs.pr, inputs.head, inputs.previous], [String(a.pr), a.headSha, inputs.main]);
  assert.match(inputs.main, /^[0-9a-f]{40}$/);
  assert.equal(inputs.trigger, 'conflict');
});

test('撞车退回：开关关、没配置、次数到上限都不派', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const full = ['1', '2', '3'].map(n => `train-mechanical #${MEMBERS[0].pr} ${n} conflict`);
  for (const input of [{ mechanical: null }, { mechanical: { mode: 'off', maxAttemptsPerPr: 3 } },
    { mechanical: { mode: 'log', maxAttemptsPerPr: 3 }, titles: full }])
    assert.equal((await mechanicalBeat(input)).dispatches.length, 0, JSON.stringify(input));
});

// 打开档（on）：组批里的冲突与撞号交给 train.mechanical（真实现见 train-mechanical-on.mjs）；这里只换掉端口，看列车怎么接。
async function onBeat({ mechanical = { mode: 'on', maxAttemptsPerPr: 3 }, answer, collides = false, unmergeable = true, admits = true }) {
  const [a, b] = MEMBERS;
  const w = world({ app: EXECUTOR, members: [a, b], fresh: true });
  if (unmergeable) {
    const read = w.github.readPullRequest;
    w.github.readPullRequest = async pr => ({ ...await read(pr), ...(pr === b.pr ? { mergeable: false } : {}) });
  }
  const merge = w.landing.mergeIntoBatchTmp.bind(w.landing), calls = [], steps = [];
  const landing = { ...w.landing, async mergeIntoBatchTmp(input) {
    if (unmergeable && input.headSha === b.headSha) { calls.push('conflict'); return { status: 409, sha: null }; }
    return merge(input);
  } };
  const mechanicalOn = {
    async prepare() { calls.push('prepare'); },
    async admits({ boarding }) { calls.push(boarding ? 'admits' : 'admits_riding'); return admits; },
    async collides() { calls.push('collides'); return collides; },
    async step(input) {
      steps.push(input);
      if (input.member.pr !== b.pr || answer !== 'ready') return typeof answer === 'object' ? answer : { state: answer ?? 'refused' };
      return { state: 'ready', sha: (await merge({ batchId: input.batchId, generation: input.generation, headSha: b.headSha, message: 'step' })).sha };
    },
  };
  const rpc = async (name, input) => (input.action === 'ci_flaky_pending' ? { status: 'ok', pending: [] } : w.server(input.command));
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  const beat = () => hostedEntry.hostedBeat({ transport, github: w.github, landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
    clock, executorAppId: EXECUTOR, actions: w.flakyActions, rpc, repository: REPO, log: () => {}, env: {}, mechanical, mechanicalOn });
  const result = await beat();
  return { w, a, b, calls, steps, beat, result };
}

test('打开档：候选还没出结果时批停在组批中，不退回不推进，下一拍再问', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { w, b, steps, beat, result } = await onBeat({ answer: 'pending' });
  assert.equal(hostedEntry.hostedTickFailure(result), null, '在等结果不判红');
  const asked = steps.length;
  assert.ok(asked >= 1);
  assert.deepEqual([steps[0].member.pr, steps[0].trigger, steps[0].tip], [b.pr, 'conflict', steps[0].previous]);
  assert.deepEqual([w.effects.returned, w.effects.staging, w.effects.cleanups], [[], [], []]);
  await beat();
  assert.ok(steps.length > asked, '同一批下一拍接着组');
  assert.deepEqual([w.effects.returned, w.effects.staging], [[], []]);
});

test('打开档：步骤提交接进批里，暂存上测的就是它', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { w, b, steps, calls } = await onBeat({ answer: 'ready' });
  assert.equal(steps.length, 1);
  // 上车时按上车问；已在批里再问时说明不是上车（读取故障不把它踢出这批）。
  assert.equal(calls[0], 'admits', calls.join());
  assert.ok(calls.includes('admits_riding'), calls.join());
  assert.ok(!w.effects.returned.includes(b.pr), JSON.stringify(w.effects.cleanups));
  assert.equal(w.effects.staging.length, 1, JSON.stringify(w.effects));
});

test('打开档：处理不了就照旧退回冲突的那一个', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { w, a, b } = await onBeat({ answer: 'refused' });
  assert.ok(w.effects.returned.includes(b.pr), JSON.stringify(w.effects));
  assert.ok(!w.effects.returned.includes(a.pr));
});

test('打开档：能合并但版本号撞号的成员走同一步骤，处理不了就保留普通合并', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { w, steps } = await onBeat({ answer: 'refused', collides: true, unmergeable: false });
  assert.equal(steps[0].trigger, 'version_collision');
  assert.notEqual(steps[0].tip, steps[0].previous, '临时分支已经合上，步骤提交要替掉那个合并');
  assert.deepEqual(w.effects.returned, []);
  assert.equal(w.effects.staging.length, 1);
});

test('打开档：读不到（网络、429、5xx）时成员留着，不退回', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const unread = await onBeat({ answer: 'ready', admits: 'unknown' });
  assert.deepEqual([unread.w.effects.returned, unread.steps], [[], []]);
  const collision = await onBeat({ answer: 'ready', collides: 'unknown', unmergeable: false });
  assert.deepEqual([collision.w.effects.returned, collision.w.effects.staging, collision.steps], [[], [], []]);
  assert.ok(collision.calls.indexOf('prepare') >= 0 && collision.calls.indexOf('prepare') < collision.calls.indexOf('collides'));
});

test('log 档和关：打开档端口一次都不碰，行为同没有它', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const mechanical of [null, { mode: 'off', maxAttemptsPerPr: 3 }, { mode: 'log', maxAttemptsPerPr: 3 }]) {
    const { w, b, calls, steps } = await onBeat({ mechanical, answer: 'ready', collides: true });
    assert.deepEqual([calls.filter(c => c !== 'conflict'), steps], [[], []], JSON.stringify(mechanical));
    assert.ok(w.effects.returned.includes(b.pr), JSON.stringify(mechanical));
  }
});

// 打开档端到端：真实的拍从组批走到 main 前进。托管路 trainV2 !== null，publishPair 直接走 landOneV2（按批链核对），
// 不经过单成员的 GitHub 试合并核对（trainFacts / testMergeDecision）：冲突成员 mergeable=false、没有试合并提交也能落地。
async function landMechanical({ picks, conflict, firstVerdict = 'green' }) {
  const chosen = picks.map(i => MEMBERS[i]);
  const target = chosen.at(-1);
  const w = world({ app: EXECUTOR, members: chosen, fresh: true });
  const read = w.github.readPullRequest;
  if (conflict) w.github.readPullRequest = async pr => ({ ...await read(pr),
    ...(pr === target.pr ? { mergeable: false, merge_commit_sha: null } : {}) });
  const merge = w.landing.mergeIntoBatchTmp.bind(w.landing), stepShas = [], triggers = [];
  const landing = { ...w.landing, async mergeIntoBatchTmp(input) {
    return conflict && input.headSha === target.headSha ? { status: 409, sha: null } : merge(input);
  } };
  // 步骤提交按列车自己的形状：父提交是“上一步 + PR head”，树与 GitHub 的试合并提交不同（版本号改过）。
  const committed = new Map(), readCommit = w.github.readGitCommit;
  w.github.readGitCommit = async sha => (committed.has(sha) ? structuredClone(committed.get(sha)) : readCommit(sha));
  const mechanicalOn = {
    async prepare() {},
    async admits() { return true; },
    async collides({ head }) { return head === target.headSha; },
    async step({ member, previous, trigger }) {
      if (member.pr !== target.pr) return { state: 'refused' };
      triggers.push(trigger);
      const sha = createHash('sha1').update(`step ${previous} ${member.headSha}`).digest('hex');
      committed.set(sha, { sha, tree: createHash('sha1').update(`tree ${sha}`).digest('hex'), parents: [previous, member.headSha] });
      stepShas.push(sha);
      return { state: 'ready', sha };
    },
  };
  const rpc = async (name, input) => (input.action === 'ci_flaky_pending' ? { status: 'ok', pending: [] } : w.server(input.command));
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  const results = [], done = new Set();
  let verdict = firstVerdict;
  for (let n = 0; n < 16 && !w.effects.main.some(s => stepShas.includes(s)); n++) {
    results.push(await hostedEntry.hostedBeat({ transport, github: w.github, landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
      clock, executorAppId: EXECUTOR, actions: w.flakyActions, rpc, repository: REPO, log: () => {}, env: {},
      mechanical: { mode: 'on', maxAttemptsPerPr: 3 }, mechanicalOn }));
    const staged = w.effects.staging.at(-1);
    if (staged && !done.has(staged)) { done.add(staged); w.finish(staged, verdict); verdict = 'green'; }
  }
  return { w, target, stepShas, triggers, results };
}

const landed = ({ w, stepShas }) => w.effects.main.some(s => stepShas.includes(s));
const trail = ({ w, results }) => JSON.stringify([w.effects, results.map(r => [r?.stage10, r?.stage8, r?.reason])]);

for (const [title, conflict, trigger] of [['冲突', true, 'conflict'], ['版本号撞号', false, 'version_collision']]) {
  test(`打开档端到端：单成员${title}，步骤提交从组批一直落到 main`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const run = await landMechanical({ picks: [0], conflict });
    assert.ok(landed(run), trail(run));
    assert.equal(run.triggers[0], trigger);
    assert.equal(run.w.effects.main.at(-1), run.w.effects.staging.at(-1), '落地的就是测过的那个提交');
    assert.deepEqual(run.w.effects.returned, []);
  });
  test(`打开档端到端：两成员批红了二分，${title}成员的单成员子批也落到 main`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const run = await landMechanical({ picks: [0, 1], conflict, firstVerdict: 'red' });
    assert.equal(run.w.effects.bisects, 1, trail(run));
    assert.ok(landed(run), trail(run));
    assert.ok(run.w.effects.batches.some(b => b.length === 2) && run.w.effects.main.length >= 2, trail(run));
    assert.deepEqual(run.w.effects.returned, []);
  });
}

// github-merge 路线下步骤提交的树对不上 GitHub 的试合并树，落不了地：列车整拍不组批，机械端口一次也不调用，照旧交给人。
test('打开档：落地路线不是 push（或读不出）时不做任何机械步骤', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const trainLanding of [{ landing: 'github-merge', batchMax: 1, unreadable: false }, { landing: 'push', batchMax: 1, unreadable: true }]) {
    const calls = [];
    const mechanical = Object.fromEntries(['prepare', 'admits', 'collides', 'step'].map(name => [name, async () => { calls.push(name); return true; }]));
    const out = await runTrain({ job: trainJob(SOURCE), trainLanding, clock,
      trainV2: { mechanical, protocolVersion: TRAIN_PROTOCOL_VERSION, scope: { repositoryId: REPOSITORY_ID, targetBranch: 'main' },
        command: async () => { calls.push('command'); return {}; } } });
    assert.equal(out.sideEffects, 0);
    assert.deepEqual(calls, []);
  }
});

test('打开档：一直读不到时批超过十次接手后这一拍判红并写明 PR，人不被退回', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  for (const [answer, red] of [[{ state: 'pending', unreadable: true }, true], [{ state: 'pending' }, false]]) {
    const { w, beat, calls } = await onBeat({ answer });
    const reasons = [];
    for (let n = 0; n < 14; n++) { const r = await beat(); reasons.push(r?.reason ?? null); }
    const first = reasons.findIndex(r => String(r).startsWith('TRAIN_MECHANICAL_UNREADABLE:pr='));
    if (red) assert.ok(first > 0 && reasons.at(-1) === reasons[first], JSON.stringify(reasons));
    else assert.equal(first, -1, JSON.stringify(reasons));
    assert.ok(calls.length);
    assert.deepEqual(w.effects.returned, []);
  }
});
