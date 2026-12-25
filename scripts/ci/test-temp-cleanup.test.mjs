// scripts/ci/test-temp-cleanup.mjs (task 2027641b). Lock errors and processes are injected here; the runs against a
// real Windows lock are in work/independent-ci-resident-v1/test/temp-cleanup.test.mjs (a win32 suite).
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HOST_HARNESS_ROOT, TEMP_CLEANUP_DEFAULTS, deleteInTest, removeTestDirectory } from './test-temp-cleanup.mjs';

const lockError = (code = 'EBUSY') => Object.assign(new Error(`${code}: resource busy or locked, unlink 'x'`), { code });
const DIRECTORY = path.join(os.tmpdir(), 'temp-cleanup-fake', 'held');
// No real waiting and no real removal: every call is only recorded.
const harness = (overrides = {}) => {
  const state = { logs: [], order: [] };
  return { state, deps: {
    log: (message) => state.logs.push(message),
    sleep: async () => {},
    readdir: async () => ['node.exe'],
    rm: async (target) => { state.order.push(`rm ${path.basename(target)}`); },
    ...overrides,
  } };
};

test('the defaults are one outer attempt with three fs.rm retries', () => {
  assert.deepEqual([TEMP_CLEANUP_DEFAULTS.attempts, TEMP_CLEANUP_DEFAULTS.maxRetries, TEMP_CLEANUP_DEFAULTS.retryDelay], [1, 3, 100]);
});

test('a directory that stays held: removeTestDirectory warns once and returns false, deleteInTest throws', async () => {
  const held = { rm: async () => { throw lockError(); } };
  const { state, deps } = harness(held);
  assert.equal(await removeTestDirectory(DIRECTORY, deps), false);
  assert.equal(state.logs.length, 1);
  assert.match(state.logs[0], /^could not remove .*held after 1 attempts \(EBUSY\); 1 entry left$/);
  await assert.rejects(deleteInTest(DIRECTORY, harness(held).deps), { code: 'EBUSY' });
});

test('outside the temp directory, or the temp root itself, nothing is removed; within names one more parent', async () => {
  const outside = path.resolve(os.tmpdir(), '..', 'temp-cleanup-outside');
  for (const bad of [os.tmpdir(), outside, HOST_HARNESS_ROOT, 'relative', undefined]) {
    const { state, deps } = harness();
    assert.equal(await removeTestDirectory(bad, deps), false, String(bad));
    assert.match(state.logs[0], /refusing to remove/);
    await assert.rejects(deleteInTest(bad, deps), /refusing to remove/, String(bad));
    assert.deepEqual(state.order, [], String(bad));
  }
  const { state, deps } = harness();
  const within = path.dirname(outside);
  assert.equal(await removeTestDirectory(outside, { ...deps, within }), true);
  await deleteInTest(outside, { ...deps, within });
  assert.equal(await removeTestDirectory(within, { ...deps, within }), false, 'the named parent itself is kept');
  assert.equal(state.order.length, 2);
});

test('children that have not exited are waited for before the removal', async () => {
  let polls = 2;
  const { state, deps } = harness();
  const alive = (pid) => { state.order.push(`alive ${pid}`); return polls-- > 0; };
  const children = [{ pid: 4242, exitCode: null, signalCode: null }, { pid: 1, exitCode: 0, signalCode: null },
    { pid: 2, exitCode: null, signalCode: 'SIGTERM' }];
  assert.equal(await removeTestDirectory(DIRECTORY, { ...deps, alive, children }), true);
  assert.deepEqual(state.order, ['alive 4242', 'alive 4242', 'alive 4242', 'rm held']);
});
