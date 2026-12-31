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
