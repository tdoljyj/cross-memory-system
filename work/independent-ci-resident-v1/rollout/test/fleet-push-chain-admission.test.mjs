// 任务 51776de0 PR-A ④：发布准入放行 whimwren-migrate-on-main@main 的 push 链调用；whimwren-test/** 调用方、非 Owner 的 dispatch 照拒，
// 判定逐项报全。判定是纯函数 fleetSubject(env)，CLI 与测试用同一个。
import assert from 'node:assert/strict';
import test from 'node:test';
import { RELEASE_OWNER, RELEASE_REPOSITORY, fleetSubject } from '../fleet/release-admission.mjs';

const R = RELEASE_REPOSITORY, C = 'c'.repeat(40);
const CALLER = `${R}/.github/workflows/whimwren-migrate-on-main.yml@refs/heads/main`;
const push = (over = {}) => ({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: C, GITHUB_REPOSITORY: R,
  GITHUB_WORKFLOW_REF: CALLER, GITHUB_RUN_ATTEMPT: '1', GITHUB_ACTOR: 'someone-who-merged', GITHUB_TRIGGERING_ACTOR: 'someone-who-merged', GH_TOKEN: 'token', ...over });
const dispatch = (over = {}) => ({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: C, EXPECTED_RELEASE_SHA: C, GITHUB_REPOSITORY: R,
  GITHUB_RUN_ATTEMPT: '1', GITHUB_ACTOR: RELEASE_OWNER, GITHUB_TRIGGERING_ACTOR: RELEASE_OWNER, GH_TOKEN: 'token', ...over });
const fields = e => e.detail.checks.map(c => c.field).sort();

test('push、main、调用方 whimwren-migrate-on-main@main、第 1 次尝试：放行，提交取本次运行自己的 GITHUB_SHA', () => {
  assert.deepEqual(fleetSubject(push()), { commit: C, via: 'push' });
});

test('同样条件但调用方在 whimwren-test/x：拒，且逐项报全（GITHUB_REF 与 GITHUB_WORKFLOW_REF 都列出）', () => {
  const env = push({ GITHUB_REF: 'refs/heads/whimwren-test/x', GITHUB_WORKFLOW_REF: `${R}/.github/workflows/whimwren-migrate-on-main.yml@refs/heads/whimwren-test/x` });
  assert.throws(() => fleetSubject(env), e => {
    assert.equal(e.code, 'FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED');
    assert.deepEqual(fields(e), ['GITHUB_REF', 'GITHUB_WORKFLOW_REF']);
    return true;
  });
});

test('push 链的其余不符一样拒：别的调用方工作流、重跑（第 2 次尝试）、别的仓库、没有令牌、请求的提交与运行不一致', () => {
  const cases = [
    [{ GITHUB_WORKFLOW_REF: `${R}/.github/workflows/other.yml@refs/heads/main` }, 'GITHUB_WORKFLOW_REF'],
    [{ GITHUB_WORKFLOW_REF: `${R}/.github/workflows/whimwren-migrate-on-main.yml@refs/heads/main-evil` }, 'GITHUB_WORKFLOW_REF'],
    [{ GITHUB_RUN_ATTEMPT: '2' }, 'GITHUB_RUN_ATTEMPT'],
    [{ GITHUB_REPOSITORY: 'someone/else', GITHUB_WORKFLOW_REF: 'someone/else/.github/workflows/whimwren-migrate-on-main.yml@refs/heads/main' }, 'GITHUB_REPOSITORY'],
    [{ GH_TOKEN: '' }, 'GH_TOKEN'],
    [{ GITHUB_SHA: 'nothex' }, 'GITHUB_SHA'],
    [{ EXPECTED_RELEASE_SHA: 'd'.repeat(40) }, 'EXPECTED_RELEASE_SHA'],
  ];
  for (const [over, field] of cases) {
    assert.throws(() => fleetSubject(push(over)), e => { assert.equal(e.code, 'FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED'); assert.ok(fields(e).includes(field), `${field}: ${fields(e)}`); return true; }, field);
  }
});

test('Owner 的 dispatch 照旧放行；非 Owner 的 dispatch（含 github-actions[bot]）、触发人不是 Owner、提交不是被钉的那个都拒', () => {
  assert.deepEqual(fleetSubject(dispatch()), { commit: C, via: 'dispatch' });
  for (const over of [{ GITHUB_ACTOR: 'github-actions[bot]', GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]' }, { GITHUB_ACTOR: 'intruder' },
    { GITHUB_TRIGGERING_ACTOR: 'intruder' }, { GITHUB_SHA: 'e'.repeat(40) }, { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_REF: 'refs/heads/whimwren-test/x' }]) {
    assert.throws(() => fleetSubject(dispatch(over)), { code: 'FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED' }, JSON.stringify(over));
  }
  assert.throws(() => fleetSubject(dispatch({ GITHUB_ACTOR: 'intruder', GITHUB_TRIGGERING_ACTOR: 'intruder', GITHUB_REF: 'refs/heads/whimwren-test/x' })),
    e => { assert.deepEqual(fields(e), ['GITHUB_ACTOR', 'GITHUB_REF', 'GITHUB_TRIGGERING_ACTOR']); return true; });
});

test('其他事件（schedule、pull_request）一律拒', () => {
  for (const event of ['schedule', 'pull_request', 'workflow_run', undefined]) {
    assert.throws(() => fleetSubject(push({ GITHUB_EVENT_NAME: event })), { code: 'FLEET_RELEASE_WORKFLOW_SUBJECT_REFUSED' }, String(event));
  }
});
