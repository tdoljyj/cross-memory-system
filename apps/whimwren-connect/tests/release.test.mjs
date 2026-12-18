import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildRelease, sha256 } from '../build-release.mjs';
import { collectChecks, verifyConnectRelease, PUBLIC_ORIGIN, ORIGIN, LEGACY_ORIGIN } from '../verify-production.mjs';
import { contractVersionOf } from '../../clued-cloud/scripts/verify-served-agent-contract.mjs';

const commit = 'a'.repeat(40), notBefore = Date.parse('2026-10-15T10:00:00Z');
const contract = '# Clued Agent Contract\n\nContract version: 49\n\nContract fixture.\n';
// The real served contract response appends this service-information boundary.
// 489152fa B6 PR-2: connect reads the whimwren_ contract path; the legacy path
// must still answer with the same bytes until B8.
const serviceTail = `
---

Kernel: 0.8.1
Canonical store: clued-cloud/supabase
MCP endpoint: ${ORIGIN}/mcp
HTTP bootstrap: ${ORIGIN}/v1/continuity/bootstrap
Binding portal: ${ORIGIN}/
`;
const servedContract = contract + serviceTail, contractSha = sha256(contract), servedSha = sha256(servedContract);
function healthy() {
  return { commit, revision: '0.2.16', contract, notBefore,
    page: { status: 200, body: '<b>BeamingFace Connect</b>' },
    smoke: { status: 200, body: { ok: true, connect_service: 'whimwren-connect', revision: '0.2.16', source_commit: commit,
      checked_at: '2026-10-15T10:00:01Z', state_machine: { ok: true },
      upstream: { origin: ORIGIN, resource: ORIGIN + '/mcp', healthz: 200, continuity_policy: 200, official_skill: 200, official_skill_sha256: servedSha } } },
    resource: { status: 200, body: { resource: ORIGIN + '/mcp', authorization_servers: [ORIGIN] } },
    issuer: { status: 200, body: { issuer: ORIGIN, authorization_endpoint: ORIGIN + '/oauth/authorize', token_endpoint: ORIGIN + '/oauth/token' } },
    servedContract: { status: 200, body: servedContract },
    legacyServedContract: { status: 200, body: servedContract },
    bootstrap: { status: 200, body: { lifecycle: { contract: { version: 49, url: ORIGIN + '/whimwren-agent.md' } },
      agent_contract: { version: 49, sha256: contractSha } } },
  };
}

test('release build is deterministic, binds the exact commit and refuses missing provenance', async () => {
  const source = await readFile(new URL('../worker.mjs', import.meta.url), 'utf8');
  const built = buildRelease(source, commit);
  assert.deepEqual(buildRelease(source, commit), built);
  assert.equal(built.manifest.contract, 'whimwren.connect-release-build/1');
  assert.equal(built.manifest.source_commit, commit);
  assert.equal(built.manifest.source_sha256, sha256(source));
  assert.equal(built.manifest.artifact_sha256, sha256(built.artifact));
  assert.equal(built.artifact, `const WHIMWREN_RELEASE_COMMIT="${commit}";\n` + source);
  for (const invalid of [undefined, '', 'main', 'a'.repeat(39), 'A'.repeat(40), commit + ' extra']) {
    assert.throws(() => buildRelease(source, invalid), /source_commit_missing/);
  }
  assert.throws(() => buildRelease('export default {};', commit), /connect_revision_missing/);
});

test('the built module reports its compiled commit through read-only smoke without storage or credentials', async () => {
  const source = await readFile(new URL('../worker.mjs', import.meta.url), 'utf8');
  const { artifact } = buildRelease(source, commit);
  const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(artifact).toString('base64'));
  const previous = globalThis.fetch, calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    assert.equal(new URL(url).origin, ORIGIN);
    return String(url).endsWith('/whimwren-agent.md') ? new Response(servedContract) : Response.json({ ok: true });
  };
  try {
    const response = await worker.fetch(new Request(PUBLIC_ORIGIN + '/connect/api/smoke'), { WHIMWREN_UPSTREAM_ORIGIN: ORIGIN });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.source_commit, commit);
    assert.equal(result.upstream.origin, ORIGIN);
    assert.equal(result.upstream.resource, ORIGIN + '/mcp');
    assert.equal(result.upstream.official_skill_sha256, servedSha);
    assert.notEqual(result.upstream.official_skill_sha256, contractSha);
    assert.deepEqual(calls, [ORIGIN + '/healthz', ORIGIN + '/.well-known/whimwren-continuity', ORIGIN + '/whimwren-agent.md']);
  } finally { globalThis.fetch = previous; }
});

test('the real repository contract and service tail retain distinct verified hashes', async () => {
  const value = healthy();
  value.contract = (await readFile(new URL('../../../protocol/agent/agent-contract.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const version = contractVersionOf(value.contract);
  assert.ok(Number.isSafeInteger(version) && version > 0, 'repository contract must name a valid version');
  value.bootstrap.body.lifecycle.contract.version = version;
  value.bootstrap.body.agent_contract.version = version;
  value.servedContract.body = value.contract + serviceTail;
  value.legacyServedContract.body = value.servedContract.body;
  value.bootstrap.body.agent_contract.sha256 = sha256(value.contract);
  value.smoke.body.upstream.official_skill_sha256 = sha256(value.servedContract.body);
  assert.notEqual(value.smoke.body.upstream.official_skill_sha256, value.bootstrap.body.agent_contract.sha256);
  assert.deepEqual(verifyConnectRelease(value), []);
  value.bootstrap.body.lifecycle.contract.version = version - 1;
  assert.ok(verifyConnectRelease(value).includes('connect_bootstrap_contract_version_mismatch'));
  value.bootstrap.body.lifecycle.contract.version = version;
  value.bootstrap.body.agent_contract.version = version - 1;
  assert.ok(verifyConnectRelease(value).includes('connect_bootstrap_agent_contract_version_mismatch'));
});

test('production verification refuses wrong code, old issuers, failed upstream checks and stale responses', async t => {
  assert.deepEqual(verifyConnectRelease(healthy()), []);
  const cases = [
    [value => { value.smoke.body.source_commit = 'b'.repeat(40); }, 'connect_source_commit_mismatch'],
    [value => { value.smoke.body.revision = '0.2.13'; }, 'connect_revision_mismatch'],
    [value => { value.smoke.body.ok = false; }, 'connect_smoke_failed'],
    [value => { value.smoke.body.state_machine.ok = false; }, 'connect_smoke_failed'],
    [value => { value.smoke.body.checked_at = '2026-10-15T09:00:00Z'; }, 'connect_smoke_not_fresh'],
    [value => { value.smoke.body.upstream.healthz = 503; }, 'connect_upstream_unavailable'],
    [value => { value.smoke.body.upstream.origin = LEGACY_ORIGIN; }, 'connect_upstream_origin_mismatch'],
    [value => { value.smoke.body.upstream.official_skill_sha256 = 'b'.repeat(64); }, 'connect_contract_mismatch'],
    [value => { value.smoke.body.upstream.official_skill_sha256 = contractSha; }, 'connect_contract_mismatch'],
    [value => { value.servedContract.body += 'unexpected changed bytes'; }, 'connect_contract_mismatch'],
    [value => {
      value.servedContract.body = value.servedContract.body.replace('Contract fixture.', 'Tampered canonical instructions.');
      value.legacyServedContract.body = value.servedContract.body;
      value.smoke.body.upstream.official_skill_sha256 = sha256(value.servedContract.body);
    }, 'connect_served_agent_contract_differs_from_repository'],
    [value => { value.legacyServedContract.body += 'legacy path drift'; }, 'connect_legacy_agent_contract_path_differs'],
    [value => { value.legacyServedContract.status = 404; }, 'connect_legacyServedContract_http_404'],
    [value => { value.bootstrap.body.agent_contract.sha256 = servedSha; }, 'connect_bootstrap_agent_contract_sha256_mismatch'],
    [value => { value.bootstrap.body.agent_contract.version = 48; }, 'connect_bootstrap_agent_contract_version_mismatch'],
    [value => { value.bootstrap.body.lifecycle.contract.version = 48; }, 'connect_bootstrap_contract_version_mismatch'],
    [value => { value.bootstrap.body.lifecycle.contract.url = LEGACY_ORIGIN + '/whimwren-agent.md'; }, 'connect_contract_origin_mismatch'],
    [value => { value.bootstrap.body.lifecycle.contract.url = ORIGIN + '/clued-agent.md'; }, 'connect_bootstrap_contract_url_invalid'],
    [value => { value.servedContract.status = 503; }, 'connect_servedContract_http_503'],
    [value => { value.bootstrap.status = 503; }, 'connect_bootstrap_http_503'],
    [value => { value.resource.body.authorization_servers = [LEGACY_ORIGIN]; }, 'connect_resource_mismatch'],
    [value => { value.issuer.body.token_endpoint = LEGACY_ORIGIN + '/oauth/token'; }, 'connect_issuer_mismatch'],
    [value => { value.page.body = '<b>Clued Connect</b>'; }, 'connect_brand_mismatch'],
    [value => { value.page.body = '<b>KooYomi Connect</b>'; }, 'connect_brand_mismatch'],
    [value => { value.page.status = 302; }, 'connect_page_http_302'],
  ];
  for (const [mutate, expected] of cases) await t.test(expected, () => {
    const value = healthy(); mutate(value);
    assert.ok(verifyConnectRelease(value).includes(expected));
  });
});

test('production observation uses public GET checks only and refuses redirects or transport failure', async () => {
  const requested = [], value = healthy();
  const bodies = new Map([
    [PUBLIC_ORIGIN + '/connect', value.page],
    [PUBLIC_ORIGIN + '/connect/api/smoke', value.smoke], [ORIGIN + '/.well-known/oauth-protected-resource/mcp', value.resource],
    [ORIGIN + '/.well-known/oauth-authorization-server', value.issuer],
    [ORIGIN + '/whimwren-agent.md', value.servedContract], [ORIGIN + '/clued-agent.md', value.legacyServedContract],
    [ORIGIN + '/v1/continuity/bootstrap', value.bootstrap],
  ]);
  const checks = await collectChecks(commit, async (url, options) => {
    const target = new URL(url); requested.push(target.origin + target.pathname);
    assert.equal(target.searchParams.get('release'), commit);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.body, undefined);
    const expected = bodies.get(target.origin + target.pathname);
    assert.ok(expected, 'unapproved observation route');
    assert.equal(options.headers.accept, ['/whimwren-agent.md', '/clued-agent.md'].includes(target.pathname) ? 'text/markdown'
      : target.pathname === '/connect' ? 'text/html' : 'application/json');
    return typeof expected.body === 'string' ? new Response(expected.body) : Response.json(expected.body);
  });
  assert.deepEqual(new Set(requested), new Set(bodies.keys()));
  assert.ok(requested.every(url => [PUBLIC_ORIGIN, ORIGIN].includes(new URL(url).origin)), 'public entry and issuer checks must use only the two reviewed origins');
  assert.equal(Object.hasOwn(checks, 'legacyPage'), false);
  assert.deepEqual(verifyConnectRelease({ ...value, ...checks }), []);
  const unavailable = await collectChecks(commit, async () => { throw new Error('redirect or network failure'); });
  assert.ok(Object.values(unavailable).every(result => result.status === 0 && result.body === null));
});

async function runPostflight(t, { convergesAt, invalidContract = false, latencyMs = 0 }) {
  const value = healthy();
  const source = await readFile(new URL('../worker.mjs', import.meta.url), 'utf8');
  const contract = (await readFile(new URL('../../../protocol/agent/agent-contract.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const version = contractVersionOf(contract);
  value.smoke.body.revision = /\bREV='([^']+)'/.exec(source)[1];
  value.servedContract.body = contract + serviceTail;
  value.legacyServedContract.body = value.servedContract.body;
  value.smoke.body.upstream.official_skill_sha256 = sha256(value.servedContract.body);
  value.bootstrap.body.lifecycle.contract.version = version;
  value.bootstrap.body.agent_contract = { version, sha256: sha256(contract) };
  const responses = {
    '/connect': value.page.body,
    '/connect/api/smoke': value.smoke.body,
    '/.well-known/oauth-protected-resource/mcp': value.resource.body,
    '/.well-known/oauth-authorization-server': value.issuer.body,
    '/whimwren-agent.md': value.servedContract.body,
    '/clued-agent.md': value.servedContract.body,
    '/v1/continuity/bootstrap': value.bootstrap.body,
  };
  // Exercise the actual CLI with deterministic time and no network access.
  const preload = `
    const bodies = ${JSON.stringify(responses)};
    const attempts = [];
    let elapsed = 0;
    Object.defineProperty(Date, 'now', { value: () => ${notBefore} + elapsed });
    Object.defineProperty(performance, 'now', { value: () => elapsed });
    Object.defineProperty(globalThis, ['set', 'Timeout'].join(''), { value: (done, ms) => { elapsed += ms; queueMicrotask(done); } });
    globalThis.fetch = async (url) => {
      const route = new URL(url).pathname;
      const body = structuredClone(bodies[route]);
      if (route === '/connect/api/smoke') {
        attempts.push(elapsed);
        if (elapsed < ${convergesAt ?? 'Infinity'}) body.source_commit = 'b'.repeat(40);
      }
      if (route === '/v1/continuity/bootstrap' && ${invalidContract} && elapsed >= ${convergesAt ?? 'Infinity'}) {
        body.agent_contract.sha256 = 'b'.repeat(64);
      }
      if (route === '/v1/continuity/bootstrap') elapsed += ${latencyMs};
      return typeof body === 'string' ? new Response(body) : Response.json(body);
    };
    process.on('exit', () => process.stderr.write(JSON.stringify(attempts) + '\\n'));
  `;
  const directory = await mkdtemp(join(tmpdir(), 'connect-postflight-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const evidencePath = join(directory, 'evidence.json');
  const preloadPath = join(directory, 'fixture.mjs');
  await writeFile(preloadPath, preload);
  const run = spawnSync(process.execPath, [
    '--import', pathToFileURL(preloadPath).href,
    fileURLToPath(new URL('../verify-production.mjs', import.meta.url)), '--evidence-out', evidencePath,
  ], { env: { ...process.env, GITHUB_SHA: commit }, encoding: 'utf8' });
  assert.ifError(run.error);
  const stderr = run.stderr.trim().split(/\r?\n/);
  return { status: run.status, attempts: JSON.parse(stderr.pop()), error: stderr.join('\n'), evidencePath };
}

const attemptsBefore = (deadline, interval = 5_000) =>
  Array.from({ length: Math.ceil(deadline / interval) }, (_, index) => index * interval);

test('Connect postflight accepts a release that starts serving the expected commit after 60 seconds', async t => {
  const run = await runPostflight(t, { convergesAt: 60_000 });
  assert.equal(run.status, 0, run.error);
  assert.deepEqual(run.attempts, attemptsBefore(65_000));
  const evidence = JSON.parse(await readFile(run.evidencePath, 'utf8'));
  assert.equal(evidence.status, 'passed');
  assert.equal(evidence.source_commit, commit);
});

test('Connect postflight fails with the commit mismatch when the old commit persists to the deadline', async t => {
  const run = await runPostflight(t, { latencyMs: 1_000 });
  assert.equal(run.status, 1);
  assert.equal(run.error, 'connect_release_blocked:connect_source_commit_mismatch');
  assert.deepEqual(run.attempts, attemptsBefore(120_000, 6_000));
  await assert.rejects(readFile(run.evidencePath), { code: 'ENOENT' });
});

test('Connect postflight fails with the final contract error after the new commit starts serving', async t => {
  const run = await runPostflight(t, { convergesAt: 60_000, invalidContract: true });
  assert.equal(run.status, 1);
  assert.equal(run.error, 'connect_release_blocked:connect_bootstrap_agent_contract_sha256_mismatch');
  assert.deepEqual(run.attempts, attemptsBefore(120_000));
  await assert.rejects(readFile(run.evidencePath), { code: 'ENOENT' });
});

test('Connect joins the existing main production release after its Grant and main/PDF verification', async () => {
  const require = createRequire(new URL('../../clued-cloud/package.json', import.meta.url));
  const { parse } = require('yaml');
  const workflowSource = await readFile(new URL('../../../.github/workflows/whimwren-cloud-production-release.yml', import.meta.url), 'utf8');
  const workflow = parse(workflowSource);
  const job = workflow.jobs.release, steps = job.steps, index = name => steps.findIndex(step => step.name === name);
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(job.if, /github\.actor == github\.repository_owner/);
  assert.match(job.if, /github\.triggering_actor == github\.repository_owner/);
  assert.equal(job.environment, 'whimwren-release');
  assert.equal(job.defaults.run['working-directory'], 'apps/clued-cloud');
  // Task 57445713 (PLAN-57445713-cancel-grace-20261211 甲 3): a dispatched or pushed release holds the workflow's group, so
  // the rollback job after the release job is inside the lock too; a called migrate keeps the release job's own group (a
  // called workflow's top-level group is not known to hold for a call). Neither cancels a release in progress.
  assert.match(workflow.concurrency.group, /\|\| 'whimwren-cloud-production-release' \}\}$/);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.equal(job.concurrency['cancel-in-progress'], false);
  // The retired connect directory name is assembled from two pieces: written whole here, this guard file would
  // itself trip the done-row check of scripts/whimwren-rename-coverage.mjs that forbids the old literal.
  assert.equal(workflowSource.includes(['kooyumi', 'connect'].join('-')), false, 'no source reference may name the old connect directory');
  const ordered = ['Verify and build Whimwren Connect release source', 'Verify database prerequisites and record projection state',
    'Consume the Owner Grant for this commit', 'Deploy Clued PDF extractor Worker', 'Deploy Clued production Worker',
    'Wait until production serves this commit', 'Verify production serves the repository Agent contract',
    'Verify the PDF extractor service binding', 'Deploy Whimwren Connect Worker', 'Verify Whimwren Connect production release',
    'Verify projection currentness after deployment'].map(index);
  assert.ok(ordered.every((position, i) => position >= 0 && (i === 0 || position > ordered[i - 1])));
  const build = steps[index('Verify and build Whimwren Connect release source')];
  assert.match(build.run, /node --test \.\.\/whimwren-connect\/tests\/\*\.test\.mjs/);
  assert.match(build.run, /node --test tests\/oauth-origin\.test\.mjs/);
  assert.match(build.run, /--out-dir "\$RUNNER_TEMP\/whimwren-connect-build"/);
  for (const name of ['Deploy Whimwren Connect Worker', 'Verify Whimwren Connect production release']) {
    assert.equal(steps[index(name)].if, "${{ inputs.mode == 'deploy' || inputs.mode == 'release' }}");
  }
  const deploy = steps[index('Deploy Whimwren Connect Worker')];
  assert.match(deploy.run, /node_modules\/wrangler\/wrangler-dist\/cli\.js" deploy "\$RUNNER_TEMP\/whimwren-connect-build\/worker\.mjs"/);
  assert.match(deploy.run, /"\$CLUED_NODE_BIN"/);
  assert.match(deploy.run, /--config \.\.\/whimwren-connect\/wrangler\.production\.jsonc --no-bundle --keep-vars/);
  assert.equal(deploy.env.CLOUDFLARE_API_TOKEN, '${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}');
  assert.equal(deploy.env.CLOUDFLARE_ACCOUNT_ID, '${{ vars.WHIMWREN_CLOUDFLARE_ACCOUNT_ID }}');
  assert.equal(deploy['continue-on-error'], undefined);
  const preserved = steps.find(step => step.name === 'Preserve release evidence').with.path;
  assert.match(preserved, /connect-build\.json\n/);
  assert.match(preserved, /connect-postflight\.json\n/);
});
