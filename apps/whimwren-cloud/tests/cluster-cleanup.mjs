// Shared start and cleanup for tests that run an embedded PostgreSQL cluster.
//
// On Windows the cluster's files stay locked for a short while after the
// postgres process exits, so an immediate recursive remove fails with EBUSY
// (or EPERM / ENOTEMPTY) and node:test then fails the whole file although every
// subtest passed. The library itself removes a non-persistent cluster at
// the end of stop() with one unretried fs.rm, so stopping goes through here too.
//
// Cleanup is best effort and never throws: when a directory still cannot be
// removed it logs one line, deletes whatever can be deleted so no large
// directory is left behind, and returns false. It never kills a process: the
// postmaster is stopped by the instance's stop() (the library's SIGINT; on
// Windows pg_ctl stop, see pg-cluster-fixture.mjs), and its exit is confirmed by
// the exact pid server.process names (the library's own child; on Windows the
// postmaster's pid, read once at start), never by re-reading postmaster.pid.
import net from 'node:net';
import {
  cleanupOptions, removeTestDirectory as removeDirectoryWith, waitForPidExit as waitForPidExitWith,
} from '../../../scripts/ci/test-temp-cleanup.mjs';

// The removal itself lives in scripts/ci/test-temp-cleanup.mjs (task 2027641b); this file keeps the cluster's longer
// retry budget and its own log prefix.
export { HOST_HARNESS_ROOT } from '../../../scripts/ci/test-temp-cleanup.mjs';

// These clusters are discarded after the test and never used for crash recovery.
export const EPHEMERAL_POSTGRES_FLAGS = Object.freeze([
  '-c', 'io_method=sync',
  '-c', 'fsync=off',
  '-c', 'synchronous_commit=off',
  '-c', 'full_page_writes=off',
]);
// UTF8 in the C locale on every machine (task 976a131c): left to itself initdb takes both from the machine, and the hosted
// Windows runner's English_United States.1252 gave WIN1252, which cannot hold the migrations' Chinese text. The C locale
// takes any encoding on Windows and Linux alike (PostgreSQL docs, Locale Support; --no-locale is the same as --locale=C).
export const EPHEMERAL_INITDB_FLAGS = Object.freeze(['--no-sync', '--encoding=UTF8', '--locale=C']);

export const CLEANUP_DEFAULTS = Object.freeze({
  attempts: 8, // outer attempts, each with fs.rm's own retries
  attemptDelayMs: 500,
  maxRetries: 5, // fs.rm retries EBUSY, EMFILE, ENFILE, ENOTEMPTY and EPERM itself
  retryDelay: 100,
  exitTimeoutMs: 15000,
  pollMs: 100,
});

const defaultLog = (message) => { process.stderr.write(`cluster-cleanup: ${message}\n`); };

const options = (overrides = {}) => cleanupOptions({ ...CLEANUP_DEFAULTS, log: defaultLog, ...overrides });

// Resolves true once the process with this pid is gone (or there is no pid).
export const waitForPidExit = (pid, overrides = {}) => waitForPidExitWith(pid, options(overrides));

// Removes a test directory (cluster data, scratch parents, bundles) that lies
// inside the temp directory or work/host-harness/. Retries lock errors and never throws.
export const removeTestDirectory = (directory, overrides = {}) => removeDirectoryWith(directory, options(overrides));

async function cleanupStep(o, name, fn) {
  const mark = (event) => {
    try { o.mark?.(name, event); } catch { /* timing is diagnostic only */ }
  };
  mark('start');
  try { return await fn(); } finally { mark('end'); }
}

// A slow stop is harmless once the owned process has exited and its directory
// can be cleaned up. Report other failures to callers while keeping cleanup best effort.
// A persistent cluster stays available for restart unless removal was explicitly requested.
export async function stopCluster(server, overrides = {}) {
  const o = options(overrides);
  const directory = o.directory ?? server?.options?.databaseDir;
  const child = server?.process;
  const pid = child?.pid;
  const libraryRemovesDirectory = server?.options?.persistent === false;
  const removeDirectory = o.removeDirectory ?? libraryRemovesDirectory;
  let slow = false;
  let stopped = true;
  // stop() waits for an 'exit' event, which an already exited child never emits again.
  const exited = !child || (child.exitCode !== null && child.exitCode !== undefined) || typeof child.signalCode === 'string';
  await cleanupStep(o, 'stop', async () => {
    if (exited) return;
    const timeout = Symbol('stop timeout');
    let finished = false;
    try {
      const deadline = Promise.resolve(o.sleep(o.exitTimeoutMs, () => finished)).then(() => timeout);
      slow = (await Promise.race([server.stop(), deadline])) === timeout;
    } catch (error) {
      // Recover a lock error from the library's own unretried removal below.
      if (libraryRemovesDirectory && removeDirectory && ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes(error?.code)) return;
      stopped = false;
      o.log(`stop() failed: ${error?.code ?? error?.message ?? String(error)}`);
    } finally {
      finished = true;
    }
  });
  if (!(await cleanupStep(o, 'waitForExit', () => waitForPidExit(pid, o)))) {
    o.log(`postmaster ${pid} is still running ${o.exitTimeoutMs} ms after stop(); keeping its directory`);
    return false;
  }
  if (slow) o.log(`stop() exceeded ${o.exitTimeoutMs} ms; postmaster ${pid} exited`);
  const removed = await cleanupStep(o, 'removeDirectory', () => removeDirectory
    ? removeTestDirectory(directory, o) : true);
  return stopped && removed;
}

// A port nothing listens on at this moment. It is only a candidate: see startCluster.
async function freePort() {
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

export const START_ATTEMPTS = 5;

// The postmaster's own words for "this port is taken", as whole FATAL lines: no TCP address could be
// bound, or another postmaster holds the port's socket lock file (Linux). The library pins LC_MESSAGES
// to an English locale, so these are the English messages. Other lines that mention a postmaster or an
// address in use (the data directory held by another postmaster, one address family failing to bind)
// are not a taken port.
export const PORT_TAKEN = /FATAL: +(?:could not create any TCP\/IP sockets|lock file "[^"\r\n]*\.s\.PGSQL\.\d+\.lock" already exists)[ \t]*\r?$/m;

const fatalLines = (log) => log.split(/\r?\n/).filter((line) => /FATAL|PANIC/.test(line)).map((line) => line.trim()).join(' | ') || log;

// Starts a cluster built by newCluster (./pg-cluster-fixture.mjs) on a port it
// picks itself, before every start including the first; read the port from
// server.options.port once this returns. The data directory is initialised
// once; a persistent cluster that is started again passes initialise: false.
// Picking a free port and the postmaster binding it are two steps, and the
// database suites start four files' clusters at once (--test-concurrency=4):
// another cluster can bind the port in between, and the postmaster then exits
// at once. The library rejects an early exit with no reason, so the test
// failed with a bare `undefined` (migration-verify run 45380641278,
// work-claims-owner-grants-db, 663 ms in).
// Only an early exit whose log says the port is taken is retried, on a newly
// picked port, and each retry leaves one stderr line. Any other early exit is
// thrown at once with its port and the postmaster's log, and a start error that
// has a reason is thrown as it is. pickPort is handed the default picker.
// mark(name, event) is told of each real library call as stopCluster's is:
// 'initialise' once and 'start' for every start, retries too, each with
// 'start' and 'end'; picking a port is in neither. A throwing mark is ignored.
export async function startCluster(server, { initialise = true, attempts = START_ATTEMPTS, pickPort = freePort, log = defaultLog, mark } = {}) {
  const step = { mark };
  if (initialise) await cleanupStep(step, 'initialise', () => server.initialise());
  const ownLog = server.options.onLog;
  const ports = [];
  let lines = [];
  server.options.onLog = (message) => { lines.push(String(message)); return ownLog?.(message); };
  try {
    server.options.port = await pickPort(freePort);
    for (;;) {
      const port = server.options.port;
      ports.push(port);
      lines = [];
      try {
        await cleanupStep(step, 'start', () => server.start());
        return server;
      } catch (error) {
        if (error !== undefined) throw error;
        const output = lines.join('').trim();
        if (!PORT_TAKEN.test(output)) {
          throw new Error(`embedded PostgreSQL exited during start on port ${port}, not for a taken port, so not retried; its log: ${output || '(empty)'}`);
        }
        if (ports.length >= attempts) {
          throw new Error(`embedded PostgreSQL found ports ${ports.join(', ')} taken; its last log: ${output}`);
        }
        const next = await pickPort(freePort);
        log(`端口 ${port} 上 postmaster 启动即退出（端口冲突），改用端口 ${next}：${fatalLines(output)}`);
        server.options.port = next;
      }
    }
  } finally {
    server.options.onLog = ownLog;
  }
}
