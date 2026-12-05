// The status snapshot (resident quota redesign v0.6 + §9, phase 1, item 7): replaced whole, writtenAt refreshed by a
// timer (not only when the content changes), and what the executor reports into it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { STATUS_CONTRACT, StatusBoard, StatusFile, parseStatus, readStatus, startStatusTimer } from '../src/status.mjs';
import { HEAD, executorFixture, fakeEngine, rawPolicy, tempRoot, triggerBytes } from './helpers.mjs';

// PR-A (task 53326f79, plan S8 癸′-2 2.1): the generation-16 train view (front readiness, full pending, background pending, the
// maintenance extra counters) belonged to the merge train, which the slimmed resident no longer runs. The fields are gone with it,
// so the case that pinned them is deleted; what the server still reads (train.enabled and the last run) is covered by the frozen
// channel's own test (old-path-freeze-plane.test.mjs).

test('C2 status carries observations without promoting held to ACTIVE or altering existing mode', () => {
  const b = new StatusBoard({ clock: () => Date.parse('2026-10-25T00:00:00Z') });
  const probe = { at: '2026-10-25T00:00:00.000Z', result: 'held', failures: 0, failingSince: null };
  // PR-A (task 53326f79): the role probe went with the old road; the slimmed board reports STANDBY and never promotes an
  // observation into a mode of its own.
  b.setRoleProbe('fixture-node', probe); assert.equal(b.content.node.mode, 'STANDBY');
  b.update({ node: { name: 'fixture-node', mode: 'STANDBY', probe: null } }); b.setRoleProbe('fixture-node', probe);
  const parsed = parseStatus(Buffer.from(JSON.stringify(b.snapshot())));
  assert.equal(parsed.node.mode, 'STANDBY'); assert.equal(parsed.node.probe.result, 'held');
});

test('C3 status /6: node carries name, source, mode and probe; setNode keeps the probe; /5 is read, others are refused', () => {
  assert.equal(STATUS_CONTRACT, 'clued.independent-ci.resident-status/8');
  const b = new StatusBoard({ clock: () => Date.parse('2026-10-29T00:00:00Z') });
  const probe = { at: '2026-10-29T00:00:00.000Z', result: 'not-held', failures: 0, failingSince: null };
  assert.equal(b.setNode('fixture-node', 'ab'.repeat(32), 'UNCERTAIN'), true);
  // PR-A (task 53326f79): the slimmed board writes node.probe.at once at start-up (the frozen upgrader reads it, machine.mjs:389),
  // so a fresh board carries that probe rather than null.
  assert.deepEqual(b.content.node, { name: 'fixture-node', source: 'abababababab', mode: 'UNCERTAIN',
    probe: { at: Date.parse('2026-10-29T00:00:00Z'), result: 'not-held', failures: 0, failingSince: null } });
  b.setRoleProbe('fixture-node', probe);
  assert.equal(b.setNode('fixture-node', 'ab'.repeat(32), 'STANDBY'), true);
  assert.deepEqual(b.content.node, { name: 'fixture-node', source: 'abababababab', mode: 'STANDBY', probe }, 'the probe stays through a mode change');
  assert.equal(b.setNode('fixture-node', 'ab'.repeat(32), 'STANDBY'), false, 'nothing changed');
  assert.equal(b.setNode('Bad Name', 'ab'.repeat(32), 'ACTIVE'), false);
  assert.equal(b.setNode('fixture-node', 'ab'.repeat(32), 'LEADER'), false);
  assert.equal(b.setNode('fixture-node', 'not-a-sha', 'ACTIVE'), true);
  assert.equal(b.content.node.source, null, 'a source that is no sha-256 is not shown');
  b.setNode('fixture-node', 'ab'.repeat(32), 'STANDBY');
  const parsed = parseStatus(Buffer.from(JSON.stringify(b.snapshot())));
  assert.deepEqual([parsed.node.name, parsed.node.source, parsed.node.mode, parsed.node.probe.result], ['fixture-node', 'abababababab', 'STANDBY', 'not-held']);
  const { versions, timing, ...v6 } = b.snapshot();
  const old = { ...v6, contract: 'clued.independent-ci.resident-status/5' };
  assert.equal(parseStatus(Buffer.from(JSON.stringify(old))).node.mode, 'STANDBY', 'the file of the executor that ran before the install');
  for (const contract of ['clued.independent-ci.resident-status/4', 'clued.independent-ci.resident-status/9', 'x']) {
    assert.throws(() => parseStatus(Buffer.from(JSON.stringify({ ...b.snapshot(), contract }))), { code: 'STATUS_REFUSED' }, contract);
  }
});

test('status board: fixed shape, state since only moves on a change, outcomes newest first per head, bounded', () => {
  let now = Date.parse('2026-10-22T08:00:00Z');
  const b = new StatusBoard({ clock: () => now, pid: 7 });
  const s0 = b.snapshot();
  assert.deepEqual(Object.keys(s0).sort(), ['backfill', 'breaker', 'changedAt', 'contract', 'current', 'executor', 'halt', 'intakePause', 'limits', 'node', 'notices', 'paused', 'pending', 'pid', 'queue', 'recent', 'timing', 'train', 'versions', 'writtenAt']);
  assert.equal(s0.contract, STATUS_CONTRACT);
  now += 1000;
  assert.equal(b.setState('IDLE'), true);
  const since = b.content.executor.since;
  now += 1000;
  assert.equal(b.setState('IDLE'), false, 'same state, same since');
  assert.equal(b.content.executor.since, since);
  assert.equal(b.setState('DEFERRED', 'DAILY_BATCH_LIMIT'), true);
  assert.equal(b.content.executor.reason, 'DAILY_BATCH_LIMIT');
  assert.throws(() => b.setState('SOMETHING'), { code: 'STATUS_STATE_INVALID' });
  b.outcome({ pr: 1, headSha: HEAD, outcome: 'FAILED_CLEAN', code: 'STAGE_CHILD_REFUSED', klass: 'unmapped-stage-1', retry: 'new-commit' });
  b.outcome({ pr: 1, headSha: HEAD, outcome: 'COMPLETED' });
  assert.equal(b.content.recent.length, 1, 'one entry per (PR, head, attempt)');
  assert.equal(b.content.recent[0].outcome, 'COMPLETED');
  assert.equal(b.outcome({ pr: 1, headSha: 'not-a-sha', outcome: 'COMPLETED' }), false);
  for (let i = 0; i < 80; i++) b.outcome({ pr: 100 + i, headSha: HEAD, outcome: 'IGNORED', code: 'free text is dropped' });
  assert.equal(b.content.recent.length, 50);
  assert.equal(b.content.recent[0].code, null);
  b.setPending([{ pr: 3, headSha: HEAD, baseSha: HEAD, deferred: 'DAILY_BATCH_LIMIT' }, { pr: 4, headSha: HEAD, baseSha: HEAD }]);
  assert.deepEqual(b.content.pending.map(p => [p.pr, p.position, p.deferred]), [[3, 1, 'DAILY_BATCH_LIMIT'], [4, 2, null]]);
});

test('status file: replaced whole (no leftover temporary file); the companion parses it back', async t => {
  const root = await tempRoot(t);
  await fs.mkdir(path.join(root, 'state'));
  let now = Date.parse('2026-10-22T08:00:00Z');
  const b = new StatusBoard({ clock: () => now });
  const file = new StatusFile(path.join(root, 'state', 'status.json'));
  await file.write(b.snapshot());
  b.setState('RUNNING');
  b.setCurrent({ key: 'a'.repeat(64), pr: 884, headSha: HEAD, baseSha: HEAD, attempt: 1, stage: 3, phase: 'stage' });
  now += 5000;
  await file.write(b.snapshot());
  assert.deepEqual(await fs.readdir(path.join(root, 'state')), ['status.json']);
  const s = await readStatus(root);
  assert.equal(s.executor.state, 'RUNNING');
  assert.deepEqual([s.current.pr, s.current.stage], [884, 3]);
  assert.equal(s.writtenAt, now);
  assert.throws(() => parseStatus(Buffer.from(JSON.stringify({ ...b.snapshot(), contract: 'x' }))), { code: 'STATUS_REFUSED' });
  assert.throws(() => parseStatus(Buffer.from(JSON.stringify({ ...b.snapshot(), extra: 1 }))), { code: 'STATUS_REFUSED' });
});

test('the timer rewrites writtenAt even when nothing changed (a 45-minute stage is no stopped executor)', async t => {
  const root = await tempRoot(t);
  let now = Date.parse('2026-10-22T08:00:00Z');
  const b = new StatusBoard({ clock: () => now });
  b.setState('RUNNING');
  let fire = null;
  const timer = startStatusTimer({ board: b, file: new StatusFile(path.join(root, 'status.json')), intervalMs: 15_000, schedule: (fn, ms) => { fire = fn; return { ms }; }, cancel: () => { fire = null; } });
  await timer.flush();
  const first = JSON.parse(await fs.readFile(path.join(root, 'status.json'), 'utf8'));
  now += 45 * 60_000;
  assert.equal(await fire(), true, 'the timer callback writes');
  const later = JSON.parse(await fs.readFile(path.join(root, 'status.json'), 'utf8'));
  assert.equal(later.changedAt, first.changedAt, 'nothing changed');
  assert.equal(Date.parse(later.writtenAt) - Date.parse(first.writtenAt), 45 * 60_000, 'but writtenAt moved');
  timer.stop();
  assert.equal(fire, null);
  // a failing write never escapes the timer
  const broken = startStatusTimer({ board: b, file: { write: async () => { throw new Error('disk'); } }, schedule: () => ({}), cancel: () => {} });
  assert.equal(await broken.flush(), false);
});

// PR-A (task 53326f79, plan S8 癸′-2 2.1): the case that drove the executor's batch into the board (its stage, its recent outcomes,
// the queue generation, the HALT latch and the daily limit) went with the executor; helpers.mjs no longer builds that fixture and the
// slimmed board opens no batch. The status fields the server still reads are covered by old-path-heartbeat.test.mjs and the frozen
// channel's freeze-plane test.

test('外部只读句柄导致的状态陈旧可见，释放后恢复；短暂争用同轮完成', { skip: process.platform !== 'win32' }, async t => {
  const root = await tempRoot(t), state = path.join(root, 'state'), name = path.join(state, 'status.json');
  await fs.mkdir(state);
  const observation = Date.parse('2026-11-27T06:00:00Z');
  let now = observation - 6 * 60_000;
  const board = new StatusBoard({ clock: () => now }), events = [];
  const bin = path.join(root, 'bin'), windowsHost = path.join(bin, 'ResidentServiceHost.exe');
  await fs.mkdir(bin);
  const fw = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const build = spawnSync(path.join(fw, 'csc.exe'), ['/nologo', '/noconfig', '/target:exe', '/out:' + windowsHost,
    ...['System', 'System.Core', 'System.ServiceProcess'].map(n => '/reference:' + path.join(fw, n + '.dll')),
    fileURLToPath(new URL('../windows/ResidentServiceHost.cs', import.meta.url))], { encoding: 'utf8', windowsHide: true });
  assert.equal(build.status, 0, build.stdout);
  const timer = startStatusTimer({ board, file: new StatusFile(name, { windowsHost }), report: event => events.push(event),
    schedule: () => ({}), cancel: () => {} });
  assert.equal(await timer.flush(), true);
  const original = await fs.readFile(name);
  const holder = async share => {
    const script = "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:FIXTURE_STATUS,'Open','Read','" + share
      + "');try{[Console]::WriteLine('ready');[Console]::ReadLine() | Out-Null}finally{$f.Dispose()}";
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, env: { ...process.env, FIXTURE_STATUS: name } });
    const end = once(child, 'close');
    const ready = once(child.stdout, 'data').then(([b]) => b.toString().trim());
    const release = async () => { if (!child.stdin.writableEnded) child.stdin.end('\n'); await end; };
    try { assert.equal(await Promise.race([ready, end]), 'ready'); }
    catch (error) { await release(); throw error; }
    return release;
  };
  now = observation;
  board.setState('IDLE');
  const release = await holder('ReadWrite');
  try {
    assert.equal(await timer.flush(), false);
    assert.deepEqual(await fs.readFile(name), original);
    assert.equal(await timer.flush(), false);
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].code, events[0].attempts, events[0].nativeCode], ['STATUS_WRITE_STALE', 5, 32]);
    assert.deepEqual(await fs.readdir(state), ['status.json']);
    assert.ok((await readStatus(root, () => now)).notices.some(n => n.code === 'STATUS_SNAPSHOT_STALE'));
  } finally { await release(); }
  assert.equal(await timer.flush(), true);
  assert.deepEqual(events.map(e => e.code), ['STATUS_WRITE_STALE', 'STATUS_WRITE_RECOVERED']);
  assert.ok(!(await readStatus(root, () => now)).notices.some(n => n.code === 'STATUS_SNAPSHOT_STALE'));
  const short = await holder('ReadWrite');
  const delays = [];
  const recoveringFile = new StatusFile(name, { wait: async ms => { delays.push(ms); await short(); } });
  try { await recoveringFile.write(board.snapshot()); assert.deepEqual(delays, [25]); }
  finally { await short(); }
  const shared = await holder('ReadWrite, Delete');
  try { assert.equal(await timer.flush(), true); } finally { await shared(); }
});
