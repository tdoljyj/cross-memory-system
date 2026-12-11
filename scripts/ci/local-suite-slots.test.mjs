// The local suite slot queue, as pure logic (task 7938efeb): a targeted run waits only behind targeted tickets and a
// whole-suite run only behind whole-suite tickets, and a queue line says who it waits behind. No child process, no clock:
// the ticket list, the host sample and the needs are all handed in.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SUITE_COMMANDS } from './ci-required-selection.mjs';
import { describeCapacityGap, suiteCapacityGaps } from './local-suite-capacity.mjs';
import * as slots from './local-suite-slots.mjs';

const GIB = 1024 ** 3;
// One entry of requestTickets' result. A name sorts like its ticket, as it does in the queue.
const entry = (ticket, over = {}) => ({ name: `request-${String(ticket ?? 0).padStart(3, '0')}`, pid: 1000 + (ticket ?? 0), start: 'aa',
  ticket, suite: 'ci-suites', targeted: false, holding: false, granted: false, drained: false, need: 8 * GIB, ...over });
const full = (ticket, over) => entry(ticket, { suite: 'clued-cloud', ...over });
const targeted = (ticket, over) => entry(ticket, { suite: 'clued-cloud', targeted: true, need: GIB / 2, ...over });
const me = (ticket, mode) => ({ ticket, name: `request-${String(ticket).padStart(3, '0')}`, mode, windows: true });

test('A: a targeted ticket is not held behind an un-granted whole-suite ticket', () => {
  const live = [full(1)];
  const state = slots.queueState(live, me(2, 'targeted'));
  assert.equal(state.ahead, 0);
  assert.equal(state.position, 1);
  assert.equal(state.maySample, true);
  // The resource sample is then the only gate: 1 GiB free fits the small ticket and not the large one.
  const sample = { physical: GIB, commit: 64 * GIB, cpu: 8 };
  assert.deepEqual(suiteCapacityGaps({ physical: GIB / 2, commit: 1, cpu: 1 }, sample, []), []);
  assert.deepEqual(suiteCapacityGaps({ physical: 8 * GIB, commit: 1, cpu: 1 }, sample, []).map(({ key }) => key), ['physical']);
});

test('A2: a whole-suite ticket is not held behind an un-granted targeted ticket', () => {
  const state = slots.queueState([targeted(1)], me(2, 'full'));
  assert.equal(state.ahead, 0);
  assert.equal(state.maySample, true);
});

test('B: two whole-suite tickets stay first come first served', () => {
  const state = slots.queueState([full(1)], me(2, 'full'));
  assert.equal(state.ahead, 1);
  assert.equal(state.position, 2);
  assert.equal(state.maySample, false);
});

test('C: two targeted tickets stay first come first served', () => {
  const state = slots.queueState([targeted(1)], me(2, 'targeted'));
  assert.equal(state.ahead, 1);
  assert.equal(state.position, 2);
  assert.equal(state.maySample, false);
});

test('C2: only the same mode counts, however the tickets are mixed', () => {
  const live = [full(1), targeted(2), full(3), targeted(4)];
  assert.equal(slots.queueState(live, me(5, 'targeted')).ahead, 2);
  assert.equal(slots.queueState(live, me(5, 'full')).ahead, 2);
  // Equal tickets are ordered by request name.
  const tie = [full(7, { name: 'request-a' })];
  assert.equal(slots.queueState(tie, { ticket: 7, name: 'request-b', mode: 'full', windows: true }).ahead, 1);
  assert.equal(slots.queueState(tie, { ticket: 7, name: 'request-0', mode: 'full', windows: true }).ahead, 0);
});

test('C3: a granted ticket no longer queues anyone, whatever its mode', () => {
  const live = [full(1, { holding: true, granted: true }), targeted(2, { holding: true, granted: true })];
  for (const mode of ['full', 'targeted']) assert.equal(slots.queueState(live, me(3, mode)).ahead, 0);
});

test('D: a ticket still being chosen holds every later ticket back, in either mode', () => {
  const live = [entry(null, { suite: undefined, need: null })];
  for (const mode of ['full', 'targeted']) {
    const state = slots.queueState(live, me(2, mode));
    assert.equal(state.maySample, false);
    assert.equal(state.ahead, 0);
  }
});

test('D2: with production taking the memory every local ticket yields, whatever its mode', () => {
  // The production job's memory is below the host's reserve: the sample is negative.
  const sample = { physical: -1.5 * GIB, commit: -1.5 * GIB, cpu: -2 };
  for (const mode of ['full', 'targeted']) {
    assert.equal(slots.queueState([], me(1, mode)).maySample, true);
    const gaps = suiteCapacityGaps({ physical: mode === 'full' ? 8 * GIB : GIB / 2, commit: GIB, cpu: 1 }, sample, []);
    assert.deepEqual(gaps.map(({ key }) => key), ['physical', 'commit', 'cpu']);
  }
});

test('E: the queue line names who it waits behind and the first ticket\'s memory gap', () => {
  const head = full(1, { suite: 'clued-cloud', pid: 4321 });
  const state = slots.queueState([head, full(2, { suite: 'ci-suites', pid: 4322 })], me(3, 'full'));
  assert.deepEqual(state.waiting.map(({ pid }) => pid), [4321, 4322]);
  const gaps = slots.headGaps(state.waiting[0], { physical: 2 * GIB, commit: 64 * GIB, cpu: 8 }, []);
  assert.deepEqual(gaps, [describeCapacityGap({ key: 'physical', label: 'physical memory', wanted: 8 * GIB, free: 2 * GIB })]);
  const line = slots.queueLine({ position: state.position, holders: ['resident-node (PID 10532)'], waiting: state.waiting, mode: 'full', gaps });
  assert.match(line, /^queue position 3; holders: resident-node \(PID 10532\); /);
  assert.match(line, /clued-cloud \(PID 4321\)/);
  assert.match(line, /ci-suites \(PID 4322\)/);
  assert.match(line, /physical memory \(need 8\.0 GiB, have 2\.0 GiB\)/);
});

test('E2: nothing ahead leaves the line as it was, and the probe reason stays last', () => {
  assert.equal(slots.queueLine({ position: 1, holders: [], waiting: [], mode: 'targeted', gaps: [] }), 'queue position 1; holders: none');
  assert.equal(slots.queueLine({ position: 1, holders: ['a (PID 1)'], waiting: [], mode: 'full', gaps: [], probeReason: 'x' }),
    'queue position 1; holders: a (PID 1); process probe: x');
  const behind = slots.queueLine({ position: 2, holders: [], waiting: [full(1, { pid: 9 })], mode: 'targeted', gaps: [], probeReason: 'x' });
  assert.match(behind, /targeted/);
  assert.match(behind, /clued-cloud \(PID 9\); process probe: x$/);
});

test('E3: a first ticket with no published need or no sample reading reports no gap of its own', () => {
  assert.deepEqual(slots.headGaps(full(1, { need: null }), { physical: GIB, commit: GIB, cpu: 1 }, []), []);
  // Its commit and CPU needs are not published: only memory is reported, an absent commit reading is not a gap.
  assert.deepEqual(slots.headGaps(full(1), { physical: 64 * GIB, cpu: 1 }, []), []);
});

test('E4: the first ticket\'s gap deducts what running holders have yet to use', () => {
  const holder = full(0, { holding: true, need: 6 * GIB });
  const gaps = slots.headGaps(full(1), { physical: 10 * GIB, commit: 64 * GIB, cpu: 8 }, [{ need: holder.need, used: 2 * GIB }]);
  assert.deepEqual(gaps, ['physical memory (need 8.0 GiB, have 6.0 GiB)']);
});

test('F: off Windows the position is the global one, whatever the mode', () => {
  const mixed = [targeted(1), full(2), targeted(3, { granted: true })];
  const same = [full(1), full(2), full(3, { granted: true })];
  for (const live of [mixed, same]) for (const mode of ['full', 'targeted']) {
    const state = slots.queueState(live, { ticket: 4, name: 'request-004', mode, windows: false });
    assert.equal(state.ahead, 3); // a granted ticket still counts off Windows
    assert.equal(state.position, 2);
    assert.equal(state.maySample, false);
  }
  assert.equal(slots.queueState([targeted(1)], { ticket: 2, name: 'request-002', mode: 'full', windows: false }).position, 1);
});

test('G: no suite id ends in -targeted, so the ticket suffix is unambiguous', () => {
  const ids = Object.keys(SUITE_COMMANDS);
  assert.ok(ids.length > 5);
  assert.deepEqual(ids.filter((id) => id.endsWith('-targeted')), []);
  for (const id of ids) {
    assert.deepEqual(slots.parseTicket(`ticket-12-${id}`), { ticket: 12, suite: id, targeted: false }, id);
    assert.deepEqual(slots.parseTicket(`ticket-12-${id}-targeted`), { ticket: 12, suite: id, targeted: true }, id);
  }
  assert.equal(slots.parseTicket('holding'), null);
  assert.equal(slots.parseTicket('ticket-x-foo'), null);
});

test('G2: requestTickets reads the mode from the ticket name and takes an old ticket as a whole-suite one', (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'clued-slots-tickets-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const names = { 'req-new-full': 'ticket-3-ci-suites', 'req-new-targeted': 'ticket-4-ci-suites-targeted', 'req-legacy': 'ticket-1-legacy' };
  for (const [request, ticket] of Object.entries(names)) {
    mkdirSync(path.join(directory, request));
    writeFileSync(path.join(directory, request, ticket), '');
  }
  const requests = Object.keys(names).map((name, index) => ({ name, pid: 100 + index, start: 'aa' }));
  const live = slots.requestTickets(directory, requests, new Set(), new Set());
  const by = Object.fromEntries(live.map((request) => [request.name, request]));
  assert.deepEqual([by['req-new-full'].suite, by['req-new-full'].targeted, by['req-new-full'].ticket], ['ci-suites', false, 3]);
  assert.deepEqual([by['req-new-targeted'].suite, by['req-new-targeted'].targeted, by['req-new-targeted'].ticket], ['ci-suites', true, 4]);
  assert.deepEqual([by['req-legacy'].suite, by['req-legacy'].targeted], ['legacy', false]);
});

// The ticket name's -targeted suffix (local-suite-slots.mjs, queueSuite) and the mode handed to queueState are what keep
// the two queues apart in a real run; the pure cases above cannot see either, so this goes through withLocalSuiteSlot.
// A live whole-suite ticket (this process's own pid, identity probe mocked) sits un-granted in the directory with 8 GiB
// published; the host has 2 GiB free: room for a targeted run (0.5 GiB), not for a whole-suite one (8 GiB).
function mixedQueueFixture(t, { stopAtSample }) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'clued-slots-mixed-'));
  const probe = childProcess.execFileSync;
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    if (file === 'powershell.exe' && args.includes('-Command') && args.at(-1).includes(`foreach ($id in ${process.pid})`)) {
      return `${process.pid} 123456789`;
    }
    return probe(file, args, options);
  });
  syncBuiltinESMExports();
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(String(line)));
  t.mock.method(console, 'error', () => {});
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const waiting = path.join(directory, `clued-local-suite-v1-${process.pid}-123456789-${randomUUID()}`);
  mkdirSync(waiting);
  writeFileSync(path.join(waiting, 'ticket-1-ci-suites'), '');
  writeFileSync(path.join(waiting, `need-${8 * GIB}`), '');
  let samples = 0;
  // What every request directory holds while the sample runs: the run's own ticket is published by then (it is removed
  // when the run ends), and that name is all a later ticket of the other mode reads the mode from.
  let published = [];
  const stop = new AbortController();
  const capacity = { suspend: 0, usage: async () => new Map(),
    needsFor: (suite, mode) => ({ physical: mode === 'targeted' ? GIB / 2 : 8 * GIB, commit: GIB, cpu: 1 }),
    // A ticket that reaches the sample is past the queue gate: stop there, before any native Job would start.
    sample: async () => {
      samples += 1;
      published = readdirSync(directory).flatMap((request) => readdirSync(path.join(directory, request)));
      if (stopAtSample) stop.abort();
      return { physical: 2 * GIB, commit: 64 * GIB, cpu: 8 };
    } };
  return { lines, samples: () => samples, published: () => published, run: async (work, options) => {
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    return withLocalSuiteSlot('fleet-contract', { root: fileURLToPath(new URL('../..', import.meta.url)), env: {}, timeoutExit: 124, work },
      { capacity, directory, probeMs: 50, signal: stop.signal, ...options });
  } };
}

test('H: a targeted run passes an un-granted whole-suite ticket and reaches the resource sample',
  { skip: process.platform !== 'win32' }, async (t) => {
    const fixture = mixedQueueFixture(t, { stopAtSample: true });
    const result = await fixture.run({ files: ['scripts/ci/local-suite-slots.test.mjs'] }, { waitMs: 3_000 });
    // Stopped by the sample (130), not timed out behind the whole-suite ticket (124).
    assert.equal(result, 130, fixture.lines.join('\n'));
    assert.ok(fixture.samples() >= 1);
    // The targeted run publishes its ticket with the -targeted suffix, so a whole-suite run does not queue behind it.
    assert.ok(fixture.published().includes('ticket-2-fleet-contract-targeted'), fixture.published().join(', '));
    assert.doesNotMatch(fixture.lines.join('\n'), /waiting behind/);
  });

test('H2: a whole-suite run waits behind that ticket and the queue line names it',
  { skip: process.platform !== 'win32' }, async (t) => {
    const fixture = mixedQueueFixture(t, { stopAtSample: false });
    const result = await fixture.run({ files: null }, { waitMs: 1_000, reportMs: 100 });
    assert.equal(result, 124, fixture.lines.join('\n'));
    const queued = fixture.lines.filter((line) => /queue position 2;/.test(line));
    assert.ok(queued.length >= 1, fixture.lines.join('\n'));
    for (const line of queued) assert.match(line, new RegExp(`waiting behind full tickets: ci-suites \\(PID ${process.pid}\\)`));
    assert.match(queued[0], /first of them lacks physical memory \(need 8\.0 GiB, have 2\.0 GiB\)/);
  });
