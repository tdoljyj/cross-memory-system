import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

// 489152fa B8-G: tools/call only accepts the public whimwren_* names; the tests keep the
// internal whimwren_X name as their key and send its public name on the wire.
const publicName = (name) => (typeof name === 'string' ? name.replace(/^clued_/, 'whimwren_') : name);

// Task 8ba4ef85 items 4 and 6: resume used to make three serial database round
// trips (the tool, then the live-claims read, then the inbox summary), renew
// two. The two fold-in reads are independent, so they now run concurrently.
// Client advisories batch 1 adds one advisory sync after them (a resume with
// no client_report skips the advisory context read): resume is three serial
// steps, renew two (its summary needs the committed claim), checkpoint one.
// Every read keeps its own token, scope and input.

const env = { WHIMWREN_DB_GATEWAY_TOKEN: 'test-worker-gateway', ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) },
  PROJECT_VIEWS_V2: 'true', WHIMWREN_WORK_CLAIMS_V1: 'true', WHIMWREN_AGENT_MESSAGES_V1: 'true' };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const bindingToken = `whimwren_bnd_${'s'.repeat(43)}`;
const oauthToken = 'account-or-legacy-oauth-token';
const CLAIM = '33333333-3333-4333-8333-333333333333';
const SCOPE = 'project:55555555-5555-4555-8555-555555555555';

const mcp = (token, name, args = {}) => new Request('https://whimwren.test/mcp', {
  method: 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: publicName(name), arguments: args } }),
});
const isSummary = ({ rpc, body }) => rpc === 'whimwren_agent_inbox_summary_v1' || body.p_tool === 'whimwren_agent_inbox_summary';
const isClaims = ({ rpc, body }) => rpc === 'whimwren_work_claims_active_v1' || body.p_tool === 'whimwren_work_claims_active';
const isAdvisories = ({ rpc, body }) => rpc === 'whimwren_client_advisories_sync_v1' || body.p_tool === 'whimwren_client_advisories';

// A database call answers at once, except that the calls of one wave are held until the whole wave has started:
// `waves` lists how many calls each wave has (resume: the tool, then both fold-in reads together). Concurrent code starts
// the second call of a wave while the first is held, so both fall in one serial step; serial code never starts it, and
// the held call is let go after `GIVE_UP_MS` to count it as a second step. Nothing here depends on how fast the host is:
// the answer to "were they together" is whether the wave filled, not whether a timer beat a slow call. `steps` counts
// serial steps: a call that starts while none is in flight begins a new step.
const GIVE_UP_MS = 30_000;
function measuredFetch(answer, waves) {
  const previous = globalThis.fetch;
  const calls = [];
  let inflight = 0;
  let steps = 0;
  let wave = 0, filled = 0, release = null, held = null;
  globalThis.fetch = async (input, init = {}) => {
    const rpc = /\/rpc\/([^/?]+)$/.exec(String(input))?.[1];
    const call = { rpc, body: JSON.parse(init.body), authorization: new Headers(init.headers).get('authorization') };
    calls.push(call);
    if (inflight === 0) steps += 1;
    inflight += 1;
    const size = waves[Math.min(wave, waves.length - 1)];
    filled += 1;
    if (filled >= size) {
      filled = 0; wave += 1;
      const open = release; release = null; held = null;
      if (open) open();
    } else {
      held = new Promise((resolve) => { release = resolve; });
      const timer = setTimeout(() => release?.(), GIVE_UP_MS);
      await held; clearTimeout(timer);
    }
    await Promise.resolve();
    inflight -= 1;
    return Response.json(answer(call));
  };
  return { calls, steps: () => steps, restore: () => { globalThis.fetch = previous; } };
}

const resume = { status: 'restored', session_token: 'session-test', version: 7, active_constraints: [] };
const hooks = [{ project_id: '11111111-2222-4333-8444-555555555555', repository: 'github.com/octo/site', mode: 'record', version: 2 }];
const claims = { status: 'ok', active_work_claims: [], work_claim_profile: {}, project_hooks: hooks,
  project_hooks_scope: ['*'] };
const summary = { status: 'ok', unread_count: 1, open_request_count: 0, awaiting_reply_count: 0, latest_unread: [] };
const renewed = { status: 'committed', receipt_id: 'r-2', claim: { claim_id: CLAIM, lease_version: 2 } };
const answerResume = (call) => (isSummary(call) ? summary : isClaims(call) ? claims
  : isAdvisories(call) ? { status: 'ok', advisories: [] } : resume);

test('resume reads claims and inbox concurrently, then syncs advisories: three serial steps, four calls, same result', async () => {
  const worker = await loadContinuityWorker();
  for (const token of [bindingToken, oauthToken]) {
    const m = measuredFetch(answerResume, [1, 2, 1]);
    try {
      const result = (await (await worker.fetch(mcp(token, 'clued_session_resume',
        { context_key: SCOPE, client_session_id: 'session-b' }), env, ctx)).json()).result.structuredContent;
      assert.equal(m.calls.length, 4);
      assert.equal(m.steps(), 3, 'resume: tool, both fold-in reads together, then the advisory sync');
      assert.equal(result.agent_inbox.unread_count, 1);
      assert.deepEqual(result.active_work_claims, []);
      assert.deepEqual(result.project_hooks, hooks, 'the project hook settings reach the resume result');
      assert.deepEqual(result.project_hooks_scope, ['*'], 'with the projects the list speaks for');
      assert.equal(result.session_token, 'session-test');
      assert.deepEqual(result.client_advisories, []);
      assert.match(result.mcp_tools.manifest_hash, /^[0-9a-f]{64}$/);
      assert.equal(result.mcp_tools.manifest_spec, 1);
      assert.ok(Number.isInteger(result.mcp_tools.tool_count) && result.mcp_tools.tool_count > 0);
      // Isolation: both fold-ins carry the caller's own credential, the requested scope, and nothing else.
      const [tool] = m.calls;
      for (const call of m.calls) {
        assert.equal(call.authorization, tool.authorization);
        if (token === bindingToken) assert.equal(call.body.p_token_hash, tool.body.p_token_hash);
      }
      assert.deepEqual(m.calls.find(isClaims).body.p_input, { scope: SCOPE });
      assert.deepEqual(m.calls.find(isSummary).body.p_input, { scope: SCOPE, session_ref: 'session-b' });
      // No client_report was sent, so the advisory fold-in is the sync alone:
      // no context read, and the sync says no report arrived.
      const advisories = m.calls.filter(isAdvisories);
      assert.equal(advisories.length, 1);
      assert.equal(advisories[0].body.p_input.action, 'sync');
      assert.equal(advisories[0].body.p_input.report_present, false);
    } finally { m.restore(); }
  }

  // With a client_report the advisory fold-in reads context first (scopes and
  // the skill grace clock), then syncs: one more serial step.
  const m = measuredFetch(answerResume, [1, 2, 1, 1]);
  try {
    await worker.fetch(mcp(bindingToken, 'clued_session_resume',
      { context_key: SCOPE, client_report: { installation_id: 'install-1234', host_kind: 'muse', source: 'observed' } }), env, ctx);
    assert.equal(m.calls.length, 5);
    assert.equal(m.steps(), 4);
    assert.deepEqual(m.calls.filter(isAdvisories).map((call) => call.body.p_input.action), ['context', 'sync']);
  } finally { m.restore(); }
});

test('a refused or failed resume makes no fold-in read; a failing fold-in does not fail the resume', async () => {
  const worker = await loadContinuityWorker();
  const refused = measuredFetch(() => ({ error: 'resume_failed' }), [1]);
  try {
    const result = (await (await worker.fetch(mcp(bindingToken, 'clued_session_resume', {}), env, ctx)).json()).result.structuredContent;
    assert.deepEqual(result, { error: 'resume_failed' });
    assert.equal(refused.calls.length, 1);
  } finally { refused.restore(); }

  const previous = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async (input, init = {}) => {
    called += 1;
    const body = JSON.parse(init.body);
    const rpc = /\/rpc\/([^/?]+)$/.exec(String(input))?.[1];
    if (isSummary({ rpc, body }) || isClaims({ rpc, body })) throw new Error('database unavailable');
    return Response.json(resume);
  };
  try {
    const result = (await (await worker.fetch(mcp(bindingToken, 'clued_session_resume', {}), env, ctx)).json()).result.structuredContent;
    assert.equal(result.status, 'restored');
    assert.equal(called, 4, 'tool, both failing fold-ins, and the advisory sync');
    assert.deepEqual(result.client_advisories, [], 'the advisory sync still answers when the fold-ins fail');
    assert.equal('project_hooks' in result, false, 'an unread setting is left out, so the plugin keeps its cache');
  } finally { globalThis.fetch = previous; }
});

test('renew is two serial steps and checkpoint one', async () => {
  const worker = await loadContinuityWorker();
  const renew = measuredFetch((call) => (isSummary(call) ? { ...summary, claim_id: CLAIM } : renewed), [1]);
  try {
    await worker.fetch(mcp(bindingToken, 'clued_work_renew',
      { scope: SCOPE, claim_id: CLAIM, fence: 1, lease_version: 1, progress_ref: 'sha-2' }), env, ctx);
    assert.equal(renew.calls.length, 2);
    assert.equal(renew.steps(), 2);
    assert.deepEqual(renew.calls.find(isSummary).body.p_input, { scope: SCOPE, claim_id: CLAIM });
  } finally { renew.restore(); }

  const checkpoint = measuredFetch(() => ({ status: 'committed', session_renewal: { session_token: 'session-next' } }), [1]);
  try {
    await worker.fetch(mcp(bindingToken, 'clued_session_checkpoint', { context_key: SCOPE }), env, ctx);
    assert.equal(checkpoint.calls.length, 1);
    assert.equal(checkpoint.steps(), 1);
  } finally { checkpoint.restore(); }
});
