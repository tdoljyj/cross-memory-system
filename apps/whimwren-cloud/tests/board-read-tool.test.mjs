import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

// whimwren_board_read over the Worker transport (Task 503ec706, design v0.5 step 2): any client that speaks MCP reads
// the board with this tool alone. The database side is in project-board-sections-db.test.mjs; here every RPC is mocked.

const env = { WHIMWREN_DB_GATEWAY_TOKEN: 'test-worker-gateway',
  ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const TOOL = 'whimwren_board_read';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const bindingToken = `whimwren_bnd_${'b'.repeat(43)}`;
const oauthToken = 'account-or-legacy-oauth-token';

const ask = async (token, method, params) => {
  const worker = await loadContinuityWorker();
  const response = await worker.fetch(new Request('https://whimwren.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env, ctx);
  return (await response.json()).result;
};
async function callTool(t, token, args, answer) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    calls.push({ rpc: /\/rpc\/([^/?]+)$/.exec(String(input))?.[1], body: JSON.parse(init.body) });
    return Response.json(answer);
  });
  const result = await ask(token, 'tools/call', { name: TOOL, arguments: args });
  const mine = calls.filter(({ rpc, body }) => rpc === 'whimwren_board_read_v1' || body.p_tool === TOOL);
  assert.equal(mine.length, 1, JSON.stringify(calls.map(call => call.rpc)));
  return { result, call: mine[0] };
}

test('the board tool is advertised without any switch, read-only, with a closed input', async () => {
  const { tools } = await ask(bindingToken, 'tools/list');
  const tool = tools.find(({ name }) => name === TOOL);
  assert.ok(tool, 'advertised');
  assert.deepEqual(tool._meta['whimwren/requiredScopes'], ['context:read']);
  assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.idempotentHint],
    [true, false, true]);
  assert.deepEqual(tool.inputSchema.required, ['project_id']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['filter', 'limit', 'offset', 'project_id', 'session_ref']);
  assert.deepEqual(tool.inputSchema.properties.filter.enum, ['mine', 'todo', 'in_progress', 'merging', 'waiting_owner',
    'waiting_dependency', 'paused', 'completed']);
  assert.match(tool.description, /whimwren_work_claim/);
});

test('a connection token reaches the board function with the input as given, without the host annotation', async t => {
  const args = { project_id: PROJECT, filter: 'mine', session_ref: 'session-a', limit: 5, offset: 0 };
  const { result, call } = await callTool(t, bindingToken, { ...args, _meta: { host: 1 } }, { status: 'ok', total: 0, tasks: [] });
  assert.equal(call.rpc, 'whimwren_board_read_v1');
  assert.deepEqual(call.body.p_input, args);
  assert.match(call.body.p_token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).status, 'ok');
});

test('an account token goes through the OAuth dispatcher', async t => {
  const { call } = await callTool(t, oauthToken, { project_id: PROJECT }, { status: 'ok', total: 0, tasks: [] });
  assert.equal(call.rpc, 'whimwren_oauth_call');
  assert.deepEqual(call.body, { p_tool: TOOL, p_input: { project_id: PROJECT } });
});

test('a refused read is an error result that keeps the reason', async t => {
  const { result } = await callTool(t, bindingToken, { project_id: PROJECT },
    { status: 'rejected', error_code: 'project_not_found' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /project_not_found/);
});
