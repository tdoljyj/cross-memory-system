// 674630b7：批内必需检查全绿超过 TRAIN_GREEN_NOT_LANDED_AFTER_MS 仍没落地时要叫醒（这一拍判红），不能一直报绿。
import test from 'node:test';
import assert from 'node:assert/strict';
import { NOW, EXECUTOR, MEMBERS, world, hostedTick } from './train-world.mjs';
import { sharedBatchEffects } from '../src/independent-control-checks-v2/train-maintenance.mjs';
import { hostedTickFailure } from '../../../../scripts/ci/whimwren-train-hosted.mjs';

// 假环境的 compare 把任何提交都答成“包含”；真 GitHub 对还没进 main 的 S 答 behind。
function notYetInMain(w, testSha) {
  const compare = w.github.readCompare;
  w.github.readCompare = async (base, head) => base === testSha && head === w.refs.main
    ? { baseSha: base, headSha: head, status: 'behind', behindBy: 1, mergeBaseSha: head } : compare(base, head);
}

// recheckPending：组批步看到全绿，落地前复核却读到某项必需检查还在跑（转绿之后一直落不成的一种）。
async function greenBatch(t, idleMs, { recheckPending = false, stillRunning = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  t.mock.method(console, 'log', () => {});
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, [], { strictLog: false });
  const testSha = w.refs.staging;
  notYetInMain(w, testSha);
  w.finish(testSha, 'green');
  t.mock.timers.tick(idleMs);
  let reads = 0;
  const github = !recheckPending && !stillRunning ? w.github : { ...w.github, readChecks: async sha => {
    const inventory = await w.github.readChecks(sha);
    if (sha !== testSha || (++reads <= 3 && !stillRunning)) return inventory;
    return { ...inventory, checks: inventory.checks.map(check => check.name !== 'ci-suites' ? check
      : { ...check, status: 'in_progress', conclusion: null }) };
  } };
  return hostedTick(w, [], { strictLog: false, full: true, github });
}

test('转绿不久落不成：照旧算等待，不叫醒', async t => {
  const result = await greenBatch(t, 30_000, { recheckPending: true });
  assert.equal(result.reason, 'TRAIN_LANDING_CHECKS_PENDING');
  assert.equal(result.facts.greenStale, undefined);
  assert.equal(hostedTickFailure(result), null);
});

test('超过时限但必需检查还在跑：不叫醒', async t => {
  const result = await greenBatch(t, 40 * 60_000, { stillRunning: true });
  assert.equal(result.facts.greenStale, undefined);
});

test('全绿超过时限仍落不成：带上 PR 和分钟数，这一拍判红', async t => {
  const result = await greenBatch(t, 40 * 60_000, { recheckPending: true });
  assert.equal(result.reason, 'TRAIN_LANDING_CHECKS_PENDING');
  assert.match(String(result.facts.greenStale), /^TRAIN_GREEN_NOT_LANDED:pr=\d+:minutes=\d+$/);
  assert.equal(hostedTickFailure(result), result.facts.greenStale);
});

test('全绿超过时限但这一拍落成了：不叫醒', async t => {
  const result = await greenBatch(t, 40 * 60_000);
  assert.equal(result.facts.greenStale, undefined);
  assert.equal(hostedTickFailure(result), null);
});

test('全绿超过时限而这一拍停在可等待的原因上：判红', () => {
  const greenStale = 'TRAIN_GREEN_NOT_LANDED:pr=1:minutes=40';
  const result = { stage10: 'OPEN_FRONT_BATCH', stage8: 'BLOCKED', reason: 'TRAIN_LANDING_CHECKS_PENDING', facts: { greenStale } };
  assert.equal(hostedTickFailure(result), greenStale);
  assert.equal(hostedTickFailure({ ...result, facts: {} }), null);
});

// 落地发出后结果不明（landIntent 报错、引用没动）：之后每拍走对账分支提前返回，也要叫醒；对账时发现已落成则不叫醒。
async function unknownLanding(t, { applied, lateMainMoved = false }) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  t.mock.method(console, 'log', () => {});
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, [], { strictLog: false });
  w.finish(w.refs.staging, 'green');
  // 假服务器不看 observation、对账一律记已落；真服务端没有观察到落地时保持未定。
  const server = w.server;
  // 同一场景里清批也被拒，旧批留到最后一步，叫不叫醒才看得出来。
  w.server = async command => lateMainMoved && command.action === 'batch_cleanup' ? { status: 'rejected', error_code: 'ci_batch_busy' }
    : command.action === 'landing_reconcile' && (lateMainMoved || !command.observation)
    ? { state: 'sent', effect_key: command.effect_key } : server(command);
  const landing = { ...w.landing, landIntent: async intent => {
    if (applied) await w.landing.landIntent(intent);
    throw new Error('network');
  } };
  // lateMainMoved：落地已进 main，但对账一直没记上，之后 main 又前进了（S 是 main 的祖先）。
  const testSha = w.refs.staging;
  if (!lateMainMoved) notYetInMain(w, testSha);
  const later = 'f'.repeat(40);
  const github = !lateMainMoved ? w.github : { ...w.github,
    readBranchHead: async name => name === 'main' ? { ...await w.github.readBranchHead(name), sha: later } : w.github.readBranchHead(name),
    readCompare: async (base, head) => base === testSha && head === later
      ? { baseSha: base, headSha: head, status: 'ahead', behindBy: 0, mergeBaseSha: base } : w.github.readCompare(base, head) };
  await hostedTick(w, [], { strictLog: false, full: true, landing }).catch(() => {});
  t.mock.timers.tick(40 * 60_000);
  return hostedTick(w, [], { strictLog: false, full: true, landing, github });
}

test('落地结果不明、批一直绿着没进 main：叫醒', async t => {
  const result = await unknownLanding(t, { applied: false });
  assert.match(String(result.facts.greenStale), /^TRAIN_GREEN_NOT_LANDED:pr=\d+:minutes=\d+$/);
});

test('落地报错但其实已落成：对账认出，不叫醒', async t => {
  const result = await unknownLanding(t, { applied: true });
  assert.equal(result.facts.greenStale, undefined);
  assert.equal(hostedTickFailure(result), null);
});

test('已进 main、之后 main 又前进了：不叫醒', async t => {
  const result = await unknownLanding(t, { applied: true, lateMainMoved: true });
  assert.equal(result.facts.greenStale, undefined);
});

test('成员一直观察不齐（PR 读不确认）：叫醒', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  t.mock.method(console, 'log', () => {});
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  await hostedTick(w, [], { strictLog: false });
  notYetInMain(w, w.refs.staging);
  w.finish(w.refs.staging, 'green');
  t.mock.timers.tick(40 * 60_000);
  const github = { ...w.github, readPullRequest: async pr => ({ ...await w.github.readPullRequest(pr), number: -1 }) };
  const result = await hostedTick(w, [], { strictLog: false, full: true, github });
  assert.match(String(result.facts.greenStale), /^TRAIN_GREEN_NOT_LANDED:pr=\d+:minutes=\d+$/);
});

// 分钟数按最后一个转绿的必需检查算；别的 App 的同名检查不算数。
test('转绿时刻取必需检查里最晚完成的、只认钉住的 App', async () => {
  const testSha = 'a'.repeat(40);
  const rules = [{ type: 'required_status_checks', parameters: { required_status_checks:
    [{ context: 'one', integration_id: 15368 }, { context: 'two', integration_id: 15368 }] } }];
  const check = (id, name, minute, app = 15368) => ({ id, name, head_sha: testSha, app: { id: app }, status: 'completed',
    conclusion: 'success', completed_at: `2026-01-01T00:${minute}:00Z` });
  const github = { readBranchRules: async () => ({ complete: true, rules }),
    readChecks: async () => ({ complete: true, checks: [check(1, 'one', '10'), check(2, 'two', '20'), check(3, 'two', '50', 999)] }) };
  const effects = sharedBatchEffects({ flat: {}, github });
  assert.equal(await effects.greenSince({ testSha }), Date.parse('2026-01-01T00:20:00Z'));
});
