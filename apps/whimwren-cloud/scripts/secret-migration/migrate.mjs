#!/usr/bin/env node
// Worker secret move (Task 489152fa B5a PR-B1). An agent never runs it against Cloudflare. The one-off bootstrap
// workflow (mode secrets-move) that ran it was deleted after PR-B merged (task 489152fa B5 cleanup); the script
// stays because its unit tests import it (tests/worker-secret-migration.test.mjs, tests/worker-config-migration.test.mjs).
// Values live only in this process: Cloudflare -> sealed box
// -> memory -> `wrangler secret put` on stdin. Nothing is printed except secret NAMES.
//
//   1. one-time key pair; the public key, an expiry (10 minutes) and a nonce are baked into a temporary export module
//   2. `wrangler versions upload` of that module under the OLD Worker's name: a NEW VERSION that is never deployed, so
//      production traffic stays on the running version; it answers only on its preview URL
//   3. POST to the preview URL: the module returns sealed boxes, never a plain value
//   4. open each box here and `wrangler secret put <new name> --name <new Worker>` with the value on stdin
// Revocation: the module answers 410 after its baked-in expiry, whether or not this job survives; the temporary export
// directory is removed by runMove's finally block (the key pair never leaves this process's memory).
// The upload itself never changes the old Worker's switches: `versions upload` does not touch the script-level
// subdomain or preview settings. runMove reads the subdomain state first, opens the preview window only for the
// export (POST previews_enabled before the upload) and closes it again as soon as the boxes are in this process's
// memory. The workflow's secrets-dry-run mode does not call this script with --dry-run; it only lists the names.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateRecipient, open } from './seal.mjs';
import { isMovableName, newSecretName } from './secret-names.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const EXPORT_LIFETIME_MS = 10 * 60 * 1000;
// wrangler's default MAX_ATTEMPTS (cli.js): the preview POST is retried on network errors, 404 and 5xx with a 1s and
// 2s backoff; a 410 (the baked-in expiry passed) is final.
export const EXPORT_MAX_ATTEMPTS = 3;
// The script-configuration API date wrangler pins for the subdomain endpoint (wrangler cli.js, subdomainDeploy).
const SCRIPT_API_DATE = '2025-08-01';

export function buildExportModule(template, { publicKey, notAfterMs, nonce }) {
  return template.replace('__RECIPIENT_PUBLIC_KEY__', publicKey).replace('__NOT_AFTER_MS__', String(notAfterMs)).replace('__NONCE__', nonce);
}

/**
 * Old name -> new name for every box. Names the Worker config carries as vars — under the old name or the new name —
 * are skipped (a text var is not a secret). Fails on an unmapped KOOYUMI_ name or two old names meeting at one new name.
 */
export function planPuts(boxNames, varNames = []) {
  const skip = new Set(varNames);
  const out = [];
  for (const oldName of boxNames) {
    if (!isMovableName(oldName)) continue;
    const next = newSecretName(oldName);
    if (next === null || skip.has(oldName) || skip.has(next)) continue;
    out.push({ oldName, newName: next });
  }
  const seen = new Set();
  for (const { newName } of out) {
    if (seen.has(newName)) throw new Error(`two old names map to ${newName}`);
    seen.add(newName);
  }
  return out;
}

/**
 * Put every sealed box under its new name. `secret put` trims a value's trailing whitespace, so every box is opened
 * first and one ragged value refuses the whole move before any put: the error lists names only.
 */
export async function moveSecrets({ newWorker, boxes, privateKey, varNames = [], put, dryRun = false }) {
  const plan = planPuts(Object.keys(boxes), varNames);
  const values = [];
  for (const { oldName, newName } of plan) values.push({ oldName, newName, value: await open(privateKey, boxes[oldName]) });
  const ragged = values.filter(({ value }) => value !== value.trimEnd());
  if (ragged.length) {
    throw new Error(`refusing to move: secret put trims trailing whitespace, so these names would change silently: ${ragged.map(({ oldName, newName }) => `${oldName} -> ${newName}`).join(', ')}`);
  }
  if (!dryRun) for (const { newName, value } of values) await put(newWorker, newName, value);
  return plan.map((p) => p.newName).sort();
}

/**
 * Read the names the new Worker carries (`wrangler secret list`, names only). Task 489152fa B5a PR-B1: the move is
 * only done when every mapped name is there; the failure names the missing names and nothing else.
 */
export async function verifyMoved({ newWorker, expected, list }) {
  const present = await list(newWorker);
  const missing = expected.filter((name) => !present.has(name));
  if (missing.length) throw new Error(`${newWorker} is missing moved secret names: ${missing.join(', ')}`);
}

/**
 * The error text of a failed wrangler call: the label, the exit status and the FULL stdout and stderr. Safe to show
 * and nothing to truncate: the upload form carries no secret value (secrets are inherited by type), `secret list`
 * prints names and types only, and the deploy token is never echoed. `secret put` keeps its name-only error.
 */
export function wranglerFailure(label, result) {
  return new Error(`${label} failed (exit ${result.status})\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
}

/** The main-flow put callback, with the value on stdin (never as the options argument) and no shell. */
export function putSecret({ worker, name, value, env, spawn }) {
  if (wrangler(['secret', 'put', name, '--name', worker], { input: value, env, spawn }).status !== 0) {
    throw new Error(`secret put failed for ${name}`);
  }
}

/**
 * The main-flow list callback: names only, never a value. wrangler 4.169.1's `secret list` defaults to --format
 * json, so ask for JSON explicitly and parse it; a failure carries the wrangler output, which holds names and types
 * only.
 */
export function listSecretNames({ worker, env, spawn }) {
  const read = wrangler(['secret', 'list', '--name', worker, '--format', 'json'], { env, spawn });
  if (read.status !== 0) throw wranglerFailure('secret list', read);
  let parsed;
  try {
    parsed = JSON.parse(read.stdout);
  } catch {
    throw wranglerFailure('secret list', read);
  }
  if (!Array.isArray(parsed)) throw wranglerFailure('secret list', read);
  return new Set(parsed.map((entry) => entry.name));
}

/**
 * POST the preview URL for the sealed boxes, bounded like wrangler's upload: retry network errors, 404 (the edge has
 * not routed to the new version yet) and 5xx up to EXPORT_MAX_ATTEMPTS times with a 1s and 2s backoff; a 410 (the
 * baked-in expiry passed) is final.
 */
export async function fetchExportBoxes({ url, nonce, fetchImpl = fetch, sleep }) {
  let lastFailure = '';
  for (let attempt = 1; attempt <= EXPORT_MAX_ATTEMPTS; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, { method: 'POST', headers: { 'x-export-nonce': nonce } });
    } catch (error) {
      lastFailure = `network error: ${error.message}`;
    }
    if (response && response.status === 410) throw new Error('the export module expired before the boxes were fetched (HTTP 410)');
    if (response && (response.status === 404 || response.status >= 500)) {
      lastFailure = `HTTP ${response.status}`;
    } else if (response) {
      if (!response.ok) throw new Error(`export failed: HTTP ${response.status}`);
      const { boxes } = await response.json();
      return boxes;
    }
    if (attempt < EXPORT_MAX_ATTEMPTS) await sleep(1000 * 2 ** (attempt - 1));
  }
  throw new Error(`the export preview POST failed after ${EXPORT_MAX_ATTEMPTS} attempts: ${lastFailure}`);
}

/** The var names of a wrangler config (comments stripped first); the skip list for planPuts. */
export function readVarNames(varsFile) {
  return Object.keys(JSON.parse(readFileSync(varsFile, 'utf8').replace(/^\s*\/\/.*$/gm, '')).vars ?? {});
}

// Task 489152fa B5a PR-B1 (b9f75f0e): no npx, no PATH lookup, no shell. The node binary is the one the workflow
// captured ($WHIMWREN_NODE_BIN, or the old $CLUED_NODE_BIN while callers still set it; this process otherwise); the CLI is the lockfile-pinned apps/clued-cloud cli.js, found
// the same way release-worker-versions.mjs finds it. The value stays on stdin.
const CLI = fileURLToPath(new URL('../../node_modules/wrangler/wrangler-dist/cli.js', import.meta.url));
export const wranglerCli = CLI;
export function wrangler(args, { input, env = process.env, spawn = spawnSync } = {}) {
  return spawn((env.WHIMWREN_NODE_BIN || env.CLUED_NODE_BIN) ?? process.execPath, [CLI, ...args], { input, encoding: 'utf8', windowsHide: true });
}

/**
 * The whole move, injectable for tests: spawn (wrangler), fetchImpl (the Cloudflare API and the preview URL), env,
 * log and sleep. Order: read the old Worker's subdomain state, open the preview window if it is closed, upload the
 * temporary version, fetch the sealed boxes, close the window again BEFORE any value is written, then put and read
 * back. The preview window is closed again even when the move fails (the finally block retries it once), and a
 * failed close is reported loudly: the old Worker may still answer on preview URLs.
 */
export async function runMove({ oldWorker, newWorker, varNames = [], dryRun = false, env = process.env, spawn = spawnSync, fetchImpl = fetch, log = console.log, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) throw new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must both be set');
  const workDir = mkdtempSync(path.join(env.RUNNER_TEMP ?? os.tmpdir(), 'secret-move-'));
  const subdomainUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${oldWorker}/subdomain`;
  const subdomain = async (method, body) => {
    const response = await fetchImpl(subdomainUrl, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Cloudflare-Workers-Script-Api-Date': SCRIPT_API_DATE },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!response.ok || json?.success === false) {
      const detail = Array.isArray(json?.errors) && json.errors.length ? json.errors.map((entry) => entry.message).join('; ') : text;
      throw new Error(`Cloudflare subdomain ${method} for ${oldWorker} failed (HTTP ${response.status}): ${detail}`);
    }
    return json?.result;
  };
  let before = null;
  let opened = false;
  let restored = false;
  let names = null;
  let mainError = null;
  const restoreErrors = [];
  const closePreviews = async () => {
    await subdomain('POST', { enabled: before.enabled, previews_enabled: false });
  };
  try {
    before = await subdomain('GET');
    if (!before.previews_enabled) {
      // `versions upload` never touches the script-level switches, and the export answers only on its preview URL,
      // so the window must be open before the upload; has_preview is decided by the server at upload time.
      await subdomain('POST', { enabled: before.enabled, previews_enabled: true });
      opened = true;
      log(`preview URLs temporarily enabled on ${oldWorker} for the export`);
    }
    const { publicKey, privateKey } = await generateRecipient();
    const nonce = randomBytes(24).toString('hex');
    const exportModule = buildExportModule(readFileSync(path.join(here, 'export-worker.mjs'), 'utf8'),
      { publicKey, notAfterMs: Date.now() + EXPORT_LIFETIME_MS, nonce });
    writeFileSync(path.join(workDir, 'seal.mjs'), readFileSync(path.join(here, 'seal.mjs')));
    // The export module asks secret-names.mjs which names move, so the list lives in exactly one place.
    writeFileSync(path.join(workDir, 'secret-names.mjs'), readFileSync(path.join(here, 'secret-names.mjs')));
    writeFileSync(path.join(workDir, 'export.mjs'), exportModule);
    // No workers_dev and no preview_urls: `versions upload` ignores them (the wrangler source drops every field the
    // config does not know); the switches above are what the upload actually needs.
    const config = path.join(workDir, 'wrangler.export.jsonc');
    writeFileSync(config, JSON.stringify({ name: oldWorker, main: './export.mjs', compatibility_date: '2026-08-23' }));
    const up = wrangler(['versions', 'upload', '--config', config, '--message', 'temporary secret export (Task 489152fa)'], { env, spawn });
    if (up.status !== 0) throw wranglerFailure('versions upload', up);
    const versionId = /Worker Version ID: (\S+)/.exec(`${up.stdout ?? ''}`)?.[1];
    // Evidence for the record: the old Worker now carries a version that is not the deployed one.
    if (versionId) log(`Worker Version ID: ${versionId}`);
    const url = /Version Preview URL: (https:\/\/\S+)/.exec(`${up.stdout ?? ''}\n${up.stderr ?? ''}`)?.[1];
    if (!url) throw new Error(`no preview URL in the upload output\n${up.stdout ?? ''}\n${up.stderr ?? ''}`);
    const boxes = await fetchExportBoxes({ url, nonce, fetchImpl, sleep });
    // The boxes are in this process's memory now: close the preview window again before writing any value — only
    // the window this run opened; a window that was already on is left as it was.
    if (opened) {
      await closePreviews();
      restored = true;
      log(`preview URLs closed again on ${oldWorker}`);
    }
    names = await moveSecrets({ newWorker, boxes, privateKey, varNames, dryRun, put: async (worker, name, value) => {
      putSecret({ worker, name, value, env, spawn });
    } });
    // Read the new Worker back by name (never a value): a gap stops the job with a non-zero exit.
    if (!dryRun) await verifyMoved({ newWorker, expected: names, list: async (worker) => listSecretNames({ worker, env, spawn }) });
    log(`${dryRun ? 'would move' : 'moved and read back'} ${names.length} secrets:\n${names.join('\n')}`);
  } catch (error) {
    mainError = error;
  } finally {
    if (opened && !restored) {
      try {
        await closePreviews();
        restored = true;
      } catch (error) {
        restoreErrors.push(error);
      }
    }
    rmSync(workDir, { recursive: true, force: true });
  }
  if (restoreErrors.length) {
    // Loud on purpose. HTTP status and Cloudflare messages only: never the token.
    const failure = new Error(`the preview window was NOT closed on ${oldWorker}: ${restoreErrors.map((error) => error.message).join('; ')} — treat this as a production event`);
    if (mainError) throw new Error(`${mainError.message}\n${failure.message}`);
    throw failure;
  }
  if (mainError) throw mainError;
  return names;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const [oldWorker, newWorker, varsFile] = args.filter((a) => a !== '--dry-run');
  if (!oldWorker || !newWorker) throw new Error('usage: migrate.mjs [--dry-run] <old worker> <new worker> [wrangler config whose var names are skipped — the text vars of the old or the new Worker]');
  const varNames = varsFile ? readVarNames(varsFile) : [];
  await runMove({ oldWorker, newWorker, varNames, dryRun });
}

if (import.meta.main) main().catch((error) => { console.error(String(error.message ?? error)); process.exit(1); });