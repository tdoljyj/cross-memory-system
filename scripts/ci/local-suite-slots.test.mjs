// The local suite slot queue, as pure logic (task 7938efeb): a targeted run waits only behind targeted tickets and a
// whole-suite run only behind whole-suite tickets, and a queue line says who it waits behind. No child process, no clock:
// the ticket list, the host sample and the needs are all handed in.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { SUITE_COMMANDS } from './ci-required-selection.mjs';
import { describeCapacityGap, suiteCapacityGaps } from './local-suite-capacity.mjs';
import * as slots from './local-suite-slots.mjs';
import { captureOutput } from './test-output-capture.mjs';

const GIB = 1024 ** 3;
// One entry of requestTickets' result. A name sorts like its ticket, as it does in the queue.
const entry = (ticket, over = {}) => ({ name: `request-${String(ticket ?? 0).padStart(3, '0')}`, pid: 1000 + (ticket ?? 0), start: 'aa',
  ticket, suite: 'ci-suites', targeted: false, holding: false, granted: false, drained: false, need: 8 * GIB, ...over });
const full = (ticket, over) => entry(ticket, { suite: 'whimwren-cloud', ...over });
const targeted = (ticket, over) => entry(ticket, { suite: 'whimwren-cloud', targeted: true, need: GIB / 2, ...over });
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
  const head = full(1, { suite: 'whimwren-cloud', pid: 4321 });
  const state = slots.queueState([head, full(2, { suite: 'ci-suites', pid: 4322 })], me(3, 'full'));
  assert.deepEqual(state.waiting.map(({ pid }) => pid), [4321, 4322]);
  const gaps = slots.headGaps(state.waiting[0], { physical: 2 * GIB, commit: 64 * GIB, cpu: 8 }, []);
  assert.deepEqual(gaps, [describeCapacityGap({ key: 'physical', label: 'physical memory', wanted: 8 * GIB, free: 2 * GIB })]);
  const line = slots.queueLine({ position: state.position, holders: ['resident-node (PID 10532)'], waiting: state.waiting, mode: 'full', gaps });
  assert.match(line, /^queue position 3; holders: resident-node \(PID 10532\); /);
  assert.match(line, /whimwren-cloud \(PID 4321\)/);
  assert.match(line, /ci-suites \(PID 4322\)/);
  assert.match(line, /physical memory \(need 8\.0 GiB, have 2\.0 GiB\)/);
});

test('E2: nothing ahead leaves the line as it was, and the probe reason stays last', () => {
  assert.equal(slots.queueLine({ position: 1, holders: [], waiting: [], mode: 'targeted', gaps: [] }), 'queue position 1; holders: none');
  assert.equal(slots.queueLine({ position: 1, holders: ['a (PID 1)'], waiting: [], mode: 'full', gaps: [], probeReason: 'x' }),
    'queue position 1; holders: a (PID 1); process probe: x');
  const behind = slots.queueLine({ position: 2, holders: [], waiting: [full(1, { pid: 9 })], mode: 'targeted', gaps: [], probeReason: 'x' });
  assert.match(behind, /targeted/);
  assert.match(behind, /whimwren-cloud \(PID 9\); process probe: x$/);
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
  const directory = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-tickets-'));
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

// Task c3068630: two tickets of different modes can sample at the same moment. Each reads the holders from its own loop-top
// snapshot, empty for both, and each then publishes its reservation; the check must read the holders afresh and count only
// the tickets earlier than itself (or already granted), so that of two such tickets the earlier one passes and the later one waits.
let requestCount = 0;
// One request directory as queueSuite leaves it, with the markers requestTickets reads.
function publish(directory, { ticket, suite = 'whimwren-cloud', targeted: small = false, need, holding = false, granted = false, name }) {
  requestCount += 1;
  const request = name ?? `whimwren-local-suite-v1-${4000 + requestCount}-aa-00000000-0000-0000-0000-${String(requestCount).padStart(12, '0')}`;
  mkdirSync(path.join(directory, request));
  writeFileSync(path.join(directory, request, `ticket-${ticket}-${suite}${small ? '-targeted' : ''}`), '');
  writeFileSync(path.join(directory, request, `need-${need}`), '');
  if (holding) writeFileSync(path.join(directory, request, 'holding'), '');
  if (granted) writeFileSync(path.join(directory, request, 'granted'), '');
  return { name: request, ticket, need };
}

// The check as queueSuite builds it for one ticket.
function checkFor(directory, mine, mode, sample) {
  const gaps = (need, host, holders) => suiteCapacityGaps(need, host, holders).map(describeCapacityGap);
  const capacity = { usage: async () => new Map(), sample: async () => sample };
  const needs = { physical: mine.need, commit: GIB, cpu: 1 };
  return () => slots.resourceCheck({ directory, name: mine.name, ticket: mine.ticket, need: needs, capacity, shortfalls: gaps,
    signal: undefined, announce: () => assert.fail(`sample failed for ${mode}`), proven: () => ({ stale: new Set(), jobsGone: new Set() }) });
}

test('R: two tickets sampling together with empty snapshots let only the earlier one through', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-race-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // 10 GiB free: either ticket fits alone (8 and 4), both together (12) do not.
  const sample = { physical: 10 * GIB, commit: 64 * GIB, cpu: 8 };
  const early = publish(directory, { ticket: 1, need: 8 * GIB, holding: true });
  const late = publish(directory, { ticket: 2, targeted: true, need: 4 * GIB, holding: true });
  const [first, second] = await Promise.all([checkFor(directory, early, 'full', sample)(), checkFor(directory, late, 'targeted', sample)()]);
  assert.equal(first, null, 'the earlier ticket is not held by the later, un-granted one');
  assert.match(second, /^resources: physical memory \(need 4\.0 GiB, have 2\.0 GiB\)/);
});

test('R2: a tie in ticket number goes by request name, whichever check runs first', async (t) => {
  const sample = { physical: 10 * GIB, commit: 64 * GIB, cpu: 8 };
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-tie-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const uuid = (letter) => `00000000-0000-0000-0000-00000000000${letter}`;
    const a = publish(directory, { ticket: 5, need: 8 * GIB, holding: true, name: `whimwren-local-suite-v1-4001-aa-${uuid('a')}` });
    const b = publish(directory, { ticket: 5, targeted: true, need: 4 * GIB, holding: true, name: `whimwren-local-suite-v1-4002-aa-${uuid('b')}` });
    const checks = { a: checkFor(directory, a, 'full', sample), b: checkFor(directory, b, 'targeted', sample) };
    const results = {};
    for (const key of order) results[key] = await checks[key]();
    assert.equal(results.a, null, order.join());
    assert.match(results.b, /^resources: physical memory/, order.join());
  }
});

test('R3: a later ticket that is already granted still counts, and so does an earlier one that is only holding', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-granted-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sample = { physical: 10 * GIB, commit: 64 * GIB, cpu: 8 };
  const granted = publish(directory, { ticket: 3, targeted: true, need: 4 * GIB, holding: true, granted: true });
  const early = publish(directory, { ticket: 1, need: 8 * GIB, holding: true });
  assert.match(await checkFor(directory, early, 'full', sample)(), /^resources: physical memory \(need 8\.0 GiB, have 6\.0 GiB\)/);
  const reading = publish(directory, { ticket: 9, targeted: true, need: GIB, holding: false });
  assert.match(await checkFor(directory, reading, 'targeted', sample)(), /^resources: physical memory \(need 1\.0 GiB, have -2.0 GiB\)/);
});

test('R4: the holders are read at the check, not taken from the snapshot', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-fresh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sample = { physical: 10 * GIB, commit: 64 * GIB, cpu: 8 };
  const mine = publish(directory, { ticket: 2, targeted: true, need: 4 * GIB });
  const check = checkFor(directory, mine, 'targeted', sample);
  assert.equal(await check(), null);
  publish(directory, { ticket: 1, need: 8 * GIB, holding: true }); // published after the loop top
  assert.match(await check(), /^resources: physical memory/);
});

// Task db810e43: a failing suite's whole output goes to one log file; the terminal gets the failure lines and the file's path,
// not the output.
test('L: a failing suite writes its full output to a log file; the terminal shows only the failure summary and the path', async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-log-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const queue = path.join(base, 'queue');
  const logs = path.join(base, 'logs');
  mkdirSync(queue);
  mkdirSync(logs);
  const selector = path.join(base, 'fake-selector.mjs');
  writeFileSync(selector, `export function executeSuite() {
    for (let i = 0; i < 300; i += 1) console.log('NOISE-LINE-' + i);
    console.error('STDERR-NOISE');
    console.log('not ok 1 - the one that failed');
    return 1;
  }\n`);
  const capacity = { needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }), usage: async () => new Map(),
    sample: async () => ({ physical: 64 * GIB, commit: 64 * GIB, cpu: 8 }) };
  let terminal = '';
  let status;
  // The summary path is the local path's business whatever the job kind says: force it even inside a CI job, and drop any
  // explicit full-output request, so the test hits the same branch on a machine and in a CI job.
  const actions = process.env.GITHUB_ACTIONS;
  const fullOutput = process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT;
  const newFullOutput = process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT;
  process.env.GITHUB_ACTIONS = '';
  delete process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT;
  delete process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT;
  try {
    // captureOutput swallows strings only and lets Buffers through, so the test runner's reports to its parent survive.
    ({ result: status, text: terminal } = await captureOutput(() => slots.withLocalSuiteSlot('ci-suites', {
      root: base, env: { ...process.env, RUNNER_TEMP: logs }, timeoutExit: 124, work: { selectorUrl: pathToFileURL(selector).href },
    }, { directory: queue, capacity })));
  } finally {
    if (actions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = actions;
    if (fullOutput === undefined) delete process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT;
    else process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT = fullOutput;
    if (newFullOutput === undefined) delete process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT;
    else process.env.WHIMWREN_LOCAL_SUITE_FULL_OUTPUT = newFullOutput;
  }
  assert.equal(status, 1);
  const files = readdirSync(logs);
  assert.equal(files.length, 1, `one log file in ${logs}: ${files}`);
  const file = path.join(logs, files[0]);
  assert.ok(existsSync(file));
  const log = readFileSync(file, 'utf8');
  assert.match(log, /NOISE-LINE-0\b/);
  assert.match(log, /NOISE-LINE-299\b/);
  assert.match(log, /STDERR-NOISE/);
  assert.ok(terminal.includes(file), `the terminal names the log path ${file}`);
  assert.match(terminal, /not ok 1 - the one that failed/);
  assert.doesNotMatch(terminal, /NOISE-LINE-/);
  assert.doesNotMatch(terminal, /STDERR-NOISE/);
});

// Task db810e43 review 2: a log directory the disk will not open must not stand between the suite and its verdict: the open
// fails, the output falls back to being piped to the terminal, and the verdict and the exit code are unchanged.
test('M: a log directory that does not exist falls back to piping; the verdict and the exit code are unaffected', async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-nolog-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const queue = path.join(base, 'queue');
  mkdirSync(queue);
  const selector = path.join(base, 'fake-selector.mjs');
  writeFileSync(selector, `export function executeSuite() {
    console.log('PIPED-OUT');
    console.log('not ok 1 - the one that failed');
    return 1;
  }\n`);
  const capacity = { needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }), usage: async () => new Map(),
    sample: async () => ({ physical: 64 * GIB, commit: 64 * GIB, cpu: 8 }) };
  // The fallback is the local path's business whatever the job kind says: force it even inside a CI job.
  const actions = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = '';
  let terminal = '';
  let status;
  try {
    // captureOutput swallows strings only and lets Buffers through, so the test runner's reports to its parent survive.
    ({ result: status, text: terminal } = await captureOutput(() => slots.withLocalSuiteSlot('ci-suites', {
      root: base, env: { ...process.env, RUNNER_TEMP: path.join(base, 'no-such-dir') }, timeoutExit: 124,
      work: { selectorUrl: pathToFileURL(selector).href },
    }, { directory: queue, capacity })));
  } finally {
    if (actions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = actions;
  }
  assert.equal(status, 1, 'the suite verdict survives a log directory that cannot be opened');
  assert.match(terminal, /PIPED-OUT/, 'the output falls back to the terminal');
  assert.match(terminal, /not ok 1 - the one that failed/);
});

// Task db810e43 (plan v2, option d): a programmatic reader declares itself. WHIMWREN_LOCAL_SUITE_FULL_OUTPUT=1 makes the entry
// pipe the suite's whole output through even outside a CI job: no log file, every line on the terminal (the nested replay
// reads the ℹ summaries and the failing block from the same stream). Whimwren 改名 B4: the old WHIMWREN_LOCAL_SUITE_FULL_OUTPUT=1
// alone still does.
async function fullOutputThrough(t, name, other) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-full-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const queue = path.join(base, 'queue');
  const logs = path.join(base, 'logs');
  mkdirSync(queue);
  mkdirSync(logs);
  const selector = path.join(base, 'fake-selector.mjs');
  writeFileSync(selector, `export function executeSuite() {
    console.log('ℹ pass 1');
    console.log('ℹ skipped 0');
    console.log('✖ failing tests:');
    console.log('test at fake/fleet-node-contract-db.test.mjs:5:3');
    return 1;
  }\n`);
  const capacity = { needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }), usage: async () => new Map(),
    sample: async () => ({ physical: 64 * GIB, commit: 64 * GIB, cpu: 8 }) };
  // The full-output contract is explicit intent, not a job attribute: force the job flag off and set the variable.
  const actions = process.env.GITHUB_ACTIONS;
  const fullOutput = process.env[name];
  const otherOutput = process.env[other];
  process.env.GITHUB_ACTIONS = '';
  process.env[name] = '1';
  delete process.env[other];
  let terminal = '';
  let status;
  try {
    // captureOutput swallows strings only and lets Buffers through, so the test runner's reports to its parent survive.
    ({ result: status, text: terminal } = await captureOutput(() => slots.withLocalSuiteSlot('ci-suites', {
      root: base, env: { ...process.env, RUNNER_TEMP: logs }, timeoutExit: 124, work: { selectorUrl: pathToFileURL(selector).href },
    }, { directory: queue, capacity })));
  } finally {
    if (actions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = actions;
    if (fullOutput === undefined) delete process.env[name];
    else process.env[name] = fullOutput;
    if (otherOutput === undefined) delete process.env[other];
    else process.env[other] = otherOutput;
  }
  assert.equal(status, 1);
  assert.deepEqual(readdirSync(logs), [], `no log file when the caller asked for the full output, found ${readdirSync(logs)}`);
  assert.match(terminal, /ℹ pass 1/);
  assert.match(terminal, /ℹ skipped 0/);
  assert.match(terminal, /✖ failing tests:/);
  assert.match(terminal, /test at fake\/fleet-node-contract-db\.test\.mjs:5:3/);
}
test('N: WHIMWREN_LOCAL_SUITE_FULL_OUTPUT=1 pipes the whole output through with no log file', (t) =>
  fullOutputThrough(t, 'WHIMWREN_LOCAL_SUITE_FULL_OUTPUT', 'WHIMWREN_LOCAL_SUITE_FULL_OUTPUT'));
test('N: the old WHIMWREN_LOCAL_SUITE_FULL_OUTPUT=1 alone still pipes the whole output through', (t) =>
  fullOutputThrough(t, 'WHIMWREN_LOCAL_SUITE_FULL_OUTPUT', 'WHIMWREN_LOCAL_SUITE_FULL_OUTPUT'));
