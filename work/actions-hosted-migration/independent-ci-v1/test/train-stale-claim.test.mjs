// 674630b7 缺陷 2：批进了 waiting_checks 之后成员认领失效，服务端对 required_run_register 答 ci_work_lease_stale
// （按批成员判）。回复被忽略时运行永远登记不上，批无声空等；应当拍按 PR_NOT_OPEN_OR_CHANGED 作废、成员留队。
import test from 'node:test';
import assert from 'node:assert/strict';
import { NOW, EXECUTOR, MEMBERS, world, hostedTick } from './train-world.mjs';
import * as hostedEntry from '../../../../scripts/ci/whimwren-train-hosted.mjs';

const two = [MEMBERS[0], MEMBERS[1]];
const stale = { status: 'rejected', error_code: 'ci_work_lease_stale' };

// 先走一拍到 waiting_checks；之后的拍里服务端拒登记（cleanupReply 给了就连作废也拒）。
async function staleBatch(t, { cleanupReply = null } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  const w = world({ app: EXECUTOR, members: two });
  const server = w.server;
  // 只有认领失效的那一批被拒：真服务端组批时同样核成员（batch_reserve），重组进来的是重新准入过的成员。
  let invalid = true;
  w.server = async payload => {
    if (invalid && payload.action === 'required_run_register') return stale;
    if (payload.action === 'batch_cleanup') {
      if (cleanupReply) return cleanupReply;
      invalid = false;
    }
    return server(payload);
  };
  await hostedTick(w, [], { strictLog: false });
  w.finish(w.refs.staging, 'green');
  t.mock.timers.tick(30_000);
  const result = await hostedTick(w, [], { strictLog: false, full: true });
  return { w, result, lines };
}

test('成员认领失效：当拍作废、成员留队、不踢人、告警', async t => {
  const { w, result, lines } = await staleBatch(t);
  assert.deepEqual(w.effects.cleanups, [['PR_NOT_OPEN_OR_CHANGED', null]]);
  assert.deepEqual(w.effects.returned, []);
  assert.deepEqual(w.effects.kicked, []);
  assert.equal(lines.filter(line => line.startsWith('::warning::TRAIN_MEMBERS_STALE')).length, 1, JSON.stringify(lines));
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

test('成员认领失效且作废也被拒：这一拍判红，不无声停住', async t => {
  const { result } = await staleBatch(t, { cleanupReply: { status: 'rejected', error_code: 'ci_effect_unknown' } });
  assert.match(String(hostedEntry.hostedTickFailure(result)), /TRAIN_CLEANUP_REJECTED:ci_effect_unknown/);
});

// 674630b7：任何批命令回 ci_work_lease_stale（服务端按批成员判），都按 PR_NOT_OPEN_OR_CHANGED 作废、成员留队。
// 缺陷 2 只补了 required_run_register；这里是其余几处：二分、带处置理由的作废、重跑登记、暂存准备与发送。
const PROTECTED = '.github/workflows/whimwren-required-tests.yml';

// 只有认领失效的那一批被拒：refused(payload) 为真的命令答 stale，直到它被按 PR_NOT_OPEN_OR_CHANGED 作废。
function refusing(t, options, refused, { cleanupReply = null } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const lines = [], seen = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  const w = world({ app: EXECUTOR, ...options });
  const server = w.server;
  let invalid = true;
  w.server = async payload => {
    if (payload.action === 'batch_cleanup' && payload.reason === 'PR_NOT_OPEN_OR_CHANGED') {
      if (cleanupReply) return cleanupReply;
      invalid = false;
    } else if (invalid && refused(payload)) { seen.push(payload.action); return stale; }
    return server(payload);
  };
  return { w, lines, seen };
}
const tick = (w, extra = {}) => hostedTick(w, [], { strictLog: false, full: true, ...extra });

async function afterChecks(t, verdict, members, refused, opts) {
  const run = refusing(t, { members }, refused, opts);
  await tick(run.w);
  run.w.finish(run.w.refs.staging, verdict);
  t.mock.timers.tick(30_000);
  return { ...run, result: await tick(run.w) };
}

function assertDropped({ w, result, lines, seen }, action, { red = null } = {}) {
  assert.ok(seen.includes(action), `服务端没收到 ${action}: ${seen}`);
  assert.deepEqual(w.effects.cleanups, [['PR_NOT_OPEN_OR_CHANGED', null]]);
  assert.deepEqual(w.effects.returned, []);
  assert.deepEqual(w.effects.kicked, []);
  assert.equal(lines.filter(line => line.startsWith('::warning::TRAIN_MEMBERS_STALE')).length, 1, JSON.stringify(lines));
  if (red) assert.match(String(hostedEntry.hostedTickFailure(result)), red);
  else assert.equal(hostedEntry.hostedTickFailure(result), null);
}

test('二分被拒 stale：当拍作废、成员留队', async t => {
  assertDropped(await afterChecks(t, 'red', two, p => p.action === 'batch_bisect'), 'batch_bisect');
});

test('单成员终结红的踢出被拒 stale：改按成员失效作废', async t => {
  // 踢出被拒的同一个码也可能来自证据条件不符：照常作废，但这一拍留红，坏 PR 踢不出去时看得见。
  assertDropped(await afterChecks(t, 'red', [MEMBERS[0]], p => p.reason === 'TRAIN_LANDING_CHECK_FAILED'), 'batch_cleanup',
    { red: /TRAIN_KICKOUT_STALE/ });
});

for (const action of ['required_run_recovery_reserve', 'required_run_recovery_send']) {
  test(`${action} 被拒 stale：当拍作废`, async t => {
    // reserve 被拒时真服务端的 send 同样拒（同一条成员判据）。
    const refused = p => p.action === action || action === 'required_run_recovery_reserve' && p.action === 'required_run_recovery_send';
    assertDropped(await afterChecks(t, 'unsettled', two, refused), action);
  });
}

test('封批被拒 stale：按成员失效作废，不记成链对不上', async t => {
  const run = refusing(t, { members: two }, p => p.action === 'batch_seal');
  assertDropped({ ...run, result: await tick(run.w) }, 'batch_seal');
});

test('重跑结果回报被拒 stale：当拍作废，不记成无结论', async t => {
  const run = refusing(t, { members: two }, p => p.action === 'required_run_recovery_observe');
  await tick(run.w);
  run.w.finish(run.w.refs.staging, 'unsettled');
  t.mock.timers.tick(30_000);
  await tick(run.w);
  run.w.finish(run.w.refs.staging, 'green');
  t.mock.timers.tick(30_000);
  assertDropped({ ...run, result: await tick(run.w) }, 'required_run_recovery_observe');
});

for (const action of ['staging_prepare', 'staging_send']) {
  test(`${action} 被拒 stale：当拍作废`, async t => {
    const run = refusing(t, { members: two }, p => p.action === action);
    assertDropped({ ...run, result: await tick(run.w) }, action);
  });
}

test('受保护文件退回被拒 stale：改按成员失效作废，不踢人', async t => {
  const run = refusing(t, { members: [MEMBERS[0]], paths: { 41: [PROTECTED] },
    headFiles: { 41: { [PROTECTED]: 'blob h41' } }, mainFiles: { [PROTECTED]: 'blob changed on main' } },
  p => p.reason === 'FRONT_NEEDS_MAIN_MERGE');
  const result = await tick(run.w, { layerOfPaths: () => 'protected' });
  // 同一拍作废后即重组：重新准入过的那一批照常按受保护文件退回，所以只核对第一次作废。
  assert.ok(run.seen.includes('batch_cleanup'));
  assert.deepEqual(run.w.effects.cleanups[0], ['PR_NOT_OPEN_OR_CHANGED', null]);
  assert.equal(run.lines.filter(line => line.startsWith('::warning::TRAIN_MEMBERS_STALE')).length, 1, JSON.stringify(run.lines));
  assert.equal(hostedEntry.hostedTickFailure(result), null);
});

test('批自身失效（作废也被拒）：这一拍判红', async t => {
  const { result } = await afterChecks(t, 'red', two, p => p.action === 'batch_bisect',
    { cleanupReply: { status: 'rejected', error_code: 'ci_effect_unknown' } });
  assert.match(String(hostedEntry.hostedTickFailure(result)), /TRAIN_CLEANUP_REJECTED:ci_effect_unknown/);
});
