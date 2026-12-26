import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readWranglerConfig } from '../../whimwren-cloud/scripts/projection-postflight.mjs';
import worker from '../worker.mjs';

// Every storage operation uses this in-memory map. Every external request is intercepted.
// These fixtures establish source behavior only, never a live account or production READY.
// ffef528b B6 PR-6b: the public entry and the default upstream are both whimwren.com.
// 489152fa B8: whimwren.com is the only upstream; the two retired issuers below are
// used only as negative samples (never trusted, never forwarded to, never linked).
const publicOrigin = 'https://whimwren.com';
const canonical = 'https://whimwren.com';
const devEntry = 'https://dev.whimwren.com';
const whimwren = 'https://kooyumi.pixelgrav.com';
const legacy = 'https://clued.pixelgrav.com';
const retiredOrigins = [legacy, kooyumi];
const originalFetch = globalThis.fetch;
const contract = '# Whimwren Agent Contract\n\nOffline fixture; no account or authority.\n';
function fixture(upstream = canonical) {
  const rows = new Map(), calls = [];
  const env = {
    WHIMWREN_UPSTREAM_ORIGIN: upstream,
    CONNECT_KV: {
      async get(key) { return rows.has(key) ? JSON.parse(rows.get(key)) : null; },
      async put(key, value) { rows.set(key, value); },
    },
    WHIMWREN_CLOUD_SERVICE: { async fetch(request) {
      calls.push({ kind: 'service', request });
      throw new Error('unexpected_service_call');
    } },
  };
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    calls.push({ kind: 'fetch', request });
    const url = new URL(request.url);
    assert.equal(url.origin, upstream, 'unexpected external origin');
    if (url.pathname === '/whimwren-agent.md') return new Response(contract, { headers: { 'content-type': 'text/markdown' } });
    throw new Error('unexpected_external_request:' + url.pathname);
  };
  const run = (path, options = {}, origin = publicOrigin) => worker.fetch(new Request(origin + path, options), env);
  return { env, rows, calls, run };
}
async function create(f, origin = publicOrigin) {
  const response = await f.run('/connect/api/request', { method: 'POST' }, origin);
  assert.equal(response.status, 201);
  return await response.json();
}
const noLegacyLinks = value => { for (const origin of retiredOrigins) assert.equal(JSON.stringify(value).includes(origin), false, origin); };
function workersRequestShim() {
  const NativeRequest = globalThis.Request;
  globalThis.Request = class extends NativeRequest {
    constructor(input, init) { super(input, init?.body instanceof ReadableStream ? { ...init, duplex: 'half' } : init); }
  };
  return () => { globalThis.Request = NativeRequest; };
}
function unzipStored(bytes) {
  const files = new Map();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(offset + 8), 0, 'fixture supports stored ZIP entries only');
    const size = bytes.readUInt32LE(offset + 18), nameSize = bytes.readUInt16LE(offset + 26), extraSize = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + nameSize).toString('utf8');
    const start = offset + 30 + nameSize + extraSize;
    files.set(name, bytes.subarray(start, start + size).toString('utf8'));
    offset = start + size;
  }
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
  return files;
}

test('candidate records captured provenance and preserves the reviewed source and persistence bindings', async () => {
  const captured = JSON.parse(await readFile(new URL('../captured-source.json', import.meta.url), 'utf8'));
  assert.equal(captured.source.version_id, 'bfa41392-9890-45da-bb56-e49965edeb69');
  assert.equal(captured.source.extracted_module_sha256, 'fe2677bd4f9c34ad467aa47e121e78877487126ae97004d04bb0e1f9c2c581c3');
  const reviewed = await readFile(new URL('../worker.mjs', import.meta.url));
  assert.equal(createHash('sha256').update(reviewed).digest('hex'), captured.candidate.module_sha256);
  // Read as Wrangler reads it (JSONC), like every release-path reader (Fable 1121 §7).
  const config = await readWranglerConfig(fileURLToPath(new URL('../wrangler.production.jsonc', import.meta.url)));
  assert.equal(config.name, 'whimwren-connect');
  assert.equal(config.kv_namespaces[0].id, captured.bindings.find(b => b.type === 'kv_namespace').namespace_id);
  assert.deepEqual(config.services, [{ binding: 'WHIMWREN_CLOUD_SERVICE', service: 'whimwren-cloud', environment: 'production' }]);
  // B5a-1 (PR-A) routes stay on the renamed whimwren-connect Worker: the two whimwren.com zone routes.
  // 489152fa B8-I step 1 retired the kooyomi.com and clued.pixelgrav.com routes, step 2 the kooyumi.pixelgrav.com one.
  assert.deepEqual(config.routes, [{ pattern: 'whimwren.com/connect*', zone_name: 'whimwren.com' }, { pattern: 'dev.whimwren.com/connect*', zone_name: 'whimwren.com' }]);
  for (const retired of ['kooyomi.com', 'clued.pixelgrav.com', 'kooyumi.pixelgrav.com']) assert.ok(!config.routes.some(r => r.pattern.startsWith(retired + '/')), retired);
});

test('both entry origins render Whimwren and generate only public installation links', async () => {
  const f = fixture();
  try {
    for (const origin of [publicOrigin, devEntry]) {
      const page = await f.run('/connect', {}, origin);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /Whimwren Connect/);
      assert.match(html, /连接 Whimwren/);
      assert.equal(html.includes('Whimwren Connect'), false);
      const request = await create(f, origin);
      assert.equal(new URL(request.install_url).origin, publicOrigin);
      assert.match(request.copy_text, /Whimwren/);
      noLegacyLinks(request);
      assert.equal(f.rows.size > 0, true);
    }
    assert.equal(f.calls.length, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('manifest and installation contract migrate public links while retaining protocol keys and host boundaries', async () => {
  const f = fixture();
  try {
    const request = await create(f, devEntry), { request_id: id, challenge } = request;
    for (const host of ['ChatGPT', 'Claude', 'Codex', 'Cursor', 'WorkBuddy']) {
      const response = await f.run(`/connect/api/manifest/${id}?challenge=${challenge}&host=${host}`, {}, devEntry);
      assert.equal(response.status, 200);
      const manifest = await response.json();
      assert.deepEqual(manifest.issuer, { name: 'Whimwren', origin: publicOrigin });
      // 489152fa B8: the manifest's protocol field names and values carry the Whimwren name only.
      assert.equal(manifest.contract.type, 'whimwren_installation_contract');
      assert.equal(manifest.contract.purpose, 'connect_this_host_to_the_users_whimwren_account');
      assert.equal(manifest.security.second_copy_paste_required_by_whimwren_protocol, false);
      assert.equal(manifest.verification.ready_authority, 'whimwren_server_evidence');
      if (host === 'Claude') {
        assert.equal(manifest.verification.ready_requires[0], 'whimwren_skills_behavior');
        assert.equal(manifest.host_profile.whimwren_skills.included, true);
      }
      if (host === 'ChatGPT') assert.equal(manifest.host_profile.authorization.user_consent, 'host_or_whimwren_oauth_ui');
      assert.equal(/whimwren/i.test(JSON.stringify(manifest)), false, `${host}: no whimwren name in the manifest`);
      assert.equal(manifest.host_profile.host, host);
      assert.equal(new URL(manifest.host_profile.mcp.url).origin, publicOrigin);
      assert.equal(new URL(manifest.host_profile.mcp.url).pathname, '/connect/mcp/whimwren');
      assert.equal(new URL(manifest.endpoints.manifest).origin, publicOrigin);
      assert.equal(manifest.current_status.ready, false);
      if (host === 'WorkBuddy') {
        assert.deepEqual(manifest.host_profile.mcp.temporary_headers, { 'X-Whimwren-Host': 'WorkBuddy', 'X-Whimwren-Activation': id });
      }
      noLegacyLinks(manifest);
    }
    const response = await f.run(`/connect/install/${id}/${challenge}`, {}, devEntry);
    const text = await response.text();
    assert.match(text, /# Whimwren Installation Contract/);
    assert.match(text, /whimwren_session_resume/);
    noLegacyLinks(text);
    assert.equal(f.calls.length, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('request-scoped ZIP keeps technical ids and issues the canonical MCP URL without installing anything', async () => {
  const f = fixture();
  try {
    const { request_id: id, challenge } = await create(f);
    const response = await f.run(`/connect/plugin/claude/${id}/${challenge}.zip`, {}, devEntry);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-disposition'), /Whimwren-for-Claude.zip/);
    const bytes = Buffer.from(await response.arrayBuffer());
    // 489152fa B8: the download headers carry only the Whimwren names.
    assert.equal(response.headers.get('x-whimwren-plugin-sha256'), createHash('sha256').update(bytes).digest('hex'));
    assert.equal(response.headers.get('x-whimwren-skill-source-sha256'), createHash('sha256').update(contract).digest('hex'));
    assert.equal(response.headers.get('x-clued-plugin-sha256'), null);
    assert.equal(response.headers.get('x-clued-skill-source-sha256'), null);
    const files = unzipStored(bytes);
    assert.deepEqual([...files.keys()], ['.claude-plugin/plugin.json', 'skills/whimwren/SKILL.md', '.mcp.json', 'whimwren-carrier.json', 'README.md']);
    // 489152fa B8: the plugin identity carries the new name too (no client had downloaded the plugin in the 30 days
    // before the change; the only stored request is from 2026-09-10). Nothing in the package names whimwren.
    const plugin = JSON.parse(files.get('.claude-plugin/plugin.json'));
    assert.equal(plugin.name, 'whimwren');
    for (const [name, data] of files) assert.equal(/whimwren/i.test(name + String(data)), false, name + ': no whimwren name in the package');
    assert.deepEqual(plugin.keywords, ['whimwren', 'continuity', 'context']);
    assert.equal(plugin.displayName, 'Whimwren');
    assert.equal(plugin.version, '0.1.7');
    assert.equal(plugin.homepage, publicOrigin);
    const mcp = JSON.parse(files.get('.mcp.json'));
    assert.deepEqual(Object.keys(mcp.mcpServers), ['whimwren']);
    assert.equal(new URL(mcp.mcpServers.whimwren.url).origin, publicOrigin);
    assert.equal(new URL(mcp.mcpServers.whimwren.url).pathname, '/connect/mcp/whimwren');
    assert.equal(new URL(mcp.mcpServers.whimwren.url).searchParams.get('request_id'), id);
    assert.ok(new URL(mcp.mcpServers.whimwren.url).searchParams.get('plugin_nonce'));
    const carrier = JSON.parse(files.get('whimwren-carrier.json'));
    assert.equal(carrier.whimwren_skills_source, canonical + '/whimwren-agent.md');
    assert.equal(carrier.whimwren_skills_source_sha256, createHash('sha256').update(contract).digest('hex'));
    assert.match(files.get('skills/whimwren/SKILL.md'), /installation_activation/);
    for (const text of files.values()) noLegacyLinks(text);
    assert.deepEqual(f.calls.map(x => x.request.url), [canonical + '/whimwren-agent.md']);
  } finally { globalThis.fetch = originalFetch; }
});

test('MCP proxy preserves authentication and upstream challenge without granting READY from metadata', async () => {
  const f = fixture();
  // Node requires duplex for streamed bodies; Workers' Request accepts this shape natively.
  const NativeRequest = globalThis.Request;
  globalThis.Request = class extends NativeRequest {
    constructor(input, init) { super(input, init?.body instanceof ReadableStream ? { ...init, duplex: 'half' } : init); }
  };
  try {
    const { request_id: id, challenge } = await create(f);
    globalThis.fetch = async request => {
      assert.equal(request.url, canonical + '/mcp');
      assert.equal(request.headers.get('Authorization'), 'Bearer offline-fixture-credential');
      assert.equal(request.headers.get('Origin'), 'https://host.example');
      assert.equal(request.headers.has('X-Clued-Host'), false);
      assert.equal(request.headers.has('X-Clued-Activation'), false);
      assert.equal(request.headers.has('X-Whimwren-Host'), false);
      assert.equal(request.headers.has('X-Whimwren-Activation'), false);
      assert.equal((await request.json()).method, 'tools/list');
      return Response.json({ error: 'unauthorized' }, { status: 401, headers: {
        'www-authenticate': `Bearer resource_metadata="${canonical}/.well-known/oauth-protected-resource/mcp"`,
      } });
    };
    const response = await f.run(`/connect/mcp?request_id=${id}&challenge=${challenge}&host=Codex`, { method: 'POST', headers: {
      Authorization: 'Bearer offline-fixture-credential', Origin: 'https://host.example', 'Content-Type': 'application/json',
      'X-Whimwren-Host': 'Codex', 'X-Whimwren-Activation': id,
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-whimwren-connect-proxy'), '1');
    assert.equal(response.headers.get('x-clued-connect-proxy'), null, '489152fa B8: the old proxy header is no longer sent');
    assert.match(response.headers.get('www-authenticate'), /whimwren\.com/);
    const status = await (await f.run(`/connect/api/status/${id}?challenge=${challenge}`)).json();
    assert.equal(status.ready, false);
    assert.equal(status.evidence.account, false);
    assert.equal(status.evidence.mcp, false);
  } finally { globalThis.fetch = originalFetch; globalThis.Request = NativeRequest; }
});

// 489152fa B8: the retired issuers are no longer trusted. Neither a configuration nor a
// stored record that names one reaches any external service.
test('a retired upstream in configuration or in a stored record fails closed before any forwarding', async () => {
  const f = fixture();
  try {
    for (const retired of retiredOrigins) {
      f.env.WHIMWREN_UPSTREAM_ORIGIN = retired;
      const rejected = await f.run('/connect/api/request', { method: 'POST' });
      assert.equal(rejected.status, 500);
      assert.match(await rejected.text(), /invalid_upstream_origin/);
    }
    f.env.WHIMWREN_UPSTREAM_ORIGIN = canonical;
    const { request_id: id, challenge } = await create(f), key = 'req:' + id;
    const original = JSON.parse(f.rows.get(key));
    for (const retired of retiredOrigins) {
      f.rows.set(key, JSON.stringify({ ...original, upstream_origin: retired, upstream_resource: retired + '/mcp' }));
      for (const path of [`/connect/mcp?request_id=${id}&challenge=${challenge}`, `/connect/mcp/whimwren?request_id=${id}&challenge=${challenge}`,
        `/connect/skill/${id}/${challenge}`, `/connect/api/manifest/${id}?challenge=${challenge}&host=Codex`]) {
        const response = await f.run(path);
        assert.equal(response.status, 500, path);
        assert.match(await response.text(), /invalid_request_upstream/, path);
      }
    }
    assert.equal(f.calls.length, 0, 'a retired audience never reaches an external service');
  } finally { globalThis.fetch = originalFetch; }
});

// 489152fa B8: a record written before the upstream fields existed has no pinned audience;
// its old issuer is retired, so it uses whimwren.com, the only current upstream.
test('a record without a pinned upstream uses whimwren.com and configuration changes never move an issued audience', async () => {
  const f = fixture();
  try {
    const old = await create(f), current = await create(f);
    const oldState = JSON.parse(f.rows.get('req:' + old.request_id));
    delete oldState.upstream_origin; delete oldState.upstream_resource;
    oldState.expires_at = '2000-01-01T00:00:00Z';
    f.rows.set('req:' + old.request_id, JSON.stringify(oldState));
    const currentState = JSON.parse(f.rows.get('req:' + current.request_id));
    assert.equal(currentState.upstream_origin, canonical);
    assert.equal(currentState.upstream_resource, canonical + '/mcp');
    const seen = [];
    globalThis.fetch = async request => {
      const url = new URL(request.url);
      seen.push({ origin: url.origin, authorization: request.headers.get('Authorization') });
      assert.equal(url.pathname, '/mcp');
      return Response.json({ error: 'authorization_required' }, { status: 401, headers: {
        'www-authenticate': `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"`,
      } });
    };
    for (const [session, expected, token] of [[old, canonical, 'old-audience-token'], [current, canonical, 'new-audience-token']]) {
      const path = `/connect/mcp?request_id=${session.request_id}&challenge=${session.challenge}`;
      const response = await f.run(path, { headers: { Authorization: 'Bearer ' + token } });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), `Bearer resource_metadata="${expected}/.well-known/oauth-protected-resource/mcp"`);
      assert.deepEqual(seen.at(-1), { origin: expected, authorization: 'Bearer ' + token });
    }
    f.env.WHIMWREN_UPSTREAM_ORIGIN = legacy;
    await f.run(`/connect/mcp?request_id=${current.request_id}&challenge=${current.challenge}`);
    assert.equal(seen.at(-1).origin, canonical, 'configuration changes cannot move an issued request audience');
    let before = seen.length;
    const bootstrap = await f.run('/connect/mcp');
    assert.equal(bootstrap.status, 500, 'a retired configured upstream is refused');
    assert.match(await bootstrap.text(), /invalid_upstream_origin/);
    assert.equal(seen.length, before, 'selector-free bootstrap never forwards to a retired upstream');
    f.env.WHIMWREN_UPSTREAM_ORIGIN = canonical;
    assert.equal((await f.run('/connect/mcp')).status, 401);
    assert.equal(seen.at(-1).origin, canonical, 'selector-free stable bootstrap uses the configuration');
    before = seen.length;
    for (const suffix of [`?request_id=${current.request_id}`, '?challenge=unknown', `?request_id=${old.request_id}&challenge=wrong`]) {
      assert.equal((await f.run('/connect/mcp' + suffix)).status, 404);
    }
    assert.equal(seen.length, before, 'bad selectors never fall back to a different audience');
  } finally { globalThis.fetch = originalFetch; }
});

test('new request audience is server controlled and unknown or inconsistent stored targets fail before any forwarding', async () => {
  const f = fixture();
  try {
    const response = await f.run('/connect/api/request?upstream_origin=https://untrusted.example', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upstream_origin: legacy, upstream_resource: legacy + '/mcp' }) });
    assert.equal(response.status, 201);
    const session = await response.json(), key = 'req:' + session.request_id;
    const original = JSON.parse(f.rows.get(key));
    assert.equal(original.upstream_origin, canonical);
    assert.equal(original.upstream_resource, canonical + '/mcp');
    const badStates = [
      { ...original, upstream_origin: 'https://untrusted.example', upstream_resource: 'https://untrusted.example/mcp' },
      { ...original, upstream_resource: legacy + '/mcp' },
      { ...original, upstream_origin: legacy, upstream_resource: legacy + '/mcp' },
      { ...original, upstream_origin: whimwren, upstream_resource: whimwren + '/mcp' },
      { ...original, upstream_origin: null },
      Object.fromEntries(Object.entries(original).filter(([key]) => key !== 'upstream_resource')),
      Object.fromEntries(Object.entries(original).filter(([key]) => key !== 'upstream_origin')),
    ];
    for (const state of badStates) {
      f.rows.set(key, JSON.stringify(state));
      for (const path of [
        `/connect/mcp?request_id=${session.request_id}&challenge=${session.challenge}`,
        `/connect/api/smoke?request_id=${session.request_id}&challenge=${session.challenge}`,
        `/connect/skill/${session.request_id}/${session.challenge}`,
      ]) {
        const rejected = await f.run(path);
        assert.equal(rejected.status, 500);
        assert.match(await rejected.text(), /invalid_request_upstream/);
      }
      assert.equal(f.calls.length, 0);
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('request-specific contract, smoke health and service-bound rebind use the same pinned upstream as MCP', async () => {
  const f = fixture();
  try {
    const old = await create(f), current = await create(f);
    const oldState = JSON.parse(f.rows.get('req:' + old.request_id));
    delete oldState.upstream_origin; delete oldState.upstream_resource;
    f.rows.set('req:' + old.request_id, JSON.stringify(oldState));
    const seen = [];
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      seen.push(request.url);
      const url = new URL(request.url);
      if (url.pathname === '/whimwren-agent.md') return new Response(contract);
      if (url.pathname === '/healthz' || url.pathname === '/.well-known/whimwren-continuity') return Response.json({ ok: true });
      throw new Error('unexpected_path:' + url.pathname);
    };
    const activationId = '10000000-0000-4000-8000-000000000001';
    for (const [session, expected] of [[old, canonical], [current, canonical]]) {
      seen.length = 0;
      assert.equal((await f.run(`/connect/skill/${session.request_id}/${session.challenge}`)).status, 200);
      const smoke = await f.run(`/connect/api/smoke?request_id=${session.request_id}&challenge=${session.challenge}`);
      assert.equal(smoke.status, 200);
      assert.deepEqual(seen.map(url => new URL(url).origin), Array(4).fill(expected));
      const archive = await f.run(`/connect/plugin/claude/${session.request_id}/${session.challenge}.zip`);
      assert.equal(archive.status, 200);
      const files = unzipStored(Buffer.from(await archive.arrayBuffer()));
      const carrier = JSON.parse(files.get('whimwren-carrier.json'));
      assert.equal(carrier.whimwren_skills_source, expected + '/whimwren-agent.md', 'provenance names the actual pinned contract source');
      assert.equal(new URL(JSON.parse(files.get('.mcp.json')).mcpServers.whimwren.url).origin, publicOrigin, 'public installation still uses the new proxy URL');
      assert.equal(new URL(seen.at(-1)).origin, expected);
      const key = 'req:' + session.request_id, state = JSON.parse(f.rows.get(key));
      Object.assign(state, { host: 'Claude', plugin_package_downloaded_at: '2026-10-15T10:00:00.000Z',
        plugin_package_sha256: 'a'.repeat(64), plugin_nonce: 'b'.repeat(48) });
      f.rows.set(key, JSON.stringify(state));
      f.env.WHIMWREN_CLOUD_SERVICE.fetch = async request => {
        assert.equal(new URL(request.url).origin, expected);
        assert.equal(new URL(request.url).pathname, '/.well-known/whimwren-connect-activation/' + activationId);
        return Response.json({ valid: true, host: 'Claude', resume_verified: true });
      };
      const rebind = await f.run(`/connect/api/rebind/${session.request_id}`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge: session.challenge, plugin_nonce: state.plugin_nonce, activation_id: activationId }) });
      assert.equal(rebind.status, 200);
      const status = await (await f.run(`/connect/api/status/${session.request_id}?challenge=${session.challenge}`)).json();
      assert.equal(status.details.mcp_tool, 'whimwren_connect_activate', '489152fa B8: the rebind evidence names the Whimwren tool');
    }
  } finally { globalThis.fetch = originalFetch; }
});

test('unknown or expired installation requests do not receive packages or bypass existing request checks', async () => {
  const f = fixture();
  try {
    const { request_id: id, challenge } = await create(f);
    const wrong = '0'.repeat(48);
    assert.equal((await f.run(`/connect/install/${id}/${wrong}`)).status, 404);
    assert.equal((await f.run(`/connect/plugin/claude/${id}/${wrong}.zip`)).status, 404);
    const state = JSON.parse(f.rows.get('req:' + id));
    state.expires_at = '2000-01-01T00:00:00Z';
    f.rows.set('req:' + id, JSON.stringify(state));
    assert.equal((await f.run(`/connect/install/${id}/${challenge}`)).status, 404);
    assert.equal((await f.run(`/connect/plugin/claude/${id}/${challenge}.zip`)).status, 404);
    assert.equal((await f.run('/connect/unknown')).status, 404);
    assert.equal((await f.run('/connect', { method: 'POST' })).status, 405);
    assert.equal(f.calls.length, 0);
  } finally { globalThis.fetch = originalFetch; }
});

// 489152fa B8: both a pinned record and one written before the upstream fields existed
// issue the whimwren typed path; the retired typed paths are gone.
for (const variant of ['pinned', 'unpinned']) {
  test(`issued ${variant} audience survives installation KV expiry without creating READY evidence`, async () => {
    const expected = canonical;
    const f = fixture(), restoreRequest = workersRequestShim();
    try {
      const session = await create(f), key = 'req:' + session.request_id;
      if (variant === 'unpinned') {
        const state = JSON.parse(f.rows.get(key));
        delete state.upstream_origin; delete state.upstream_resource;
        f.rows.set(key, JSON.stringify(state));
      }
      const manifest = await (await f.run(`/connect/api/manifest/${session.request_id}?challenge=${session.challenge}&host=ChatGPT`)).json();
      const issued = new URL(manifest.host_profile.mcp.url);
      assert.equal(issued.pathname, '/connect/mcp/whimwren');
      for (const retired of ['legacy', 'kooyumi']) {
        assert.equal((await f.run('/connect/mcp/' + retired + issued.search)).status, 404, 'the retired typed endpoints are gone');
      }
      assert.equal(f.calls.length, 0);
      f.rows.delete(key); // Same loss as normal expiry; KEEP is intentionally unchanged.
      let succeed = false, calls = 0;
      globalThis.fetch = async request => {
        calls++;
        assert.equal(request.url, expected + '/mcp');
        assert.equal(request.headers.get('Authorization'), 'Bearer existing-audience-token');
        return succeed ? Response.json({ jsonrpc: '2.0', id: 1, result: { content: [], structuredContent: { status: 'ok' }, isError: false } })
          : Response.json({ error: 'authorization_required' }, { status: 401, headers: {
            'www-authenticate': `Bearer resource_metadata="${expected}/.well-known/oauth-protected-resource/mcp"`,
          } });
      };
      const options = { method: 'POST', headers: { Authorization: 'Bearer existing-audience-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_session_resume', arguments: {} } }) };
      const challenge = await f.run(issued.pathname + issued.search, options);
      assert.equal(challenge.status, 401);
      assert.equal(challenge.headers.get('www-authenticate'), `Bearer resource_metadata="${expected}/.well-known/oauth-protected-resource/mcp"`);
      succeed = true;
      assert.equal((await f.run(issued.pathname + issued.search, options)).status, 200);
      assert.equal((await f.run('/connect/mcp' + issued.search, options)).status, 200, 'historical untyped issued URLs use the current issuer');
      assert.equal(f.rows.size, 0, 'successful forwarding without installation evidence cannot recreate KV state or sign READY');
      const before = calls;
      assert.equal((await f.run(`/connect/api/smoke?request_id=${session.request_id}&challenge=${session.challenge}`)).status, 404);
      for (const suffix of ['?request_id=invalid&challenge=' + 'a'.repeat(48), '?challenge=' + 'a'.repeat(48), '?request_id=' + session.request_id, '?request_id=&challenge=']) {
        assert.equal((await f.run(issued.pathname + suffix, options)).status, 404);
      }
      assert.equal(calls, before);
    } finally { globalThis.fetch = originalFetch; restoreRequest(); }
  });
}

test('tool errors, rejected business results and mismatched RPC responses cannot add authenticated READY evidence', async () => {
  const f = fixture(), restoreRequest = workersRequestShim();
  try {
    const session = await create(f), id = session.request_id, challenge = session.challenge;
    await f.run('/connect/api/activate/' + id, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge, host: 'ChatGPT' }) });
    const success = { jsonrpc: '2.0', id: 1, result: { content: [], structuredContent: { status: 'ok', records: [] }, isError: false } };
    let outcome = success, contractReads = 0;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url === canonical + '/mcp') return Response.json(outcome);
      assert.equal(request.url, canonical + '/whimwren-agent.md');
      contractReads++;
      return new Response(contract);
    };
    const call = () => f.run(`/connect/mcp/whimwren?request_id=${id}&challenge=${challenge}`, { method: 'POST',
      headers: { Authorization: 'Bearer fixture-only', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_session_resume', arguments: {} } }) });
    const failures = [
      { ...success, result: { ...success.result, isError: true } },
      { ...success, result: { ...success.result, structuredContent: { error: { code: 'insufficient_scope' } } } },
      { ...success, result: { ...success.result, structuredContent: { status: 'rejected' } } },
      { ...success, result: { ...success.result, isError: 'false' } },
      { ...success, id: 2 }, { ...success, error: null },
      { ...success, result: {} },
    ];
    for (const result of failures) {
      outcome = result;
      assert.equal((await call()).status, 200, 'the original upstream tool response remains available to the Host');
      const state = await (await f.run(`/connect/api/status/${id}?challenge=${challenge}`)).json();
      assert.equal(state.ready, false);
      assert.equal(state.evidence.mcp, false);
      assert.equal(state.evidence.account, false);
    }
    assert.equal(contractReads, 0);
    outcome = success;
    assert.equal((await call()).status, 200);
    const state = await (await f.run(`/connect/api/status/${id}?challenge=${challenge}`)).json();
    assert.equal(state.ready, true, 'only the fixture server successful protected response satisfies this fixture');
    assert.equal(contractReads, 1);
  } finally { globalThis.fetch = originalFetch; restoreRequest(); }
});

test('pre-rename state works on both entry domains and an unconfigured origin cannot become an OAuth audience', async () => {
  const f = fixture();
  try {
    const session = await create(f, canonical), key = 'req:' + session.request_id;
    const stored = JSON.parse(f.rows.get(key));
    stored.protocol_revision = '0.2.14';
    f.rows.set(key, JSON.stringify(stored));
    const before = f.rows.get(key);
    globalThis.fetch = async request => {
      f.calls.push({ kind: 'fetch', request });
      assert.equal(request.url, canonical + '/mcp');
      assert.equal(request.headers.get('Authorization'), 'Bearer pre-rename-audience-token');
      return Response.json({ error: 'authorization_required' }, { status: 401, headers: {
        'www-authenticate': `Bearer resource_metadata="${canonical}/.well-known/oauth-protected-resource/mcp"`,
      } });
    };
    for (const origin of [publicOrigin, devEntry]) {
      const response = await f.run(`/connect/mcp/whimwren?request_id=${session.request_id}&challenge=${session.challenge}`,
        { headers: { Authorization: 'Bearer pre-rename-audience-token' } }, origin);
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'),
        `Bearer resource_metadata="${canonical}/.well-known/oauth-protected-resource/mcp"`);
      assert.equal(f.rows.get(key), before, 'forwarding cannot rewrite stored provenance or READY');
    }
    f.env.WHIMWREN_UPSTREAM_ORIGIN = 'https://untrusted.example';
    const rejected = await f.run('/connect/api/request', { method: 'POST' });
    assert.equal(rejected.status, 500);
    assert.match(await rejected.text(), /invalid_upstream_origin/);
    assert.equal(f.calls.length, 2, 'an invalid audience never reaches an external service');
    const existing = await f.run(`/connect/mcp/whimwren?request_id=${session.request_id}&challenge=${session.challenge}`,
      { headers: { Authorization: 'Bearer pre-rename-audience-token' } });
    assert.equal(existing.status, 401, 'a bad new default cannot move or disable a previously pinned audience');
  } finally { globalThis.fetch = originalFetch; }
});

// 489152fa B6 PR-4: the worker's wire names live in one table. 489152fa B8: only the
// Whimwren names are sent; the two inbound headers still accept the old spelling.
test('B8 wire names: only Whimwren names are sent and both inbound header spellings satisfy the gate', async () => {
  for (const variant of ['whimwren', 'clued']) {
    const f = fixture(), restoreRequest = workersRequestShim();
    try {
      const session = await create(f), id = session.request_id, challenge = session.challenge;
      const manifest = await (await f.run(`/connect/api/manifest/${id}?challenge=${challenge}&host=WorkBuddy`)).json();
      const temporary = manifest.host_profile.mcp.temporary_headers;
      assert.deepEqual(temporary, { 'X-Whimwren-Host': 'WorkBuddy', 'X-Whimwren-Activation': id }, 'only the Whimwren header names are issued');
      const key = 'req:' + id, stored = JSON.parse(f.rows.get(key));
      stored.skill_verified_at = '2026-10-15T10:00:00.000Z';
      f.rows.set(key, JSON.stringify(stored));
      const activated = await f.run('/connect/api/activate/' + id, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge, host: 'WorkBuddy' }) });
      assert.equal(activated.status, 200);
      let upstreamHeaders = null;
      globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        if (new URL(request.url).pathname === '/mcp') {
          upstreamHeaders = request.headers;
          return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [], structuredContent: { status: 'ok' }, isError: false } });
        }
        assert.equal(request.url, canonical + '/whimwren-agent.md');
        return new Response(contract);
      };
      const wire = variant === 'whimwren'
        ? { 'X-Whimwren-Host': 'WorkBuddy', 'X-Whimwren-Activation': id }
        : { 'X-Clued-Host': 'WorkBuddy', 'X-Clued-Activation': id };
      const response = await f.run(`/connect/mcp/whimwren?request_id=${id}&challenge=${challenge}`, { method: 'POST', headers: {
        Authorization: 'Bearer fixture-only', 'Content-Type': 'application/json', ...wire },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_session_resume', arguments: {} } }) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-whimwren-connect-proxy'), '1');
      assert.equal(response.headers.get('x-clued-connect-proxy'), null, 'the old proxy header is no longer sent');
      assert.equal(upstreamHeaders.has('X-Whimwren-Host'), false);
      assert.equal(upstreamHeaders.has('X-Clued-Host'), false);
      assert.equal(upstreamHeaders.has('X-Whimwren-Activation'), false);
      assert.equal(upstreamHeaders.has('X-Clued-Activation'), false);
      const status = await (await f.run(`/connect/api/status/${id}?challenge=${challenge}`)).json();
      assert.equal(status.ready, true, `${variant} host headers must satisfy the WorkBuddy activation gate`);
      assert.ok(status.receipt_id.startsWith('whimwren_connect_rcpt_'), 'new receipts use the Whimwren prefix');
      assert.equal(status.evidence.host_activation, true);
    } finally { globalThis.fetch = originalFetch; restoreRequest(); }
  }
});

// cf4aefd5 connect 0.2.17 (B8-C): when both the Whimwren and the Clued header name
// are sent with different values, the read side refuses the header instead of
// silently taking the current name's value. Every read site of these two pairs
// treats an absent header as "no evidence", so a conflicting one must leave the
// very same state as an absent one.
async function mcpHeaderCase(wire) {
  const f = fixture(), restoreRequest = workersRequestShim();
  try {
    const session = await create(f), id = session.request_id, challenge = session.challenge;
    const key = 'req:' + id, stored = JSON.parse(f.rows.get(key));
    stored.skill_verified_at = '2026-10-15T10:00:00.000Z';
    f.rows.set(key, JSON.stringify(stored));
    const activated = await f.run('/connect/api/activate/' + id, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge, host: 'WorkBuddy' }) });
    assert.equal(activated.status, 200);
    // No remembered host_requested: the wire headers are the only host source here.
    const active = JSON.parse(f.rows.get(key));
    delete active.host_requested;
    f.rows.set(key, JSON.stringify(active));
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname === '/mcp') {
        return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [], structuredContent: { status: 'ok' }, isError: false } });
      }
      assert.equal(request.url, canonical + '/whimwren-agent.md');
      return new Response(contract);
    };
    const response = await f.run(`/connect/mcp/whimwren?request_id=${id}&challenge=${challenge}`, { method: 'POST', headers: {
      Authorization: 'Bearer fixture-only', 'Content-Type': 'application/json', ...wire(id) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_session_resume', arguments: {} } }) });
    const status = await (await f.run(`/connect/api/status/${id}?challenge=${challenge}`)).json();
    const state = JSON.parse(f.rows.get(key));
    return { response, status, state, id };
  } finally { globalThis.fetch = originalFetch; restoreRequest(); }
}

test('B8-C: a single connect header name or two equal values still work, a conflicting pair is refused like a missing header', async () => {
  const accepted = [
    ['new names only', id => ({ 'X-Whimwren-Host': 'WorkBuddy', 'X-Whimwren-Activation': id })],
    ['legacy names only', id => ({ 'X-Clued-Host': 'WorkBuddy', 'X-Clued-Activation': id })],
    ['both names with equal values', id => ({ 'X-Whimwren-Host': 'WorkBuddy', 'X-Clued-Host': 'WorkBuddy',
      'X-Whimwren-Activation': id, 'X-Clued-Activation': id })],
  ];
  for (const [label, wire] of accepted) {
    const r = await mcpHeaderCase(wire);
    assert.equal(r.response.status, 200, label);
    assert.equal(r.status.evidence.host_activation, true, `${label}: the WorkBuddy activation gate still opens`);
    assert.equal(r.status.ready, true, label);
    assert.notEqual(r.state.host_activation_verified_at, undefined, label);
  }
  const missing = await mcpHeaderCase(() => ({}));
  assert.equal(missing.status.evidence.host_activation, false, 'the header-less control never opens the gate');
  assert.equal(missing.status.ready, false);
  const otherId = '99999999-9999-4999-8999-999999999999';
  const both = { 'X-Whimwren-Host': 'WorkBuddy', 'X-Clued-Host': 'WorkBuddy' };
  const rejected = [
    ['host header conflict, new value first', id => ({ 'X-Whimwren-Host': 'WorkBuddy', 'X-Clued-Host': 'Other',
      'X-Whimwren-Activation': id, 'X-Clued-Activation': id })],
    ['host header conflict, legacy value would have passed', id => ({ 'X-Whimwren-Host': 'Other', 'X-Clued-Host': 'WorkBuddy',
      'X-Whimwren-Activation': id, 'X-Clued-Activation': id })],
    ['activation header conflict, new value first', id => ({ ...both, 'X-Whimwren-Activation': id, 'X-Clued-Activation': otherId })],
    ['activation header conflict, legacy value would have passed', id => ({ ...both, 'X-Whimwren-Activation': otherId, 'X-Clued-Activation': id })],
  ];
  for (const [label, wire] of rejected) {
    const r = await mcpHeaderCase(wire);
    assert.equal(r.response.status, 200, `${label}: the upstream tool response itself is unchanged`);
    assert.equal(r.status.evidence.host_activation, false, `${label}: a conflicting header cannot satisfy the WorkBuddy activation gate`);
    assert.equal(r.status.ready, false, label);
    assert.equal(r.state.host, 'WorkBuddy', `${label}: a conflicting host header cannot rewrite the stored host`);
    assert.equal(r.state.host_activation_verified_at, undefined, `${label}: no one-time activation evidence is written`);
    assert.equal(r.state.ready_at, undefined, `${label}: no READY is signed`);
    assert.equal(r.state.receipt_id, undefined, `${label}: no receipt is issued`);
    assert.deepEqual(Object.keys(r.state).sort(), Object.keys(missing.state).sort(),
      `${label}: exactly the state the same call leaves with no header at all`);
  }
});

// ffef528b B6 PR-6b: whimwren.com is the default upstream (CURRENT_UPSTREAM_ORIGIN).
// 489152fa B8: it is also the only trusted upstream.
test('whimwren.com is the default and only trusted upstream', async () => {
  const f = fixture();
  try {
    // Without the variable the default upstream is whimwren.com.
    delete f.env.WHIMWREN_UPSTREAM_ORIGIN;
    const created = await create(f), key = 'req:' + created.request_id;
    const state = JSON.parse(f.rows.get(key));
    assert.equal(state.upstream_origin, publicOrigin);
    assert.equal(state.upstream_resource, publicOrigin + '/mcp');
    const skill = await f.run(`/connect/skill/${created.request_id}/${created.challenge}`);
    assert.equal(skill.status, 200);
    assert.equal(f.calls.at(-1).request.url, publicOrigin + '/whimwren-agent.md');
    // An unconfigured origin stays rejected before anything is stored or fetched.
    f.env.WHIMWREN_UPSTREAM_ORIGIN = 'https://untrusted.example';
    const before = f.calls.length;
    const rejected = await f.run('/connect/api/request', { method: 'POST' });
    assert.equal(rejected.status, 500);
    assert.match(await rejected.text(), /invalid_upstream_origin/);
    assert.equal(f.calls.length, before);
    // 489152fa B8: the retired issuers are rejected like any other unconfigured origin.
    for (const retired of retiredOrigins) {
      f.env.WHIMWREN_UPSTREAM_ORIGIN = retired;
      const refused = await f.run('/connect/api/request', { method: 'POST' });
      assert.equal(refused.status, 500, retired);
      assert.match(await refused.text(), /invalid_upstream_origin/);
    }
    assert.equal(f.calls.length, before);
    const typed = await f.run(`/connect/api/manifest/${created.request_id}?challenge=${created.challenge}&host=Codex`);
    const manifest = await typed.json();
    assert.equal(new URL(manifest.host_profile.mcp.url).pathname, '/connect/mcp/whimwren');
    assert.equal(new URL(manifest.host_profile.mcp.url).origin, publicOrigin);
  } finally { globalThis.fetch = originalFetch; }
});

test('an already stored whimwren.com upstream stays accepted for its MCP and skill audiences', async () => {
  const whimwren = 'https://whimwren.com';
  const f = fixture(whimwren);
  try {
    const session = await create(f), key = 'req:' + session.request_id;
    const stored = JSON.parse(f.rows.get(key));
    stored.upstream_origin = whimwren; stored.upstream_resource = whimwren + '/mcp';
    f.rows.set(key, JSON.stringify(stored));
    const seen = [];
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      seen.push(request.url);
      return request.url === whimwren + '/mcp'
        ? Response.json({ error: 'authorization_required' }, { status: 401, headers: {
          'www-authenticate': `Bearer resource_metadata="${whimwren}/.well-known/oauth-protected-resource/mcp"` } })
        : new Response(contract);
    };
    const skill = await f.run(`/connect/skill/${session.request_id}/${session.challenge}`);
    assert.equal(skill.status, 200);
    const mcp = await f.run(`/connect/mcp?request_id=${session.request_id}&challenge=${session.challenge}`);
    assert.equal(mcp.status, 401);
    assert.equal(mcp.headers.get('www-authenticate'),
      `Bearer resource_metadata="${whimwren}/.well-known/oauth-protected-resource/mcp"`);
    const status = await f.run(`/connect/api/status/${session.request_id}?challenge=${session.challenge}`);
    assert.equal(status.status, 200);
    assert.deepEqual(seen, [whimwren + '/whimwren-agent.md', whimwren + '/mcp']);
  } finally { globalThis.fetch = originalFetch; }
});

// 489152fa B6 PR-2: connect is built from its own source and does not import the
// Cloud Worker, so its two served-path constants are compared here with the
// single source in apps/whimwren-cloud/worker/served-paths.mjs.
test('connect reads the served paths of the Cloud Worker single source', async () => {
  const [source, served] = await Promise.all([
    readFile(new URL('../worker.mjs', import.meta.url), 'utf8'),
    import('../../whimwren-cloud/worker/served-paths.mjs'),
  ]);
  const literal = value => new RegExp(`=([\'"])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`);
  assert.match(source, literal(served.AGENT_CONTRACT_PATH), 'AGENT_PATH must equal AGENT_CONTRACT_PATH');
  assert.match(source, literal(served.DISCOVERY_PATH), 'DISCOVERY_PATH must equal DISCOVERY_PATH');
  assert.match(source, new RegExp(`const AGENT_PATH=[\'"]`), 'connect declares AGENT_PATH');
  assert.match(source, new RegExp(`DISCOVERY_PATH=[\'"]`), 'connect declares DISCOVERY_PATH');
  assert.equal(served.AGENT_CONTRACT_PATH, '/whimwren-agent.md');
  assert.equal(served.DISCOVERY_PATH, '/.well-known/whimwren-continuity');
  // B8-H removed the legacy paths; neither the Cloud Worker nor connect names them.
  assert.equal('LEGACY_AGENT_CONTRACT_PATH' in served, false);
  assert.equal('LEGACY_DISCOVERY_PATH' in served, false);
  assert.equal(source.includes('/clued-agent.md'), false);
  assert.equal(source.includes('/.well-known/clued-continuity'), false);
  // 489152fa B8: the retired issuers and their typed paths are gone from the source.
  assert.equal(source.includes('pixelgrav.com'), false);
  assert.equal(source.includes('/connect/mcp/legacy'), false);
  assert.equal(source.includes('/connect/mcp/whimwren'), false);
});

// 489152fa B8: /connect/mcp/whimwren is the only typed MCP endpoint. The retired typed
// endpoints answer 404 without forwarding, even with the selectors of a live record.
test('B8: only the whimwren typed MCP endpoint remains', async () => {
  const f = fixture(), restoreRequest = workersRequestShim();
  try {
    const session = await create(f), selectors = `?request_id=${session.request_id}&challenge=${session.challenge}`;
    const seen = [];
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      seen.push(url.origin);
      assert.equal(url.pathname, '/mcp');
      return Response.json({ error: 'authorization_required' }, { status: 401, headers: {
        'www-authenticate': `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"` } });
    };
    const options = { headers: { Authorization: 'Bearer audience-token' } };
    const response = await f.run('/connect/mcp/whimwren' + selectors, options);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), `Bearer resource_metadata="${canonical}/.well-known/oauth-protected-resource/mcp"`);
    assert.deepEqual(seen, [canonical]);
    seen.length = 0;
    for (const retired of ['/connect/mcp/legacy', '/connect/mcp/kooyumi']) {
      for (const suffix of [selectors, '']) {
        const refused = await f.run(retired + suffix, options);
        assert.equal(refused.status, 404, retired + suffix);
        assert.deepEqual(await refused.json(), { error: 'not_found' });
      }
    }
    assert.deepEqual(seen, [], 'a retired typed endpoint never forwards');
  } finally { globalThis.fetch = originalFetch; restoreRequest(); }
});

// 489152fa B8: the page keeps the user's theme and host choice under whimwren-* keys
// and reads an old clued-* key once, moving it to the new key.
test('B8: the Connect page stores whimwren-* preferences and migrates an old clued-* key once', async () => {
  const f = fixture();
  try {
    const html = await (await f.run('/connect')).text();
    assert.match(html, /localStorage\.setItem\('whimwren-theme',v\)/);
    assert.match(html, /localStorage\.setItem\('whimwren-host',h\)/);
    assert.equal(/setItem\('whimwren-/.test(html), false, 'nothing is written under an old key');
    const source = /function pref\(k\)\{.*?return v\}/.exec(html)?.[0];
    assert.ok(source, 'the page declares its preference reader');
    const store = new Map([['whimwren-theme', 'dark'], ['clued-host', 'Codex'], ['whimwren-host', 'Cursor']]);
    const localStorage = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
    const pref = new Function('localStorage', source + '\nreturn pref;')(localStorage);
    assert.equal(pref('theme'), 'dark', 'an old value is read once as the fallback');
    assert.equal(store.get('whimwren-theme'), 'dark');
    assert.equal(store.has('clued-theme'), false, 'the old key is moved, not kept');
    assert.equal(pref('host'), 'Cursor', 'the new key wins over an old one');
    assert.equal(store.get('whimwren-host'), 'Codex', 'an old key is left alone when the new key is set');
    assert.equal(pref('missing'), null);
  } finally { globalThis.fetch = originalFetch; }
});
