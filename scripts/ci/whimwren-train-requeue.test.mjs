// 块 R（PLAN-train-idle-requeue-front-20261203 §3、§4）：hostedRequeue 在第 3 次尝试之后按指数退避继续重跑准入
// （10 分钟起、翻倍、封顶 60 分钟），重跑回复不是 201 时写一行日志。直接调 hostedRequeue({ actions, log, clock })，
// 假 getJson／post 记 POST 路由。
//   R1 第 3 次尝试 11 分钟前结束 → 重跑 1 次；R2 第 5 次 41 分钟前 → 1 次；R3 第 9 次 61 分钟前（封顶）→ 1 次；
//   R4 重跑回 403 → 日志有 rerun_403。
//   保持绿：第 1、2 次立即重跑；第 3 次 9 分钟前、第 9 次 59 分钟前不重跑；准入绿、不含 train_not_queued、草稿、
//   最新 skipped 取前一条；updated_at 缺失不重跑不抛。
// 修前 R1～R4 红，其余绿。
import test from 'node:test';
import assert from 'node:assert/strict';
import { APP_CHECK_NAME, MAIN_MERGE_CHECK } from './whimwren-work-admission.mjs';
import { GATE_JOB } from '../runner/whimwren-runner-job-started.mjs';
import { HOSTED_EXECUTOR_APP_ID, hostedBeat, hostedRequeue, openHostedTransport } from './whimwren-train-hosted.mjs';
import { EXECUTOR, MEMBERS, NOW as BEAT_NOW, REPO, REPOSITORY_ID, SOURCE, boardingRun, clock, trainJob, world }
  from '../../work/actions-hosted-migration/independent-ci-v1/test/train-world.mjs';

const NOW = Date.parse('2026-12-03T06:00:00.000Z');
const ago = minutes => new Date(NOW - minutes * 60_000).toISOString();

// pr 选项：draft、summary、title、conclusion、noCheck（head 上没有 App 准入检查）、runs（admission 工作流运行列表）、status（重跑回复状态码）、
// current（execution_current 的回包；不给就不传 rpc，等于旧路上的“读不出”）、base（PR 的 base.ref，默认 'main'，真 /pulls 恒有）、
// noBase（造 base 整块缺失的 PR 回包，O-a 用）。
// admissionFile（B4 批三 PR-α 双认）：准入运行挂在哪个工作流文件名下，默认旧名；另一个名字照 GitHub 答 404（文件不存在）。
// otherStatus：另一个名字改答该状态码（非 404 的错误照旧上抛，由外层记 requeue skipped）。
async function run({ draft = false, summary = 'train_not_queued', title = 'REJECTED [normal · code · reruns 1]', conclusion = 'failure', noCheck = false, runs, status = 201, current, base = 'main', noBase = false, admissionFile = 'whimwren-work-admission.yml', otherStatus = 404 }) {
  const posts = [], logs = [], rpcCalls = [];
  const actions = {
    async getJson(route) {
      if (route.startsWith('/pulls?')) return [{ number: 7, draft, head: { sha: 'a'.repeat(40) }, ...(noBase ? {} : { base: { ref: base } }) }];
      if (route.includes(`/check-runs?check_name=${MAIN_MERGE_CHECK}`)) return { check_runs: [] };
      if (route.includes('/check-runs?')) {
        // 改名 B7：准入检查新旧名各读一遍（同一条只算一次）。
        assert.ok([APP_CHECK_NAME, 'whimwren-admission-verified'].some(name => route.includes(`check_name=${name}&`)));
        return { check_runs: noCheck ? [] : [{ id: 1, app: { id: HOSTED_EXECUTOR_APP_ID }, conclusion, output: { title, summary, text: '' } }] };
      }
      if (route.includes(`/${admissionFile}/runs?`)) return { workflow_runs: runs };
      if (/\/(whimwren|whimwren)-work-admission\.yml\/runs\?/.test(route)) throw Object.assign(new Error(`HTTP ${otherStatus}`), { status: otherStatus });
      throw new Error(`unexpected route ${route}`);
    },
    async post(route) { posts.push(route); return { status }; },
  };
  const rpc = current === undefined ? undefined : async (name, input) => {
    rpcCalls.push({ name, input });
    return typeof current === 'function' ? current(name, input) : current;
  };
  await hostedRequeue({ actions, rpc, repository: 'owner/repository', log: line => logs.push(line), clock: () => NOW });
  return { posts, logs, rpcCalls };
}
const attempt = (n, minutes, extra = {}) => ({ id: 100, status: 'completed', conclusion: 'failure', run_attempt: n, updated_at: ago(minutes), ...extra });
const RERUN = ['/actions/runs/100/rerun'];

test('R1 third attempt finished 11 minutes ago is re-run', async () => {
  assert.deepEqual((await run({ runs: [attempt(3, 11)] })).posts, RERUN);
});
test('R2 fifth attempt finished 41 minutes ago is re-run', async () => {
  assert.deepEqual((await run({ runs: [attempt(5, 41)] })).posts, RERUN);
});
test('R3 ninth attempt finished 61 minutes ago is re-run (backoff capped at 60 minutes)', async () => {
  assert.deepEqual((await run({ runs: [attempt(9, 61)] })).posts, RERUN);
});
test('R4 a rerun answered 403 writes one log line with rerun_403 and does not throw', async () => {
  const { logs } = await run({ runs: [attempt(3, 11)], status: 403 });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /rerun_403/);
  assert.equal(JSON.parse(logs[0]).requeue, 'skipped');
  assert.equal(JSON.parse(logs[0]).pr, 7);
});

test('R5 B4 双认：准入运行只在新名 whimwren-work-admission.yml 下（PR-β 后，旧名 404）也照样补跑', async () => {
  assert.deepEqual((await run({ runs: [attempt(3, 11)], admissionFile: 'whimwren-work-admission.yml' })).posts, RERUN);
});
test('R6 B4 双认：另一个名字答 500 不当作“没有运行”，不补跑、记一行 skipped、不抛', async () => {
  const { posts, logs } = await run({ runs: [attempt(3, 11)], otherStatus: 500 });
  assert.deepEqual(posts, []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /"requeue":"skipped"/);
});
test('G1 first and second attempts are re-run at once', async () => {
  for (const n of [1, 2]) assert.deepEqual((await run({ runs: [attempt(n, 0)] })).posts, RERUN);
});
test('G2 third attempt finished 9 minutes ago and ninth 59 minutes ago are not re-run', async () => {
  assert.deepEqual((await run({ runs: [attempt(3, 9)] })).posts, []);
  assert.deepEqual((await run({ runs: [attempt(9, 59)] })).posts, []);
});
test('G3 a 201 rerun logs nothing', async () => {
  assert.deepEqual((await run({ runs: [attempt(1, 0)] })).logs, []);
});
test('G4 green admission, other failure, draft: no rerun', async () => {
  assert.deepEqual((await run({ conclusion: 'success', runs: [attempt(1, 0)] })).posts, []);
  assert.deepEqual((await run({ summary: 'other', runs: [attempt(1, 0)] })).posts, []);
  assert.deepEqual((await run({ draft: true, runs: [attempt(1, 0)] })).posts, []);
});
test('G5 newest skipped run is ignored, the one before it is used', async () => {
  const runs = [attempt(1, 0, { id: 100 }), { id: 200, status: 'completed', conclusion: 'skipped', run_attempt: 1, updated_at: ago(0) }];
  assert.deepEqual((await run({ runs })).posts, RERUN);
});
test('G6 a run still in progress or with no updated_at is not re-run and does not throw', async () => {
  assert.deepEqual((await run({ runs: [attempt(1, 0, { status: 'in_progress' })] })).posts, []);
  const { posts, logs } = await run({ runs: [attempt(4, 0, { updated_at: undefined })] });
  assert.deepEqual(posts, []);
  assert.deepEqual(logs, []);
});

// Task 6c49037d（PLAN-ci-transient-self-recover-20261205 §3.4）：准入出错（瞬时错误用尽）也由列车按同一退避重跑；
// REJECTED、RERUN_REFUSED 是确定性判定，照旧不重跑。修前 T8、T9 红；G7 修前修后都绿。
const FIXED = 'whimwren-work-admission did not admit this head (run 47420839392).';
test('T8 newest admission check failed with title ERROR (fixed summary, no train_not_queued) and attempt 1 has ended: re-run', async () => {
  assert.deepEqual((await run({ title: 'ERROR [normal · code · reruns 1]', summary: FIXED, runs: [attempt(1, 0)] })).posts, RERUN);
  assert.deepEqual((await run({ title: 'ERROR', summary: FIXED, runs: [attempt(3, 11)] })).posts, RERUN);
  assert.deepEqual((await run({ title: 'ERROR', summary: FIXED, runs: [attempt(3, 9)] })).posts, [], 'the backoff still holds');
});
test('T9 no App admission check on the head and the newest non-skipped admission run failed: re-run', async () => {
  assert.deepEqual((await run({ noCheck: true, runs: [attempt(1, 0)] })).posts, RERUN);
  const skipped = { id: 200, status: 'completed', conclusion: 'skipped', run_attempt: 1, updated_at: ago(0) };
  assert.deepEqual((await run({ noCheck: true, runs: [attempt(2, 0), skipped] })).posts, RERUN);
});
test('G7 REJECTED or RERUN_REFUSED with a fixed summary, a missing check over a green or running run, or no run: no re-run', async () => {
  for (const title of ['REJECTED [normal · code · reruns 1]', 'RERUN_REFUSED [normal · code · reruns 1]'])
    assert.deepEqual((await run({ title, summary: FIXED, runs: [attempt(1, 0)] })).posts, [], title);
  assert.deepEqual((await run({ noCheck: true, runs: [attempt(1, 0, { conclusion: 'success' })] })).posts, []);
  assert.deepEqual((await run({ noCheck: true, runs: [attempt(1, 0, { status: 'in_progress', conclusion: null })] })).posts, []);
  assert.deepEqual((await run({ noCheck: true, runs: [] })).posts, []);
  assert.deepEqual((await run({ title: 'ERROR', summary: FIXED, conclusion: 'success', runs: [attempt(1, 0)] })).posts, []);
});

// f6c8dcd7（PLAN-f6c8dcd7-A2 §3.4b、§6 第 6 条）：交接换 epoch 后旧 epoch 的准入检查仍是 success，同一 head 不推送就没有事件再触发
// 准入。服务端 execution_current 回 guard_required && !epoch_current && authorized_current 时重跑该 head 最新的准入 run，退避沿用
// requeueDue；epoch_current 为真、未授权（含认领 pending 的情形，服务端在那种情形回 authorized_current=false）、草稿都不重跑。
const NEW_EPOCH = { status: 'ok', guard_required: true, epoch_current: false, authorized_current: true };
const EPOCH_CURRENT = { status: 'ok', guard_required: true, epoch_current: true, authorized_current: false };
const NOT_AUTHORIZED = { status: 'ok', guard_required: true, epoch_current: false, authorized_current: false };
test('H1 green admission check, new epoch authorized but not yet admitted: the newest admission run is re-run', async () => {
  const { posts, rpcCalls } = await run({ conclusion: 'success', runs: [attempt(1, 0)], current: NEW_EPOCH });
  assert.deepEqual(posts, RERUN);
  assert.deepEqual(rpcCalls, [{ name: 'whimwren_work_verify_v1', input: { action: 'execution_current', repository: 'owner/repository',
    head_sha: 'a'.repeat(40), pr_ref: 'owner/repository#7', target_branch: 'main' } }]);
});
test('H2 epoch_current, not authorized, no execution_current answer, or no rpc at all: green admission is not re-run', async () => {
  for (const current of [EPOCH_CURRENT, NOT_AUTHORIZED, { status: 'ok', guard_required: false, epoch_current: null, authorized_current: false },
    { status: 'rejected', error_code: 'work_claim_execution_observation_invalid' }])
    assert.deepEqual((await run({ conclusion: 'success', runs: [attempt(1, 0)], current })).posts, [], JSON.stringify(current));
  assert.deepEqual((await run({ conclusion: 'success', runs: [attempt(1, 0)] })).posts, []);
  const thrown = await run({ conclusion: 'success', runs: [attempt(1, 0)], current: () => { throw new Error('offline'); } });
  assert.deepEqual(thrown.posts, [], 'a failing observation is one skipped line, not a re-run');
});
test('H3 the same backoff holds for the new-epoch re-run, and a draft or a head without the App check is left alone', async () => {
  assert.deepEqual((await run({ conclusion: 'success', runs: [attempt(3, 11)], current: NEW_EPOCH })).posts, RERUN);
  assert.deepEqual((await run({ conclusion: 'success', runs: [attempt(3, 9)], current: NEW_EPOCH })).posts, []);
  assert.deepEqual((await run({ conclusion: 'success', runs: [attempt(9, 59)], current: NEW_EPOCH })).posts, []);
  assert.deepEqual((await run({ conclusion: 'success', draft: true, runs: [attempt(1, 0)], current: NEW_EPOCH })).posts, []);
  assert.deepEqual((await run({ conclusion: 'success', noCheck: true, runs: [attempt(1, 0, { conclusion: 'success' })], current: NEW_EPOCH })).posts, [],
    'without the App admission check on the head the new-epoch rule does not apply; a green run is still left alone');
  const { posts, logs } = await run({ conclusion: 'success', runs: [attempt(1, 0)], current: NEW_EPOCH, status: 403 });
  assert.deepEqual(posts, RERUN); assert.equal(logs.length, 1); assert.match(logs[0], /rerun_403/);
});
test('H4 a failed admission check keeps its own paths: authorized_current never adds a re-run over a backoff', async () => {
  assert.deepEqual((await run({ runs: [attempt(3, 9)], current: NEW_EPOCH })).posts, []);
  assert.deepEqual((await run({ runs: [attempt(3, 11)], current: NEW_EPOCH })).posts, RERUN);
});
test('H5 the new-epoch observation asks for the PR base branch, not a hard-coded main', async () => {
  const { posts, rpcCalls } = await run({ conclusion: 'success', runs: [attempt(1, 0)], current: NEW_EPOCH, base: 'release/v2' });
  assert.deepEqual(posts, RERUN);
  assert.deepEqual(rpcCalls, [{ name: 'whimwren_work_verify_v1', input: { action: 'execution_current', repository: 'owner/repository',
    head_sha: 'a'.repeat(40), pr_ref: 'owner/repository#7', target_branch: 'release/v2' } }]);
});
// f6c8dcd7 O-a：pulls 回包里的 base.ref 读不出时不再回退到 main，直接当否（连 execution_current 都不问），与“任何读不出都当否”一致。
test('H6 a PR without base.ref is left alone: no observation and no re-run (no fallback to main)', async () => {
  const { posts, rpcCalls } = await run({ conclusion: 'success', runs: [attempt(1, 0)], current: NEW_EPOCH, noBase: true });
  assert.deepEqual(rpcCalls, [], 'base.ref missing counts as no: the observation is not even asked');
  assert.deepEqual(posts, []);
});
// f6c8dcd7 O-b：execution_current 抛错时失败关闭，并补一行日志；日志里只有 reason，不带异常原文或任何令牌。
test('H7 an execution_current rpc error skips the re-run and logs one execution_current_error line without the error text', async () => {
  const { posts, logs } = await run({ conclusion: 'success', runs: [attempt(1, 0)], current: () => { throw new Error('offline-secret-token'); } });
  assert.deepEqual(posts, []);
  assert.equal(logs.length, 1);
  assert.equal(logs[0], JSON.stringify({ requeue: 'skipped', pr: 7, reason: 'execution_current_error' }));
  assert.equal(logs[0].includes('offline-secret-token'), false);
});
// f6c8dcd7 O-a 第二个早退条件：base 块在但 base.ref 是空串（不是缺块）同样当否，连 execution_current 都不问。
test('H6b a PR whose base.ref is the empty string is left alone: no observation and no re-run', async () => {
  const { posts, rpcCalls } = await run({ conclusion: 'success', runs: [attempt(1, 0)], current: NEW_EPOCH, base: '' });
  assert.deepEqual(rpcCalls, [], 'an empty base.ref counts as no: the observation is not even asked');
  assert.deepEqual(posts, []);
});
// f6c8dcd7 N1：OIDC 托管门下 rpc 解析到的是信封 {hosted_identity:'ok', result:{…}}，不是裸的 execution_current 回包；
// 判据要先解信封再判 status、guard_required、epoch_current、authorized_current，否则带 id-token 的列车里这一环恒 false（不重跑）。
const ENVELOPE = inner => ({ hosted_identity: 'ok', result: inner, anchor_binding_id: '11111111-2222-3333-4444-555555555555',
  extended_to: '2026-12-16T07:00:00.000Z' });
test('H8 an execution_current reply wrapped in the hosted-identity envelope still re-runs the newest admission run', async () => {
  const { posts, rpcCalls } = await run({ conclusion: 'success', runs: [attempt(1, 0)], current: ENVELOPE(NEW_EPOCH) });
  assert.equal(rpcCalls.length, 1);
  assert.deepEqual(posts, RERUN);
});
test('H8b an execution_current reply in the envelope with any of the three conditions false: no re-run', async () => {
  for (const inner of [EPOCH_CURRENT, NOT_AUTHORIZED, { status: 'ok', guard_required: false, epoch_current: null, authorized_current: false },
    { status: 'rejected', error_code: 'work_claim_execution_observation_invalid' }])
    assert.deepEqual((await run({ conclusion: 'success', runs: [attempt(1, 0)], current: ENVELOPE(inner) })).posts, [], JSON.stringify(inner));
});
// f6c8dcd7 并入 #1787 后的组合面（行为测试，不是文本正则）：同一次 hostedBeat 的 finally 里 hostedRequeue 与 hostedGateRerun 都被调用，
// 且两者对同一 head 发出的 /rerun 目标是各自的运行集合、不重叠——hostedRequeue 重跑 whimwren-work-admission.yml 的准入运行（pull_request_target，
// id 500），hostedGateRerun 重跑失败的门运行（pull_request，id 600）。整条走真实 hostedBeat → finally → hostedRequeue / hostedGateRerun。
test('H9 one hostedBeat finally runs hostedRequeue and hostedGateRerun: both re-run the same head, each its own run, no overlap', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BEAT_NOW });
  const HEAD = 'a'.repeat(40);
  const posts = [], rpcCalls = [], lines = [];
  // 准入检查（success，绑本 PR 的 hosted 准入）：hostedRequeue 看 conclusion，hostedGateRerun 看 hostedAdmissionCheck 的同一绑定。
  const check = { id: 90, name: APP_CHECK_NAME, app: { id: HOSTED_EXECUTOR_APP_ID }, head_sha: HEAD, status: 'completed', conclusion: 'success',
    started_at: new Date(BEAT_NOW - 30_000).toISOString(), completed_at: new Date(BEAT_NOW - 20_000).toISOString(),
    external_id: 'pr:7:run:777', output: { title: 'ADMITTED [normal · protected · reruns 1]', summary: '', text: '' } };
  // 门运行（pull_request，已失败，第 1 次尝试，每个作业都 ranNothing、有一个 failure）。
  const gateRun = { id: 600, event: 'pull_request', head_sha: HEAD, status: 'completed', conclusion: 'failure', run_attempt: 1,
    created_at: new Date(BEAT_NOW - 60_000).toISOString() };
  const gateJob = { id: 1, name: GATE_JOB, status: 'completed', conclusion: 'failure', steps: [
    { name: 'Set up job', status: 'completed', conclusion: 'success' },
    { name: 'Set up runner', status: 'completed', conclusion: 'failure' },
    { name: 'Complete job', status: 'completed', conclusion: 'success' }] };
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure' })];
  const actions = {
    async getJson(route) {
      if (route === '/pulls?state=open&per_page=100')
        return [{ number: 7, draft: false, base: { ref: 'main', repo: { full_name: REPO } }, head: { sha: HEAD } }];
      if (/^\/commits\/[0-9a-f]{40}\/check-runs\?check_name=/.test(route))
        return route.includes(`check_name=${MAIN_MERGE_CHECK}`) ? { check_runs: [] } : { total_count: 1, check_runs: [check] };
      if (route === `/actions/workflows/whimwren-work-admission.yml/runs?head_sha=${HEAD}&per_page=20`)
        return { workflow_runs: [{ id: 500, status: 'completed', conclusion: 'failure', run_attempt: 1,
          updated_at: new Date(BEAT_NOW - 600_000).toISOString() }] };
      // B4 批三 PR-α 双认：新名文件还不存在，GitHub 答 404。
      if (route === `/actions/workflows/whimwren-work-admission.yml/runs?head_sha=${HEAD}&per_page=20`)
        throw Object.assign(new Error('HTTP 404'), { status: 404 });
      if (route === `/actions/runs?head_sha=${HEAD}&event=pull_request&status=failure&per_page=100`) return { workflow_runs: [gateRun] };
      if (route === '/actions/runs/600/jobs?per_page=100') return { total_count: 1, jobs: [gateJob] };
      return w.flakyActions.getJson(route);
    },
    async post(route) { posts.push(route); return { status: 201 }; },
  };
  const rpc = async (name, input) => {
    if (input.action === 'ci_flaky_pending') return { status: 'ok', pending: [] };
    if (input.action === 'execution_current') { rpcCalls.push({ name, input }); return ENVELOPE(NEW_EPOCH); }
    return w.server(input.command);
  };
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  // hostedGateRerun 的默认 observeEpoch 走真实 executionEpochCurrent(globalThis.fetch, process.env, …)：注入假 fetch 与公开配置。
  const saved = { url: process.env.WHIMWREN_SUPABASE_URL, key: process.env.WHIMWREN_SUPABASE_PUBLISHABLE_KEY };
  process.env.WHIMWREN_SUPABASE_URL = 'https://whimwren-test.supabase.co';
  process.env.WHIMWREN_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test';
  t.mock.method(globalThis, 'fetch', async () => new Response(
    JSON.stringify({ status: 'ok', guard_required: true, epoch_current: true }),
    { status: 200, headers: { 'content-type': 'application/json' } }));
  try {
    await hostedBeat({ transport, github: w.github, landing: w.landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
      clock, executorAppId: EXECUTOR, actions, rpc, repository: REPO, log: line => lines.push(String(line)), env: {} });
  } finally {
    if (saved.url === undefined) delete process.env.WHIMWREN_SUPABASE_URL; else process.env.WHIMWREN_SUPABASE_URL = saved.url;
    if (saved.key === undefined) delete process.env.WHIMWREN_SUPABASE_PUBLISHABLE_KEY;
    else process.env.WHIMWREN_SUPABASE_PUBLISHABLE_KEY = saved.key;
  }
  // hostedRequeue：新 epoch 已授权 → 重跑准入运行 500（execution_current 问的是该 head 的 base.ref）。
  assert.deepEqual(rpcCalls, [{ name: 'whimwren_work_verify_v1', input: { action: 'execution_current', repository: REPO, head_sha: HEAD,
    pr_ref: `${REPO}#7`, target_branch: 'main' } }]);
  // hostedGateRerun：epoch_current 为真 → 重跑门运行 600，并记一行 gate_rerun rerun。
  assert.deepEqual(posts.filter(p => p === '/actions/runs/600/rerun').length, 1, lines.join('\n'));
  assert.deepEqual(lines.map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(x => x?.gate_rerun === 'rerun'), [{ gate_rerun: 'rerun', pr: 7, run: 600 }]);
  // 两者都被 finally 调过：准入运行与门运行各被重跑一次，且目标是不同的运行（各自的运行集合，不重叠）。
  assert.deepEqual(posts, ['/actions/runs/500/rerun', '/actions/runs/600/rerun']);
  assert.equal(new Set(posts).size, posts.length, 'the two re-runs of the same head never target the same run');
});
