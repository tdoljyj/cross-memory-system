import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

// whimwren_work_next over the Worker transport (Task 503ec706, design v0.5 step 3): any client that speaks MCP takes its
// next task with this tool alone. The database side is in work-next-db.test.mjs; here every RPC is mocked.

const env = { WHIMWREN_DB_GATEWAY_TOKEN: 'test-worker-gateway',
  ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const TOOL = 'whimwren_work_next';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const bindingToken = `whimwren_bnd_${'b'.repeat(43)}`;
const oauthToken = 'account-or-legacy-oauth-token';
const INPUT = { project_id: PROJECT, session_ref: 'session-a', idempotency_key: 'work-next-0001' };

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
  const mine = calls.filter(({ rpc, body }) => rpc === 'whimwren_work_next_v1' || body.p_tool === TOOL);
  return { result, calls, call: mine[0], count: mine.length };
}

test('the tool is advertised as a writing tool with a closed input, and its description is enough to use it', async () => {
  const { tools } = await ask(bindingToken, 'tools/list');
  const tool = tools.find(({ name }) => name === TOOL);
  assert.ok(tool, 'advertised');
  assert.deepEqual(tool._meta['whimwren/requiredScopes'], ['context:write']);
  assert.deepEqual([tool.annotations.readOnlyHint, tool.annotations.destructiveHint, tool.annotations.idempotentHint],
    [false, false, true]);
  assert.deepEqual(tool.inputSchema.required, ['project_id', 'session_ref', 'idempotency_key']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['ack_occupancy_id', 'holder_client', 'holder_label',
    'holder_session_title', 'idempotency_key', 'owner_named', 'project_id', 'release_occupancy_id', 'session_ref', 'task_id']);
  for (const word of [/ack_occupancy_id/, /release_occupancy_id/, /whimwren_work_claim/, /300 seconds/, /2 hours/,
    /unconfirmed/, /lapsed/, /work_next_not_open/, /fix_pr/, /close_out/]) assert.match(tool.description, word);
});

test('a connection token reaches the function with the input as given, without the host annotation', async t => {
  const { result, call, count } = await callTool(t, bindingToken, { ...INPUT, _meta: { host: 1 } },
    { status: 'ok', outcome: 'none', reason: 'nothing_todo' });
  assert.equal(count, 1);
  assert.equal(call.rpc, 'whimwren_work_next_v1');
  assert.deepEqual(call.body.p_input, INPUT);
  assert.match(call.body.p_token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).outcome, 'none');
});

test('an account token goes through the OAuth dispatcher', async t => {
  const { call } = await callTool(t, oauthToken, INPUT, { status: 'ok', outcome: 'none', reason: 'nothing_todo' });
  assert.equal(call.rpc, 'whimwren_oauth_call');
  assert.deepEqual(call.body, { p_tool: TOOL, p_input: INPUT });
});

test('a business refusal is a structured result that keeps the reason and is not reported as a failed write', async t => {
  const { result, calls } = await callTool(t, bindingToken, INPUT, { status: 'rejected', error_code: 'work_next_not_open' });
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /work_next_not_open/);
  assert.equal(calls.length, 1, JSON.stringify(calls.map(call => call.rpc)));
});

test('arguments outside the schema never reach the database', async t => {
  for (const bad of [{ ...INPUT, session_ref: undefined }, { ...INPUT, extra: 1 }, { ...INPUT, task_id: 'x' }]) {
    const { result, count } = await callTool(t, bindingToken, bad, { status: 'ok' });
    assert.equal(count, 0, JSON.stringify(bad));
    assert.notEqual(result?.isError, false);
    t.mock.reset();
  }
});
