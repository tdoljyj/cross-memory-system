import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

// whimwren_work_review_submit / whimwren_work_review_read over the Worker
// transport (Task 22c5a0ff, batch 1 slice 2): the receipt doors of migration
// 20261231230000 behind two MCP tools. The database side is in
// work-review-db.test.mjs; here every RPC is mocked.

const env = { WHIMWREN_DB_GATEWAY_TOKEN: 'test-worker-gateway',
  ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const SUBMIT = 'whimwren_work_review_submit';
const READ = 'whimwren_work_review_read';
const bindingToken = `whimwren_bnd_${'b'.repeat(43)}`;
const oauthToken = 'account-or-legacy-oauth-token';
const submitArgs = { repository: 'fixture/pr-task', pr_number: 7, head_sha: 'a'.repeat(40),
  base_ref: 'main', verdict: 'pass', findings_summary: 'x'.repeat(220),
  checked: ['diff_read', 'completion_criteria', 'tests_evidence'], idempotency_key: 'review-fixture-1' };
const readArgs = { repository: 'fixture/pr-task', pr_number: 7 };

const ask = async (token, method, params) => {
  const worker = await loadContinuityWorker();
  const response = await worker.fetch(new Request('https://whimwren.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), env, ctx);
  return (await response.json()).result;
};
async function callTool(t, token, name, args, answer) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    calls.push({ rpc: /\/rpc\/([^/?]+)$/.exec(String(input))?.[1], body: JSON.parse(init.body) });
    return Response.json(answer);
  });
  const result = await ask(token, 'tools/call', { name, arguments: args });
  const mine = calls.filter(({ rpc, body }) => rpc.startsWith('whimwren_work_review_') || body.p_tool === name);
  assert.equal(mine.length, 1, JSON.stringify(calls.map(call => call.rpc)));
  return { result, call: mine[0] };
}

test('both review tools are advertised without any switch, after the board tools, with closed inputs', async () => {
  const { tools } = await ask(bindingToken, 'tools/list');
  const names = tools.map(tool => tool.name);
  assert.deepEqual(names.slice(names.indexOf('whimwren_board_read')),
    ['whimwren_board_read', 'whimwren_work_next', 'whimwren_board_write', SUBMIT, READ]);
  const submit = tools.find(({ name }) => name === SUBMIT);
  const read = tools.find(({ name }) => name === READ);
  assert.deepEqual(submit._meta['whimwren/requiredScopes'], ['context:write']);
  assert.deepEqual(read._meta['whimwren/requiredScopes'], ['context:read']);
  assert.deepEqual([submit.annotations.readOnlyHint, submit.annotations.destructiveHint, submit.annotations.idempotentHint],
    [false, false, true]);
  assert.deepEqual([read.annotations.readOnlyHint, read.annotations.destructiveHint, read.annotations.idempotentHint],
    [true, false, true]);
  assert.deepEqual(submit.inputSchema.required,
    ['repository', 'pr_number', 'head_sha', 'base_ref', 'verdict', 'findings_summary', 'checked', 'idempotency_key']);
  assert.equal(submit.inputSchema.additionalProperties, false);
  assert.ok(!('claim_id' in submit.inputSchema.properties), 'claim_id is never self-reported');
  assert.deepEqual(submit.inputSchema.properties.verdict.enum, ['pass', 'conditional_pass', 'fail']);
  assert.equal(submit.inputSchema.properties.findings_summary.minLength, 200);
  assert.match(submit.description, /exact head/);
  assert.match(submit.description, /different connection \(Binding\)/);
  assert.match(submit.description, /fail is sticky/);
  assert.match(submit.description, /diff_read, completion_criteria and tests_evidence/);
  assert.match(submit.description, /Do not send claim_id/);
  assert.match(submit.description, /Required Whimwren scope: context:write\.$/);
  assert.deepEqual(read.inputSchema.required, ['repository', 'pr_number']);
  assert.equal(read.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(read.inputSchema.properties).sort(), ['pr_number', 'repository']);
  assert.match(read.description, /Required Whimwren scope: context:read\.$/);
});

test('a connection token reaches the submit door with the input as given, without the host annotation', async t => {
  const { result, call } = await callTool(t, bindingToken, SUBMIT, { ...submitArgs, _meta: { host: 1 } },
    { status: 'submitted', replayed: false, receipt: { receipt_seq: 3, verdict: 'pass' } });
  assert.equal(call.rpc, 'whimwren_work_review_submit_v1');
  assert.deepEqual(call.body.p_input, submitArgs);
  assert.match(call.body.p_token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).status, 'submitted');
});

test('a connection token reaches the read door, without the host annotation', async t => {
  const { result, call } = await callTool(t, bindingToken, READ, { ...readArgs, _meta: { host: 1 } },
    { status: 'ok', repository: 'fixture/pr-task', pr_number: 7, receipts: [] });
  assert.equal(call.rpc, 'whimwren_work_review_read_v1');
  assert.deepEqual(call.body.p_input, readArgs);
  assert.notEqual(result.isError, true);
});

test('an account token goes through the OAuth dispatcher for both tools', async t => {
  const submit = await callTool(t, oauthToken, SUBMIT, submitArgs, { status: 'submitted', replayed: false, receipt: {} });
  assert.equal(submit.call.rpc, 'whimwren_oauth_call');
  assert.deepEqual(submit.call.body, { p_tool: SUBMIT, p_input: submitArgs });
  const read = await callTool(t, oauthToken, READ, readArgs, { status: 'ok', receipts: [] });
  assert.equal(read.call.rpc, 'whimwren_oauth_call');
  assert.deepEqual(read.call.body, { p_tool: READ, p_input: readArgs });
});

test('a structured refusal is a result, not a tool error, for both tools', async t => {
  const submit = await callTool(t, bindingToken, SUBMIT, submitArgs,
    { status: 'rejected', code: 'review_same_binding' });
  assert.notEqual(submit.result.isError, true);
  assert.deepEqual(JSON.parse(submit.result.content[0].text), { status: 'rejected', code: 'review_same_binding' });
  const read = await callTool(t, bindingToken, READ, readArgs,
    { status: 'rejected', code: 'review_no_claim' });
  assert.notEqual(read.result.isError, true);
  assert.match(read.result.content[0].text, /review_no_claim/);
});
