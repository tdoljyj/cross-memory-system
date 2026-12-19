// 489152fa B6 batch 1 (MCP tool dual names), PLAN-489152fa-B6-PR1 §3 T1–T7.
// The public boundary (tools/list, agent-facing text) lists whimwren_* only;
// tools/call accepts whimwren_X by syntax as clued_X (old-name regression kept).
// Synthetic RPC only: no database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadContinuityWorker } from "./worker-continuity-loader.mjs";

const worker = await loadContinuityWorker();
const origin = "https://clued.example.invalid";
const UUID = "40000000-0000-4000-8000-0000000000c1";
const bndToken = "clued_bnd_" + "s".repeat(40);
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
      return Response.json({ contract: "clued.storage-connections/1", connections: [], complete: true });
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
// frozen baseline set (public names), 43 tools plus the profile when authenticated.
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
  assert.match(serialized, /clued_lk_/, "the work-claim credential prefix pattern must remain verbatim");
  assert.match(serialized, /clued_p5s_/, "the P5 credential prefix pattern must remain verbatim");
  assert.match(serialized, /clued\/requiredScopes/, "_meta scope keys are not tool names");
  assert.match(serialized, /clued\/scopeEnforcement/);
});

// T3: tools/call accepts both names identically; the RPC sent upstream keeps
// the canonical clued_* name (p_tool and RPC path).
test("T3 tools/call accepts whimwren_ and clued_ names identically", async () => {
  const samples = [
    { name: "clued_session_resume", args: { context_key: "global" }, env: production, bearer: oauthToken },
    { name: "clued_record_list", args: {}, env: production, bearer: oauthToken },
    { name: "clued_event_append", args: { session_token: "t", base_version: 1, event_type: "note", payload: {} }, env: production, bearer: oauthToken },
    { name: "clued_work_claim", args: {}, env: { ...production, WHIMWREN_WORK_CLAIMS_V1: "true" }, bearer: oauthToken },
    { name: "clued_storage_connections", args: {}, env: allFlags, bearer: bndToken },
  ];
  for (const sample of samples) {
    const legacy = await callRaw(sample.name, sample);
    const modern = await callRaw(`whimwren_${sample.name.slice("clued_".length)}`, sample);
    assert.equal(legacy.status, 200, `${sample.name}: legacy call must be served`);
    assert.equal(modern.status, 200, `${sample.name}: public call must be served, not 404 Unknown`);
    const text = JSON.stringify(modern.envelope);
    assert.doesNotMatch(text, /Unknown BeamingFace continuity tool/, sample.name);
    assert.ok(legacy.calls.length > 0, `${sample.name}: the legacy call must reach the database`);
    assert.deepEqual(modern.calls, legacy.calls, `${sample.name}: both names must send the same upstream RPC`);
    for (const call of modern.calls) {
      if (call.body && call.body.includes("p_tool")) {
        assert.match(call.body, new RegExp(`"p_tool":"${sample.name}"`), "p_tool must stay the canonical clued_ name");
      }
    }
  }
  // Public metadata tools: agent_bootstrap and the profile need no RPC.
  const bootstrapLegacy = await callRaw("clued_agent_bootstrap", { bearer: null });
  const bootstrapModern = await callRaw("whimwren_agent_bootstrap", { bearer: null });
  assert.equal(bootstrapLegacy.status, 200);
  assert.equal(bootstrapModern.status, 200, "whimwren_agent_bootstrap must be served");
  const profileModern = await callRaw("whimwren_account_profile", { ctx: authCtx() });
  assert.equal(profileModern.status, 200, "whimwren_account_profile must be served when authenticated");
  assert.doesNotMatch(JSON.stringify(profileModern.envelope), /Unknown BeamingFace continuity tool/);
});

// T5: a whimwren_ write tool that succeeds wakes the projection refresh;
// isProjectionWriteTool canonicalizes too (observed through the wake).
test("T5 a public write tool triggers the projection wake", async () => {
  const env = { ...production, WHIMWREN_PROJECTION_BUILDER_TOKEN: "clued_bnd_" + "p".repeat(40) };
  const pending = [];
  const ctx = { waitUntil: promise => pending.push(promise) };
  const write = await callRaw("whimwren_event_append", { env, ctx,
    bearer: oauthToken });
  assert.equal(write.status, 200);
  const result = write.envelope?.result;
  assert.ok(result && result.isError === false, "the write must succeed before a wake is owed");
  assert.equal(pending.length, 1, "a successful public write must wake the projection refresh");
  await Promise.all(pending);
  const read = await callRaw("clued_session_resume", { env, ctx, bearer: oauthToken });
  assert.equal(read.status, 200);
  assert.equal(pending.length, 1, "a read must not wake the projection refresh");
});

// T6: storage answers stay no-store under the public names.
test("T6 whimwren_storage_ answers are no-store", async () => {
  const response = await callRaw("whimwren_storage_connections", { env: allFlags, bearer: bndToken });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

// T7 (guard): unknown whimwren_ names stay unknown, exactly like their clued_ twins.
test("T7 unknown public names are still unknown", async () => {
  for (const name of ["whimwren_nonexistent", "whimwren_agent_inbox_summary"]) {
    const legacy = name.replace(/^whimwren_/, "clued_");
    const modern = await callRaw(name);
    const before = await callRaw(legacy);
    assert.equal(modern.status, before.status);
    assert.equal(modern.status, 404);
    assert.match(JSON.stringify(modern.envelope), /Unknown BeamingFace continuity tool\./);
  }
});