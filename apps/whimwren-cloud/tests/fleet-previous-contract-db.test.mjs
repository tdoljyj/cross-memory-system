// The previous-generation contract replay, in a pull request (task 976a131c): the latest sealed generation (the newest
// fleet-node-g* or fleet-node-v* tag HEAD descends from) replayed against this tree with previous-interface-check.mjs previousContractCheck,
// from the local git only. The release preflight stays the authoritative check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as previousCheck from '../../../work/independent-ci-resident-v1/rollout/fleet/previous-interface-check.mjs';
import { removeTestDirectory } from './cluster-cleanup.mjs';

const { migrationTreeDigest, previousContractCheck } = previousCheck;
const CONTRACT_FILE = 'apps/whimwren-cloud/tests/fleet-node-contract-db.test.mjs';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const git = (args, options = {}) => execFileSync('git', args, { cwd: root, encoding: 'utf8', ...options }).trim();
const head = () => git(['rev-parse', '--verify', 'HEAD^{commit}']);
// The replay reports the contract file where the sealed tag's tree has it: a tag sealed before the
// B5 move (apps/clued-cloud to apps/whimwren-cloud) still names the old directory.
function contractFileAt(commit) {
  for (const file of [CONTRACT_FILE, CONTRACT_FILE.replace(/^apps\/whimwren-cloud\//, 'apps/clued-cloud/')]) {
    try {
      git(['cat-file', '-e', `${commit}:${file}`], { stdio: ['ignore', 'pipe', 'ignore'] });
      return file;
    } catch { /* not at this path in that commit */ }
  }
  throw new Error(`no fleet-node-contract-db.test.mjs at ${commit}`);
}
function latestSealed() {
  const tag = git(['describe', '--tags', '--abbrev=0', '--match', 'fleet-node-g*', '--match', 'fleet-node-v*', 'HEAD']);
  return { tag, commit: git(['rev-parse', '--verify', `${tag}^{commit}`]) };
}

// A commit on top of `parent` that adds or replaces files ({ path: text }), written without touching the checkout, its index or any ref.
async function commitWriting(parent, files) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'fleet-contract-break-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index'), GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
    git(['read-tree', parent], { env });
    for (const [file, text] of Object.entries(files)) {
      const blob = git(['hash-object', '-w', '--stdin'], { env, input: text });
      git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env });
    }
    const tree = git(['write-tree'], { env });
    return git(['commit-tree', tree, '-p', parent, '-m', 'fixture: a candidate that breaks the node contract'], { env });
  } finally {
    await removeTestDirectory(scratch);
  }
}

test('the latest sealed generation\'s node contract replays against this tree, zero skipped', async () => {
  const commit = head();
  const previous = latestSealed();
  const result = await previousContractCheck({ root, commit, previous: { commit: previous.commit } });
  assert.deepEqual(result, { status: 'PASS', commit, previousCommit: previous.commit, migrationsSha256: migrationTreeDigest(commit, root),
    files: [contractFileAt(previous.commit)] }, previous.tag);
});

// Task 2027641b: the candidate's fixture imported a helper new in scripts/ci, and the replay tree did not have it (ERR_MODULE_NOT_FOUND).
test('a repository file the fixture needs and the previous commit lacks goes into the replay; one it has stays the previous one', async () => {
  const appDir = previousCheck.appDirAt(head(), root);
  const fixtureFile = `${appDir}/tests/fleet-node-contract-fixture.mjs`;
  const fixture = git(['show', `${head()}:${fixtureFile}`]);
  const candidate = await commitWriting(head(), {
    [fixtureFile]: `import '../../../scripts/ci/replay-new-helper.mjs';\nimport '../../../scripts/ci/test-clock-guard.mjs';\n${fixture}\n`,
    'scripts/ci/replay-new-helper.mjs': "import './replay-new-inner.mjs';\nimport './test-clock-guard.mjs';\n",
    'scripts/ci/replay-new-inner.mjs': 'export {};\n',
  });
  const { files } = await previousCheck.contractFixtureClosure(candidate, appDir, { commit: head(), appDir }, { cwd: root, maxBuffer: 1 << 26 });
  assert.deepEqual(files.filter(file => !file.startsWith(`${appDir}/tests/`)),
    ['scripts/ci/replay-new-helper.mjs', 'scripts/ci/replay-new-inner.mjs']);
});

// Refused because the contract's call is refused, not because the replay could not set up its database or its own fixture
// (task 976a131c, PLAN-1517-windows-initdb-20261204: on the hosted runner initdb failed and this case passed all the same).
// A real revoke PR also drops the signature from the fixture's CI_SIGNATURES (else the fixture's own anon-grant check
// rejects it at set-up, before any contract call), so this candidate does both.
test('a candidate whose migration takes a node RPC away from anon is refused at the contract call', async () => {
  const previous = latestSealed();
  const fixtureFile = 'apps/whimwren-cloud/tests/worker-gateway-caller-fixture.mjs';
  const fixture = git(['show', `${head()}:${fixtureFile}`]);
  assert.ok(fixture.includes("'whimwren_work_verify_v1(text,jsonb)', "), 'the signature to drop is still in CI_SIGNATURES');
  const breaking = await commitWriting(head(), {
    'apps/whimwren-cloud/supabase/migrations/29991231000000_fleet_contract_break_fixture.sql':
      'revoke execute on function public.whimwren_work_verify_v1(text, jsonb) from public, anon;\n',
    [fixtureFile]: fixture.replace("'whimwren_work_verify_v1(text,jsonb)', ", ''),
  });
  await assert.rejects(previousContractCheck({ root, commit: breaking, previous: { commit: previous.commit } }),
    (error) => {
      assert.match(error.message, /^FLEET_PREVIOUS_TESTS_FAILED\n/, error.message);
      assert.match(error.message, /^✖ failing tests:/m, error.message);
      assert.match(error.message, /fleet-node-contract-db\.test\.mjs/, error.message);
      assert.doesNotMatch(error.message, /Postgres init script failed|initdb/, error.message);
      assert.doesNotMatch(error.message, /assertGatewayCloseoutBoundary|at async schedulingFixture|at async contractFixture/, error.message);
      return true;
    });
});

test('without timeoutMs the replay sets no time limit of its own (fails in git, not in the signal)', async () => {
  const missing = path.join(os.tmpdir(), 'fleet-no-such-root-976a131c');
  await assert.rejects(previousContractCheck({ root: missing, commit: 'a'.repeat(40), previous: { commit: 'b'.repeat(40) }, timeoutMs: undefined }),
    (error) => {
      assert.ok(!(error instanceof TypeError) && !(error instanceof RangeError), `${error.name}: ${error.message}`);
      return true;
    });
});

test('the contract file holds the shape the replay holds it to (assertContractShape, shared)', async () => {
  const commit = head();
  previousCheck.assertContractShape(readFileSync(path.join(root, CONTRACT_FILE), 'utf8'),
    { file: CONTRACT_FILE, packageFiles: await previousCheck.packageFilesOf(root, commit) });
});

test('the coverage gate names every package RPC the contract did not call, all at once', async () => {
  // The surface is the names the package spells of the interfaces a migration defines as `function public.<name>(`. The migrations
  // spell clued_* only (the expand migration 20261217000000 renames them in the catalog); the package spells whimwren_*, and
  // clued_* where a pinned or inventory file still does. A name counts under either prefix, so a renamed call stays on the surface.
  const { assertExercised, FLEET_PREVIOUS_CONTRACT_UNEXERCISED, packageRpcSurface } = await import('./fleet-node-contract-fixture.mjs');
  const surface = await packageRpcSurface(root);
  for (const name of ['whimwren_work_verify_v1', 'whimwren_fleet_accept_notice_v1', 'whimwren_owner_grant_door_consume_v1',
    'whimwren_work_merge_slot_touch_v1', 'whimwren_ci_connection_self_v1']) assert.ok(surface.includes(name), name);
  for (const name of ['clued_ci_connection_renew_v1', 'whimwren_ci_connection_renew_v1']) assert.ok(!surface.includes(name), 'a schema readback the publisher writes as public.<name> is not a node call');
  // One interface may be on the surface under both names; the counts below are per interface.
  const old = name => name.replace(/^whimwren_/, 'clued_');
  const all = new Map(surface.map(name => [name, 1]));
  assert.doesNotThrow(() => assertExercised(surface, all));
  const missingOf = (...rest) => surface.filter(name => rest.includes(name.replace(/^(?:clued|whimwren)_/, ''))).sort().join(' ');
  const partial = new Map(all);
  for (const name of ['clued_work_merge_slot_touch_v1', 'whimwren_work_merge_slot_touch_v1']) partial.delete(name);
  partial.set('whimwren_fleet_accept_notice_v1', 0);
  assert.throws(() => assertExercised(surface, partial),
    { message: `${FLEET_PREVIOUS_CONTRACT_UNEXERCISED} ${missingOf('fleet_accept_notice_v1', 'work_merge_slot_touch_v1')}` });
  // Rename B8: both sides fold clued_X to whimwren_X, whichever side spells which.
  const renamed = new Map(surface.map(name => [name.replace(/^clued_/, 'whimwren_'), 1]));
  assert.ok([...renamed.keys()].every(name => name.startsWith('whimwren_')), [...renamed.keys()].join(' '));
  assert.doesNotThrow(() => assertExercised(surface, renamed));
  assert.doesNotThrow(() => assertExercised(surface, new Map(surface.map(name => [old(name), 1]))));
  assert.doesNotThrow(() => assertExercised(['whimwren_work_verify_v1'], new Map([['clued_work_verify_v1', 1]])));
  // Only the same name after the prefix: a really missing interface still fails, whatever near names were called.
  renamed.delete('whimwren_work_merge_slot_touch_v1');
  for (const near of ['work_merge_slot_touch_v1', 'whimwren_work_merge_slot_touch_v2', 'whimwren_merge_slot_touch_v1',
    'whimwren_whimwren_work_merge_slot_touch_v1', 'other_work_merge_slot_touch_v1']) renamed.set(near, 1);
  assert.throws(() => assertExercised(surface, renamed),
    { message: `${FLEET_PREVIOUS_CONTRACT_UNEXERCISED} ${missingOf('work_merge_slot_touch_v1')}` });
});
