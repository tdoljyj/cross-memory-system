// The intake pause (resident primary/standby design v0.4 §5.4 step 1, §9 C6; Task 6444f88a; DESIGN §20): any Owner
// session may hold new batches for at most two hours; a batch in flight or at a parking point goes on; the latest word
// of each holder counts; the status shows it; it is neither PAUSE nor the drain.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { INTAKE_PAUSE_CONTRACT, INTAKE_PAUSE_FILE, INTAKE_PAUSE_MAX_MS, INTAKE_RESUME_CONTRACT, INTAKE_HOLDS_MAX, IntakePause, UNREADABLE_HOLDER,
  intakePauseRequest, intakeResumeRequest, readIntakePause, validateIntakeRequest } from '../src/intake-pause.mjs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { POLICY_CONTRACT_V8, TRAIN_DEFAULTS } from '../src/policy.mjs';
import { StatusBoard, parseStatus } from '../src/status.mjs';
import { until } from '../../../scripts/ci/test-clock-guard.mjs';
import { drainRequest, inspect, resumeRequest, writeOwnerRequest } from '../tools/rearm-tool.mjs';
import { BASE, HEAD, SOURCE, WINDOWS_CLEAN, executorFixture, fakeCompanion, fakeEngine, rawPolicy, tempRoot, triggerBytes } from './helpers.mjs';
import { TRAIN_CONTROL_TIMING, TRAIN_FAILURE, TRAIN_PROTOCOL_VERSION } from '../../actions-hosted-migration/independent-ci-v1/src/merge-train-v2-contract.mjs';

const MIN = 60_000;
const T0 = Date.parse('2026-10-23T05:00:00Z');
const SHA = n => String(n).repeat(64).slice(0, 64);
const iso = ms => new Date(ms).toISOString();

async function store(t, now = T0) {
  const dir = await tempRoot(t);
  let time = now;
  const clock = () => time;
  const p = await IntakePause.open(dir, clock);
  return { dir, p, clock, advance: ms => { time += ms; } };
}
// apply + save, as the executor does.
async function take(s, request, sha = SHA(1)) {
  const { data, result } = s.p.apply(request, sha);
  await s.p.save(data);
  return result;
}
const codeOf = fn => { try { fn(); return null; } catch (e) { return e.code; } };
const OWNER = 'S-1-5-21-1-2-3-1001';
const H = n => String(n).repeat(40).slice(0, 40);
const subject = (o = {}) => ({ repo: 'tdoljyj/cross-memory-system', pr: 884, headSha: HEAD, baseSha: BASE, sourceManifestSha256: SOURCE, attempt: 1, ...o });
const stagesRun = engine => engine.calls.filter(c => c[0] === 'stage').map(c => c[1]);
const receiptTypes = async f => (await fs.readdir(path.join(f.root, 'state', 'receipts'))).map(n => n.replace(/^\d+-|\.json$/g, ''));
const pick = r => [r.state, r.reason ?? null];
const json = v => Buffer.from(JSON.stringify(v));
function trainPolicy(protocolVersion) {
  const base = rawPolicy();
  return { ...base, contract: POLICY_CONTRACT_V8, train: { ...base.train, ...TRAIN_DEFAULTS, protocolVersion } };
}
// Stage 8 not ready (park.test.mjs): the batch rests at parking point B; then stage 8 succeeds.
const notReady = code => ({ ok: false, code, proof: WINDOWS_CLEAN, brokerNoLaunch: false,
  outcome: { status: 'BLOCKED', reason: code, sideEffects: 0, mayHavePublished: false, diagnostic: null, scheduling: { ciRetryAfter: null, mergeQueue: { entered: false, state: null, position: null } }, safeToRerun: false } });
function stage8Engine(answers) {
  const engine = fakeEngine();
  const base = engine.runStage;
  let i = 0;
  engine.runStage = async (batch, stage, o) => (stage.number === 8 && i < answers.length ? (engine.calls.push(['stage', 8]), answers[i++]) : base(batch, stage, o));
  return engine;
}

// 已删：原 65-295 行的常驻执行器集成用例（协议 1 双活、train v2 交接/租约、片 5 审查 1/4/5 等）都要 executorFixture
// （executor.mjs / ledger.mjs / queue.mjs）驱动；这些模块随常驻执行器在 PR-A 删除。intake-pause.mjs 自身的请求形状、
// 持有者、时钟与状态视图照旧在下面各用例里覆盖。


// (其余常驻执行器集成用例已在上面说明并删除。)


test('the request shapes: a holder, 1 to 120 minutes, a reason, its own time and nonce; nothing else', () => {
  const ok = intakePauseRequest({ holder: 'owner', minutes: 120, reason: 'switch to company-01' }, () => T0);
  assert.equal(ok.contract, INTAKE_PAUSE_CONTRACT);
  assert.equal(validateIntakeRequest(ok).requestedAtMs, T0);
  assert.equal(intakeResumeRequest({ holder: 'dual-active', reason: 'lock released' }, () => T0).contract, INTAKE_RESUME_CONTRACT);
  for (const [name, v] of [
    ['121 minutes', { ...ok, minutes: 121 }], ['0 minutes', { ...ok, minutes: 0 }], ['fractional', { ...ok, minutes: 1.5 }], ['text minutes', { ...ok, minutes: '60' }],
    ['holder with capitals', { ...ok, holder: 'Owner' }], ['holder too long', { ...ok, holder: 'a'.repeat(33) }], ['no reason', { ...ok, reason: '' }],
    ['reason too long', { ...ok, reason: 'x'.repeat(201) }], ['bad nonce', { ...ok, nonce: 'zz' }], ['bad time', { ...ok, requestedAt: 'soon' }],
    ['extra key', { ...ok, by: 'S-1-5-21-1-2-3-1001' }], ['resume with minutes', { ...ok, contract: INTAKE_RESUME_CONTRACT }],
    ['another contract', { ...ok, contract: 'clued.independent-ci.resident-pause/1' }], ['null', null], ['array', []],
  ]) assert.equal(codeOf(() => validateIntakeRequest(v)), 'INTAKE_REQUEST_REFUSED', name);
  assert.throws(() => intakePauseRequest({ minutes: 121, reason: 'r' }), { code: 'INTAKE_REQUEST_REFUSED' }, 'the tool refuses what the executor would');
});

test('a hold lasts the requested minutes, at most two hours from the executor clock, and runs out by itself', async t => {
  const s = await store(t);
  assert.equal(s.p.view(), null);
  const r = await take(s, intakePauseRequest({ minutes: 30, reason: 'maintenance' }, s.clock));
  assert.deepEqual(r, { kind: 'intake-paused', holder: 'owner', until: iso(T0 + 30 * MIN), renewed: false });
  assert.deepEqual(s.p.view(), { until: iso(T0 + 30 * MIN), holders: [{ holder: 'owner', since: iso(T0), until: iso(T0 + 30 * MIN) }] });
  // a request dated ahead (inside the skew) still ends two hours from the executor's clock at the latest
  const ahead = { ...intakePauseRequest({ holder: 'other', minutes: 120, reason: 'r' }, () => T0 + 4 * MIN) };
  assert.equal((await take(s, ahead, SHA(2))).until, iso(T0 + INTAKE_PAUSE_MAX_MS));
  s.advance(30 * MIN);
  assert.deepEqual(s.p.view().holders.map(h => h.holder), ['other'], 'the owner hold ran out at its until');
  const ran = s.p.settle();
  assert.deepEqual(ran.ended, [{ holder: 'owner', since: iso(T0), until: iso(T0 + 30 * MIN) }]);
  await s.p.save(ran.data);
  assert.equal(s.p.settle(), null, 'marked once');
  s.advance(90 * MIN);
  assert.equal(s.p.view(), null, 'nothing outlives two hours');
  // persisted: a restarted service reads the same state
  const again = await IntakePause.open(s.dir, s.clock);
  assert.deepEqual(again.data, s.p.data);
});

test('stale, future-dated and superseded requests change nothing', async t => {
  const s = await store(t);
  assert.equal(codeOf(() => s.p.apply(intakePauseRequest({ minutes: 60, reason: 'r' }, () => T0 - 61 * MIN), SHA(1))), 'INTAKE_PAUSE_REQUEST_EXPIRED');
  assert.equal(codeOf(() => s.p.apply(intakePauseRequest({ minutes: 60, reason: 'r' }, () => T0 + 6 * MIN), SHA(1))), 'INTAKE_REQUEST_CLOCK_SKEW');
  await take(s, intakePauseRequest({ minutes: 60, reason: 'newer' }, () => T0 - MIN));
  // an older word of the same holder (an out-of-order file, a replayed copy) is refused
  assert.equal(codeOf(() => s.p.apply(intakePauseRequest({ minutes: 120, reason: 'older' }, () => T0 - 2 * MIN), SHA(2))), 'INTAKE_REQUEST_SUPERSEDED');
  const same = intakeResumeRequest({ reason: 'r' }, () => T0 - MIN);
  assert.equal(codeOf(() => s.p.apply(same, SHA(3))), 'INTAKE_REQUEST_SUPERSEDED', 'the same instant is not later');
  // after a resume, an older pause request read late cannot revive the hold
  await take(s, intakeResumeRequest({ reason: 'done' }, s.clock), SHA(4));
  assert.equal(codeOf(() => s.p.apply(intakePauseRequest({ minutes: 60, reason: 'late file' }, () => T0 - 30_000), SHA(5))), 'INTAKE_REQUEST_SUPERSEDED');
  assert.equal(s.p.view(), null);
});

test('independent holders never cancel each other; renewals extend and a resume ends one', async t => {
  const s = await store(t);
  await take(s, intakePauseRequest({ holder: 'owner', minutes: 120, reason: 'planned switch' }, s.clock));
  s.advance(MIN);
  await take(s, intakePauseRequest({ holder: 'version-skew', minutes: 120, reason: 'different versions' }, s.clock), SHA(2));
  s.advance(MIN);
  assert.deepEqual(await take(s, intakeResumeRequest({ holder: 'version-skew', reason: 'versions match' }, s.clock), SHA(3)), { kind: 'intake-resumed', holder: 'version-skew', held: true });
  assert.deepEqual(s.p.view().holders.map(h => h.holder), ['owner'], 'the Owner pause stays');
  // Renewing the same holder changes its end but keeps its start.
  s.advance(MIN);
  await take(s, intakePauseRequest({ holder: 'version-skew', minutes: 120, reason: 'versions differ again' }, s.clock), SHA(4));
  s.advance(100 * MIN);
  const renewed = await take(s, intakePauseRequest({ holder: 'version-skew', minutes: 120, reason: 'renewal' }, s.clock), SHA(5));
  assert.equal(renewed.renewed, true);
  const dual = s.p.view().holders.find(h => h.holder === 'version-skew');
  assert.deepEqual([dual.since, dual.until], [iso(T0 + 3 * MIN), iso(T0 + 103 * MIN + INTAKE_PAUSE_MAX_MS)]);
  // a resume of a holder with nothing in force is accepted and says so
  assert.deepEqual(await take(s, intakeResumeRequest({ holder: 'nobody', reason: 'r' }, s.clock), SHA(6)), { kind: 'intake-resumed', holder: 'nobody', held: false });
});

test('at most eight holders: a new holder takes the place of the oldest ended one; resumes never take a place (review M2)', async t => {
  const s = await store(t);
  for (let i = 0; i < INTAKE_HOLDS_MAX; i++) await take(s, intakePauseRequest({ holder: `h${i}`, minutes: 1 + i, reason: 'r' }, s.clock), SHA(i % 10));
  assert.equal(codeOf(() => s.p.apply(intakePauseRequest({ holder: 'one-more', minutes: 1, reason: 'r' }, s.clock), SHA(9))), 'INTAKE_PAUSE_HOLDERS_FULL', 'eight in force: they hold anyway');
  s.advance(90_000);
  await s.p.save(s.p.settle().data);
  assert.deepEqual(s.p.data.holds.filter(h => h.ended === 'expired').map(h => h.holder), ['h0'], 'h0 ended (1 minute)');
  await take(s, intakePauseRequest({ holder: 'one-more', minutes: 1, reason: 'r' }, s.clock), SHA(9));
  assert.deepEqual(s.p.data.holds.map(h => h.holder).sort(), ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'one-more']);
  s.advance(INTAKE_PAUSE_MAX_MS);
  await s.p.save(s.p.settle().data);
  await take(s, intakePauseRequest({ holder: 'later', minutes: 1, reason: 'r' }, s.clock), SHA(8));
  assert.deepEqual(s.p.data.holds.map(h => h.holder), ['later'], 'ended holds older than two hours are dropped');
  // Resumes of holders never seen leave room for a new pause.
  const r = await store(t);
  for (let i = 0; i < 2 * INTAKE_HOLDS_MAX; i++) await take(r, intakeResumeRequest({ holder: `junk${i}`, reason: 'r' }, r.clock), SHA(i % 10));
  assert.equal(r.p.data.holds.length, 0);
  assert.equal((await take(r, intakePauseRequest({ holder: 'version-skew', reason: 'different versions' }, r.clock), SHA(1))).kind, 'intake-paused');
});

test('a clock that went back never stretches a hold beyond two hours', async t => {
  const s = await store(t);
  await take(s, intakePauseRequest({ minutes: 120, reason: 'r' }, s.clock));
  s.advance(-24 * 60 * MIN);
  assert.equal(s.p.view().until, iso(s.clock() + INTAKE_PAUSE_MAX_MS), 'counted from now');
  const next = s.p.settle();
  assert.deepEqual(next.ended, []);
  await s.p.save(next.data);
  assert.equal(s.p.data.holds[0].until, iso(s.clock() + INTAKE_PAUSE_MAX_MS), 'and written so');
});

test('a state file that does not validate is kept aside and holds for two hours (fail safe, bounded); the Owner may lift it', async t => {
  const dir = await tempRoot(t);
  const clock = () => T0;
  await fs.writeFile(path.join(dir, INTAKE_PAUSE_FILE), '{"contract":');
  const p = await IntakePause.open(dir, clock);
  assert.match(p.unreadable.keptAs, /^INTAKE-PAUSE\.unreadable-.*\.json$/);
  assert.equal((await fs.readFile(path.join(dir, p.unreadable.keptAs), 'utf8')), '{"contract":', 'kept, never deleted');
  assert.deepEqual(p.view(), { until: iso(T0 + INTAKE_PAUSE_MAX_MS), holders: [{ holder: UNREADABLE_HOLDER, since: iso(T0), until: iso(T0 + INTAKE_PAUSE_MAX_MS) }] });
  const reopened = await IntakePause.open(dir, clock);
  assert.equal(reopened.unreadable, null, 'the replacement is a valid state');
  const { data } = reopened.apply(intakeResumeRequest({ holder: UNREADABLE_HOLDER, reason: 'checked' }, () => T0 + 1), SHA(1), T0 + 1);
  await reopened.save(data);
  assert.equal(reopened.view(T0 + 1), null);
  assert.deepEqual((await readIntakePause(dir, clock)).view, null);
  await fs.writeFile(path.join(dir, INTAKE_PAUSE_FILE), JSON.stringify({ contract: 'x', holds: [] }));
  assert.deepEqual(await readIntakePause(dir, clock), { view: null, holds: null, unreadable: true, code: 'INTAKE_PAUSE_STATE_INVALID' }, 'the read-only tool never moves anything');
  assert.equal((await fs.readdir(dir)).filter(n => n.startsWith('INTAKE-PAUSE.unreadable-')).length, 1);
});

// ---- the executor ----
// 已删：本节 6 条“执行器里接新暂停怎么生效”的用例（Owner 会话、B 点批、PAUSE/drain 三态、两个持有者、被拒请求、状态读不出）
// 都要 executorFixture（executor.mjs / ledger.mjs / queue.mjs）驱动，随常驻执行器在 PR-A 删除；IntakePause 自己的规则
// 在上面各用例中有覆盖。



test('status.json /3 carries the holds a reader can rely on', () => {
  const now = T0;
  const b = new StatusBoard({ clock: () => now });
  b.update({ backfill: { complete: true, published: 0, unreadable: 0 }, intakePause: { until: iso(now + 90 * MIN), holders: [{ holder: 'owner', since: iso(now), until: iso(now + 90 * MIN) }] } });
  b.setPending([{ pr: 7, headSha: H(7), baseSha: BASE, eta: now + 20 * MIN }]);
  const status = parseStatus(Buffer.from(JSON.stringify(b.snapshot())));
  assert.deepEqual(status.intakePause, { until: now + 90 * MIN, holders: [{ holder: 'owner', since: now, until: now + 90 * MIN }] });
  // 已删：原来还要断言 pr-status.mjs#describe 的排队文本；pr-status.mjs 随常驻执行器在 PR-A 删除，
  // 读到的状态视图（上面一行）仍由 status.json 契约保持。
  // a reader keeps a hold whose times it cannot read, and drops holder names that do not fit
  const odd = parseStatus(Buffer.from(JSON.stringify({ ...b.snapshot(), intakePause: { until: 'later', holders: [{ holder: 'Owner!', until: 1 }, { holder: 'ok', since: null, until: null }] } })));
  assert.deepEqual(odd.intakePause, { until: null, holders: [{ holder: 'ok', since: null, until: null }] });
  assert.equal(parseStatus(Buffer.from(JSON.stringify({ ...b.snapshot(), intakePause: null }))).intakePause, null);
  const { intakePause, ...without } = b.snapshot();
  assert.throws(() => parseStatus(Buffer.from(JSON.stringify(without))), { code: 'STATUS_REFUSED' }, 'a /3 snapshot always has the key');
});

// 已删：Owner 工具集成、C6 审查各条（A 点批、attempt 2、M1、m4、PAUSE 下的到期）都要 executorFixture/ledger/queue 驱动，
// 随常驻执行器在 PR-A 删除；工具本身与其 --minutes/--holder 规则仍由下面的命令行用例覆盖。


test('the command line: --minutes takes 1 to 120 whole minutes; the request goes into requests\\', async t => {
  const root = await tempRoot(t);
  await fs.mkdir(path.join(root, 'requests'));
  const tool = fileURLToPath(new URL('../tools/rearm-tool.mjs', import.meta.url));
  const run = async (...args) => { try { const r = await promisify(execFile)(process.execPath, [tool, ...args]); return { code: 0, out: JSON.parse(r.stdout) }; } catch (e) { return { code: e.code, out: JSON.parse(e.stdout) }; } };
  const ok = await run('request-intake-pause', '--root', root, '--reason', 'upgrade', '--minutes', '45');
  assert.equal(ok.out.status, 'INTAKE_PAUSE_REQUESTED_SERVICE_WILL_HOLD_NEW_BATCHES');
  const files = await fs.readdir(path.join(root, 'requests'));
  const v = JSON.parse(await fs.readFile(path.join(root, 'requests', files[0]), 'utf8'));
  assert.deepEqual([v.contract, v.holder, v.minutes], [INTAKE_PAUSE_CONTRACT, 'owner', 45]);
  for (const m of ['1.5', '121', '0', 'x']) assert.deepEqual(await run('request-intake-pause', '--root', root, '--reason', 'r', '--minutes', m), { code: 1, out: { status: 'REFUSED', code: 'INTAKE_REQUEST_REFUSED' } }, m);
  assert.equal((await run('request-intake-resume', '--root', root, '--reason', 'done', '--holder', 'owner')).out.status, 'INTAKE_RESUME_REQUESTED');
  assert.equal((await run('request-intake-pause', '--root', root, '--reason', 'legacy', '--holder', 'dual-active')).code, 0);
  assert.equal((await run('request-intake-resume', '--root', root, '--reason', 'legacy', '--holder', 'dual-active')).code, 0);
  await fs.mkdir(path.join(root, 'config'));
  await fs.writeFile(path.join(root, 'config', 'policy.json'), JSON.stringify(trainPolicy(TRAIN_PROTOCOL_VERSION)));
  for (const command of ['request-intake-pause', 'request-intake-resume'])
    assert.deepEqual(await run(command, '--root', root, '--reason', 'legacy', '--holder', 'dual-active'), { code: 1, out: { status: 'REFUSED', code: 'INTAKE_HOLDER_RETIRED' } });
  assert.equal((await fs.readdir(path.join(root, 'requests'))).length, 4);
});
