// Task 57445713 (FABLE-auto-release-20261122 §2–§4, §7; PLAN-57445713-3c-open-20261211 §B3–§B7, §C2): a push to main
// releases the Workers with no one dispatching. whimwren-migrate-on-main.yml runs it in the same run as the migrations, after
// them: its plan job also plans the release from the public edge and git alone, before any credential; its release job
// calls the release workflow with that verdict once migrate succeeded or was skipped; its halt job disables
// whimwren-migrate-on-main.yml only in FABLE §4's two cases. The release workflow gains no trigger and no job: its push
// branch admits deploy and release on the caller's first attempt, and the deploy token is passed by the release call alone.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import { JOB_PREFIX as FLEET_JOB_PREFIX } from '../../../work/independent-ci-resident-v1/rollout/fleet/fleet-plan.mjs';
// Task 6794b63f: what this task adds is read off the modules, so a missing export fails its own tests only.
import * as haltModule from '../scripts/release-halt.mjs';
import * as workerVersions from '../scripts/release-worker-versions.mjs';
import { deflateRawSync, crc32 } from 'node:zlib';
import { compilePublisherSource } from '../../../scripts/ci/whimwren-production-publisher-source.mjs';
import { roleDefinitionDigest } from '../../../scripts/ci/whimwren-workflow-profile.mjs';

const yaml = createRequire(import.meta.url)('yaml');
const parseYaml = (text) => {
  const document = yaml.parseDocument(text, { uniqueKeys: true });
  if (document.errors.length) throw document.errors[0];
  return document.toJS({ maxAliasCount: 0 });
};
const RELEASE_FILE = '.github/workflows/whimwren-cloud-production-release.yml';
const releaseText = readFileSync(new URL(`../../../${RELEASE_FILE}`, import.meta.url), 'utf8');
const releaseWorkflow = parseYaml(releaseText);
const FLEET_FILE = '.github/workflows/whimwren-fleet-publish.yml';
const calleeText = readFileSync(new URL(`../../../${FLEET_FILE}`, import.meta.url), 'utf8');
const callee = parseYaml(calleeText);
const callerText = readFileSync(new URL('../../../.github/workflows/whimwren-migrate-on-main.yml', import.meta.url), 'utf8');
const caller = parseYaml(callerText);
const expressionOf = (value) => String(value).trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').replace(/\s+/g, ' ');
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const edges = (main, connect = main) => async () => ({ 'whimwren-cloud': { source_commit: main }, 'whimwren-connect': { source_commit: connect, revision: 'r' } });
const MIGRATION_FILE = 'apps/whimwren-cloud/supabase/migrations/20261201000000_x.sql';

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

test('C2-1: whimwren-migrate-on-main calls the release after migrate succeeded or was skipped, never after a failure', () => {
  assert.deepEqual(Object.keys(caller.on), ['push'], 'a push to main is still the only trigger');
  assert.deepEqual(caller.concurrency, { group: 'whimwren-migrate-on-main', 'cancel-in-progress': false }, 'one run at a time');
  const release = caller.jobs.release;
  assert.ok(release, 'a release job');
  assert.deepEqual([release.needs].flat().sort(), ['migrate', 'plan']);
  assert.equal(expressionOf(release.if), RELEASE_CALL_CONDITION);
  assert.equal(release.uses, './.github/workflows/whimwren-cloud-production-release.yml');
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
  assert.equal(plan.defaults.run['working-directory'], 'apps/whimwren-cloud');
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
    ['C2-6: the deploy token required', (value) => { value.on.workflow_call.secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 = { required: true }; }],
    ['C2-6: the deploy token not declared', (value) => { delete value.on.workflow_call.secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2; }],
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
  assert.deepEqual(releaseWorkflow.on.workflow_call.secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2, { required: false });
  assert.equal(caller.jobs.release.secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2, '${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}');
  assert.equal(caller.jobs.migrate.secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2, undefined);
  // B8: the staged gateway token is declared optional too, and likewise only the release call passes it.
  assert.deepEqual(releaseWorkflow.on.workflow_call.secrets.WHIMWREN_DB_GATEWAY_TOKEN_NEXT, { required: false });
  assert.equal(caller.jobs.release.secrets.WHIMWREN_DB_GATEWAY_TOKEN_NEXT, '${{ secrets.WHIMWREN_DB_GATEWAY_TOKEN_NEXT }}');
  assert.equal(caller.jobs.migrate.secrets.WHIMWREN_DB_GATEWAY_TOKEN_NEXT, undefined);
  assert.deepEqual(Object.keys(caller.jobs.release.secrets).sort(),
    [...Object.keys(caller.jobs.migrate.secrets), 'WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2',
      'WHIMWREN_DB_GATEWAY_TOKEN_NEXT'].sort());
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
    changedFiles: () => ['apps/whimwren-cloud/docs/x.md', 'apps/whimwren-cloud/tests/a.test.mjs', '.github/workflows/x.yml'] });
  assert.deepEqual({ mode: result.mode, reason: result.reason }, { mode: '', reason: 'nothing' });
  const same = await planRelease({ head: A, tip: A, readEdges: edges(A), changedFiles: () => { throw new Error('no diff to self'); } });
  assert.equal(same.mode, '');
});

test('a changed wrangler production configuration takes the deploy steps, any other release input the release steps', async () => {
  for (const config of WRANGLER_CONFIGS) {
    const result = await planRelease({ head: A, tip: A, readEdges: edges(B), changedFiles: () => ['apps/whimwren-cloud/worker/a.ts', config] });
    assert.equal(result.mode, 'deploy', config);
  }
  const code = await planRelease({ head: A, tip: A, readEdges: edges(B), changedFiles: () => ['apps/whimwren-cloud/worker/a.ts'] });
  assert.equal(code.mode, 'release');
  // Each edge is compared on its own: a configuration only one edge's commit lacks still takes deploy.
  const split = await planRelease({ head: A, tip: A, readEdges: edges(B, C),
    changedFiles: (commit) => (commit === C ? [WRANGLER_CONFIGS[2]] : ['apps/whimwren-cloud/worker/a.ts']) });
  assert.equal(split.mode, 'deploy');
});

test('an unreadable edge or an unknown served commit fails the plan; it never guesses', async () => {
  await assert.rejects(planRelease({ head: A, tip: A, changedFiles: () => [],
    readEdges: async () => ({ 'whimwren-cloud': { error: 'HTTP 503' }, 'whimwren-connect': { source_commit: B, revision: 'r' } }) }), /whimwren-cloud/);
  await assert.rejects(planRelease({ head: A, tip: A, readEdges: edges(B), changedFiles: () => { throw new Error('git cannot compare'); } }),
    /git cannot compare/);
});

test('only a change to a release input is something to release', () => {
  for (const file of ['apps/whimwren-cloud/worker/storage-read-pdf-common.ts', 'apps/whimwren-cloud/app/confirm/[id]/page.tsx',
    'apps/whimwren-cloud/package-lock.json', 'apps/whimwren-cloud/wrangler.production.jsonc', 'apps/whimwren-cloud/scripts/build-verified.sh',
    'apps/whimwren-cloud/scripts/generate-agent-contract.mjs', 'apps/whimwren-cloud/worker/generated/agent-contract.ts',
    'apps/whimwren-connect/worker.mjs', 'kernel/host/resource-center-cloud-executor.mjs', 'protocol/agent/agent-contract.md',
    'development/contracts/storage/StorageDemandRenewal.v0.1.json']) {
    assert.equal(isReleaseInput(file), true, file);
  }
  for (const file of ['apps/whimwren-cloud/tests/production-release-gate.test.mjs', 'apps/whimwren-cloud/docs/x.md', 'apps/whimwren-cloud/AGENTS.md',
    'apps/whimwren-cloud/worker/generated/components.ts', 'config/whimwren-components.json', 'apps/whimwren-cloud/scripts/production-release-gate.mjs',
    'apps/whimwren-cloud/scripts/release-plan.mjs', 'apps/whimwren-cloud/supabase/ledger/production-history.json', MIGRATION_FILE,
    'apps/whimwren-connect/tests/worker.test.mjs', 'apps/whimwren-connect/README.md', '.github/workflows/whimwren-cloud-production-release.yml',
    '.github/workflows/whimwren-migrate-on-main.yml', 'scripts/ci/affected-plan.mjs', 'development/contracts/storage/StorageNormalUse.v0.1.md']) {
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
  const roots = ['apps/whimwren-cloud/app', 'apps/whimwren-cloud/lib', 'apps/whimwren-cloud/worker', 'apps/whimwren-cloud/db',
    'apps/whimwren-cloud/schemas', 'apps/whimwren-cloud/build', 'apps/whimwren-cloud/vite.config.ts',
    'apps/whimwren-cloud/scripts/build-pdf-extractor.mjs', 'apps/whimwren-cloud/scripts/generate-agent-contract.mjs',
    'apps/whimwren-connect/worker.mjs', 'apps/whimwren-connect/build-release.mjs'];
  const exceptions = new Set(['config/whimwren-components.json', 'apps/whimwren-cloud/worker/generated/components.ts']);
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
// Task 6794b63f: a release passed every verification once G6 reached its verdict.
const G6 = 'Verify exact live commit and currentness transport';
const releasedRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [HANDOFF_STEP]: 'skipped', [G6]: 'success' })];
const rolledBackRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [HANDOFF_STEP]: 'success' }),
  job(ROLLBACK_JOB, { [ROLLBACK_STEP]: 'success' })];
const rollbackFailedRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'failure', [HANDOFF_STEP]: 'success' }),
  job(ROLLBACK_JOB, { [ROLLBACK_STEP]: 'failure' })];
const refusedRun = [job(RELEASE_JOB, { [GATE_STEP]: 'failure', [FIRST_DEPLOY_STEP]: 'skipped', [HANDOFF_STEP]: 'skipped' })];
const nothingRun = [job('hosted-migrate-plan', {})];
const haltedJob = (conclusion) => job(HALT_JOB, { [HALT_STEP]: conclusion });

test('C2-5: in whimwren-migrate-on-main the halt job and the fleet call may write; no job of the release workflow writes', () => {
  const halt = caller.jobs.halt;
  assert.ok(halt, 'a halt job');
  assert.deepEqual(halt.permissions, { contents: 'read', actions: 'write', issues: 'write' });
  assert.deepEqual([halt.needs].flat(), ['release']);
  assert.equal(expressionOf(halt.if), "always() && github.run_attempt == '1' && needs.release.result != 'skipped'");
  assert.equal(halt.environment, undefined);
  assert.equal(halt['runs-on'], caller.jobs.plan['runs-on']);
  assert.doesNotMatch(JSON.stringify(halt), /secrets\./);
  // task 51776de0: the fleet call is the one other writer; contents write for the tag, the Release and its assets, nothing else
  assert.deepEqual(caller.jobs.fleet.permissions, { contents: 'write', checks: 'read', 'pull-requests': 'read', actions: 'read' });
  for (const [id, body] of Object.entries(caller.jobs)) {
    if (id !== 'halt' && id !== 'fleet') assert.doesNotMatch(JSON.stringify(body.permissions ?? {}), /write/, id);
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
  // Task 6794b63f (戊): with no hand-over, G6's verdict tells a release from a run cut off half way (a force-cancel or a lost
  // runner, which runs no always() step): unresolved, recovered by whimwren-cloud-release-recover.yml.
  const unhanded = (g6, release = {}) => classifyRun([{ ...job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success', [HANDOFF_STEP]: 'skipped',
    ...g6 === undefined ? {} : { [G6]: g6 } }), ...release }]).outcome;
  for (const g6 of ['success', 'failure']) assert.equal(unhanded(g6), 'released', g6);
  for (const g6 of [undefined, null, 'skipped', 'cancelled']) assert.equal(unhanded(g6), 'unresolved', String(g6));
  assert.equal(unhanded(undefined, { conclusion: 'success' }), 'released', 'a release job that succeeded');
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

// The Actions API as the halt job sees it: one page of whimwren-migrate-on-main's push runs on main, each run's first attempt.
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

test('C2-5: decide looks back over one page of whimwren-migrate-on-main\'s push runs and says how many it read', async () => {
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
    assert.ok(calls.includes('GET /actions/workflows/whimwren-migrate-on-main.yml/runs?branch=main&event=push&per_page=100'), calls.join('\n'));
    assert.equal(calls.filter((call) => call.includes('/runs?')).length, 1, 'one page, no paging');
    assert.match(readFileSync(summary, 'utf8'), /回看了 3 个运行/);
    assert.equal(readFileSync(output, 'utf8'), 'halt=true\nreason=consecutive_rollbacks\n');
    // halt disables whimwren-migrate-on-main itself: disabling a called workflow does not stop its calls.
    const haltCalls = [];
    await haltRun({ env: { ...env, GITHUB_SERVER_URL: 'https://github.example', GITHUB_REPOSITORY_OWNER: 'o', GITHUB_SHA: A,
      HALT_REASON: 'consecutive_rollbacks', GITHUB_STEP_SUMMARY: summary }, fetchImpl: fakeGitHub({ 30: rolledBackRun }, haltCalls),
    readEdges: edges(A) });
    assert.equal(haltCalls[0], 'PUT /actions/workflows/whimwren-migrate-on-main.yml/disable');
    assert.match(readFileSync(summary, 'utf8'), /https:\/\/github\.example\/o\/r\/actions\/workflows\/whimwren-migrate-on-main\.yml/);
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

// ---- Task 6794b63f (PLAN-6794b63f-runner-loss-rollback-20261211 §2.2 乙 戊, §3.1) ---------------------------------------

// T5: a run cut off after its first deploy (no hand-over, no G6 verdict) is unresolved: it does not halt by itself (the
// recovery workflow restores it), and it counts as a rollback in the look back. A release whose opening recovery failed
// deployed nothing and halts: production may still serve what the earlier run left.
const RECOVER_STEP = 'Recover production from an unfinished earlier release';
const unresolvedRun = [job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'success' })];
const recoveryFailedRun = [job(RELEASE_JOB, { [RECOVER_STEP]: 'failure', [FIRST_DEPLOY_STEP]: 'skipped', [HANDOFF_STEP]: 'skipped' })];
test('6794b63f T5: a run cut off after its first deploy is unresolved and counts as a rollback; a failed opening recovery halts', () => {
  assert.equal(haltModule.RECOVER_STEP, RECOVER_STEP);
  assert.equal(haltModule.G6_STEP, G6);
  assert.equal(classifyRun(unresolvedRun).outcome, 'unresolved');
  assert.equal(classifyRun([job(RELEASE_JOB, { [FIRST_DEPLOY_STEP]: 'cancelled', [HANDOFF_STEP]: null, [G6]: null })]).outcome, 'unresolved');
  assert.deepEqual(decideHalt(classifyRun(unresolvedRun), []), { halt: false }, 'the recovery workflow handles it');
  assert.deepEqual(decideHalt(classifyRun(unresolvedRun), [classifyRun(rolledBackRun)]), { halt: false });
  assert.deepEqual(decideHalt(classifyRun(rolledBackRun), [classifyRun(unresolvedRun)]), { halt: true, reason: 'consecutive_rollbacks' });
  assert.deepEqual(decideHalt(classifyRun(rolledBackRun), [classifyRun(refusedRun), classifyRun(unresolvedRun)]),
    { halt: true, reason: 'consecutive_rollbacks' });
  assert.equal(classifyRun(recoveryFailedRun).outcome, 'recovery_failed');
  assert.deepEqual(decideHalt(classifyRun(recoveryFailedRun), []), { halt: true, reason: 'recovery_failed' });
  assert.equal(classifyRun([job(RELEASE_JOB, { [RECOVER_STEP]: 'cancelled' })]).outcome, 'recovery_failed');
  assert.equal(classifyRun([job(RELEASE_JOB, { [RECOVER_STEP]: 'success', [FIRST_DEPLOY_STEP]: 'skipped' })]).outcome, 'not_attempted');
  // A failed recovery ends the look back as a failed rollback does.
  assert.deepEqual(decideHalt(classifyRun(rolledBackRun), [classifyRun(recoveryFailedRun), classifyRun(rolledBackRun)]), { halt: false });
});

test('6794b63f: the recovery workflow\'s halt names its reason and the run it recovered', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'release-halt-recover-'));
  try {
    const summary = path.join(directory, 'summary');
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push(`${init.method} ${url.replace('https://api.example/repos/o/r', '')}`);
      const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
      if (url.includes('/attempts/1/jobs')) return reply({ jobs: [job('recover', { 'Recover production from the newest record': 'failure' })] });
      if (url.endsWith('/disable')) return reply(null, 204);
      if (url.includes('/issues?')) return reply([]);
      if (url.endsWith('/issues')) return reply({ number: 1 }, 201);
      throw new Error(`unexpected ${url}`);
    };
    await haltRun({ env: { GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', GITHUB_RUN_ID: '31',
      SOURCE_RUN_ID: '29', GITHUB_SERVER_URL: 'https://github.example', GITHUB_REPOSITORY_OWNER: 'o', GITHUB_SHA: A,
      HALT_REASON: 'recovery_failed', GITHUB_STEP_SUMMARY: summary }, fetchImpl, readEdges: edges(A) });
    const text = readFileSync(summary, 'utf8');
    assert.doesNotMatch(text, /判停：recovery_failed/, 'the reason has its own words');
    assert.match(text, /https:\/\/github\.example\/o\/r\/actions\/runs\/29/);
    assert.match(text, /Recover production from the newest record/);
    assert.equal(calls[0], 'PUT /actions/workflows/whimwren-migrate-on-main.yml/disable');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---- recover: the newest record off the runner, judged from the Actions API, restored only when unsettled -----------

const V = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const NEW = ['44444444-1111-4111-8111-111111111111', '55555555-2222-4222-8222-222222222222', '66666666-3333-4333-8333-333333333333'];
const RECORD_PATH = '.github/workflows/whimwren-cloud-production-release.yml';
const CALLER_PATH = '.github/workflows/whimwren-migrate-on-main.yml';
const recordOf = (runId, attempt = 1) => ({ contract: 'whimwren.production-worker-versions.v1', mode: 'release', source_commit: C,
  recorded_at: '2026-12-11T00:00:00.000Z', run_id: String(runId), run_attempt: String(attempt),
  workers: workerVersions.WORKERS.map(({ name }, i) => ({ name, version_id: V[i] })),
  edge: { 'whimwren-cloud': { source_commit: B }, 'whimwren-connect': { source_commit: B, revision: 'r' } }, config_identical: true });
// A zip as upload-artifact v4 writes it: deflated, sizes in a trailing data descriptor (general purpose bit 3).
function zipOf(name, text) {
  const data = Buffer.from(text), packed = deflateRawSync(data), file = Buffer.from(name), crc = crc32(data);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 6);
  local.writeUInt16LE(8, 8); local.writeUInt16LE(file.length, 26);
  const descriptor = Buffer.alloc(16); descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4);
  descriptor.writeUInt32LE(packed.length, 8); descriptor.writeUInt32LE(data.length, 12);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 8); central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24); central.writeUInt16LE(file.length, 28); central.writeUInt32LE(0, 42);
  const body = Buffer.concat([local, file, packed, descriptor]);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + file.length, 12); end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, central, file, end]);
}
const artifactOf = (id, runId, { branch = 'main', repository = 1, expired = false, created = `2026-12-11T00:00:${String(id % 60).padStart(2, '0')}Z`,
  name = 'whimwren-cloud-worker-versions' } = {}) =>
  ({ id, name, expired, created_at: created,
    workflow_run: { id: runId, repository_id: 1, head_repository_id: repository, head_branch: branch } });
const runOf = (id, { path: runPath = RECORD_PATH, event = 'workflow_dispatch', status = 'completed', branch = 'main', fork = false,
  attempt = 1 } = {}) => ({ id, path: runPath, event, status, head_branch: branch, run_attempt: attempt,
  repository: { full_name: 'o/r' }, head_repository: { full_name: fork ? 'fork/r' : 'o/r' } });
const lostJobs = [job('release', { [FIRST_DEPLOY_STEP]: 'success', 'Deploy Whimwren production Worker': null, [HANDOFF_STEP]: null, [G6]: null })];
const cancelledJobs = [job('release', { [FIRST_DEPLOY_STEP]: 'success', 'Deploy Whimwren production Worker': 'cancelled', [HANDOFF_STEP]: null, [G6]: null })];
// The Actions API and the artifact's storage as recover sees them. failing: a path part whose reads answer 500.
// transient: { part, times = 1, status = 502 | 'network', headers }: the first `times` reads of that part fail so.
function fakeActions({ artifacts = [], runs = {}, jobs = {}, records = {}, failing = null, transient = null }) {
  const calls = [];
  let failures = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${url}`);
    const reply = (body, status = 200, headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers),
      json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => body });
    if (failing && url.includes(failing)) return reply({ message: 'boom' }, 500);
    if (transient && url.includes(transient.part) && failures < (transient.times ?? 1)) {
      failures += 1;
      if (transient.status === 'network') throw new TypeError('fetch failed');
      return reply({ message: 'transient' }, transient.status ?? 502, transient.headers ?? {});
    }
    const blob = /^https:\/\/blob\.example\/(\d+)$/.exec(url);
    if (blob) {
      assert.equal(init.headers?.authorization, undefined, 'the storage link carries no token');
      const zip = zipOf('worker-versions.json', JSON.stringify(records[blob[1]]));
      return reply(zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length));
    }
    assert.ok(url.startsWith('https://api.example/repos/o/r/'), url);
    assert.equal(init.headers?.authorization, 'Bearer t');
    const at = url.slice('https://api.example/repos/o/r'.length);
    const named = /^\/actions\/artifacts\?name=([a-z-]+)&per_page=100$/.exec(at);
    if (named) {
      // The API filters by exact name; recover asks for the new name and the pre-rename one.
      const listed = artifacts.filter((artifact) => artifact.name === named[1]);
      return reply({ total_count: listed.length, artifacts: listed });
    }
    const zip = /^\/actions\/artifacts\/(\d+)\/zip$/.exec(at);
    if (zip) return reply(null, 302, { location: `https://blob.example/${zip[1]}` });
    const attempt = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?per_page=100$/.exec(at);
    if (attempt) return reply({ jobs: jobs[`${attempt[1]}/${attempt[2]}`] ?? [] });
    const run = /^\/actions\/runs\/(\d+)$/.exec(at);
    if (run && runs[run[1]]) return reply(runs[run[1]]);
    return reply({ message: 'Not Found' }, 404);
  };
  return { fetchImpl, calls };
}
// Production: three Workers and two edges. deployed: whether the failed run's versions are still served.
function fakeProduction({ deployed = true, rollbackWorks = true } = {}) {
  const served = Object.fromEntries(workerVersions.WORKERS.map(({ name }, i) => [name, deployed ? NEW[i] : V[i]]));
  const commands = [];
  let slept = 0;
  const wrangler = async (args) => {
    commands.push(args.slice(0, 2).join(' '));
    if (args[0] === 'deployments') return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: served[args[3]], percentage: 100 }] }), stderr: '' };
    if (args[0] === 'rollback') { if (rollbackWorks) served[args[3]] = args[1]; return { status: rollbackWorks ? 0 : 1, stdout: '', stderr: '' }; }
    throw new Error(`unexpected wrangler ${args.join(' ')}`);
  };
  const restored = () => workerVersions.WORKERS.every(({ name }, i) => served[name] === V[i]);
  const readEdges = async () => restored() ? { 'whimwren-cloud': { source_commit: B }, 'whimwren-connect': { source_commit: B, revision: 'r' } }
    : { 'whimwren-cloud': { source_commit: C }, 'whimwren-connect': { source_commit: C, revision: 'r2' } };
  return { wrangler, readEdges, commands, rollbacks: () => commands.filter((c) => c.startsWith('rollback')).length,
    sleep: async () => { slept += 1; }, slept: () => slept, wait: async () => {}, restored };
}
const ENV = { GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', GITHUB_RUN_ID: '999', GITHUB_SHA: C };
async function runRecover(actions, production, env = ENV) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'release-recover-'));
  try {
    const out = path.join(directory, 'worker-recover.json');
    const code = await workerVersions.main(['recover', '--out', out], { env, fetchImpl: actions.fetchImpl, wrangler: production.wrangler,
      wait: production.wait, sleep: production.sleep, readEdges: production.readEdges, windowMs: 0 });
    let evidence = null;
    try { evidence = JSON.parse(readFileSync(out, 'utf8')); } catch { /* none written */ }
    return { code, evidence };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
const oneRecord = (jobs, run = {}, record = recordOf(500)) => ({ artifacts: [artifactOf(70, 500)], runs: { 500: runOf(500, run) },
  jobs: { '500/1': jobs }, records: { 70: record } });

test('6794b63f recover: a lost runner or a force-cancel after the first deploy is rolled back to the newest record', async () => {
  assert.equal(typeof workerVersions.recover, 'function', 'release-worker-versions.mjs exports no recover');
  for (const [what, jobs] of [['runner lost', lostJobs], ['force-cancel', cancelledJobs]]) {
    const production = fakeProduction();
    const { code, evidence } = await runRecover(fakeActions(oneRecord(jobs)), production);
    assert.equal(code, 0, what);
    assert.equal(production.rollbacks(), 3, what);
    assert.ok(production.restored(), what);
    assert.equal(evidence.status, 'restored', what);
    assert.equal(evidence.record.run_id, '500', what);
  }
  // A release called by whimwren-migrate-on-main: its run is the caller's, its jobs "release / <id>".
  const called = lostJobs.map((entry) => ({ ...entry, name: `release / ${entry.name}` }));
  const production = fakeProduction();
  assert.equal((await runRecover(fakeActions(oneRecord(called, { path: CALLER_PATH, event: 'push' })), production)).code, 0);
  assert.equal(production.rollbacks(), 3);
  // A rollback that does not restore fails the step, so the recovery workflow halts.
  const stuck = fakeProduction({ rollbackWorks: false });
  const failed = await runRecover(fakeActions(oneRecord(lostJobs)), stuck);
  assert.notEqual(failed.code, 0);
  assert.equal(failed.evidence.status, 'not_restored');
});

test('6794b63f recover: a settled run, or production already serving the record, rolls nothing back', async () => {
  const settled = [
    ['the release job succeeded', [{ ...job('release', { [FIRST_DEPLOY_STEP]: 'success', [G6]: 'success' }), conclusion: 'success' }]],
    ['G6 reached its verdict', [job('release', { [FIRST_DEPLOY_STEP]: 'success', [G6]: 'failure' })]],
    ['the rollback job restored', [job('release', { [FIRST_DEPLOY_STEP]: 'failure', [HANDOFF_STEP]: 'success' }),
      job('rollback', { [ROLLBACK_STEP]: 'success' })]],
    ['nothing was deployed', [job('release', { "Require main's tip with every required check green": 'failure', [FIRST_DEPLOY_STEP]: 'skipped' })]],
  ];
  for (const [what, jobs] of settled) {
    const production = fakeProduction();
    const { code, evidence } = await runRecover(fakeActions(oneRecord(jobs)), production);
    assert.equal(code, 0, what);
    assert.deepEqual(production.commands, [], `${what}: no Worker is read or touched`);
    assert.equal(evidence.status, 'none', what);
  }
  // Unsettled, but production already serves the record (the run's own rollback, or a recovery before this one, did it):
  // one reading, no propagation window, no rollback.
  const production = fakeProduction({ deployed: false });
  const { code, evidence } = await runRecover(fakeActions(oneRecord(lostJobs)), production);
  assert.equal(code, 0);
  assert.equal(production.rollbacks(), 0);
  assert.equal(production.slept(), 0, 'no propagation window');
  assert.equal(evidence.status, 'none');
  assert.match(evidence.reason, /serves the record/);
});

test('6794b63f recover: only a main record of this repository from a release entry counts; a run still going is left alone', async () => {
  const good = artifactOf(60, 400);
  const ignored = [
    ['another branch', artifactOf(90, 801, { branch: 'feature' }), runOf(801, { branch: 'feature' })],
    ['a fork', artifactOf(91, 802, { repository: 2 }), runOf(802, { fork: true })],
    ['another workflow', artifactOf(92, 803), runOf(803, { path: '.github/workflows/whimwren-storage-read-config.yml' })],
    ['a pull request event', artifactOf(93, 804), runOf(804, { event: 'pull_request' })],
    ['expired', artifactOf(94, 805, { expired: true }), runOf(805)],
  ];
  for (const [what, artifact, run] of ignored) {
    // Newer than the good record, yet ignored: the good record's lost run is recovered.
    const production = fakeProduction();
    const { code, evidence } = await runRecover(fakeActions({ artifacts: [artifact, good], runs: { [run.id]: run, 400: runOf(400) },
      jobs: { '400/1': lostJobs, [`${run.id}/1`]: lostJobs }, records: { 60: recordOf(400), [artifact.id]: recordOf(run.id) } }), production);
    assert.equal(code, 0, what);
    assert.equal(evidence.record.run_id, '400', `${what}: the wrong record was used`);
    assert.equal(production.rollbacks(), 3, what);
    // Alone, it is no record at all: nothing to do.
    const alone = fakeProduction();
    const none = await runRecover(fakeActions({ artifacts: [artifact], runs: { [run.id]: run }, jobs: { [`${run.id}/1`]: lostJobs },
      records: { [artifact.id]: recordOf(run.id) } }), alone);
    assert.equal(none.code, 0, what);
    assert.deepEqual(alone.commands, [], what);
  }
  // No record at all (the first release, or every record expired): nothing to do.
  const empty = fakeProduction();
  assert.equal((await runRecover(fakeActions({}), empty)).code, 0);
  assert.deepEqual(empty.commands, []);
  // The newest record's run is still going and is not this run: that run settles itself (under the lock it cannot be).
  const going = fakeProduction();
  const result = await runRecover(fakeActions(oneRecord(lostJobs, { status: 'in_progress' })), going);
  assert.equal(result.code, 0);
  assert.deepEqual(going.commands, []);
  // It is this run (a re-run of a release whose first attempt was cut off): its recorded attempt is judged.
  const rerun = fakeProduction();
  const own = await runRecover(fakeActions(oneRecord(lostJobs, { status: 'in_progress', attempt: 2 })), rerun, { ...ENV, GITHUB_RUN_ID: '500' });
  assert.equal(own.code, 0);
  assert.equal(rerun.rollbacks(), 3);
  // A record that names another run than its artifact's is refused, and touches nothing.
  const forged = fakeProduction();
  assert.notEqual((await runRecover(fakeActions(oneRecord(lostJobs, {}, recordOf(501))), forged)).code, 0);
  assert.deepEqual(forged.commands, []);
});

test('6794b63f recover and decide: an unreadable Actions API fails without touching a Worker', async () => {
  for (const failing of ['/actions/artifacts?', '/actions/runs/500', '/attempts/1/jobs', '/zip', 'blob.example']) {
    const production = fakeProduction();
    const { code } = await runRecover(fakeActions({ ...oneRecord(lostJobs), failing }), production).catch(() => ({ code: 1 }));
    assert.notEqual(code, 0, failing);
    assert.deepEqual(production.commands, [], failing);
  }
  const directory = mkdtempSync(path.join(os.tmpdir(), 'release-recover-decide-'));
  try {
    const output = path.join(directory, 'output');
    const decideWith = async (jobs, failing = null) => {
      rmSync(output, { force: true });
      const code = await workerVersions.main(['decide'], { env: { ...ENV, SOURCE_RUN_ID: '500', SOURCE_RUN_ATTEMPT: '1', GITHUB_OUTPUT: output },
        fetchImpl: fakeActions({ jobs: { '500/1': jobs }, failing }).fetchImpl, wait: async () => {} }).catch(() => 1);
      let written = '';
      try { written = readFileSync(output, 'utf8'); } catch { /* nothing */ }
      return { code, written };
    };
    assert.deepEqual(await decideWith(lostJobs), { code: 0, written: 'needed=true\n' });
    assert.deepEqual(await decideWith(cancelledJobs), { code: 0, written: 'needed=true\n' });
    assert.deepEqual(await decideWith(recoveryFailedRun.map((entry) => ({ ...entry, name: 'release' }))), { code: 0, written: 'needed=true\n' });
    assert.deepEqual(await decideWith([job('release', { [FIRST_DEPLOY_STEP]: 'success', [G6]: 'success' })]), { code: 0, written: 'needed=false\n' });
    assert.deepEqual(await decideWith(refusedRun.map((entry) => ({ ...entry, name: 'release' }))), { code: 0, written: 'needed=false\n' });
    const failed = await decideWith(lostJobs, '/attempts/1/jobs');
    assert.notEqual(failed.code, 0);
    assert.equal(failed.written, '', 'an unreadable run says nothing');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('6794b63f recover: a failure without GITHUB_ACTIONS emits no ::error annotation', async () => {
  assert.equal(ENV.GITHUB_ACTIONS, undefined);
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    const { code } = await runRecover(fakeActions({ ...oneRecord(lostJobs), failing: '/actions/artifacts?' }), fakeProduction());
    assert.notEqual(code, 0);
  } finally {
    console.error = originalError;
  }
  assert.doesNotMatch(errors.join('\n'), /::error/);
});

// REVIEW-6794b63f §1: GitHub answers a 5xx or a 429, or drops a connection, now and then. As GitHub's own client does
// (octokit's retry and throttling plugins), each read is retried three times, after Retry-After when GitHub gives one;
// any other 4xx is GitHub's answer and is not retried. A blip no longer halts the automatic release.
const PARTS = ['/actions/artifacts?', '/actions/runs/500', '/attempts/1/jobs', '/zip', 'blob.example'];
const decideOnce = async (actions, wait) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'release-recover-decide-'));
  try {
    const output = path.join(directory, 'output');
    const code = await workerVersions.main(['decide'], { env: { ...ENV, SOURCE_RUN_ID: '500', SOURCE_RUN_ATTEMPT: '1', GITHUB_OUTPUT: output },
      fetchImpl: actions.fetchImpl, wait }).catch(() => 1);
    let written = '';
    try { written = readFileSync(output, 'utf8'); } catch { /* nothing */ }
    return { code, written };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};
const readsOf = (actions, part) => actions.calls.filter((call) => call.includes(part)).length;

test('6794b63f recover and decide: a read that fails once (502, 429, a dropped connection) is retried and judged as usual', async () => {
  for (const part of PARTS) {
    const clean = fakeActions(oneRecord(lostJobs));
    await runRecover(clean, fakeProduction());
    for (const status of [502, 'network']) {
      const what = `${part} ${status}`;
      const production = fakeProduction();
      const actions = fakeActions({ ...oneRecord(lostJobs), transient: { part, status } });
      const { code, evidence } = await runRecover(actions, production);
      assert.equal(code, 0, what);
      assert.equal(evidence?.status, 'restored', what);
      assert.equal(production.rollbacks(), 3, what);
      assert.equal(readsOf(actions, part), readsOf(clean, part) + 1, `${what}: read once more`);
    }
  }
  for (const status of [502, 503, 'network']) {
    const waits = [];
    const actions = fakeActions({ jobs: { '500/1': lostJobs }, transient: { part: '/attempts/1/jobs', status } });
    assert.deepEqual(await decideOnce(actions, async (ms) => { waits.push(ms); }), { code: 0, written: 'needed=true\n' }, String(status));
    assert.equal(readsOf(actions, '/attempts/1/jobs'), 2, String(status));
    assert.equal(waits.length, 1, String(status));
  }
  // A 429 waits as long as Retry-After says.
  const waits = [];
  const limited = fakeActions({ jobs: { '500/1': lostJobs }, transient: { part: '/attempts/1/jobs', status: 429, headers: { 'retry-after': '7' } } });
  assert.deepEqual(await decideOnce(limited, async (ms) => { waits.push(ms); }), { code: 0, written: 'needed=true\n' });
  assert.deepEqual(waits, [7000]);
  // Any other 4xx is an answer: read once, no wait, decide fails and says nothing.
  for (const status of [401, 403, 404, 422]) {
    const notFound = [];
    const actions = fakeActions({ jobs: { '500/1': lostJobs }, transient: { part: '/attempts/1/jobs', status } });
    assert.deepEqual(await decideOnce(actions, async (ms) => { notFound.push(ms); }), { code: 1, written: '' }, String(status));
    assert.equal(readsOf(actions, '/attempts/1/jobs'), 1, String(status));
    assert.deepEqual(notFound, [], String(status));
  }
});

test('6794b63f recover and decide: a read that keeps failing is tried four times, then fails without touching a Worker', async () => {
  for (const part of PARTS) {
    for (const status of [500, 'network']) {
      const what = `${part} ${status}`;
      const production = fakeProduction();
      const actions = fakeActions({ ...oneRecord(lostJobs), transient: { part, status, times: Infinity } });
      const { code } = await runRecover(actions, production).catch(() => ({ code: 1 }));
      assert.notEqual(code, 0, what);
      assert.deepEqual(production.commands, [], `${what}: a Worker was read or touched`);
      assert.equal(readsOf(actions, part), 4, `${what}: one read and three retries`);
    }
  }
  const waits = [];
  const actions = fakeActions({ jobs: { '500/1': lostJobs }, transient: { part: '/attempts/1/jobs', status: 503, times: Infinity } });
  assert.deepEqual(await decideOnce(actions, async (ms) => { waits.push(ms); }), { code: 1, written: '' });
  assert.equal(readsOf(actions, '/attempts/1/jobs'), 4);
  assert.equal(waits.length, 3);
});

// REVIEW-6794b63f §3: run 46972378866 (12-03): its release job was cancelled before it got a runner (runner_name empty,
// no step). It never reached a deploy, so nothing is recovered; nor is a job cancelled in the queue or that failed to start.
test('6794b63f: a release job that never got a runner is not recovered (run 46972378866)', async () => {
  const neverRan = (conclusion) => [{ id: 1, name: 'release', status: 'completed', conclusion, runner_id: 0, runner_name: '',
    runner_group_name: '', steps: [] }];
  for (const conclusion of ['cancelled', 'failure']) {
    assert.equal(workerVersions.needsRecovery(neverRan(conclusion)), false, conclusion);
    assert.equal(workerVersions.needsRecovery(neverRan(conclusion).map((entry) => ({ ...entry, runner_name: null }))), false, conclusion);
    assert.equal(workerVersions.needsRecovery(neverRan(conclusion).map((entry) => ({ ...entry, name: 'release / release' }))), false, conclusion);
    assert.deepEqual(await decideOnce(fakeActions({ jobs: { '500/1': neverRan(conclusion) } }), async () => {}),
      { code: 0, written: 'needed=false\n' }, conclusion);
  }
});

test('6794b63f: the record names its run and attempt', async () => {
  const production = fakeProduction({ deployed: false });
  const record = await workerVersions.recordVersions({ wrangler: production.wrangler, wait: production.wait, mode: 'deploy',
    env: { GITHUB_SHA: C, GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '2' }, readEdges: production.readEdges, gitSameFiles: async () => true });
  assert.equal(record.run_id, '77');
  assert.equal(record.run_attempt, '2');
});

// f6100558: the callers of the recovery script's Worker-touching modes (the release workflow's recover, record and
// rollback steps, and the recovery workflow's recover step) are one form: node is the binary a capture step of the
// same job resolved before the install, NODE_OPTIONS and BASH_ENV are cleared, and the token never reaches a node
// resolved through PATH.
test('f6100558: every workflow step running a Worker-touching mode of release-worker-versions takes node from its job\'s capture step', () => {
  const recoverWorkflow = parseYaml(readFileSync(new URL('../../../.github/workflows/whimwren-cloud-release-recover.yml', import.meta.url), 'utf8'));
  const callers = [];
  for (const [file, workflow] of [['release', releaseWorkflow], ['recover', recoverWorkflow]]) {
    for (const [id, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (/release-worker-versions\.mjs (recover|record|rollback)\b/.test(step.run ?? '')) callers.push({ file, id, job, step });
      }
    }
  }
  assert.deepEqual(callers.map(({ file, id }) => `${file}/${id}`), ['release/release', 'release/release', 'release/rollback', 'recover/recover']);
  for (const { file, id, job, step } of callers) {
    const where = `${file}/${id}: ${step.name}`;
    assert.match(step.run, /^'?"\$WHIMWREN_NODE_BIN" scripts\/release-worker-versions\.mjs /, `${where} must start node as "$WHIMWREN_NODE_BIN"`);
    assert.equal(step.env?.NODE_OPTIONS, '', where);
    assert.equal(step.env?.BASH_ENV, '', where);
    const capture = job.steps.find((s) => s.id && /command -v node/.test(s.run ?? ''));
    assert.ok(capture, `${where}: the job has a capture step`);
    assert.equal(step.env?.WHIMWREN_NODE_BIN, `\${{ steps.${capture.id}.outputs.path }}`, where);
    assert.ok(job.steps.indexOf(capture) < job.steps.indexOf(step), where);
  }
});

// ---- task 51776de0 PR-B: the fleet package publish, called by the push chain --------------------------------------------

test('PR-B 1: the fleet call, with the called job name filled in, is the name fleet-plan.mjs reads a failed key from', () => {
  const fleet = caller.jobs.fleet;
  assert.ok(fleet, 'a fleet job');
  assert.equal(fleet.name, undefined, 'the Jobs API name is the caller job id alone, then the called job name');
  assert.equal(fleet.uses, `./${FLEET_FILE}`);
  const publish = callee.jobs['fleet-publish'];
  const key = 'k'.repeat(64);
  const called = String(publish.name).replace('${{ needs.plan.outputs.fleet_key }}', key);
  assert.equal(`fleet / ${called}`, `${FLEET_JOB_PREFIX}${key}`);
  assert.deepEqual(Object.keys(callee.on), ['workflow_call'], 'only a call starts it');
  assert.deepEqual(Object.keys(callee.on.workflow_call.secrets).sort(), ['WHIMWREN_ATTESTATION_DATABASE_URL_V2', 'WHIMWREN_MIGRATION_DATABASE_URL']);
  assert.deepEqual(Object.keys(fleet.secrets).sort(), ['WHIMWREN_ATTESTATION_DATABASE_URL_V2', 'WHIMWREN_MIGRATION_DATABASE_URL'], 'no deploy token reaches the fleet call');
  assert.equal(callee.concurrency, undefined, 'the caller group holds the run');
  assert.deepEqual(callee.permissions, {});
});

test('PR-B 2: the fleet call runs on main, first attempt, plan succeeded, migrate succeeded or skipped', () => {
  const fleet = caller.jobs.fleet;
  assert.ok(fleet, 'a fleet job');
  assert.deepEqual([fleet.needs].flat().sort(), ['migrate', 'plan']);
  const runs = ({ plan = 'success', migrate = 'skipped', run_attempt = '1', cancelled = false, ref = 'refs/heads/main' } = {}) =>
    jobRuns(expressionOf(fleet.if), { cancelled, github: { ...PUSH, ref, run_attempt },
      needs: { plan: { result: plan, outputs: { release_mode: '' } }, migrate: { result: migrate } } });
  assert.equal(runs(), true);
  assert.equal(runs({ migrate: 'success' }), true);
  for (const migrate of ['failure', 'cancelled']) assert.equal(runs({ migrate }), false, migrate);
  assert.equal(runs({ plan: 'failure' }), false);
  assert.equal(runs({ run_attempt: '2' }), false, 'a re-run neither publishes nor records');
  assert.equal(runs({ cancelled: true }), false);
  assert.equal(runs({ ref: 'refs/heads/feature' }), false);
  assert.deepEqual([caller.jobs.release.needs].flat().sort(), ['migrate', 'plan'], 'the Worker release does not wait for the fleet call');
  assert.deepEqual([caller.jobs.halt.needs].flat(), ['release']);
});

test('PR-B 3: the called workflow decides in its own plan job; a failed replay still runs the publish job; writing is the publish job alone', () => {
  const { plan, 'previous-interfaces': replay, 'fleet-publish': publish } = callee.jobs;
  assert.deepEqual(Object.keys(callee.jobs), ['plan', 'previous-interfaces', 'fleet-publish']);
  assert.equal(expressionOf(plan.if), "github.ref == 'refs/heads/main'");
  assert.equal(plan.environment, 'whimwren-release');
  assert.deepEqual(plan.permissions, { contents: 'read', actions: 'read' });
  assert.match(JSON.stringify(plan.steps), /fleet-plan\.mjs plan/);
  assert.match(JSON.stringify(plan.steps), /release-migrations\.mjs after-migrate/);
  const gates = ({ fleet = 'publish', result = 'success', replayResult = 'failure', ref = 'refs/heads/main', cancelled = false } = {}) =>
    jobRuns(expressionOf(publish.if), { cancelled, github: { ...PUSH, ref },
      needs: { plan: { result, outputs: { fleet } }, 'previous-interfaces': { result: replayResult } } });
  assert.equal(gates(), true, 'a failed replay: the job runs, ends in failure, and the key halts');
  assert.equal(gates({ replayResult: 'success' }), true);
  for (const fleet of ['nothing', 'halted', 'not_tip', '']) assert.equal(gates({ fleet }), false, fleet);
  assert.equal(gates({ result: 'failure' }), false);
  assert.equal(gates({ cancelled: true }), false);
  assert.equal(gates({ ref: 'refs/heads/feature' }), false);
  assert.equal(jobRuns(expressionOf(replay.if), { github: PUSH, needs: { plan: { result: 'success', outputs: { fleet: 'publish' } } } }), true);
  assert.equal(jobRuns(expressionOf(replay.if), { github: PUSH, needs: { plan: { result: 'success', outputs: { fleet: 'nothing' } } } }), false);
  // the replay runs with no environment, no secret and a read-only token; contents write is the publish job's alone
  assert.equal(replay.environment, undefined);
  assert.deepEqual(replay.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(replay), /secrets\./);
  assert.equal(replay['runs-on'], 'windows-2025');
  assert.deepEqual(publish.permissions, { contents: 'write', checks: 'read', 'pull-requests': 'read', actions: 'read' });
  assert.equal(publish.environment, 'whimwren-release');
  assert.deepEqual([publish.needs].flat().sort(), ['plan', 'previous-interfaces']);
  const writers = Object.entries(callee.jobs).filter(([, body]) => /write/.test(JSON.stringify(body.permissions ?? {}))).map(([id]) => id);
  assert.deepEqual(writers, ['fleet-publish']);
  const steps = publish.steps.map(step => step.name).filter(Boolean);
  assert.ok(steps.indexOf('Record the previous package interface replay') > steps.indexOf('Require the previous package interface replay'));
  assert.match(JSON.stringify(publish.steps), /publish\.mjs publish --workflow --commit/);
  assert.doesNotMatch(calleeText, /CLOUDFLARE_DEPLOY_TOKEN|(?:CLUED|WHIMWREN)_PRODUCTION_BACKUP_KEY/);
});

// Task c7f69a04: an app directory the release workflows run in must exist in the checkout (a rename that misses a
// workflow stops every automatic release at its first step).
test('c7f69a04: every app directory the four release workflows run in exists and has a package.json', () => {
  for (const name of ['whimwren-migrate-on-main', 'whimwren-fleet-publish', 'whimwren-cloud-release-recover',
    'whimwren-cloud-production-release']) {
    const references = [];
    const take = (text, pattern) => { for (const match of String(text).matchAll(pattern)) references.push(match[1]); };
    const walk = (node) => {
      if (typeof node === 'string') {
        take(node, /ci-deps\.mjs\s+install\s+["']?(apps\/[\w.-]+)/g);
        take(node, /(apps\/[\w.-]+)\/node_modules\/wrangler\//g);
      }
      if (!node || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        if (key === 'working-directory' || key === 'cache-dependency-path') take(value, /(apps\/[\w.-]+)/g);
        walk(value);
      }
    };
    walk(parseYaml(readFileSync(new URL(`../../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')));
    assert.ok(references.length > 0, `${name}: no app directory reference found`);
    const missing = [...new Set(references)].filter((directory) =>
      !existsSync(new URL(`../../../${directory}/package.json`, import.meta.url)));
    assert.deepEqual(missing, [], `${name}: app directories without a package.json in the checkout`);
  }
});

test('B7: the halt status issue carries the Whimwren title, and an issue still open under it is reused', async () => {
  assert.equal(STATUS_ISSUE_TITLE, 'Whimwren 生产自动发布已停用（whimwren-migrate-on-main）');
  assert.doesNotMatch(STATUS_ISSUE_TITLE, /clued/i);
  const directory = mkdtempSync(path.join(os.tmpdir(), 'release-halt-title-'));
  try {
    const env = { GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', GITHUB_RUN_ID: '30',
      GITHUB_SERVER_URL: 'https://github.example', GITHUB_REPOSITORY_OWNER: 'o', GITHUB_SHA: A, HALT_REASON: 'consecutive_rollbacks',
      GITHUB_STEP_SUMMARY: path.join(directory, 'summary') };
    const withIssues = (open, calls, bodies) => async (url, init = {}) => {
      if (url.includes('/issues?')) { calls.push(`${init.method} ${url.replace('https://api.example/repos/o/r', '')}`);
        return { ok: true, status: 200, json: async () => open, text: async () => JSON.stringify(open) }; }
      if (init.method === 'POST' && url.includes('/issues')) {
        bodies.push(JSON.parse(init.body));
        if (url.endsWith('/comments')) { calls.push(`POST ${url.replace('https://api.example/repos/o/r', '')}`);
          return { ok: true, status: 201, json: async () => ({ id: 1 }), text: async () => '{}' }; }
      }
      return fakeGitHub({ 30: rolledBackRun }, calls)(url, init);
    };
    {
      const calls = [], bodies = [];
      await haltRun({ env, fetchImpl: withIssues([{ number: 1802, title: STATUS_ISSUE_TITLE }], calls, bodies), readEdges: edges(A) });
      assert.ok(calls.includes('POST /issues/1802/comments'), calls.join('\n'));
      assert.ok(!calls.includes('POST /issues'), calls.join('\n'));
    }
    const calls = [], bodies = [];
    await haltRun({ env, fetchImpl: withIssues([], calls, bodies), readEdges: edges(A) });
    assert.ok(calls.includes('POST /issues'), calls.join('\n'));
    assert.equal(bodies.at(-1).title, STATUS_ISSUE_TITLE);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
