// On Windows the fixture starts and stops the postmaster through pg_ctl (task 976a131c PR-1,
// PLAN-replay-contract-placement-20261204 §3). PostgreSQL refuses to start with administrative permissions, and a
// GitHub-hosted Windows runner is elevated; pg_ctl starts the server under a restricted token there and as it is
// elsewhere, so one code path serves the node and the hosted machine. The instance therefore holds no postgres.exe
// child of its own: pg_ctl reports the server running, and after stop() the data directory has no postmaster.pid (a
// clean shutdown, not a killed process).
// It runs in the Windows suite fleet-contract (the one that runs the fixture on Windows); pg-cluster-source.test.mjs
// stays a unit test that never loads the fixture.
import assert from 'node:assert/strict';
import { ChildProcess, execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EPHEMERAL_INITDB_FLAGS, removeTestDirectory, startCluster } from './cluster-cleanup.mjs';
import { newCluster } from './pg-cluster-fixture.mjs';

test('win32: newCluster runs the postmaster through pg_ctl, holds no postgres.exe child, stops it cleanly',
  { skip: process.platform !== 'win32' && 'pg_ctl is the Windows start path only' }, async (t) => {
    const { pg_ctl: pgCtl } = await import('@embedded-postgres/windows-x64');
    const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-pg-ctl-'));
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

// The data directory exists before initdb and its user cannot change its attributes there (task 976a131c,
// PLAN-1517-windows-initdb-20261204): on the hosted runner the elevated node makes it under D:\a\_temp and initdb, which
// runs itself again under a restricted token, failed with `could not change permissions of directory`. Here the directory
// gives its owner read and execute only (the owner can still change its ACL), the same refusal without elevation; the
// fixture grants the token's user full control before initdb, so the cluster starts.
test('win32: newCluster initialises a data directory its user may not yet change',
  { skip: process.platform !== 'win32' && 'the data directory grant is the Windows initdb path only' }, async (t) => {
    const { pg_ctl: pgCtl } = await import('@embedded-postgres/windows-x64');
    // Windows' own tools by full path: a PATH with Git's usr/bin first finds its coreutils whoami.
    const system32 = path.join(process.env.SystemRoot, 'System32');
    const icacls = path.join(system32, 'icacls.exe');
    const sid = /"(S-1-[0-9-]+)"\s*$/.exec(execFileSync(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))?.[1];
    assert.ok(sid, 'whoami names the user SID');
    const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-pg-ctl-'));
    const directory = path.join(root, 'db');
    mkdirSync(directory);
    execFileSync(icacls, [directory, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)RX`], { encoding: 'utf8' });
    const server = newCluster({ databaseDir: directory, user: 'postgres', password: randomBytes(16).toString('hex'), persistent: true,
      onLog() {}, onError() {} });
    t.after(async () => {
      await server.stop().catch(() => {});
      execFileSync(icacls, [directory, '/grant', `*${sid}:(OI)(CI)F`, '/t', '/q'], { encoding: 'utf8' });
      await removeTestDirectory(root);
    });
    await startCluster(server);
    const status = spawnSync(pgCtl, ['status', '-D', directory], { encoding: 'utf8' });
    assert.equal(status.status, 0, `${status.stdout}${status.stderr}`);
    assert.match(status.stdout, /server is running/);
  });

// The cluster holds the text the migrations hold (task 976a131c, 2026-12-05). initdb takes the encoding and locale from the
// machine unless told: the hosted Windows runner's system locale English_United States.1252 gave a WIN1252 database, and the
// first migration with Chinese in it (202608230002_mandatory_continuity.sql) stopped with `byte sequence 0xe6 0x97 0xa5 has no
// equivalent in encoding "WIN1252"`; a zh-CN machine falls back to UTF8 and never saw it. The fixture's clusters are UTF8 in the
// C locale on every machine, and still UTF8 when initdb runs under the hosted runner's locale.
async function startedClient(t, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-pg-encoding-'));
  const server = newCluster({ databaseDir: path.join(root, 'db'), user: 'postgres', password: randomBytes(16).toString('hex'),
    persistent: true, onLog() {}, onError() {}, ...options });
  let client;
  t.after(async () => {
    await client?.end().catch(() => {});
    await server.stop().catch(() => {});
    await removeTestDirectory(root);
  });
  await startCluster(server);
  client = server.getPgClient('postgres', '127.0.0.1');
  await client.connect();
  return client;
}

const DATABASE_LOCALE = `select current_setting('server_encoding') as encoding, datcollate, datctype
  from pg_database where datname = current_database()`;

test('newCluster makes a UTF8 database in the C locale, which holds Chinese text', async (t) => {
  const client = await startedClient(t);
  assert.deepEqual((await client.query(DATABASE_LOCALE)).rows, [{ encoding: 'UTF8', datcollate: 'C', datctype: 'C' }]);
  assert.deepEqual((await client.query("select '日' as day")).rows, [{ day: '日' }]);
});

test('win32: under the hosted runner\'s system locale (English_United States.1252) the database is still UTF8',
  { skip: process.platform !== 'win32' && 'a Windows locale name' }, async (t) => {
    const client = await startedClient(t, { initdbFlags: [...EPHEMERAL_INITDB_FLAGS, '--locale=English_United States.1252'] });
    assert.equal((await client.query(DATABASE_LOCALE)).rows[0].encoding, 'UTF8');
    assert.deepEqual((await client.query("select '日' as day")).rows, [{ day: '日' }]);
  });

// A test that ends its own postmaster through the instance's process (the library exposed its child; on Windows the handle
// signals through pg_ctl kill) sees it exit, and the data directory is left without postmaster.pid.
test('win32: the postmaster handle ends the postmaster on kill() and reports its exit',
  { skip: process.platform !== 'win32' && 'pg_ctl is the Windows start path only' }, async (t) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'whimwren-pg-ctl-'));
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
