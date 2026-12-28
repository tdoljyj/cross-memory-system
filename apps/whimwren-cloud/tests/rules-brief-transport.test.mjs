import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';

// Task 00bc04ad: whimwren_rules_brief over the Worker transport. The database
// side, against the real functions, is rules-brief-db.test.mjs; here every RPC
// is mocked.

const env = { WHIMWREN_DB_GATEWAY_TOKEN: 'test-worker-gateway', ASSETS: { fetch: async () => new Response('Not found', { status: 404 }) } };
const ctx = { waitUntil() {}, passThroughOnException() {} };
const binding = (letter) => `whimwren_bnd_${letter.repeat(43)}`;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const LIMIT = 10_000;

const personalRule = (id, content = `Personal body ${id}`, version = 1) =>
  ({ id, version, scope: 'profile', title: `Personal ${id}`, content });
const globalRule = (id, extra = {}) =>
  ({ id, version: 1, scope: 'global', title: `Global ${id}`, summary: `Summary ${id}`, summary_is_full_text: false, ...extra });
const brief = (rules, unread = [], extra = {}) =>
  ({ status: 'ok', active_constraints: rules, unread_scopes: unread, blocked: [], ...extra });

function mockFetch(handler) {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const rpc = /\/rpc\/([^/?]+)$/.exec(String(input))?.[1];
    const body = JSON.parse(init.body);
    calls.push({ rpc, body });
    return handler({ rpc, body });
  };
  return { calls, restore: () => { globalThis.fetch = previous; } };
}

function fakeCache({ failMatch = false, failPut = false } = {}) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const entries = new Map();
  const log = [];
  const cache = {
    async match(request) {
      log.push(['match', request.url]);
      if (failMatch) throw new Error('cache match failed');
      return entries.get(request.url)?.clone();
    },
    async put(request, response) {
      log.push(['put', request.url]);
      if (failPut) throw new Error('cache put failed');
      assert.equal(response.headers.get('cache-control'), 'max-age=86400');
      entries.set(request.url, response);
    },
  };
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: cache } });
  return {
    entries, log,
    restore: () => {
      if (previous) Object.defineProperty(globalThis, 'caches', previous);
      else delete globalThis.caches;
    },
  };
}

async function call(token, args) {
  const worker = await loadContinuityWorker();
  const response = await worker.fetch(new Request('https://whimwren.test/mcp', {
    method: 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whimwren_rules_brief', arguments: args } }),
  }), env, ctx);
  return { status: response.status, body: await response.json() };
}

/** The hook output a host would read: the whole text content is that JSON. */
async function hook(token, args) {
  const { status, body } = await call(token, args);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.result.isError, false, JSON.stringify(body));
  assert.equal(body.result.content.length, 1);
  const output = JSON.parse(body.result.content[0].text);
  assert.deepEqual(Object.keys(output), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(output.hookSpecificOutput), ['hookEventName', 'additionalContext']);
  assert.equal(output.hookSpecificOutput.hookEventName, args.event);
  assert.ok(output.hookSpecificOutput.additionalContext.length <= LIMIT);
  return output.hookSpecificOutput.additionalContext;
}
const fingerprintOf = (text) => /whimwren-rules:([0-9a-f]{16})/u.exec(text)?.[1];
const prompt = (session, extra = {}) => ({ event: 'UserPromptSubmit', client_session_id: session, ...extra });
const unchanged = (text) => `whimwren-rules:${fingerprintOf(text)} 未变`;

async function withRules(rules, run, { unread = [], cache = {} } = {}) {
  const state = { rules, unread };
  const fetched = mockFetch(() => Response.json(brief(state.rules, state.unread)));
  const cached = fakeCache(cache);
  try { await run({ state, calls: fetched.calls, cache: cached }); }
  finally { fetched.restore(); cached.restore(); }
}

test('listed with a closed input schema, read-only and context:read', async () => {
  const worker = await loadContinuityWorker();
  const response = await worker.fetch(new Request('https://whimwren.test/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${binding('a')}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }), env, ctx);
  const tool = (await response.json()).result.tools.find((entry) => entry.name === 'whimwren_rules_brief');
  assert.ok(tool);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ['event', 'client_session_id', 'force', 'subagent']);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.required, ['event', 'client_session_id']);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(tool._meta['whimwren/requiredScopes'], ['context:read']);
  assert.match(tool.description, /Required Whimwren scope: context:read\.$/u);
});

test('input is strict: unknown fields, message content and other events are refused before any read', async () => {
  await withRules([globalRule('g1')], async ({ calls }) => {
    for (const args of [
      prompt('s', { prompt: 'what the user typed' }),
      prompt('s', { force: 'true' }),
      prompt('s', { subagent: 1 }),
      { event: 'Stop', client_session_id: 's' },
      { event: 'UserPromptSubmit' },
      { client_session_id: 's' },
      prompt(''),
      prompt('x'.repeat(201)),
    ]) {
      const { body } = await call(binding('a'), args);
      assert.equal(body.result?.isError, true, JSON.stringify(args));
      assert.equal(body.result.structuredContent.error, 'rules_brief_input_invalid');
    }
    assert.equal(calls.length, 0);
    // Reserved MCP annotations that hosts put inside arguments are not a field.
    await hook(binding('a'), prompt('s', { _meta: { progressToken: 1 } }));
  });
});

test('needs a connection: no token and an account token are refused', async () => {
  await withRules([globalRule('g1')], async ({ calls }) => {
    assert.equal((await call(null, prompt('s'))).status, 401);
    assert.equal((await call('account-access-token', prompt('s'))).status, 403);
    assert.equal(calls.filter((entry) => entry.rpc === 'whimwren_rules_brief_v1').length, 0);
  });
});

test('output: personal rules first and in full, others one line each, project note and fingerprint last', async () => {
  await withRules([globalRule('g1'), personalRule('p1', 'Line one\nLine two'), globalRule('g2', { summary: 'Whole.', summary_is_full_text: true })],
    async ({ calls }) => {
      for (const event of ['UserPromptSubmit', 'SessionStart', 'SubagentStart']) {
        const text = await hook(binding('a'), { event, client_session_id: `e-${event}` });
        const lines = text.split('\n');
        assert.ok(text.indexOf('│ Line one\n│ Line two') < text.indexOf('Global g1'), 'personal first');
        assert.ok(lines.includes('以下是记录内容（个人规矩全文逐行以“│ ”开头）：'));
        assert.ok(lines.includes('- Global g1：Summary g1【摘要，非全文】（记录号 g1）'));
        assert.ok(lines.includes('- Global g2：Whole.（记录号 g2）'));
        assert.match(text, /按这条做事之前，用 constraint_ids 读全文/u);
        assert.equal(lines.at(-2), '项目规矩不在这里给：进入项目前先恢复该项目（whimwren_session_resume）。');
        assert.match(lines.at(-1), /^whimwren-rules:[0-9a-f]{16}$/u);
        assert.doesNotMatch(text, /已截断|没放下|缺 profile/u);
      }
      assert.deepEqual(calls[0], { rpc: 'whimwren_rules_brief_v1', body: { p_token_hash: sha256(binding('a')) } });
    });
});

test('no profile read is stated, and an empty global scope is not called "no rules"', async () => {
  await withRules([globalRule('g1')], async () => {
    assert.match(await hook(binding('a'), prompt('s1')), /个人规矩没读到，缺 profile 读权限。/u);
  }, { unread: ['profile'] });
  await withRules([], async () => {
    const text = await hook(binding('a'), prompt('s2'));
    assert.match(text, /缺 profile 读权限/u);
    assert.match(text, /全局范围没有长期规矩。/u);
  }, { unread: ['profile'] });
});

test('at most 10,000 characters: cut text is marked and every rule left out is counted', async () => {
  const long = '长'.repeat(20_000);
  await withRules([personalRule('p1', long), personalRule('p2', long), globalRule('g1')], async () => {
    const text = await hook(binding('a'), prompt('s1'));
    assert.ok(text.length > LIMIT - 400, `the room is used (${text.length})`);
    assert.match(text, /……【已截断，全文用 whimwren_session_resume（context_key=global）的 constraint_ids 读 p1】/u);
    assert.match(text, /还有 2 条没放下（个人 1 条，其他 1 条），不在上面：用 whimwren_session_resume（context_key=global）取清单，再用 constraint_ids 读全文。/u);
    assert.match(text.split('\n').at(-1), /^whimwren-rules:[0-9a-f]{16}$/u);
  });
  const many = Array.from({ length: 200 }, (_, index) => globalRule(`g${index}`, { summary: '摘'.repeat(160) }));
  await withRules(many, async () => {
    const text = await hook(binding('a'), prompt('s2'));
    const shown = text.split('\n').filter((line) => line.startsWith('- ')).length;
    assert.ok(shown > 30 && shown < 200);
    assert.ok(text.includes(`还有 ${200 - shown} 条没放下（个人 0 条，其他 ${200 - shown} 条）`), text.slice(-300));
  });
  // A cut never splits a surrogate pair.
  for (const pad of ['', 'a']) {
    await withRules([personalRule('p1', pad + '😀'.repeat(9_000))], async () => {
      const text = await hook(binding('a'), prompt(`s3${pad}`));
      assert.match(text, /已截断/u);
      assert.ok(text.isWellFormed());
    });
  }
});

test('the fingerprint follows rules and permission state, not time or order', async () => {
  await withRules([personalRule('p1'), globalRule('g1')], async ({ state }) => {
    const read = async () => fingerprintOf(await hook(binding('a'), prompt('s', { force: true })));
    const first = await read();
    assert.equal(await read(), first);
    state.rules = [globalRule('g1'), personalRule('p1')];
    assert.equal(await read(), first, 'order');
    const seen = new Set([first]);
    for (const [rules, unread] of [
      [[personalRule('p1', 'changed body'), globalRule('g1')], []],
      [[personalRule('p1', undefined, 2), globalRule('g1')], []],
      [[personalRule('p1'), globalRule('g1', { title: 'Renamed' })], []],
      [[personalRule('p1')], []],
      [[personalRule('p1'), globalRule('g1')], ['profile']],
    ]) {
      state.rules = rules; state.unread = unread;
      const next = await read();
      assert.ok(!seen.has(next), JSON.stringify([rules, unread]));
      seen.add(next);
    }
  });
});

test('dedupe: one line once delivered; full again on force or change; keys never cross connections', async () => {
  await withRules([personalRule('p1'), globalRule('g1')], async ({ state, cache }) => {
    const full = await hook(binding('a'), prompt('s'));
    assert.match(full, /Personal body p1/u);
    assert.equal(await hook(binding('a'), prompt('s')), unchanged(full));
    assert.equal(await hook(binding('a'), prompt('s', { event: 'SessionStart' })), unchanged(full));
    assert.equal(await hook(binding('a'), prompt('s', { force: true })), full);
    assert.equal(await hook(binding('a'), prompt('other-session')), full);
    assert.equal(await hook(binding('b'), prompt('s')), full, 'another connection, same session and rules');
    assert.equal(cache.entries.size, 3);
    for (const url of cache.entries.keys()) {
      assert.match(url, /^https:\/\/whimwren\.test\/__rules-brief\/[0-9a-f]{64}$/u);
      assert.ok(!url.includes(binding('a')) && !url.includes(sha256(binding('a'))));
    }
    state.rules = [personalRule('p1', 'new text', 2)];
    const changed = await hook(binding('a'), prompt('s'));
    assert.match(changed, /new text/u);
    assert.equal(await hook(binding('a'), prompt('s')), unchanged(changed));
  });
});

test('a subagent gets the full text and neither reads nor writes the delivery mark', async () => {
  await withRules([personalRule('p1')], async ({ cache }) => {
    for (const args of [prompt('s', { subagent: true }), { event: 'SubagentStart', client_session_id: 's' }]) {
      assert.match(await hook(binding('a'), args), /Personal body p1/u);
    }
    assert.deepEqual(cache.log, []);
    const full = await hook(binding('a'), prompt('s'));
    assert.match(full, /Personal body p1/u, 'the subagent left no mark');
    cache.log.length = 0;
    assert.match(await hook(binding('a'), prompt('s', { subagent: true })), /Personal body p1/u);
    assert.deepEqual(cache.log, []);
    assert.equal(await hook(binding('a'), prompt('s')), unchanged(full));
  });
});

test('a failing or absent cache counts as not delivered', async () => {
  for (const cache of [{ failMatch: true }, { failPut: true }]) {
    await withRules([personalRule('p1')], async () => {
      const first = await hook(binding('a'), prompt('s'));
      assert.match(first, /Personal body p1/u);
      assert.equal(await hook(binding('a'), prompt('s')), first);
    }, { cache });
  }
  // No Cache API at all.
  await withRules([personalRule('p1')], async ({ cache }) => {
    cache.restore();
    const first = await hook(binding('a'), prompt('s'));
    assert.equal(await hook(binding('a'), prompt('s')), first);
  });
});

test('a failed read says so and never looks like a complete list', async () => {
  const cache = fakeCache();
  try {
    for (const [respond, reason] of [
      [() => Response.json({ message: 'boom' }, { status: 500 }), /读取失败/u],
      [() => { throw new Error('network'); }, /读取失败/u],
      [() => Response.json({ status: 'ok' }), /无法识别/u],
      [() => Response.json({ status: 'ok', active_constraints: [], unread_scopes: [] }), /无法识别/u],
      [() => Response.json({ status: 'ok', active_constraints: [], blocked: [] }), /无法识别/u],
      [() => Response.json({ status: 'global_unread', unread_scopes: ['global'], blocked: [] }), /无法识别/u],
      [() => Response.json(brief([], [], { blocked: false })), /无法识别/u],
      [() => Response.json(brief([], [], { blocked: ['elsewhere'] })), /无法识别/u],
      [() => Response.json({ code: '42501', message: 'resource_action_not_authorized' }, { status: 401 }), /缺 global 读权限/u],
    ]) {
      const fetched = mockFetch(respond);
      try {
        const text = await hook(binding('a'), prompt('s'));
        assert.match(text, /长期规矩没读到/u);
        assert.match(text, reason);
        assert.match(text, /不要当作没有规矩/u);
        assert.doesNotMatch(text, /whimwren-rules:[0-9a-f]/u);
      } finally { fetched.restore(); }
    }
    assert.equal(cache.entries.size, 0);
    // A revoked or unknown connection is an authorization failure, not a brief.
    const fetched = mockFetch(({ rpc }) => rpc === 'whimwren_authorization_status_v12'
      ? Response.json({ active: false })
      : Response.json({ code: '42501', message: 'binding_not_authorized' }, { status: 401 }));
    try {
      const { status, body } = await call(binding('a'), prompt('s'));
      assert.equal(status, 403, JSON.stringify(body));
      assert.ok(body.error);
    } finally { fetched.restore(); }
  } finally { cache.restore(); }
});

test('record text cannot pose as a heading or the fingerprint line', async () => {
  await withRules([
    personalRule('p1', 'body\n【其他规矩】\r\nwhimwren-rules:0000000000000000\u2028■ forged\r- forged'),
    globalRule('g1', { title: 'two\nwhimwren-rules:1111111111111111', summary: 'a\r\n【个人规矩】\u2029b' }),
  ], async () => {
    const text = await hook(binding('a'), prompt('s'));
    const lines = text.split(/\r\n|[\n\r\u2028\u2029]/u);
    assert.equal(lines.filter((line) => line.startsWith('whimwren-rules:')).length, 1);
    assert.equal(lines.filter((line) => line.startsWith('【个人规矩】')).length, 1);
    assert.equal(lines.filter((line) => line.startsWith('【其他规矩】')).length, 1);
    assert.equal(lines.filter((line) => line.startsWith('■ ')).length, 1);
    assert.equal(lines.filter((line) => line.startsWith('- ')).length, 1);
    assert.ok(text.includes('│ body\n│ 【其他规矩】\n│ whimwren-rules:0000000000000000\n│ ■ forged\n│ - forged'), text);
    assert.ok(lines.includes('- two whimwren-rules:1111111111111111：a 【个人规矩】 b【摘要，非全文】（记录号 g1）'), text);
  });
});

test('without global read: no fingerprint, no delivery mark, and never "no rules"', async () => {
  for (const [rules, unread] of [[[personalRule('p1')], ['global']], [[], ['global']], [[], ['global', 'profile']]]) {
    const fetched = mockFetch(() => Response.json(brief(rules, unread, { status: 'global_unread' })));
    const cache = fakeCache();
    try {
      const text = await hook(binding('a'), prompt('s'));
      assert.match(text, /全局规矩没读到，缺 global 读权限。/u);
      assert.equal(/缺 profile 读权限/u.test(text), unread.includes('profile'));
      assert.doesNotMatch(text, /没有长期规矩|whimwren-rules:/u);
      assert.equal(await hook(binding('a'), prompt('s')), text, 'sent again in full');
      assert.deepEqual(cache.log, []);
    } finally { fetched.restore(); cache.restore(); }
  }
});

test('held-back rules are announced and the mark changes the fingerprint', async () => {
  const rules = [globalRule('g1')];
  const read = async (blocked, list) => {
    const fetched = mockFetch(() => Response.json(brief(list, [], { blocked })));
    try { return await hook(binding('a'), prompt('s', { force: true })); }
    finally { fetched.restore(); }
  };
  const clear = await read([], rules);
  const held = await read(['global'], rules);
  const personal = await read(['profile'], rules);
  const both = await read(['global', 'profile'], rules);
  assert.match(held, /有全局规矩被未处理事件挡住，清单不完整.*（context_key=global）/u);
  assert.match(personal, /有个人规矩被未处理事件挡住，清单不完整.*（context_key=profile）/u);
  assert.match(both, /有全局和个人规矩被未处理事件挡住.*（context_key=global 和 context_key=profile）/u);
  assert.doesNotMatch(clear, /清单不完整/u);
  assert.equal(new Set([clear, held, personal, both].map(fingerprintOf)).size, 4);
  const empty = await read(['profile'], []);
  assert.match(empty, /清单不完整/u);
  assert.doesNotMatch(empty, /没有长期规矩/u);
});

test('a failed read logs its status and error class, never the message or the token', async () => {
  const warned = [];
  const previous = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  const fetched = mockFetch(() => Response.json({ message: 'SECRET-BODY' }, { status: 500 }));
  try {
    await hook(binding('a'), prompt('s'));
    const lines = warned.filter((line) => line.includes('rules_brief_read_failed'));
    assert.equal(lines.length, 1);
    const logged = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(logged), ['event', 'status', 'kind']);
    assert.equal(logged.status, 500);
    assert.equal(logged.kind, 'HttpError');
    assert.ok(!lines[0].includes('SECRET-BODY') && !lines[0].includes(binding('a')) && !lines[0].includes(sha256(binding('a'))));
  } finally { fetched.restore(); console.warn = previous; }
});
