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
import { ROOT, log, pidAlive } from './ci-required-selection-fixtures.mjs';

// 661670e1 等用例随 slotFixture 移回 ci-required-selection.test.mjs（返修 09841669 第 2 点：留债，时钟读取留在已登记文件）。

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
      // Whimwren 改名 B4: the requests come under both names, the same value.
      assert.equal(options.env.CLUED_LOCAL_SUITE_JOB_PROBE, options.env.WHIMWREN_LOCAL_SUITE_JOB_PROBE);
      return JSON.parse(options.env.WHIMWREN_LOCAL_SUITE_JOB_PROBE).map((name) => `${name} ${jobStatus}`).join('\n');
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
          if (process.env.CLUED_LOCAL_SUITE_GUARD !== process.env.WHIMWREN_LOCAL_SUITE_GUARD) process.exit(9);
          const ticket = JSON.parse(process.env.WHIMWREN_LOCAL_SUITE_GUARD).requestPath;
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

test('L1: selector help distinguishes suite failure from a platform-specific interruption or timeout', () => {
  const help = spawnSync(process.execPath, ['scripts/ci/ci-required-selection.mjs', '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /1 .*suite fail/i);
  if (process.platform === 'win32') {
    assert.match(help.stdout, /130 .*interrupted/i);
    assert.match(help.stdout, /75 .*did not start within 90 minutes/i);
  } else assert.match(help.stdout, /75 .*local suite.*timeout/i);
});
