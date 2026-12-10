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
import { APP_CHECK_NAME, MAIN_MERGE_CHECK } from './clued-work-admission.mjs';
import { HOSTED_EXECUTOR_APP_ID, hostedRequeue } from './clued-train-hosted.mjs';

const NOW = Date.parse('2026-12-03T06:00:00.000Z');
const ago = minutes => new Date(NOW - minutes * 60_000).toISOString();

// pr 选项：draft、summary、title、conclusion、noCheck（head 上没有 App 准入检查）、runs（admission 工作流运行列表）、status（重跑回复状态码）。
async function run({ draft = false, summary = 'train_not_queued', title = 'REJECTED [normal · code · reruns 1]', conclusion = 'failure', noCheck = false, runs, status = 201 }) {
  const posts = [], logs = [];
  const actions = {
    async getJson(route) {
      if (route.startsWith('/pulls?')) return [{ number: 7, draft, head: { sha: 'a'.repeat(40) } }];
      if (route.includes(`/check-runs?check_name=${MAIN_MERGE_CHECK}`)) return { check_runs: [] };
      if (route.includes('/check-runs?')) {
        assert.ok(route.includes(`check_name=${APP_CHECK_NAME}`));
        return { check_runs: noCheck ? [] : [{ id: 1, app: { id: HOSTED_EXECUTOR_APP_ID }, conclusion, output: { title, summary, text: '' } }] };
      }
      if (route.includes('/clued-work-admission.yml/runs?')) return { workflow_runs: runs };
      throw new Error(`unexpected route ${route}`);
    },
    async post(route) { posts.push(route); return { status }; },
  };
  await hostedRequeue({ actions, log: line => logs.push(line), clock: () => NOW });
  return { posts, logs };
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
const FIXED = 'kooyumi-work-admission did not admit this head (run 47420839392).';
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
