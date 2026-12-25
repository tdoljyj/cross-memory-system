import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { createGitHubChecksPort, HOSTED_TRAIN_ACTOR_LOGINS, NODE_TRAIN_ACTOR_LOGINS } from '../src/github.mjs';
import { READ_REQUEST_DEADLINE } from '../src/read-retry.mjs';

const REPO = 'owner/repo', REPO_ID = 41, APP_ID = 77, INSTALLATION_ID = 99;
const HEAD = 'a'.repeat(40), BASE = 'b'.repeat(40);
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
// Shapes undici's fetch() produces (checked against a real socket below).
const cause = (code, syscall) => Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) });
const reset = () => new TypeError('fetch failed', { cause: cause('ECONNRESET', 'read') });
const refused = () => new TypeError('fetch failed', { cause: cause('ECONNREFUSED', 'connect') });
const redirect = () => new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
const cutBody = (status = 200, code = 'UND_ERR_SOCKET') => ({ ok: true, status,
  json: async () => { throw new TypeError('terminated', { cause: cause(code, 'connect') }); } });

const tokenReply = now => ({ token: 'installation-token', expires_at: new Date(now + 3_600_000).toISOString(),
  permissions: { checks: 'write', contents: 'read', pull_requests: 'read', metadata: 'read' } });
const pr = { number: 7, state: 'open', changed_files: 1,
  head: { sha: HEAD, repo: { full_name: REPO } }, base: { sha: BASE, ref: 'main', repo: { full_name: REPO } } };

// A fake GitHub. `faults` maps "METHOD path" to a queue consumed one entry per
// call: an Error is thrown, a function runs against the state, a response is
// returned, null passes through to the real answer. Every call is counted.
function github({ faults = {}, checks = [], observe = () => {} } = {}) {
  const calls = {}, delays = [], state = { now: Date.parse('2026-10-20T00:00:00Z'), checks: checks.map(check => ({ ...check })), nextId: 500 };
  const queues = Object.fromEntries(Object.entries(faults).map(([key, list]) => [key, [...list]]));
  async function fetchImpl(url, options) {
    observe(url, options);
    const { pathname } = new URL(url), key = `${options.method} ${pathname}`;
    calls[key] = (calls[key] ?? 0) + 1;
    let fault = queues[key]?.shift();
    if (typeof fault === 'function') fault = fault(state);
    if (fault instanceof Error) throw fault;
    if (fault) return fault;
    if (key === 'GET /app') return reply({ id: APP_ID });
    if (key === `GET /app/installations/${INSTALLATION_ID}`) return reply({ id: INSTALLATION_ID,
      permissions: { checks: 'write', contents: 'read', pull_requests: 'read', metadata: 'read' } });
    if (key === `POST /app/installations/${INSTALLATION_ID}/access_tokens`) return reply(tokenReply(state.now));
    if (key === 'GET /installation/repositories') return reply({ total_count: 1, repositories: [{ id: REPO_ID, full_name: REPO }] });
    if (key === `GET /repos/${REPO}/pulls/7`) return reply(pr);
    if (key === `GET /repos/${REPO}/pulls/7/files`) return reply([{ filename: 'a.txt', status: 'modified' }]);
    if (key === `GET /repos/${REPO}/commits/${HEAD}/check-runs`) return reply({ total_count: state.checks.length, check_runs: state.checks });
    if (key === `POST /repos/${REPO}/check-runs`) {
      const run = { ...JSON.parse(options.body), id: state.nextId++, app: { id: APP_ID } };
      state.checks.push(run); return reply(run, 201);
    }
    const one = pathname.match(new RegExp(`^/repos/${REPO}/check-runs/(\\d+)$`));
    if (one) {
      const run = state.checks.find(check => check.id === Number(one[1]));
      if (!run) return reply({ message: 'Not Found' }, 404);
      if (options.method === 'PATCH') Object.assign(run, JSON.parse(options.body));
      return reply(run);
    }
    throw new Error(`unexpected ${key}`);
  }
  const port = (extra = {}) => createGitHubChecksPort({ repository: REPO, repositoryId: REPO_ID, appId: APP_ID,
    installationId: INSTALLATION_ID, privateKeyProvider: async () => privateKey, fetchImpl, clock: () => state.now,
    sleep: async ms => { delays.push(ms); state.now += ms; }, ...extra });
  return { port, calls, delays, state };
}
const job = { repo: REPO, pr: 7, headSha: HEAD, baseSha: BASE };
const publication = { name: 'gitleaks', head_sha: HEAD, status: 'completed', conclusion: 'success',
  external_id: 'independent-ci:gitleaks:job:f9:e1:a1', output: { title: 'gitleaks: success', summary: 'fixture' } };
const revocation = { status: 'completed', conclusion: 'failure', output: { title: 'Independent control authorization changed', summary: 'fixture' } };
const ours = (extra = {}) => ({ ...publication, id: 600, app: { id: APP_ID }, ...extra });
const prKey = `GET /repos/${REPO}/pulls/7`, filesKey = `GET /repos/${REPO}/pulls/7/files`;
const postKey = `POST /repos/${REPO}/check-runs`, listKey = `GET /repos/${REPO}/commits/${HEAD}/check-runs`;
const patchKey = `PATCH /repos/${REPO}/check-runs/600`, runKey = `GET /repos/${REPO}/check-runs/600`;

test('bounded observation forwards one deadline through PR, pull-list and credential reads', async () => {
  const requests = [];
  const f = github({ observe: (url, options) => requests.push({ url, deadline: options[READ_REQUEST_DEADLINE] }),
    faults: { [`GET /repos/${REPO}/pulls`]: [reply([])] } });
  const port = f.port(), until = f.state.now + 5000;
  await port.readPullRequest(7, { until });
  await port.readPullsPage({ state: 'open', until });
  assert.ok(requests.length >= 5);
  assert.ok(requests.every(r => r.deadline === until));
  const before = requests.length;
  await assert.rejects(port.readPullRequest(7, { until: f.state.now }));
  await assert.rejects(port.readPullsPage({ until: f.state.now }));
  assert.equal(requests.length, before, 'no call starts after the deadline');
});
test('revocation reads the complete current PR commit history and refuses truncation or drift',async()=>{
 const historyKey=`GET /repos/${REPO}/pulls/7/commits`,pull={...pr,commits:2};
 const f=github({faults:{[prKey]:[reply(pull),reply(pull)],[historyKey]:[reply([{sha:BASE},{sha:HEAD}])]}});
 assert.deepEqual(await f.port().readPullRequestCommits(7),{complete:true,commits:[{sha:BASE},{sha:HEAD}]});
 const short=github({faults:{[prKey]:[reply(pull)],[historyKey]:[reply([{sha:HEAD}])]}});
 await assert.rejects(()=>short.port().readPullRequestCommits(7),/pr_history_incomplete/);
 const changed=github({faults:{[prKey]:[reply(pull),reply({...pull,head:{...pull.head,sha:'f'.repeat(40)}})],
  [historyKey]:[reply([{sha:BASE},{sha:HEAD}])]}});
 await assert.rejects(()=>changed.port().readPullRequestCommits(7),/pr_history_changed/);
});

test('a read that hits a transport failure is repeated and succeeds', async () => {
  const fake = github({ faults: { [prKey]: [reset] } });
  assert.deepEqual((await fake.port().readChangedPaths(job)).paths, ['a.txt']);
  assert.equal(fake.calls[prKey], 3); // failed + repeated before the files, one after
  assert.deepEqual(fake.delays, [250]);
});

test('faults on the files page and on the closing PR read are repeated too', async () => {
  const fake = github({ faults: { [filesKey]: [reset], [prKey]: [null, reset] } });
  assert.deepEqual((await fake.port().readChangedPaths(job)).paths, ['a.txt']);
  assert.equal(fake.calls[filesKey], 2);
  assert.equal(fake.calls[prKey], 3);
});

test('a read gives up after three attempts with the unchanged failure code', async () => {
  const fake = github({ faults: { [prKey]: [reset, reset, reset] } });
  await assert.rejects(fake.port().readPullRequest(7), { code: 'github_transport_unconfirmed' });
  assert.equal(fake.calls[prKey], 3);
  assert.deepEqual(fake.delays, [250, 750]);
});

test('a body cut off mid-read is a transport failure and the read repeats', async () => {
  const fake = github({ faults: { [prKey]: [cutBody()] } });
  assert.equal((await fake.port().readPullRequest(7)).number, 7);
  assert.equal(fake.calls[prKey], 2);
});

test('HTTP status refusals, redirects, unparsable bodies and codeless failures are never retried', async () => {
  for (const [fault, code] of [[reply({ message: 'bad gateway' }, 502), 'github_http_502'], [redirect, 'github_transport_unconfirmed'],
    [{ ok: true, status: 200, json: async () => JSON.parse('{') }, 'github_response_invalid'],
    [() => new TypeError('fetch failed'), 'github_transport_unconfirmed']]) {
    const fake = github({ faults: { [prKey]: [fault] } });
    await assert.rejects(fake.port().readPullRequest(7), { code });
    assert.equal(fake.calls[prKey], 1, code);
    assert.deepEqual(fake.delays, []);
  }
});

test('a refusal raised by the caller fetchImpl is never retried', async () => {
  for (const fault of [() => Object.assign(new Error('ISSUER_ACCEPTANCE_EXPIRED'), { code: 'ISSUER_ACCEPTANCE_EXPIRED' }),
    () => new DOMException('aborted', 'AbortError'), () => new DOMException('timed out', 'TimeoutError')]) {
    const fake = github({ faults: { [prKey]: [fault] } });
    await assert.rejects(fake.port().readPullRequest(7), { code: 'github_transport_unconfirmed' });
    assert.equal(fake.calls[prKey], 1);
  }
});

test('all retries of a port share one budget per 30 s span', async () => {
  const slow = state => { state.now += 1_500; return reset(); };
  const fake = github({ faults: { [prKey]: [slow, slow, slow, reset, reset, reset] } });
  const port = fake.port();
  await assert.rejects(port.readPullRequest(7), { code: 'github_transport_unconfirmed' });
  assert.equal(fake.calls[prKey], 3); // 250 + 1500 + 750 + 1500 = the whole 4 s
  await assert.rejects(port.readPullRequest(7), { code: 'github_transport_unconfirmed' });
  assert.equal(fake.calls[prKey], 4); // budget spent: no retry inside the same 30 s
  fake.state.now += 30_000;
  assert.equal((await port.readPullRequest(7)).number, 7); // a later span has a fresh budget
  assert.equal(fake.calls[prKey], 7); // two failures, then the real answer
  const off = github({ faults: { [prKey]: [reset] } });
  await assert.rejects(off.port({ retryWindowMs: 0 }).readPullRequest(7), { code: 'github_transport_unconfirmed' });
  assert.equal(off.calls[prKey], 1);
});

test('retry settings are validated', () => {
  const fake = github();
  for (const extra of [{ retryWindowMs: -1 }, { retryWindowMs: 10_001 }, { retryWindowMs: 1.5 }, { sleep: null }, { clock: 'now' }])
    assert.throws(() => fake.port(extra), { code: 'invalid_checks_configuration' });
});

test('the installation token exchange repeats after a transport failure', async () => {
  const mintKey = `POST /app/installations/${INSTALLATION_ID}/access_tokens`;
  const fake = github({ faults: { [mintKey]: [reset] } });
  assert.equal(await fake.port().getInstallationToken(), 'installation-token');
  assert.equal(fake.calls[mintKey], 2);
});

test('a 422 on the installation-token mint names the permissions the installation lacks', async () => {
  const mintKey = `POST /app/installations/${INSTALLATION_ID}/access_tokens`;
  const fake = github({ faults: { [mintKey]: [reply({ message: 'unprocessable' }, 422)] } });
  await assert.rejects(fake.port({ includeActionsRead: true }).getInstallationToken(), { code: 'installation_permission_missing:actions' });
});

test('a check whose POST reply was lost is read back by external_id and never posted twice', async () => {
  const lost = state => { state.checks.push(ours({ id: 321 })); return reset(); };
  const fake = github({ faults: { [postKey]: [lost] } });
  assert.equal((await fake.port().createCheck(publication)).id, 321);
  assert.equal(fake.calls[postKey], 1);
  assert.equal(fake.state.checks.length, 1);
});

test('an ambiguous POST failure with no copy on GitHub fails closed without a second POST', async () => {
  const fake = github({ faults: { [postKey]: [reset] } });
  await assert.rejects(fake.port().createCheck(publication), { code: 'github_transport_unconfirmed' });
  assert.equal(fake.calls[postKey], 1);
  assert.equal(fake.state.checks.length, 0);
});

test('a POST whose 2xx body is cut off is never sent again, even with a connect-looking cause', async () => {
  // GitHub accepted the run; a stale read-back must not lead to a second POST.
  const accepted = state => { state.created = true; return cutBody(201, 'EHOSTUNREACH'); };
  const fake = github({ faults: { [postKey]: [accepted] } });
  await assert.rejects(fake.port().createCheck(publication), { code: 'github_transport_unconfirmed' });
  assert.equal(fake.calls[postKey], 1);
  assert.equal(fake.calls[listKey], 1); // read back once, then fail closed without a resend
});

test('a connect-phase POST failure is sent again only after the read-back finds no copy', async () => {
  const fake = github({ faults: { [postKey]: [refused] } });
  assert.equal((await fake.port().createCheck(publication)).external_id, publication.external_id);
  assert.equal(fake.calls[postKey], 2);
  assert.equal(fake.calls[listKey], 1);
  assert.equal(fake.state.checks.length, 1);
});

test('an HTTP refusal or redirect of a write skips the read-back', async () => {
  for (const fault of [reply({ message: 'unprocessable' }, 422), redirect]) {
    const fake = github({ faults: { [postKey]: [fault], [patchKey]: [fault] }, checks: [ours()] });
    await assert.rejects(fake.port().createCheck(publication));
    await assert.rejects(fake.port().revokeCheck(600, revocation));
    assert.equal(fake.calls[postKey], 1);
    assert.equal(fake.calls[patchKey], 1);
    assert.equal(fake.calls[listKey], undefined);
    assert.equal(fake.calls[runKey], undefined);
  }
});

test('a read-back that finds another App, a different result or output, or two copies refuses', async () => {
  const other = github({ checks: [ours({ id: 1, app: { id: 5365273 } })], faults: { [postKey]: [refused] } });
  await other.port().createCheck(publication); // another App's run is not ours: one more POST
  assert.equal(other.calls[postKey], 2);
  for (const checks of [[ours({ conclusion: 'failure' })], [ours({ output: { ...publication.output, summary: 'other observation' } })],
    [ours({ id: 3 }), ours({ id: 4 })]]) {
    const fake = github({ checks, faults: { [postKey]: [refused] } });
    await assert.rejects(fake.port().createCheck(publication), { code: 'github_transport_unconfirmed' });
    assert.equal(fake.calls[postKey], 1);
  }
});

test('a failed read-back keeps the original failure and sends nothing more', async () => {
  const fake = github({ faults: { [postKey]: [refused], [listKey]: [reply({}, 500)] } });
  await assert.rejects(fake.port().createCheck(publication), { code: 'github_transport_unconfirmed' });
  assert.equal(fake.calls[postKey], 1);
});

test('a revocation whose PATCH reply was lost is read back and not patched twice', async () => {
  const lost = state => { Object.assign(state.checks[0], revocation); return reset(); };
  const fake = github({ checks: [ours()], faults: { [patchKey]: [lost] } });
  assert.equal((await fake.port().revokeCheck(600, revocation)).conclusion, 'failure');
  assert.equal(fake.calls[patchKey], 1);
  const pending = github({ checks: [ours()], faults: { [patchKey]: [reset] } });
  await assert.rejects(pending.port().revokeCheck(600, revocation), { code: 'github_transport_unconfirmed' });
  assert.equal(pending.calls[patchKey], 1);
  assert.equal(pending.state.checks[0].conclusion, 'success');
});

test('a connect-phase PATCH failure is sent again after the read-back shows it not applied', async () => {
  const fake = github({ checks: [ours()], faults: { [patchKey]: [refused] } });
  assert.equal((await fake.port().revokeCheck(600, revocation)).conclusion, 'failure');
  assert.equal(fake.calls[patchKey], 2);
  assert.equal(fake.calls[runKey], 1);
});

test('a token refresh needed by a write read-back stays inside the retry budget', async () => {
  const mintKey = `POST /app/installations/${INSTALLATION_ID}/access_tokens`;
  const lost = state => { state.now += 6_000; state.checks.push(ours({ id: 321 })); return reset(); };
  const fake = github({ faults: { [postKey]: [lost] } });
  const port = fake.port();
  await port.getInstallationToken();
  fake.state.now += 3_600_000 - 65_000; // 65 s left: still valid for the POST, not for its read-back
  assert.equal((await port.createCheck(publication)).id, 321);
  assert.equal(fake.calls[mintKey], 2);
  assert.equal(fake.calls[postKey], 1);
  const slow = github({ faults: { [postKey]: [lost], [mintKey]: [null, state => { state.now += 5_000; }] } });
  const late = slow.port();
  await late.getInstallationToken();
  slow.state.now += 3_600_000 - 65_000;
  await assert.rejects(late.createCheck(publication), { code: 'github_transport_unconfirmed' });
  assert.equal(slow.calls[postKey], 1);
  assert.equal(slow.calls['GET /installation/repositories'], 1); // the late refresh is cut off by the budget
});

// Real undici failures over loopback: api.github.com is mapped to a local server.
async function loopback(t, route) {
  const counts = {}, server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname, key = `${req.method} ${path}`;
    counts[key] = (counts[key] ?? 0) + 1;
    const send = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    req.resume(); req.on('end', () => {
      if (route(key, counts[key], req, res, send)) return;
      if (key === 'GET /app') return send({ id: APP_ID });
      if (key === `POST /app/installations/${INSTALLATION_ID}/access_tokens`) return send(tokenReply(Date.now()));
      if (key === 'GET /installation/repositories') return send({ total_count: 1, repositories: [{ id: REPO_ID, full_name: REPO }] });
      if (key === prKey) return send(pr);
      if (key === listKey) return send({ total_count: 0, check_runs: [] });
      send({ message: 'Not Found' }, 404);
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fetchImpl = (url, options) => globalThis.fetch(url.replace('https://api.github.com', origin), options);
  const port = createGitHubChecksPort({ repository: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALLATION_ID,
    privateKeyProvider: async () => privateKey, fetchImpl, sleep: async () => {} });
  return { counts, port, fetch: fetchImpl };
}

test('real undici: a dropped connection, a cut body and a redirect are classified as designed', async t => {
  const net = await loopback(t, (key, n, req, res) => {
    if (key === prKey && n === 1) { req.socket.destroy(); return true; } // dropped: repeat the read
    if (key === prKey && n === 2) { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '999' }); res.write('{"number"'); res.socket.destroy(); return true; }
    if (key === postKey) { req.socket.destroy(); return true; } // dropped write: read back, never resend
    if (key === `GET /repos/${REPO}/pulls/8`) { res.writeHead(302, { location: 'https://example.invalid/' }); res.end(); return true; }
    return false;
  });
  assert.equal((await net.port.readPullRequest(7)).number, 7);
  assert.equal(net.counts[prKey], 3);
  await assert.rejects(net.port.createCheck(publication), { code: 'github_transport_unconfirmed' });
  assert.equal(net.counts[postKey], 1);
  assert.ok(net.counts[listKey] >= 1);
  await assert.rejects(net.port.readPullRequest(8), { code: 'github_transport_unconfirmed' });
  assert.equal(net.counts[`GET /repos/${REPO}/pulls/8`], 1);
});

test('real undici: a refused connect lets a write be sent again after an empty read-back', async t => {
  const closed = http.createServer(); closed.listen(0, '127.0.0.1'); await once(closed, 'listening');
  const dead = closed.address().port; await new Promise(resolve => closed.close(resolve));
  const net = await loopback(t, () => false);
  let sent = 0;
  const port = createGitHubChecksPort({ repository: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALLATION_ID,
    privateKeyProvider: async () => privateKey, sleep: async () => {}, retryWindowMs: 10_000,
    fetchImpl: async (url, options) => {
      if (options.method === 'POST' && url.endsWith('/check-runs')) {
        if (++sent === 1) return globalThis.fetch(`http://127.0.0.1:${dead}/`, options); // refused at connect
        return reply({ ...publication, id: 9, app: { id: APP_ID } }, 201);
      }
      return net.fetch(url, options);
    } });
  assert.equal((await port.createCheck(publication)).id, 9);
  assert.equal(sent, 2);
  assert.equal(net.counts[listKey], 1);
});

// Merge-train reads (stage 8 and 10): GET only, fixed origin, unchanged token scope.
function readGithub(routes = {}) {
  const calls = [], minted = [];
  async function fetchImpl(url, options) {
    const parsed = new URL(url), key = `${options.method} ${parsed.pathname}`;
    calls.push({ origin: parsed.origin, method: options.method, key, search: parsed.search });
    if (key === 'GET /app') return reply({ id: APP_ID });
    if (key === `POST /app/installations/${INSTALLATION_ID}/access_tokens`) { minted.push(JSON.parse(options.body)); return reply(tokenReply(Date.parse('2026-10-21T00:00:00Z'))); }
    if (key === 'GET /installation/repositories') return reply({ total_count: 1, repositories: [{ id: REPO_ID, full_name: REPO }] });
    const route = routes[key];
    if (typeof route === 'function') return route(parsed);
    if (route) return reply(route);
    return reply({ message: 'Not Found' }, 404);
  }
  const port = createGitHubChecksPort({ repository: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALLATION_ID,
    privateKeyProvider: async () => privateKey, fetchImpl, clock: () => Date.parse('2026-10-21T00:00:00Z'), sleep: async () => {} });
  return { port, calls, minted };
}
const TREE = 'c'.repeat(40);

test('readGitCommit returns the commit message (PLAN-85203b96: the drill trailer); a reply without one gives null', async () => {
  const withMessage = readGithub({ [`GET /repos/${REPO}/git/commits/${HEAD}`]: { sha: HEAD, tree: { sha: TREE }, parents: [{ sha: BASE }],
    message: 'fix: x\n\nWhimwren-Drill: batch-lease-expiry\n' } });
  assert.deepEqual(await withMessage.port.readGitCommit(HEAD), { sha: HEAD, tree: TREE, parents: [BASE],
    message: 'fix: x\n\nWhimwren-Drill: batch-lease-expiry\n' });
  const without = readGithub({ [`GET /repos/${REPO}/git/commits/${HEAD}`]: { sha: HEAD, tree: { sha: TREE }, parents: [{ sha: BASE }] } });
  assert.deepEqual(await without.port.readGitCommit(HEAD), { sha: HEAD, tree: TREE, parents: [BASE], message: null });
});

test('merge-train reads are normalized GET requests on the fixed origin with the unchanged token scope', async () => {
  const fake = readGithub({
    [`GET /repos/${REPO}/branches/main`]: { name: 'main', commit: { sha: BASE } },
    [`GET /repos/${REPO}/compare/${BASE}...${HEAD}`]: { status: 'ahead', ahead_by: 2, behind_by: 0, base_commit: { sha: BASE }, merge_base_commit: { sha: BASE }, files: [] },
    [`GET /repos/${REPO}/git/commits/${HEAD}`]: { sha: HEAD, tree: { sha: TREE }, parents: [{ sha: BASE }] },
  });
  const { port } = fake;
  assert.deepEqual(await port.readBranchHead('main'), { name: 'main', sha: BASE });
  assert.deepEqual(await port.readCompare(BASE, HEAD), { baseSha: BASE, headSha: HEAD, status: 'ahead', aheadBy: 2, behindBy: 0, mergeBaseSha: BASE });
  assert.deepEqual(await port.readGitCommit(HEAD), { sha: HEAD, tree: TREE, parents: [BASE], message: null });
  const reads = fake.calls.filter(call => call.key.startsWith(`GET /repos/${REPO}/`));
  assert.ok(fake.calls.every(call => call.origin === 'https://api.github.com'));
  assert.ok(reads.every(call => call.method === 'GET'));
  assert.equal(reads.find(call => call.key.includes('/compare/')).search, '?per_page=1');
  assert.deepEqual(fake.minted, [{ repository_ids: [REPO_ID], permissions: { checks: 'write', contents: 'read', pull_requests: 'read' } }]);
});

test('merge-train reads refuse mismatched replies', async () => {
  const cases = [
    [`GET /repos/${REPO}/git/commits/${HEAD}`, () => reply({ sha: BASE, tree: { sha: TREE }, parents: [] }), port => port.readGitCommit(HEAD), 'invalid_commit_reply'],
    [`GET /repos/${REPO}/compare/${BASE}...${HEAD}`, () => reply({ status: 'ahead', ahead_by: 1, behind_by: 0, base_commit: { sha: HEAD }, merge_base_commit: { sha: BASE } }), port => port.readCompare(BASE, HEAD), 'invalid_compare_reply'],
    [`GET /repos/${REPO}/branches/main`, () => reply({ name: 'other', commit: { sha: BASE } }), port => port.readBranchHead('main'), 'invalid_branch_reply'],
  ];
  for (const [key, route, call, code] of cases) {
    const fake = readGithub({ [key]: route });
    await assert.rejects(call(fake.port), { code }, code);
  }
});

test('merge-train read arguments are validated before any request', async () => {
  const fake = readGithub();
  for (const [call, code] of [[port => port.readCompare('main', HEAD), 'invalid_compare'],
    [port => port.readGitCommit(HEAD.toUpperCase()), 'invalid_commit'], [port => port.readBranchHead('../main'), 'invalid_branch']]) await assert.rejects(call(fake.port), { code }, code);
  assert.equal(fake.calls.length, 0);
});

// Step 3c-2a (design v0.5 §5.7): the PR's base.sha is compared with T only for a job that tests the head. A train front
// batch (testSha != headSha) takes whatever base.sha GitHub reports, the same on both reads; a v1 job (no testSha) and a
// job whose S is the head stay exact.
test('readChangedPaths: base.sha is a fact for a train front batch only, and both reads must agree', async () => {
  const MOVED = '9'.repeat(40), S = '4'.repeat(40);
  const moved = sha => reply({ ...pr, base: { ...pr.base, sha } });
  const front = { ...job, testSha: S };
  const ok = await github({ faults: { [prKey]: [moved(MOVED), moved(MOVED)] } }).port().readChangedPaths(front);
  assert.deepEqual([ok.baseSha, ok.paths], [BASE, ['a.txt']], 'the packet still names the batch base T');
  await assert.rejects(github({ faults: { [prKey]: [moved(MOVED), moved('8'.repeat(40))] } }).port().readChangedPaths(front), { code: 'pr_subject_changed' });
  await assert.rejects(github({ faults: { [prKey]: [moved('X'.repeat(40))] } }).port().readChangedPaths(front), { code: 'pr_subject_changed' });
  for (const exact of [job, { ...job, testSha: HEAD }, { ...job, testSha: null }]) {
    await assert.rejects(github({ faults: { [prKey]: [moved(MOVED)] } }).port().readChangedPaths(exact), { code: 'pr_subject_changed' });
    assert.deepEqual((await github().port().readChangedPaths(exact)).paths, ['a.txt']);
  }
});

// bc982192 (C3, plan 戊): a port built for a stage of a batch stamped push (batch-route.json) also takes GitHub's base.sha as a fact for an
// S = H job of the v2 contract (the batch runs on the merge base of its head and main; stage 1 proves it on main); both reads must still
// agree. A v1 job, and every port without the stamp (stages 2-7, github-merge, a broken channel), stay exactly as above.
test('readChangedPaths (bc982192): the batch route push also makes base.sha a fact for an S = H v2 job; no route: exact', async () => {
  const MOVED = '9'.repeat(40);
  const moved = sha => reply({ ...pr, base: { ...pr.base, sha } });
  const sh = { ...job, testSha: HEAD };
  const ok = await github({ faults: { [prKey]: [moved(MOVED), moved(MOVED)] } }).port({ batchRoute: 'push' }).readChangedPaths(sh);
  assert.deepEqual([ok.baseSha, ok.paths], [BASE, ['a.txt']]);
  await assert.rejects(github({ faults: { [prKey]: [moved(MOVED), moved('8'.repeat(40))] } }).port({ batchRoute: 'push' }).readChangedPaths(sh), { code: 'pr_subject_changed' });
  await assert.rejects(github({ faults: { [prKey]: [moved('X'.repeat(40))] } }).port({ batchRoute: 'push' }).readChangedPaths(sh), { code: 'pr_subject_changed' });
  for (const exact of [job, { ...job, testSha: null }]) await assert.rejects(github({ faults: { [prKey]: [moved(MOVED)] } }).port({ batchRoute: 'push' }).readChangedPaths(exact), { code: 'pr_subject_changed' });
  for (const batchRoute of [null, undefined, 'github-merge', 'PUSH', true])
    await assert.rejects(github({ faults: { [prKey]: [moved(MOVED)] } }).port({ batchRoute }).readChangedPaths(sh), { code: 'pr_subject_changed' }, String(batchRoute));
});

// ---- Generation 11 (resident DESIGN 55): a 5xx answer to a write is read back, never sent again ----

test('a 502 to the check POST after GitHub stored the run: the read-back returns that copy, nothing is sent twice', async () => {
  const landed = state => { state.checks.push({ ...publication, id: state.nextId++, app: { id: APP_ID } }); return reply({ message: 'Bad Gateway' }, 502); };
  const fake = github({ faults: { [postKey]: [landed] } });
  assert.equal((await fake.port().createCheck(publication)).external_id, publication.external_id);
  assert.equal(fake.calls[postKey], 1);
  assert.equal(fake.calls[listKey], 1);
  assert.equal(fake.state.checks.length, 1);
});

test('a 503 to the check POST when nothing was stored: read back, never sent again, the 503 stands', async () => {
  for (const status of [500, 502, 503, 504]) {
    const fake = github({ faults: { [postKey]: [reply({}, status)] } });
    await assert.rejects(fake.port().createCheck(publication), { code: `github_http_${status}` });
    assert.equal(fake.calls[postKey], 1, String(status));
    assert.ok(fake.calls[listKey] >= 1, String(status));
    assert.equal(fake.state.checks.length, 0);
  }
});

test('a 504 to the revocation PATCH: applied -> the read-back returns it; not applied -> never patched twice', async () => {
  const applied = state => { Object.assign(state.checks[0], revocation); return reply({}, 504); };
  const fake = github({ checks: [ours()], faults: { [patchKey]: [applied] } });
  assert.equal((await fake.port().revokeCheck(600, revocation)).conclusion, 'failure');
  assert.equal(fake.calls[patchKey], 1);
  const pending = github({ checks: [ours()], faults: { [patchKey]: [reply({}, 504)] } });
  await assert.rejects(pending.port().revokeCheck(600, revocation), { code: 'github_http_504' });
  assert.equal(pending.calls[patchKey], 1);
  assert.equal(pending.state.checks[0].conclusion, 'success');
});

test('other statuses of a write stay final without a read-back; a read-back that fails keeps the 5xx', async () => {
  for (const status of [400, 401, 403, 404, 409, 422, 429, 501]) {
    const fake = github({ faults: { [postKey]: [reply({}, status)] } });
    await assert.rejects(fake.port().createCheck(publication), { code: `github_http_${status}` });
    assert.equal(fake.calls[listKey], undefined, String(status));
  }
  const blind = github({ faults: { [postKey]: [reply({}, 502)], [listKey]: [reply({}, 500)] } });
  await assert.rejects(blind.port().createCheck(publication), { code: 'github_http_502' });
  assert.equal(blind.calls[postKey], 1);
});

test('a 504 to the check POST whose run shows up only at the second read-back is taken, never sent again (review MINOR-5)', async () => {
  let reads = 0;
  const late = state => { reads += 1; if (reads === 2) state.checks.push({ ...publication, id: state.nextId++, app: { id: APP_ID } }); return null; };
  const fake = github({ faults: { [postKey]: [reply({}, 504)], [listKey]: [late, late, late] } });
  assert.equal((await fake.port().createCheck(publication)).external_id, publication.external_id);
  assert.equal(fake.calls[postKey], 1);
  assert.equal(fake.calls[listKey], 2);
});

test('a 5xx to a POST that is a read (the installation-token mint) is sent again like a cut connection (review MINOR-6)', async () => {
  const mintKey = `POST /app/installations/${INSTALLATION_ID}/access_tokens`;
  const fake = github({ faults: { [mintKey]: [reply({}, 502)] } });
  assert.equal((await fake.port().readPullRequest(7)).number, 7);
  assert.equal(fake.calls[mintKey], 2);
});

// PR-B (PLAN-ji2-gaps-20261201 §1): the train reads S runs as the executor App the caller passed, supports retried attempts
// and returns the run's status/attempt/triggering actor for the recovery row. Before the fix these are train_run_unconfirmed.
const TRAIN_WORKFLOW = '.github/workflows/clued-required-tests.yml';
const NEW_TRAIN_WORKFLOW = '.github/workflows/whimwren-required-tests.yml';
const WINDOWS_TRAIN_WORKFLOW = '.github/workflows/clued-required-tests-windows.yml';
function actionsTrainPort({ actorLogin, runAttempt = 2, trainActorLogin, stagingAttempt = 1, headBranch = 'clued-train/staging',
  runPath = TRAIN_WORKFLOW, stagingCounts = { [TRAIN_WORKFLOW]: 1, [NEW_TRAIN_WORKFLOW]: 0 }, missing = [] } = {}) {
  const calls = [];
  const actionsRequest = async (route) => {
    calls.push(route);
    const parsed = new URL(route, 'https://api.github.com');
    if (parsed.pathname === '/actions/runs/11') {
      return { id: 11, run_attempt: runAttempt, head_sha: HEAD, event: 'push', head_branch: headBranch,
        path: runPath, status: 'completed', actor: { login: actorLogin ?? 'clued-ci-checks-turing-20261018[bot]', id: 337003645 },
        triggering_actor: { id: runAttempt >= 2 ? 41898282 : 337003645 } };
    }
    if (parsed.pathname === '/actions/runs/11/attempts/2/jobs') {
      return { total_count: 1, jobs: [{ run_id: 11, run_attempt: 2, head_sha: HEAD, name: 'ci-suites',
        check_run_url: `https://api.github.com/repos/${REPO}/check-runs/71`, status: 'completed', conclusion: 'success', steps: [] }] };
    }
    const runsMatch = /^\/actions\/workflows\/([^/]+)\/runs$/.exec(parsed.pathname);
    if (runsMatch) {
      const file = '.github/workflows/' + runsMatch[1];
      // 托管 Actions 端口对不存在的工作流文件的报法（whimwren-train-hosted.mjs actionsPort）：只有 status，没有 code。
      if (missing.includes(file)) throw Object.assign(new Error('actions_github_404'), { status: 404 });
      const count = stagingCounts[file] ?? 0;
      const workflow_runs = [];
      for (let n = 0; n < count; n++) workflow_runs.push({ id: 11 + n, run_attempt: stagingAttempt, head_sha: HEAD,
        path: file, event: 'push', head_branch: headBranch });
      return { total_count: count, workflow_runs };
    }
    throw new Error(`unexpected actions route ${route}`);
  };
  const port = createGitHubChecksPort({ repository: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALLATION_ID,
    privateKeyProvider: async () => privateKey, fetchImpl: async () => assert.fail('no App request expected'), actionsRequest,
    ...(trainActorLogin ? { trainActorLogin } : {}) });
  return { port, calls };
}

test('readTrainRun accepts the hosted executor actor, attempt 2, and returns status/attempt/triggering actor', async () => {
  const { port } = actionsTrainPort({ actorLogin: 'clued-admission[bot]', trainActorLogin: 'clued-admission[bot]' });
  const run = await port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW });
  assert.equal(run.runAttempt, 2);
  assert.equal(run.status, 'completed');
  assert.equal(run.triggeringActorId, 41898282);
  assert.equal(run.jobs.length, 1);
});

test('readTrainRun still refuses an S run whose actor is not the caller the port was built for', async () => {
  const { port } = actionsTrainPort({ actorLogin: 'clued-admission[bot]' });
  await assert.rejects(port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW }),
    { code: 'train_run_unconfirmed' });
});

// Whimwren 改名 B7（App 登录名双认）：App 改名后 run.actor.login 会变。节点列车（默认）认 App 5368905 的新旧两个登录名，
// 托管列车认 App 5164952 的新旧两个登录名；第三个名字、另一个 App 的名字都拒。修前红：新名报 train_run_unconfirmed。
test('B7 双登录名：节点列车默认收 clued-ci-checks-turing / whimwren-ci-checks-turing 两个登录名，第三个名字拒', async () => {
  assert.deepEqual([...NODE_TRAIN_ACTOR_LOGINS], ['clued-ci-checks-turing-20261018[bot]', 'whimwren-ci-checks-turing-20261018[bot]']);
  for (const actorLogin of NODE_TRAIN_ACTOR_LOGINS) {
    const { port } = actionsTrainPort({ actorLogin });
    assert.equal((await port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW })).runAttempt, 2, actorLogin);
  }
  for (const actorLogin of ['whimwren-ci-checks-turing-20261019[bot]', 'whimwren-ci-checks-turing-20261018', 'clued-admission[bot]',
    'whimwren-admission[bot]']) {
    const { port } = actionsTrainPort({ actorLogin });
    await assert.rejects(port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW }),
      { code: 'train_run_unconfirmed' }, actorLogin);
  }
});

test('B7 双登录名：托管列车传 HOSTED_TRAIN_ACTOR_LOGINS，收 clued-admission / whimwren-admission，第三个名字和节点 App 的名字拒', async () => {
  assert.deepEqual([...HOSTED_TRAIN_ACTOR_LOGINS], ['clued-admission[bot]', 'whimwren-admission[bot]']);
  for (const actorLogin of HOSTED_TRAIN_ACTOR_LOGINS) {
    const { port } = actionsTrainPort({ actorLogin, trainActorLogin: HOSTED_TRAIN_ACTOR_LOGINS });
    assert.equal((await port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW })).runAttempt, 2, actorLogin);
  }
  for (const actorLogin of ['whimwren-admissions[bot]', 'kooyumi-admission[bot]', ...NODE_TRAIN_ACTOR_LOGINS]) {
    const { port } = actionsTrainPort({ actorLogin, trainActorLogin: HOSTED_TRAIN_ACTOR_LOGINS });
    await assert.rejects(port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW }),
      { code: 'train_run_unconfirmed' }, actorLogin);
  }
});

test('B7 双登录名：trainActorLogin 只收非空字符串或非空的字符串数组', () => {
  for (const trainActorLogin of [[], [''], ['ok[bot]', 7], 7, {}, ''])
    assert.throws(() => createGitHubChecksPort({ repository: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALLATION_ID,
      privateKeyProvider: async () => privateKey, fetchImpl: async () => assert.fail('no request'), trainActorLogin }),
      { code: 'invalid_checks_configuration' }, JSON.stringify(trainActorLogin));
});

test('readTrainStagingRun accepts a retried run attempt', async () => {
  const { port } = actionsTrainPort({ stagingAttempt: 2 });
  assert.equal(await port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW }), 11);
});

// Hosted fallback (PLAN-train-hosted-fallback-20261205 2.3): a batch whose S went to clued-train/staging-hosted reads and confirms its
// run on that branch; any other branch is still refused. Before the fix the hosted run is train_run_unconfirmed.
test('readTrainRun accepts a run on clued-train/staging-hosted and refuses clued-train/other', async () => {
  const hosted = actionsTrainPort({ headBranch: 'clued-train/staging-hosted' });
  assert.equal((await hosted.port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW })).runAttempt, 2);
  const other = actionsTrainPort({ headBranch: 'clued-train/other' });
  await assert.rejects(other.port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW }),
    { code: 'train_run_unconfirmed' });
});

test('readTrainStagingRun reads the branch it is given, only the two train branches, and confirms the run is on it', async () => {
  const hosted = actionsTrainPort({ headBranch: 'clued-train/staging-hosted' });
  assert.equal(await hosted.port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW, branch: 'clued-train/staging-hosted' }), 11);
  assert.equal(new URL(hosted.calls.at(-1), 'https://api.github.com').searchParams.get('branch'), 'clued-train/staging-hosted');
  await assert.rejects(hosted.port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW }), { code: 'train_run_unconfirmed' },
    'no branch is clued-train/staging: a staging-hosted run does not answer for it');
  await assert.rejects(hosted.port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW, branch: 'clued-train/other' }),
    { code: 'invalid_train_run' });
  const staging = actionsTrainPort();
  assert.equal(await staging.port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW }), 11);
  assert.equal(new URL(staging.calls.at(-1), 'https://api.github.com').searchParams.get('branch'), 'clued-train/staging');
});

// Whimwren 改名 B4 批三 PR-α（双认）：新旧两条暂存工作流都认，查运行两个文件都查、合计恰一条；同一批运行只落在一个文件名下。
// 修前红：readTrainRun/readTrainStagingRun 只认旧路径，新路径报 invalid_train_run / total_count=0 → train_run_unconfirmed，歧义也查不出来。
test('双认：readTrainRun 接受 whimwren-required-tests.yml 下的运行，并返回观测到的 path', async () => {
  const { port } = actionsTrainPort({ runPath: NEW_TRAIN_WORKFLOW });
  const run = await port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: NEW_TRAIN_WORKFLOW });
  assert.equal(run.runAttempt, 2);
  assert.equal(run.path, NEW_TRAIN_WORKFLOW);
  // 按旧名调用、运行已在新名下：同一平台的允许集合内，照样认，返回的还是观测到的路径。
  const fallback = await port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: TRAIN_WORKFLOW });
  assert.equal(fallback.path, NEW_TRAIN_WORKFLOW);
  // 不是这两个平台的路径仍是 invalid_train_run；别的平台的允许集合里没有它，仍是 train_run_unconfirmed。
  await assert.rejects(port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: '.github/workflows/other.yml' }),
    { code: 'invalid_train_run' });
  await assert.rejects(port.readTrainRun({ runId: 11, attempt: 2, testSha: HEAD, workflow: WINDOWS_TRAIN_WORKFLOW }),
    { code: 'train_run_unconfirmed' });
});

test('双认：readTrainStagingRun 在新文件名下恰有 1 条运行时返回它（旧文件 0 条）', async () => {
  const { port, calls } = actionsTrainPort({ runPath: NEW_TRAIN_WORKFLOW, stagingCounts: { [TRAIN_WORKFLOW]: 0, [NEW_TRAIN_WORKFLOW]: 1 } });
  assert.equal(await port.readTrainStagingRun({ testSha: HEAD, workflow: NEW_TRAIN_WORKFLOW }), 11);
  assert.equal(await port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW }), 11);
  assert.ok(calls.some(route => route.includes('/actions/workflows/whimwren-required-tests.yml/runs')));
  assert.ok(calls.some(route => route.includes('/actions/workflows/clued-required-tests.yml/runs')));
});

// 审查 M1：托管端口对不存在的新文件抛 actions_github_404（只带 status）。修前红：只认 code github_http_404，
// 这个错误逃出去，托管列车登记不上必需运行。非 404 的错误照抛。
test('双认：托管端口形状的 404（新文件不存在）按没有运行跳过，旧文件的运行照常返回；500 照抛', async () => {
  const { port } = actionsTrainPort({ missing: [NEW_TRAIN_WORKFLOW] });
  assert.equal(await port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW }), 11);
  assert.equal(await port.readTrainStagingRun({ testSha: HEAD, workflow: NEW_TRAIN_WORKFLOW }), 11);
  const after = actionsTrainPort({ runPath: NEW_TRAIN_WORKFLOW, stagingCounts: { [NEW_TRAIN_WORKFLOW]: 1 }, missing: [TRAIN_WORKFLOW] });
  assert.equal(await after.port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW }), 11, 'PR-β 后旧文件 404 同样跳过');
  const broken = createGitHubChecksPort({ repository: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALLATION_ID,
    privateKeyProvider: async () => privateKey, fetchImpl: async () => assert.fail('no App request expected'),
    actionsRequest: async () => { throw Object.assign(new Error('actions_github_500'), { status: 500 }); } });
  await assert.rejects(broken.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW }), /actions_github_500/);
});

test('双认：新旧文件各 1 条运行时判歧义（train_run_unconfirmed）', async () => {
  const { port } = actionsTrainPort({ runPath: NEW_TRAIN_WORKFLOW, stagingCounts: { [TRAIN_WORKFLOW]: 1, [NEW_TRAIN_WORKFLOW]: 1 } });
  await assert.rejects(port.readTrainStagingRun({ testSha: HEAD, workflow: TRAIN_WORKFLOW }), { code: 'train_run_unconfirmed' });
  await assert.rejects(port.readTrainStagingRun({ testSha: HEAD, workflow: NEW_TRAIN_WORKFLOW }), { code: 'train_run_unconfirmed' });
});

// 辛③ 名单隐藏那一支（readRuleBypass）：GitHub 只给能编辑规则集的调用者看 bypass 名单，隐藏时 current_user_can_bypass
// 就是全部答案；名单存在时原样返回；超过一页（>100 条）拒绝，从不猜测。修前红：第一条断言处抛 invalid_ruleset_reply
// （旧写法要求 body.bypass_actors 必须是数组，名单隐藏直接判坏回复）。
test('readRuleBypass: 名单隐藏时回答 current_user_can_bypass，名单原样返回，超过一页拒绝', async () => {
  const RS = 321, key = `GET /repos/${REPO}/rulesets/${RS}`;
  const actor = { actor_id: APP_ID, actor_type: 'Integration', bypass_mode: 'always' };
  const fake = github({ faults: { [key]: [
    reply({ id: RS, current_user_can_bypass: 'always' }),
    reply({ id: RS, current_user_can_bypass: 'always', bypass_actors: [actor] }),
    reply({ id: RS, bypass_actors: Array.from({ length: 101 }, () => actor) }),
  ] } });
  const port = fake.port();
  assert.deepEqual(await port.readRuleBypass(RS), { hidden: true, can: 'always' });
  assert.deepEqual(await port.readRuleBypass(RS), [actor]);
  await assert.rejects(port.readRuleBypass(RS), { code: 'invalid_ruleset_reply' });
});

// 块 C（PLAN-train-f-leftovers-20261203 项 C）：评论端口删除，本模块没有任何一个端口写 PR 评论（上车门、退回、认领到期只写
// kooyumi-train-status）。修前红：评论标记仍导出、托管执行者端口仍有 upsertBoardingComment。
import * as githubSrc from '../src/github.mjs';

test('块 C：没有评论端口——不导出评论标记，托管执行者端口也没有 upsertBoardingComment', () => {
  assert.equal(githubSrc.BOARDING_COMMENT_MARKER, undefined);
  assert.equal(githubSrc.RELEASE_COMMENT_MARKER, undefined);
  const port = github({ faults: {} }).port({ appId: 5164952, hostedExecutor: true, includeCommentWrite: true });
  assert.equal(port.upsertBoardingComment, undefined);
});

// 块 H（任务 1c677eab，12-03 #1475 现场缺陷）：带条件的运行列表会滞后（同一 head 的 clued-boarding 运行 30 分钟后
// 仍 total_count 0），而 `GET /commits/<sha>/check-runs` 立刻就有它的作业。readHeadWorkflowJobs 因此在带条件列表之外
// 从该 head 的检查运行取运行号，两路取并集。
const BOARDING_WORKFLOW = '.github/workflows/clued-boarding.yml';
const runRow = (id, runNumber, extra = {}) => ({ id, run_number: runNumber, run_attempt: 1, head_sha: HEAD,
  event: 'pull_request', path: BOARDING_WORKFLOW, ...extra });
const jobRow = (runId, name, conclusion) => ({ run_id: runId, name, status: 'completed', conclusion });
// 照上面 actionsTrainPort 的构造法：Actions 读全部走 actionsRequest 假实现，App 的请求一个都不该有。
function headJobsPort({ listRuns = [], runs = {}, jobs = {}, missing = [], failing = [] } = {}) {
  const calls = [];
  const actionsRequest = async (route) => {
    calls.push(route);
    const parsed = new URL(route, 'https://api.github.com');
    if (parsed.pathname === '/actions/workflows/clued-boarding.yml/runs') return { total_count: listRuns.length, workflow_runs: listRuns };
    const listed = parsed.pathname.match(/^\/actions\/workflows\/([^/]+)\/runs$/)?.[1];
    if (listed && missing.includes(listed)) throw Object.assign(new Error('actions_github_404'), { status: 404 });
    if (listed && failing.includes(listed)) throw Object.assign(new Error('actions_github_502'), { status: 502 });
    const one = parsed.pathname.match(/^\/actions\/runs\/(\d+)$/);
    if (one && Object.hasOwn(runs, one[1])) {
      const answer = runs[one[1]];
      if (answer instanceof Error) throw answer;
      return answer;
    }
    const attempt = parsed.pathname.match(/^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/);
    if (attempt && Object.hasOwn(jobs, attempt[1])) return jobs[attempt[1]];
    throw new Error(`unexpected actions route ${route}`);
  };
  const port = createGitHubChecksPort({ repository: REPO, repositoryId: REPO_ID, appId: APP_ID, installationId: INSTALLATION_ID,
    privateKeyProvider: async () => privateKey, fetchImpl: async () => assert.fail('no App request expected'), actionsRequest });
  return { port, calls };
}

test('H-a 带条件列表空转滞后时，从该 head 的检查运行找到运行号，作业照常读到（修前红：runs[workflow] 为 null）', async () => {
  const { port, calls } = headJobsPort({
    listRuns: [],
    runs: { 7: runRow(7, 3) },
    jobs: { 7: { total_count: 1, jobs: [jobRow(7, 'gitleaks', 'success')] } },
  });
  const checks = [{ app: { id: 15368 }, head_sha: HEAD, details_url: `https://github.com/${REPO}/actions/runs/7/job/71` },
    { app: { id: 99 }, head_sha: HEAD, details_url: `https://github.com/${REPO}/actions/runs/8/job/81` }];
  const result = await port.readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW], checks });
  assert.ok(result.runs[BOARDING_WORKFLOW], '运行是通过它的检查运行找到的');
  assert.equal(result.runs[BOARDING_WORKFLOW].runNumber, 3);
  assert.deepEqual(result.runs[BOARDING_WORKFLOW].jobs, [{ name: 'gitleaks', status: 'completed', conclusion: 'success', id: null, url: null }]);
  assert.equal(calls.filter(route => route.includes('check-runs') || route === '/actions/runs/8').length, 0,
    '检查运行由调用方传入，不另读；别的 App 的检查运行不算');
});

test('H-b 两路都有时取 run_number 大的；别的工作流的运行不收', async () => {
  const { port } = headJobsPort({
    listRuns: [runRow(5, 2)],
    runs: { 9: runRow(9, 5), 11: runRow(11, 9, { path: '.github/workflows/clued-required-tests.yml' }) },
    jobs: { 5: { total_count: 1, jobs: [jobRow(5, 'gitleaks', 'failure')] },
      9: { total_count: 1, jobs: [jobRow(9, 'gitleaks', 'success')] } },
  });
  const checks = [{ app: { id: 15368 }, head_sha: HEAD, details_url: `https://github.com/${REPO}/actions/runs/9/job/72` },
    { app: { id: 15368 }, head_sha: HEAD, details_url: `https://github.com/${REPO}/actions/runs/11/job/73` }];
  const result = await port.readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW], checks });
  assert.equal(result.runs[BOARDING_WORKFLOW].runNumber, 5, '取两路里 run_number 大的那个');
  assert.deepEqual(result.runs[BOARDING_WORKFLOW].jobs, [{ name: 'gitleaks', status: 'completed', conclusion: 'success', id: null, url: null }]);
});

test('H-c 单个运行 404 就跳过，结果与只有列表时相同', async () => {
  const listOnly = { listRuns: [runRow(5, 2)], runs: { 5: runRow(5, 2) },
    jobs: { 5: { total_count: 1, jobs: [jobRow(5, 'gitleaks', 'success')] } } };
  const gone = { ...listOnly,
    runs: { 5: runRow(5, 2), 9: Object.assign(new Error('github_http_404'), { code: 'github_http_404' }) } };
  const a = await headJobsPort(listOnly).port.readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW] });
  const b = await headJobsPort(gone).port.readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW],
    checks: [{ app: { id: 15368 }, head_sha: HEAD, details_url: `https://github.com/${REPO}/actions/runs/9/job/72` }] });
  assert.deepEqual(b, a, '404 的运行被跳过，答案与只有列表时一致');
});

// 审查 M2（B4 批三 PR-α 双认）：上车门把新旧两个文件名都传进来，此刻新文件不存在，托管端口答 404（只带 status）。
// 修前红：readHeadWorkflowJobs 不处理 404，整次读抛错，托管上车门对每个成员都判未就绪。别的错误照抛。
test('双认：上车门读作业时，不存在的别名文件按没有运行（null），旧文件的作业照常读到；502 照抛', async () => {
  const NEW_BOARDING = '.github/workflows/whimwren-boarding.yml';
  const world = { listRuns: [runRow(5, 2)], jobs: { 5: { total_count: 1, jobs: [jobRow(5, 'gitleaks', 'success')] } } };
  const result = await headJobsPort({ ...world, missing: ['whimwren-boarding.yml'] }).port
    .readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW, NEW_BOARDING] });
  assert.equal(result.runs[NEW_BOARDING], null);
  assert.equal(result.runs[BOARDING_WORKFLOW].runNumber, 2);
  await assert.rejects(headJobsPort({ ...world, failing: ['whimwren-boarding.yml'] }).port
    .readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW, NEW_BOARDING] }), /actions_github_502/);
});

// T6（任务 caa4e357，D:/w/tmp/PLAN-gate-red-train-verdict-20261204.md §2.1 第 1 行）：readHeadWorkflowJobs 带回运行标识
// （runId、runAttempt）与作业标识（id、html_url → url），上车门判红时把红的运行与作业带回列车状态检查。修前红：运行没有
// runId / runAttempt，作业没有 id / url。已有字段与顺序不动。
test('T6 readHeadWorkflowJobs 带回 runId、runAttempt 与作业 id、url', async () => {
  const jobUrl = `https://github.com/${REPO}/actions/runs/7/attempts/2/job/71`;
  const { port } = headJobsPort({
    listRuns: [runRow(7, 3, { run_attempt: 2 })],
    jobs: { 7: { total_count: 1, jobs: [{ run_id: 7, name: 'affected-tests', status: 'completed', conclusion: 'failure',
      id: 71, html_url: jobUrl }] } },
  });
  const result = await port.readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW] });
  const run = result.runs[BOARDING_WORKFLOW];
  assert.deepEqual([run.event, run.runNumber], ['pull_request', 3], '已有字段与顺序不动');
  assert.deepEqual([run.runId, run.runAttempt], [7, 2]);
  assert.deepEqual(run.jobs, [{ name: 'affected-tests', status: 'completed', conclusion: 'failure', id: 71, url: jobUrl }]);
  const bare = await headJobsPort({ listRuns: [runRow(5, 2)], jobs: { 5: { total_count: 1, jobs: [jobRow(5, 'gitleaks', 'success')] } } })
    .port.readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW] });
  assert.deepEqual(bare.runs[BOARDING_WORKFLOW].jobs, [{ name: 'gitleaks', status: 'completed', conclusion: 'success', id: null, url: null }],
    '作业没带 id / html_url 时补 null');
});

// 任务 fad5fe9b（PLAN-fad5fe9b-batching-20261212 §3 方案(b)）：作业带出 GitHub 的 started_at → startedAt，列车组批前
// 要知道成员上车门轻检查开跑多久了。修前红：作业对象没有 startedAt。已有字段与顺序不动；作业没带 started_at 时不带这个键。
test('T6b readHeadWorkflowJobs 的作业带出 startedAt；原始作业没有 started_at 时不带这个键', async () => {
  const jobUrl = `https://github.com/${REPO}/actions/runs/7/attempts/2/job/71`;
  const { port } = headJobsPort({
    listRuns: [runRow(7, 3, { run_attempt: 2 })],
    jobs: { 7: { total_count: 2, jobs: [
      { run_id: 7, name: 'affected-tests', status: 'in_progress', conclusion: null, id: 71, html_url: jobUrl,
        started_at: '2026-12-12T03:00:00Z' },
      { run_id: 7, name: 'gitleaks', status: 'queued', conclusion: null, id: 72 }] } },
  });
  const result = await port.readHeadWorkflowJobs({ headSha: HEAD, workflows: [BOARDING_WORKFLOW] });
  const run = result.runs[BOARDING_WORKFLOW];
  const started = run.jobs.find(job => job.name === 'affected-tests');
  assert.equal(started.startedAt, '2026-12-12T03:00:00Z', '作业带出 started_at');
  assert.deepEqual([started.name, started.status, started.conclusion, started.id, started.url],
    ['affected-tests', 'in_progress', null, 71, jobUrl], '已有字段不动');
  const bare = run.jobs.find(job => job.name === 'gitleaks');
  assert.equal(Object.hasOwn(bare, 'startedAt'), false, '原始作业没有 started_at 时返回对象里没有 startedAt 这个键');
});

// 块 V1（任务 ab7ceb75，PLAN-train-verdict-on-pr-20261203 §2.1）：列车状态检查 kooyumi-train-status 的端口。按 external_id（PR 号＋head）
// 认本 PR 的那几条、读 id 最大的一条；最新一条未完成就 PATCH 它，已完成或没有就 POST 新的一条（带 head_sha）。只有托管执行者有这个端口。
// 修前红：端口没有 readTrainStatus / upsertTrainStatus。
test('列车状态检查端口：无则 POST、未完成则 PATCH 最新一条、已完成则 POST 新的；别的 PR 的不认；非托管拒', async () => {
  const HOSTED = 5164952, STATUS = 'whimwren-train-status';
  assert.equal(githubSrc.TRAIN_STATUS_CHECK_NAME, STATUS);
  const ext = n => githubSrc.trainStatusExternalId(n, HEAD);
  assert.equal(ext(7), `clued-train:v1:pr:7:head:${HEAD}`);
  const row = (id, n, status, extra = {}) => ({ id, name: STATUS, head_sha: HEAD, status, conclusion: status === 'completed' ? 'failure' : null,
    app: { id: HOSTED }, external_id: ext(n), output: { title: `t${id}`, summary: `s${id}`, text: `{"v":1,"id":${id}}` }, ...extra });
  const hosted = checks => {
    const f = github({ checks, faults: { 'GET /app': [reply({ id: HOSTED })] } });
    return { f, port: f.port({ appId: HOSTED, hostedExecutor: true }) };
  };
  const write = { pr: 7, headSha: HEAD, status: 'in_progress', title: '在批：合成中', summary: '**现在**：在批', text: '{"v":1}',
    detailsUrl: `https://github.com/${REPO}/actions/runs/9/attempts/1` };

  // 没有：POST，带 head_sha、名字、external_id、details_url，不带 conclusion。
  const none = hosted([]);
  assert.equal(await none.port.readTrainStatus({ pr: 7, headSha: HEAD }), null);
  assert.deepEqual(await none.port.upsertTrainStatus(write), { changed: true, id: 500, method: 'POST' });
  const posted = none.f.state.checks.at(-1);
  assert.deepEqual([posted.name, posted.head_sha, posted.external_id, posted.status, posted.conclusion, posted.details_url, posted.output.title],
    [STATUS, HEAD, ext(7), 'in_progress', undefined, write.detailsUrl, write.title]);

  // 最新一条（id 最大）未完成：PATCH 它；别的 PR 的那条（id 更大）不认。
  const open = hosted([row(600, 7, 'completed'), row(601, 7, 'queued'), row(700, 8, 'queued')]);
  const current = await open.port.readTrainStatus({ pr: 7, headSha: HEAD });
  assert.deepEqual(current, { id: 601, status: 'queued', conclusion: null, title: 't601', summary: 's601', text: '{"v":1,"id":601}', detailsUrl: null });
  assert.deepEqual(await open.port.upsertTrainStatus({ ...write, status: 'completed', conclusion: 'failure', current }),
    { changed: true, id: 601, method: 'PATCH' });
  const patched = open.f.state.checks.find(check => check.id === 601);
  assert.deepEqual([patched.status, patched.conclusion, typeof patched.completed_at], ['completed', 'failure', 'string']);
  assert.equal(open.f.calls[`PATCH /repos/${REPO}/check-runs/601`], 1);
  assert.equal(open.f.calls[postKey], undefined);

  // 最新一条已完成（同一 head 状态又变了）：POST 新的一条，旧的不动。
  const done = hosted([row(600, 7, 'completed')]);
  assert.deepEqual(await done.port.upsertTrainStatus({ ...write, status: 'queued' }), { changed: true, id: 500, method: 'POST' });
  assert.equal(done.f.state.checks.find(check => check.id === 600).status, 'completed');
  assert.equal(done.f.calls[`PATCH /repos/${REPO}/check-runs/600`], undefined);

  // 不合法的输入在发请求前拒；非托管端口没有这个能力。
  const bad = hosted([]);
  await assert.rejects(bad.port.upsertTrainStatus({ ...write, status: 'completed' }), { code: 'invalid_train_status' });
  await assert.rejects(bad.port.upsertTrainStatus({ ...write, detailsUrl: 'https://example.com/x' }), { code: 'invalid_train_status' });
  assert.equal(bad.f.calls[postKey], undefined);
  const plain = github().port();
  await assert.rejects(plain.readTrainStatus({ pr: 7, headSha: HEAD }), { code: 'train_status_not_configured' });
  await assert.rejects(plain.upsertTrainStatus(write), { code: 'train_status_not_configured' });
});

// Whimwren rename B7 step 3 (readers accept only the new name): the train's own previous status check is found under the new name
// only; the newest of the PR's decides, a check under the old name kooyumi-train-status or another name of this App is not one,
// and the port posts under TRAIN_STATUS_CHECK_NAME.
test('列车状态检查端口：上一条只认新名（最新一条定），旧名和别的名字不认，写用新名', async () => {
  const HOSTED = 5164952, ext = n => githubSrc.trainStatusExternalId(n, HEAD);
  assert.deepEqual([...githubSrc.TRAIN_STATUS_CHECK_NAMES], ['whimwren-train-status']);
  const row = (id, name, status) => ({ id, name, head_sha: HEAD, status, conclusion: status === 'completed' ? 'failure' : null,
    app: { id: HOSTED }, external_id: ext(7), output: { title: `t${id}`, summary: `s${id}`, text: `{"id":${id}}` } });
  const hosted = checks => {
    const f = github({ checks, faults: { 'GET /app': [reply({ id: HOSTED })] } });
    return { f, port: f.port({ appId: HOSTED, hostedExecutor: true }) };
  };
  const renamed = hosted([row(600, 'whimwren-train-status', 'completed'), row(601, 'whimwren-train-status', 'queued'), row(700, 'whimwren-merge-slot', 'queued')]);
  assert.equal((await renamed.port.readTrainStatus({ pr: 7, headSha: HEAD })).id, 601);
  assert.deepEqual(await renamed.port.upsertTrainStatus({ pr: 7, headSha: HEAD, status: 'in_progress', title: 't', summary: 's', text: '{}' }),
    { changed: true, id: 601, method: 'PATCH' });
  const legacy = hosted([row(602, 'kooyumi-train-status', 'queued')]);
  assert.equal(await legacy.port.readTrainStatus({ pr: 7, headSha: HEAD }), null, 'the old name is refused');
  await legacy.port.upsertTrainStatus({ pr: 7, headSha: HEAD, status: 'in_progress', title: 't', summary: 's', text: '{}' });
  assert.equal(legacy.f.state.checks.find(check => check.id === 602).name, 'kooyumi-train-status', 'the old-name check is left alone');
  assert.equal(legacy.f.state.checks.at(-1).name, githubSrc.TRAIN_STATUS_CHECK_NAME);
  const other = hosted([row(700, 'whimwren-merge-slot', 'queued')]);
  assert.equal(await other.port.readTrainStatus({ pr: 7, headSha: HEAD }), null);
  await other.port.upsertTrainStatus({ pr: 7, headSha: HEAD, status: 'queued', title: 't', summary: 's', text: '{}' });
  assert.equal(other.f.state.checks.at(-1).name, githubSrc.TRAIN_STATUS_CHECK_NAME);
});

test('readChangedPaths reads a PR of more than 1000 files (the admission cap of 30 pages), not the port maxPages', async () => {
  const many = Array.from({ length: 1366 }, (_, i) => ({ filename: `d/f${String(i).padStart(4, '0')}.txt`, status: 'modified' }));
  const big = { ...pr, changed_files: many.length };
  const pages = Array.from({ length: Math.ceil(many.length / 100) }, (_, i) => reply(many.slice(i * 100, i * 100 + 100)));
  const fake = github({ faults: { [prKey]: [reply(big), reply(big)], [filesKey]: pages } });
  const packet = await fake.port().readChangedPaths(job);
  assert.equal(packet.complete, true);
  assert.equal(packet.paths.length, 1366);
  assert.equal(fake.calls[filesKey], 14);
});
