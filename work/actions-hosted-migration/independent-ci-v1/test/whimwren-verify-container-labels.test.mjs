// B7-5: verify worker / trivy cache container labels are renamed clued.verify.* -> whimwren.verify.*.
// New writes use ONLY the new labels; every cleanup inventory must sweep BOTH the old and the new
// label, otherwise containers left behind by the old label become permanent orphans.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as verify from '../worker/verify-once/verify-worker.mjs';
import { NATIVE_IMAGE, runCacheContainer } from '../worker/formal-trivy-v3/docker.mjs';
import { fixtureCachePort } from '../worker/formal-trivy-v3/cache.mjs';

const H = s => createHash('sha256').update(s).digest('hex');
const NONCE = 'a'.repeat(64);
const EXEC = '11111111-2222-4333-8444-555555555555';
const IMAGE = 'registry.invalid/x@sha256:' + 'b'.repeat(64);
const CID = 'c'.repeat(64);
const IMAGE_ID = 'sha256:' + 'd'.repeat(64);
const NEW_NONCE_LABEL = 'whimwren.verify.nonce';
const OLD_NONCE_LABEL = 'clued.verify.nonce';
const NEW_EXEC_LABEL = 'whimwren.verify.execution';
const OLD_EXEC_LABEL = 'clued.verify.execution';
// No real clock in this test: a fixed far-future deadline and a fixed clock for the stale-lock wait.
const FAR_FUTURE = Date.parse('2999-01-01T00:00:00.000Z');
const CLOCK0 = 1_766_000_000_000;
const request = () => ({ nonce: NONCE, executionId: EXEC, deadline: '2999-01-01T00:00:00.000Z' });
const config = () => ({ limits: { pids: 64, cpus: 1, memoryBytes: 1 << 30 }, dockerRootDirectory: '/var/lib/docker', imageDigest: IMAGE });
const plan = () => ({ executable: '/usr/bin/trivy', args: ['--version'], cwd: '/scratch', mounts: [] });
const logs = (bytes = 0) => ({ stdout: { sha256: H('out'), bytes }, stderr: { sha256: H('err'), bytes: 0 } });
const ok = stdout => ({ code: 0, timedOut: false, overflow: false, error: false, stdout, logs: logs() });

function container(name, labels) {
  return { Id: CID, Name: `/${name}`, Image: IMAGE_ID,
    Config: { Image: IMAGE, User: '65532:65532', Entrypoint: ['/usr/bin/trivy'], Cmd: ['--version'], WorkingDir: '/scratch', Labels: labels,
      Env: ['PATH=/usr/bin:/bin', 'NODE_OPTIONS=', 'NODE_PATH=', 'HOME=/scratch'] },
    HostConfig: { NetworkMode: 'none', IpcMode: 'private', PidMode: '', CgroupnsMode: 'private', UTSMode: '', Privileged: false, ReadonlyRootfs: true,
      CapDrop: ['ALL'], CapAdd: [], Devices: [], SecurityOpt: ['no-new-privileges:true'], PidsLimit: 64, Memory: 1 << 30, MemorySwap: 1 << 30,
      NanoCpus: 1_000_000_000, LogConfig: { Type: 'none' }, Tmpfs: { '/scratch': 'rw,nosuid,nodev,noexec,size=536870912,mode=0700,uid=65532,gid=65532' } },
    Mounts: [], State: { Running: false, Status: 'exited', ExitCode: 0, OOMKilled: false, Error: '' } };
}

// A docker CLI double. `leftover.old` / `leftover.new` are the container ids that the respective
// `container ls --filter label=<label>=<nonce>` query answers (empty = nothing left behind).
function verifyDocker(leftover = {}) {
  let name = null, labels = {};
  const calls = [];
  const fn = async args => {
    calls.push(args);
    if (args[0] === 'info') return ok(JSON.stringify({ OSType: 'linux', DockerRootDir: '/var/lib/docker', OperatingSystem: 'Ubuntu 24.04', SecurityOptions: ['name=seccomp,profile=default'] }));
    if (args[0] === 'image') return ok(JSON.stringify([{ Id: IMAGE_ID, RepoDigests: [IMAGE], Os: 'linux', Config: { Env: ['PATH=/usr/bin'] } }]));
    if (args[0] === 'create') {
      name = args[args.indexOf('--name') + 1]; labels = {};
      for (let i = 0; i < args.length; i += 1) if (args[i] === '--label') { const pair = args[i + 1]; const at = pair.indexOf('='); labels[pair.slice(0, at)] = pair.slice(at + 1); }
      return ok(CID + '\n');
    }
    if (args[0] === 'inspect') return ok(JSON.stringify([container(name, labels)]));
    if (args[0] === 'start') return ok('');
    if (args[0] === 'rm') return ok('');
    if (args[0] === 'container') {
      const filter = args[args.indexOf('--filter') + 1];
      if (filter === `label=${NEW_NONCE_LABEL}=${NONCE}`) return ok(leftover.new ?? '');
      if (filter === `label=${OLD_NONCE_LABEL}=${NONCE}`) return ok(leftover.old ?? '');
      return ok('');
    }
    throw new Error('unexpected docker argv: ' + args.join(' '));
  };
  fn.calls = calls;
  return fn;
}

test('B7-5 sweep filters name the new label and the old label; new writes carry only the new labels', () => {
  assert.equal(verify.VERIFY_NONCE_LABEL, NEW_NONCE_LABEL);
  assert.equal(verify.VERIFY_EXECUTION_LABEL, NEW_EXEC_LABEL);
  assert.equal(verify.LEGACY_VERIFY_NONCE_LABEL, OLD_NONCE_LABEL);
  assert.deepEqual([...verify.nonceLabelFilters(NONCE)].sort(), [`label=${OLD_NONCE_LABEL}=${NONCE}`, `label=${NEW_NONCE_LABEL}=${NONCE}`].sort());
  const argv = verify.createArguments(config(), request(), plan(), 'whimwren-verify-' + NONCE);
  const labels = [];
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === '--label') labels.push(argv[i + 1]);
  assert.deepEqual(labels.sort(), [`${NEW_NONCE_LABEL}=${NONCE}`, `${NEW_EXEC_LABEL}=${EXEC}`].sort());
  assert.equal(argv.some(value => /clued\.verify/.test(value)), false, 'new writes never name the old label');
});

test('inspectContainer accepts the new labels and refuses a container that only carries the old ones', () => {
  const good = container('whimwren-verify-' + NONCE, { [NEW_NONCE_LABEL]: NONCE, [NEW_EXEC_LABEL]: EXEC });
  assert.doesNotThrow(() => verify.inspectContainer(good, config(), request(), plan(), 'whimwren-verify-' + NONCE, IMAGE_ID));
  const old = container('whimwren-verify-' + NONCE, { [OLD_NONCE_LABEL]: NONCE, [OLD_EXEC_LABEL]: EXEC });
  assert.throws(() => verify.inspectContainer(old, config(), request(), plan(), 'whimwren-verify-' + NONCE, IMAGE_ID), /CONTAINER_COMMAND_ENV_DRIFT/);
});

test('observeUnsignedContainer sweeps a container left with the OLD label', async () => {
  const observation = await verify.observeUnsignedContainer(config(), request(), plan(), verifyDocker({ old: CID }));
  assert.equal(observation.cleanupConfirmed, false, 'an old-label orphan refuses cleanup confirmation');
});

test('observeUnsignedContainer sweeps a container left with the NEW label', async () => {
  const observation = await verify.observeUnsignedContainer(config(), request(), plan(), verifyDocker({ new: CID }));
  assert.equal(observation.cleanupConfirmed, false, 'a new-label orphan refuses cleanup confirmation');
});

test('observeUnsignedContainer confirms cleanup only when both label sweeps are empty', async () => {
  const observation = await verify.observeUnsignedContainer(config(), request(), plan(), verifyDocker({}));
  assert.equal(observation.cleanupConfirmed, true, JSON.stringify(observation));
});

// ---- trivy cache: container label inventory (cache.mjs cacheContainersNone) ----
const CHECKS_PIN = { repository: 'ghcr.io/aquasecurity/trivy-checks:2', digest: 'sha256:' + 'c'.repeat(64), majorVersion: 2, contentSha256: 'd'.repeat(64) };
const checksOk = () => ({ complete: true, metadata: { Digest: CHECKS_PIN.digest, MajorVersion: 2, DownloadedAt: '2026-01-01T00:00:00.000Z' },
  contentSha256: CHECKS_PIN.contentSha256, metadataSha256: H('cm'), files: [{ path: 'policy/a.rego' }] });
const freshDb = () => ({ exists: true, complete: true, directory: '/cache/gen/db', bytes: 10, sha256: H('db'), metadataSha256: H('m'),
  metadata: { Version: 2, UpdatedAt: '2026-01-01T00:00:00.000Z', NextUpdate: '2999-01-01T00:00:00.000Z' } });
function staleLockStore() {
  const s = { lockFile: { pid: 4242, sha256: H('lock'), ino: 7, shape: true }, held: false, released: [], reclaims: [], staging: ['db-' + 'e'.repeat(64)] };
  Object.assign(s, {
    async lock() { if (s.lockFile || s.held) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }); s.held = true; },
    async unlock(retain) { s.held = false; s.released.push(retain); if (!retain) s.lockFile = null; },
    async lockState() { return s.lockFile ? { file: '/cache/prepare.lock', ...s.lockFile } : null; },
    async stagingLeftovers() { return { verifiable: true, names: [...s.staging].sort() }; },
    async reclaimLock({ state, leftovers, proof }) { s.reclaims.push({ state, leftovers, proof }); s.staging = []; s.lockFile = null;
      return { contract: 'whimwren.independent-ci.trivy-cache-lock-reclaimed/1', lockPid: state.pid, stagingRemoved: leftovers.names, proof, receipt: 'lock-x.json' }; },
    async current(kind) { return kind === 'db' ? { pointer: { file: '/cache/current.json', value: null, sha256: null }, facts: freshDb() }
      : { pointer: { file: '/cache/checks-current.json', value: null, sha256: null }, facts: checksOk() }; },
    async stage(kind) { const d = `/cache/staging/${kind}-${H('x' + Math.random())}`; s.staging.push(d.split('/').pop()); return d; },
    async inspect() { return checksOk(); },
    async promote(kind, stage, facts) { return { facts }; },
  });
  return s;
}
const cacheInventoryDocker = leftover => async args => {
  const filter = args[0] === 'container' ? args[args.indexOf('--filter') + 1] : '';
  if (filter.startsWith(`label=${NEW_NONCE_LABEL}`)) return ok(leftover.new ?? '');
  if (filter.startsWith(`label=${OLD_NONCE_LABEL}`)) return ok(leftover.old ?? '');
  return ok('');
};
async function prepareWithStaleLock(leftover) {
  const storage = staleLockStore();
  let clock = CLOCK0;
  const port = fixtureCachePort({ storage, docker: cacheInventoryDocker(leftover), dockerRootDirectory: '/var/lib/docker', checksPin: CHECKS_PIN,
    hooks: { pidAlive: () => false, sleep: async ms => { clock += ms; }, now: () => clock,
      runContainer: async () => ({ touched: false, cleanupConfirmed: true, outcome: 'failure', reason: 'FIXED_TEST_NO_CONTAINER', observationSha256: H('obs') }) } });
  const result = await port.prepare({ deadline: FAR_FUTURE });
  return { result, storage };
}

test('cache.mjs stale-lock reclaim sees a container that carries the NEW label (no reclaim while it exists)', async () => {
  const { result, storage } = await prepareWithStaleLock({ new: CID });
  assert.deepEqual([result.status, result.reason, storage.reclaims.length], ['BLOCKED', 'CACHE_PREPARATION_LOCK_BUSY', 0], JSON.stringify(result));
});

test('cache.mjs stale-lock reclaim sees a container that carries the OLD label (no reclaim while it exists)', async () => {
  const { result, storage } = await prepareWithStaleLock({ old: CID });
  assert.deepEqual([result.status, result.reason, storage.reclaims.length], ['BLOCKED', 'CACHE_PREPARATION_LOCK_BUSY', 0], JSON.stringify(result));
});

test('cache.mjs reclaims the stale lock when both label sweeps are empty', async () => {
  const { result, storage } = await prepareWithStaleLock({});
  assert.equal(storage.reclaims.length, 1, JSON.stringify(result));
});

// ---- trivy cache: runCacheContainer cleanup inventory (docker.mjs) ----
function cacheRunDocker(leftover = {}) {
  const calls = [];
  const fn = async args => {
    calls.push(args);
    if (args[0] === 'info') return ok(JSON.stringify({ OSType: 'linux', DockerRootDir: '/var/lib/docker', OperatingSystem: 'Ubuntu 24.04', SecurityOptions: ['name=seccomp,profile=default'] }));
    if (args[0] === 'image') return ok(JSON.stringify([{ Id: IMAGE_ID, RepoDigests: [NATIVE_IMAGE], Os: 'linux', Config: { Env: ['PATH=/usr/bin'], Volumes: {} } }]));
    if (args[0] === 'container') {
      const filter = args[args.indexOf('--filter') + 1];
      if (filter.startsWith(`label=${NEW_NONCE_LABEL}`)) return ok(leftover.new ?? '');
      if (filter.startsWith(`label=${OLD_NONCE_LABEL}`)) return ok(leftover.old ?? '');
      return ok('');
    }
    return ok('');
  };
  fn.calls = calls;
  return fn;
}
async function runCacheWith(leftover) {
  // An invalid cache spec is refused before any container is created, so the run goes straight to the
  // cleanup inventory (rm + both label sweeps).
  return await runCacheContainer({ spec: { image: 'not-the-pinned-image' }, docker: cacheRunDocker(leftover), dockerRootDirectory: '/var/lib/docker', deadline: FAR_FUTURE });
}

test('runCacheContainer sweeps a container left with the NEW label', async () => {
  const run = await runCacheWith({ new: CID });
  assert.equal(run.cleanupConfirmed, false, JSON.stringify(run));
  assert.equal(run.outcome, 'unknown');
});

test('runCacheContainer sweeps a container left with the OLD label', async () => {
  const run = await runCacheWith({ old: CID });
  assert.equal(run.cleanupConfirmed, false, JSON.stringify(run));
  assert.equal(run.outcome, 'unknown');
});

test('runCacheContainer confirms cleanup only when both label sweeps are empty', async () => {
  const run = await runCacheWith({});
  assert.equal(run.cleanupConfirmed, true, JSON.stringify(run));
});
