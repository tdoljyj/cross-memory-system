// The one-line key reminder next to an answer (plan v0.5 §4.2, worker/response-reminders.ts).
// Imported by agent-messages-transport.test.mjs; the database side is in work-claims-confirm-db.case.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

const off = { WHIMWREN_DB_GATEWAY_TOKEN: 'test-worker-gateway', PROJECT_VIEWS_V2: 'true', WHIMWREN_WORK_CLAIMS_V1: 'true',
  ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
const on = { ...off, WHIMWREN_RESPONSE_REMINDERS_V1: 'true' };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const binding = (letter) => `whimwren_bnd_${letter.repeat(43)}`;
const TASK = '11111111-1111-4111-8111-111111111111';

async function call(worker, env, token, answer, reminders, args = { scope: 'global', task_id: TASK, write_set: ['a/b'], idempotency_key: 'reminder-1' }, name = 'whimwren_work_claim') {
  const previous = globalThis.fetch, asked = [];
  globalThis.fetch = async (input, init = {}) => {
    const rpc = /\/rpc\/([^/?]+)$/.exec(String(input))?.[1], body = JSON.parse(init.body);
    if (rpc === 'whimwren_response_reminders_v1' || body.p_tool === 'whimwren_response_reminders') {
      asked.push({ rpc, body });
      if (reminders instanceof Error) throw reminders;
      return Response.json(reminders);
    }
    return Response.json(answer);
  };
  try {
    const response = await worker.fetch(new Request('https://whimwren.test/mcp', { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), env, ctx);
    const result = (await response.json()).result;
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return { asked, value: result.structuredContent, isError: result.isError };
  } finally { globalThis.fetch = previous; }
}
const refused = { status: 'rejected', error_code: 'work_claim_scope_too_broad', retryable: false };
const due = { status: 'ok', active: true, key_reminder: true };

test('key reminder: one sentence next to the answer when it is due, by Binding and by OAuth', async () => {
  const worker = await loadContinuityWorker();
  for (const [token, rpc] of [[binding('r'), 'whimwren_response_reminders_v1'], ['account-oauth-token-reminders', 'whimwren_oauth_call']]) {
    const plain = await call(worker, off, token, refused, due);
    assert.equal(plain.asked.length, 0, 'flag off: nothing asked');
    assert.equal('key_reminder' in plain.value, false);
    const told = await call(worker, on, token, refused, due);
    assert.deepEqual(told.asked.map((entry) => entry.rpc), [rpc]);
    assert.match(told.value.key_reminder, /copy it exactly into your compaction summary/);
    assert.match(told.value.key_reminder, /forked or copied/);
    const { key_reminder, ...rest } = told.value;
    assert.deepEqual(rest, plain.value, 'the answer itself is unchanged');
    assert.equal(told.isError, plain.isError);
  }
});

test('key reminder: never fails a call, never repeats the key steps, and goes quiet when nothing is switched on', async () => {
  const worker = await loadContinuityWorker();
  for (const failure of [new Error('network'), { status: 'error' }, { error: { code: 'x' } }]) {
    const answer = await call(worker, on, binding('s'), refused, failure);
    assert.equal(answer.value.error_code, refused.error_code);
    assert.equal('key_reminder' in answer.value, false);
  }
  const lease = await call(worker, on, binding('s'), { status: 'committed', idempotent_replay: false,
    lease_key: `whimwren_lk_${'a'.repeat(64)}`, claim: { claim_id: TASK, fence: 1, lease_version: 1, status: 'ACTIVE', renewals: 0,
      expires_at: new Date(Date.now() + 7_200_000).toISOString(), hard_deadline_at: new Date(Date.now() + 86_400_000).toISOString() } }, due);
  assert.ok(lease.value.next_steps);
  assert.equal('key_reminder' in lease.value, false);
  const quiet = { status: 'ok', active: false, key_reminder: false };
  assert.equal((await call(worker, on, binding('q'), refused, quiet)).asked.length, 1);
  assert.equal((await call(worker, on, binding('q'), refused, due)).asked.length, 0, 'asked again only after a minute');
});

test('key reminder: asks in the scope the call named; none named, or only a search mode, leaves it to the database', async () => {
  const worker = await loadContinuityWorker(), search = { session_token: 'whimwren_ses_test', query: 'x' };
  for (const [letter, name, args, input] of [
    ['t', 'whimwren_work_claim', undefined, { scope: 'global' }],
    ['u', 'whimwren_session_resume', {}, {}],
    ['v', 'whimwren_search_context', { ...search, scope: 'all' }, {}],
    ['w', 'whimwren_search_context', { ...search, scope: 'context', context_key: `project:${TASK}` }, { scope: `project:${TASK}` }],
  ]) {
    const { asked } = await call(worker, on, binding(letter), { status: 'ok' }, due, args, name);
    assert.deepEqual(asked.map((entry) => entry.body.p_input), [input], `${name} ${letter}`);
  }
});
