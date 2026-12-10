// Task 57445713 (FABLE-auto-release-20261122 §2–§4, §7; PLAN-57445713-cd-status-20261211 §3 step 4): a push to main
// releases the Workers with no one dispatching. The plan job decides from the public edge and git alone, before any
// credential; the release job runs the existing deploy or release steps on its verdict; the halt job disables the
// workflow only in FABLE §4's two cases. Migrations stay with clued-migrate-on-main.yml.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELEASE_INPUTS, isReleaseInput, planRelease } from '../scripts/release-plan.mjs';
import { HALT_AFTER_ROLLBACKS, HALT_STEP, RELEASE_JOB, ROLLBACK_STEP, FIRST_DEPLOY_STEP, classifyRun, decideHalt }
  from '../scripts/release-halt.mjs';
import { WRANGLER_CONFIGS } from '../scripts/release-worker-versions.mjs';

const WORKFLOW_PATH = new URL('../../../.github/workflows/clued-cloud-production-release.yml', import.meta.url);
const workflowText = readFileSync(WORKFLOW_PATH, 'utf8');
const workflow = createRequire(import.meta.url)('yaml').parse(workflowText);
const expressionOf = (value) => String(value).trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').replace(/\s+/g, ' ');
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const edges = (main, connect = main) => async () => ({ 'clued-cloud': { source_commit: main }, 'clued-connect': { source_commit: connect, revision: 'r' } });

// ---- the trigger -------------------------------------------------------------------------------------------------

test('a push to main starts the workflow with no paths filter; the plan job runs only the first attempt of that push', () => {
  assert.deepEqual(workflow.on.push, { branches: ['main'] }, 'push to main, every path: a docs-only merge and a yielded one are planned too');
  assert.equal(workflow.on.schedule, undefined);
  assert.equal(workflow.on.workflow_run, undefined);
  const plan = workflow.jobs.plan;
  assert.ok(plan, 'a plan job');
  assert.equal(expressionOf(plan.if), "github.event_name == 'push' && inputs.mode == '' && github.ref == 'refs/heads/main' && " +
    "github.run_attempt == '1'");
  for (const id of ['release', 'halt']) {
    assert.match(expressionOf(workflow.jobs[id].if), /github\.event_name == 'push' && inputs\.mode == '' && github\.run_attempt == '1'/, id);
  }
});

test('the plan job reads no credential: no environment, no secret, a read-only token', () => {
  const plan = workflow.jobs.plan;
  assert.equal(plan.environment, undefined);
  assert.deepEqual(plan.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(plan), /secrets\.|vars\.|GH_TOKEN|github\.token/);
  assert.deepEqual(Object.keys(plan.outputs), ['mode']);
  assert.equal(expressionOf(plan.outputs.mode), 'steps.plan.outputs.mode');
  const run = plan.steps.find((step) => step.id === 'plan');
  assert.equal(run.run, 'node scripts/release-plan.mjs');
  // The checkout reads the whole history: the diff runs from the served commit, however far back.
  const checkout = plan.steps.find((step) => String(step.uses ?? '').startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0);
  assert.equal(checkout.with['persist-credentials'], false);
});

// ---- the plan ----------------------------------------------------------------------------------------------------

test('a commit that is not main\'s tip yields before reading the edge', async () => {
  let read = false;
  const result = await planRelease({ head: A, tip: B, readEdges: async () => { read = true; return edges(C)(); }, changedFiles: () => [] });
  assert.deepEqual({ mode: result.mode, reason: result.reason }, { mode: '', reason: 'not_tip' });
  assert.equal(read, false);
});

test('only documentation or tests changed since the served commit: nothing to release', async () => {
  const result = await planRelease({ head: A, tip: A, readEdges: edges(B),
    changedFiles: () => ['apps/clued-cloud/docs/x.md', 'apps/clued-cloud/tests/a.test.mjs', '.github/workflows/x.yml'] });
  assert.deepEqual({ mode: result.mode, reason: result.reason }, { mode: '', reason: 'nothing' });
  const same = await planRelease({ head: A, tip: A, readEdges: edges(A), changedFiles: () => { throw new Error('no diff to self'); } });
  assert.equal(same.mode, '');
});

test('a changed wrangler production configuration takes the deploy steps, any other release input the release steps', async () => {
  for (const config of WRANGLER_CONFIGS) {
    const result = await planRelease({ head: A, tip: A, readEdges: edges(B), changedFiles: () => ['apps/clued-cloud/worker/a.ts', config] });
    assert.equal(result.mode, 'deploy', config);
  }
  const code = await planRelease({ head: A, tip: A, readEdges: edges(B), changedFiles: () => ['apps/clued-cloud/worker/a.ts'] });
  assert.equal(code.mode, 'release');
  // Each edge is compared on its own: a configuration only one edge's commit lacks still takes deploy.
  const split = await planRelease({ head: A, tip: A, readEdges: edges(B, C),
    changedFiles: (commit) => (commit === C ? [WRANGLER_CONFIGS[2]] : ['apps/clued-cloud/worker/a.ts']) });
  assert.equal(split.mode, 'deploy');
});

test('an unreadable edge or an unknown served commit fails the plan; it never guesses', async () => {
  await assert.rejects(planRelease({ head: A, tip: A, changedFiles: () => [],
    readEdges: async () => ({ 'clued-cloud': { error: 'HTTP 503' }, 'clued-connect': { source_commit: B, revision: 'r' } }) }), /clued-cloud/);
  await assert.rejects(planRelease({ head: A, tip: A, readEdges: edges(B), changedFiles: () => { throw new Error('git cannot compare'); } }),
    /git cannot compare/);
});

test('only a change to a release input is something to release', () => {
  for (const file of ['apps/clued-cloud/worker/storage-read-pdf-common.ts', 'apps/clued-cloud/app/confirm/[id]/page.tsx',
    'apps/clued-cloud/supabase/migrations/20261201000000_x.sql', 'apps/clued-cloud/package-lock.json',
    'apps/clued-cloud/wrangler.production.jsonc', 'apps/clued-cloud/scripts/build-verified.sh',
    'apps/clued-cloud/scripts/generate-agent-contract.mjs', 'apps/clued-cloud/worker/generated/agent-contract.ts',
    'apps/kooyumi-connect/worker.mjs', 'kernel/host/resource-center-cloud-executor.mjs', 'protocol/agent/agent-contract.md',
    'development/contracts/storage/StorageDemandRenewal.v0.1.json']) {
    assert.equal(isReleaseInput(file), true, file);
  }
  for (const file of ['apps/clued-cloud/tests/production-release-gate.test.mjs', 'apps/clued-cloud/docs/x.md', 'apps/clued-cloud/AGENTS.md',
    'apps/clued-cloud/worker/generated/components.ts', 'config/clued-components.json', 'apps/clued-cloud/scripts/production-release-gate.mjs',
    'apps/clued-cloud/scripts/release-plan.mjs', 'apps/clued-cloud/supabase/ledger/production-history.json',
    'apps/kooyumi-connect/tests/worker.test.mjs', 'apps/kooyumi-connect/README.md', '.github/workflows/clued-cloud-production-release.yml',
    'scripts/ci/clued-release-grant.mjs', 'development/contracts/storage/StorageNormalUse.v0.1.md']) {
    assert.equal(isReleaseInput(file), false, file);
  }
  assert.ok(RELEASE_INPUTS.length > 0 && Object.isFrozen(RELEASE_INPUTS));
});

// What the Workers are built from: the relative imports (and new URL reads) of the Worker, application and build
// sources, followed through every file they reach. Each must be a release input, or a merge that changes only it would
// leave production on the old code. The component-version list is the one deliberate exception: a version-only change
// rides with the next release.
test('every file the Worker sources import is a release input', async () => {
  const repository = fileURLToPath(new URL('../../../', import.meta.url));
  const roots = ['apps/clued-cloud/app', 'apps/clued-cloud/lib', 'apps/clued-cloud/worker', 'apps/clued-cloud/db',
    'apps/clued-cloud/schemas', 'apps/clued-cloud/build', 'apps/clued-cloud/vite.config.ts',
    'apps/clued-cloud/scripts/build-pdf-extractor.mjs', 'apps/clued-cloud/scripts/generate-agent-contract.mjs',
    'apps/kooyumi-connect/worker.mjs', 'apps/kooyumi-connect/build-release.mjs'];
  const exceptions = new Set(['config/clued-components.json', 'apps/clued-cloud/worker/generated/components.ts']);
  const source = /\.(?:[cm]?[jt]sx?)$/;
  const queue = [];
  const walk = async (relative) => {
    let entries;
    try { entries = await readdir(path.join(repository, relative), { withFileTypes: true }); } catch { queue.push(relative); return; }
    for (const entry of entries) await walk(path.posix.join(relative, entry.name));
  };
  for (const root of roots) await walk(root);
  const seen = new Set();
  const uncovered = [];
  const resolve = (from, specifier) => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier)).replace(/\/$/, '');
    for (const candidate of [base, ...['.ts', '.tsx', '.mjs', '.js', '.json'].map((x) => base + x),
      ...['/index.ts', '/index.tsx', '/index.mjs', '/index.js'].map((x) => base + x)]) {
      try { if (readFileSync(path.join(repository, candidate)) !== undefined) return candidate; } catch { /* next */ }
    }
    return base;
  };
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file) || file.includes('/node_modules/') || file.startsWith('node_modules/')) continue;
    seen.add(file);
    if (!exceptions.has(file) && !isReleaseInput(file)) uncovered.push(file);
    if (!source.test(file)) continue;
    const text = readFileSync(path.join(repository, file), 'utf8');
    for (const match of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|new URL\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      queue.push(resolve(file, match[1]));
    }
  }
  assert.ok(seen.size > 150, `${seen.size} files reached`);
  assert.ok(seen.has('kernel/host/resource-center-cloud-executor.mjs') && seen.has('protocol/agent/agent-contract.md'));
  assert.deepEqual(uncovered, []);
});

// ---- the halt ----------------------------------------------------------------------------------------------------

const job = (name, steps) => ({ name, steps: Object.entries(steps).map(([step, conclusion]) => ({ name: step, conclusion })) });
const releasedRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [ROLLBACK_STEP]: 'skipped' })];
const rolledBackRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [ROLLBACK_STEP]: 'success' })];
const rollbackFailedRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'failure', [ROLLBACK_STEP]: 'failure' })];
const refusedRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'skipped', [ROLLBACK_STEP]: 'skipped' })];
const nothingRun = [job('plan', {})];

test('a run is classified by its release job: rolled back, rollback failed, released, or nothing deployed', () => {
  assert.equal(classifyRun(rolledBackRun).outcome, 'rolled_back');
  assert.equal(classifyRun(rollbackFailedRun).outcome, 'rollback_failed');
  assert.equal(classifyRun([job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [ROLLBACK_STEP]: 'cancelled' })]).outcome, 'rollback_failed');
  assert.equal(classifyRun(releasedRun).outcome, 'released');
  assert.equal(classifyRun(refusedRun).outcome, 'not_attempted');
  assert.equal(classifyRun(nothingRun).outcome, 'not_attempted');
  assert.equal(classifyRun([...rolledBackRun, job('halt', { [HALT_STEP]: 'success' })]).halted, true);
  assert.equal(classifyRun([...rolledBackRun, job('halt', { [HALT_STEP]: 'skipped' })]).halted, false);
});

test('the workflow halts only when a rollback did not restore, or the last automatic releases all ended in rollback', () => {
  assert.equal(HALT_AFTER_ROLLBACKS, 2);
  const run = (jobs) => classifyRun(jobs);
  // Case 1: the rollback failed or its reading disagreed (the step fails), or it did not finish.
  assert.deepEqual(decideHalt(run(rollbackFailedRun), []), { halt: true, reason: 'rollback_failed' });
  // Case 2: two commits in a row ended in rollback; runs that deployed nothing neither count nor break the run.
  assert.deepEqual(decideHalt(run(rolledBackRun), [run(rolledBackRun)]), { halt: true, reason: 'consecutive_rollbacks' });
  assert.deepEqual(decideHalt(run(rolledBackRun), [run(refusedRun), run(nothingRun), run(rolledBackRun)]),
    { halt: true, reason: 'consecutive_rollbacks' });
  // Nothing else halts.
  for (const previous of [[], [run(releasedRun)], [run(releasedRun), run(rolledBackRun)], [run(refusedRun)]]) {
    assert.equal(decideHalt(run(rolledBackRun), previous).halt, false, JSON.stringify(previous));
  }
  for (const current of [releasedRun, refusedRun, nothingRun]) {
    assert.equal(decideHalt(run(current), [run(rolledBackRun), run(rolledBackRun)]).halt, false);
  }
  // The Owner re-enabling the workflow resets the count: a run that halted ends the look back.
  assert.equal(decideHalt(run(rolledBackRun), [run([...rolledBackRun, job('halt', { [HALT_STEP]: 'success' })])]).halt, false);
});

test('the halt job alone may write Actions: it disables this workflow and tells the Owner on the fixed issue', () => {
  const halt = workflow.jobs.halt;
  assert.ok(halt, 'a halt job');
  assert.deepEqual(halt.permissions, { contents: 'read', actions: 'write', issues: 'write' });
  assert.deepEqual(halt.needs, ['plan', 'release']);
  assert.equal(halt.environment, undefined);
  assert.doesNotMatch(JSON.stringify(halt), /secrets\./);
  assert.match(expressionOf(halt.if), /^always\(\) && /);
  for (const [id, body] of Object.entries(workflow.jobs)) {
    if (id !== 'halt') assert.doesNotMatch(JSON.stringify(body.permissions ?? {}), /write/, id);
  }
  assert.doesNotMatch(JSON.stringify(workflow.permissions), /write/);
  const names = halt.steps.map((step) => step.name).filter(Boolean);
  assert.ok(names.includes(HALT_STEP), names.join(', '));
  // The step names the halt script reads from the Actions API are the workflow's own.
  const release = workflow.jobs.release.steps.map((step) => step.name);
  assert.ok(release.includes(ROLLBACK_STEP) && release.includes(FIRST_DEPLOY_STEP));
  assert.equal(workflow.jobs.release.name, undefined, `the jobs API names the release job "${RELEASE_JOB}"`);
});

// ---- the manual entry --------------------------------------------------------------------------------------------

test('the dispatch stays the Owner\'s alone, and a migrate call from clued-migrate-on-main still reaches only migrate', () => {
  const condition = expressionOf(workflow.jobs.release.if);
  assert.match(condition, /github\.event_name == 'workflow_dispatch' && github\.actor == github\.repository_owner && github\.triggering_actor == github\.repository_owner/);
  assert.match(condition, /github\.event_name == 'push' && inputs\.mode == 'migrate'/);
  assert.doesNotMatch(JSON.stringify(workflow.on.workflow_dispatch.inputs.mode.options), /auto/);
});
