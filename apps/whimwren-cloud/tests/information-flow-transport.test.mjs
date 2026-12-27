import assert from 'node:assert/strict';
import test from 'node:test';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

// 489152fa B8-G: tools/call only accepts the public whimwren_* names; the tests keep the
// internal whimwren_X name as their key and send its public name on the wire.
const publicName = (name) => (typeof name === 'string' ? name.replace(/^clued_/, 'whimwren_') : name);

const env = { WHIMWREN_DB_GATEWAY_TOKEN: "test-worker-gateway",
  PROJECT_VIEWS_V2: 'true',
  ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) },
};
const bindingToken = `whimwren_bnd_${'i'.repeat(43)}`;
const candidateId = '33333333-3333-4333-8333-333333333333';
const informationFlowTools = ['clued_intake_submit', 'clued_intake_list', 'clued_intake_withdraw',
  'clued_knowledge_propose', 'clued_context_pack'];
// 489152fa B6 batch 1: tools/list publishes whimwren_* names; B8-G: tools/call
// takes them too (mcp() sends the public name of the internal clued_* names below).
const informationFlowPublicTools = informationFlowTools.map((name) => 'whimwren_' + name.slice('clued_'.length));

function mcp(token, name, args = {}) {
  return new Request('https://whimwren.test/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: publicName(name), arguments: args } }),
  });
}

function rest(pathname, { method = 'POST', token = 'account-jwt', body } = {}) {
  return new Request(`https://whimwren.test${pathname}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function withStorage(handler, run) {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) return Response.json({ id: '44444444-4444-4444-8444-444444444444' });
    const rpc = /\/rpc\/([^/?]+)$/.exec(url)?.[1];
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ rpc, body });
    return Response.json(handler(rpc, body));
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = previousFetch;
  }
}

test('the five Information Flow MCP tools are advertised with scopes, and no promotion tool exists', async () => {
  const worker = await loadContinuityWorker();
  const list = async (flags) => (await (await worker.fetch(new Request('https://whimwren.test/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }), flags, {})).json()).result.tools;
  const tools = await list(env);
  for (const name of informationFlowPublicTools) assert.ok(tools.find((tool) => tool.name === name), name);
  assert.ok(!tools.some((tool) => /promot|confirm|reject|polic|withdrawal/.test(tool.name)),
    'confirmation, promotion, policy and Evidence withdrawal stay Native-only');
  const scopes = Object.fromEntries(tools.filter((tool) => informationFlowPublicTools.includes(tool.name))
    .map((tool) => [tool.name, tool._meta['whimwren/requiredScopes']]));
  assert.deepEqual(scopes, {
    whimwren_intake_submit: ['context:write'], whimwren_intake_list: ['context:read'],
    whimwren_intake_withdraw: ['context:write'], whimwren_knowledge_propose: ['context:write'],
    whimwren_context_pack: ['context:read'],
  });
  const submit = tools.find((tool) => tool.name === 'whimwren_intake_submit');
  assert.equal(submit.inputSchema.additionalProperties, false);
  for (const smuggled of ['tier', 'authority', 'record_type', 'binding_id', 'source_kind']) {
    assert.ok(!(smuggled in submit.inputSchema.properties), smuggled);
  }
  const disabled = await list({ ...env, PROJECT_VIEWS_V2: 'false' });
  assert.ok(!disabled.some((tool) => informationFlowPublicTools.includes(tool.name)));
});

test('Binding and OAuth MCP calls reach the Binding entries; REST reaches the account entries', async () => {
  const worker = await loadContinuityWorker();
  await withStorage(() => ({ status: 'committed', receipt_id: 'r' }), async (calls) => {
    for (const name of informationFlowTools) {
      for (const token of [bindingToken, 'oauth-access-token']) {
        const response = await worker.fetch(mcp(token, name, { scope: 'global' }), env, {});
        assert.equal(response.status, 200, await response.clone().text());
      }
    }
    assert.deepEqual(calls.map(({ rpc, body }) => [rpc, body.p_tool ?? null]), informationFlowTools.flatMap((name) =>
      [[name.replace(/^clued_/, 'whimwren_'), null], ['whimwren_oauth_call', name]]));
    assert.ok(calls.filter(({ rpc }) => rpc !== 'whimwren_oauth_call')
      .every(({ body }) => /^[0-9a-f]{64}$/.test(body.p_token_hash) && !JSON.stringify(body).includes(bindingToken)));

    calls.length = 0;
    const submit = { idempotency_key: 'rest-intake-0001', scope: 'global', segment: {}, candidates: {} };
    assert.equal((await worker.fetch(rest('/v1/intake', { body: submit }), env, {})).status, 200);
    assert.equal((await worker.fetch(rest('/v1/knowledge/candidates', { body: { idempotency_key: 'rest-kp-0001' } }),
      env, {})).status, 200);
    assert.equal((await worker.fetch(rest(`/v1/intake/${candidateId}/withdraw`,
      { body: { idempotency_key: 'rest-wd-0001', base_version: 1 } }), env, {})).status, 200);
    assert.equal((await worker.fetch(rest('/v1/context/pack', { body: { scope: 'global' } }), env, {})).status, 200);
    assert.equal((await worker.fetch(rest('/v1/intake?scope=global&tier=knowledge&limit=5', { method: 'GET' }),
      env, {})).status, 200);
    assert.equal((await worker.fetch(rest('/v1/context/policies/confirmation', { body: { policy: {}, rationale: 'r',
      base_policy_version: 0 } }), env, {})).status, 200);
    assert.equal((await worker.fetch(rest('/v1/context/policies', { body: { idempotency_key: 'rest-policy-0001' } }),
      env, {})).status, 200);
    assert.deepEqual(calls.map(({ rpc }) => rpc), ['whimwren_user_intake_submit', 'whimwren_user_knowledge_propose',
      'whimwren_user_intake_withdraw', 'whimwren_user_context_pack', 'whimwren_user_intake_list',
      'whimwren_context_policy_confirmation_issue_v1', 'whimwren_context_policy_accept_v1']);
    assert.match(calls[0].body.p_received_payload_hash, /^[0-9a-f]{64}$/);
    assert.deepEqual(calls[0].body.p_input, submit);
    assert.equal(calls[2].body.p_input.candidate_id, candidateId, 'the path binds the candidate');
    assert.deepEqual(calls[4].body, { p_input: { scope: 'global', tier: 'knowledge', limit: 5 } });
  });
});

test('Native Information Flow routes reject Binding tokens before any RPC and validate input', async () => {
  const worker = await loadContinuityWorker();
  await withStorage(() => ({ status: 'committed' }), async (calls) => captureWarnings(async () => {
    for (const pathname of ['/v1/intake', '/v1/knowledge/candidates', `/v1/intake/${candidateId}/withdraw`,
      '/v1/context/pack', '/v1/context/policies/confirmation', '/v1/context/policies']) {
      const response = await worker.fetch(rest(pathname, { token: bindingToken, body: { idempotency_key: 'x'.repeat(8) } }),
        env, {});
      assert.equal(response.status, 401, pathname);
    }
    assert.equal((await worker.fetch(rest('/v1/intake', { method: 'GET', token: bindingToken }), env, {})).status, 401);
    assert.equal((await worker.fetch(rest('/v1/intake?scope=global&authority=user_explicit', { method: 'GET' }),
      env, {})).status, 422);
    assert.equal((await worker.fetch(rest('/v1/intake?limit=0', { method: 'GET' }), env, {})).status, 422);
    assert.equal((await worker.fetch(rest('/v1/intake?limit=201', { method: 'GET' }), env, {})).status, 422);
    assert.equal((await worker.fetch(rest('/v1/intake?scope=global&scope=profile', { method: 'GET' }), env, {})).status, 422);
    assert.equal((await worker.fetch(rest(`/v1/intake/${candidateId}/withdraw`, {
      body: { idempotency_key: 'rest-wd-0002', candidate_id: '55555555-5555-4555-8555-555555555555', base_version: 1 },
    }), env, {})).status, 422, 'a body candidate_id cannot redirect the path-bound candidate');
    // Candidate Knowledge has no withdraw route; unknown actions and ids are not served.
    for (const pathname of [`/v1/knowledge/candidates/${candidateId}/withdraw`, `/v1/intake/${candidateId}/approve`,
      `/v1/intake/not-a-uuid/promote`]) {
      assert.equal((await worker.fetch(rest(pathname, { body: {} }), env, {})).status, 404, pathname);
    }
    const wrongMethod = await worker.fetch(rest('/v1/knowledge/candidates', { method: 'GET' }), env, {});
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
    assert.equal((await worker.fetch(rest('/v1/intake', { body: {} }), { ...env, PROJECT_VIEWS_V2: 'false' }, {}))
      .status, 404);
    assert.equal(calls.length, 0, 'no storage RPC ran');
  }));
});

test('rejected Receipts map to HTTP status, and oversize bodies stop at the transport', async () => {
  const worker = await loadContinuityWorker();
  await withStorage((rpc) => rpc === 'whimwren_user_intake_withdraw'
    ? { status: 'rejected', error_code: 'candidate_version_conflict' }
    : { status: 'rejected', error_code: 'knowledge_source_not_human_confirmed' }, async (calls) => {
    assert.equal((await worker.fetch(rest('/v1/knowledge/candidates', { body: { idempotency_key: 'rest-kp-0002' } }),
      env, {})).status, 422);
    assert.equal((await worker.fetch(rest(`/v1/intake/${candidateId}/withdraw`,
      { body: { idempotency_key: 'rest-wd-0003', base_version: 9 } }), env, {})).status, 409);
    const huge = { idempotency_key: 'rest-huge-0001', scope: 'global', client_label: 'x'.repeat(1024 * 1024) };
    assert.equal((await worker.fetch(rest('/v1/intake', { body: huge }), env, {})).status, 413);
    const hugeMcp = await worker.fetch(mcp(bindingToken, 'clued_intake_submit', huge), env, {});
    assert.equal(hugeMcp.status, 413);
    assert.equal(calls.length, 2);
  });
});

test('Information Flow writes schedule the post-commit projection refresh', async () => {
  const worker = await loadContinuityWorker();
  const refreshEnv = { ...env, WHIMWREN_PROJECTION_BUILDER_TOKEN: `whimwren_bnd_${'p'.repeat(43)}` };
  await withStorage((rpc) => rpc?.startsWith('whimwren_mcp_projection_refresh') ? { status: 'idle' } : { status: 'committed' },
    async () => {
      const scheduled = [];
      const ctx = { waitUntil(promise) { scheduled.push(promise); }, passThroughOnException() {} };
      for (const pathname of ['/v1/intake', '/v1/knowledge/candidates', `/v1/intake/${candidateId}/withdraw`,
        '/v1/context/policies']) {
        const before = scheduled.length;
        const response = await worker.fetch(rest(pathname, { body: { idempotency_key: 'refresh-0001', base_version: 1 } }),
          refreshEnv, ctx);
        assert.equal(response.status, 200, pathname);
        assert.equal(scheduled.length, before + 1, pathname);
      }
      const before = scheduled.length;
      await worker.fetch(rest('/v1/intake?scope=global', { method: 'GET' }), refreshEnv, ctx);
      assert.equal(scheduled.length, before, 'reads do not schedule a refresh');
      await Promise.allSettled(scheduled);
    });
});

const nativeActions = [
  ['information', `/v1/intake/${candidateId}`],
  ['knowledge', `/v1/knowledge/candidates/${candidateId}`],
];

async function captureWarnings(run) {
  const previous = console.warn;
  const lines = [];
  console.warn = (line) => { lines.push(String(line)); };
  try {
    return await run(lines);
  } finally {
    console.warn = previous;
  }
}

test('E2E-02 (i)/(ii): Binding or missing tokens are refused before any RPC on confirmation, promote and reject',
  async () => {
    const worker = await loadContinuityWorker();
    await withStorage(() => ({ status: 'committed' }), async (calls) => captureWarnings(async (lines) => {
      for (const [tier, base] of nativeActions) {
        for (const action of ['confirmation', 'promote', 'reject']) {
          for (const token of [bindingToken, null]) {
            // (i) user_explicit + user_confirmed; (ii) note as observed.
            for (const body of [{ idempotency_key: 'bnd-promote-0001', authority: 'user_explicit', user_confirmed: true },
              { idempotency_key: 'bnd-promote-0002', record_type: 'note', authority: 'observed' }]) {
              const request = new Request(`https://whimwren.test${base}/${action}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
                body: JSON.stringify(body),
              });
              const response = await worker.fetch(request, env, {});
              assert.equal(response.status, 401, `${tier} ${action}`);
            }
          }
        }
      }
      assert.equal(calls.length, 0, 'no storage call ran, not even /auth/v1/user');
      assert.equal(lines.length, 2 * 3 * 2 * 2);
      for (const line of lines) {
        const entry = JSON.parse(line);
        assert.equal(entry.event, 'information_flow_native_route_denied');
        assert.equal(entry.reason, 'binding_or_missing_token');
        assert.ok(['confirmation', 'promote', 'reject'].includes(entry.route));
        assert.ok(['information', 'knowledge'].includes(entry.tier));
        assert.ok(!line.includes(bindingToken), 'the token is never logged');
      }
    }));
  });

test('Native confirmation, promote and reject bind tier and candidate from the path and run exactly one RPC',
  async () => {
    const worker = await loadContinuityWorker();
    await withStorage((rpc) => rpc === 'whimwren_candidate_confirmation_issue_v1'
      ? { status: 'issued', confirmation_token: 'clued_cft_x', view_digest: 'a'.repeat(64) }
      : { status: 'committed', supplemental: { outcome: rpc === 'whimwren_candidate_reject_v1' ? 'rejected' : 'promoted' } },
    async (calls) => {
      for (const [tier, base] of nativeActions) {
        calls.length = 0;
        const confirmation = await worker.fetch(rest(`${base}/confirmation`, { body: { base_version: 1,
          authority: 'inferred', confidence: 0.8 } }), env, {});
        assert.equal(confirmation.status, 200);
        assert.equal(confirmation.headers.get('cache-control'), 'no-store');
        assert.equal(confirmation.headers.get('pragma'), 'no-cache');
        const promote = await worker.fetch(rest(`${base}/promote`, { body: { idempotency_key: 'native-promote-0001',
          base_version: 1, confirmation_token: 'clued_cft_x', view_digest: 'a'.repeat(64) } }), env, {});
        assert.equal(promote.status, 200);
        const reject = await worker.fetch(rest(`${base}/reject`.replace(candidateId, candidateId.toUpperCase()),
          { body: { idempotency_key: 'native-reject-0001', base_version: 1 } }), env, {});
        assert.equal(reject.status, 200);
        assert.deepEqual(calls.map(({ rpc }) => rpc), ['whimwren_candidate_confirmation_issue_v1',
          'whimwren_candidate_promote_v1', 'whimwren_candidate_reject_v1']);
        for (const { body } of calls) {
          assert.equal(body.p_input.tier, tier);
          assert.equal(body.p_input.candidate_id, candidateId, 'the path binds a lower-case candidate id');
        }
        assert.deepEqual(Object.keys(calls[0].body), ['p_input'], 'issuing carries no payload hash');
        assert.ok(!('confirmation_token' in calls[0].body.p_input));
        assert.match(calls[1].body.p_received_payload_hash, /^[0-9a-f]{64}$/);
        assert.match(calls[2].body.p_received_payload_hash, /^[0-9a-f]{64}$/);
      }

      calls.length = 0;
      const refused = [
        [`/v1/intake/${candidateId}/confirmation`, { base_version: 1, confirmation_token: 'clued_cft_x' }],
        [`/v1/intake/${candidateId}/promote`, { idempotency_key: 'native-promote-0002', tier: 'knowledge' }],
        [`/v1/knowledge/candidates/${candidateId}/reject`, { idempotency_key: 'native-reject-0002', tier: 'information' }],
        [`/v1/intake/${candidateId}/reject`, { idempotency_key: 'native-reject-0003',
          candidate_id: '55555555-5555-4555-8555-555555555555' }],
      ];
      for (const [pathname, body] of refused) {
        assert.equal((await worker.fetch(rest(pathname, { body }), env, {})).status, 422, pathname);
      }
      assert.equal(calls.length, 0, 'refused bodies run no RPC');
      for (const pathname of [`/v1/intake/${candidateId}/promote`, `/v1/knowledge/candidates/${candidateId}/confirmation`]) {
        const wrong = await worker.fetch(rest(pathname, { method: 'GET' }), env, {});
        assert.equal(wrong.status, 405, pathname);
        assert.equal(wrong.headers.get('allow'), 'POST, OPTIONS');
      }
      assert.equal((await worker.fetch(rest(`/v1/intake/${candidateId}/promote`, { body: {} }),
        { ...env, PROJECT_VIEWS_V2: 'false' }, {})).status, 404);
    });
  });

test('promotion results map to HTTP status, including the RFC 9470 step-up challenge', async () => {
  const worker = await loadContinuityWorker();
  const cases = [
    [{ status: 'rejected', error_code: 'reauthentication_required', authoritative: false }, 401],
    [{ status: 'rejected', error_code: 'confirmation_token_reused' }, 403],
    [{ status: 'rejected', error_code: 'confirmation_token_same_request' }, 403],
    [{ status: 'rejected', error_code: 'confirmation_token_session_id_required', authoritative: false }, 403],
    [{ status: 'rejected', error_code: 'confirmation_view_stale' }, 409],
    [{ status: 'rejected', error_code: 'candidate_not_pending' }, 409],
    [{ status: 'rejected', error_code: 'candidate_expired' }, 409],
    [{ status: 'rejected', error_code: 'promotion_record_rejected:NOW_CONFLICT' }, 409],
    [{ status: 'rejected', error_code: 'candidate_promote_unknown_field' }, 422],
    [{ status: 'committed', supplemental: { outcome: 'conflict' } }, 409],
    [{ status: 'committed', supplemental: { outcome: 'expired' } }, 409],
    [{ status: 'committed', supplemental: { outcome: 'promoted' } }, 200],
    [{ status: 'failed', error_code: 'promotion_record_failed:x' }, 500],
  ];
  for (const [result, status] of cases) {
    await withStorage(() => result, async () => {
      for (const action of ['confirmation', 'promote']) {
        const response = await worker.fetch(rest(`/v1/intake/${candidateId}/${action}`,
          { body: { idempotency_key: 'status-map-0001', base_version: 1 } }), env, {});
        assert.equal(response.status, status, `${action} ${JSON.stringify(result)}`);
        const challenge = response.headers.get('www-authenticate');
        if (result.error_code === 'reauthentication_required') {
          assert.match(challenge, /^Bearer error="insufficient_user_authentication".*max_age="900"$/);
        } else {
          assert.equal(challenge, null);
        }
      }
    });
  }
});

test('promotion routes schedule the post-commit projection refresh', async () => {
  const worker = await loadContinuityWorker();
  const refreshEnv = { ...env, WHIMWREN_PROJECTION_BUILDER_TOKEN: `whimwren_bnd_${'p'.repeat(43)}` };
  await withStorage((rpc) => rpc?.startsWith('whimwren_mcp_projection_refresh') ? { status: 'idle' }
    : { status: 'committed', supplemental: { outcome: 'promoted' } }, async () => {
    const scheduled = [];
    const ctx = { waitUntil(promise) { scheduled.push(promise); }, passThroughOnException() {} };
    for (const [, base] of nativeActions) {
      for (const action of ['promote', 'reject']) {
        const before = scheduled.length;
        const response = await worker.fetch(rest(`${base}/${action}`,
          { body: { idempotency_key: 'refresh-promote-01', base_version: 1 } }), refreshEnv, ctx);
        assert.equal(response.status, 200);
        assert.equal(scheduled.length, before + 1, `${base}/${action}`);
      }
    }
    await Promise.allSettled(scheduled);
  });
});

test('MCP exposes no confirmation, promotion or reject tool', async () => {
  const worker = await loadContinuityWorker();
  await withStorage(() => ({ status: 'committed' }), async (calls) => {
    for (const name of ['whimwren_candidate_promote_v1', 'whimwren_candidate_confirmation_issue_v1', 'whimwren_candidate_reject_v1',
      'whimwren_intake_promote', 'whimwren_intake_confirm']) {
      const response = await worker.fetch(mcp(bindingToken, name, { idempotency_key: 'mcp-promote-0001' }), env, {});
      const envelope = await response.json();
      assert.ok(!envelope.result?.structuredContent || envelope.result.isError, name);
      assert.match(JSON.stringify(envelope), /unknown|not found|Unknown/i, name);
    }
    assert.ok(!calls.some(({ rpc }) => /promote|confirmation|reject/.test(rpc ?? '')), 'no promotion RPC ran');
  });
});

// S5: Evidence withdrawal (contract 5.1, 6.4) is Native-only and REST-only.
const evidenceId = '66666666-6666-4666-8666-666666666666';
const withdrawalPaths = [
  [`/v1/evidence/${evidenceId}/withdrawal/confirmation`, 'evidence_withdrawal_confirmation'],
  [`/v1/evidence/${evidenceId}/withdrawal`, 'evidence_withdraw'],
];

test('S5: Evidence withdrawal routes refuse Binding or missing tokens before any RPC', async () => {
  const worker = await loadContinuityWorker();
  await withStorage(() => ({ status: 'committed' }), async (calls) => captureWarnings(async (lines) => {
    for (const [pathname, route] of withdrawalPaths) {
      for (const token of [bindingToken, null]) {
        const response = await worker.fetch(new Request(`https://whimwren.test${pathname}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
          body: JSON.stringify({ idempotency_key: 'bnd-wd-0001', base_version: 0, reason: 'r' }),
        }), env, {});
        assert.equal(response.status, 401, pathname);
        const entry = JSON.parse(lines.at(-1));
        assert.deepEqual(entry, { event: 'information_flow_native_route_denied', route,
          reason: 'binding_or_missing_token' });
        assert.ok(!lines.at(-1).includes(bindingToken), 'the token is never logged');
      }
    }
    assert.equal(calls.length, 0, 'no storage call ran, not even /auth/v1/user');
  }));
});

test('S5: Evidence withdrawal binds the Evidence id from the path and runs exactly one RPC', async () => {
  const worker = await loadContinuityWorker();
  await withStorage((rpc) => rpc === 'whimwren_evidence_withdrawal_confirmation_issue_v1'
    ? { status: 'issued', confirmation_token: 'clued_cwt_x', view_digest: 'a'.repeat(64) }
    : { status: 'committed', supplemental: { outcome: 'withdrawn' } }, async (calls) => {
    const confirmation = await worker.fetch(rest(`/v1/evidence/${evidenceId.toUpperCase()}/withdrawal/confirmation`,
      { body: { base_version: 0, reason: 'Wrong source' } }), env, {});
    assert.equal(confirmation.status, 200);
    assert.equal(confirmation.headers.get('cache-control'), 'no-store');
    assert.equal(confirmation.headers.get('pragma'), 'no-cache');
    const withdraw = await worker.fetch(rest(`/v1/evidence/${evidenceId}/withdrawal`, { body: {
      idempotency_key: 'native-wd-0001', base_version: 0, confirmation_token: 'clued_cwt_x', view_digest: 'a'.repeat(64),
    } }), env, {});
    assert.equal(withdraw.status, 200);
    assert.deepEqual(calls.map(({ rpc }) => rpc), ['whimwren_evidence_withdrawal_confirmation_issue_v1',
      'whimwren_evidence_withdraw_v1']);
    assert.deepEqual(Object.keys(calls[0].body), ['p_input'], 'issuing carries no payload hash');
    assert.deepEqual(calls[0].body.p_input, { base_version: 0, reason: 'Wrong source', evidence_id: evidenceId },
      'the path binds a lower-case Evidence id');
    assert.equal(calls[1].body.p_input.evidence_id, evidenceId);
    assert.match(calls[1].body.p_received_payload_hash, /^[0-9a-f]{64}$/);

    calls.length = 0;
    const refused = [
      [`/v1/evidence/${evidenceId}/withdrawal/confirmation`, { base_version: 0, reason: 'r', confirmation_token: 'x' }],
      [`/v1/evidence/${evidenceId}/withdrawal/confirmation`, { base_version: 0, reason: 'r',
        evidence_id: '77777777-7777-4777-8777-777777777777' }],
      [`/v1/evidence/${evidenceId}/withdrawal`, { idempotency_key: 'native-wd-0002',
        evidence_id: '77777777-7777-4777-8777-777777777777' }],
    ];
    for (const [pathname, body] of refused) {
      assert.equal((await worker.fetch(rest(pathname, { body }), env, {})).status, 422, JSON.stringify(body));
    }
    for (const [pathname] of withdrawalPaths) {
      const wrong = await worker.fetch(rest(pathname, { method: 'GET' }), env, {});
      assert.equal(wrong.status, 405, pathname);
      assert.equal(wrong.headers.get('allow'), 'POST, OPTIONS');
    }
    for (const pathname of [`/v1/evidence/${evidenceId}/withdrawal/extra`, `/v1/evidence/${evidenceId}/withdrawal/confirm`]) {
      assert.equal((await worker.fetch(rest(pathname, { body: {} }), env, {})).status, 404, pathname);
    }
    assert.equal(calls.length, 0, 'refused requests run no RPC');
  });
});

test('S5: withdrawal and invalidation results map to HTTP status', async () => {
  const worker = await loadContinuityWorker();
  const cases = [
    [{ status: 'rejected', error_code: 'evidence_withdrawal_version_conflict' }, 409],
    [{ status: 'rejected', error_code: 'evidence_already_withdrawn' }, 409],
    [{ status: 'rejected', error_code: 'confirmation_token_revoked' }, 403],
    [{ status: 'rejected', error_code: 'reauthentication_required' }, 401],
    [{ status: 'rejected', error_code: 'evidence_withdrawal_reason_required' }, 422],
    [{ status: 'committed', supplemental: { outcome: 'withdrawn' } }, 200],
  ];
  for (const [result, status] of cases) {
    await withStorage(() => result, async () => {
      for (const [pathname] of withdrawalPaths) {
        const response = await worker.fetch(rest(pathname, { body: { idempotency_key: 'status-wd-0001',
          base_version: 0 } }), env, {});
        assert.equal(response.status, status, `${pathname} ${JSON.stringify(result)}`);
      }
    });
  }
  for (const code of ['knowledge_evidence_withdrawn', 'knowledge_source_evidence_withdrawn']) {
    await withStorage(() => ({ status: 'rejected', error_code: code }), async () => {
      const response = await worker.fetch(rest('/v1/knowledge/candidates', { body: { idempotency_key: 'status-kp-0001' } }),
        env, {});
      assert.equal(response.status, 409, code);
    });
  }
});

test('S5: the withdrawal route schedules the post-commit projection refresh', async () => {
  const worker = await loadContinuityWorker();
  const refreshEnv = { ...env, WHIMWREN_PROJECTION_BUILDER_TOKEN: `whimwren_bnd_${'p'.repeat(43)}` };
  await withStorage((rpc) => rpc?.startsWith('whimwren_mcp_projection_refresh') ? { status: 'idle' }
    : { status: 'committed', supplemental: { outcome: 'withdrawn' } }, async () => {
    const scheduled = [];
    const ctx = { waitUntil(promise) { scheduled.push(promise); }, passThroughOnException() {} };
    const response = await worker.fetch(rest(`/v1/evidence/${evidenceId}/withdrawal`,
      { body: { idempotency_key: 'refresh-wd-0001', base_version: 0 } }), refreshEnv, ctx);
    assert.equal(response.status, 200);
    assert.equal(scheduled.length, 1);
    await Promise.allSettled(scheduled);
  });
});
