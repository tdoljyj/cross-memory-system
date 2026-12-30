// Task 489152fa B5a PR-B2: the Worker domain cutover, and the release record, rollback and recovery that carry it.
// Everything here runs on an injected fetch and a wrangler double: nothing calls Cloudflare, GitHub or wrangler.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readEdgeCommits, recordVersions, rollbackVersions, recover, main, WORKERS, PREDECESSOR_WORKERS }
  from '../scripts/release-worker-versions.mjs';
import { planRelease } from '../scripts/release-plan.mjs';
import { readPredecessor, stopPredecessorCron, takePredecessorRoutes, restorePredecessor, holdsAnything, predecessorState,
  PREDECESSORS, main as cutoverMain } from '../scripts/worker-domain-cutover.mjs';

const HEAD = 'a'.repeat(40), EDGE = 'b'.repeat(40);
const V = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const reply = (body, status = 200, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(headers),
  json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  arrayBuffer: async () => body });
const CF_BASE = 'https://cf.test/client/v4';
const ENV = { CLOUDFLARE_API_TOKEN: 'test-token', CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_BASE_URL: CF_BASE };
const cf = (result, status = 200) => reply({ success: status < 300, errors: status < 300 ? [] : [{ code: 1000, message: 'cf error' }],
  result }, status);
// Task 768bd89f: the real PUT .../schedules answers a body that is not a bare array with 400 / 10026 (production did).
const cfUnparseable = () => reply({ success: false,
  errors: [{ code: 10026, message: 'Could not parse request body' }], result: null }, 400);

// ---- 1. an edge still served by the predecessor Worker ----------------------------------------------

test('B5a-B2 1: the edge serving clued-connect is read and planned without error', async () => {
  const fetchImpl = async (url) => (String(url).includes('/connect/')
    ? reply({ connect_service: 'clued-connect', source_commit: EDGE, revision: 'r1' })
    : reply({ status: 'ok', service: 'whimwren-continuity', source_commit: EDGE }));
  const edge = await readEdgeCommits({ fetchImpl });
  assert.equal(edge['whimwren-cloud'].source_commit, EDGE);
  assert.equal(edge['whimwren-connect'].source_commit, EDGE);
  assert.equal(edge['whimwren-connect'].revision, 'r1');
  const plan = await planRelease({ head: HEAD, tip: HEAD, readEdges: async () => edge,
    changedFiles: () => ['apps/whimwren-cloud/worker/index.ts'] });
  assert.equal(plan.mode, 'release');
  assert.deepEqual(plan.served, { 'whimwren-cloud': EDGE, 'whimwren-connect': EDGE });
  // The new name keeps working, and any other name is still refused.
  const renamed = await readEdgeCommits({ fetchImpl: async (url) => (String(url).includes('/connect/')
    ? reply({ connect_service: 'whimwren-connect', source_commit: EDGE, revision: 'r1' })
    : reply({ status: 'ok', service: 'whimwren-continuity', source_commit: EDGE })) });
  assert.equal(renamed['whimwren-connect'].source_commit, EDGE);
  const third = await readEdgeCommits({ fetchImpl: async (url) => (String(url).includes('/connect/')
    ? reply({ connect_service: 'other-worker', source_commit: EDGE, revision: 'r1' })
    : reply({ status: 'ok', service: 'whimwren-continuity', source_commit: EDGE })) });
  assert.match(third['whimwren-connect'].error, /Connect smoke names no trustworthy/);
});

// ---- 2. recover and a record written under the predecessor names ------------------------------------

function zipOf(name, text) {
  const data = Buffer.from(text), file = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(file.length, 28);
  const body = Buffer.concat([local, file, data]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + file.length, 12); end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, central, file, end]);
}

function fakeActions({ runId, run, record, jobs = [] }) {
  const artifact = { id: 11, name: 'clued-cloud-worker-versions', expired: false, created_at: '2026-12-17T00:00:00Z',
    workflow_run: { id: runId, repository_id: 1, head_repository_id: 1, head_branch: 'main' } };
  const fetchImpl = async (url) => {
    if (String(url).startsWith('https://blob.example/')) {
      const zip = zipOf('worker-versions.json', JSON.stringify(record));
      return reply(zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length));
    }
    const at = String(url).slice('https://api.example/repos/o/r'.length);
    // A predecessor-name record was uploaded before the artifact rename: recover finds it under the old name only.
    if (at === '/actions/artifacts?name=whimwren-cloud-worker-versions&per_page=100') return reply({ total_count: 0, artifacts: [] });
    if (at === '/actions/artifacts?name=clued-cloud-worker-versions&per_page=100') return reply({ total_count: 1, artifacts: [artifact] });
    if (/^\/actions\/artifacts\/11\/zip$/.test(at)) return reply(null, 302, { location: 'https://blob.example/11' });
    if (/^\/actions\/runs\/\d+\/attempts\/\d+\/jobs\?per_page=100$/.test(at)) return reply({ jobs });
    if (/^\/actions\/runs\/\d+$/.test(at)) return reply(run);
    return reply({ message: 'Not Found' }, 404);
  };
  return fetchImpl;
}

const GH_ENV = { GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'o/r', GH_TOKEN: 't', GITHUB_RUN_ID: '999', GITHUB_SHA: HEAD };
const predecessorRecord = (runId) => ({ contract: 'whimwren.production-worker-versions.v1', mode: 'release', source_commit: HEAD,
  recorded_at: '2026-12-17T00:00:00.000Z', run_id: String(runId), run_attempt: '1',
  workers: PREDECESSOR_WORKERS.map((name, i) => ({ name, version_id: V[i] })),
  edge: { 'clued-cloud': { source_commit: EDGE }, 'clued-connect': { source_commit: EDGE, revision: 'r1' } }, config_identical: false });
// Artifact 17075981682 (run 49964848757), the last record written before the B5a rename, in its real shape:
// mode deploy, no predecessor field, edge keys clued-cloud and clued-connect, both serving 1e3045ba.
const PREDECESSOR_COMMIT = '1e3045ba827f03dd00c8ef2e38ef62f5078da2bc';
const REAL_PREDECESSOR_RECORD = Object.freeze({
  contract: 'whimwren.production-worker-versions.v1', mode: 'deploy', source_commit: PREDECESSOR_COMMIT,
  recorded_at: '2026-12-17T11:06:00.000Z', run_id: '49964848757', run_attempt: '1',
  workers: [
    { name: 'clued-storage-pdf', version_id: '870f2b09-0000-4000-8000-000000000001' },
    { name: 'clued-cloud', version_id: 'f36ac192-0000-4000-8000-000000000001' },
    { name: 'clued-connect', version_id: '35df6bf8-0000-4000-8000-000000000001' },
  ],
  edge: {
    'clued-cloud': { source_commit: PREDECESSOR_COMMIT },
    'clued-connect': { source_commit: PREDECESSOR_COMMIT, revision: '0.2.16' },
  },
  config_identical: true,
});
const releaseSucceeded = [{ name: 'release', conclusion: 'success',
  steps: [{ name: 'Deploy Clued PDF extractor Worker', number: 1, conclusion: 'success' }] }];
const runOf = (id, status, conclusion) => ({ id, path: '.github/workflows/whimwren-cloud-production-release.yml', event: 'workflow_dispatch',
  head_branch: 'main', status, conclusion, run_attempt: 1, repository: { full_name: 'o/r' }, head_repository: { full_name: 'o/r' } });

test('B5a-B2 2: a predecessor-name record of an ended run recovers nothing; of a run still going it fails closed', async () => {
  assert.deepEqual(PREDECESSOR_WORKERS, ['clued-storage-pdf', 'clued-cloud', 'clued-connect']);
  assert.deepEqual(PREDECESSORS, { 'whimwren-cloud': 'clued-cloud', 'whimwren-connect': 'clued-connect', 'whimwren-storage-pdf': 'clued-storage-pdf' });
  let touched = 0;
  const wrangler = async (args) => { touched += 1; throw new Error(`wrangler must not run: ${args.join(' ')}`); };
  const ended = await recover({ env: GH_ENV, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 900, run: runOf(900, 'completed', 'failure'), record: predecessorRecord(900) }),
    readEdges: async () => { throw new Error('the edge must not be read for a predecessor record'); } });
  assert.equal(ended.status, 'none');
  assert.equal(ended.ok, true);
  assert.match(ended.reason, /predecessor/);
  assert.equal(touched, 0);
  // The record of the run reading it, not ended: still an error, nothing rolled back.
  const mine = { ...GH_ENV, GITHUB_RUN_ID: '901' };
  await assert.rejects(recover({ env: mine, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 901, run: runOf(901, 'in_progress', null), record: predecessorRecord(901) }),
    readEdges: async () => { throw new Error('the edge must not be read'); } }), /predecessor-name Worker record of run 901/);
  assert.equal(touched, 0);
  // A current-name record is unaffected: the run settled itself, so nothing to recover.
  const current = { ...predecessorRecord(902), workers: WORKERS.map(({ name }, i) => ({ name, version_id: V[i] })),
    edge: { 'whimwren-cloud': { source_commit: EDGE }, 'whimwren-connect': { source_commit: EDGE, revision: 'r1' } } };
  const settled = await recover({ env: GH_ENV, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 902, run: runOf(902, 'completed', 'success'), record: current }),
    readEdges: async () => { throw new Error('the edge must not be read'); } });
  assert.equal(settled.status, 'none');
  assert.match(settled.reason, /settled production itself/);
});

test('B5a-B2 2a: a real predecessor-name record of a settled run recovers nothing and touches nothing', async () => {
  let touched = 0;
  const wrangler = async (args) => { touched += 1; throw new Error(`wrangler must not run: ${args.join(' ')}`); };
  const result = await recover({ env: GH_ENV, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 49964848757, run: runOf(49964848757, 'completed', 'success'), record: REAL_PREDECESSOR_RECORD,
      jobs: releaseSucceeded }),
    readEdges: async () => { throw new Error('the edge must not be read for a predecessor record'); } });
  assert.equal(result.status, 'none');
  assert.equal(result.ok, true);
  assert.match(result.reason, /settled production itself/);
  assert.match(result.reason, /predecessor/);
  assert.equal(touched, 0);
});

test("B5a-B2 2a': the recover CLI exits 0 with status none for a real predecessor-name record of a settled run", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-cutover-'));
  try {
    const out = path.join(dir, 'recover.json');
    let touched = 0;
    const wrangler = async (args) => { touched += 1; throw new Error(`wrangler must not run: ${args.join(' ')}`); };
    const code = await main(['recover', '--out', out], { env: GH_ENV, wrangler, wait: async () => {},
      fetchImpl: fakeActions({ runId: 49964848757, run: runOf(49964848757, 'completed', 'success'), record: REAL_PREDECESSOR_RECORD,
        jobs: releaseSucceeded }),
      readEdges: async () => { throw new Error('the edge must not be read for a predecessor record'); } });
    assert.equal(code, 0);
    assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).status, 'none');
    assert.equal(touched, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B5a-B2 2b: a predecessor-name record with the new-name edge keys is not a Worker record of its run', async () => {
  let touched = 0;
  const wrangler = async (args) => { touched += 1; throw new Error(`wrangler must not run: ${args.join(' ')}`); };
  const mixed = { ...predecessorRecord(903),
    edge: { 'whimwren-cloud': { source_commit: EDGE }, 'whimwren-connect': { source_commit: EDGE, revision: 'r1' } } };
  await assert.rejects(recover({ env: GH_ENV, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 903, run: runOf(903, 'completed', 'success'), record: mixed, jobs: releaseSucceeded }),
    readEdges: async () => { throw new Error('the edge must not be read'); } }), /is not a Worker record of run 903/);
  assert.equal(touched, 0);
});

test('B5a-B2 2b\': a predecessor-name record missing the clued-connect edge is not a Worker record of its run', async () => {
  let touched = 0;
  const wrangler = async (args) => { touched += 1; throw new Error(`wrangler must not run: ${args.join(' ')}`); };
  const lacking = { ...predecessorRecord(904),
    edge: { 'clued-cloud': { source_commit: EDGE }, 'whimwren-connect': { source_commit: EDGE, revision: 'r1' } } };
  await assert.rejects(recover({ env: GH_ENV, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 904, run: runOf(904, 'completed', 'success'), record: lacking, jobs: releaseSucceeded }),
    readEdges: async () => { throw new Error('the edge must not be read'); } }), /is not a Worker record of run 904/);
  assert.equal(touched, 0);
});

test('B5a-B2 2c: a current-name record keeps the new-name edge check', async () => {
  let touched = 0;
  const wrangler = async (args) => { touched += 1; throw new Error(`wrangler must not run: ${args.join(' ')}`); };
  const currentEdge = { 'whimwren-cloud': { source_commit: EDGE }, 'whimwren-connect': { source_commit: EDGE, revision: 'r1' } };
  const current = { ...predecessorRecord(905), workers: WORKERS.map(({ name }, i) => ({ name, version_id: V[i] })), edge: currentEdge };
  const settled = await recover({ env: GH_ENV, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 905, run: runOf(905, 'completed', 'success'), record: current, jobs: releaseSucceeded }),
    readEdges: async () => { throw new Error('the edge must not be read'); } });
  assert.equal(settled.status, 'none');
  assert.match(settled.reason, /settled production itself/);
  const mixed = { ...current, edge: { 'clued-cloud': { source_commit: EDGE }, 'clued-connect': { source_commit: EDGE, revision: 'r1' } } };
  await assert.rejects(recover({ env: GH_ENV, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 906, run: runOf(906, 'completed', 'success'),
      record: { ...mixed, run_id: '906' }, jobs: releaseSucceeded }),
    readEdges: async () => { throw new Error('the edge must not be read'); } }), /is not a Worker record of run 906/);
  assert.equal(touched, 0);
});

test('B5a-B2 2d: a predecessor-name record of an unsettled run is refused, not rolled back', async () => {
  let touched = 0;
  const wrangler = async (args) => { touched += 1; throw new Error(`wrangler must not run: ${args.join(' ')}`); };
  const unsettled = [{ name: 'release', conclusion: 'failure',
    steps: [{ name: 'Deploy Clued PDF extractor Worker', number: 1, conclusion: 'success' }] }];
  await assert.rejects(recover({ env: GH_ENV, wrangler, wait: async () => {},
    fetchImpl: fakeActions({ runId: 49964848757, run: runOf(49964848757, 'completed', 'failure'), record: REAL_PREDECESSOR_RECORD,
      jobs: unsettled }),
    readEdges: async () => { throw new Error('the edge must not be read'); } }),
  /predecessor-name Worker record of run 49964848757, which did not settle/);
  assert.equal(touched, 0);
});

test('B5a-B2 2e: rollback refuses a predecessor-name record before touching any Worker', async () => {
  let touched = 0;
  const wrangler = async (args) => { touched += 1; throw new Error(`wrangler must not run: ${args.join(' ')}`); };
  await assert.rejects(rollbackVersions({ recorded: REAL_PREDECESSOR_RECORD, wrangler, wait: async () => {},
    env: { GITHUB_SHA: HEAD, GITHUB_RUN_ID: '5' }, readEdges: async () => { throw new Error('the edge must not be read'); },
    windowMs: 0, sleep: async () => {} }), (error) => {
    assert.equal(error.invalidRecord, true);
    return true;
  });
  assert.equal(touched, 0);
});

// ---- 3. record: the predecessor snapshot and the secret names before the grant ----------------------

const DOMAINS = ['clued.pixelgrav.com', 'kooyumi.pixelgrav.com', 'kooyomi.com', 'whimwren.com', 'dev.whimwren.com']
  .map((hostname, i) => ({ hostname, zone_id: `z${i + 1}`, zone_name: 'zone', service: 'clued-cloud', environment: 'production' }));
const CONNECT_CONFIG = { routes: [{ pattern: 'clued.pixelgrav.com/connect*', zone_id: 'z1' },
  { pattern: 'whimwren.com/connect*', zone_name: 'whimwren.com' }] };

function fakeCloudflare({ routes = {}, schedules = {}, secrets = {}, zones = {} } = {}) {
  const calls = [];
  const writes = [];
  const state = { routes: structuredClone(routes), schedules: structuredClone(schedules), domains: structuredClone(DOMAINS) };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push(`${method} ${String(url).slice(CF_BASE.length)}`);
    const at = String(url).slice(CF_BASE.length);
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (method !== 'GET') writes.push({ method, at, body: init.body });
    if (method === 'GET' && at === '/accounts/acc/workers/domains') return cf(state.domains);
    let m = /^\/accounts\/acc\/workers\/scripts\/([\w-]+)\/schedules$/.exec(at);
    if (m) {
      const script = m[1];
      if (!(script in state.schedules)) return cf(null, 404);
      if (method === 'GET') return cf({ schedules: state.schedules[script].map((cron) => ({ cron })) });
      // Cloudflare's PUT .../schedules takes a bare JSON array of { cron } (wrangler-dist/cli.js 60964-60966);
      // anything else is 400 10026, which is what production returned for {"schedules":[]}.
      if (!Array.isArray(body) || body.some((entry) => typeof entry?.cron !== 'string')) return cfUnparseable();
      state.schedules[script] = body.map((entry) => entry.cron);
      return cf({});
    }
    m = /^\/accounts\/acc\/workers\/scripts\/([\w-]+)\/secrets$/.exec(at);
    if (m && method === 'GET') {
      if (!(m[1] in secrets)) return cf(null, 404);
      return cf(secrets[m[1]].map((name) => ({ name, type: 'secret_text' })));
    }
    // Task 99015598: the record step also reads the predecessor's binding names (name and type only) for the
    // configuration-name check. The fixture answers with the same names it lists as secrets.
    m = /^\/accounts\/acc\/workers\/scripts\/([\w-]+)\/settings$/.exec(at);
    if (m && method === 'GET') {
      if (!(m[1] in secrets)) return cf(null, 404);
      return cf({ bindings: secrets[m[1]].map((name) => ({ name, type: 'secret_text' })) });
    }
    m = /^\/accounts\/acc\/workers\/scripts\/([\w-]+)\/domains\/records$/.exec(at);
    if (m && method === 'PUT') {
      for (const origin of body.origins ?? []) {
        const existing = state.domains.find((entry) => entry.hostname === origin.hostname);
        if (existing) { existing.service = m[1]; existing.zone_id = origin.zone_id; }
        else state.domains.push({ hostname: origin.hostname, zone_id: origin.zone_id, service: m[1], environment: 'production' });
      }
      return cf({});
    }
    m = /^\/zones\?name=([^&]+)&per_page=5$/.exec(at);
    if (m && method === 'GET') {
      const name = decodeURIComponent(m[1]);
      return cf(zones[name] ? [{ id: zones[name], name }] : []);
    }
    m = /^\/zones\/([\w-]+)\/workers\/routes$/.exec(at);
    if (m && method === 'GET') return cf(state.routes[m[1]] ?? []);
    m = /^\/zones\/([\w-]+)\/workers\/routes\/([\w-]+)$/.exec(at);
    if (m && method === 'PUT') {
      const route = (state.routes[m[1]] ?? []).find((entry) => entry.id === m[2]);
      if (route) { route.pattern = body.pattern ?? route.pattern; route.script = body.script; }
      return cf({});
    }
    return cf(null, 404);
  };
  return { fetchImpl, calls, writes, state };
}

const ROUTES = { z1: [{ id: 'r1', pattern: 'clued.pixelgrav.com/connect*', script: 'clued-connect' },
  { id: 'rX', pattern: 'elsewhere.test/x*', script: 'clued-connect' }],
  z3: [{ id: 'r2', pattern: 'whimwren.com/connect*', script: 'clued-connect' }] };
const SCHEDULES = { 'clued-cloud': ['*/10 * * * *'], 'clued-connect': [] };
const SECRETS = { 'clued-cloud': ['CLUED_OAUTH_ORIGIN', 'GITHUB_WEBHOOK_SECRET'],
  'whimwren-cloud': ['WHIMWREN_OAUTH_ORIGIN', 'GITHUB_WEBHOOK_SECRET'] };

const readConfig = async () => CONNECT_CONFIG;
const wranglerServing = () => async (args) => {
  if (args[0] === 'deployments' && args[1] === 'status') {
    const index = WORKERS.findIndex(({ name }) => name === args[3]);
    assert.ok(index >= 0, args.join(' '));
    return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: V[index], percentage: 100 }] }), stderr: '' };
  }
  throw new Error(`unexpected wrangler ${args.join(' ')}`);
};
const READ_EDGES = async () => ({ 'whimwren-cloud': { source_commit: EDGE }, 'whimwren-connect': { source_commit: EDGE, revision: 'r1' } });

test('B5a-B2 3: record writes what the predecessor holds and refuses a release while it holds it', async () => {
  const cloud = fakeCloudflare({ routes: ROUTES, schedules: SCHEDULES, secrets: SECRETS, zones: { 'whimwren.com': 'z3' } });
  const env = { ...ENV, ...GH_ENV, GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1' };
  const recorded = await recordVersions({ wrangler: wranglerServing(), wait: async () => {}, env, mode: 'deploy',
    readEdges: READ_EDGES, gitSameFiles: async () => true, fetchImpl: cloud.fetchImpl,
    readPredecessorHoldings: (options) => readPredecessor({ ...options, readConfig }) });
  const predecessor = recorded.predecessor;
  assert.deepEqual(predecessor.scripts['clued-cloud'].domains.map((entry) => entry.hostname),
    ['clued.pixelgrav.com', 'kooyumi.pixelgrav.com', 'kooyomi.com', 'whimwren.com', 'dev.whimwren.com']);
  assert.deepEqual(predecessor.scripts['clued-cloud'].cron, ['*/10 * * * *']);
  assert.deepEqual(predecessor.scripts['clued-connect'].routes, [
    { id: 'r1', zone_id: 'z1', pattern: 'clued.pixelgrav.com/connect*' },
    { id: 'r2', zone_id: 'z3', pattern: 'whimwren.com/connect*' }]);
  assert.equal(predecessor.scripts['clued-storage-pdf'].present, false);
  assert.equal(holdsAnything(predecessor), true);
  assert.equal(predecessorState(predecessor).domains.length, 5);
  // A release may not carry the cutover: a version rollback would not put domains, routes or cron back.
  await assert.rejects(recordVersions({ wrangler: wranglerServing(), wait: async () => {}, env, mode: 'release',
    readEdges: READ_EDGES, gitSameFiles: async () => true, fetchImpl: cloud.fetchImpl,
    readPredecessorHoldings: (options) => readPredecessor({ ...options, readConfig }) }),
  /still hold domains clued\.pixelgrav\.com.*publish this commit with deploy mode/);
  // Nothing the predecessor holds at all: a release proceeds and records an empty predecessor.
  const quiet = fakeCloudflare({ routes: {}, schedules: {}, secrets: {}, zones: { 'whimwren.com': 'z3' } });
  const clean = await recordVersions({ wrangler: wranglerServing(), wait: async () => {}, env, mode: 'release',
    readEdges: READ_EDGES, gitSameFiles: async () => true, fetchImpl: quiet.fetchImpl,
    readPredecessorHoldings: (options) => readPredecessor({ ...options, readConfig }) });
  assert.equal(holdsAnything(clean.predecessor), false);
});

test('B5a-B2 3b: record stops before the grant when whimwren-cloud lacks a mapped secret name, and names only names', async () => {
  const missing = fakeCloudflare({ routes: ROUTES, schedules: SCHEDULES,
    secrets: { 'clued-cloud': SECRETS['clued-cloud'], 'whimwren-cloud': ['WHIMWREN_OAUTH_ORIGIN'] },
    zones: { 'whimwren.com': 'z3' } });
  await assert.rejects(recordVersions({ wrangler: wranglerServing(), wait: async () => {}, env: { ...ENV, ...GH_ENV },
    mode: 'deploy', readEdges: READ_EDGES, gitSameFiles: async () => true, fetchImpl: missing.fetchImpl,
    readPredecessorHoldings: (options) => readPredecessor({ ...options, readConfig }) }),
  (error) => {
    assert.match(error.message, /whimwren-cloud lacks 1 mapped secret name\(s\) of clued-cloud: GITHUB_WEBHOOK_SECRET/);
    assert.doesNotMatch(error.message, /value|WHIMWREN_OAUTH_ORIGIN/);
    return true;
  });
  // With the predecessor gone, no secret list is read at all.
  const gone = fakeCloudflare({ routes: {}, schedules: {}, secrets: {}, zones: {} });
  const record = await recordVersions({ wrangler: wranglerServing(), wait: async () => {}, env: { ...ENV, ...GH_ENV },
    mode: 'deploy', readEdges: READ_EDGES, gitSameFiles: async () => true, fetchImpl: gone.fetchImpl,
    readPredecessorHoldings: (options) => readPredecessor({ ...options, readConfig }) });
  assert.ok(record.workers.length === 3);
  assert.deepEqual(gone.calls.filter((call) => /\/secrets$/.test(call)), []);
});

// ---- 4. rollback: the predecessor first, then the versions ------------------------------------------

const rollbackRecord = (predecessor) => ({ contract: 'whimwren.production-worker-versions.v1', mode: 'deploy', source_commit: HEAD,
  recorded_at: '2026-12-17T00:00:00.000Z', run_id: '1', run_attempt: '1',
  workers: WORKERS.map(({ name }, i) => ({ name, version_id: V[i] })),
  edge: { 'whimwren-cloud': { source_commit: EDGE }, 'whimwren-connect': { source_commit: EDGE, revision: 'r1' } },
  config_identical: true, ...(predecessor ? { predecessor } : {}) });
const predecessorHoldings = { contract: 'whimwren.worker-domain-cutover.v1', read_at: '2026-12-17T00:00:00.000Z', scripts: {
  'clued-cloud': { present: true, cron: ['*/10 * * * *'], domains: [{ hostname: 'clued.pixelgrav.com', zone_id: 'z1' }] },
  'clued-connect': { present: true, cron: [], domains: [], routes: [{ id: 'r1', zone_id: 'z1', pattern: 'clued.pixelgrav.com/connect*' }] },
  'clued-storage-pdf': { present: false, cron: [], domains: [], routes: [] } } };

function fakeRollbackProduction() {
  const served = Object.fromEntries(WORKERS.map(({ name }, i) => [name, `99999999-9999-4999-8999-00000000000${i}`]));
  const order = [];
  const wrangler = async (args) => {
    if (args[0] === 'deployments' && args[1] === 'status') {
      return { status: 0, stdout: JSON.stringify({ versions: [{ version_id: served[args[3]], percentage: 100 }] }), stderr: '' };
    }
    if (args[0] === 'rollback') {
      const name = args[args.indexOf('--name') + 1];
      order.push(`rollback ${name}`);
      served[name] = args[1];
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected wrangler ${args.join(' ')}`);
  };
  return { wrangler, order, served };
}

test('B5a-B2 4: a rollback with a predecessor restores domains, routes and cron before it rolls any version back', async () => {
  const production = fakeRollbackProduction();
  const restored = [];
  const restorePredecessorImpl = async ({ predecessor }) => {
    restored.push(predecessorState(predecessor));
    production.order.push('restorePredecessor');
    return { contract: 'whimwren.worker-domain-cutover.v1', command: 'restore-predecessor', ok: true, restored: { domains: ['clued.pixelgrav.com'] } };
  };
  const result = await rollbackVersions({ recorded: rollbackRecord(predecessorHoldings), wrangler: production.wrangler,
    wait: async () => {}, env: { GITHUB_SHA: HEAD, GITHUB_RUN_ID: '5' }, readEdges: READ_EDGES, windowMs: 0, sleep: async () => {},
    restorePredecessorImpl });
  assert.equal(result.status, 'restored');
  assert.equal(result.ok, true);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].domains[0].hostname, 'clued.pixelgrav.com');
  assert.equal(result.predecessor.command, 'restore-predecessor');
  assert.deepEqual(production.order, ['restorePredecessor', 'rollback whimwren-connect', 'rollback whimwren-cloud',
    'rollback whimwren-storage-pdf'], 'domains, routes and cron first, then the versions last deployed first');
  assert.equal(result.workers.every((entry) => entry.action === 'rolled_back'), true);
  // Without a predecessor nothing is restored and the rollback reads exactly as before.
  const plain = fakeRollbackProduction();
  const noPredecessor = await rollbackVersions({ recorded: rollbackRecord(null), wrangler: plain.wrangler, wait: async () => {},
    env: { GITHUB_SHA: HEAD, GITHUB_RUN_ID: '5' }, readEdges: READ_EDGES, windowMs: 0, sleep: async () => {},
    restorePredecessorImpl: async () => { throw new Error('must not restore without a predecessor'); } });
  assert.equal(noPredecessor.ok, true);
  assert.equal('predecessor' in noPredecessor, false);
  assert.equal(plain.order.length, 3);
  // A failing restore is kept as a mismatch; the versions still roll back and the result is not restored.
  const partial = fakeRollbackProduction();
  const failed = await rollbackVersions({ recorded: rollbackRecord(predecessorHoldings), wrangler: partial.wrangler,
    wait: async () => {}, env: { GITHUB_SHA: HEAD, GITHUB_RUN_ID: '5' }, readEdges: READ_EDGES, windowMs: 0, sleep: async () => {},
    restorePredecessorImpl: async () => { throw new Error('PUT domains failed: HTTP 403'); } });
  assert.equal(failed.status, 'not_restored');
  assert.match(failed.mismatches.join(';'), /predecessor restore failed: PUT domains failed: HTTP 403/);
  assert.equal(failed.workers.every((entry) => entry.action === 'rolled_back'), true);
});

test('B5a-B2 4b: a rollback with no restore stub really restores the predecessor and then rolls the versions back', async () => {
  const production = fakeRollbackProduction();
  const cloud = fakeCloudflare({ routes: { z1: [{ id: 'r1', pattern: 'clued.pixelgrav.com/connect*', script: 'whimwren-connect' }] },
    schedules: { 'clued-cloud': [], 'clued-connect': [] } });
  cloud.state.domains = cloud.state.domains.map((entry) => ({ ...entry, service: 'whimwren-cloud' }));
  const fetchImpl = async (url, init = {}) => {
    if ((init.method ?? 'GET') === 'PUT') production.order.push(`cloud PUT ${String(url).slice(CF_BASE.length)}`);
    return cloud.fetchImpl(url, init);
  };
  const result = await rollbackVersions({ recorded: rollbackRecord(predecessorHoldings), wrangler: production.wrangler,
    wait: async () => {}, env: { ...ENV, GITHUB_SHA: HEAD, GITHUB_RUN_ID: '5' }, readEdges: READ_EDGES, windowMs: 0,
    sleep: async () => {}, fetchImpl });
  assert.equal(result.status, 'restored');
  assert.equal(result.ok, true);
  assert.equal(result.predecessor.ok, true);
  assert.deepEqual(cloud.state.schedules['clued-cloud'], ['*/10 * * * *']);
  assert.equal(cloud.state.routes.z1[0].script, 'clued-connect');
  assert.deepEqual(cloud.state.domains.filter((entry) => entry.service === 'clued-cloud').map((entry) => entry.hostname),
    ['clued.pixelgrav.com']);
  // The real restore (no stub) still runs before the three version rollbacks.
  assert.deepEqual(production.order.slice(0, 3),
    ['cloud PUT /accounts/acc/workers/scripts/clued-cloud/domains/records',
      'cloud PUT /zones/z1/workers/routes/r1',
      'cloud PUT /accounts/acc/workers/scripts/clued-cloud/schedules']);
  assert.deepEqual(production.order.slice(3),
    ['rollback whimwren-connect', 'rollback whimwren-cloud', 'rollback whimwren-storage-pdf']);
});

// ---- 5. take-predecessor-routes and stop-predecessor-cron -------------------------------------------

const routeRecord = (routes) => ({ contract: 'whimwren.worker-domain-cutover.v1', read_at: '2026-12-17T00:00:00.000Z', scripts: {
  'clued-cloud': { present: false, cron: [], domains: [] },
  'clued-connect': { present: true, cron: [], domains: [], routes },
  'clued-storage-pdf': { present: false, cron: [], domains: [], routes: [] } } });

test('B5a-B2 5: take-predecessor-routes moves only the predecessor routes; third parties and a bad read-back stop it', async () => {
  // Only the predecessor's route moves; a route already on whimwren-connect is skipped.
  const cloud = fakeCloudflare({ routes: { z1: [{ id: 'r1', pattern: 'clued.pixelgrav.com/connect*', script: 'clued-connect' },
    { id: 'r2', pattern: 'whimwren.com/connect*', script: 'whimwren-connect' }] } });
  const record = routeRecord([{ id: 'r1', zone_id: 'z1', pattern: 'clued.pixelgrav.com/connect*' },
    { id: 'r2', zone_id: 'z1', pattern: 'whimwren.com/connect*' }]);
  const result = await takePredecessorRoutes({ predecessor: record, fetchImpl: cloud.fetchImpl, env: ENV });
  assert.deepEqual(result.transferred.map((entry) => entry.pattern), ['clued.pixelgrav.com/connect*']);
  assert.deepEqual(result.skipped.map((entry) => entry.pattern), ['whimwren.com/connect*']);
  assert.equal(cloud.state.routes.z1.find((entry) => entry.id === 'r1').script, 'whimwren-connect');
  assert.deepEqual(cloud.calls.filter((call) => call.startsWith('PUT')), ['PUT /zones/z1/workers/routes/r1']);
  // A route on a third Worker is refused before anything is written.
  const third = fakeCloudflare({ routes: { z1: [{ id: 'r1', pattern: 'clued.pixelgrav.com/connect*', script: 'other-worker' }] } });
  await assert.rejects(takePredecessorRoutes({ predecessor: routeRecord([{ id: 'r1', zone_id: 'z1', pattern: 'clued.pixelgrav.com/connect*' }]),
    fetchImpl: third.fetchImpl, env: ENV }), /belongs to other-worker, not to clued-connect or whimwren-connect; refusing to take it/);
  assert.deepEqual(third.calls.filter((call) => call.startsWith('PUT')), []);
  // A read-back that still names the predecessor is an error (the CLI exits non-zero on it).
  const stuck = fakeCloudflare({ routes: { z1: [{ id: 'r1', pattern: 'clued.pixelgrav.com/connect*', script: 'clued-connect' }] } });
  const stuckFetch = async (url, init = {}) => {
    const response = await stuck.fetchImpl(url, init);
    if (init.method === 'PUT') stuck.state.routes.z1[0].script = 'clued-connect';
    return response;
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-cutover-'));
  try {
    const file = path.join(dir, 'worker-versions.json');
    fs.writeFileSync(file, JSON.stringify({ ...rollbackRecord(null),
      predecessor: routeRecord([{ id: 'r1', zone_id: 'z1', pattern: 'clued.pixelgrav.com/connect*' }]) }));
    await assert.rejects(cutoverMain(['take-predecessor-routes', '--record', file],
      { fetchImpl: stuckFetch, env: ENV, log: () => {} }), /serves clued-connect after the cutover, not whimwren-connect/);
    // A record without any predecessor holdings is a no-op that exits 0 and reads nothing.
    const empty = path.join(dir, 'worker-versions-empty.json');
    fs.writeFileSync(empty, JSON.stringify({ ...rollbackRecord(null), predecessor: routeRecord([]) }));
    const untouched = fakeCloudflare({ routes: {} });
    assert.equal(await cutoverMain(['take-predecessor-routes', '--record', empty],
      { fetchImpl: untouched.fetchImpl, env: ENV, log: () => {} }), 0);
    assert.deepEqual(untouched.calls, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B5a-B2 5b: stop-predecessor-cron empties the predecessor schedules and reads them back; twice is the same', async () => {
  const cloud = fakeCloudflare({ schedules: { 'clued-cloud': ['*/10 * * * *'], 'clued-connect': [] } });
  const record = { contract: 'whimwren.worker-domain-cutover.v1', read_at: '2026-12-17T00:00:00.000Z', scripts: {
    'clued-cloud': { present: true, cron: ['*/10 * * * *'], domains: [] },
    'clued-connect': { present: true, cron: [], domains: [], routes: [] },
    'clued-storage-pdf': { present: false, cron: [], domains: [], routes: [] } } };
  const first = await stopPredecessorCron({ predecessor: record, fetchImpl: cloud.fetchImpl, env: ENV });
  const second = await stopPredecessorCron({ predecessor: record, fetchImpl: cloud.fetchImpl, env: ENV });
  assert.deepEqual(first, second);
  assert.deepEqual(cloud.state.schedules['clued-cloud'], []);
  assert.deepEqual(first.actions.find((entry) => entry.script === 'clued-cloud'),
    { script: 'clued-cloud', action: 'stopped', stopped: ['*/10 * * * *'], read_back: [] });
  assert.equal(first.actions.length, 3);
  assert.deepEqual(cloud.calls.filter((call) => call.startsWith('PUT')), [
    'PUT /accounts/acc/workers/scripts/clued-cloud/schedules', 'PUT /accounts/acc/workers/scripts/clued-cloud/schedules']);
  // Task 768bd89f: stopping sends a bare empty array (not {"schedules":[]}), and the second call is the same.
  assert.equal(cloud.writes.length, 2);
  assert.deepEqual(JSON.parse(cloud.writes[0].body), []);
  assert.deepEqual(JSON.parse(cloud.writes[1].body), []);
});

test('B5a-B2 5c: restorePredecessor puts domains, then routes, then cron back and reads each back', async () => {
  const cloud = fakeCloudflare({ routes: { z1: [{ id: 'r1', pattern: 'clued.pixelgrav.com/connect*', script: 'whimwren-connect' }] },
    schedules: { 'clued-cloud': [], 'clued-connect': [] } });
  cloud.state.domains = cloud.state.domains.map((entry) => ({ ...entry, service: 'whimwren-cloud' }));
  const result = await restorePredecessor({ predecessor: predecessorHoldings, fetchImpl: cloud.fetchImpl, env: ENV });
  assert.deepEqual(result.restored.domains, [{ script: 'clued-cloud', hostnames: ['clued.pixelgrav.com'] }]);
  assert.deepEqual(result.restored.routes, [{ zone_id: 'z1', pattern: 'clued.pixelgrav.com/connect*', script: 'clued-connect' }]);
  assert.deepEqual(result.restored.cron, [{ script: 'clued-cloud', cron: ['*/10 * * * *'] }]);
  assert.equal(cloud.state.routes.z1[0].script, 'clued-connect');
  assert.deepEqual(cloud.state.schedules['clued-cloud'], ['*/10 * * * *']);
  assert.deepEqual(cloud.state.domains.filter((entry) => entry.service === 'clued-cloud').map((entry) => entry.hostname), ['clued.pixelgrav.com']);
  const writes = cloud.calls.filter((call) => call.startsWith('PUT'));
  assert.match(writes[0], /^PUT \/accounts\/acc\/workers\/scripts\/clued-cloud\/domains\/records$/);
  assert.match(writes.at(-1), /^PUT \/accounts\/acc\/workers\/scripts\/clued-cloud\/schedules$/);
  // Task 768bd89f: the cron comes back as a bare array of { cron }, not wrapped in {"schedules":[...]}.
  assert.equal(cloud.writes.at(-1).at, '/accounts/acc/workers/scripts/clued-cloud/schedules');
  assert.deepEqual(JSON.parse(cloud.writes.at(-1).body), [{ cron: '*/10 * * * *' }]);
  assert.deepEqual(cloud.state.schedules['clued-cloud'], ['*/10 * * * *']);
});

test('B5a-B2 5d: the fake Cloudflare refuses a schedules body that is not a bare array with 400 / 10026', async () => {
  const cloud = fakeCloudflare({ schedules: { 'clued-cloud': [] } });
  const put = (body) => cloud.fetchImpl(`${CF_BASE}/accounts/acc/workers/scripts/clued-cloud/schedules`,
    { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  // The wrapped bodies the script used to send; the fake refuses them exactly as production did.
  for (const wrong of [{ schedules: [] }, { schedules: [{ cron: '*/10 * * * *' }] }, { cron: '*/10 * * * *' }]) {
    const refused = await put(wrong);
    const payload = await refused.json();
    assert.equal(refused.status, 400, JSON.stringify(wrong));
    assert.equal(payload.success, false);
    assert.equal(payload.errors[0].code, 10026);
  }
  assert.deepEqual(cloud.state.schedules['clued-cloud'], []);
  assert.equal((await put([])).status, 200);
  assert.deepEqual(cloud.state.schedules['clued-cloud'], []);
  assert.equal((await put([{ cron: '*/10 * * * *' }])).status, 200);
  assert.deepEqual(cloud.state.schedules['clued-cloud'], ['*/10 * * * *']);
});
