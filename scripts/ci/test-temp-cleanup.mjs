// Removing test directories (task 2027641b). On Windows a file can stay held for a short while after the process that
// used it has exited (an exe image, a scanner), so a bare recursive remove fails with EBUSY, EPERM or ENOTEMPTY and
// turns a test that passed into a red one. Tests remove directories only through this module (the guard in
// test-output-capture.test.mjs); product deletions are not test cleanup and do not use it.
//
// removeTestDirectory is for cleanup at the end of a test: it retries, and when the directory still cannot be removed it
// logs one line and returns false; it never throws. deleteInTest is for a deletion that is part of the scenario: the
// same retries, and the last error is thrown. Neither one kills a process.
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UNTIL_POLL_MS, until } from './test-clock-guard.mjs';

export const TEMP_CLEANUP_DEFAULTS = Object.freeze({
  attempts: 1, // outer attempts, each with fs.rm's own retries
  attemptDelayMs: 500,
  maxRetries: 3, // as Node's own test/common/tmpdir.js; fs.rm multiplies the retries by the depth of the tree
  retryDelay: 100,
  exitTimeoutMs: 15000,
  pollMs: 100,
});

// Test code reads no clock: a pause is a number of polls of until() (one real tick each), and a budget in milliseconds
// (exitTimeoutMs, attemptDelayMs) is counted in those ticks. `cancelled` ends the pause early.
const sleepFor = async (ms, cancelled) => {
  let left = Math.ceil(ms / UNTIL_POLL_MS);
  await until(() => (cancelled?.() ?? false) || (left -= 1) < 0, 'a pause');
};

const processAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
};

const defaultLog = (message) => { process.stderr.write(`test-temp-cleanup: ${message}\n`); };

export function cleanupOptions(overrides = {}) {
  return {
    ...TEMP_CLEANUP_DEFAULTS,
    rm: fs.rm,
    readdir: fs.readdir,
    realpath: fs.realpath,
    sleep: sleepFor,
    alive: processAlive,
    log: defaultLog,
    ...overrides,
  };
}

// The checkout's fixed test root: the database tests that must not use the
// temp directory keep their clusters under work/host-harness/ (and point TEMP
// into their own cluster directory while they run).
// B8-A3 transition: that tree may move to archive/work/host-harness/, so both
// locations are accepted, the archived one first when it exists.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const HOST_HARNESS_ROOTS = ['archive/work/host-harness', 'work/host-harness'].map((rel) => path.resolve(REPO_ROOT, rel));
export const HOST_HARNESS_ROOT = HOST_HARNESS_ROOTS.find((root) => existsSync(root)) ?? HOST_HARNESS_ROOTS[1];

// A removal is only ever pointed at something strictly inside the temp
// directory, the checkout's work/host-harness/, or the parent the caller names in `within`.
async function checkedDirectory(directory, o) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) return null;
  const target = path.resolve(directory);
  const roots = new Set([o.tmpdir ?? os.tmpdir(), ...(o.harnessRoot ? [o.harnessRoot] : HOST_HARNESS_ROOTS), ...(o.within ? [o.within] : [])]
    .map((root) => path.resolve(root)));
  for (const root of [...roots]) {
    try { roots.add(path.resolve(await o.realpath(root))); } catch { /* keep the unresolved root */ }
  }
  for (const root of roots) {
    const relative = path.relative(root, target);
    if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) return target;
  }
  return null;
}

// Resolves true once the process with this pid is gone (or there is no pid).
export async function waitForPidExit(pid, overrides = {}) {
  const o = cleanupOptions(overrides);
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  for (let polls = Math.ceil(o.exitTimeoutMs / o.pollMs); o.alive(pid); polls -= 1) {
    if (polls <= 0) return false;
    await o.sleep(o.pollMs);
  }
  return true;
}

const rmOptions = (o) => ({ recursive: true, force: true, maxRetries: o.maxRetries, retryDelay: o.retryDelay });

// The outer attempts; returns null once the target is gone, else the last error.
async function removeWithRetries(target, o) {
  let last = null;
  for (let attempt = 1; attempt <= o.attempts; attempt += 1) {
    try {
      await o.rm(target, rmOptions(o));
      return null;
    } catch (error) {
      last = error;
      if (attempt < o.attempts) await o.sleep(o.attemptDelayMs);
    }
  }
  return last;
}

async function removeWhatCan(directory, o) {
  let left = 0;
  let entries = [];
  try { entries = await o.readdir(directory); } catch { return { removed: false, left }; }
  for (const name of entries) {
    try { await o.rm(path.join(directory, name), rmOptions(o)); }
    catch { left += 1; }
  }
  try {
    await o.rm(directory, { recursive: true, force: true });
    return { removed: true, left: 0 };
  } catch {
    return { removed: false, left };
  }
}

// Cleanup at the end of a test. `children` are ChildProcess objects the test started that may still be on their way out:
// their exit is awaited first (the caller ends them; nothing is killed here).
export async function removeTestDirectory(directory, { children = [], ...overrides } = {}) {
  const o = cleanupOptions(overrides);
  const target = await checkedDirectory(directory, o);
  if (target === null) { o.log(`refusing to remove ${JSON.stringify(directory)}: not a directory inside the temp directory`); return false; }
  for (const child of children) {
    if (!child || (child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) continue;
    await waitForPidExit(child.pid, o);
  }
  const last = await removeWithRetries(target, o);
  if (last === null) return true;
  const { removed, left } = await removeWhatCan(target, o);
  if (removed) return true;
  o.log(`could not remove ${target} after ${o.attempts} attempts (${last?.code ?? last?.message}); ${left} entr${left === 1 ? 'y' : 'ies'} left`);
  return false;
}

// A deletion inside the body of a test, to build a scenario: the test relies on the directory being gone.
export async function deleteInTest(directory, overrides = {}) {
  const o = cleanupOptions(overrides);
  const target = await checkedDirectory(directory, o);
  if (target === null) throw new Error(`refusing to remove ${JSON.stringify(directory)}: not a directory inside the temp directory`);
  const last = await removeWithRetries(target, o);
  if (last !== null) throw last;
}
