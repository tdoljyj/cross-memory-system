// Task 2027641b: a test directory that Windows still holds when the test ends must not turn a passed test red.
// The inner file runs the real tempRoot fixture and leaves a running copy of node.exe inside its directory, so the
// removal at the end of the test hits a real lock. The holder lives until the inner process closes its stdin pipe,
// that is, until the inner process exits; nothing here kills it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';
import { removeTestDirectory, waitForPidExit } from '../../../scripts/ci/test-temp-cleanup.mjs';
import { childEnv, skip } from './fleet-node-fixtures.mjs';
import { tempRoot } from './helpers.mjs';

const HELPERS = new URL('./helpers.mjs', import.meta.url).href;
const INNER = `
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { tempRoot } from ${JSON.stringify(HELPERS)};

test('body passes', async t => {
  const root = await tempRoot(t);
  const exe = path.join(root, 'fingerprint', 'node.exe');
  await fs.mkdir(path.dirname(exe));
  await fs.copyFile(process.execPath, exe);
  const child = spawn(exe, ['-e', "process.stdout.write('ready');process.stdin.on('end',()=>process.exit(0)).resume()"],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  await fs.writeFile(process.env.HOLDER_PID_FILE, String(child.pid));
  await once(child.stdout, 'data');
  if (process.env.BODY_FAILS) assert.fail('the real failure');
});
`;

async function runInner(t, env = {}) {
  const outer = await tempRoot(t, 'temp-cleanup-');
  const inner = path.join(outer, 'inner.test.mjs');
  const pidFile = path.join(outer, 'holder.pid');
  await fs.writeFile(inner, INNER);
  // no timeout: the entry limits the whole command
  const run = spawnSync(process.execPath, ['--test-force-exit', inner], { encoding: 'utf8', windowsHide: true,
    env: { ...childEnv(), TEMP: outer, TMP: outer, HOLDER_PID_FILE: pidFile, ...env } });
  // the holder ends by itself once the inner process is gone; the outer directory is removed only after that
  assert.equal(await waitForPidExit(Number(await fs.readFile(pidFile, 'utf8'))), true, 'the holder process is still running');
  return { status: run.status, stderr: run.stderr, output: `${run.stdout}\n${run.stderr}` };
}

test('a directory still held after a passed test leaves the test green and one warning line', { skip }, async t => {
  const { status, stderr, output } = await runInner(t);
  assert.equal(status, 0, output);
  assert.equal(stderr.split('\n').filter(line => line.includes('could not remove')).length, 1, output);
});

test('a held directory does not cover the failure of the test body', { skip }, async t => {
  const { status, output } = await runInner(t, { BODY_FAILS: '1' });
  assert.equal(status, 1, output);
  assert.match(output, /the real failure/);
});

test('a lock that is released between two attempts ends in a removed directory and no warning',
  { skip }, async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'temp-cleanup-released-'));
    t.after(() => removeTestDirectory(directory));
    const exe = path.join(directory, 'node.exe');
    await fs.copyFile(process.execPath, exe);
    const holder = spawn(exe, ['-e', "process.stdout.write('ready');process.stdin.on('end',()=>process.exit(0)).resume()"],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const exited = once(holder, 'exit');
    t.after(() => holder.stdin.end());
    await once(holder.stdout, 'data');
    const logs = [];
    const errors = [];
    const rm = async (target, options) => {
      try { await fs.rm(target, options); } catch (error) {
        errors.push(error.code);
        holder.stdin.end();
        await exited;
        throw error;
      }
    };
    assert.equal(await removeTestDirectory(directory, { rm, attempts: 2, attemptDelayMs: 0, maxRetries: 0, log: (m) => logs.push(m) }), true);
    assert.equal(errors.length, 1, 'the first attempt hit the real lock');
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
    assert.deepEqual(logs, []);
  });
