// Automatic Worker rollback for the production release (PLAN 3a, Fable 1121 §6).
//
// record: before the grant and the first deploy, read the version each
//   production Worker serves (wrangler deployments status --json) and the
//   commit the public edge serves (main /healthz, Connect smoke). A Worker that
//   does not serve exactly one version at 100% stops the release before any
//   deploy. A release also stops unless the three wrangler production
//   configurations are byte for byte those of every commit the edge serves
//   (git diff): a version rollback undoes code, bindings and vars, not the
//   Worker's schedule, routes or queue wiring. deploy publishes such commits.
// rollback: after a failed deploy or post-deploy verification, roll back every
//   Worker whose served version is no longer the recorded one, last deployed
//   first, writing each Worker's result as soon as it is done. Then wait one
//   propagation window and read all three versions and both edge commits once:
//   only that reading decides "restored". The database is forward-only and is
//   never touched here. The run still fails: a rollback restores service, it
//   does not make the release a success.
// recover (Task 6794b63f): a release cut off after its first deploy (runner lost, force-cancelled) runs neither its
//   rollback step nor its rollback job. Its record left the runner as the artifact whimwren-cloud-worker-versions before
//   the grant. recover takes the newest such record of a main release run of this repository, judges that run from the
//   Actions API alone (needsRecovery), and when it is unsettled and production no longer serves the record, rolls back
//   to it as rollback does. It runs first in every deploy or release and in whimwren-cloud-release-recover.yml.
//   A record written under the predecessor Worker names (before the B5a rename) is judged the same way from its jobs:
//   settled, it recovers nothing; unsettled, it is refused (never rolled back automatically). rollback takes
//   current-name records only.
// decide: whether a completed release run (SOURCE_RUN_ID, SOURCE_RUN_ATTEMPT) needs recovering: needed=true|false.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import * as live from './currentness-live-build.mjs';
import { PUBLIC_ORIGIN } from '../../whimwren-connect/verify-production.mjs';
import { newSecretName } from './secret-migration/secret-names.mjs';
import { readWranglerConfig } from './projection-postflight.mjs';
import { predecessorOf, holdsAnything, describeHoldings, readPredecessor, restorePredecessor }
  from './worker-domain-cutover.mjs';

export const CONTRACT = 'whimwren.production-worker-versions.v1';
// The release before this rename left its record under the old contract; the next release still has to read that one.
const READABLE_CONTRACTS = [CONTRACT, 'clued.production-worker-versions.v1'];
/** Deploy order of whimwren-cloud-production-release.yml; rollback runs in reverse. */
export const WORKERS = Object.freeze([
  Object.freeze({ name: 'whimwren-storage-pdf' }),
  Object.freeze({ name: 'whimwren-cloud' }),
  Object.freeze({ name: 'whimwren-connect' }),
]);
/** The names those Workers served under before the B5a rename, in WORKERS order (worker-domain-cutover.mjs). */
export const PREDECESSOR_WORKERS = Object.freeze(WORKERS.map(({ name }) => predecessorOf(name)));
/** The Worker that serves the Connect smoke on the public edge: its current name or its predecessor's. */
const CONNECT_SERVICES = Object.freeze(['whimwren-connect', predecessorOf('whimwren-connect')]);
/**
 * The wrangler production configurations a release must leave byte for byte
 * unchanged, in WORKERS order. In the release path a configuration path only
 * reaches readWranglerConfig or gitSameFiles (tests/production-release-gate.test.mjs).
 */
export const WRANGLER_CONFIGS = Object.freeze(['apps/whimwren-cloud/wrangler.pdf-extractor.jsonc',
  'apps/whimwren-cloud/wrangler.production.jsonc', 'apps/whimwren-connect/wrangler.production.jsonc']);
/** Step names of whimwren-cloud-production-release.yml's release and rollback jobs; release-halt.mjs re-exports them. */
export const FIRST_DEPLOY_STEP = 'Deploy Whimwren PDF extractor Worker';
/** The first deploy step's name in runs from before the rename: a run read from history may carry either. */
export const PREDECESSOR_FIRST_DEPLOY_STEP = 'Deploy Clued PDF extractor Worker';
export const FIRST_DEPLOY_STEPS = Object.freeze([FIRST_DEPLOY_STEP, PREDECESSOR_FIRST_DEPLOY_STEP]);
export const HANDOFF_STEP = 'Hand the Worker rollback to the rollback job';
export const ROLLBACK_STEP = 'Roll back the Workers after a failed deploy or verification';
export const G6_STEP = 'Verify exact live commit and currentness transport';
export const RECOVER_STEP = 'Recover production from an unfinished earlier release';
/** The artifact the release job uploads its record as, before the grant (Task 6794b63f). */
export const RECORD_ARTIFACT = 'whimwren-cloud-worker-versions';
/** The name the record had before the rename; recover reads both, so a record an earlier run left still counts. */
export const PREDECESSOR_RECORD_ARTIFACT = 'clued-cloud-worker-versions';
export const RECORD_ARTIFACTS = Object.freeze([RECORD_ARTIFACT, PREDECESSOR_RECORD_ARTIFACT]);
/** The two entries a release runs under: dispatched directly, or called by whimwren-migrate-on-main on a main push. */
export const RELEASE_ENTRIES = Object.freeze({
  '.github/workflows/whimwren-cloud-production-release.yml': 'workflow_dispatch',
  '.github/workflows/whimwren-migrate-on-main.yml': 'push',
});
const CONNECT_SMOKE_URL = `${PUBLIC_ORIGIN}/connect/api/smoke`;
const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
/** The two public edges a record names and the final reading compares. */
const EDGE_NAMES = Object.freeze(['whimwren-cloud', 'whimwren-connect']);
/** The edge names a record written before the B5a rename carries (worker-domain-cutover.mjs). */
const PREDECESSOR_EDGE_NAMES = Object.freeze(EDGE_NAMES.map(predecessorOf));
const ATTEMPTS = 3;
const RETRY_MS = 5_000;
const COMMAND_TIMEOUT_MS = 30_000;
const EDGE_READ_TIMEOUT_MS = 20_000;
const APP = fileURLToPath(new URL('..', import.meta.url));
const REPOSITORY = path.resolve(APP, '../..');

// Worst cases, for the workflow's step timeouts (tests check them).
const READ_SERVED_WORST_MS = ATTEMPTS * COMMAND_TIMEOUT_MS + (ATTEMPTS - 1) * RETRY_MS;
const EDGE_READ_WORST_MS = ATTEMPTS * EDGE_READ_TIMEOUT_MS + (ATTEMPTS - 1) * RETRY_MS;
export const RECORD_WORST_CASE_MS = WORKERS.length * READ_SERVED_WORST_MS + EDGE_READ_WORST_MS;
/** Every Worker failing every attempt, the propagation window, then the final reading. */
export const rollbackWorstCaseMs = (windowMs) => WORKERS.length * (READ_SERVED_WORST_MS +
  ATTEMPTS * (COMMAND_TIMEOUT_MS + READ_SERVED_WORST_MS) + (ATTEMPTS - 1) * RETRY_MS) + windowMs +
  WORKERS.length * READ_SERVED_WORST_MS + EDGE_READ_TIMEOUT_MS;

/**
 * The window in which Cloudflare's edge reaches a new or restored version:
 * the one the release verification waits in (currentness-live-build.mjs,
 * Task df6dc467). Without it the edge cannot be confirmed.
 */
export function propagationWindowMs(source = live) {
  const ms = source.PROPAGATION_WINDOW_MS;
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error('currentness-live-build.mjs exports no PROPAGATION_WINDOW_MS (Task df6dc467)');
  }
  return ms;
}

export function npxWrangler(args, { spawn = spawnSync } = {}) {
  // Use the lockfile-installed CLI directly: no network installation on the
  // recovery path, and no Windows .cmd shim. Bound every invocation so one
  // stalled command cannot consume the job's entire recovery window.
  const cli = fileURLToPath(new URL('../node_modules/wrangler/wrangler-dist/cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: COMMAND_TIMEOUT_MS, windowsHide: true,
  });
  return { status: child.status ?? 1, stdout: child.stdout ?? '',
    stderr: [child.stderr, child.error?.message].filter(Boolean).join('\n') };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The single version a deployment serves at 100%, or null. */
export function servedVersion(stdout) {
  const text = String(stdout ?? '');
  let deployment;
  try { deployment = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { return null; }
  const versions = Array.isArray(deployment?.versions) ? deployment.versions : [];
  if (versions.length !== 1 || versions[0]?.percentage !== 100) return null;
  return VERSION_ID.test(versions[0]?.version_id ?? '') ? versions[0].version_id : null;
}

async function readServed(wrangler, name, wait) {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const result = await invoke(wrangler, ['deployments', 'status', '--name', name, '--json']);
    const version = result.status === 0 ? servedVersion(result.stdout) : null;
    if (version) return version;
    if (attempt < ATTEMPTS) await wait(RETRY_MS);
  }
  return null;
}

// A process launch failure is a failed command, not a reason to abandon the
// remaining Workers. Recording still fails closed when no version is readable.
async function invoke(wrangler, args) {
  try { return await wrangler(args); } catch (error) {
    return { status: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
  }
}

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(`${url}?probe=${Date.now()}`, { method: 'GET', redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(EDGE_READ_TIMEOUT_MS), headers: { accept: 'application/json' } });
  if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

/** The commit the public edge serves for each Worker with a public entry; an { error } where it is unreadable. */
export async function readEdgeCommits({ fetchImpl = globalThis.fetch } = {}) {
  const read = async (fn) => { try { return await fn(); } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; } };
  const [main, connect] = await Promise.all([
    read(async () => {
      const body = await getJson(fetchImpl, live.PRODUCTION_HEALTH_URL);
      if (body?.status !== 'ok' || !live.HEALTH_SERVICES.includes(body?.service) || !SHA.test(body?.source_commit ?? '')) {
        throw new Error('health endpoint names no trustworthy source commit');
      }
      return { source_commit: body.source_commit };
    }),
    read(async () => {
      const body = await getJson(fetchImpl, CONNECT_SMOKE_URL);
      // Before the cutover the edge is still served by the predecessor Worker (clued-connect): accept both names.
      if (!CONNECT_SERVICES.includes(body?.connect_service) || !SHA.test(body?.source_commit ?? '') ||
          typeof body?.revision !== 'string' || !body.revision) {
        throw new Error('Connect smoke names no trustworthy source commit and revision');
      }
      return { source_commit: body.source_commit, revision: body.revision };
    }),
  ]);
  return { 'whimwren-cloud': main, 'whimwren-connect': connect };
}

async function readEdgesWithRetry(readEdges, wait) {
  let edge;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try { edge = await readEdges(); } catch (error) {
      edge = Object.fromEntries(EDGE_NAMES.map((name) => [name, { error: error?.message ?? String(error) }]));
    }
    if (Object.values(edge).every((value) => SHA.test(value?.source_commit ?? ''))) return edge;
    if (attempt < ATTEMPTS) await wait(RETRY_MS);
  }
  return edge;
}

/** `git diff --quiet <commit> HEAD -- <files>`: true when identical, false when not; throws when git cannot tell. */
export function gitDiffQuiet(commit, files) {
  if (!SHA.test(commit ?? '')) throw new Error(`not a commit: ${commit}`);
  const run = spawnSync('git', ['diff', '--quiet', commit, 'HEAD', '--', ...files], { cwd: REPOSITORY, encoding: 'utf8' });
  if (run.error || (run.status !== 0 && run.status !== 1)) throw new Error(`git cannot compare with ${commit}`);
  return run.status === 0;
}

const CLOUDFLARE_API = (env) => String(env.CLOUDFLARE_API_BASE_URL || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');

// The names of the secrets a Worker has (never a value): GET /accounts/{account}/workers/scripts/{script}/secrets.
async function readSecretNames(fetchImpl, env, script) {
  const response = await fetchImpl(`${CLOUDFLARE_API(env)}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${script}/secrets`, {
    method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(EDGE_READ_TIMEOUT_MS),
    headers: { accept: 'application/json', authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` } });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.success === false || !Array.isArray(payload?.result)) throw new Error(`cannot list the secret names of ${script}: HTTP ${response.status}`);
  return payload.result.map((entry) => entry?.name).filter((name) => typeof name === 'string');
}

// B5a PR-B2: before the grant, every secret name of the predecessor maps to a name whimwren-cloud already has.
// A missing name stops the release before anything is deployed. The message carries names only, never a value.
export async function assertSecretsMoved({ fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const from = predecessorOf('whimwren-cloud');
  const to = 'whimwren-cloud';
  const had = await readSecretNames(fetchImpl, env, from);
  const has = new Set(await readSecretNames(fetchImpl, env, to));
  const missing = had.map((name) => newSecretName(name)).filter((name) => typeof name === 'string' && !has.has(name));
  if (missing.length) {
    throw new Error(`${to} lacks ${missing.length} mapped secret name(s) of ${from}: ${missing.join(', ')}; move the secrets before releasing; nothing was deployed`);
  }
  return { checked: had.length, mapped: had.filter((name) => newSecretName(name) !== null).length };
}

// Task 99015598: the predecessor's binding NAMES (never a value): GET .../workers/scripts/{script}/settings.
// No Cloudflare endpoint lists plain-text variables without also returning their value, so nothing but each binding's
// name and type is kept here: `text` is dropped before it can reach a log, a return value or an error message, and
// secret_text values are never returned by this endpoint at all.
async function readBindingNames(fetchImpl, env, script) {
  const response = await fetchImpl(`${CLOUDFLARE_API(env)}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/${script}/settings`, {
    method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(EDGE_READ_TIMEOUT_MS),
    headers: { accept: 'application/json', authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` } });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.success === false || !Array.isArray(payload?.result?.bindings)) {
    throw new Error(`cannot list the binding names of ${script}: HTTP ${response.status}`);
  }
  // Only text bindings are configuration names: a kv, queue, r2, service, ratelimit or assets binding is carried by
  // the wrangler configuration of whimwren-cloud itself and never by a secret or a plain-text var. secret_text names
  // are checked here too (assertSecretsMoved already covers them); plain_text is the class the secrets move skipped.
  return payload.result.bindings
    .map((binding) => ({ name: binding?.name, type: binding?.type }))
    .filter((binding) => typeof binding.name === 'string' && (binding.type === 'plain_text' || binding.type === 'secret_text'));
}

// The var names of the wrangler production config whimwren-cloud is about to deploy, through the one reader the
// release path may use for a configuration.
async function readProductionConfigVarNames() {
  // WRANGLER_CONFIGS holds repository-relative paths (git diff); the reader takes a file path.
  const config = await readWranglerConfig(path.resolve(REPOSITORY, WRANGLER_CONFIGS[1]));
  return Object.keys(config?.vars ?? {});
}

// Task 99015598: before the grant, every binding NAME of the predecessor that maps to a new name must already exist on
// whimwren-cloud, as one of its secrets or as a var of the configuration it is about to deploy. The names that were
// console plain-text vars of clued-cloud (WHIMWREN_DELEGATED_OAUTH_V12, WHIMWREN_OAUTH_ORIGIN) travelled with neither
// the secrets nor the config and were silently lost in the rename; this check stops that class before any deploy.
// Only "the predecessor has it and whimwren-cloud lacks it" fails: a name only whimwren-cloud has is never reported.
// The message carries names only, never a value.
// B8-I (489152fa): the clued.pixelgrav.com and kooyumi.pixelgrav.com issuer slots are retired, so their origin vars are
// deliberately gone from the configuration; a predecessor still holding CLUED_OAUTH_ORIGIN must not stop the release.
const RETIRED_CONFIG_NAMES = new Set(['WHIMWREN_OAUTH_ORIGIN', 'WHIMWREN_ALT_OAUTH_ORIGIN']);

export async function assertConfigMoved({ fetchImpl = globalThis.fetch, env = process.env, configVars } = {}) {
  const from = predecessorOf('whimwren-cloud');
  const to = 'whimwren-cloud';
  const had = await readBindingNames(fetchImpl, env, from);
  const has = new Set([...(await readSecretNames(fetchImpl, env, to)),
    ...(configVars ?? await readProductionConfigVarNames())]);
  const mapped = had.map((binding) => newSecretName(binding.name))
    .filter((name) => typeof name === 'string' && !RETIRED_CONFIG_NAMES.has(name));
  const missing = [...new Set(mapped.filter((name) => !has.has(name)))];
  if (missing.length) {
    throw new Error(`${to} lacks ${missing.length} mapped configuration name(s) of ${from}: ${missing.join(', ')}; nothing was deployed`);
  }
  return { checked: had.length, mapped: mapped.length };
}

export async function recordVersions({ wrangler = npxWrangler, wait = pause, env = process.env, mode,
  readEdges = readEdgeCommits, gitSameFiles = gitDiffQuiet, fetchImpl = globalThis.fetch,
  readPredecessorHoldings = readPredecessor, requirePredecessor = false } = {}) {
  if (mode !== 'deploy' && mode !== 'release') throw new Error(`record needs --mode deploy or release, not ${mode}`);
  const workers = [];
  for (const { name } of WORKERS) {
    const version_id = await readServed(wrangler, name, wait);
    if (!version_id) throw new Error(`${name} does not serve exactly one version at 100%; nothing was deployed`);
    workers.push({ name, version_id });
  }
  const edge = await readEdgesWithRetry(readEdges, wait);
  const unreadable = Object.entries(edge).filter(([, value]) => !SHA.test(value?.source_commit ?? ''));
  let config_identical = null;
  let configError;
  if (!unreadable.length) {
    try {
      config_identical = true;
      for (const commit of new Set(Object.values(edge).map((value) => value.source_commit))) {
        if (!(await gitSameFiles(commit, WRANGLER_CONFIGS))) config_identical = false;
      }
    } catch (error) {
      config_identical = null;
      configError = error?.message ?? String(error);
    }
  }
  if (mode === 'release') {
    if (unreadable.length) {
      throw new Error(`a release compares its wrangler configuration with the commit the edge serves, and ${unreadable.map(([name, value]) =>
        `${name} is unreadable (${value?.error ?? 'no commit'})`).join(', ')}; nothing was deployed`);
    }
    if (config_identical !== true) {
      throw new Error(`${configError ? `${configError}; ` : ''}the three wrangler production configurations are not byte for byte the ones the edge serves; a Worker rollback would not undo it; publish this commit with deploy mode; nothing was deployed`);
    }
  }
  // B5a PR-B2: what the predecessor Workers still hold, recorded so a rollback can put it back. A release that would
  // have to move domains, routes or cron is a deploy: a version rollback does not undo them. The Cloudflare API is
  // read only when its credentials are there; the record CLI (requirePredecessor) refuses to record without them, and
  // the workflow's credential step checks both before this step.
  const hasCredentials = Boolean(env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID);
  const predecessor = hasCredentials || requirePredecessor ? await readPredecessorHoldings({ fetchImpl, env }) : null;
  if (mode === 'release' && holdsAnything(predecessor)) {
    throw new Error(`the predecessor Workers still hold ${describeHoldings(predecessor)}; a Worker rollback would not undo the cutover; publish this commit with deploy mode; nothing was deployed`);
  }
  if (predecessor?.scripts?.[predecessorOf('whimwren-cloud')]?.present) await assertSecretsMoved({ fetchImpl, env });
  if (predecessor?.scripts?.[predecessorOf('whimwren-cloud')]?.present) await assertConfigMoved({ fetchImpl, env });
  return { contract: CONTRACT, mode, source_commit: env.GITHUB_SHA ?? null, recorded_at: new Date().toISOString(),
    run_id: env.GITHUB_RUN_ID ?? null, run_attempt: env.GITHUB_RUN_ATTEMPT ?? null, workers, edge, config_identical,
    predecessor };
}

const workerNames = (recorded) => (Array.isArray(recorded?.workers) ? recorded.workers.map((w) => w?.name).join() : null);
/** B5a PR-B2: a record written before the rename names the three Workers by their predecessor names. */
const isPredecessorRecord = (recorded) => workerNames(recorded) === PREDECESSOR_WORKERS.join();
/** The edge names a record carries: the ones of its Workers, so a predecessor record names the predecessor edges. */
const edgeNamesOf = (recorded) => (isPredecessorRecord(recorded) ? PREDECESSOR_EDGE_NAMES : EDGE_NAMES);

/** Whether a value is a record rollbackVersions can restore. */
function validRecord(recorded) {
  return READABLE_CONTRACTS.includes(recorded?.contract) &&
    (workerNames(recorded) === WORKERS.map((w) => w.name).join() || isPredecessorRecord(recorded)) &&
    !recorded.workers.some((w) => !VERSION_ID.test(w.version_id ?? '')) &&
    !!recorded.edge && typeof recorded.edge === 'object' &&
    // "restored" compares both public edges; a record without both cannot say it.
    !edgeNamesOf(recorded).some((name) => !recorded.edge[name] || typeof recorded.edge[name] !== 'object');
}

const edgeMatches = (recorded, served) => SHA.test(recorded?.source_commit ?? '') &&
  served?.source_commit === recorded.source_commit && (recorded.revision === undefined || served?.revision === recorded.revision);

export async function rollbackVersions({ recorded, wrangler = npxWrangler, wait = pause, env = process.env,
  readEdges = readEdgeCommits, windowMs, sleep = pause, onProgress = () => {}, message: given,
  fetchImpl = globalThis.fetch, restorePredecessorImpl = restorePredecessor }) {
  // Rollback restores the current names only; a predecessor-name record is refused here (recover refuses it too).
  if (!validRecord(recorded) || isPredecessorRecord(recorded)) {
    throw Object.assign(new Error('recorded Worker versions are not a valid record of this release'), { invalidRecord: true });
  }
  const message = given ?? `Automatic rollback: release ${env.GITHUB_SHA ?? '?'} failed (run ${env.GITHUB_RUN_ID ?? '?'})`;
  const base = { contract: 'whimwren.production-worker-rollback.v1', source_commit: env.GITHUB_SHA ?? null };
  const mismatches = [];
  // B5a PR-B2: the domains, the routes and the cron go back to the predecessor Workers before any version goes back:
  // the domain already sits on the new Worker, which a version rollback would turn into the 404 shell. A failure here
  // is kept as a mismatch and the versions still roll back.
  const predecessor = recorded.predecessor && holdsAnything(recorded.predecessor) ? recorded.predecessor : null;
  let restoredPredecessor = null;
  if (predecessor) {
    try {
      restoredPredecessor = await restorePredecessorImpl({ predecessor, fetchImpl, env });
    } catch (error) {
      restoredPredecessor = { ok: false, error: error instanceof Error ? error.message : String(error) };
      mismatches.push(`predecessor restore failed: ${restoredPredecessor.error}`);
    }
    onProgress({ ...base, ok: false, status: 'in_progress', predecessor: restoredPredecessor, workers: [] });
  }
  const workers = [];
  for (const { name, version_id } of [...recorded.workers].reverse()) {
    const before = await readServed(wrangler, name, wait);
    if (before === version_id) {
      workers.push({ name, recorded: version_id, at_failure: before, action: 'unchanged' });
    } else {
      let result; let after;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        result = await invoke(wrangler, ['rollback', version_id, '--name', name, '--message', message, '--yes']);
        // A timed-out response may still have changed production. Read back
        // before retrying, and use the served version as the success criterion.
        after = await readServed(wrangler, name, wait);
        if (after === version_id) break;
        if (attempt < ATTEMPTS) await wait(RETRY_MS);
      }
      workers.push({ name, recorded: version_id, at_failure: before, served_after: after,
        action: after === version_id ? 'rolled_back' : 'rollback_failed',
        ...(result.status === 0 ? {} : { error: (result.stderr || result.stdout || 'Wrangler failed').trim().split('\n').slice(-3).join(' ') }) });
    }
    // On disk at once: a step killed half way still shows what it did.
    onProgress({ ...base, ok: false, status: 'in_progress', workers: [...workers] });
  }
  // One reading, a whole propagation window after the last action: a late
  // deploy or an edge still moving shows up here, not as an early match.
  try {
    await sleep(windowMs ?? propagationWindowMs());
  } catch (error) {
    mismatches.push(`no propagation window: ${error?.message ?? error}`);
  }
  const versions = [];
  for (const { name, version_id } of recorded.workers) {
    const served = await readServed(wrangler, name, wait);
    versions.push({ name, recorded: version_id, served, matches: served === version_id });
    if (served !== version_id) mismatches.push(`${name} serves ${served ?? 'an unreadable version'}, recorded ${version_id}`);
  }
  let servedEdge;
  try { servedEdge = await readEdges(); } catch (error) { servedEdge = { error: error?.message ?? String(error) }; }
  const edge = EDGE_NAMES.map((name) => {
    const matches = edgeMatches(recorded.edge[name], servedEdge?.[name]);
    if (!matches) {
      mismatches.push(`edge ${name} serves ${servedEdge?.[name]?.source_commit ?? 'an unreadable commit'}, recorded ${recorded.edge[name]?.source_commit ?? 'unreadable'}`);
    }
    return { name, recorded: recorded.edge[name], served: servedEdge?.[name] ?? null, matches };
  });
  const status = mismatches.length ? 'not_restored' : 'restored';
  return { ...base, ok: status === 'restored', status, finished_at: new Date().toISOString(), workers,
    ...(restoredPredecessor ? { predecessor: restoredPredecessor } : {}), final_reading: { versions, edge }, mismatches };
}

// ---- recover and decide (Task 6794b63f) ----------------------------------------------------------------------------

const TOUCHED = new Set(['success', 'failure', 'cancelled']);
const isReleaseJob = (name) => name === 'release' || name === 'release / release';
const isRollbackJob = (name) => name === 'rollback' || name === 'release / rollback';

/**
 * Whether a release run's jobs (one attempt, from the Actions API) leave production unsettled: the first deploy was
 * reached (or the opening recovery did not succeed) and neither the release job succeeded, nor G6 reached its verdict,
 * nor the rollback job's rollback step succeeded. A step a kill interrupted keeps a null conclusion, like every step
 * after it: the first null step is taken as reached. "migrate / release" is a migration and never a release.
 */
export function needsRecovery(jobs) {
  const release = (jobs ?? []).find((job) => isReleaseJob(job?.name));
  if (!release || release.conclusion === 'skipped') return false;
  const steps = [...(release.steps ?? [])];
  if (steps.every((step) => Number.isInteger(step?.number))) steps.sort((a, b) => a.number - b.number);
  // The step a cut-off left without a conclusion is the first step that neither succeeded nor was skipped; a step
  // after one that was cancelled or failed never started, whatever conclusion (none) the API gives it.
  const cut = steps.find((step) => step?.conclusion !== 'success' && step?.conclusion !== 'skipped');
  const firstNull = cut?.conclusion == null ? cut : undefined;
  const reached = (name) => {
    const step = steps.find((entry) => entry?.name === name);
    return !!step && (TOUCHED.has(step.conclusion) || (step.conclusion == null && step === firstNull));
  };
  const conclusion = (name) => steps.find((entry) => entry?.name === name)?.conclusion ?? null;
  // A job with no step listed may still have been cut off on its runner before it reported one; a job that never got a
  // runner (cancelled in the queue, a startup failure: run 46972378866) ran nothing (REVIEW-6794b63f §3).
  const attempted = FIRST_DEPLOY_STEPS.some(reached) || (reached(RECOVER_STEP) && conclusion(RECOVER_STEP) !== 'success') ||
    (!steps.length && !!release.runner_name && (release.conclusion === 'failure' || release.conclusion === 'cancelled'));
  const rolledBack = (jobs ?? []).some((job) => isRollbackJob(job?.name) &&
    job.steps?.some((step) => step?.name === ROLLBACK_STEP && step.conclusion === 'success'));
  const settled = release.conclusion === 'success' || conclusion(G6_STEP) === 'success' || conclusion(G6_STEP) === 'failure' ||
    rolledBack;
  return attempted && !settled;
}

// A read GitHub fails on the way (a network error, a 5xx, a 429) is retried as GitHub's own client does: octokit's retry
// plugin three times, the n-th after n² seconds, and after Retry-After when GitHub gives one (its throttling plugin). Any
// other 4xx is GitHub's answer and is not retried (REVIEW-6794b63f §1).
export const API_RETRIES = 3;
const retryAfterMs = (response) => {
  const value = String(response?.headers?.get?.('retry-after') ?? '').trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
};
const unanswered = (response) => ({ failure: `HTTP ${response.status}`, transient: response.status === 429 || response.status >= 500,
  response });
async function readRetrying(at, wait, once) {
  for (let retry = 1; ; retry += 1) {
    let outcome;
    try { outcome = await once(); } catch (error) { outcome = { failure: error?.message ?? String(error), transient: true }; }
    if ('value' in outcome) return outcome.value;
    if (!outcome.transient || retry > API_RETRIES) throw new Error(`GET ${at}: ${outcome.failure}`);
    await wait(retryAfterMs(outcome.response) ?? retry ** 2 * 1000);
  }
}

function actionsApi(env, fetchImpl, wait = pause) {
  if (!env.GITHUB_REPOSITORY || !env.GH_TOKEN) throw new Error('GITHUB_REPOSITORY and GH_TOKEN are needed to read the Actions API');
  const base = `${env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`;
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GH_TOKEN}`, 'x-github-api-version': '2022-11-28' };
  const json = (at) => readRetrying(at, wait, async () => {
    const response = await fetchImpl(`${base}${at}`, { method: 'GET', headers });
    return response.ok ? { value: await response.json() } : unanswered(response);
  });
  // The artifact zip answers with a redirect to short-lived storage; the token stays with GitHub. A retry asks GitHub
  // again, for a fresh link.
  const download = (at) => readRetrying(at, wait, async () => {
    const response = await fetchImpl(`${base}${at}`, { method: 'GET', headers, redirect: 'manual' });
    let body = response;
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get?.('location');
      if (!location) return { failure: `HTTP ${response.status} without a location`, transient: false };
      body = await fetchImpl(location, { method: 'GET' });
    }
    return body.ok ? { value: Buffer.from(await body.arrayBuffer()) } : unanswered(body);
  });
  return { json, download };
}

/** The one file of a zip archive, by name; sizes from the central directory (the local header may defer them). */
export function unzipEntry(zip, name) {
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at -= 1) {
    if (zip.readUInt32LE(at) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) throw new Error('the artifact is not a zip archive');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('the artifact zip has a broken central directory');
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const entry = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    if (entry !== name) continue;
    if (packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw new Error('the artifact zip needs zip64');
    if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error('the artifact zip has a broken local header');
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + packed);
    const text = method === 0 ? data : method === 8 ? inflateRawSync(data) : null;
    if (!text) throw new Error(`the artifact zip uses compression method ${method}`);
    if (text.length !== size) throw new Error('the artifact zip entry has the wrong size');
    return text.toString('utf8');
  }
  throw new Error(`the artifact holds no ${name}`);
}

const entryPath = (run) => String(run?.path ?? '').replace(/@.*$/, '');
const fromRelease = (run, env) => RELEASE_ENTRIES[entryPath(run)] !== undefined &&
  (run.event === 'push' || run.event === 'workflow_dispatch') && run.head_branch === 'main' &&
  run.repository?.full_name === env.GITHUB_REPOSITORY && run.head_repository?.full_name === env.GITHUB_REPOSITORY;

/**
 * recover -> { status: 'none' | 'restored' | 'not_restored', reason, record?, rollback? }. Throws when the Actions API
 * cannot be read or the record is not a record of its run: nothing is touched then.
 */
export async function recover({ env = process.env, fetchImpl = globalThis.fetch, wrangler = npxWrangler, wait = pause,
  readEdges = readEdgeCommits, windowMs, sleep = pause, onProgress = () => {} } = {}) {
  const base = { contract: 'whimwren.production-worker-recover.v1', run_id: env.GITHUB_RUN_ID ?? null };
  const none = (reason, record = null) => ({ ...base, ok: true, status: 'none', reason, record });
  const api = actionsApi(env, fetchImpl, wait);
  const artifacts = [];
  for (const name of RECORD_ARTIFACTS) {
    const listing = await api.json(`/actions/artifacts?name=${name}&per_page=100`);
    artifacts.push(...(listing?.artifacts ?? []).filter((artifact) => artifact?.name === name));
  }
  const candidates = artifacts.filter((artifact) => !artifact.expired &&
    artifact.workflow_run?.head_branch === 'main' && Number.isSafeInteger(artifact.workflow_run?.id) &&
    artifact.workflow_run.repository_id === artifact.workflow_run.head_repository_id)
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')) || b.id - a.id);
  for (const artifact of candidates) {
    const runId = artifact.workflow_run.id;
    const run = await api.json(`/actions/runs/${runId}`);
    if (!fromRelease(run, env)) continue;
    if (run.status !== 'completed' && String(runId) !== String(env.GITHUB_RUN_ID)) {
      return none(`the newest record's run ${runId} is still ${run.status}; it settles itself`);
    }
    let record;
    try {
      record = JSON.parse(unzipEntry(await api.download(`/actions/artifacts/${artifact.id}/zip`), 'worker-versions.json'));
    } catch (error) {
      if (/^GET /.test(error?.message ?? '')) throw error;
      throw new Error(`the newest record (artifact ${artifact.id}) is unreadable: ${error?.message ?? error}`);
    }
    if (!validRecord(record) || record.run_id !== String(runId) || !/^[1-9]\d*$/.test(String(record.run_attempt ?? ''))) {
      throw new Error(`artifact ${artifact.id} is not a Worker record of run ${runId}`);
    }
    // B5a PR-B2: a record that names the Workers by their predecessor names was written before the rename. It is
    // judged from its jobs like any record: a run still going (only this run) fails closed; a settled run recovers
    // nothing (no artifact has to be deleted); an unsettled one is refused and never rolled back automatically.
    if (isPredecessorRecord(record) && run.status !== 'completed') {
      throw new Error(`artifact ${artifact.id} is a predecessor-name Worker record of run ${runId}, which is still ${run.status}`);
    }
    const { jobs = [] } = await api.json(`/actions/runs/${runId}/attempts/${record.run_attempt}/jobs?per_page=100`);
    if (!needsRecovery(jobs)) {
      return none(isPredecessorRecord(record)
        ? `run ${runId} attempt ${record.run_attempt} settled production itself (predecessor-name record, artifact ${artifact.id})`
        : `run ${runId} attempt ${record.run_attempt} settled production itself`, record);
    }
    if (isPredecessorRecord(record)) {
      throw new Error(`artifact ${artifact.id} is a predecessor-name Worker record of run ${runId}, which did not settle production; it is not rolled back automatically`);
    }
    // Unsettled. One reading: production may already serve the record (its rollback ran, or a recovery before this).
    const served = [];
    for (const { name } of record.workers) served.push(await readServed(wrangler, name, wait));
    let edge;
    try { edge = await readEdges(); } catch { edge = {}; }
    if (record.workers.every((w, index) => served[index] === w.version_id) &&
        EDGE_NAMES.every((name) => edgeMatches(record.edge[name], edge?.[name]))) {
      return none(`run ${runId} did not settle, and production serves the record`, record);
    }
    const rollback = await rollbackVersions({ recorded: record, wrangler, wait, env, readEdges, windowMs, sleep, fetchImpl,
      message: `Automatic recovery: release run ${runId} (${record.source_commit ?? '?'}) did not finish (run ${env.GITHUB_RUN_ID ?? '?'})`,
      onProgress: (partial) => onProgress({ ...base, ok: false, status: 'in_progress', record, rollback: partial }) });
    return { ...base, ok: rollback.ok, status: rollback.status, reason: `run ${runId} did not settle`, record, rollback };
  }
  return none('no record of a main release run');
}

/** decide: needed=true|false to GITHUB_OUTPUT for the completed run SOURCE_RUN_ID, attempt SOURCE_RUN_ATTEMPT. */
export async function decide({ env = process.env, fetchImpl = globalThis.fetch, wait = pause } = {}) {
  if (!/^[1-9]\d*$/.test(env.SOURCE_RUN_ID ?? '') || !/^[1-9]\d*$/.test(env.SOURCE_RUN_ATTEMPT ?? '')) {
    throw new Error('decide needs SOURCE_RUN_ID and SOURCE_RUN_ATTEMPT');
  }
  const { jobs = [] } = await actionsApi(env, fetchImpl, wait)
    .json(`/actions/runs/${env.SOURCE_RUN_ID}/attempts/${env.SOURCE_RUN_ATTEMPT}/jobs?per_page=100`);
  const needed = needsRecovery(jobs);
  console.log(`run ${env.SOURCE_RUN_ID} attempt ${env.SOURCE_RUN_ATTEMPT}: ${needed ? 'unsettled after its first deploy; recover' : 'settled'}`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `needed=${needed}\n`);
  return needed;
}

export function renderRollbackSummary(result) {
  const lines = ['## Automatic Worker rollback', '',
    'The release failed after the Workers were recorded. The database is forward-only and was not rolled back.', '',
    '| Worker | Recorded version | Served at failure | Result |', '| --- | --- | --- | --- |'];
  for (const w of result.workers) {
    lines.push(`| \`${w.name}\` | \`${w.recorded}\` | \`${w.at_failure ?? 'unreadable'}\` | ${w.action}${w.error ? `: ${w.error.replace(/\|/g, '/')}` : ''} |`);
  }
  const commit = (value) => (value?.source_commit ? `\`${value.source_commit.slice(0, 12)}\`${value.revision ? ` ${value.revision}` : ''}` : `unreadable${value?.error ? `: ${String(value.error).replace(/\|/g, '/')}` : ''}`);
  lines.push('', 'Final reading, one propagation window after the rollback:', '',
    '| Item | Recorded | Served | Matches |', '| --- | --- | --- | --- |');
  for (const v of result.final_reading?.versions ?? []) lines.push(`| \`${v.name}\` version | \`${v.recorded}\` | \`${v.served ?? 'unreadable'}\` | ${v.matches ? 'yes' : 'no'} |`);
  for (const e of result.final_reading?.edge ?? []) lines.push(`| \`${e.name}\` edge | ${commit(e.recorded)} | ${commit(e.served)} | ${e.matches ? 'yes' : 'no'} |`);
  lines.push('', result.status === 'restored'
    ? 'Production serves the recorded versions again, and the edge serves the recorded commits.'
    : `**Not restored: ${result.mismatches.join('; ').replace(/\|/g, '/')}. Check production before releasing again.**`,
  '', 'Worker settings changed by hand outside the repository are not restored by a rollback: the release applied the repository\'s configuration.', '');
  return lines.join('\n');
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

// Recover's expected-failure annotations belong to the Actions log alone. Tests
// and local callers inject an env without GITHUB_ACTIONS; emitting them there
// turns expected failures into annotations on the surrounding CI job. Rollback
// annotations stay unconditional: callers and tests rely on seeing them.
function recoverAnnotation(env, line) {
  if (env.GITHUB_ACTIONS === 'true') console.error(line);
}

// Write to a temporary file and rename it over the old one: a kill during the
// write leaves the previous complete file in place.
function writeJson(file, value, fileSystem = fs) {
  fileSystem.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fileSystem.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fileSystem.renameSync(temporary, file);
}

export async function main(argv = process.argv.slice(2), { wrangler, wait, env = process.env, readEdges, gitSameFiles, windowMs, sleep,
  fileSystem = fs, fetchImpl } = {}) {
  const [command] = argv;
  const out = option(argv, '--out');
  const mode = option(argv, '--mode');
  if (command === 'decide') {
    await decide({ env, fetchImpl, wait });
    return 0;
  }
  if (command === 'recover' && out) {
    let result;
    try {
      result = await recover({ env, fetchImpl, wrangler, wait, readEdges, windowMs, sleep,
        onProgress: (partial) => writeJson(out, partial, fileSystem) });
    } catch (error) {
      // Nothing was touched: the Actions API or the record could not be read. Production state is not known.
      const message = error?.message ?? String(error);
      writeJson(out, { contract: 'whimwren.production-worker-recover.v1', run_id: env.GITHUB_RUN_ID ?? null, ok: false,
        status: 'unknown', reason: message }, fileSystem);
      const line = `## Recovery of an unfinished release\n\n**Not judged: ${message}. Nothing was rolled back; check production before releasing again.**\n`;
      console.log(line);
      if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, line);
      recoverAnnotation(env, `::error title=Release recovery not judged::${message}`);
      return 1;
    }
    writeJson(out, result, fileSystem);
    if (result.status === 'none') {
      console.log(`Recovery: nothing to do; ${result.reason}.`);
      return 0;
    }
    const summary = `## Recovery of an unfinished release\n\n${result.reason}; rolled back to the record of run ${result.record.run_id}.\n\n${
      renderRollbackSummary(result.rollback)}`;
    console.log(summary);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
    if (!result.ok) recoverAnnotation(env, `::error title=Release not recovered::not restored: ${result.rollback.mismatches.join('; ')}`);
    return result.ok ? 0 : 1;
  }
  if (command === 'record' && out && (mode === 'deploy' || mode === 'release')) {
    const recorded = await recordVersions({ wrangler, wait, env, mode, readEdges, gitSameFiles, fetchImpl,
      requirePredecessor: true });
    writeJson(out, recorded, fileSystem);
    console.log(recorded.workers.map((w) => `${w.name} serves ${w.version_id}`).join('\n'));
    for (const [name, value] of Object.entries(recorded.edge)) console.log(`edge ${name}: ${value.source_commit ?? `unreadable (${value.error})`}`);
    if (recorded.config_identical === false) {
      console.error('::warning::the wrangler production configuration differs from the commit the edge serves; a rollback of this run would not undo that part');
    }
    return 0;
  }
  const from = option(argv, '--from');
  if (command === 'rollback' && from && out) {
    let result;
    try {
      let recorded;
      try {
        recorded = JSON.parse(fs.readFileSync(from, 'utf8'));
      } catch (error) {
        throw Object.assign(new Error(`recorded Worker versions are not a valid record of this release: ${error?.message ?? error}`),
          { invalidRecord: true });
      }
      result = await rollbackVersions({ recorded, wrangler, wait, env, readEdges, windowMs, sleep, fetchImpl,
        onProgress: (partial) => writeJson(out, partial, fileSystem) });
    } catch (error) {
      if (!error?.invalidRecord) throw error;
      // Nothing was rolled back, and nothing can be shown restored: say so on disk.
      const refused = { contract: 'whimwren.production-worker-rollback.v1', source_commit: env.GITHUB_SHA ?? null, ok: false,
        status: 'not_restored', reason: error.message, finished_at: new Date().toISOString(), workers: [], mismatches: [error.message] };
      writeJson(out, refused, fileSystem);
      const line = `## Automatic Worker rollback\n\n**Not restored: ${error.message}. Nothing was rolled back; check production before releasing again.**\n`;
      console.log(line);
      if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, line);
      console.error(`::error title=Release not rolled back::not restored: ${error.message}`);
      return 1;
    }
    writeJson(out, result, fileSystem);
    const summary = renderRollbackSummary(result);
    console.log(summary);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
    const rolledBack = result.workers.filter((w) => w.action === 'rolled_back').map((w) => w.name);
    console.error(`::error title=Release rolled back::${rolledBack.length ? `Rolled back ${rolledBack.join(', ')}` : 'No Worker had changed'}${
      result.status === 'restored' ? '' : `; not restored: ${result.mismatches.join('; ')}`}`);
    return result.ok ? 0 : 1;
  }
  console.error('usage: release-worker-versions.mjs record --mode deploy|release --out FILE | rollback --from FILE --out FILE | recover --out FILE | decide');
  return 2;
}

if (import.meta.main) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
