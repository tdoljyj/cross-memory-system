#!/usr/bin/env node
// Worker secret move (Task 489152fa B5a PR-B1). An agent never runs it against Cloudflare; the one-off bootstrap
// workflow (.github/workflows/whimwren-cloud-bootstrap.yml, mode secrets-move) runs it on a GitHub-hosted runner.
// Values live only in this process: Cloudflare -> sealed box
// -> memory -> `wrangler secret put` on stdin. Nothing is printed except secret NAMES.
//
//   1. one-time key pair; the public key, an expiry (10 minutes) and a nonce are baked into a temporary export module
//   2. `wrangler versions upload` of that module under the OLD Worker's name: a NEW VERSION that is never deployed, so
//      production traffic stays on the running version; it answers only on its preview URL
//   3. POST to the preview URL: the module returns sealed boxes, never a plain value
//   4. open each box here and `wrangler secret put <new name> --name <new Worker>` with the value on stdin
// Revocation: the module answers 410 after its baked-in expiry, whether or not this job survives; the temporary export
// directory is removed by main()'s finally block (the key pair never leaves this process's memory).
// Unverified against Cloudflare (待查: a version uploaded without deploying keeps the old Worker's secrets and has a
// reachable preview URL). The workflow's dry-run input answers it before any value moves: with --dry-run the boxes are
// fetched and counted, nothing is put.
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

export async function moveSecrets({ newWorker, boxes, privateKey, varNames = [], put, dryRun = false }) {
  const plan = planPuts(Object.keys(boxes), varNames);
  if (!dryRun) for (const { oldName, newName } of plan) await put(newWorker, newName, await open(privateKey, boxes[oldName]));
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

/** `secret list` prints a table; keep the first column, drop its header and any blank line. */
export function listedNames(stdout) {
  return new Set(String(stdout ?? '').split(/\r?\n/).map((line) => line.trim().split(/\s+/)[0]).filter((n) => n && n !== 'NAME'));
}

/** The main-flow put callback, with the value on stdin (never as the options argument) and no shell. */
export function putSecret({ worker, name, value, env, spawn }) {
  if (wrangler(['secret', 'put', name, '--name', worker], { input: value, env, spawn }).status !== 0) {
    throw new Error(`secret put failed for ${name}`);
  }
}

/** The main-flow list callback: names only, never a value. */
export function listSecretNames({ worker, env, spawn }) {
  const read = wrangler(['secret', 'list', '--name', worker], { env, spawn });
  if (read.status !== 0) throw new Error(`secret list failed for ${worker}`);
  return listedNames(read.stdout);
}

/** The var names of a wrangler config (comments stripped first); the skip list for planPuts. */
export function readVarNames(varsFile) {
  return Object.keys(JSON.parse(readFileSync(varsFile, 'utf8').replace(/^\s*\/\/.*$/gm, '')).vars ?? {});
}

// Task 489152fa B5a PR-B1 (b9f75f0e): no npx, no PATH lookup, no shell. The node binary is the one the workflow
// captured ($CLUED_NODE_BIN, this process otherwise); the CLI is the lockfile-pinned apps/clued-cloud cli.js, found
// the same way release-worker-versions.mjs finds it. The value stays on stdin.
const CLI = fileURLToPath(new URL('../../node_modules/wrangler/wrangler-dist/cli.js', import.meta.url));
export const wranglerCli = CLI;
export function wrangler(args, { input, env = process.env, spawn = spawnSync } = {}) {
  return spawn(env.CLUED_NODE_BIN ?? process.execPath, [CLI, ...args], { input, encoding: 'utf8', windowsHide: true });
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const [oldWorker, newWorker, varsFile] = args.filter((a) => a !== '--dry-run');
  if (!oldWorker || !newWorker) throw new Error('usage: migrate.mjs [--dry-run] <old worker> <new worker> [wrangler config whose var names are skipped — the text vars of the old or the new Worker]');
  const varNames = varsFile ? readVarNames(varsFile) : [];
  const workDir = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'secret-move-'));
  try {
    const { publicKey, privateKey } = await generateRecipient();
    const nonce = randomBytes(24).toString('hex');
    const exportModule = buildExportModule(readFileSync(path.join(here, 'export-worker.mjs'), 'utf8'),
      { publicKey, notAfterMs: Date.now() + EXPORT_LIFETIME_MS, nonce });
    writeFileSync(path.join(workDir, 'seal.mjs'), readFileSync(path.join(here, 'seal.mjs')));
    // The export module asks secret-names.mjs which names move, so the list lives in exactly one place.
    writeFileSync(path.join(workDir, 'secret-names.mjs'), readFileSync(path.join(here, 'secret-names.mjs')));
    writeFileSync(path.join(workDir, 'export.mjs'), exportModule);
    const config = path.join(workDir, 'wrangler.export.jsonc');
    writeFileSync(config, JSON.stringify({ name: oldWorker, main: './export.mjs', compatibility_date: '2026-08-23', workers_dev: true, preview_urls: true }));
    const up = wrangler(['versions', 'upload', '--config', config, '--message', 'temporary secret export (Task 489152fa)']);
    if (up.status !== 0) throw new Error('versions upload failed');
    const url = /https:\/\/[^\s]*workers\.dev/.exec(`${up.stdout}\n${up.stderr}`)?.[0];
    if (!url) throw new Error('no preview URL in the upload output');
    const response = await fetch(url, { method: 'POST', headers: { 'x-export-nonce': nonce } });
    if (!response.ok) throw new Error(`export failed: HTTP ${response.status}`);
    const { boxes } = await response.json();
    const names = await moveSecrets({ newWorker, boxes, privateKey, varNames, dryRun, put: async (worker, name, value) => {
      putSecret({ worker, name, value });
    } });
    // Read the new Worker back by name (never a value): a gap stops the job with a non-zero exit.
    if (!dryRun) await verifyMoved({ newWorker, expected: names, list: async (worker) => listSecretNames({ worker }) });
    console.log(`${dryRun ? 'would move' : 'moved and read back'} ${names.length} secrets:\n${names.join('\n')}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) main().catch((error) => { console.error(String(error.message ?? error)); process.exit(1); });