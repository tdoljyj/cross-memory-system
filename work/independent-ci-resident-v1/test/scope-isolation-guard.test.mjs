import test from 'node:test';
import assert from 'node:assert/strict';
import { checkScopeIsolation } from './scope-isolation.mjs';
import { selectSuites, SUITE_COMMANDS } from '../../../scripts/ci/ci-required-selection.mjs';

test('policy scope guard discovers a newly declared per PR limit and refuses missing or detached tests', () => {
  const policy = "check(int(p.limits.examplePer24h, 1, 6), 'LIMIT'); // per PR commit\n";
  assert.deepEqual(checkScopeIsolation(policy, []).missing, ['limits.examplePer24h']);
  assert.deepEqual(checkScopeIsolation(policy, ['// scope-isolation: limits.examplePer24h']).missing, ['limits.examplePer24h']);
  assert.deepEqual(checkScopeIsolation(policy, ["// scope-isolation: limits.examplePer24h\ntest('other subject full leaves this subject runnable', async () => { assert.equal(1, 1); });"]).missing, []);
  assert.deepEqual(checkScopeIsolation('// limits.unusualLimit (6 per PR), limits.globalLimit (48 global)\n', []).missing, ['limits.unusualLimit']);
  assert.deepEqual(checkScopeIsolation('// limits.unusualLimit\n// (6 per PR commit), limits.globalLimit (48 global)\n', []).missing, ['limits.unusualLimit']);
});

// PR-A (task 53326f79, plan S8 癸′-2 2.1): the run queue, the executor and their per-PR budgets went with the old road, so five
// policy keys have no reader left. src/policy.mjs is untouched — the installed policy.json's strict key check runs on the frozen
// upgrade path — so the keys stay as compatibility for installed policies. This is the explicit list of exactly the keys whose
// readers went with S8 癸′-2: every key outside it still needs a reader, and a listed key that gets a reader back is reported too
// (the list may not go stale).
const RETIRED_READERS = Object.freeze(['breaker.network.releasesPerHeadPer24h', 'limits.perPrBatchesPer24h', 'limits.reevaluationsPerPrHeadPer24h',
  'limits.releasesPerHeadPer24h', 'park.stage8RetriesPer24h']);

test('scope guard reads the repository policy and real isolation tests', async () => {
  const fs = await import('node:fs/promises');
  const root = new URL('../', import.meta.url);
  const tests = await fs.readdir(new URL('test/', root));
  const result = checkScopeIsolation(await fs.readFile(new URL('src/policy.mjs', root), 'utf8'),
    await Promise.all(tests.filter(n => n.endsWith('.test.mjs') && n !== 'scope-isolation-guard.test.mjs').map(n => fs.readFile(new URL(`test/${n}`, root), 'utf8'))));
  assert.ok(result.required.includes('park.stage8RetriesPer24h'));
  assert.ok(result.required.includes('breaker.network.releasesPerHeadPer24h'));
  assert.deepEqual(RETIRED_READERS.filter(key => !result.required.includes(key)), [], '清单里的键不再由 policy.mjs 声明：清单已过时');
  assert.deepEqual(result.required.filter(key => !RETIRED_READERS.includes(key) && result.missing.includes(key)), [], '清单外的键仍须有读者');
  assert.deepEqual(result.required.filter(key => RETIRED_READERS.includes(key) && !result.missing.includes(key)), [], '清单里的键重新有了读者：清单已过时');
  for (const key of result.required) {
    const bodies = await Promise.all(tests.filter(n => n.endsWith('.test.mjs') && n !== 'scope-isolation-guard.test.mjs').map(n => fs.readFile(new URL(`test/${n}`, root), 'utf8')));
    assert.ok(checkScopeIsolation(await fs.readFile(new URL('src/policy.mjs', root), 'utf8'), bodies.map(body => body.replace(`// scope-isolation: ${key}`, '// removed marker'))).missing.includes(key));
  }
  for (const changed of ['work/independent-ci-resident-v1/test/scope-isolation.mjs', 'work/independent-ci-resident-v1/src/policy.mjs', 'work/independent-ci-resident-v1/test/budget-isolation.test.mjs'])
    assert.ok(selectSuites('ci-suites', [changed]).suites.includes('resident-node'));
  assert.ok(SUITE_COMMANDS['resident-node'].some(c => c.argv.includes('{tests:test}')));
});
