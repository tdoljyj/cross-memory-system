// The fleet publish chain, rehearsed before merge (task e4117208, PLAN-e4117208 PR-2).
//
// Nothing here is a stand-in but gh (a program on PATH) and GitHub's own servers (a local TLS endpoint behind the env proxy). The command
// line is the one the workflow file holds: the step "Build, tag, upload and seal the fleet package", read from clued-fleet-publish.yml,
// with $GITHUB_SHA and $RUNNER_TEMP replaced. The origin is a bare repository, the database is PostgreSQL with every migration, the
// delivery and input rings are child node processes. Three defects that reached main only (d796ab0e9, 225d404ee, 9a909c894) sit on
// those seams; each case below is red at the commit before its fix.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { deliverySubject } from '../fleet/delivery-preflight.mjs';
import { isTimestampVersion } from '../../src/selfcheck.mjs';
import { inProcessWorkflow } from '../fleet/publish.mjs';
import { PREREQ_CACHE_ROOT } from '../fleet/candidate-preflight.mjs';
import { commandWords, publishStep, rehearsalWorld } from './fleet-rehearsal-world.mjs';

// Embedded PostgreSQL runs only on the Windows self-hosted nodes (Linux lacks libicuuc.so.60 for initdb); the selector is taken from main, so the file skips itself.
const SKIP = process.platform !== 'win32' && '嵌入式 Postgres 仅在 Windows 自托管节点可跑';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const detail = e => `${e?.code ?? e?.message} step=${e?.step ?? '-'} ${e?.annotation ?? ''}`.trim();

test('fleet publish chain rehearsal', { skip: SKIP }, async t => {
  const world = await rehearsalWorld(t);
  const requestName = `${world.candidate.tag}.acceptance-request.json`;
  const requestBytes = world.candidate.asset(requestName);
  const requestSha256 = sha(requestBytes);
  const executor = inProcessWorkflow({ env: world.env });
  const subject = deliverySubject(JSON.parse(requestBytes), requestSha256);
  const publish = path.join(world.git.workspace, 'work', 'independent-ci-resident-v1', 'rollout', 'fleet', 'publish.mjs');

  // 225d404ee: the staged preflight runs before the version tag exists anywhere; it must not fetch it
  await t.test('T2 preflight: no tag on the remote yet, the preflight passes without fetching it', async () => {
    assert.equal(world.remoteHasTag(world.candidate.tag), false, 'the origin has no tag of this version yet');
    let result;
    try { result = await executor.fleetWorkflow('preflight', subject, { requestBytes }); } catch (e) { assert.fail(`preflight refused: ${detail(e)}`); }
    assert.equal(result.status, 'PASS');
    assert.equal(world.remoteHasTag(world.candidate.tag), false, 'the preflight did not bring the tag in');
  });

  // d796ab0e9: the job's checkout does not hold the tag the job creates through the API; the rings must fetch it from origin
  await t.test('T1 delivery ring: the tag only on the remote, the real child processes run through open', async () => {
    world.pushTag();
    assert.equal(world.remoteHasTag(world.candidate.tag), true);
    try { assert.deepEqual(await executor.open({ version: world.candidate.version, requestSha256 }), {}); } catch (e) { assert.fail(`open refused: ${detail(e)}`); }
    const door = await world.db.admin.query("select status from clued_private.owner_requests_v1 where action='fleet.accept' order by created_at desc limit 1");
    assert.equal(door.rows[0]?.status, 'pending', 'the door holds the open request');
  });

  // 9a909c894: the last step, --workflow, no index file; the Owner's grant read from the door seals the package
  await t.test('T3 last step: seal --workflow without an index, door accepted, SEALED with acceptance.json on the Release', async () => {
    const dir = path.join(world.root, 'request');
    await fs.mkdir(dir);
    const file = path.join(dir, requestName);
    await fs.writeFile(file, requestBytes);
    const seal = () => world.spawnNode([process.execPath, publish, 'seal', '--workflow', '--request', file]);
    const waiting = await seal();
    assert.equal(world.lastJson(waiting.stdout)?.status, 'FLEET_ACCEPTANCE_WAITING_OWNER', waiting.stdout.slice(-600));
    await world.approve();
    const recorded = await world.recordInterfaces();
    assert.equal(recorded.status, 0, `${recorded.stdout.slice(-400)}\n${recorded.stderr.slice(-400)}`);
    assert.match(recorded.stdout, /"recorded":true/, recorded.stdout.slice(-400));
    const sealed = await seal();
    const out = world.lastJson(sealed.stdout);
    assert.equal(out?.status, 'FLEET_ACCEPTANCE_SEALED', `${sealed.stdout.slice(-900)}\n${sealed.stderr.slice(-400)}`);
    assert.equal(sealed.status, 0);
    const names = (await world.state()).assets.map(a => a.name);
    assert.ok(names.includes(`${world.candidate.tag}.acceptance.json`), 'acceptance.json is on the Release');
    assert.equal(sha(await fs.readFile(path.join(dir, `${world.candidate.tag}.acceptance.json`))), out.acceptanceSha256);
  });

  // the one command line: red when the words are not the workflow's
  await t.test('T6 the workflow file is the only source of the command line', async () => {
    const step = await publishStep();
    const words = world.stepCommand();
    assert.deepEqual(words.slice(0, 3), ['node', 'work/independent-ci-resident-v1/rollout/fleet/publish.mjs', 'publish']);
    assert.ok(words.includes('--workflow'), 'the workflow step runs publish in workflow mode');
    assert.equal(words[words.indexOf('--commit') + 1], world.git.head);
    assert.deepEqual(Object.keys(step.env).sort(), ['CLUED_MIGRATION_DATABASE_URL', 'GH_TOKEN', 'NODE_OPTIONS']);
    const run = argv => world.spawnNode([process.execPath, ...argv.slice(1)]);
    // green: the workflow's own words get past the entry's argument checks (the subject check refuses a made-up commit, before anything is built)
    const green = await run(commandWords(step.run, { GITHUB_SHA: 'not-a-commit', RUNNER_TEMP: world.runner }));
    assert.equal(world.lastJson(green.stdout)?.code, 'PUBLISH_SUBJECT_REFUSED', green.stdout.slice(-400));
    // red: the same words without --workflow are the local publish, which does not exist any more
    const red = await run(world.stepCommand().filter(word => word !== '--workflow'));
    assert.equal(red.status, 1);
    assert.equal(world.lastJson(red.stdout)?.code, 'USAGE', red.stdout.slice(-400));
  });
});

// T4 (task e4117208, plan C): a timestamp version's guarded prereq step takes its cache root from CLUED_FLEET_PREREQ_CACHE_ROOT, and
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
  const run = await world.spawnNode([process.execPath, ...world.stepCommand().slice(1)], { CLUED_FLEET_PREREQ_CACHE_ROOT: cacheRoot });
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
});
