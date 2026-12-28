// The Windows queue through withLocalSuiteSlot (task 7938efeb): the identity probe is PowerShell's and the sampling
// queue is Windows-only (off Windows the queue is the old global one), so these cases only mean something on Windows.
// The selection suite runs on both platforms and runs them where they can; the pure cases stay in local-suite-slots.test.mjs.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { removeTestDirectory } from './test-temp-cleanup.mjs';

const GIB = 1024 ** 3;
const windowsOnly = { skip: process.platform !== 'win32' };

// The ticket name's -targeted suffix (local-suite-slots.mjs, queueSuite) and the mode handed to queueState are what keep
// the two queues apart in a real run; the pure cases above cannot see either, so this goes through withLocalSuiteSlot.
// A live whole-suite ticket (this process's own pid, identity probe mocked) sits un-granted in the directory with 8 GiB
// published; the host has 2 GiB free: room for a targeted run (0.5 GiB), not for a whole-suite one (8 GiB).
function mixedQueueFixture(t, { stopAtSample }) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'whimwren-slots-mixed-'));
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
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await removeTestDirectory(directory);
  });
  const waiting = path.join(directory, `whimwren-local-suite-v1-${process.pid}-123456789-${randomUUID()}`);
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
  windowsOnly, async (t) => {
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
  windowsOnly, async (t) => {
    const fixture = mixedQueueFixture(t, { stopAtSample: false });
    const result = await fixture.run({ files: null }, { waitMs: 1_000, reportMs: 100 });
    assert.equal(result, 124, fixture.lines.join('\n'));
    const queued = fixture.lines.filter((line) => /queue position 2;/.test(line));
    assert.ok(queued.length >= 1, fixture.lines.join('\n'));
    for (const line of queued) assert.match(line, new RegExp(`waiting behind full tickets: ci-suites \\(PID ${process.pid}\\)`));
    assert.match(queued[0], /first of them lacks physical memory \(need 8\.0 GiB, have 2\.0 GiB\)/);
  });
