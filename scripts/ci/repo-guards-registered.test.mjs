// b954fe78 (PLAN-b954fe78-repo-guards-20261214 方案 A §4): a test that scans the whole repository is either a guard that
// --run-prepush and --run-files always run (REPO_GUARD_TESTS) or says why not (NOT_REPO_GUARD). A new one in neither fails here.
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NOT_REPO_GUARD, REPO_GUARD_TESTS, findUnregisteredRepoScans, repoGuardListProblems } from './ci-required-selection.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('every whole-repository scanning test is in REPO_GUARD_TESTS or NOT_REPO_GUARD', () => {
  assert.deepEqual(findUnregisteredRepoScans(ROOT), [],
    'add each file to REPO_GUARD_TESTS (runs in --run-prepush: node: and relative imports only, seconds) or to NOT_REPO_GUARD with the reason');
});

test('the guards exist and need nothing --run-prepush does not have; every exclusion has a reason', () => {
  assert.deepEqual(repoGuardListProblems(ROOT), []);
  for (const [file, reason] of Object.entries(NOT_REPO_GUARD)) assert.ok(reason.length > 10, `${file} needs a reason`);
  assert.equal(new Set(REPO_GUARD_TESTS).size, REPO_GUARD_TESTS.length, 'no duplicates');
});
