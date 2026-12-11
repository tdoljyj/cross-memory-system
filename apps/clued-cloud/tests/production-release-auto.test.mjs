// Task 57445713 (FABLE-auto-release-20261122 §2–§4, §7; PLAN-57445713-3c-open-20261211 §B3–§B7, §C2): a push to main
// releases the Workers with no one dispatching. clued-migrate-on-main.yml runs it in the same run as the migrations, after
// them: its plan job also plans the release from the public edge and git alone, before any credential; its release job
// calls the release workflow with that verdict once migrate succeeded or was skipped; its halt job disables
// clued-migrate-on-main.yml only in FABLE §4's two cases. The release workflow gains no trigger and no job: its push
// branch admits deploy and release on the caller's first attempt, and the deploy token is passed by the release call alone.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELEASE_INPUTS, isReleaseInput, main as planMain, planRelease } from '../scripts/release-plan.mjs';
import { HALT_AFTER_ROLLBACKS, HALT_JOB, HALT_STEP, RELEASE_JOB, ROLLBACK_JOB, HANDOFF_STEP, ROLLBACK_STEP, FIRST_DEPLOY_STEP, STATUS_ISSUE_TITLE,
  WORKFLOW_FILE, classifyRun, decide, decideHalt, halt as haltRun } from '../scripts/release-halt.mjs';
import { WRANGLER_CONFIGS } from '../scripts/release-worker-versions.mjs';
import { compilePublisherSource } from '../../../scripts/ci/clued-production-publisher-source.mjs';
import { roleDefinitionDigest } from '../../../scripts/ci/clued-workflow-profile.mjs';

const yaml = createRequire(import.meta.url)('yaml');
const parseYaml = (text) => {
  const document = yaml.parseDocument(text, { uniqueKeys: true });
  if (document.errors.length) throw document.errors[0];
  return document.toJS({ maxAliasCount: 0 });
};
const RELEASE_FILE = '.github/workflows/clued-cloud-production-release.yml';
const releaseText = readFileSync(new URL(`../../../${RELEASE_FILE}`, import.meta.url), 'utf8');
const releaseWorkflow = parseYaml(releaseText);
const callerText = readFileSync(new URL('../../../.github/workflows/clued-migrate-on-main.yml', import.meta.url), 'utf8');
const caller = parseYaml(callerText);
const expressionOf = (value) => String(value).trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').replace(/\s+/g, ' ');
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const edges = (main, connect = main) => async () => ({ 'clued-cloud': { source_commit: main }, 'clued-connect': { source_commit: connect, revision: 'r' } });
const MIGRATION_FILE = 'apps/clued-cloud/supabase/migrations/20261201000000_x.sql';

// A job `if` evaluated as GitHub does: && and || yield an operand; with no status function GitHub adds success() (every
// needed job succeeded); compared strings are case-insensitive.
function jobRuns(source, { github = {}, needs = {}, cancelled = false } = {}) {
  const tokens = source.match(/'[^']*'|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*|\d+|==|!=|&&|\|\||[()!]/g);
  assert.equal(tokens.join(''), source.replace(/\s+/g, ''), `unsupported condition: ${source}`);
  let at = 0;
  const value = (token) => {
    if (token.startsWith("'")) return token.slice(1, -1);
    if (/^\d+$/.test(token)) return Number(token);
    if (token === 'always()') return true;
    if (token === 'cancelled()') return cancelled;
    if (token === 'success()') return !cancelled && Object.values(needs).every((need) => need.result === 'success');
    if (token === 'failure()') return Object.values(needs).some((need) => need.result === 'failure');
    if (token.startsWith('github.')) return github[token.slice(7)] ?? '';
    const need = /^needs\.([\w-]+)\.(result|outputs\.([\w-]+))$/.exec(token);
    if (need) {
      assert.ok(needs[need[1]], `${need[1]} is not a needed job`);
      return (need[3] ? needs[need[1]].outputs?.[need[3]] : needs[need[1]].result) ?? '';
    }
    throw new Error(`unsupported operand ${token} in ${source}`);
  };
  let or;
  const primary = () => {
    const token = tokens[at++];
    if (token === '!') return !primary();
    if (token === '(') { const inner = or(); assert.equal(tokens[at++], ')'); return inner; }
    const left = value(token);
    if (tokens[at] === '==' || tokens[at] === '!=') {
      const op = tokens[at++]; const right = value(tokens[at++]);
      return (op === '==') === (String(left).toLowerCase() === String(right).toLowerCase());
    }
    return left;
  };
  const and = () => { let v = primary(); while (tokens[at] === '&&') { at++; const next = primary(); v = v && next; } return v; };
  or = () => { let v = and(); while (tokens[at] === '||') { at++; const next = and(); v = v || next; } return v; };
  const result = or();
  assert.equal(at, tokens.length, `unparsed condition: ${source}`);
  const implicit = /\b(?:success|failure|always|cancelled)\(\)/.test(source) ||
    (!cancelled && Object.values(needs).every((need) => need.result === 'success'));
  return implicit && Boolean(result);
}
const PUSH = { ref: 'refs/heads/main', event_name: 'push', run_attempt: '1' };

// ---- C2 1, 8: where the automatic release runs ------------------------------------------------------------------

const RELEASE_CALL_CONDITION = "!cancelled() && github.ref == 'refs/heads/main' && needs.plan.result == 'success' && " +
  "needs.plan.outputs.release_mode != '' && (needs.migrate.result == 'success' || needs.migrate.result == 'skipped')";

test('C2-1: clued-migrate-on-main calls the release after migrate succeeded or was skipped, never after a failure', () => {
  assert.deepEqual(Object.keys(caller.on), ['push'], 'a push to main is still the only trigger');
  assert.deepEqual(caller.concurrency, { group: 'clued-migrate-on-main', 'cancel-in-progress': false }, 'one run at a time');
  const release = caller.jobs.release;
  assert.ok(release, 'a release job');
  assert.deepEqual([release.needs].flat().sort(), ['migrate', 'plan']);
  assert.equal(expressionOf(release.if), RELEASE_CALL_CONDITION);
  assert.equal(release.uses, './.github/workflows/clued-cloud-production-release.yml');
  assert.deepEqual(release.with, { mode: '${{ needs.plan.outputs.release_mode }}' });
  const runs = ({ plan = 'success', mode = 'release', migrate = 'skipped', cancelled = false, ref = 'refs/heads/main' } = {}) =>
    jobRuns(expressionOf(release.if), { cancelled, github: { ...PUSH, ref },
      needs: { plan: { result: plan, outputs: { release_mode: mode, migrations: '' } }, migrate: { result: migrate } } });
  for (const mode of ['deploy', 'release']) {
    assert.equal(runs({ mode }), true, `${mode} with nothing to migrate`);
    assert.equal(runs({ mode, migrate: 'success' }), true, `${mode} after the migrations`);
    for (const migrate of ['failure', 'cancelled']) assert.equal(runs({ mode, migrate }), false, `${mode} after migrate ${migrate}`);
    assert.equal(runs({ mode, plan: 'failure' }), false, `${mode} after a failed plan`);
    assert.equal(runs({ mode, cancelled: true }), false, `${mode} in a cancelled run`);
    assert.equal(runs({ mode, ref: 'refs/heads/feature' }), false, `${mode} off main`);
  }
  assert.equal(runs({ mode: '' }), false, 'nothing to release, or this push yielded');
  assert.equal(runs({ mode: '', migrate: 'success' }), false);
  // migrate itself is untouched: it still needs only the plan and runs only on a non-empty list.
  assert.equal(caller.jobs.migrate.needs, 'plan');
  assert.equal(expressionOf(caller.jobs.migrate.if), "github.ref == 'refs/heads/main' && needs.plan.outputs.migrations != ''");
  assert.deepEqual(caller.jobs.migrate.with, { mode: 'migrate', migrations: '${{ needs.plan.outputs.migrations }}' });
});

test('C2-8: the plan job also plans the release, with no credential and the whole history', () => {
  const plan = caller.jobs.plan;
  assert.equal(plan.name, 'hosted-migrate-plan');
  assert.equal(expressionOf(plan.outputs.release_mode), 'steps.release_plan.outputs.mode');
  const checkout = plan.steps.find((step) => String(step.uses ?? '').startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0, 'the diff runs from the served commit, and origin/main is the tip');
  assert.equal(checkout.with['persist-credentials'], false);
  const step = plan.steps.find((entry) => entry.id === 'release_plan');
  assert.ok(step, 'a release_plan step');
  assert.equal(step.run, 'node scripts/release-plan.mjs');
  assert.equal(step.env, undefined, 'no credential reaches the release plan');
  assert.ok(plan.steps.indexOf(step) > plan.steps.findIndex((entry) => entry.id === 'plan'), 'after the migration plan');
  assert.equal(plan.defaults.run['working-directory'], 'apps/clued-cloud');
});

test('C2-8: a plan that finds the push is no longer main\'s tip yields with mode \'\' and ends successfully', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'release-plan-'));
  try {
    const output = path.join(directory, 'output'), summary = path.join(directory, 'summary');
    let read = false;
    const result = await planMain({ env: { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      revParse: (ref) => ({ HEAD: A, 'refs/remotes/origin/main': B })[ref],
      readEdges: async () => { read = true; return edges(C)(); }, changedFiles: () => [] });
    assert.deepEqual({ mode: result.mode, reason: result.reason }, { mode: '', reason: 'not_tip' });
    assert.equal(read, false, 'it yields before reading the edge');
    assert.equal(readFileSync(output, 'utf8'), 'mode=\n');
    assert.match(readFileSync(summary, 'utf8'), /让位/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---- C2 2, 4, 6, 7: the release workflow keeps its shape ----------------------------------------------------------

const RELEASE_JOB_CONDITION = "!cancelled() && github.ref == 'refs/heads/main' && ((github.event_name == 'workflow_dispatch' && " +
  "github.actor == github.repository_owner && github.triggering_actor == github.repository_owner) || " +
  "(github.event_name == 'push' && (inputs.mode == 'migrate' || ((inputs.mode == 'deploy' || inputs.mode == 'release') && github.run_attempt == '1'))))";

test('C2-2: the release workflow has no push trigger and no job of its own for the automatic release', () => {
  assert.deepEqual(Object.keys(releaseWorkflow.on).sort(), ['workflow_call', 'workflow_dispatch']);
  // Task 57445713 (方案甲): the rollback runs in its own job after the release job, never on a push of its own.
  assert.deepEqual(Object.keys(releaseWorkflow.jobs).sort(), ['previous-interfaces', 'release', 'rollback']);
  assert.equal(releaseWorkflow.jobs.rollback.needs, 'release');
  assert.equal(releaseWorkflow.jobs.release.needs, 'previous-interfaces');
  assert.equal(releaseWorkflow.jobs.release.env, undefined, 'every step still reads inputs.mode');
  assert.doesNotMatch(releaseText, /RELEASE_MODE: \$\{\{ inputs\.mode \|\|/);
});

const compileRelease = (value) => compilePublisherSource(RELEASE_FILE, releaseText, { parseYaml: () => value,
  source_kind: 'fleet_replay_successor',
  accepted_roles: Object.keys(value.jobs).sort().map((job_id) => ({ job_id, definition_sha256: roleDefinitionDigest(value.jobs[job_id]) })) });
const withCondition = (condition) => (value) => { value.jobs.release.if = condition; };

test('C2-4, C2-6, C2-7: the publisher compiler accepts this release workflow and refuses each loosening of it', () => {
  assert.equal(expressionOf(releaseWorkflow.jobs.release.if), RELEASE_JOB_CONDITION);
  // github.run_attempt appears in the push branch's deploy/release term alone.
  assert.equal(releaseText.match(/github\.run_attempt/g).length, 1);
  assert.equal(compileRelease(structuredClone(releaseWorkflow)).source_kind, 'fleet_replay_successor');
  for (const [what, mutate] of [
    ['C2-4: no first-attempt term', withCondition(RELEASE_JOB_CONDITION.replace(" && github.run_attempt == '1'", ''))],
    ['C2-4: deploy and release merged into any mode', withCondition(RELEASE_JOB_CONDITION.replace(
      "(inputs.mode == 'migrate' || ((inputs.mode == 'deploy' || inputs.mode == 'release') && github.run_attempt == '1'))", "inputs.mode != ''"))],
    ['C2-4: the push branch on a schedule', withCondition(RELEASE_JOB_CONDITION.replace("github.event_name == 'push'", "github.event_name == 'schedule'"))],
    ['C2-4: a push trigger', (value) => { value.on.push = { branches: ['main'] }; }],
    ['C2-6: the deploy token required', (value) => { value.on.workflow_call.secrets.CLUED_CLOUDFLARE_DEPLOY_TOKEN_V2 = { required: true }; }],
    ['C2-6: the deploy token not declared', (value) => { delete value.on.workflow_call.secrets.CLUED_CLOUDFLARE_DEPLOY_TOKEN_V2; }],
    ['C2-7: a dispatch by anyone', withCondition(RELEASE_JOB_CONDITION.replace(
      ' && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner', ''))],
    ['C2-7: a dispatch by any trigger', withCondition(RELEASE_JOB_CONDITION.replace(' && github.triggering_actor == github.repository_owner', ''))],
  ]) {
    const value = structuredClone(releaseWorkflow);
    mutate(value);
    assert.throws(() => compileRelease(value), /unregistered publisher Source/, what);
  }
});

test('C2-6: the release call passes the deploy token by name; the migrate call does not; the call declares it optional', () => {
  assert.deepEqual(releaseWorkflow.on.workflow_call.secrets.CLUED_CLOUDFLARE_DEPLOY_TOKEN_V2, { required: false });
  assert.equal(caller.jobs.release.secrets.CLUED_CLOUDFLARE_DEPLOY_TOKEN_V2, '${{ secrets.CLUED_CLOUDFLARE_DEPLOY_TOKEN_V2 }}');
  assert.equal(caller.jobs.migrate.secrets.CLUED_CLOUDFLARE_DEPLOY_TOKEN_V2, undefined);
  assert.deepEqual(Object.keys(caller.jobs.release.secrets).sort(),
    [...Object.keys(caller.jobs.migrate.secrets), 'CLUED_CLOUDFLARE_DEPLOY_TOKEN_V2'].sort());
  assert.doesNotMatch(callerText, /secrets:\s*inherit/);
});

// ---- C2 3: the plan ------------------------------------------------------------------------------------------------

test('C2-3: a merge that changes only migrations has nothing to release; the same run\'s migrate applies them', async () => {
  assert.equal(isReleaseInput(MIGRATION_FILE), false);
  assert.ok(!RELEASE_INPUTS.some((pattern) => pattern.includes('supabase/migrations')), RELEASE_INPUTS.join(', '));
  const result = await planRelease({ head: A, tip: A, readEdges: edges(B), changedFiles: () => [MIGRATION_FILE] });
  assert.deepEqual({ mode: result.mode, reason: result.reason }, { mode: '', reason: 'nothing' });
});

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
    'apps/clued-cloud/package-lock.json', 'apps/clued-cloud/wrangler.production.jsonc', 'apps/clued-cloud/scripts/build-verified.sh',
    'apps/clued-cloud/scripts/generate-agent-contract.mjs', 'apps/clued-cloud/worker/generated/agent-contract.ts',
    'apps/kooyumi-connect/worker.mjs', 'kernel/host/resource-center-cloud-executor.mjs', 'protocol/agent/agent-contract.md',
    'development/contracts/storage/StorageDemandRenewal.v0.1.json']) {
    assert.equal(isReleaseInput(file), true, file);
  }
  for (const file of ['apps/clued-cloud/tests/production-release-gate.test.mjs', 'apps/clued-cloud/docs/x.md', 'apps/clued-cloud/AGENTS.md',
    'apps/clued-cloud/worker/generated/components.ts', 'config/clued-components.json', 'apps/clued-cloud/scripts/production-release-gate.mjs',
    'apps/clued-cloud/scripts/release-plan.mjs', 'apps/clued-cloud/supabase/ledger/production-history.json', MIGRATION_FILE,
    'apps/kooyumi-connect/tests/worker.test.mjs', 'apps/kooyumi-connect/README.md', '.github/workflows/clued-cloud-production-release.yml',
    '.github/workflows/clued-migrate-on-main.yml', 'scripts/ci/clued-release-grant.mjs', 'development/contracts/storage/StorageNormalUse.v0.1.md']) {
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

// ---- C2 5, 8: the halt ---------------------------------------------------------------------------------------------

const job = (name, steps) => ({ name, steps: Object.entries(steps).map(([step, conclusion]) => ({ name: step, conclusion })) });
const GATE_STEP = "Require main's tip with every required check green";
// Task 57445713 (方案甲): the release job hands the rollback over (HANDOFF_STEP); the rollback job rolls back (ROLLBACK_STEP).
const releasedRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [HANDOFF_STEP]: 'skipped' })];
const rolledBackRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [HANDOFF_STEP]: 'success' }),
  job(ROLLBACK_JOB, { [ROLLBACK_STEP]: 'success' })];
const rollbackFailedRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'failure', [HANDOFF_STEP]: 'success' }),
  job(ROLLBACK_JOB, { [ROLLBACK_STEP]: 'failure' })];
const refusedRun = [job(RELEASE_JOB, { [GATE_STEP]: 'failure', [FIRST_DEPLOY_STEP]: 'skipped', [HANDOFF_STEP]: 'skipped' })];
const nothingRun = [job('hosted-migrate-plan', {})];
const haltedJob = (conclusion) => job(HALT_JOB, { [HALT_STEP]: conclusion });

test('C2-5: the halt disables clued-migrate-on-main and reads the automatic release by its called job\'s name', () => {
  assert.equal(WORKFLOW_FILE, 'clued-migrate-on-main.yml');
  assert.equal(RELEASE_JOB, 'release / release', 'the jobs API names a called job "<caller job> / <called job>"');
  assert.equal(ROLLBACK_JOB, 'release / rollback');
  assert.equal(releaseWorkflow.jobs.rollback.name, undefined);
  assert.equal(HALT_JOB, 'hosted-release-halt');
  assert.match(STATUS_ISSUE_TITLE, /clued-migrate-on-main/);
  // The jobs API names: the caller's release job (no name) calls the release workflow's release job (no name).
  assert.equal(caller.jobs.release.name, undefined);
  assert.equal(releaseWorkflow.jobs.release.name, undefined);
  assert.equal(caller.jobs.halt.name, HALT_JOB);
  const releaseSteps = releaseWorkflow.jobs.release.steps.map((step) => step.name);
  for (const step of [HANDOFF_STEP, FIRST_DEPLOY_STEP, GATE_STEP]) assert.ok(releaseSteps.includes(step), step);
  assert.ok(!releaseSteps.includes(ROLLBACK_STEP), 'the release job no longer rolls back itself');
  assert.ok(releaseWorkflow.jobs.rollback.steps.map((step) => step.name).includes(ROLLBACK_STEP), ROLLBACK_STEP);
  assert.ok(releaseSteps.indexOf(GATE_STEP) < releaseSteps.indexOf(FIRST_DEPLOY_STEP), 'the gate decides before any deploy');
  // A migrate call's release job is not a release attempt, whatever its steps did.
  const migrateRun = [job('migrate / release', { [FIRST_DEPLOY_STEP]: 'success', [HANDOFF_STEP]: 'success' }),
    job('migrate / rollback', { [ROLLBACK_STEP]: 'success' })];
  assert.equal(classifyRun(migrateRun).outcome, 'not_attempted');
  assert.equal(classifyRun([...migrateRun, ...rolledBackRun]).outcome, 'rolled_back');
  assert.equal(classifyRun([job('release', { [FIRST_DEPLOY_STEP]: 'success', [HANDOFF_STEP]: 'success' }),
    job('rollback', { [ROLLBACK_STEP]: 'success' })]).outcome, 'not_attempted');
});

test('C2-5: in clued-migrate-on-main the halt job alone may write; no job of the release workflow writes', () => {
  const halt = caller.jobs.halt;
  assert.ok(halt, 'a halt job');
  assert.deepEqual(halt.permissions, { contents: 'read', actions: 'write', issues: 'write' });
  assert.deepEqual([halt.needs].flat(), ['release']);
  assert.equal(expressionOf(halt.if), "always() && github.run_attempt == '1' && needs.release.result != 'skipped'");
  assert.equal(halt.environment, undefined);
  assert.equal(halt['runs-on'], caller.jobs.plan['runs-on']);
  assert.doesNotMatch(JSON.stringify(halt), /secrets\./);
  for (const [id, body] of Object.entries(caller.jobs)) {
    if (id !== 'halt') assert.doesNotMatch(JSON.stringify(body.permissions ?? {}), /write/, id);
  }
  assert.deepEqual(caller.permissions, {});
  assert.doesNotMatch(JSON.stringify(releaseWorkflow.permissions), /write/);
  for (const [id, body] of Object.entries(releaseWorkflow.jobs)) assert.doesNotMatch(JSON.stringify(body.permissions ?? {}), /write/, id);
  const names = halt.steps.map((step) => step.name).filter(Boolean);
  assert.ok(names.includes(HALT_STEP), names.join(', '));
  const runs = (result, run_attempt = '1') => jobRuns(expressionOf(halt.if), { github: { ...PUSH, run_attempt }, needs: { release: { result } } });
  for (const result of ['success', 'failure', 'cancelled']) assert.equal(runs(result), true, result);
  assert.equal(runs('skipped'), false, 'nothing was released');
  assert.equal(runs('failure', '2'), false, 'a re-run neither releases nor halts');
});

test('C2-8: a run refused at the gate (not_tip, a check not green) deployed nothing: not_attempted, never counted', () => {
  assert.equal(classifyRun(refusedRun).outcome, 'not_attempted');
  assert.deepEqual(decideHalt(classifyRun(rolledBackRun), [classifyRun(refusedRun), classifyRun(rolledBackRun)]),
    { halt: true, reason: 'consecutive_rollbacks' }, 'a refused run neither counts nor breaks the row');
  assert.deepEqual(decideHalt(classifyRun(refusedRun), [classifyRun(rolledBackRun)]), { halt: false });
});

test('a run is classified by its release job: rolled back, rollback failed, released, or nothing deployed', () => {
  assert.equal(classifyRun(rolledBackRun).outcome, 'rolled_back');
  assert.equal(classifyRun(rollbackFailedRun).outcome, 'rollback_failed');
  // A hand-over the rollback job did not finish halts: its rollback step cancelled, skipped (an earlier step of the job
  // failed) or absent (the job never ran), and a hand-over step that itself failed or was cancelled.
  const handed = (handoff, rollbackJob) => classifyRun([job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [HANDOFF_STEP]: handoff }),
    ...rollbackJob === null ? [] : [job(ROLLBACK_JOB, rollbackJob)]]).outcome;
  for (const conclusion of ['cancelled', 'skipped', 'failure']) assert.equal(handed('success', { [ROLLBACK_STEP]: conclusion }), 'rollback_failed', conclusion);
  assert.equal(handed('success', null), 'rollback_failed', 'the rollback job never ran');
  assert.equal(handed('success', {}), 'rollback_failed', 'the rollback job ended before its rollback step');
  for (const conclusion of ['failure', 'cancelled']) assert.equal(handed(conclusion, null), 'rollback_failed', conclusion);
  assert.equal(handed('skipped', null), 'released');
  assert.equal(classifyRun(releasedRun).outcome, 'released');
  assert.equal(classifyRun(nothingRun).outcome, 'not_attempted');
  assert.equal(classifyRun([...rolledBackRun, haltedJob('success')]).halted, true);
  assert.equal(classifyRun([...rolledBackRun, haltedJob('skipped')]).halted, false);
});

test('the workflow halts only when a rollback did not restore, or the last automatic releases all ended in rollback', () => {
  assert.equal(HALT_AFTER_ROLLBACKS, 2);
  const run = (jobs) => classifyRun(jobs);
  assert.deepEqual(decideHalt(run(rollbackFailedRun), []), { halt: true, reason: 'rollback_failed' });
  assert.deepEqual(decideHalt(run(rolledBackRun), [run(rolledBackRun)]), { halt: true, reason: 'consecutive_rollbacks' });
  assert.deepEqual(decideHalt(run(rolledBackRun), [run(refusedRun), run(nothingRun), run(rolledBackRun)]),
    { halt: true, reason: 'consecutive_rollbacks' });
  for (const previous of [[], [run(releasedRun)], [run(releasedRun), run(rolledBackRun)], [run(refusedRun)]]) {
    assert.equal(decideHalt(run(rolledBackRun), previous).halt, false, JSON.stringify(previous));
  }
  for (const current of [releasedRun, refusedRun, nothingRun]) {
    assert.equal(decideHalt(run(current), [run(rolledBackRun), run(rolledBackRun)]).halt, false);
  }
  // The Owner re-enabling the workflow resets the count: a run that halted ends the look back.
  assert.equal(decideHalt(run(rolledBackRun), [run([...rolledBackRun, haltedJob('success')])]).halt, false);
});

// The Actions API as the halt job sees it: one page of clued-migrate-on-main's push runs on main, each run's first attempt.
const fakeGitHub = (runs, calls) => async (url, init = {}) => {
  calls.push(`${init.method} ${url.replace('https://api.example/repos/o/r', '')}`);
  const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
  const attempt = /\/actions\/runs\/(\d+)\/attempts\/1\/jobs/.exec(url);
  if (attempt) return reply({ jobs: runs[attempt[1]] ?? [] });
  if (url.includes('/actions/workflows/')) {
    if (init.method === 'PUT') return reply(null, 204);
    return reply({ workflow_runs: Object.keys(runs).map((id) => ({ id: Number(id) })) });
  }
  if (url.includes('/issues?')) return reply([]);
  if (url.endsWith('/issues')) return reply({ number: 1 }, 201);
  throw new Error(`unexpected ${url}`);
};

test('C2-5: decide looks back over one page of clued-migrate-on-main\'s push runs and says how many it read', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'release-halt-'));
  try {
    const summary = path.join(directory, 'summary'), output = path.join(directory, 'output');
    const env = { GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', GITHUB_RUN_ID: '30',
      GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output };
    const migrateOnly = [job('hosted-migrate-plan', {}), job('migrate / release', { [HANDOFF_STEP]: 'success' }),
      job('migrate / rollback', { [ROLLBACK_STEP]: 'success' })];
    const calls = [];
    const decision = await decide({ env, fetchImpl: fakeGitHub({ 30: rolledBackRun, 20: migrateOnly, 10: refusedRun, 5: rolledBackRun }, calls) });
    assert.deepEqual(decision, { halt: true, reason: 'consecutive_rollbacks' });
    assert.ok(calls.includes('GET /actions/workflows/clued-migrate-on-main.yml/runs?branch=main&event=push&per_page=100'), calls.join('\n'));
    assert.equal(calls.filter((call) => call.includes('/runs?')).length, 1, 'one page, no paging');
    assert.match(readFileSync(summary, 'utf8'), /回看了 3 个运行/);
    assert.equal(readFileSync(output, 'utf8'), 'halt=true\nreason=consecutive_rollbacks\n');
    // halt disables clued-migrate-on-main itself: disabling a called workflow does not stop its calls.
    const haltCalls = [];
    await haltRun({ env: { ...env, GITHUB_SERVER_URL: 'https://github.example', GITHUB_REPOSITORY_OWNER: 'o', GITHUB_SHA: A,
      HALT_REASON: 'consecutive_rollbacks', GITHUB_STEP_SUMMARY: summary }, fetchImpl: fakeGitHub({ 30: rolledBackRun }, haltCalls),
    readEdges: edges(A) });
    assert.equal(haltCalls[0], 'PUT /actions/workflows/clued-migrate-on-main.yml/disable');
    assert.match(readFileSync(summary, 'utf8'), /https:\/\/github\.example\/o\/r\/actions\/workflows\/clued-migrate-on-main\.yml/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---- the manual entry --------------------------------------------------------------------------------------------

test('the dispatch stays the Owner\'s alone', () => {
  const condition = expressionOf(releaseWorkflow.jobs.release.if);
  assert.match(condition, /github\.event_name == 'workflow_dispatch' && github\.actor == github\.repository_owner && github\.triggering_actor == github\.repository_owner/);
  assert.doesNotMatch(JSON.stringify(releaseWorkflow.on.workflow_dispatch.inputs.mode.options), /auto/);
});
