// 489152fa B6 batch 1 (MCP tool dual names), PLAN-489152fa-B6-PR1 §3 T1–T7;
// B8-G retired the old public names.
// The public boundary (tools/list, tools/call, agent-facing text) uses
// whimwren_* only; tools/call sends the same whimwren_X name to the database,
// and a public clued_X name is refused exactly like any unknown name.
// Synthetic RPC only: no database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadContinuityWorker } from "./worker-continuity-loader.mjs";

const worker = await loadContinuityWorker();
const origin = "https://whimwren.example.invalid";
const UUID = "40000000-0000-4000-8000-0000000000c1";
const bndToken = "whimwren_bnd_" + "s".repeat(40);
const oauthToken = "test-oauth-access-token";
const baseline = JSON.parse(readFileSync(new URL("../evals/public-mcp/tools-list.baseline.json", import.meta.url), "utf8"));
const baselineNames = baseline.tools.map(tool => tool.name);

const gateway = { WHIMWREN_DB_GATEWAY_TOKEN: "test-worker-gateway", SUPABASE_URL: "https://db.example.invalid", SUPABASE_PUBLISHABLE_KEY: "fixture-public-key" };
const production = { ...gateway, PROJECT_VIEWS_V2: "true", WHIMWREN_INTEGRATION_RUNTIME_V1: "true", WHIMWREN_MODEL_DOMAIN_SOURCE_V1: "true" };
const allFlags = { ...production, P5_TENANT_WRITES: "true", WHIMWREN_WORK_CLAIMS_V1: "true", WHIMWREN_OWNER_REQUESTS_V1: "true",
  WHIMWREN_AGENT_MESSAGES_V1: "true", WHIMWREN_DEVELOPMENT_CONTEXT_V14: "true",
  WHIMWREN_STORAGE_ACCOUNT_V1: "true", WHIMWREN_STORAGE_GOOGLE_V1: "true", WHIMWREN_STORAGE_READ_V1: "true",
  WHIMWREN_STORAGE_JOBS_V1: "true", WHIMWREN_STORAGE_JOBS_V2: "true", WHIMWREN_STORAGE_BINARY_V1: "true" };

function mcpRequest(body, { bearer = bndToken } = {}) {
  return new Request(origin + "/mcp", { method: "POST",
    headers: { "content-type": "application/json", origin, ...(bearer ? { authorization: "Bearer " + bearer } : {}) },
    body: JSON.stringify(body) });
}

async function listTools(env, ctx) {
  const response = await worker.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }), env, ctx);
  assert.equal(response.status, 200);
  return (await response.json()).result.tools;
}

function mockUpstream(handler) {
  const calls = [];
  const before = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, body: typeof init.body === "string" ? init.body : null });
    return handler(u.pathname, calls.length);
  };
  return { calls, restore: () => { globalThis.fetch = before; } };
}

async function callRaw(name, { env = production, bearer = oauthToken, ctx, reply } = {}) {
  const mock = mockUpstream((pathname) => {
    if (pathname.endsWith("/rpc/whimwren_storage_connections_v1"))
      return Response.json({ contract: "whimwren.storage-connections/1", connections: [], complete: true });
    if (pathname.endsWith("/rpc/whimwren_mcp_projection_refresh_claim")) return Response.json({ status: "idle" });
    return reply ? reply(pathname) : Response.json({ status: "ok" });
  });
  try {
    const response = await worker.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }, { bearer }), env, ctx);
    const envelope = await response.json().catch(() => null);
    return { status: response.status, envelope, headers: response.headers, calls: mock.calls };
  } finally { mock.restore(); }
}

const authCtx = () => ({ authenticatedMcpAccount: { id: UUID } });

// T1: production-equivalent tools/list lists whimwren_* only, exactly the
// frozen baseline set (public names), 48 tools plus the profile when authenticated.
test("T1 tools/list lists only whimwren_ public names", async () => {
  const tools = await listTools(production);
  for (const tool of tools) {
    assert.match(tool.name, /^whimwren_/, `${tool.name}: tools/list must publish public names only`);
    assert.doesNotMatch(tool.name, /^clued_/);
  }
  assert.equal(tools.length, baselineNames.length, "production-equivalent tool count");
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...baselineNames].sort(),
    "listed names must equal the frozen baseline set in public form");
  const authenticated = await listTools(production, authCtx());
  assert.equal(authenticated.length, baselineNames.length + 1, "the profile tool is appended when authenticated");
  assert.ok(authenticated.some(tool => tool.name === "whimwren_account_profile"));
});

// T2: no known clued_<tool> whole word survives serialization; credential
// prefixes, _meta keys and non-tool names are untouched.
test("T2 published text keeps credential prefixes and _meta keys, drops clued_ tool words", async () => {
  const tools = await listTools(allFlags);
  const serialized = JSON.stringify(tools);
  // The frozen baseline now holds public names; the old clued_ form is what must not survive.
  const legacyNames = baselineNames.map(name => name.startsWith("whimwren_")
    ? "clued_" + name.slice("whimwren_".length) : name);
  for (const name of legacyNames) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`);
    assert.doesNotMatch(serialized, pattern, `${name}: whole-word clued_ tool name must not survive publication`);
  }
  assert.match(serialized, /whimwren_lk_/, "the work-claim credential prefix pattern must remain verbatim");
  assert.match(serialized, /whimwren_p5s_/, "the P5 credential prefix pattern must remain verbatim");
  assert.doesNotMatch(serialized, /clued_(?:lk|p5s)_/, "the pre-rename credential prefixes are no longer published");
  assert.match(serialized, /whimwren\/requiredScopes/, "_meta scope keys are not tool names");
  assert.match(serialized, /whimwren\/scopeEnforcement/);
});

// T3: tools/call serves the public whimwren_ names, and the RPC sent upstream
// carries the same whimwren_ name (p_tool). The retired clued_
// names (B8-G) are refused exactly like an arbitrary unknown name and never
// reach the database.
test("T3 tools/call serves whimwren_ names and refuses the retired clued_ names as unknown", async () => {
  const samples = [
    { name: "clued_session_resume", args: { context_key: "global" }, env: production, bearer: oauthToken },
    { name: "clued_record_list", args: {}, env: production, bearer: oauthToken },
    { name: "clued_event_append", args: { session_token: "t", base_version: 1, event_type: "note", payload: {} }, env: production, bearer: oauthToken },
    { name: "clued_work_claim", args: {}, env: { ...production, WHIMWREN_WORK_CLAIMS_V1: "true" }, bearer: oauthToken },
    { name: "clued_storage_connections", args: {}, env: allFlags, bearer: bndToken },
  ];
  for (const sample of samples) {
    const legacy = await callRaw(sample.name, sample);
    const unknown = await callRaw("nonexistent_tool", sample);
    const modern = await callRaw(`whimwren_${sample.name.slice("clued_".length)}`, sample);
    assert.equal(modern.status, 200, `${sample.name}: public call must be served, not 404 Unknown`);
    const text = JSON.stringify(modern.envelope);
    assert.doesNotMatch(text, /Unknown Whimwren continuity tool/, sample.name);
    assert.ok(modern.calls.length > 0, `${sample.name}: the public call must reach the database`);
    // Resume first syncs client advisories (batch 1) under its own internal
    // p_tool; every other upstream call must carry the sampled public name,
    // and the sampled name itself must reach the database.
    let served = false; let sawPTool = false;
    for (const call of modern.calls) {
      if (call.body && call.body.includes("p_tool")) {
        sawPTool = true; const pTool = /"p_tool":"(whimwren_[a-z_]+)"/.exec(call.body)?.[1];
        const sampled = `whimwren_${sample.name.slice("clued_".length)}`;
        assert.ok(pTool === sampled ||
          (sample.name === "clued_session_resume" && pTool === "whimwren_client_advisories"),
          `p_tool must be the public whimwren_ name, got ${pTool}`);
        if (pTool === sampled) served = true;
      }
    }
    assert.ok(!sawPTool || served, `${sample.name}: p_tool must carry the public whimwren_ name upstream`);
    assert.equal(legacy.status, 404, `${sample.name}: the retired name must be refused`);
    assert.match(JSON.stringify(legacy.envelope), /Unknown Whimwren continuity tool\./, sample.name);
    assert.deepEqual([legacy.status, legacy.envelope], [unknown.status, unknown.envelope],
      `${sample.name}: the retired name must be refused exactly like any unknown name`);
    assert.deepEqual(legacy.calls, [], `${sample.name}: the retired name must not reach the database`);
  }
  // Public metadata tools: agent_bootstrap and the profile need no RPC.
  const bootstrapLegacy = await callRaw("clued_agent_bootstrap", { bearer: null });
  const bootstrapUnknown = await callRaw("nonexistent_tool", { bearer: null });
  const bootstrapModern = await callRaw("whimwren_agent_bootstrap", { bearer: null });
  assert.equal(bootstrapModern.status, 200, "whimwren_agent_bootstrap must be served");
  assert.deepEqual([bootstrapLegacy.status, bootstrapLegacy.envelope], [bootstrapUnknown.status, bootstrapUnknown.envelope],
    "clued_agent_bootstrap must be refused like any unknown name");
  const profileModern = await callRaw("whimwren_account_profile", { ctx: authCtx() });
  assert.equal(profileModern.status, 200, "whimwren_account_profile must be served when authenticated");
  assert.doesNotMatch(JSON.stringify(profileModern.envelope), /Unknown Whimwren continuity tool/);
  const profileLegacy = await callRaw("clued_account_profile", { ctx: authCtx() });
  assert.equal(profileLegacy.status, 404, "clued_account_profile must be refused even when authenticated");
  assert.match(JSON.stringify(profileLegacy.envelope), /Unknown Whimwren continuity tool\./);
});

// T5: a whimwren_ write tool that succeeds wakes the projection refresh;
// isProjectionWriteTool sees the canonical internal name (observed through the
// wake: B8-G must not re-canonicalize that internal clued_ name into no tool).
test("T5 a public write tool triggers the projection wake", async () => {
  const env = { ...production, WHIMWREN_PROJECTION_BUILDER_TOKEN: "whimwren_bnd_" + "p".repeat(40) };
  const pending = [];
  const ctx = { waitUntil: promise => pending.push(promise) };
  const write = await callRaw("whimwren_event_append", { env, ctx,
    bearer: oauthToken });
  assert.equal(write.status, 200);
  const result = write.envelope?.result;
  assert.ok(result && result.isError === false, "the write must succeed before a wake is owed");
  assert.equal(pending.length, 1, "a successful public write must wake the projection refresh");
  await Promise.all(pending);
  const read = await callRaw("whimwren_session_resume", { env, ctx, bearer: oauthToken });
  assert.equal(read.status, 200);
  assert.equal(pending.length, 1, "a read must not wake the projection refresh");
});

// T6: storage answers stay no-store under the public names.
test("T6 whimwren_storage_ answers are no-store", async () => {
  const response = await callRaw("whimwren_storage_connections", { env: allFlags, bearer: bndToken });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

// T7 (guard): unknown whimwren_ names stay unknown, exactly like their (retired) clued_ twins.
test("T7 unknown public names are still unknown", async () => {
  for (const name of ["whimwren_nonexistent", "whimwren_agent_inbox_summary"]) {
    const legacy = name.replace(/^whimwren_/, "clued_");
    const modern = await callRaw(name);
    const before = await callRaw(legacy);
    assert.equal(modern.status, before.status);
    assert.equal(modern.status, 404);
    assert.match(JSON.stringify(modern.envelope), /Unknown Whimwren continuity tool\./);
  }
});
// T8 (B8-G): every agent-facing surface that names a tool to call names its
// public whimwren_ form; a retired clued_<tool> whole word would send an Agent
// to a name that is now refused.
test("T8 bootstrap, discovery and initialize name only public tool names", async () => {
  const legacyNames = baselineNames.map(name => "clued_" + name.slice("whimwren_".length)).concat("clued_account_profile");
  const surfaces = {
    rest_bootstrap: await (await worker.fetch(new Request(origin + "/v1/continuity/bootstrap"), allFlags, {})).text(),
    discovery: await (await worker.fetch(new Request(origin + "/.well-known/whimwren-continuity"), allFlags, {})).text(),
    mcp_bootstrap: JSON.stringify((await callRaw("whimwren_agent_bootstrap", { env: allFlags, bearer: null })).envelope),
    initialize: await (await worker.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t8", version: "0" } } }), allFlags, {})).text(),
  };
  const bootstrap = JSON.parse(surfaces.rest_bootstrap);
  assert.equal(bootstrap.lifecycle.start, "whimwren_session_resume");
  assert.equal(bootstrap.lifecycle.end, "whimwren_session_checkpoint");
  assert.equal(bootstrap.lifecycle.durable_changes.records, "whimwren_record_mutate");
  for (const [surface, text] of Object.entries(surfaces)) {
    for (const name of legacyNames) {
      const pattern = new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`);
      assert.doesNotMatch(text, pattern, `${surface}: ${name} is retired and must not be named`);
    }
  }
});
