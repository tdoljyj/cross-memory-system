// The offline drill (drill/offline-drill.mjs) is a required suite of its own; this test keeps it running under the resident suite
// too, so a PR that breaks the pause door or the intake pause sees it without waiting for that suite (PR-A, task 53326f79).
// It runs the real drill in a temporary tree: no host, no network, no secret.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RESIDENT = fileURLToPath(new URL('..', import.meta.url));

test('the offline drill walks the slimmed lifecycle and passes every step', () => {
  const result = spawnSync(process.execPath, ['drill/offline-drill.mjs'], { cwd: RESIDENT, encoding: 'utf8', windowsHide: true });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  assert.equal(result.status, 0, out);
  const start = result.stdout.indexOf('\n\n');
  assert.ok(start > 0, out);
  const summary = JSON.parse(result.stdout.slice(result.stdout.indexOf('{', start)));
  assert.equal(summary.failed, 0, out);
  assert.ok(summary.steps >= 8, out);
  assert.deepEqual(summary.results.filter((entry) => !entry.ok), []);
});
