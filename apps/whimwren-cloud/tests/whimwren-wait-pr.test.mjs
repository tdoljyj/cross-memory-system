import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'whimwren-wait-pr.mjs');
const { collectFailures, decideOutcome } = await import(new URL(`file:///${script.replace(/\\/g, '/')}`).href);

test('collectFailures: flat array form', () => {
  const rollup = [
    { name: 'a-pass', conclusion: 'SUCCESS' },
    { name: 'b-fail', conclusion: 'FAILURE' },
    { name: 'c-timeout', conclusion: 'TIMED_OUT' },
    { name: 'd-skip', conclusion: 'SKIPPED' },
    { name: 'e-pending', conclusion: null },
  ];
  assert.deepEqual(collectFailures(rollup), ['b-fail', 'c-timeout']);
});

test('collectFailures: nodes form', () => {
  const rollup = { nodes: [{ name: 'x', conclusion: 'FAILURE' }, { name: 'y', conclusion: 'SUCCESS' }] };
  assert.deepEqual(collectFailures(rollup), ['x']);
});

test('collectFailures: empty and missing', () => {
  assert.deepEqual(collectFailures([]), []);
  assert.deepEqual(collectFailures(undefined), []);
  assert.deepEqual(collectFailures(null), []);
});

test('decideOutcome: merged wins even with failures', () => {
  assert.equal(decideOutcome({ state: 'MERGED', failures: ['x'] }), 'merged');
});

test('decideOutcome: closed wins over failures', () => {
  assert.equal(decideOutcome({ state: 'CLOSED', failures: ['x'] }), 'closed');
});

test('decideOutcome: open with failures is red', () => {
  assert.equal(decideOutcome({ state: 'OPEN', failures: ['ci'] }), 'red');
});

test('decideOutcome: open without failures is pending', () => {
  assert.equal(decideOutcome({ state: 'OPEN', failures: [] }), 'pending');
});

test('script exits 4 on missing PR number', () => {
  const res = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(res.status, 4);
  assert.match(res.stdout, /WAIT_PR: error/);
});