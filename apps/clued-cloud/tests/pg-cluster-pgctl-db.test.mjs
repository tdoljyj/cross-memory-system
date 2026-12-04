// On Windows the fixture starts and stops the postmaster through pg_ctl (task 976a131c PR-1,
// PLAN-replay-contract-placement-20261204 §3). PostgreSQL refuses to start with administrative permissions, and a
// GitHub-hosted Windows runner is elevated; pg_ctl starts the server under a restricted token there and as it is
// elsewhere, so one code path serves the node and the hosted machine. The instance therefore holds no postgres.exe
// child of its own: pg_ctl reports the server running, and after stop() the data directory has no postmaster.pid (a
// clean shutdown, not a killed process).
// It runs in the Windows suite fleet-contract (the one that runs the fixture on Windows); pg-cluster-source.test.mjs
// stays a unit test that never loads the fixture.
import assert from 'node:assert/strict';
import { ChildProcess, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeTestDirectory, startCluster } from './cluster-cleanup.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';

test('win32: newCluster runs the postmaster through pg_ctl, holds no postgres.exe child, stops it cleanly',
  { skip: process.platform !== 'win32' && 'pg_ctl is the Windows start path only' }, async (t) => {
    const { pg_ctl: pgCtl } = await import('@embedded-postgres/windows-x64');
    const root = mkdtempSync(path.join(os.tmpdir(), 'clued-pg-ctl-'));
    const directory = path.join(root, 'db');
    const server = newCluster({ databaseDir: directory, user: 'postgres', password: randomBytes(16).toString('hex'), persistent: true,
      onLog() {}, onError() {} });
    t.after(async () => {
      await server.stop().catch(() => {});
      await removeTestDirectory(root);
    });
    await startCluster(server);

    const status = spawnSync(pgCtl, ['status', '-D', directory], { encoding: 'utf8' });
    assert.equal(status.status, 0, `${status.stdout}${status.stderr}`);
    assert.match(status.stdout, /server is running/);
    assert.ok(!(server.process instanceof ChildProcess), `the instance holds a child of its own: ${server.process?.spawnfile}`);
    const client = server.getPgClient('postgres', '127.0.0.1');
    await client.connect();
    try {
      assert.deepEqual((await client.query('select 1 as one')).rows, [{ one: 1 }]);
      // The server got the fixture's settings through pg_ctl -o: the ephemeral ones and the loopback-only listener.
      const setting = async (name) => (await client.query(`show ${name}`)).rows[0][name];
      assert.equal(await setting('fsync'), 'off');
      assert.equal(await setting('io_method'), 'sync');
      assert.equal(await setting('listen_addresses'), '127.0.0.1');
    } finally {
      await client.end();
    }

    await server.stop();
    assert.equal(server.process, undefined);
    assert.equal(existsSync(path.join(directory, 'postmaster.pid')), false, 'a clean shutdown removes postmaster.pid');
    const stopped = spawnSync(pgCtl, ['status', '-D', directory], { encoding: 'utf8' });
    assert.equal(stopped.status, 3, `${stopped.stdout}${stopped.stderr}`);
  });

// A test that ends its own postmaster through the instance's process (the library exposed its child; on Windows the handle
// signals through pg_ctl kill) sees it exit, and the data directory is left without postmaster.pid.
test('win32: the postmaster handle ends the postmaster on kill() and reports its exit',
  { skip: process.platform !== 'win32' && 'pg_ctl is the Windows start path only' }, async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'clued-pg-ctl-'));
    const directory = path.join(root, 'db');
    const server = newCluster({ databaseDir: directory, user: 'postgres', password: randomBytes(16).toString('hex'), persistent: true,
      onLog() {}, onError() {} });
    t.after(async () => {
      await server.stop().catch(() => {});
      await removeTestDirectory(root);
    });
    await startCluster(server);
    const postmaster = server.process;
    const exited = once(postmaster, 'exit');
    assert.equal(postmaster.kill('SIGTERM'), true);
    await exited;
    assert.equal(postmaster.exitCode, 0);
    assert.equal(existsSync(path.join(directory, 'postmaster.pid')), false);
    server.process = undefined;
  });
