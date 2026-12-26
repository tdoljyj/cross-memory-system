import assert from "node:assert/strict";
import fs from "node:fs";

const components = JSON.parse(fs.readFileSync(
  new URL("../../../../config/whimwren-components.json", import.meta.url), "utf8",
)).components;
assert.ok(Array.isArray(components), "component manifest must contain components");
const mcpComponents = components.filter((component) => component?.id === "mcp.server");
assert.equal(mcpComponents.length, 1, "component manifest must contain exactly one mcp.server");
const mcpServerVersion = mcpComponents[0].version;
assert.ok(typeof mcpServerVersion === "string" && mcpServerVersion.length > 0
  && mcpServerVersion.trim() === mcpServerVersion, "mcp.server version must be a nonempty string");

const url = process.env.MCP_ISOLATED_URL ?? "http://127.0.0.1:8787/mcp";
// 489152fa B8-J: whimwren_bnd_ is the only Binding prefix; clued_bnd_ is retired.
const BINDING_TOKEN = `whimwren_bnd_${"a".repeat(43)}`;
const RETIRED_BINDING_TOKEN = `clued_bnd_${"a".repeat(43)}`;
async function rpc(id, method, params = {}, authenticated = true, token = BINDING_TOKEN) {
  const headers = { "content-type": "application/json" };
  if (authenticated) headers.authorization = `Bearer ${token}`;
  return await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

const anonymousInitialize = await fetch(url, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {} },
  }),
});
assert.equal(anonymousInitialize.status, 401);
assert.match(anonymousInitialize.headers.get("www-authenticate") ?? "", /^Bearer realm="Whimwren", resource_metadata=/);

const initialize = await rpc(1, "initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "whimwren-public-mcp-acceptance", version: "1.0" },
});
assert.equal(initialize.status, 200);
const initialized = await initialize.json();
assert.equal(initialized.result.protocolVersion, "2025-06-18");
assert.deepEqual(initialized.result.serverInfo, { name: "Whimwren Continuity", version: mcpServerVersion });

const ping = await rpc(2, "ping");
assert.equal(ping.status, 200);
assert.deepEqual((await ping.json()).result, {});

const listed = await rpc(3, "tools/list");
assert.equal(listed.status, 200);
const listEnvelope = await listed.json();
const baseline = JSON.parse(fs.readFileSync(new URL("./tools-list.baseline.json", import.meta.url), "utf8"));
assert.deepEqual(listEnvelope.result.tools, baseline.tools);

const protectedCall = await rpc(4, "tools/call", {
  name: "whimwren_session_resume",
  arguments: { context_key: "accept-pos-project" },
}, false);
assert.equal(protectedCall.status, 401);
assert.match(protectedCall.headers.get("www-authenticate") ?? "", /^Bearer realm="Whimwren", resource_metadata=/);
assert.match((await protectedCall.json()).error.message, /Authorize with Whimwren OAuth or a Whimwren Binding Token/);

// 489152fa B8-G: the old public clued_ tool names are retired. With a Binding,
// clued_session_resume must be refused exactly like an arbitrary unknown name
// (same status, same error), not served as whimwren_session_resume.
const retiredCall = await rpc(5, "tools/call", {
  name: "clued_session_resume",
  arguments: { context_key: "accept-pos-project" },
});
const unknownCall = await rpc(5, "tools/call", {
  name: "nonexistent_tool",
  arguments: { context_key: "accept-pos-project" },
});
assert.equal(retiredCall.status, 404, "clued_session_resume must be refused as an unknown tool");
assert.equal(retiredCall.status, unknownCall.status, "a retired name must be refused like any unknown name");
const retiredEnvelope = await retiredCall.json();
assert.match(retiredEnvelope.error?.message ?? "", /Unknown Whimwren continuity tool/);
assert.deepEqual(retiredEnvelope, await unknownCall.json(), "a retired name must get the same error as any unknown name");

// 489152fa B8-J: the clued_bnd_ prefix is retired. The same 43-character token
// under it must be refused before any lookup, with the OAuth challenge.
for (const [id, method, params] of [
  [6, "initialize", { protocolVersion: "2025-06-18", capabilities: {} }],
  [7, "tools/call", { name: "whimwren_session_resume", arguments: { context_key: "accept-pos-project" } }],
]) {
  const retired = await rpc(id, method, params, true, RETIRED_BINDING_TOKEN);
  assert.equal(retired.status, 401, `a clued_bnd_ token must be refused on ${method}`);
  assert.match(retired.headers.get("www-authenticate") ?? "", /^Bearer realm="Whimwren", resource_metadata=/);
}

console.log(JSON.stringify({
  status: "PASS",
  protocol_version: initialized.result.protocolVersion,
  server_info: initialized.result.serverInfo,
  tool_count: listEnvelope.result.tools.length,
  protected_call_status: protectedCall.status,
  retired_tool_name_status: retiredCall.status,
  initialization_challenge_status: anonymousInitialize.status,
  challenge_present: true,
  binding_prefix_retired: "clued_bnd_",
}));
