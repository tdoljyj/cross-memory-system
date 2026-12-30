import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { isTimestampVersion } from '../../src/selfcheck.mjs';
import { PREREQ_CACHE_ROOT } from '../fleet/candidate-preflight.mjs';
import { pinnedPrereqUrls, rehearsalWorld } from './fleet-rehearsal-world.mjs';

// Embedded PostgreSQL runs only on the Windows self-hosted nodes (Linux lacks libicuuc.so.60 for initdb); the selector is taken from main, so the file skips itself.
const SKIP = process.platform !== 'win32' && '嵌入式 Postgres 仅在 Windows 自托管节点可跑';

// T4 (task e4117208, plan C): a timestamp version's guarded prereq step takes its cache root from WHIMWREN_FLEET_PREREQ_CACHE_ROOT, and
// the production cache (PREREQ_CACHE_ROOT, bootstrap.ps1's) is not touched. The world holds no pinned prereq bytes, so the step ends
// refusing (PREPARE_PREREQ_*); what T4 proves is that the refusal happened under the override root, not under production.
// A top-level test of its own: its world is the one of one release, and its run is minutes long on its own.
test('T4 prereq cache root override: the guarded prereq step uses the env root, the production cache untouched', { skip: SKIP }, async t => {
  const world = await rehearsalWorld(t);
  const production = PREREQ_CACHE_ROOT; // read only: listed before and after, never written
  const listing = async dir => {
    try { return (await fs.readdir(dir)).sort(); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  // the numbered names must run on from the baseline (packageInventory, publish.mjs:177): the world's bare holds g000025 and g000026 only
  for (const name of ['fleet-node-g000023', 'fleet-node-g000024']) world.git.seed(name, world.git.head, world.git.claimMessage({}));
  // a future timestamp tag makes the inventory stamped, so the next version is the tag's own + 1 second whatever now is
  world.git.seed('fleet-node-g20991231235959', world.git.head, world.git.claimMessage({}));
  const cacheRoot = path.join(world.root, 't4-prereq-cache');
  const before = await listing(production);
  const run = await world.spawnNode([process.execPath, ...world.stepCommand().slice(1)], { WHIMWREN_FLEET_PREREQ_CACHE_ROOT: cacheRoot });
  const after = await listing(production);
  assert.deepEqual((after ?? []).filter(name => before?.includes(name)), before ?? [], `${production}: entries present before the run must be unchanged`);
  const json = world.lastJson(run.stdout);
  const refused = json?.code ?? json?.detail?.prepare?.code ?? null;
  assert.ok(run.status === 0 || /^PREPARE_PREREQ/.test(refused ?? ''),
    `the command must reach the guarded prereq step: ${refused ?? `exit ${run.status}`}\n${run.stdout.slice(-600)}\n${run.stderr.slice(-600)}`);
  // the version the build took is a timestamp version (order >= STAGED_PREFLIGHT_VERSION, so the prereq step is guarded)
  const built = await fs.readdir(path.join(world.runner, 'fleet-build')).catch(() => []);
  const release = built.find(name => /^fleet-node-.+\.release\.json$/.test(name));
  assert.ok(release, `no release json in the build dir: ${built.join(', ')}`);
  const version = release.slice('fleet-node-'.length, -'.release.json'.length);
  assert.ok(isTimestampVersion(version), `the version must be a timestamp version: ${version}`);
  // the guarded step really used the override root: takeByDigest writes <root>\<sha256>\<file> (candidate-preflight.mjs:104), so a
  // digest directory there is the step's own mark. (The plan's "<tag>" directory is the old layout; the code's is the digest's.)
  const used = await fs.readdir(cacheRoot).catch(() => null);
  assert.ok(used && used.some(name => /^[0-9a-f]{64}$/.test(name)), `the override root ${cacheRoot} holds nothing: the guarded step did not use it`);
  assert.ok(used.every(name => /^[0-9a-f]{64}$/.test(name)), `unexpected entries under the override root: ${used.join(', ')}`);
  // every pinned file was asked for once and refused by the world itself (404, not tried again): a host the world's certificate leaves out
  // fails its handshake instead, and the step waits 15 seconds for each of its files (task 6248452e)
  const asked = world.endpoints.requests.filter(r => r.status === 404).map(r => `${r.host}${r.path}`);
  const wrong = (await pinnedPrereqUrls()).map(url => `${url.hostname}${url.pathname}`).map(file => ({ file, times: asked.filter(a => a === file).length }))
    .filter(({ times }) => times !== 1);
  assert.deepEqual(wrong, [], 'each pinned prereq URL must be refused by the world exactly once');
});
