// Split from ci-required-selection.test.mjs (task 09841669): local suite slot, capacity and queue tests of ci-required-selection.mjs. Shared fixtures: ci-required-selection-fixtures.mjs.
import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { executeSuite } from './ci-required-selection.mjs';
import * as selection from './ci-required-selection.mjs';
import { until } from './test-clock-guard.mjs';
import { ROOT, fixtureWrite, log, pidAlive, slotFixture, waitForSlotFixture, delay } from './ci-required-selection-fixtures.mjs';

async function fillSuiteSlots(start) {
  const first = start('first');
  const second = start('second');
  await waitForSlotFixture(first, first.ready);
  await waitForSlotFixture(second, second.ready);
  return [first, second];
}

async function waitForQueuedSuite(run, holders) {
  await waitForSlotFixture(run, () => run.ready() || /queue position 1/.test(run.output()));
  assert.equal(run.ready(), false, 'a third local invocation must wait before starting its suite');
  for (const holder of holders) assert.match(run.output(), new RegExp(`retrigger-counter \\(PID ${holder.child.pid}\\)`));
}

test('third local --run queues and prints the position and holders until normal exit frees a slot', async (t) => {
  const start = slotFixture(t);
  const holders = await fillSuiteSlots(start);
  const waiting = start('waiting');
  await waitForQueuedSuite(waiting, holders);
  holders[0].release();
  assert.deepEqual(await holders[0].done, [0, null]);
  await waitForSlotFixture(waiting, waiting.ready);
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
});

test('Windows suite capacity admits a third live suite when all resources suffice',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const holders = await fillSuiteSlots(start);
    const third = start('third', { room: 3 });
    await waitForSlotFixture(third, () => third.ready() || /queue position/.test(third.output()));
    assert.ok(third.ready(), third.output());
    assert.ok(holders.every((run) => !run.closed));
    third.release();
    assert.deepEqual(await third.done, [0, null]);
  });

test('Windows suite capacity holds beyond the old deadline, including descendants',
  { skip: process.platform !== 'win32' }, async (t) => {
    const run = slotFixture(t)('long-hold', { tree: true, holdMs: 6_000, startupDelayMs: 7_000 });
    await waitForSlotFixture(run, run.descendant);
    assert.ok(pidAlive(run.descendant()));
    run.release();
    assert.deepEqual(await run.done, [0, null]);
  });

test('Windows suite capacity starts once when memory comes back above the resume line within waitMs',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    start.memoryShort(true);
    const run = start('busy');
    await waitForSlotFixture(run, () => run.ready() || /resources: physical memory/.test(run.output()));
    assert.equal(run.ready(), false, 'memory is below the resume line');
    start.memoryShort(false);
    await waitForSlotFixture(run, run.ready);
    run.release();
    assert.deepEqual(await run.done, [0, null]);
    assert.doesNotMatch(run.output(), /LOCAL_SUITE_SLOT_TIMEOUT|LOCAL_SUITE_PREEMPTED/);
  });

// 661670e1: a host whose headroom never reaches the need (a resident non-CI process) must not keep the entry queued for
// good. In-process with a fake capacity and a mocked identity probe, as targeted-remote.test.mjs does for onBlocked.
function slotWaitFixture(t) {
  const GIB = 1024 ** 3;
  const directory = mkdtempSync(path.join(os.tmpdir(), 'clued-slot-wait-'));
  const probe = childProcess.execFileSync;
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    if (file === 'powershell.exe' && args.includes('-Command') && args.at(-1).includes(`foreach ($id in ${process.pid})`)) {
      return `${process.pid} 123456789`;
    }
    return probe(file, args, options);
  });
  syncBuiltinESMExports();
  const errors = [];
  const lines = [];
  t.mock.method(console, 'error', (line) => errors.push(String(line)));
  t.mock.method(console, 'log', (line) => lines.push(String(line)));
  // The resident use keeps the headroom (keepMem already deducted) at 1 GiB, below the 3 GiB need.
  const capacity = { suspend: 0, needsFor: () => ({ physical: 3 * GIB, commit: 3 * GIB, cpu: 1 }),
    usage: async () => new Map(), sample: async () => ({ physical: 1 * GIB, commit: 20 * GIB, cpu: 8 }) };
  const stop = new AbortController();
  let run;
  t.after(async () => {
    stop.abort();
    await run;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  const state = { started: false };
  return { errors, lines, state, directory, start: async (options) => {
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    run = withLocalSuiteSlot('fleet-contract', { root: ROOT, env: {}, timeoutExit: 124,
      beforeStart: () => { state.started = true; }, work: { files: null } },
      { capacity, directory, probeMs: 50, signal: stop.signal, ...options });
    return Promise.race([run, delay(15_000).then(() => 'still queued')]);
  } };
}

test('Windows: a ticket the host never has room for gives up at waitMs with LOCAL_SUITE_SLOT_TIMEOUT',
  { skip: process.platform !== 'win32' }, async (t) => {
    const fixture = slotWaitFixture(t);
    const result = await fixture.start({ waitMs: 1_500 });
    assert.equal(result, 124, fixture.lines.join('\n'));
    assert.equal(fixture.state.started, false);
    assert.match(fixture.errors.join('\n'), /LOCAL_SUITE_SLOT_TIMEOUT: fleet-contract .*resources: physical memory \(need 3\.0 GiB, have 1\.0 GiB\).*suite did not start/);
    assert.deepEqual(readdirSync(fixture.directory).filter((n) => n.startsWith('clued-local-suite-v1-')), []);
  });

test('Windows: a blocked ticket repeats its queue line with the shortfall and the time waited',
  { skip: process.platform !== 'win32' }, async (t) => {
    const fixture = slotWaitFixture(t);
    const result = await fixture.start({ waitMs: 1_000, reportMs: 100 });
    assert.equal(result, 124);
    const queued = fixture.lines.filter((line) => /: queue position 1;/.test(line));
    assert.ok(queued.length >= 2, fixture.lines.join('\n'));
    for (const line of queued) {
      assert.match(line, /resources: physical memory \(need 3\.0 GiB, have 1\.0 GiB\)/);
      assert.match(line, /waited \d+(\.\d)? s of 1\.0 s/);
    }
  });

function pregrantFixture(t, { jobStatus } = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'clued-suite-pregrant-'));
  const started = path.join(directory, 'started');
  const worker = path.join(directory, 'worker.mjs');
  writeFileSync(worker, `import { writeFileSync } from 'node:fs';
    export function executeSuite() { writeFileSync(${JSON.stringify(started)}, ''); return 0; }
  `);
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  const probe = childProcess.execFileSync;
  t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
    if (file === 'powershell.exe' && args.includes('-Command') && args.at(-1).includes(`foreach ($id in ${process.pid})`)) {
      return `${process.pid} 123456789`;
    }
    if (jobStatus && file === 'powershell.exe' && args.includes('-Probe')) {
      return JSON.parse(options.env.CLUED_LOCAL_SUITE_JOB_PROBE).map((name) => `${name} ${jobStatus}`).join('\n');
    }
    return probe(file, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const command = { root: directory, env: { ...process.env, NODE_OPTIONS: '' }, timeoutExit: 75,
    work: { selectorUrl: pathToFileURL(worker).href } };
  const tickets = () => readdirSync(directory).filter((name) => name.startsWith('clued-local-suite-v1-'));
  return { directory, command, started, tickets };
}

test('Windows pregrant checks fresh resource headroom after the guard is ready',
  { skip: process.platform !== 'win32' }, async (t) => {
    const { directory, command, started } = pregrantFixture(t);
    const stop = new AbortController();
    let samples = 0;
    const capacity = {
      needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }),
      sample: () => {
        if (++samples === 3) stop.abort();
        return { physical: samples === 1 ? 1 : 0, commit: 1, cpu: 1 };
      },
    };
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    const result = await withLocalSuiteSlot('pregrant-resources', command, {
      directory, capacity, probeMs: 50, signal: stop.signal,
    });
    assert.equal(existsSync(started), false, 'the native Job started despite the drop in physical memory');
    assert.equal(samples, 3);
    assert.equal(result, 130);
  });

test('Windows suite capacity deducts only the unused part of each live holder reservation', async () => {
  // DESK-W-591 (11-30): 10 GiB host keep and a targeted holder whose Job had committed 0.4 GB. The sample already
  // contains that 0.4 GB, so only the rest of the holder's own need may still be taken from the headroom.
  const { suiteCapacityShortfalls } = await import('./local-suite-capacity.mjs');
  const gib = 1024 ** 3;
  const need = { physical: 8 * gib, commit: 8 * gib, cpu: 2 };
  const sample = { physical: 27.7e9 - 10 * gib, commit: 28.7e9 - 10 * gib, cpu: 20 };
  const holder = (used, own = 8 * gib) => ({ need: own, used });
  assert.deepEqual(suiteCapacityShortfalls(need, sample, [holder(0.4e9)]), [], 'the second suite fits next to the measured holder');
  assert.deepEqual(suiteCapacityShortfalls(need, sample, [holder(null)]), ['physical memory'],
    'an unreadable holder Job keeps its full reservation');
  assert.deepEqual(suiteCapacityShortfalls(need, sample, [{ need: null, used: null }]), ['physical memory'],
    'a holder without a published need (legacy ticket) keeps the 8 GiB default');
  assert.deepEqual(suiteCapacityShortfalls(need, { ...sample, physical: 8 * gib }, [holder(9 * gib)]), [],
    'a holder above its reservation is already inside the sample and is not deducted again');
  assert.deepEqual(suiteCapacityShortfalls(need, { physical: 64 * gib, commit: 64 * gib, cpu: 2 }, [holder(0.4e9), holder(0.4e9)]), [],
    'live suites take no extra CPU: their load is already in the idle sample and they run below normal priority');
  assert.deepEqual(suiteCapacityShortfalls(need, { ...sample, cpu: 1.9 }, []), ['CPU'], 'the new suite still needs its own cores');
});

test('Windows suite need is the last measured Job peak of the same suite and mode plus 15%', async (t) => {
  // DESK-W-591 (11-30 15:48): 19.4 GB available, 35 GB commit headroom, 17.8 idle cores after the host keep.
  const { suiteNeeds, suiteCapacityShortfalls } = await import('./local-suite-capacity.mjs');
  {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'clued-suite-peaks-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const gib = 1024 ** 3;
    const keep = 10 * gib;
    const sample = { physical: 19.4e9 - keep, commit: 35e9 - keep, cpu: 17.8 };
    const peaks = path.join(directory, 'clued-local-suite-peak-v1');
    mkdirSync(peaks);
    writeFileSync(path.join(peaks, 'targeted-production-schema'), '1000000000');
    const small = suiteNeeds('production-schema', 'targeted', directory).memory;
    assert.equal(small, Math.ceil(1.15e9));
    const need = (memory) => ({ physical: memory, commit: memory, cpu: 2 });
    const h1 = { need: small, used: 0.4e9 };
    assert.deepEqual(suiteCapacityShortfalls(need(small), sample, [h1]), [], 'a second targeted run fits');
    assert.deepEqual(suiteCapacityShortfalls(need(small), sample, [h1, h1]), [], 'a third targeted run fits');
    writeFileSync(path.join(peaks, 'targeted-production-schema'), '9000000000');
    const large = suiteNeeds('production-schema', 'targeted', directory).memory;
    assert.equal(large, Math.ceil(9e9 * 1.15));
    assert.ok(suiteCapacityShortfalls(need(large), sample, [{ need: large, used: 0.4e9 }]).includes('physical memory'));
    assert.equal(suiteNeeds('production-schema', 'full', directory).memory, Math.ceil(9e9 * 1.15),
      'without its own peak a suite takes the largest recorded peak');
    assert.equal(suiteNeeds('production-schema', 'targeted', path.join(directory, 'missing')).memory, 8 * gib);
  }
});

test('Windows suite that never ran takes the largest recorded peak, and 8 GiB only while no peak is recorded', async (t) => {
  // At rollout every suite lacks its own history. One recorded peak of another suite (0.5 GB) is enough to let a new
  // suite in next to a first-round holder that still reserves 8 GiB: 13.8 GB usable, the holder has used 0.4 GB.
  const { suiteNeeds, suiteCapacityShortfalls } = await import('./local-suite-capacity.mjs');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'clued-suite-peaks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gib = 1024 ** 3;
  const peaks = path.join(directory, 'clued-local-suite-peak-v1');
  mkdirSync(peaks);
  assert.equal(suiteNeeds('never-ran', 'targeted', directory).memory, 8 * gib, 'an empty peak directory keeps 8 GiB');
  writeFileSync(path.join(peaks, 'targeted-other-suite'), '500000000');
  writeFileSync(path.join(peaks, 'full-other-suite.1-x.tmp'), '90000000000');
  const memory = suiteNeeds('never-ran', 'targeted', directory).memory;
  assert.equal(memory, Math.ceil(0.5e9 * 1.15), 'an unfinished temporary record is not a peak');
  const sample = { physical: 13.8e9, commit: 24e9, cpu: 17.8 };
  assert.deepEqual(suiteCapacityShortfalls({ physical: memory, commit: memory, cpu: 2 }, sample, [{ need: 8 * gib, used: 0.4e9 }]), []);
});

test('Windows suite records its Job peak after a red run too', { skip: process.platform !== 'win32' }, async (t) => {
  const { directory, command } = pregrantFixture(t);
  writeFileSync(path.join(directory, 'worker.mjs'), `export function executeSuite() {
    const held = Buffer.alloc(${64 * 1024 ** 2}, 1);
    return held[0] === 1 ? 1 : 0;
  }
`);
  const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
  const capacity = { needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }),
    sample: () => ({ physical: 1, commit: 1, cpu: 1 }) };
  assert.equal(await withLocalSuiteSlot('red-run', command, { directory, capacity }), 1);
  const peak = Number(readFileSync(path.join(directory, 'clued-local-suite-peak-v1', 'full-red-run'), 'utf8'));
  assert.ok(peak >= 64 * 1024 ** 2, `recorded peak ${peak}`);
});

test('Windows suite runs when the resource sample throws: the error never blocks admission', { skip: process.platform !== 'win32' }, async (t) => {
  // 976a131c: on a hosted Windows machine the performance-counter sample failed and the queue waited until the step timeout.
  const { directory, command, started } = pregrantFixture(t);
  writeFileSync(path.join(directory, 'worker.mjs'), `import { writeFileSync } from 'node:fs';
    export function executeSuite() { writeFileSync(${JSON.stringify(started)}, ''); return 3; }
  `);
  const stop = new AbortController();
  let samples = 0;
  const capacity = {
    needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }),
    sample: () => { if (++samples > 5) stop.abort(); throw new Error('Command failed: Get-CimInstance Win32_PerfRawData_PerfOS_Memory'); },
  };
  const lines = [];
  t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); });
  const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
  const result = await withLocalSuiteSlot('sample-error', command, {
    directory, capacity, probeMs: 50, signal: stop.signal,
  });
  assert.equal(result, 3, `the suite's own exit code; output: ${lines.join(' | ')}`);
  assert.ok(existsSync(started), 'the suite did not start');
  assert.ok(samples >= 1);
  assert.ok(lines.some((line) => /resource sample unavailable.*not blocking/.test(line)), `no line saying the sample failed: ${lines.join(' | ')}`);
});

test('Windows memory sample reads real host figures while the WMI performance provider is cold', { skip: process.platform !== 'win32' }, async (t) => {
  // 661670e1 (12-10): WMI unloads its idle WmiPerfInst provider and loading it again took about 8 s (WMI-Activity 5857 at
  // 00:56:36 next to a local run's sample killed at its 5 s timeout, 5858 0x800706BA "Could not send status to client"), so
  // the first sample of a run often failed and admission went unchecked. Here every query of a Win32_Perf* class stalls
  // past the timeout as a cold provider does (killed, as execFile kills at its timeout); the sample must still give the
  // host's real memory figures.
  const original = childProcess.execFile;
  const custom = Symbol.for('nodejs.util.promisify.custom');
  const queries = [];
  const stalled = (file, args, options = {}) => {
    const command = args.includes('-EncodedCommand') ? Buffer.from(args.at(-1), 'base64').toString('utf16le') : args.join(' ');
    queries.push(command);
    if (!/Win32_Perf/i.test(command)) return promisify(original)(file, args, options);
    return Promise.reject(Object.assign(new Error(`Command failed: ${file} ${args.join(' ')}\n`), { killed: true, signal: 'SIGTERM', code: null }));
  };
  childProcess.execFile = Object.assign((...args) => original(...args), { [custom]: stalled });
  syncBuiltinESMExports();
  t.after(() => { childProcess.execFile = original; syncBuiltinESMExports(); });
  // A fresh instance binds the stalled execFile.
  const { windowsSuiteCapacity } = await import(`./local-suite-capacity.mjs?cold-perf-provider=${randomUUID()}`);
  const directory = mkdtempSync(path.join(os.tmpdir(), 'clued-cold-perf-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { hosts, capacity_profiles: profiles } = JSON.parse(readFileSync(path.join(ROOT, 'scripts/ci/self-hosted/node-profiles.json'), 'utf8'));
  const host = hosts.find(({ hostname, state }) => hostname.toLowerCase() === os.hostname().toLowerCase() && state !== 'retired');
  const keep = host ? profiles[host.capacity_profile].resume_free_memory_gb * 1024 ** 3 : 0;
  const before = os.freemem();
  // No time limit of its own (execFile's default): only the stalled Win32_Perf* query is cut short.
  const sample = await windowsSuiteCapacity({ directory }).sample(new AbortController().signal);
  const after = os.freemem();
  assert.ok(queries.length > 0, 'the sample ran no query');
  assert.ok(Number.isFinite(sample.physical) && Number.isFinite(sample.commit) && Number.isFinite(sample.cpu), JSON.stringify(sample));
  // Free physical memory as the OS gives it (GlobalMemoryStatusEx), within what moved while the sample ran.
  const slack = Math.abs(after - before) + 1024 ** 3;
  assert.ok(Math.abs(sample.physical + keep - (before + after) / 2) <= slack,
    `physical ${sample.physical + keep} is not the host's free memory ${before}..${after}`);
  assert.ok(sample.commit + keep > 0 && sample.commit + keep <= os.totalmem() * 8, `commit headroom ${sample.commit + keep}`);
});

for (const scenario of ['measured', 'unreadable']) {
  test(`Windows queue admits next to a live holder only by its measured Job usage (${scenario})`,
    { skip: process.platform !== 'win32' }, async (t) => {
      const { directory, command, started } = pregrantFixture(t);
      const holder = `clued-local-suite-v1-${process.pid}-123456789-${randomUUID()}`;
      mkdirSync(path.join(directory, holder));
      for (const marker of ['ticket-1-holder', 'need-8', 'holding', 'granted']) writeFileSync(path.join(directory, holder, marker), '');
      const stop = new AbortController();
      let samples = 0;
      const asked = [];
      const capacity = {
        needsFor: () => ({ physical: 8, commit: 8, cpu: 1 }),
        usage: (names) => {
          asked.push(...names);
          return new Map(names.map((name) => [name, scenario === 'unreadable' ? null : 7]));
        },
        sample: () => {
          if (++samples === 3) stop.abort();
          return { physical: 9, commit: 9, cpu: 10 };
        },
      };
      const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
      const result = await withLocalSuiteSlot(`holder-${scenario}`, command, { directory, capacity, probeMs: 50, signal: stop.signal });
      if (scenario === 'measured') {
        assert.equal(result, 0);
        assert.ok(existsSync(started), 'the holder had used 7 of its 8 units, so 9 units of headroom fit one more suite');
        assert.ok(asked.length > 0 && asked.every((name) => name === holder), `usage asked for ${asked}`);
      } else {
        assert.equal(result, 130);
        assert.equal(existsSync(started), false, `the suite started despite the ${scenario} holder`);
      }
    });
}

// A suite worker that commits the given bytes, records its start and holds until the release file appears (or a
// bounded number of short waits, so no worker outlives its test).
function holdingWorker(directory, bytes) {
  const release = path.join(directory, 'release');
  writeFileSync(path.join(directory, 'worker.mjs'), `import { existsSync, writeFileSync } from 'node:fs';
    import path from 'node:path';
    export function executeSuite() {
      const held = Buffer.alloc(${bytes}, 1);
      writeFileSync(path.join(${JSON.stringify(directory)}, 'started-' + process.pid), '');
      const pause = new Int32Array(new SharedArrayBuffer(4));
      for (let waits = 0; waits < 3000 && !existsSync(${JSON.stringify(release)}); waits++) Atomics.wait(pause, 0, 0, 20);
      return held[0] === 1 ? 0 : 1;
    }
  `);
  return {
    starts: () => readdirSync(directory).filter((name) => name.startsWith('started-')).length,
    release: () => writeFileSync(release, ''),
  };
}

test('Windows suite capacity reads the committed bytes of a live holder Job and records its peak for the next need',
  { skip: process.platform !== 'win32' }, async (t) => {
    const { directory, command, tickets } = pregrantFixture(t);
    const worker = holdingWorker(directory, 256 * 1024 ** 2);
    const { windowsSuiteCapacity } = await import('./local-suite-capacity.mjs?job-usage');
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    const capacity = { ...windowsSuiteCapacity({ directory }),
      sample: () => ({ physical: 64 * 1024 ** 3, commit: 64 * 1024 ** 3, cpu: 32 }) };
    let settled = false;
    const result = withLocalSuiteSlot('job-usage', command, { directory, capacity }).finally(() => { settled = true; });
    try {
      await until(() => worker.starts() === 1 || settled, 'the worker starts or the suite ends');
      assert.equal(settled, false, 'the suite ended before its worker started');
      const [holder] = tickets();
      const unknown = `clued-local-suite-v1-1-1-${randomUUID()}`;
      const usage = await until(capacity.usage([holder, unknown], new AbortController().signal), 'the holder Job usage probe');
      assert.ok(usage.get(holder) >= 256 * 1024 ** 2, `holder Job committed ${usage.get(holder)} bytes`);
      assert.equal(usage.has(unknown), false);
    } finally {
      // The fixture directory, release file included, goes when the test ends.
      worker.release();
      await result.catch(() => {});
    }
    assert.equal(await result, 0);
    const peak = Number(readFileSync(path.join(directory, 'clued-local-suite-peak-v1', 'full-job-usage'), 'utf8'));
    assert.ok(peak >= 256 * 1024 ** 2, `recorded peak ${peak}`);
  });

test('Windows queue holds three targeted requests at once when their measured peaks fit',
  { skip: process.platform !== 'win32' }, async (t) => {
    const { directory, command } = pregrantFixture(t);
    const worker = holdingWorker(directory, 16 * 1024 ** 2);
    const peaks = path.join(directory, 'clued-local-suite-peak-v1');
    mkdirSync(peaks);
    writeFileSync(path.join(peaks, 'targeted-production-schema'), '1000000000');
    const keep = 10 * 1024 ** 3;
    const { windowsSuiteCapacity } = await import('./local-suite-capacity.mjs?three-holders');
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    const capacity = { ...windowsSuiteCapacity({ directory }),
      sample: () => ({ physical: 19.4e9 - keep, commit: 35e9 - keep, cpu: 17.8 }),
      usage: (names) => new Map(names.map((name) => [name, 0.4e9])) };
    const targeted = { ...command, work: { ...command.work, files: ['scripts/ci/production-schema.test.mjs'] } };
    const stop = new AbortController();
    let settled = 0;
    const runs = [1, 2, 3].map(() => withLocalSuiteSlot('production-schema', targeted, { directory, capacity, probeMs: 50, signal: stop.signal })
      .finally(() => { settled++; }));
    let held;
    try {
      held = await until(() => worker.starts() === 3 || settled > 0, 'three workers start or a request ends');
    } finally {
      worker.release();
      await until(Promise.allSettled(runs).then(() => true), 'the three requests end').finally(() => stop.abort());
    }
    assert.ok(held && settled === 3, `${worker.starts()} of 3 requests held the slot together`);
    assert.deepEqual(await Promise.all(runs), [0, 0, 0]);
  });

test('Windows queue admits a suite while Runner.Worker runs if memory is above the resume line',
  { skip: process.platform !== 'win32' }, async (t) => {
    const { directory, command, started } = pregrantFixture(t);
    const stop = new AbortController();
    let productions = 0;
    const capacity = {
      needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }),
      production: () => {
        if (++productions === 3) stop.abort();
        return 'Windows Runner.Worker is running';
      },
      sample: () => ({ physical: 64 * 1024 ** 3, commit: 64 * 1024 ** 3, cpu: 32 }),
    };
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    const result = await withLocalSuiteSlot('memline-admit', command, { directory, capacity, probeMs: 50, signal: stop.signal });
    assert.equal(result, 0, 'a running production job alone does not hold back a suite');
    assert.ok(existsSync(started));
  });

test('Windows suite whose recorded peak exceeds the host still runs alone, so the record can be rewritten',
  { skip: process.platform !== 'win32' }, async (t) => {
    // A leak once recorded 1e15 bytes. Turing compact-v1: 16 GB less the 2.5 GiB resume line, no holder.
    const { directory, command, started } = pregrantFixture(t);
    const peaks = path.join(directory, 'clued-local-suite-peak-v1');
    mkdirSync(peaks);
    writeFileSync(path.join(peaks, 'full-huge-peak'), '1000000000000000');
    const { suiteNeeds } = await import('./local-suite-capacity.mjs');
    const stop = new AbortController();
    let samples = 0;
    const capacity = {
      needsFor: (suite, mode) => {
        const { memory } = suiteNeeds(suite, mode, directory);
        return { physical: memory, commit: memory, cpu: 1 };
      },
      sample: () => {
        if (++samples === 5) stop.abort();
        return { physical: 16e9 - 2.5 * 1024 ** 3, commit: 24e9, cpu: 8 };
      },
    };
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    const result = await withLocalSuiteSlot('huge-peak', command, { directory, capacity, probeMs: 50, signal: stop.signal });
    assert.equal(result, 0, 'with no holder the need is capped at the 8 GiB default');
    assert.ok(existsSync(started));
  });

test('Windows suite within its measured need stops with the preempt exit when host memory falls below the suspend line, and requeues once',
  { skip: process.platform !== 'win32' }, async (t) => {
    const { directory, command } = pregrantFixture(t);
    const worker = holdingWorker(directory, 16 * 1024 ** 2);
    const lines = [];
    const log = console.log;
    t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); log(...args); });
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    let guards = 0;
    const capacity = {
      // Far above what the worker commits, so only the host line can stop it.
      needsFor: () => ({ physical: 8 * 1024 ** 3, commit: 8 * 1024 ** 3, cpu: 1 }),
      // The first guard sees the host below its suspend line; the requeued one does not.
      get suspend() { return ++guards === 1 ? Number.MAX_SAFE_INTEGER : 0; },
      sample: () => ({ physical: 64 * 1024 ** 3, commit: 64 * 1024 ** 3, cpu: 32 }),
    };
    const stop = new AbortController();
    let settled = false;
    const result = withLocalSuiteSlot('memline', command, { directory, capacity, probeMs: 50, signal: stop.signal })
      .finally(() => { settled = true; });
    const preempted = () => lines.some((line) => /^LOCAL_SUITE_PREEMPTED: memline exited 3 /.test(line));
    let requeued;
    try {
      requeued = await until(() => preempted() || settled, 'the preempt exit or the end of the run');
    } finally {
      worker.release();
      await until(result.then(() => true, () => true), 'the run ends').finally(() => stop.abort());
    }
    assert.ok(requeued && preempted(), `no preempt exit below the suspend line:\n${lines.join('\n')}`);
    assert.equal(await result, 0);
    assert.equal(guards, 2, 'one guard was stopped, the requeued one ran to the end');
  });

test('Windows suite stopped below the suspend line keeps its larger complete peak',
  { skip: process.platform !== 'win32' }, async (t) => {
    const { directory, command } = pregrantFixture(t);
    const worker = holdingWorker(directory, 16 * 1024 ** 2);
    const peakPath = path.join(directory, 'clued-local-suite-peak-v1', 'full-memline-keep');
    mkdirSync(path.dirname(peakPath));
    writeFileSync(peakPath, String(1024 ** 3));
    const lines = [];
    const log = console.log;
    t.mock.method(console, 'log', (...args) => { lines.push(args.join(' ')); log(...args); });
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    let guards = 0;
    const capacity = {
      needsFor: () => ({ physical: 8 * 1024 ** 3, commit: 8 * 1024 ** 3, cpu: 1 }),
      get suspend() { return ++guards === 1 ? Number.MAX_SAFE_INTEGER : 0; },
      sample: () => ({ physical: 64 * 1024 ** 3, commit: 64 * 1024 ** 3, cpu: 32 }),
    };
    const stop = new AbortController();
    let settled = false;
    const result = withLocalSuiteSlot('memline-keep', command, { directory, capacity, probeMs: 50, signal: stop.signal })
      .finally(() => { settled = true; });
    const preempted = () => lines.some((line) => /^LOCAL_SUITE_PREEMPTED: memline-keep exited 3 /.test(line));
    let afterPreempt;
    try {
      // The requeued worker holds until release, so this reads what the stopped run left.
      await until(() => preempted() || settled, 'the preempt exit or the end of the run');
      afterPreempt = readFileSync(peakPath, 'utf8');
    } finally {
      worker.release();
      await until(result.then(() => true, () => true), 'the run ends').finally(() => stop.abort());
    }
    assert.ok(preempted(), `no preempt exit below the suspend line:\n${lines.join('\n')}`);
    assert.equal(afterPreempt, String(1024 ** 3), 'a stopped run saw only part of its peak and must not lower the record');
  });

for (const phase of ['ready', 'drain']) {
  test(`Windows suite reports incomplete and reclaims a ticket when its guard stalls at ${phase}`,
    { skip: process.platform !== 'win32' }, async (t) => {
      const { directory, command, tickets } = pregrantFixture(t, { jobStatus: 'gone' });
      const permitted = path.join(directory, 'permitted');
      const eof = path.join(directory, 'eof');
      const originalSpawn = spawn;
      let guard;
      t.mock.method(childProcess, 'spawn', (file, args, options) => {
        assert.equal(file, 'powershell.exe');
        assert.ok(args.some((arg) => arg.endsWith('local-suite-slot-job.ps1')));
        const mock = `const fs = require('node:fs'), path = require('node:path');
          const ticket = JSON.parse(process.env.CLUED_LOCAL_SUITE_GUARD).requestPath;
          if (${phase === 'drain'}) fs.writeFileSync(path.join(ticket, 'ready'), '');
          process.stdin.on('data', () => fs.writeFileSync(${JSON.stringify(permitted)}, ''));
          process.stdin.on('end', () => fs.writeFileSync(${JSON.stringify(eof)}, ''));
          process.stdin.resume();
          // Keep the stalled guard alive after the owner closes stdin.
          fs.watch(${JSON.stringify(directory)}, () => {});`;
        guard = originalSpawn(process.execPath, ['-e', mock], options);
        return guard;
      });
      syncBuiltinESMExports();
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
      const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
      const stop = new AbortController();
      const markers = watch(directory);
      const result = withLocalSuiteSlot(`stalled-${phase}`, command, {
        directory, signal: stop.signal, guardTimeoutMs: 1_000,
        capacity: { needsFor: () => ({ physical: 1, commit: 1, cpu: 1 }), sample: () => ({ physical: 1, commit: 1, cpu: 1 }) },
      }).then((code) => ({ code }), (error) => ({ error }));
      try {
        if (phase === 'drain') {
          while (!existsSync(permitted)) {
            const change = await Promise.race([once(markers, 'change'), result]);
            assert.ok(Array.isArray(change), 'guard stopped before receiving permission');
          }
          stop.abort();
        }
        const outcome = await result;
        assert.match(outcome.error?.message ?? '', new RegExp(`guard.*${phase}.*timed out`, 'i'));
        if (phase === 'drain') assert.ok(existsSync(eof), 'guard received EOF before being terminated');
        assert.deepEqual(tickets(), []);
        assert.equal(pidAlive(guard.pid), false);
      } finally {
        markers.close();
        stop.abort();
        guard?.kill();
        await result;
      }
    });
}

test('Windows compact hosts with at most eight logical CPUs can start the first suite under light load',
  { skip: process.platform !== 'win32' }, async (t) => {
    t.mock.method(os, 'hostname', () => 'Turing');
    let logical = 1;
    let ticks = 0;
    t.mock.method(os, 'availableParallelism', () => logical);
    t.mock.method(os, 'cpus', () => {
      ticks++;
      return Array.from({ length: logical }, () => ({ times: { idle: ticks * 900, user: ticks * 100 } }));
    });
    const exec = () => assert.fail('expected a promisified capacity probe');
    exec[promisify.custom] = async () => ({ stdout: [12, 4, 20].map((gib) => gib * 1024 ** 3).join(' ') });
    const originalExec = childProcess.execFile;
    childProcess.execFile = exec;
    syncBuiltinESMExports();
    t.after(() => { childProcess.execFile = originalExec; t.mock.restoreAll(); syncBuiltinESMExports(); });
    const { windowsSuiteCapacity, suiteCapacityShortfalls } = await import('./local-suite-capacity.mjs?compact-cpu');
    for (logical of [8, 1, 2, 3, 4, 5, 6, 7]) {
      const capacity = windowsSuiteCapacity({});
      const sample = await capacity.sample(new AbortController().signal);
      assert.deepEqual(suiteCapacityShortfalls(capacity.needsFor('compact-cpu', 'full'), sample, []), [], `${logical} logical CPUs at 90% idle`);
    }
    logical = 8;
    const { directory, command, started } = pregrantFixture(t);
    const { withLocalSuiteSlot } = await import('./local-suite-slots.mjs');
    const result = await withLocalSuiteSlot('compact-cpu', command, {
      directory, capacity: windowsSuiteCapacity({}),
    });
    assert.equal(result, 0);
    assert.ok(existsSync(started));
  });

test('Windows suite capacity reserves each resource and cancellation drains the owned Job',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const holder = start('owner', { tree: true, consoleCancel: true });
    await waitForSlotFixture(holder, holder.descendant);
    const waiter = start('waiter', { resources: { commit: 1, cpu: 1 }, consoleCancel: true });
    // The holder's CPU is already in the idle sample; only memory is reserved for it.
    await waitForSlotFixture(waiter, () => /resources: /.test(waiter.output()));
    assert.match(waiter.output(), /resources: commit headroom\b/);
    assert.ok(!waiter.ready());
    waiter.cancel();
    assert.deepEqual(await waiter.done, [130, null]);
    assert.equal(start.tickets().length, 1, 'cancelled waiting ticket was removed');
    const priority = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${holder.descendant()}).PriorityClass`],
      { encoding: 'utf8', windowsHide: true });
    assert.equal(priority.stdout.trim(), 'BelowNormal', priority.stderr);
    holder.cancel();
    assert.deepEqual(await holder.done, [130, null]);
    assert.equal(pidAlive(holder.descendant()), false);
    assert.equal(start.tickets().length, 0, 'the held ticket was removed after drain');
  });

test('Windows suite capacity grants the last reservation to only one concurrent contender',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const contenders = ['one', 'two'].map((name) => start(name, { room: 1 }));
    await waitForSlotFixture(contenders, () => contenders.some((run) => run.ready()) &&
      contenders.some((run) => /resources: physical memory/.test(run.output())));
    const leader = contenders.find((run) => run.ready());
    const follower = contenders.find((run) => run !== leader);
    assert.ok(!follower.ready());
    leader.release();
    assert.deepEqual(await leader.done, [0, null]);
    await waitForSlotFixture(follower, follower.ready);
    follower.release();
    assert.deepEqual(await follower.done, [0, null]);
  });

test('Windows --run-files refuses changed bytes before starting a suite that was waiting',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    start.memoryShort(true);
    const run = start('input-changed', { mode: '--run-files' });
    await waitForSlotFixture(run, () => /resources: physical memory/.test(run.output()));
    fixtureWrite(run.root, 'scripts/ci/retrigger-counter.test.mjs', 'throw new Error("changed file executed");\n');
    start.memoryShort(false);
    assert.deepEqual(await run.done, [2, null]);
    assert.match(run.output(), /输入已变，请重算/);
    assert.doesNotMatch(run.output(), /changed file executed/);
  });

test('Windows suite capacity keeps a legacy reservation for a reused PID until its Job disappearance is proved',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const legacy = start.legacyTicket();
    const waiting = start('waiting-for-proof', { room: 1, denyJobProbe: true });
    await waitForSlotFixture(waiting, () => /Windows job status unknown \(error 5\)/.test(waiting.output()));
    assert.ok(!waiting.ready());
    assert.ok(start.tickets().includes(legacy.name));
    legacy.allowProbe();
    await waitForSlotFixture(waiting, waiting.ready);
    assert.ok(!start.tickets().includes(legacy.name));
    waiting.release();
    assert.deepEqual(await waiting.done, [0, null]);
  });

for (const mode of ['--run-selected']) {
  test(`M3: local ${mode} queues until a slot is available`, async (t) => {
    const start = slotFixture(t);
    const holders = await fillSuiteSlots(start);
    const waiting = start('waiting', { mode });
    await waitForQueuedSuite(waiting, holders);
    holders[0].release();
    await waitForSlotFixture(waiting, waiting.ready);
    waiting.release();
    assert.deepEqual(await waiting.done, [0, null]);
  });

  test(`M3: GitHub Actions ${mode} bypasses an occupied local queue`, async (t) => {
    const start = slotFixture(t);
    await fillSuiteSlots(start);
    // The fixture is a minimal checkout for the selected suite; other tests exercise full-plan lanes.
    const run = start('actions', { mode, ci: 'GITHUB_ACTIONS', extraEnv: { CI_SELECTED_LANES: '1' } });
    await waitForSlotFixture(run, run.ready);
    run.release();
    assert.deepEqual(await run.done, [0, null]);
    assert.doesNotMatch(run.output(), /queue position/);
  });
}

test('local --run reclaims a slot after the holder is killed', async (t) => {
  const start = slotFixture(t);
  const holders = await fillSuiteSlots(start);
  const waiting = start('waiting');
  await waitForQueuedSuite(waiting, holders);
  assert.equal(holders[0].child.kill('SIGKILL'), true);
  // The synthetic suite child can outlive its CLI, so let it close its own pipes.
  holders[0].release();
  assert.equal((await holders[0].done)[1], 'SIGKILL');
  await waitForSlotFixture(waiting, waiting.ready);
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
});

test('M1: fixture observes a descendant that starts after the old ten-second deadline', async (t) => {
  const run = slotFixture(t)('slow-tree', { tree: true, startupDelayMs: 11_000 });
  await waitForSlotFixture(run, run.descendant);
  assert.ok(pidAlive(run.descendant()));
  run.release();
  assert.deepEqual(await run.done, [0, null]);
});

test('M1: killing only the entry drains its Python-launched descendant before admitting the waiter', async (t) => {
  const start = slotFixture(t);
  const holder = start('tree', { tree: true });
  const other = start('other');
  await waitForSlotFixture(holder, holder.descendant);
  await waitForSlotFixture(other, other.ready);
  const waiting = start('waiting');
  await waitForQueuedSuite(waiting, [holder, other]);
  assert.equal(holder.child.kill('SIGKILL'), true);
  await waitForSlotFixture(waiting, waiting.ready);
  assert.equal(pidAlive(holder.descendant()), false, 'a suite was admitted while the killed holder still had a live descendant');
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
});

test('M2: a Windows identity-probe timeout keeps a waiting suite queued until a slot is free',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const holders = await fillSuiteSlots(start);
    const waiting = start('waiting', { probeErrors: 2, probeAfter: 1 });
    await waitForSlotFixture(waiting, () => /synthetic identity probe timeout/.test(waiting.output()));
    assert.ok(!waiting.ready(), 'a failed probe cannot grant a slot');
    await waitForQueuedSuite(waiting, holders);
    holders[0].release();
    await waitForSlotFixture(waiting, waiting.ready);
    waiting.release();
    assert.deepEqual(await waiting.done, [0, null]);
  });

test('M2: persistent Windows identity-probe failure gives up at waitMs without starting',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    const waiting = start('waiting', { probeErrors: 1000, waitMs: 1_500 });
    const result = await Promise.race([waiting.done, delay(20_000).then(() => 'still queued')]);
    assert.deepEqual(result, [75, null], waiting.output());
    assert.ok(!waiting.ready());
    assert.match(waiting.output(), /LOCAL_SUITE_SLOT_TIMEOUT: retrigger-counter .*synthetic identity probe timeout/);
    assert.match(waiting.output(), /retrigger-counter.*did not start/);
  });

test('Windows run-files --only-named exits 75 when the host never has room within waitMs',
  { skip: process.platform !== 'win32' }, async (t) => {
    const start = slotFixture(t);
    start.memoryShort(true);
    const run = start('files', { mode: '--run-files', onlyNamed: true, waitMs: 1_500 });
    const result = await Promise.race([run.done, delay(30_000).then(() => 'still queued')]);
    assert.deepEqual(result, [75, null], run.output());
    assert.ok(!run.ready());
    assert.match(run.output(), /LOCAL_SUITE_SLOT_TIMEOUT: retrigger-counter .*resources: physical memory/);
  });

test('L2: a Unix held slot expires, reports the owner, and drains its descendants before admission',
  { skip: process.platform === 'win32' }, async (t) => {
  const start = slotFixture(t);
  const holder = start('hung', { holdMs: 6_000, tree: true });
  const other = start('other');
  await waitForSlotFixture(holder, holder.descendant);
  await waitForSlotFixture(other, other.ready);
  const waiting = start('waiting');
  await waitForQueuedSuite(waiting, [holder, other]);
  await waitForSlotFixture(waiting, waiting.ready);
  assert.equal(pidAlive(holder.descendant()), false);
  assert.deepEqual(await holder.done, [75, null]);
  assert.match(holder.output(), new RegExp(`LOCAL_SUITE_HOLD_TIMEOUT.*retrigger-counter.*PID ${holder.child.pid}`));
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
});

test('only GitHub Actions --run bypasses an occupied local queue', async (t) => {
  const start = slotFixture(t);
  const holders = await fillSuiteSlots(start);
  await waitForQueuedSuite(start('CI', { ci: 'CI' }), holders);
  const run = start('GITHUB_ACTIONS', { ci: 'GITHUB_ACTIONS' });
  await waitForSlotFixture(run, run.ready);
  run.release();
  assert.deepEqual(await run.done, [0, null]);
  assert.doesNotMatch(run.output(), /queue position/);
});

test('L1: Unix local --run times out without starting its suite and returns a dedicated exit code',
  { skip: process.platform === 'win32' }, async (t) => {
  const start = slotFixture(t);
  await fillSuiteSlots(start);
  const waiting = start('waiting', { waitMs: 5_000 });
  await waitForSlotFixture(waiting, () => waiting.ready() || /LOCAL_SUITE_SLOT_TIMEOUT/.test(waiting.output()));
  assert.equal(waiting.ready(), false, 'a timed-out invocation must never start the suite');
  assert.deepEqual(await waiting.done, [75, null]);
  assert.match(waiting.output(), /LOCAL_SUITE_SLOT_TIMEOUT.*queue position 1/);
});

test('L1: selector help distinguishes suite failure from a platform-specific interruption or timeout', () => {
  const help = spawnSync(process.execPath, ['scripts/ci/ci-required-selection.mjs', '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /1 .*suite fail/i);
  if (process.platform === 'win32') {
    assert.match(help.stdout, /130 .*interrupted/i);
    assert.match(help.stdout, /75 .*did not start within 90 minutes/i);
  } else assert.match(help.stdout, /75 .*local suite.*timeout/i);
});

test('a command that exits 75 is still a suite failure rather than a slot timeout', async (t) => {
  const run = slotFixture(t)('failed-command', { suite: 'pinned-registries' });
  assert.deepEqual(await run.done, [1, null]);
  assert.match(run.output(), /exited 75/);
});

test('run-files 8: a targeted run takes a slot and queues behind two holders', async (t) => {
  const start = slotFixture(t);
  const holders = await fillSuiteSlots(start);
  const waiting = start('waiting', { mode: '--run-files' });
  await waitForQueuedSuite(waiting, holders);
  holders[0].release();
  await waitForSlotFixture(waiting, waiting.ready);
  waiting.release();
  assert.deepEqual(await waiting.done, [0, null]);
  assert.match(waiting.output(), /run-files retrigger-counter: 1 .*0/);
});

// 11-21 17:03: four suite entries on the machine at once (a clued-cloud run, then three resident-node runs within a
// minute) were read as four running suites. Their logs show two holders and two queued. Entries that start together
// hold at most two slots; the others wait and say so, and one starts per freed slot.
test('four local runs started together hold at most two slots; the other two queue', async (t) => {
  const start = slotFixture(t);
  const runs = ['a', 'b', 'c', 'd'].map((name) => start(name));
  const ready = () => runs.filter((run) => run.ready());
  await waitForSlotFixture(runs, () => ready().length >= 2);
  const waiting = runs.filter((run) => !run.ready());
  for (const run of waiting) await waitForSlotFixture(run, () => run.ready() || /queue position [12]/.test(run.output()));
  assert.equal(ready().length, 2, runs.map((run) => run.output()).join('\n'));
  const [first] = ready();
  first.release();
  assert.deepEqual(await first.done, [0, null]);
  await waitForSlotFixture(waiting, () => ready().length >= 3);
  await delay(1_000);
  assert.equal(ready().length, 3, 'one freed slot starts exactly one waiting run');
});
