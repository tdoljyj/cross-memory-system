// The previous-generation contract replay, in a pull request (task 976a131c): the latest sealed generation (the newest
// fleet-node-g* tag HEAD descends from) replayed against this tree with previous-interface-check.mjs previousContractCheck,
// from the local git only. The release preflight stays the authoritative check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as previousCheck from '../../../work/independent-ci-resident-v1/rollout/fleet/previous-interface-check.mjs';

const { migrationTreeDigest, previousContractCheck, PREVIOUS_INTERFACE_TIMEOUT_MS } = previousCheck;
const CONTRACT_FILE = 'apps/clued-cloud/tests/fleet-node-contract-db.test.mjs';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const git = (args, options = {}) => execFileSync('git', args, { cwd: root, encoding: 'utf8', ...options }).trim();
const head = () => git(['rev-parse', '--verify', 'HEAD^{commit}']);
function latestSealed() {
  const tag = git(['describe', '--tags', '--abbrev=0', '--match', 'fleet-node-g*', 'HEAD']);
  return { tag, commit: git(['rev-parse', '--verify', `${tag}^{commit}`]) };
}

// A commit on top of `parent` that adds one file, written without touching the checkout, its index or any ref.
function commitAdding(parent, file, text) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'fleet-contract-break-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index'), GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    git(['read-tree', parent], { env });
    const blob = git(['hash-object', '-w', '--stdin'], { env, input: text });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env });
    const tree = git(['write-tree'], { env });
    return git(['commit-tree', tree, '-p', parent, '-m', 'fixture: a candidate that breaks the node contract'], { env });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('the latest sealed generation\'s node contract replays against this tree, zero skipped', async () => {
  const commit = head();
  const previous = latestSealed();
  const result = await previousContractCheck({ root, commit, previous: { commit: previous.commit }, timeoutMs: PREVIOUS_INTERFACE_TIMEOUT_MS });
  assert.deepEqual(result, { status: 'PASS', commit, previousCommit: previous.commit, migrationsSha256: migrationTreeDigest(commit, root),
    files: [CONTRACT_FILE] }, previous.tag);
});

// Refused because the contract's call failed, not because the replay could not set up its database (task 976a131c,
// PLAN-1517-windows-initdb-20261204: on the hosted runner initdb failed and this case passed all the same).
test('a candidate whose migration takes a node RPC away from anon is refused', async () => {
  const previous = latestSealed();
  const breaking = commitAdding(head(), 'apps/clued-cloud/supabase/migrations/29991231000000_fleet_contract_break_fixture.sql',
    'revoke execute on function public.clued_work_verify_v1(text, jsonb) from public, anon;\n');
  await assert.rejects(previousContractCheck({ root, commit: breaking, previous: { commit: previous.commit }, timeoutMs: PREVIOUS_INTERFACE_TIMEOUT_MS }),
    (error) => {
      assert.match(error.message, /^FLEET_PREVIOUS_TESTS_FAILED\n/, error.message);
      assert.match(error.message, /clued_work_verify_v1/, error.message);
      assert.doesNotMatch(error.message, /Postgres init script failed|initdb/, error.message);
      return true;
    });
});

test('the contract file holds the shape the replay holds it to (assertContractShape, shared)', async () => {
  const commit = head();
  previousCheck.assertContractShape(readFileSync(path.join(root, CONTRACT_FILE), 'utf8'),
    { file: CONTRACT_FILE, packageFiles: await previousCheck.packageFilesOf(root, commit) });
});

test('the coverage gate names every package RPC the contract did not call, all at once', async () => {
  const { assertExercised, FLEET_PREVIOUS_CONTRACT_UNEXERCISED, packageRpcSurface } = await import('./fleet-node-contract-fixture.mjs');
  const surface = await packageRpcSurface(root);
  for (const name of ['clued_ci_connection_self_v1', 'clued_work_verify_v1', 'clued_fleet_accept_status_v1', 'clued_owner_grant_door_consume_v1',
    'clued_work_merge_slot_holders_v1']) assert.ok(surface.includes(name), name);
  assert.ok(!surface.includes('clued_ci_connection_renew_v1'), 'a schema readback the publisher writes as public.<name> is not a node call');
  const all = new Map(surface.map(name => [name, 1]));
  assert.doesNotThrow(() => assertExercised(surface, all));
  const partial = new Map(all);
  partial.delete('clued_work_merge_slot_holders_v1');
  partial.set('clued_fleet_accept_status_v1', 0);
  assert.throws(() => assertExercised(surface, partial),
    { message: `${FLEET_PREVIOUS_CONTRACT_UNEXERCISED} clued_fleet_accept_status_v1 clued_work_merge_slot_holders_v1` });
});
