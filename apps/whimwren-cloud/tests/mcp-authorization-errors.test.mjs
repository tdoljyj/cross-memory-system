import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, stop } from 'esbuild';

const directory = await mkdtemp(path.join(os.tmpdir(), 'whimwren-auth-errors-'));
await build({ entryPoints: ['worker/continuity.ts'], outdir: directory, bundle: true,
  platform: 'node', format: 'esm', outExtension: { '.js': '.mjs' } });
stop();
const { handleContinuityRequest: handle } = await import(pathToFileURL(path.join(directory, 'continuity.mjs')));
const env = { WHIMWREN_DB_GATEWAY_TOKEN: "test-worker-gateway", SUPABASE_URL: 'https://storage.invalid', SUPABASE_PUBLISHABLE_KEY: 'fixture-public-key' };
const request = token => new Request('https://whimwren.example/mcp', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_project_list', arguments: { limit: 10 } } }),
});

// A complete write to an existing record: an incomplete one is refused before the database decides on permission (Task f0be28e2).
const existingRecordWrite = { operation: 'update', scope: 'global', id: '00000000-0000-4000-8000-000000000001', base_version: 1,
  record_type: 'task', record_schema_version: 1, lifecycle_status: 'active', idempotency_key: 'fixture:permission-refusal',
  authority: 'observed', confidence_reason: 'fixture', mutation: {} };

function mutateRequest(token = 'whimwren_bnd_isolated-fixture') {
  return new Request('https://whimwren.example/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 19, method: 'tools/call', params: {
      name: 'whimwren_record_mutate', arguments: existingRecordWrite,
    } }),
  });
}

test('an ambiguous binding refusal requests permissions only for a live connection', async () => {
  const original = globalThis.fetch;
  const recordsEnv = { ...env, PROJECT_VIEWS_V2: 'true' };
  try {
    for (const active of [false, true]) {
      const calls = [];
      globalThis.fetch = async (url, init) => {
        const endpoint = new URL(url).pathname;
        const input = JSON.parse(init.body);
        calls.push(endpoint);
        assert.match(input.p_token_hash, /^[a-f0-9]{64}$/);
        if (endpoint === '/rest/v1/rpc/whimwren_authorization_status_v12') return Response.json({ active });
        assert.equal(endpoint, '/rest/v1/rpc/whimwren_record_mutate');
        return Response.json({ code: '42501', message: 'binding_not_authorized' }, { status: 401 });
      };
      const response = await handle(mutateRequest(), recordsEnv);
      assert.equal(response.status, active ? 200 : 403);
      assert.equal(response.headers.has('www-authenticate'), false);
      const body = await response.json();
      if (active) {
        assert.equal(body.result.isError, true);
        assert.deepEqual(body.result.structuredContent.error.suggested_request.resources, ['permission:global/write']);
      } else {
        assert.equal(body.error.message, 'authorization_revoked_or_expired');
        assert.equal(JSON.stringify(body).includes('suggested_request'), false);
        assert.equal(JSON.stringify(body).includes('clued_owner_request'), false);
      }
      assert.deepEqual(calls, [
        '/rest/v1/rpc/whimwren_record_mutate', '/rest/v1/rpc/whimwren_authorization_status_v12',
      ]);
    }
  } finally { globalThis.fetch = original; }
});

test('an unavailable live-connection check never guesses a permission request', async () => {
  const original = globalThis.fetch;
  try {
    const calls = [];
    globalThis.fetch = async url => {
      const endpoint = new URL(url).pathname;
      calls.push(endpoint);
      if (endpoint === '/rest/v1/rpc/whimwren_authorization_status_v12') return Response.json({}, { status: 503 });
      assert.equal(endpoint, '/rest/v1/rpc/whimwren_record_mutate');
      return Response.json({ code: '42501', message: 'binding_not_authorized' }, { status: 401 });
    };
    const response = await handle(mutateRequest(), { ...env, PROJECT_VIEWS_V2: 'true' });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(JSON.stringify(body).includes('suggested_request'), false);
    assert.equal(JSON.stringify(body).includes('clued_owner_request'), false);
    assert.deepEqual(calls, [
      '/rest/v1/rpc/whimwren_record_mutate', '/rest/v1/rpc/whimwren_authorization_status_v12',
    ]);
  } finally { globalThis.fetch = original; }
});

test('invalid connection-status responses fail closed without raw RPC details or permission advice', async t => {
  const original = globalThis.fetch;
  const privateStatus = 'PRIVATE-STATUS-RPC-DO-NOT-ECHO';
  const fixtures = [
    { name: 'malformed JSON', response: () => new Response(`${privateStatus}: {"active":`, {
      headers: { 'content-type': 'application/json' }, statusText: privateStatus,
    }) },
    { name: 'JSON null', response: () => Response.json(null) },
    { name: 'empty array', response: () => Response.json([]) },
    { name: 'array containing an active connection', response: () => Response.json([
      { active: true, diagnostic: privateStatus },
    ]) },
    { name: 'missing active', response: () => Response.json({ diagnostic: privateStatus,
      suggested_request: { action: 'connection.permission', resources: ['permission:global/write'] },
    }) },
    ...[null, 'true', 'false', 0, 1, [], { active: true }].map(active => ({
      name: `non-boolean active ${JSON.stringify(active)}`,
      response: () => Response.json({ active, diagnostic: privateStatus }),
    })),
    { name: 'RPC error containing private details', response: () => Response.json({
      code: 'PRIVATE-STATUS-RPC-CODE', message: privateStatus, details: privateStatus,
    }, { status: 503 }) },
  ];
  try {
    for (const fixture of fixtures) await t.test(fixture.name, async () => {
      const calls = [];
      globalThis.fetch = async url => {
        const endpoint = new URL(url).pathname;
        calls.push(endpoint);
        if (endpoint === '/rest/v1/rpc/whimwren_authorization_status_v12') return fixture.response();
        assert.equal(endpoint, '/rest/v1/rpc/whimwren_record_mutate');
        return Response.json({ code: '42501', message: 'binding_not_authorized' }, { status: 401 });
      };
      const response = await handle(mutateRequest(), { ...env, PROJECT_VIEWS_V2: 'true' });
      assert.equal(response.status, 503);
      assert.equal(response.headers.has('www-authenticate'), false);
      const body = await response.json();
      assert.equal(body.result, undefined);
      assert.equal(body.error.message, 'Connection authorization status is unavailable.');
      assert.equal(body.error.data, undefined);
      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes(privateStatus), false);
      assert.equal(serialized.includes('PRIVATE-STATUS-RPC-CODE'), false);
      assert.equal(serialized.includes('suggested_request'), false);
      assert.equal(serialized.includes('clued_owner_request'), false);
      assert.deepEqual(calls, [
        '/rest/v1/rpc/whimwren_record_mutate', '/rest/v1/rpc/whimwren_authorization_status_v12',
      ]);
    });
  } finally { globalThis.fetch = original; }
});

test('expired and unknown connection-status refusals never become permission requests', async t => {
  const original = globalThis.fetch;
  const privateStatus = 'PRIVATE-INACTIVE-STATUS-DO-NOT-ECHO';
  try {
    for (const reason of ['expired', 'unknown']) await t.test(reason, async () => {
      const calls = [];
      globalThis.fetch = async url => {
        const endpoint = new URL(url).pathname;
        calls.push(endpoint);
        if (endpoint === '/rest/v1/rpc/whimwren_authorization_status_v12') {
          return Response.json({ active: false, reason, diagnostic: privateStatus });
        }
        assert.equal(endpoint, '/rest/v1/rpc/whimwren_record_mutate');
        return Response.json({ code: '42501', message: 'binding_not_authorized' }, { status: 401 });
      };
      const response = await handle(mutateRequest(), { ...env, PROJECT_VIEWS_V2: 'true' });
      assert.equal(response.status, 403);
      assert.equal(response.headers.has('www-authenticate'), false);
      const body = await response.json();
      assert.equal(body.result, undefined);
      assert.equal(body.error.message, 'authorization_revoked_or_expired');
      assert.equal(body.error.data.code, '42501');
      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes(privateStatus), false);
      assert.equal(serialized.includes('suggested_request'), false);
      assert.equal(serialized.includes('clued_owner_request'), false);
      assert.deepEqual(calls, [
        '/rest/v1/rpc/whimwren_record_mutate', '/rest/v1/rpc/whimwren_authorization_status_v12',
      ]);
    });
  } finally { globalThis.fetch = original; }
});

test('legacy JWT binding refusals do not impersonate a Binding for a status lookup', async t => {
  const original = globalThis.fetch;
  const legacyJwt = [
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ sub: '00000000-0000-4000-8000-000000000001', role: 'authenticated' })).toString('base64url'),
    'isolated-fixture-signature',
  ].join('.');
  const fixtures = [
    { name: 'project read', tool: 'whimwren_project_list', request: () => request(legacyJwt) },
    { name: 'record write', tool: 'whimwren_record_mutate', request: () => mutateRequest(legacyJwt) },
  ];
  try {
    for (const fixture of fixtures) await t.test(fixture.name, async () => {
      const calls = [];
      globalThis.fetch = async (url, init) => {
        const endpoint = new URL(url).pathname;
        calls.push(endpoint);
        assert.equal(endpoint, '/rest/v1/rpc/whimwren_oauth_call', 'legacy JWTs must not query Binding status');
        assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${legacyJwt}`);
        const input = JSON.parse(init.body);
        assert.equal(input.p_tool, fixture.tool);
        assert.equal(Object.hasOwn(input, 'p_token_hash'), false);
        return Response.json({ code: '42501', message: 'binding_not_authorized' }, { status: 401 });
      };
      const response = await handle(fixture.request(), { ...env, PROJECT_VIEWS_V2: 'true' });
      assert.equal(response.status, 403);
      assert.equal(response.headers.has('www-authenticate'), false);
      const body = await response.json();
      assert.equal(body.result, undefined);
      assert.equal(body.error.message, 'binding_not_authorized');
      assert.equal(body.error.data.code, '42501');
      const serialized = JSON.stringify(body);
      assert.equal(serialized.includes('suggested_request'), false);
      assert.equal(serialized.includes('clued_owner_request'), false);
      assert.deepEqual(calls, ['/rest/v1/rpc/whimwren_oauth_call']);
    });
  } finally { globalThis.fetch = original; }
});

test('a revoked or expired connection stays an HTTP 403 without an OAuth challenge', async () => {
  const original = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async url => {
      calls++;
      assert.equal(new URL(url).pathname, '/rest/v1/rpc/whimwren_project_list_v2');
      return Response.json({ code: '42501', message: 'authorization_revoked_or_expired' }, { status: 401 });
    };
    const response = await handle(request('whimwren_bnd_isolated-fixture'), env);
    assert.equal(response.status, 403);
    assert.equal(response.headers.has('www-authenticate'), false);
    const body = await response.json();
    assert.equal(body.error.code, -32000);
    assert.equal(body.error.message, 'authorization_revoked_or_expired');
    assert.equal(body.error.data.code, '42501');
    assert.equal(calls, 1);
  } finally { globalThis.fetch = original; }
});

test('a missing context or action is a tool error that says what to request (PermissionSimplification §3.2)', async () => {
  const original = globalThis.fetch;
  const project = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const recordsEnv = { ...env, PROJECT_VIEWS_V2: 'true' };
  const mutate = args => new Request('https://whimwren.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer whimwren_bnd_isolated-fixture' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'whimwren_record_mutate', arguments: args } }),
  });
  try {
    for (const message of ['binding_not_authorized', 'resource_action_not_authorized']) {
      globalThis.fetch = async url => new URL(url).pathname === '/rest/v1/rpc/whimwren_authorization_status_v12'
        ? Response.json({ active: true })
        : Response.json({ code: '42501', message }, { status: 401 });
      const response = await handle(mutate({ ...existingRecordWrite, scope: `project:${project}` }), recordsEnv);
      assert.equal(response.status, 200);
      assert.equal(response.headers.has('www-authenticate'), false);
      const { id, result } = await response.json();
      assert.equal(id, 7);
      assert.equal(result.isError, true);
      const { error } = result.structuredContent;
      assert.equal(error.code, message);
      assert.equal(error.category, 'permission');
      assert.deepEqual(error.missing, { context: `project:${project}`, action: 'write', scope: 'context:write' });
      assert.deepEqual(error.suggested_request.resources, [`permission:project:${project}/write`]);
      assert.equal(error.suggested_request.action, 'connection.permission');
      assert.match(error.message, /whimwren_owner_request/);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    }
    globalThis.fetch = async () => Response.json({ code: '42501', message: 'resource_action_not_authorized' }, { status: 401 });
    const close = (await (await handle(mutate({ ...existingRecordWrite, operation: 'close', lifecycle_status: 'completed' }), recordsEnv)).json()).result;
    assert.deepEqual(close.structuredContent.error.suggested_request.resources, ['permission:global/close']);
    // Project lifecycle is not a connection.permission resource: no suggestion is guessed.
    const projects = (await (await handle(request('whimwren_bnd_isolated-fixture'), env)).json()).result;
    assert.equal(projects.isError, true);
    assert.equal(projects.structuredContent.error.code, 'resource_action_not_authorized');
    assert.equal('suggested_request' in projects.structuredContent.error, false);
  } finally { globalThis.fetch = original; }
});

test('a refused Project mutation says what the Agent can do next', async () => {
  const original = globalThis.fetch;
  const declared = { operation: 'create', user_confirmed: true,
    recognition: { confidence: 1, reason: 'Please create a project for the sample', source: 'v2_explicit_create' } };
  const mutate = args => new Request('https://whimwren.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer whimwren_bnd_isolated-fixture' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: 'whimwren_project_mutate', arguments: args } }),
  });
  try {
    for (const [args, message, expected] of [
      [declared, 'binding_not_authorized', /no write permission anywhere.*whimwren_owner_request/s],
      [{ operation: 'archive' }, 'binding_not_authorized', /ask the Owner to do it on the Projects page/],
      [{ operation: 'merge' }, 'resource_action_not_authorized', /no button for it yet/],
    ]) {
      globalThis.fetch = async url => new URL(url).pathname === '/rest/v1/rpc/whimwren_authorization_status_v12'
        ? Response.json({ active: true })
        : Response.json({ code: '42501', message }, { status: 401 });
      const response = await handle(mutate(args), env);
      assert.equal(response.status, 200);
      const { result } = await response.json();
      assert.equal(result.isError, true);
      const { error } = result.structuredContent;
      assert.equal(error.code, message);
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /reconnect|tick/i);
      assert.equal('suggested_request' in error, false);
    }
  } finally { globalThis.fetch = original; }
});

test('a create the Owner did not ask for reaches the Agent as a tool error that says so', async () => {
  const original = globalThis.fetch;
  const refusal = { status: 'rejected', error_code: 'project_create_requires_owner_request',
    message: 'Only the Owner asking for a Project creates one.' };
  globalThis.fetch = async () => Response.json(refusal);
  try {
    const response = await handle(new Request('https://whimwren.example/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer whimwren_bnd_isolated-fixture' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 24, method: 'tools/call',
        params: { name: 'whimwren_project_mutate', arguments: { operation: 'create' } } }),
    }), env);
    const { result } = await response.json();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error_code, refusal.error_code);
    assert.equal(result.structuredContent.message, refusal.message);
  } finally { globalThis.fetch = original; }
});

test('the published Project mutation tool is the frozen one, with the Owner declaration', async () => {
  const baseline = JSON.parse(await readFile(new URL('../evals/public-mcp/tools-list.baseline.json', import.meta.url), 'utf8'));
  const response = await handle(new Request('https://whimwren.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer whimwren_bnd_isolated-fixture' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  }), env);
  const published = (await response.json()).result.tools.find(tool => tool.name === 'whimwren_project_mutate');
  const frozen = baseline.tools.find(tool => tool.name === 'whimwren_project_mutate');
  assert.equal(published.description, frozen.description);
  assert.deepEqual(published.inputSchema, frozen.inputSchema);
  assert.deepEqual(published.inputSchema.properties.user_confirmed, { type: 'boolean' });
  assert.deepEqual(published.inputSchema.properties.recognition.properties.source.enum, ['v2_explicit_create']);
  assert.match(published.description, /only when the Owner explicitly asked/);
});

test('invalid JWT still challenges authentication', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ code: 'PGRST301', message: 'JWT expired' }, { status: 401 });
  try {
    const response = await handle(request('expired-jwt-fixture'), env);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /resource_metadata=/);
    assert.equal((await response.json()).error.code, -32001);
  } finally { globalThis.fetch = original; }
});

test('missing credentials challenge before storage; authorized empty list succeeds', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ projects: [] }); };
  try {
    const denied = await handle(request(), env);
    assert.equal(denied.status, 401);
    assert.equal(calls, 0);
    const response = await handle(request('whimwren_bnd_isolated-fixture'), env);
    assert.equal(response.status, 200);
    assert.equal(calls, 1);
    assert.deepEqual((await response.json()).result.structuredContent, { projects: [] });
  } finally { globalThis.fetch = original; }
});

test('contract-rule rejections return a tool error instead of an HTTP 403', async () => {
  const original = globalThis.fetch;
  try {
    for (const message of ['lifecycle_action_cannot_edit_record_content', 'resume_required', 'project_scope_mismatch',
      'checkpoint_event_not_authorized', 'session_context_mismatch', 'decision_event_requires_record']) {
      globalThis.fetch = async () => Response.json({ code: '42501', message }, { status: 401 });
      const response = await handle(request('whimwren_bnd_isolated-fixture'), env);
      assert.equal(response.status, 200);
      assert.equal(response.headers.has('www-authenticate'), false);
      const { result } = await response.json();
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.status, 'rejected');
      assert.equal(result.structuredContent.error.code, message);
      assert.equal(result.structuredContent.error.category, 'request_rule');
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    }
    globalThis.fetch = async () => Response.json(
      { code: '42501', message: 'lifecycle_action_cannot_edit_record_content' }, { status: 401 });
    const { result } = await (await handle(request('whimwren_bnd_isolated-fixture'), env)).json();
    assert.match(result.structuredContent.error.hint, /closure_summary/);
    globalThis.fetch = async () => Response.json({ code: '42501', message: 'session_context_mismatch' }, { status: 401 });
    const mismatch = (await (await handle(request('whimwren_bnd_isolated-fixture'), env)).json()).result;
    assert.match(mismatch.structuredContent.error.hint, /Omit context_key to use the session's own context/);
    globalThis.fetch = async () => Response.json({ code: '42501', message: 'decision_event_requires_record' }, { status: 401 });
    const decisionEvent = (await (await handle(request('whimwren_bnd_isolated-fixture'), env)).json()).result;
    // 489152fa B8-G: the hint names the public tool; a retired clued_ name would be refused.
  assert.match(decisionEvent.structuredContent.error.hint, /whimwren_record_mutate/);
  assert.doesNotMatch(decisionEvent.structuredContent.error.hint, /(?<![A-Za-z0-9_])clued_/);
    assert.match(decisionEvent.structuredContent.error.hint, /Do not resend it as another event type/);
  } finally { globalThis.fetch = original; }
});

test('a checkpoint covering another context\'s events is a tool error, not a firewall-looking 403', async () => {
  // BUG-20260924-003: this 42501 reached Hosts as HTTP 403, which they render as
  // "blocked by a firewall", and the Agent misreported an infrastructure failure.
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async url => {
      assert.equal(new URL(url).pathname, '/rest/v1/rpc/whimwren_mcp_commit_checkpoint');
      return Response.json({ code: '42501', message: 'checkpoint_event_not_authorized' }, { status: 401 });
    };
    const response = await handle(new Request('https://whimwren.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer whimwren_bnd_isolated-fixture' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'whimwren_session_checkpoint', arguments: {
          session_token: 'clued_ses_fixture', base_version: 1, context_key: 'global', snapshot: {},
          summary: 's', next_action: 'n',
          coverage: { mode: 'explicit', contexts: ['global'], tracks: ['t'], event_ids: [7] } } } }),
    }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.has('www-authenticate'), false);
    const { result } = await response.json();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'checkpoint_event_not_authorized');
    assert.equal(result.structuredContent.error.category, 'request_rule');
    assert.match(result.structuredContent.error.hint, /context_key/);
  } finally { globalThis.fetch = original; }
});

test('a malformed resume context_key is a tool error naming the key format', async () => {
  // A bare project UUID reached Hosts as HTTP 403 ("blocked by a firewall").
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async url => {
      assert.equal(new URL(url).pathname, '/rest/v1/rpc/whimwren_mcp_restore');
      return Response.json({ code: '42501', message: 'requested_context_not_authorized' }, { status: 401 });
    };
    const response = await handle(new Request('https://whimwren.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer whimwren_bnd_isolated-fixture' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'whimwren_session_resume', arguments: { context_key: '00000000-0000-4000-8000-000000000000' } } }),
    }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.has('www-authenticate'), false);
    const { result } = await response.json();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.code, 'requested_context_not_authorized');
    assert.equal(result.structuredContent.error.category, 'request_rule');
    assert.match(result.structuredContent.error.hint, /project:<canonical_project_id>/);
  } finally { globalThis.fetch = original; }
});

test('unlisted and authorization denials keep the HTTP 403', async () => {
  const original = globalThis.fetch;
  try {
    for (const message of ['record_not_authorized', 'context_access_denied', 'some_future_denial']) {
      globalThis.fetch = async () => Response.json({ code: '42501', message }, { status: 401 });
      const response = await handle(request('whimwren_bnd_isolated-fixture'), env);
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.message, message);
    }
    globalThis.fetch = async () => Response.json({ code: 'P0001', message: 'resume_required' }, { status: 400 });
    assert.equal((await handle(request('whimwren_bnd_isolated-fixture'), env)).status, 400);
  } finally { globalThis.fetch = original; }
});

const recordEnv = { ...env, PROJECT_VIEWS_V2: 'true' };
const recordInput = {
  operation: 'create', record_type: 'task', record_schema_version: 1,
  lifecycle_status: 'active', scope: 'global', authority: 'user_explicit',
  confidence_reason: 'Owner confirmed the exact fixture record', source_refs: [],
  source_unavailable_reason: 'Isolated transport fixture has no Evidence',
  mutation: { title: 'PRIVATE-TITLE-DO-NOT-ECHO', content: 'PRIVATE-CONTENT-DO-NOT-ECHO',
    type_fields: { execution_bucket: 'later' } }, idempotency_key: 'bug-20261001-001-fixture',
};
const recordRequest = (input, token = 'whimwren_bnd_isolated-fixture') => new Request('https://whimwren.example/mcp', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {
    name: 'whimwren_record_mutate', arguments: input } }),
});

async function recordRejection(input) {
  const response = await handle(recordRequest(input), recordEnv);
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('www-authenticate'), false);
  const body = await response.json();
  assert.equal(body.error, undefined);
  assert.equal(body.result.isError, true);
  assert.deepEqual(JSON.parse(body.result.content[0].text), body.result.structuredContent);
  assert.equal(body.result.structuredContent.status, 'rejected');
  assert.equal(body.result.structuredContent.error.code, 'INVALID_RECORD_FIELDS');
  assert.equal(body.result.structuredContent.error.category, 'request_validation');
  const text = JSON.stringify(body);
  assert.equal(text.includes(recordInput.mutation.title), false);
  assert.equal(text.includes(recordInput.mutation.content), false);
  return body.result.structuredContent.error;
}

test('record create exposes exact confirmation error without request text or a storage call', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { assert.fail('invalid create must not reach storage'); };
  try {
    for (const input of [recordInput, { ...recordInput, user_confirmed: false }]) {
      const error = await recordRejection(input);
      assert.deepEqual(error.missing_fields, []);
      assert.deepEqual(error.invalid_fields, [{ field: 'user_confirmed', error: 'authority_escalation_forbidden' }]);
      assert.match(error.hint, /records that the main claim is the Owner's own words in this conversation; do not ask the Owner again/);
      assert.deepEqual(Object.keys(error.create_contract), ['type_specific_fields']);
      assert.deepEqual(error.create_contract.type_specific_fields.task,
        { field: 'execution_bucket', error: 'task_execution_bucket_required' });
    }
  } finally { globalThis.fetch = original; }
});

test('missing source reason and task bucket are actionable tool errors without confirmation hints', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { assert.fail('invalid create must not reach storage'); };
  try {
    const { source_unavailable_reason: _omitted, ...missingReason } = { ...recordInput, user_confirmed: true };
    void _omitted;
    const reason = await recordRejection(missingReason);
    assert.deepEqual(reason.missing_fields, ['source_unavailable_reason']);
    assert.deepEqual(reason.invalid_fields, []);
    assert.equal(reason.hint, undefined);
    const bucket = await recordRejection({ ...recordInput, user_confirmed: true,
      mutation: { ...recordInput.mutation, type_fields: {} } });
    assert.deepEqual(bucket.invalid_fields,
      [{ field: 'mutation.type_fields.execution_bucket', error: 'task_execution_bucket_required' }]);
    assert.equal(bucket.hint, undefined);
  } finally { globalThis.fetch = original; }
});

test('non-object mutation envelope returns its structured 422 details as a tool error', async () => {
  const error = await recordRejection([]);
  assert.deepEqual(error.missing_fields,
    ['operation', 'record_type', 'mutation', 'source_refs', 'source_unavailable_reason']);
  assert.deepEqual(error.invalid_fields, []);
  assert.equal(error.create_contract, undefined);
});

test('record validation projection discards values, raw diagnostics and caller-shaped contracts', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error_code: 'INVALID_RECORD_FIELDS',
    message: recordInput.mutation.content, title: recordInput.mutation.title,
    missing_fields: ['source_unavailable_reason', recordInput.mutation.title, { value: 'secret' }],
    invalid_fields: [{ field: 'user_confirmed', error: 'authority_escalation_forbidden', value: 'secret' },
      { field: 'mutation.content', error: recordInput.mutation.content }],
    create_contract: { type_specific_fields: recordInput.mutation, secret: 'secret' } }, { status: 422 });
  try {
    const error = await recordRejection({ ...recordInput, operation: 'update', base_version: 1, user_confirmed: true,
      id: '00000000-0000-4000-8000-000000000001' });
    assert.deepEqual(error.missing_fields, ['source_unavailable_reason']);
    assert.deepEqual(error.invalid_fields, [{ field: 'user_confirmed', error: 'authority_escalation_forbidden' }]);
    assert.equal(JSON.stringify(error).includes('secret'), false);
    assert.deepEqual(error.create_contract.type_specific_fields.task,
      { field: 'execution_bucket', error: 'task_execution_bucket_required' });
  } finally { globalThis.fetch = original; }
});

test('record transport preserves message-only 422, authentication, authorization and server errors', async () => {
  const original = globalThis.fetch;
  try {
    const missingToken = await handle(recordRequest(recordInput, ''), recordEnv);
    assert.equal(missingToken.status, 401);
    for (const [upstreamStatus, details, expectedStatus] of [
      [422, { message: 'plain validation error' }, 422],
      [401, { code: 'PGRST301', message: 'JWT expired' }, 503],
      [401, { code: '42501', message: 'record_not_authorized' }, 403],
      [500, { message: 'server error' }, 500],
    ]) {
      globalThis.fetch = async () => Response.json(details, { status: upstreamStatus });
      const response = await handle(recordRequest({ ...recordInput, user_confirmed: true }), recordEnv);
      assert.equal(response.status, expectedStatus);
      assert.equal((await response.json()).result, undefined);
    }
    globalThis.fetch = async () => Response.json(
      { code: '42501', message: 'lifecycle_action_cannot_edit_record_content' }, { status: 401 });
    const response = await handle(recordRequest({ ...existingRecordWrite, operation: 'close',
      lifecycle_status: 'completed', source_refs: [] }), recordEnv);
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error.category, 'request_rule');
  } finally { globalThis.fetch = original; }
});

test('explicitly confirmed record create still commits through the canonical RPC', async () => {
  const original = globalThis.fetch;
  let mutations = 0, lists = 0;
  const input = { ...recordInput, user_confirmed: true };
  globalThis.fetch = async (url, init) => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/rest/v1/rpc/whimwren_record_list') {
      // Task b5b413e1: a committed task create lists similar open tasks (prompt only).
      lists++;
      assert.deepEqual(JSON.parse(init.body).p_input, {
        level: 'global', record_type: 'task', lifecycle_status: ['active'], limit: 200,
      });
      return Response.json({ records: [], page: { next_cursor: null } });
    }
    mutations++;
    assert.equal(endpoint, '/rest/v1/rpc/whimwren_record_mutate');
    assert.deepEqual(JSON.parse(init.body).p_input, input);
    return Response.json({ status: 'committed', receipt_id: '22222222-2222-4222-8222-222222222222' });
  };
  try {
    const response = await handle(recordRequest(input), recordEnv);
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.status, 'committed');
    assert.equal(mutations, 1);
    assert.equal(lists, 1);
    assert.deepEqual(result.structuredContent.supplemental.similar_tasks, []);
  } finally { globalThis.fetch = original; }
});

test('record tool discovery explains exact confirmation and the actual database value constraints', async () => {
  const response = await handle(new Request('https://whimwren.example/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }), recordEnv);
  const tool = (await response.json()).result.tools.find(tool => tool.name === 'whimwren_record_mutate');
  assert.match(tool.description, /authority=user_explicit \(the record's main claim is the Owner's own words in this conversation, or a retained Owner message checked as the Agent Contract requires\) requires user_confirmed=true/);
  assert.match(tool.description, /do not ask the Owner again before writing/);
  const fields = tool.inputSchema.properties.mutation.properties.type_fields.properties;
  assert.deepEqual(fields.execution_bucket.enum, ['now', 'next', 'blocked', 'later']);
  assert.match(fields.state_kind.description, /manual/);
  assert.match(fields.note_kind.description, /log/);
  for (const field of ['rationale', 'state_kind', 'fact_kind', 'note_kind']) {
    assert.equal(fields[field].enum, undefined);
    assert.match(fields[field].description, /No database value enum/);
  }
});
