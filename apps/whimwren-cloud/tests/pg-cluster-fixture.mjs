// The one file in the repository that loads embedded PostgreSQL (task 11092b8b).
//
// A test builds its cluster here and starts it with startCluster in
// ./cluster-cleanup.mjs, which picks the port at start and picks again when the
// postmaster finds it taken. A port chosen before start is only free until
// something else binds it, so a cluster is never built with one.
// pg-cluster-source.test.mjs keeps every other file from loading the package.
import { execFile, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import EmbeddedPostgres from 'embedded-postgres';
import { legacyNameClient } from './legacy-name-fixture.mjs';
import { EPHEMERAL_INITDB_FLAGS, EPHEMERAL_POSTGRES_FLAGS, removeTestDirectory } from './cluster-cleanup.mjs';

export function newCluster(options = {}) {
  if (Object.hasOwn(options, 'port')) {
    throw new Error('端口由 startCluster 选：newCluster 不收 port，启动后从 server.options.port 读');
  }
  // Every cluster is a throwaway one, so the ephemeral settings come first whether or not the caller passes any;
  // the caller's own items follow (ephemeral-postgres-flags-source.test.mjs checks them at the call site).
  // Listen on 127.0.0.1 only: a port held on one address family alone would otherwise leave the
  // postmaster up on the other and the test talking to whoever holds this one. The last setting wins.
  const server = new EmbeddedPostgres({
    ...options,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS, ...(options.initdbFlags ?? [])],
    postgresFlags: [...EPHEMERAL_POSTGRES_FLAGS, ...(options.postgresFlags ?? []), '-c', 'listen_addresses=127.0.0.1'],
  });
  if (process.platform === 'win32') {
    server.initialise = initialiseWithUserGrant;
    server.start = startWithPgCtl;
    server.stop = stopWithPgCtl;
  }
  const getPgClient = server.getPgClient.bind(server);
  server.getPgClient = (...args) => legacyNameClient(getPgClient(...args));
  return server;
}

// Windows (task 976a131c, PLAN-1517-windows-initdb-20261204): initdb, elevated, runs itself again under a restricted
// token, and a data directory the elevated node made (on the hosted runner under D:\a\_temp) may give that token no
// right to change it: initdb then stops at `could not change permissions of directory`. Before initdb the data directory
// is made and its user (the token's user SID, which the restricted token keeps) gets full control, inherited by what
// initdb and the postmaster write in it. Not elevated this grants what the user already has. Windows' own whoami and
// icacls by full path (a PATH with Git's usr/bin first finds its coreutils whoami); either failing fails initialise
// with its output, since initdb cannot run without it. Their own timeouts apply.
const execWindowsTool = async (name, args) => {
  const file = path.join(process.env.SystemRoot, 'System32', name);
  try {
    return (await promisify(execFile)(file, args, { windowsHide: true })).stdout;
  } catch (error) {
    throw new Error(`${name} ${args.join(' ')} failed (${error.code ?? error.signal}): ${`${error.stdout ?? ''}${error.stderr ?? ''}`.trim()}`,
      { cause: error });
  }
};

async function initialiseWithUserGrant() {
  const { databaseDir } = this.options;
  await fs.mkdir(databaseDir, { recursive: true });
  const identity = await execWindowsTool('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
  const sid = /"(S-1-[0-9-]+)"\s*$/.exec(identity)?.[1];
  if (!sid) throw new Error(`whoami /user names no SID: ${identity.trim()}`);
  await execWindowsTool('icacls.exe', [databaseDir, '/grant', `*${sid}:(OI)(CI)F`]);
  // The library's own initdb, from the prototype: the package is named only at its import and its one construction.
  return Object.getPrototypeOf(this).initialise.call(this);
}

// Windows (task 976a131c PR-1): PostgreSQL refuses to start with administrative permissions, and a GitHub-hosted
// Windows runner is elevated. pg_ctl, beside postgres.exe, starts the server under a restricted token when it is
// elevated and as it is otherwise, so the node and the hosted machine take one path. The instance then holds no
// postgres.exe child: server.process is a handle on the postmaster (its pid from postmaster.pid) that turns exited,
// with 'exit' and 'close', once the postmaster and everything it started have closed the output pipes they inherited
// from pg_ctl. Its kill(signal) is pg_ctl kill, PostgreSQL's own signal on Windows (a test that ends its postmaster
// itself, as with the library's child, still can). pg_ctl's own timeouts apply. The library's messages are pinned to the
// C locale as it does itself.
const PG_CTL_ENV = () => ({ ...process.env, LC_MESSAGES: 'C' });

// pg_ctl hands -o to the postmaster's command line through cmd.exe: plain items go as they are, an item with a space
// or a cmd.exe operator goes in double quotes, and one that quotes cannot carry is refused.
function postmasterOption(item) {
  const text = String(item);
  if (/["%\r\n]/.test(text)) throw new Error(`pg_ctl -o cannot carry ${JSON.stringify(text)}`);
  return /[\s&|<>^()]/.test(text) ? `"${text}"` : text;
}

function runPgCtl(server, binary, args) {
  const child = spawn(binary, args, { env: PG_CTL_ENV(), windowsHide: true });
  const run = { child, output: '' };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      const message = chunk.toString('utf-8');
      run.output += message;
      server.options.onLog(message);
    });
  }
  return run;
}

class Postmaster extends EventEmitter {
  constructor(binary, pid, closed) {
    super();
    this.binary = binary;
    this.pid = pid;
    this.exitCode = null;
    this.signalCode = null;
    closed.then(() => {
      this.exitCode = 0;
      this.emit('exit', 0, null);
      this.emit('close', 0, null);
    });
  }

  kill(signal = 'SIGTERM') {
    const name = String(signal).replace(/^SIG/, '');
    const failed = (error) => { if (this.listenerCount('error') > 0) this.emit('error', error); };
    const sender = spawn(this.binary, ['kill', name, String(this.pid)], { env: PG_CTL_ENV(), windowsHide: true, stdio: 'ignore' });
    sender.once('error', failed);
    sender.once('exit', (code) => { if (code !== 0) failed(new Error(`pg_ctl kill ${name} ${this.pid} exited ${code}`)); });
    return true;
  }
}

const postmasterPid = (directory) => {
  const file = path.join(directory, 'postmaster.pid');
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, 'utf8').split(/\r?\n/)[0]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
};

async function startWithPgCtl() {
  const { pg_ctl: binary } = await import('@embedded-postgres/windows-x64');
  const { databaseDir, port } = this.options;
  const items = ['-p', port, ...this.options.postgresFlags];
  const start = runPgCtl(this, binary, ['start', '-D', databaseDir, '-o', items.map(postmasterOption).join(' '), '-w']);
  const closed = once(start.child, 'close').then(() => {}, () => {});
  const [code] = await once(start.child, 'exit');
  const pid = postmasterPid(databaseDir);
  if (code === 0 && pid !== null) {
    this.process = new Postmaster(binary, pid, closed);
    return;
  }
  if (/could not start server/.test(start.output)) {
    // The postmaster exited during start: its last words reach the log once the pipes close. startCluster reads a
    // reasonless rejection with a taken-port log as a port to pick again, as for the library's own start.
    await closed;
    throw undefined;
  }
  // pg_ctl gave up (its timeout) with the postmaster perhaps still up: keep a handle so stop() can still stop it.
  if (pid !== null) this.process = new Postmaster(binary, pid, closed);
  throw new Error(`pg_ctl start exited ${code}: ${start.output.trim()}`);
}

async function stopWithPgCtl() {
  const postmaster = this.process;
  if (!postmaster) return;
  const { pg_ctl: binary } = await import('@embedded-postgres/windows-x64');
  const stop = runPgCtl(this, binary, ['stop', '-D', this.options.databaseDir, '-m', 'fast', '-w']);
  const [code] = await once(stop.child, 'close');
  if (code !== 0 && postmaster.exitCode === null) throw new Error(`pg_ctl stop exited ${code}: ${stop.output.trim()}`);
  if (postmaster.exitCode === null) await once(postmaster, 'exit');
  this.process = undefined;
  if (this.options.persistent === false) await removeTestDirectory(this.options.databaseDir);
}
